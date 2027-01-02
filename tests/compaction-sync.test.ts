import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BlockAssembler, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  DoubaoAcpPool,
  isUpstreamCompactionToolUpdate,
  parseAcpUsageUpdate,
} from '../src/doubao-acp-pool.ts'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import {
  DEFAULT_CLI_HIDDEN_OVERHEAD_TOKENS,
  DOUBAO_PROVIDER,
  cliAlignedCompactionThreshold,
  parseMemoryProfileTrigger,
  type DoubaoModelInfo,
} from '../src/doubao-catalog.ts'
import { toCliModelInfoList } from '../src/doubao-cli-models.ts'
import {
  attachDoubaoCompactionSync,
  compactableSpanOf,
  type CompactionAgentLike,
  type CompactionServiceLike,
  type CompactionSessionLike,
} from '../src/doubao-compaction-sync.ts'
import { PURPOSE_HEADER, SESSION_HEADER, hostSessionKey } from '../src/doubao-session.ts'
import { createDoubaoShim, hasCompactedCheckpoint, type DoubaoShim } from '../src/doubao-shim.ts'
import { resolveChatUsage } from '../src/doubao-tokens.ts'
import type { ChatRequestOptions, DoubaoChatResult, StreamCallbacks } from '../src/doubao-types.ts'

interface FakeAcpOpts {
  advertiseCompact?: boolean
  failCompact?: boolean
  onPrompt?: (
    srv: FakeCompactAcpServer,
    promptText: string,
    reply: (result: unknown, error?: unknown) => void,
  ) => void
}

class FakeCompactAcpServer {
  readonly child: ChildProcess
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly prompts: string[] = []
  readonly acpSessionId: string
  readonly cloudConversationId: string
  exitCode: number | null = null
  signalCode: string | null = null
  killed = false
  private buf = ''
  private readonly opts: FakeAcpOpts

  constructor(index: number, opts: FakeAcpOpts = {}) {
    this.opts = opts
    this.acpSessionId = `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    this.cloudConversationId = `384699000000000${index}`
    const self = this
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        self.buf += chunk.toString('utf8')
        let nl = self.buf.indexOf('\n')
        while (nl !== -1) {
          const line = self.buf.slice(0, nl)
          self.buf = self.buf.slice(nl + 1)
          if (line.trim() !== '') self.onMessage(JSON.parse(line) as Record<string, unknown>)
          nl = self.buf.indexOf('\n')
        }
        cb()
      },
    })
    const kill = vi.fn(() => {
      self.killed = true
      self.exitCode = 1
      if (!self.stdout.writableEnded) self.stdout.end()
      setTimeout(() => self.child.emit('close', 1), 0)
      return true
    })
    this.child = Object.assign(new EventEmitter(), {
      stdout: this.stdout,
      stderr: this.stderr,
      stdin,
      pid: 620000 + index,
      get exitCode() { return self.exitCode },
      get signalCode() { return self.signalCode },
      kill,
      unref: () => {},
    }) as unknown as ChildProcess
  }

  sendLine(obj: unknown): void {
    if (!this.stdout.writableEnded) this.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  notify(update: Record<string, unknown>, sessionId = this.acpSessionId): void {
    this.sendLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
  }

  private onMessage(msg: Record<string, unknown>): void {
    const id = msg['id']
    const method = msg['method']
    const params = (msg['params'] ?? {}) as Record<string, unknown>
    if (method === 'initialize') {
      this.sendLine({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } })
      return
    }
    if (method === 'session/new') {
      const commands = [
        { name: 'init', description: 'Init workspace' },
        ...(this.opts.advertiseCompact !== false
          ? [{ name: 'compact', description: 'Compact the current conversation.' }]
          : []),
      ]
      this.notify({ sessionUpdate: 'available_commands_update', availableCommands: commands })
      this.sendLine({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: this.acpSessionId,
          models: { currentModelId: 'person-deepseek-v4-1-flash-261017' },
          modes: { currentModeId: 'default' },
          configOptions: [
            { id: 'model', currentValue: 'person-deepseek-v4-1-flash-261017' },
            { id: 'effort', currentValue: 'high' },
          ],
        },
      })
      return
    }
    if (method === 'session/set_config_option') {
      this.sendLine({
        jsonrpc: '2.0',
        id,
        result: { configOptions: [{ id: params['configId'], currentValue: params['value'] }] },
      })
      return
    }
    if (method === 'session/prompt') {
      const blocks = Array.isArray(params['prompt']) ? params['prompt'] as Array<{ text?: string }> : []
      const text = blocks.map((b) => b.text ?? '').join('\n')
      this.prompts.push(text)
      if (text === '/compact') {
        if (this.opts.failCompact) {
          this.sendLine({ jsonrpc: '2.0', id, error: { code: -32603, message: 'clear_context unavailable' } })
          return
        }
        this.notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/Compact' } })
        this.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compaction Completed' } })
        this.sendLine({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }
      const reply = (result: unknown, error?: unknown) => {
        this.sendLine(error !== undefined ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result })
      }
      if (this.opts.onPrompt) {
        this.opts.onPrompt(this, text, reply)
        return
      }
      this.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${text.slice(0, 40)}` } })
      reply({ stopReason: 'end_turn' })
    }
  }
}

function makePool(opts: FakeAcpOpts = {}, timeoutMs = 5_000) {
  const servers: FakeCompactAcpServer[] = []
  let idx = 0
  let queue: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  const pool = new DoubaoAcpPool({
    bin: 'doubao-fake',
    cwd: process.cwd(),
    env: () => process.env,
    enqueue,
    killProcessTree: (child) => { child.kill('SIGKILL') },
    timeoutMs,
    spawn: (() => {
      const srv = new FakeCompactAcpServer(++idx, opts)
      servers.push(srv)
      return srv.child
    }) as unknown as typeof SpawnType,
    resolveConversationId: (acpSessionId) =>
      servers.find((s) => s.acpSessionId === acpSessionId)?.cloudConversationId,
  })
  return { pool, servers }
}

const pools: DoubaoAcpPool[] = []
const shims: DoubaoShim[] = []
afterEach(async () => {
  for (const p of pools.splice(0)) p.dispose()
  for (const s of shims.splice(0)) await s.close()
})

describe('Doubao memory_profile threshold alignment', () => {
  it('parses explicit memory_profile triggers and falls back cleanly for 256k / unknown profiles', () => {
    expect(parseMemoryProfileTrigger('300k_230', 300_000)).toBe(230_000)
    expect(parseMemoryProfileTrigger('256k_196', 256_000)).toBe(196_000)
    // `256k` has no explicit suffix -> uses exact 230/300 ratio (~196,266)
    expect(parseMemoryProfileTrigger('256k', 256_000)).toBe(Math.floor(256_000 * (230 / 300)))
    expect(parseMemoryProfileTrigger(undefined, 300_000)).toBe(230_000)
    // Out-of-bounds trigger falls back to ratio
    expect(parseMemoryProfileTrigger('300k_999', 300_000)).toBe(230_000)
    expect(parseMemoryProfileTrigger('300k_10', 300_000)).toBe(230_000)
  })

  it('computes CLI-aligned DSH thresholds subtracting hidden CLI overhead and continuation notes', () => {
    // person-* 300k_230: 230,000 - 24,000 = 206,000 (vs DSH default 267,232)
    expect(cliAlignedCompactionThreshold({
      contextWindow: 300_000,
      memoryProfile: '300k_230',
    })).toBe(230_000 - DEFAULT_CLI_HIDDEN_OVERHEAD_TOKENS)

    // 40 warm continuation turns add 40 * 250 = 10,000 modeled note tokens -> 196,000
    expect(cliAlignedCompactionThreshold({
      contextWindow: 300_000,
      memoryProfile: '300k_230',
      continuationTurns: 40,
    })).toBe(230_000 - DEFAULT_CLI_HIDDEN_OVERHEAD_TOKENS - 10_000)

    // Measured server overhead overrides heuristic + note model
    expect(cliAlignedCompactionThreshold({
      contextWindow: 300_000,
      memoryProfile: '300k_230',
      upstreamOverheadTokens: 35_000,
      continuationTurns: 40,
    })).toBe(195_000)

    // 256k Doubao family: ~196,266 - 24,000 = ~172,266 (vs DSH default 223,232)
    const t256 = cliAlignedCompactionThreshold({
      contextWindow: 256_000,
      memoryProfile: '256k',
    })
    expect(t256).toBeGreaterThan(170_000)
    expect(t256).toBeLessThan(175_000)

    // Never drops below 50% floor even with huge measured overhead, and never exceeds DSH ceiling
    expect(cliAlignedCompactionThreshold({
      contextWindow: 300_000,
      memoryProfile: '300k_230',
      upstreamOverheadTokens: 200_000,
    })).toBe(150_000)
    expect(cliAlignedCompactionThreshold({
      contextWindow: 300_000,
      memoryProfile: '300k_230',
      dshDefaultThreshold: 180_000,
    })).toBe(180_000)
  })

  it('attaches memoryProfile in toCliModelInfoList when supplied and absorbs real upstream totalUsed in resolveChatUsage', () => {
    const built = toCliModelInfoList(
      [{ id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek', efforts: ['high'] }],
      { 'person-deepseek-v4-1-flash-261017': 300_000 },
      {},
      { 'person-deepseek-v4-1-flash-261017': '300k_230' },
    )
    expect(built.models[0]?.memoryProfile).toBe('300k_230')
    expect(built.models[1]?.memoryProfile).toBeUndefined()

    const plain = resolveChatUsage({
      messages: [{ role: 'user', content: 'hello' }],
      answerText: 'world',
    })
    const withServer = resolveChatUsage({
      messages: [{ role: 'user', content: 'hello' }],
      answerText: 'world',
      upstreamContextWindow: { totalUsed: 42_000, totalWindowSize: 300_000 },
    })
    expect(plain.promptTokens).toBeLessThan(100)
    expect(withServer.promptTokens).toBe(42_000)
    expect(withServer.openai.prompt_tokens).toBe(42_000)
  })
})

describe('DoubaoAcpPool compaction signals and /compact section sync', () => {
  it('classifies MemoryEventTool / compaction tool updates strictly without false positives on Read tools', () => {
    expect(isUpstreamCompactionToolUpdate({ kind: 'other', title: 'MemoryEventTool' })).toBe(true)
    expect(isUpstreamCompactionToolUpdate({ kind: 'other', title: '正在自动压缩上下文' })).toBe(true)
    expect(isUpstreamCompactionToolUpdate({ kind: 'other', title: 'Compacting context' })).toBe(true)
    expect(isUpstreamCompactionToolUpdate({ title: '整理对话记忆' })).toBe(true)
    // Must NEVER trigger on Read / Edit / Execute tools even when the path mentions compaction
    expect(isUpstreamCompactionToolUpdate({ kind: 'read', title: 'Read src/compaction-sync.ts' })).toBe(false)
    expect(isUpstreamCompactionToolUpdate({ kind: 'edit', title: 'Edit compaction context' })).toBe(false)
    expect(isUpstreamCompactionToolUpdate({ kind: 'other', title: 'Web search' })).toBe(false)

    expect(parseAcpUsageUpdate({
      used: 185_000,
      size: 300_000,
      _meta: { parts: { systemPrompt: 15_000, tools: 8_000, skills: 2_000, messages: 160_000 } },
    })).toEqual({
      systemPrompt: 15_000,
      tools: 8_000,
      skills: 2_000,
      messages: 160_000,
      totalWindowSize: 300_000,
      totalUsed: 185_000,
    })
  })

  it('captures ACP compaction_update, compaction_summary_chunk, usage_update, and MemoryEventTool telemetry', async () => {
    const { pool } = makePool({
      onPrompt: (srv, text, reply) => {
        if (text === 'turn-spec') {
          srv.notify({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' })
          srv.notify({ sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: '重点进度：已完成迁移。' } })
          srv.notify({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' })
          srv.notify({ sessionUpdate: 'usage_update', used: 210_000, size: 300_000 })
          srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已继续处理' } })
          reply({ stopReason: 'end_turn' })
          return
        }
        // v2.42.1 MemoryEventTool path
        srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'mem-1', title: '正在自动压缩上下文', kind: 'other', status: 'in_progress' })
        srv.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'mem-1', title: '正在自动压缩上下文', kind: 'other', status: 'completed' })
        srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '压缩后继续回答' } })
        reply({ stopReason: 'end_turn' })
      },
    })
    pools.push(pool)

    const r1 = await pool.chat('turn-spec', { sessionKey: 's-spec' })
    expect(r1.telemetry?.compacted).toBe(true)
    expect(r1.telemetry?.compactionSummary).toBe('重点进度：已完成迁移。')
    expect(r1.telemetry?.contextWindowUsage?.totalUsed).toBe(210_000)
    expect(r1.telemetry?.contextWindowUsage?.totalWindowSize).toBe(300_000)

    const r2 = await pool.chat('turn-v242', { sessionKey: 's-mem' })
    expect(r2.telemetry?.compacted).toBe(true)
    expect(r2.text).toBe('压缩后继续回答')
  })

  it('sends /compact on the warm ACP process and reuses the same process & cloud thread ONLY when reuseCompactedSection is true', async () => {
    const { pool, servers } = makePool({ advertiseCompact: true })
    pools.push(pool)

    const first = await pool.chat('第一轮完整对话', { sessionKey: 'sync-1' })
    expect(servers).toHaveLength(1)
    expect(pool.hasWarmSession('sync-1')).toBe(true)

    const compactRes = await pool.compact('sync-1')
    expect(compactRes).toEqual({ ok: true, mode: 'acp-section' })
    expect(servers[0]!.prompts).toEqual(['第一轮完整对话', '/compact'])
    expect(servers[0]!.killed).toBe(false)

    // Post-compaction turn with `reuseCompactedSection: true` stays on the SAME warm ACP process & cloud thread!
    const post = await pool.chat('摘要后的新上下文', {
      sessionKey: 'sync-1',
      continueConversation: false,
      reuseCompactedSection: true,
    })
    expect(servers).toHaveLength(1)
    expect(servers[0]!.killed).toBe(false)
    expect(post.conversationId).toBe(first.conversationId)
    expect(servers[0]!.prompts).toEqual(['第一轮完整对话', '/compact', '摘要后的新上下文'])

    // Subsequent ordinary non-continuation (branch/edit without reuseCompactedSection) MUST still retire and respawn!
    await pool.compact('sync-1')
    expect(servers[0]!.killed).toBe(false)
    await pool.chat('用户回退分支', { sessionKey: 'sync-1', continueConversation: false })
    expect(servers).toHaveLength(2)
    expect(servers[0]!.killed).toBe(true)
  })

  it('retires cleanly when /compact is unsupported or fails', async () => {
    const noCmd = makePool({ advertiseCompact: false })
    pools.push(noCmd.pool)
    await noCmd.pool.chat('turn 1', { sessionKey: 'no-cmd' })
    const res1 = await noCmd.pool.compact('no-cmd')
    expect(res1).toEqual({ ok: true, mode: 'retired' })
    expect(noCmd.servers[0]!.killed).toBe(true)

    const failing = makePool({ advertiseCompact: true, failCompact: true })
    pools.push(failing.pool)
    await failing.pool.chat('turn 1', { sessionKey: 'fail-cmd' })
    const res2 = await failing.pool.compact('fail-cmd')
    expect(res2).toEqual({ ok: false, mode: 'retired' })
    expect(failing.servers[0]!.killed).toBe(true)
  })
})

describe('Shim + Adapter compaction purpose handling and checkpoint reuse', () => {
  it('forwards purpose=compaction from PiAiAdapter, disables tool emulation, and invalidates contractHash on upstream compaction', async () => {
    const seen: Array<{ prompt: string; options: ChatRequestOptions }> = []
    let turn = 0
    const compactSession = vi.fn(async () => ({ ok: true, mode: 'acp-section' as const }))
    const shim = createDoubaoShim({
      resolveCredentials: () => ({ ok: false, pairs: new Map(), error: 'none' }),
      cliRuntime: {
        chat: async (prompt, options) => {
          seen.push({ prompt, options })
          turn += 1
          if (turn === 1) {
            return {
              text: '普通回复',
              conversationId: '3846990000000100',
              thinking: false,
              images: [],
              telemetry: {
                compacted: true,
                contextWindowUsage: {
                  systemPrompt: 12_000,
                  tools: 8_000,
                  skills: 4_000,
                  messages: 190_000,
                  totalWindowSize: 300_000,
                  totalUsed: 214_000,
                },
              },
            }
          }
          if (options.purpose === 'compaction') {
            return { text: '结构化交接摘要 ```doubao-tool\n{"name":"read_file","arguments":{}}\n```', conversationId: '3846990000000100', thinking: false, images: [] }
          }
          return { text: '压缩后新回复', conversationId: '3846990000000100', thinking: false, images: [] }
        },
        compactSession,
      },
    })
    shims.push(shim)

    const catalog: DoubaoModelInfo[] = [
      { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek', reasoning: true, contextWindow: 300_000, memoryProfile: '300k_230' },
    ]
    const { adapter } = createDoubaoAdapter({ shim, modelsProvider: () => catalog })
    const tools = [{
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }]

    const collect = async (gen: AsyncIterable<StreamChunk>) => {
      const assembler = new BlockAssembler()
      for await (const c of gen) assembler.push(c)
      return assembler.blocks()
    }

    // Turn 1: ordinary request with tools; upstream CLI reports auto-compaction + usage
    const sid = 'session-compaction-e2e'
    await collect(adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: 'person-deepseek-v4-1-flash-261017',
      sessionId: sid as never,
      tools: tools as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: '第一轮任务' }] }] as never,
    }))
    const hostKey = hostSessionKey(sid)
    const hint = shim.sessionCompactionHint(hostKey)
    expect(hint?.upstreamCompacted).toBe(true)
    expect(hint?.lastUpstreamOverheadTokens).toBe(24_000)
    expect(seen[0]!.options.declaredTools).toHaveLength(1)

    // Turn 2: DSH compaction summarization (`purpose: 'compaction'`)
    const summaryBlocks = await collect(adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: 'person-deepseek-v4-1-flash-261017',
      sessionId: sid as never,
      purpose: 'compaction',
      tools: tools as never,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一轮任务' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '普通回复' }],
          source: { provider: DOUBAO_PROVIDER, model: 'person-deepseek-v4-1-flash-261017' },
        },
        { role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }] },
      ] as never,
    }))
    expect(seen[1]!.options.purpose).toBe('compaction')
    expect(seen[1]!.options.continueConversation).toBe(true)
    // Tool emulation MUST be off for compaction summaries: no declaredTools, no tool fence stripping!
    expect(seen[1]!.options.declaredTools).toBeUndefined()
    expect(seen[1]!.prompt).not.toContain('doubao-tool')
    expect(summaryBlocks.some((b) => b.type === 'tool-call')).toBe(false)
    const summaryText = summaryBlocks
      .filter((b): b is Extract<(typeof summaryBlocks)[number], { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('')
    expect(summaryText).toContain('```doubao-tool')

    // Turn 3: Post-compaction turn with `<compacted-summary>` without session/event -> lazy compactSession runs!
    await collect(adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: 'person-deepseek-v4-1-flash-261017',
      sessionId: sid as never,
      tools: tools as never,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '<compacted-summary>\n摘要内容\n</compacted-summary>' }] },
        { role: 'user', content: [{ type: 'text', text: '继续下一步' }] },
      ] as never,
    }))
    expect(compactSession).toHaveBeenCalledTimes(1)
    expect(compactSession).toHaveBeenCalledWith(hostKey, expect.any(AbortSignal))
    expect(seen[2]!.options.continueConversation).toBeUndefined()
    expect(seen[2]!.options.reuseCompactedSection).toBe(true)
    expect(seen[2]!.options.declaredTools).toHaveLength(1)
    expect(hasCompactedCheckpoint([{ role: 'user', content: '<compacted-summary>x</compacted-summary>' }])).toBe(true)
    expect(hasCompactedCheckpoint([{ role: 'user', content: 'ordinary message' }])).toBe(false)
  })

  it('invalidates contractHash after upstream compaction so the next normal turn re-sends the full tool contract', async () => {
    const prompts: string[] = []
    let turn = 0
    const shim = createDoubaoShim({
      resolveCredentials: () => ({ ok: false, pairs: new Map(), error: 'none' }),
      chatImpl: async (prompt) => {
        prompts.push(prompt)
        turn += 1
        return {
          text: `reply-${turn}`,
          conversationId: '3846990000000200',
          thinking: false,
          images: [],
          ...(turn === 1 ? { telemetry: { compacted: true } } : {}),
        }
      },
    })
    shims.push(shim)
    const url = await shim.baseUrl()
    const key = hostSessionKey('contract-reseed')
    const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read file', parameters: { type: 'object' } } }]

    const post = (messages: unknown[]) => fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${shim.token()}`,
        [SESSION_HEADER]: key,
      },
      body: JSON.stringify({ model: 'seed-2-2-preview', stream: false, tools, messages }),
    })

    const r1 = await post([{ role: 'user', content: 't1' }])
    expect(r1.status).toBe(200)
    const r2 = await post([
      { role: 'user', content: 't1' },
      { role: 'assistant', content: 'reply-1' },
      { role: 'user', content: 't2' },
    ])
    expect(r2.status).toBe(200)
    // Because turn 1 reported upstream compaction, turn 2 must re-include the full tool contract!
    expect(prompts[1]).toContain('read_file')
    expect(prompts[1]).toContain('doubao-tool')
    expect(prompts[1]).not.toContain('按前文工具契约继续')
  })

  it('slims oversized historical tool outputs on cold purpose=compaction requests', async () => {
    let capturedPrompt = ''
    const shim = createDoubaoShim({
      resolveCredentials: () => ({ ok: false, pairs: new Map(), error: 'none' }),
      chatImpl: async (prompt) => {
        capturedPrompt = prompt
        return { text: 'summary ok', conversationId: '3846990000000300', thinking: false, images: [] }
      },
    })
    shims.push(shim)
    const url = await shim.baseUrl()
    const hugeToolLog = 'LOG_HEAD_' + 'x'.repeat(12_000) + '_LOG_TAIL'
    const messages = [
      { role: 'user', content: 'start' },
      { role: 'tool', name: 'run_cmd', content: hugeToolLog },
      ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? 'assistant' : 'user', content: `m${i}` })),
      { role: 'user', content: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' },
    ]
    const resp = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${shim.token()}`,
        [SESSION_HEADER]: hostSessionKey('cold-compact'),
        [PURPOSE_HEADER]: 'compaction',
      },
      body: JSON.stringify({ model: 'seed-2-2-preview', stream: false, messages }),
    })
    expect(resp.status).toBe(200)
    expect(capturedPrompt).toContain('已省略')
    expect(capturedPrompt).toContain('LOG_HEAD_')
    expect(capturedPrompt).toContain('_LOG_TAIL')
  })
})

describe('attachDoubaoCompactionSync coordinator', () => {
  function createMockHost(options: { auto?: boolean; tokens?: number; provider?: string; model?: string } = {}) {
    const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
    let currentTokens = options.tokens ?? 50_000
    let replaceGeneration = 0
    let nodes = [0, 1, 2, 3, 4]
    const session: CompactionSessionLike = {
      id: 'dsh-session-42',
      get surface() {
        return { nodes, systemNodes: [{ seq: 0 }], replaceGeneration }
      },
      requestHeader: () => ({
        config: {
          provider: options.provider ?? DOUBAO_PROVIDER,
          model: options.model ?? 'person-deepseek-v4-1-flash-261017',
        },
      }),
    }
    const agent: CompactionAgentLike = { session }
    const emit = async (name: string, ...args: any[]) => {
      const fns = listeners.get(name) ?? []
      if (name === 'agent/pre-step') {
        let idx = 0
        const next = async (): Promise<unknown> => {
          const fn = fns[idx++]
          if (!fn) return { ok: true }
          return fn(args[0], next)
        }
        return next()
      }
      for (const fn of fns) await fn(...args)
      return undefined
    }

    const compactRegion = vi.fn(async () => {
      replaceGeneration += 1
      nodes = [0, 99]
      currentTokens = 25_000
      await emit('session/event', session, { type: 'compaction/end', data: { compactionId: 'cmp-1', turn: 1 } })
      return { compactionId: 'cmp-1' }
    })
    const compactIfNeeded = vi.fn(async () => {
      replaceGeneration += 1
      nodes = [0, 99]
      currentTokens = 25_000
      await emit('session/event', session, { type: 'compaction/end', data: { compactionId: 'cmp-2', turn: 1 } })
      return { compactionId: 'cmp-2' }
    })
    const compactNow = vi.fn(async () => {
      replaceGeneration += 1
      nodes = [0, 99]
      currentTokens = 25_000
      await emit('session/event', session, { type: 'compaction/end', data: { compactionId: 'cmp-3', turn: null } })
      return { compactionId: 'cmp-3' }
    })
    const compaction: CompactionServiceLike = {
      config: { auto: options.auto ?? true, thresholdRatio: 0.9, headroomTokens: 32_768 },
      compactRegion,
      compactIfNeeded,
      compactNow,
    }
    const tokenMeter = {
      measure: () => ({ totalTokens: currentTokens }),
    }
    const childCtx = {
      compaction,
      get: (name: string) => (name === 'tokenMeter' ? tokenMeter : undefined),
      on: (name: string, fn: (...args: any[]) => unknown) => {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {
          const cur = listeners.get(name)
          if (cur) listeners.set(name, cur.filter((x) => x !== fn))
        }
      },
      effect: (_fn: () => () => void) => {},
    }
    const ctx = {
      inject: (names: string[], apply: (child: never) => void) => {
        if (names.includes('compaction')) apply(childCtx as never)
      },
      get: (name: string) => (name === 'tokenMeter' ? tokenMeter : undefined),
      logger: { info: vi.fn(), warn: vi.fn() },
    }
    return {
      ctx,
      session,
      agent,
      emit,
      compactRegion,
      compactIfNeeded,
      compactNow,
      setTokens: (n: number) => { currentTokens = n },
      setNodes: (next: number[]) => { nodes = next },
      listeners,
    }
  }

  it('triggers proactive CLI-aligned compaction at ~206k on 300k_230 and immediately sync-compacts CLI on compaction/end', async () => {
    const host = createMockHost({ tokens: 208_000 })
    const { pool, servers } = makePool({ advertiseCompact: true })
    pools.push(pool)
    const hostKey = hostSessionKey(String(host.session.id))
    await pool.chat('warm history', { sessionKey: hostKey })

    const shim = createDoubaoShim({
      resolveCredentials: () => ({ ok: false, pairs: new Map(), error: 'none' }),
      cliRuntime: { chat: (p, o) => pool.chat(p, o), compactSession: (k, s) => pool.compact(k, s) },
    })
    shims.push(shim)
    const beginSpy = vi.spyOn(shim, 'beginSessionCompactionSync')

    const sync = attachDoubaoCompactionSync(host.ctx, {
      shim,
      cli: {
        hasWarmSession: (k) => pool.hasWarmSession(k),
        compactSession: (k, s) => pool.compact(k, s),
      },
      modelsProvider: () => [
        { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek', reasoning: true, contextWindow: 300_000, memoryProfile: '300k_230' },
      ],
    })

    expect(compactableSpanOf(host.session)).toEqual({ start: 1, end: 4 })

    // 208k is well below DSH's default 267k, yet >= CLI-aligned 206k -> triggers DSH + CLI together!
    await host.emit('agent/pre-step', {
      agent: host.agent,
      signal: new AbortController().signal,
      modelSelection: { provider: DOUBAO_PROVIDER, model: 'person-deepseek-v4-1-flash-261017' },
    })

    expect(host.compactRegion).toHaveBeenCalledTimes(1)
    expect(host.compactRegion).toHaveBeenCalledWith(1, 4, host.agent, expect.any(AbortSignal))
    expect(beginSpy).toHaveBeenCalledTimes(1)
    // Wait for queued `/compact` RPC on the fake ACP server to complete
    await vi.waitFor(() => {
      expect(servers[0]!.prompts).toContain('/compact')
    })
    expect(servers[0]!.killed).toBe(false)
    sync.dispose()
  })

  it('syncs DSH immediately when upstream CLI auto-compacts mid-loop (pre-step) or on turn idle (compactNow with busy fallback)', async () => {
    const host = createMockHost({ tokens: 80_000 })
    const hostKey = hostSessionKey(String(host.session.id))
    let upstreamCompacted = true
    const shimStub = {
      sessionCompactionHint: (k: string) => (k === hostKey ? { upstreamCompacted, continuationTurns: 5 } : undefined),
      clearUpstreamCompaction: (k: string) => { if (k === hostKey) upstreamCompacted = false },
      beginSessionCompactionSync: vi.fn(),
    }
    const cliStub = {
      hasWarmSession: () => true,
      compactSession: vi.fn(async () => ({ ok: true, mode: 'acp-section' as const })),
    }

    const sync = attachDoubaoCompactionSync(host.ctx, {
      shim: shimStub,
      cli: cliStub,
      modelsProvider: () => [{ id: 'seed-2-2-preview', name: '2.2', reasoning: true, contextWindow: 256_000, memoryProfile: '256k' }],
    })

    // Case 1: compactNow throws ManualCompactionError('busy') on idle -> flag stays set -> agent/pre-step catches it!
    host.compactNow.mockRejectedValueOnce(Object.assign(new Error('busy'), { name: 'ManualCompactionError', code: 'busy' }))
    await host.emit('agent/status', { agent: host.agent, status: 'idle' })
    await vi.waitFor(() => expect(host.compactNow).toHaveBeenCalledTimes(1))
    expect(upstreamCompacted).toBe(true)

    await host.emit('agent/pre-step', {
      agent: host.agent,
      signal: new AbortController().signal,
      modelSelection: { provider: DOUBAO_PROVIDER, model: 'seed-2-2-preview' },
    })
    expect(host.compactRegion).toHaveBeenCalledTimes(1)
    expect(upstreamCompacted).toBe(false)
    expect(cliStub.compactSession).toHaveBeenCalledTimes(1)

    // Case 2: fresh turn finishes cleanly after CLI auto-compacted -> idle compactNow runs immediately!
    upstreamCompacted = true
    host.setNodes([0, 10, 11, 12])
    await host.emit('agent/status', { agent: host.agent, status: 'idle' })
    await vi.waitFor(() => expect(host.compactNow).toHaveBeenCalledTimes(2))
    expect(upstreamCompacted).toBe(false)
    expect(cliStub.compactSession).toHaveBeenCalledTimes(2)

    sync.dispose()
  })

  it('respects compaction.config.auto=false for automatic triggers while still syncing CLI on manual /compact', async () => {
    const host = createMockHost({ auto: false, tokens: 240_000 })
    const hostKey = hostSessionKey(String(host.session.id))
    const cliStub = {
      hasWarmSession: () => true,
      compactSession: vi.fn(async () => ({ ok: true, mode: 'acp-section' as const })),
    }
    const shimStub = {
      sessionCompactionHint: () => ({ upstreamCompacted: true, continuationTurns: 10 }),
      clearUpstreamCompaction: vi.fn(),
      beginSessionCompactionSync: vi.fn(),
    }

    const sync = attachDoubaoCompactionSync(host.ctx, {
      shim: shimStub,
      cli: cliStub,
      modelsProvider: () => [{ id: 'person-deepseek-v4-1-flash-261017', name: 'DS', reasoning: true, contextWindow: 300_000, memoryProfile: '300k_230' }],
    })

    // Auto pre-step and idle triggers MUST NOT run when auto=false
    await host.emit('agent/pre-step', {
      agent: host.agent,
      signal: new AbortController().signal,
      modelSelection: { provider: DOUBAO_PROVIDER, model: 'person-deepseek-v4-1-flash-261017' },
    })
    await host.emit('agent/status', { agent: host.agent, status: 'idle' })
    expect(host.compactRegion).not.toHaveBeenCalled()
    expect(host.compactNow).not.toHaveBeenCalled()

    // Manual `/compact` emitting `compaction/end` MUST still sync CLI!
    await host.emit('session/event', host.session, { type: 'compaction/end', data: { compactionId: 'manual-1', turn: null } })
    expect(cliStub.compactSession).toHaveBeenCalledWith(hostKey, undefined)
    expect(shimStub.beginSessionCompactionSync).toHaveBeenCalledTimes(1)

    sync.dispose()
  })

  it('clears stale upstream compaction marker when switching away from Doubao and detaches listeners on dispose', async () => {
    const host = createMockHost({ tokens: 240_000 })
    const hostKey = hostSessionKey(String(host.session.id))
    const clearSpy = vi.fn()
    const sync = attachDoubaoCompactionSync(host.ctx, {
      shim: {
        sessionCompactionHint: () => ({ upstreamCompacted: true, continuationTurns: 2 }),
        clearUpstreamCompaction: clearSpy,
        beginSessionCompactionSync: vi.fn(),
      },
      cli: {
        hasWarmSession: () => true,
        compactSession: vi.fn(async () => ({ ok: true, mode: 'acp-section' as const })),
      },
      modelsProvider: () => [],
    })

    await host.emit('agent/pre-step', {
      agent: host.agent,
      signal: new AbortController().signal,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-chat' },
    })
    expect(clearSpy).toHaveBeenCalledWith(hostKey)
    expect(host.compactRegion).not.toHaveBeenCalled()

    sync.dispose()
    expect(host.listeners.get('agent/pre-step')).toEqual([])
    expect(host.listeners.get('session/event')).toEqual([])
    expect(host.listeners.get('agent/status')).toEqual([])
  })
})
