import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACP_POOL_MAX_SESSIONS, ACP_SESSION_IDLE_TTL_MS, ACP_TURN_MAX_MS, DoubaoAcpPool, type AcpChatCallOptions } from '../src/doubao-acp-pool.ts'
import {
  __setAcpChatImplForTests,
  __setCliProcessImplForTests,
  cliChat,
} from '../src/doubao-cli-upstream.ts'
import { DoubaoStatsTracker } from '../src/doubao-stats.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import type { DoubaoModelInfo } from '../src/doubao-catalog.ts'
import type { ChatRequestOptions, DoubaoChatResult, StreamCallbacks } from '../src/doubao-types.ts'

interface FakeAcpServerOptions {
  initialModel?: string
  initialEffort?: string
  failEffortValues?: string[]
  onPrompt?: (
    srv: FakeAcpServer,
    promptText: string,
    reply: (result: unknown, error?: unknown) => void,
  ) => void
}

class FakeAcpServer {
  readonly child: ChildProcess
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly received: Record<string, unknown>[] = []
  readonly prompts: string[] = []
  readonly sessionNewCount = { value: 0 }
  readonly acpSessionId: string
  settings: Record<string, string>
  exitCode: number | null = null
  signalCode: string | null = null
  killed = false
  private activeReply: ((result: unknown) => void) | undefined
  private buf = ''
  private readonly opts: FakeAcpServerOptions

  constructor(index: number, opts: FakeAcpServerOptions = {}) {
    this.opts = opts
    this.acpSessionId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    this.settings = {
      model: opts.initialModel ?? 'person-deepseek-v4-1-flash-261017',
      effort: opts.initialEffort ?? 'max',
      _permissions: 'ask_always',
    }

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
      stdoutSafeEnd(self)
      setTimeout(() => self.child.emit('close', 1), 0)
      return true
    })
    this.child = Object.assign(new EventEmitter(), {
      stdout: this.stdout,
      stderr: this.stderr,
      stdin,
      pid: 510000 + index,
      get exitCode() { return self.exitCode },
      get signalCode() { return self.signalCode },
      kill,
      unref: () => {},
    }) as unknown as ChildProcess
  }

  respond(id: unknown, result: unknown, error?: unknown): void {
    this.sendLine(error !== undefined
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result })
  }

  notify(update: Record<string, unknown>, sessionId = this.acpSessionId): void {
    this.sendLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    })
  }

  requestFromServer(method: string, params: Record<string, unknown>, id = 99001): void {
    this.sendLine({ jsonrpc: '2.0', id, method, params })
  }

  sendLine(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  private onMessage(msg: Record<string, unknown>): void {
    this.received.push(msg)
    const method = typeof msg['method'] === 'string' ? msg['method'] : ''
    const id = msg['id']

    // Notification from pool (session/cancel)
    if (method !== '' && id === undefined) {
      if (method === 'session/cancel' && this.activeReply) {
        const r = this.activeReply
        this.activeReply = undefined
        r({ stopReason: 'cancelled' })
      }
      return
    }

    // Response from pool to a server-originated request — recorded above, no action.
    if (method === '') return

    const params = (msg['params'] ?? {}) as Record<string, unknown>
    switch (method) {
      case 'initialize':
        this.respond(id, { protocolVersion: 1 })
        return
      case 'session/new': {
        this.sessionNewCount.value += 1
        this.respond(id, {
          sessionId: this.acpSessionId,
          configOptions: [
            { id: 'model', currentValue: this.settings['model'] },
            { id: 'effort', currentValue: this.settings['effort'] },
            { id: '_permissions', currentValue: 'ask_always' },
          ],
          models: { currentModelId: this.settings['model'] },
        })
        return
      }
      case 'session/set_config_option': {
        const cfgId = String(params['configId'])
        const value = String(params['value'])
        if (cfgId === 'effort' && this.opts.failEffortValues?.includes(value)) {
          this.respond(id, undefined, { code: -32602, message: 'Unknown configuration.' })
          return
        }
        this.settings[cfgId] = value
        this.respond(id, {
          configOptions: [
            { id: 'model', currentValue: this.settings['model'] },
            { id: 'effort', currentValue: this.settings['effort'] },
          ],
        })
        return
      }
      case 'session/prompt': {
        const blocks = params['prompt'] as Array<{ type: string; text: string }>
        const promptText = blocks.map((b) => b.text).join('')
        this.prompts.push(promptText)
        const reply = (result: unknown, error?: unknown): void => {
          this.activeReply = undefined
          this.respond(id, result, error)
        }
        this.activeReply = (res) => reply(res)
        if (this.opts.onPrompt) {
          this.opts.onPrompt(this, promptText, reply)
          return
        }
        setTimeout(() => {
          this.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好，' } })
          this.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '世界' } })
          reply({ stopReason: 'end_turn' })
        }, 5)
        return
      }
      default:
        this.respond(id, undefined, { code: -32601, message: 'Method not found' })
    }
  }
}

function stdoutSafeEnd(s: FakeAcpServer): void {
  try { s.stdout.end() } catch { /* noop */ }
}

const pools: DoubaoAcpPool[] = []
const shims: DoubaoShim[] = []
let serverSeq = 0

function makePool(
  opts: FakeAcpServerOptions & { maxSessions?: number; idleTtlMs?: number; timeoutMs?: number; maxTurnMs?: number } = {},
  hooks: { onSpawn?: (srv: FakeAcpServer) => void } = {},
): { pool: DoubaoAcpPool; servers: FakeAcpServer[]; killSpy: ReturnType<typeof vi.fn> } {
  const servers: FakeAcpServer[] = []
  const killSpy = vi.fn()
  const fakeSpawn = (() => {
    const srv = new FakeAcpServer(++serverSeq, opts)
    servers.push(srv)
    hooks.onSpawn?.(srv)
    return srv.child
  }) as unknown as typeof SpawnType

  const pool = new DoubaoAcpPool({
    spawn: fakeSpawn,
    bin: 'fake-doubao',
    cwd: process.cwd(),
    env: () => ({ ...process.env }),
    enqueue: (fn) => fn(),
    killProcessTree: (c) => {
      killSpy(c)
      try { c.kill('SIGKILL') } catch { /* noop */ }
    },
    timeoutMs: opts.timeoutMs ?? 5_000,
    ...(opts.maxTurnMs !== undefined ? { maxTurnMs: opts.maxTurnMs } : {}),
    readDbValues: () => {
      const values: Record<string, unknown> = {}
      for (const s of servers) {
        if (!s.killed && s.prompts.length > 0) {
          values[`acp:session:${s.acpSessionId}`] = JSON.stringify(JSON.stringify({
            id: s.acpSessionId,
            cwd: process.cwd(),
            conversationId: String(38_462_600_000_000_000n + BigInt(serverSeq)),
          }))
        }
      }
      // Give deterministic per-server numeric ids based on index.
      for (let i = 0; i < servers.length; i++) {
        const s = servers[i]!
        if (!s.killed && s.prompts.length > 0) {
          values[`acp:session:${s.acpSessionId}`] = JSON.stringify(JSON.stringify({
            id: s.acpSessionId,
            conversationId: String(38462600000000000 + i),
          }))
        }
      }
      return values
    },
  }, {
    ...(opts.maxSessions !== undefined ? { maxSessions: opts.maxSessions } : {}),
    ...(opts.idleTtlMs !== undefined ? { idleTtlMs: opts.idleTtlMs } : {}),
  })
  pools.push(pool)
  return { pool, servers, killSpy }
}

afterEach(async () => {
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  for (const p of pools.splice(0)) p.dispose()
  for (const s of shims.splice(0)) await s.close()
})

describe('DoubaoAcpPool — warm ACP session reuse & isolation', () => {
  it('reuses one warm process & session for continuations, sends delta only, and resolves numeric conversationId', async () => {
    const { pool, servers } = makePool()
    const deltas1: string[] = []
    const r1 = await pool.chat('第一轮完整历史', {
      sessionKey: 's1',
      modelId: 'seed-2-2-preview',
      effort: 'low',
      callbacks: { onText: (d) => deltas1.push(d) },
    })
    expect(servers).toHaveLength(1)
    expect(deltas1.join('')).toBe('你好，世界')
    expect(r1.text).toBe('你好，世界')
    expect(r1.conversationId).toBe('38462600000000000')

    // Model/effort set once on turn 1 (differs from default person-* / max).
    const setCfgCalls1 = servers[0]!.received.filter((m) => m['method'] === 'session/set_config_option')
    expect(setCfgCalls1).toHaveLength(2)

    const deltas2: string[] = []
    const r2 = await pool.chat('第二轮增量', {
      sessionKey: 's1',
      continueConversation: true,
      conversationId: r1.conversationId,
      fallbackPrompt: '不应该发送的完整历史',
      modelId: 'seed-2-2-preview',
      effort: 'low',
      callbacks: { onText: (d) => deltas2.push(d) },
    })
    expect(servers).toHaveLength(1) // Same process, no cold restart!
    expect(servers[0]!.sessionNewCount.value).toBe(1) // session/new called once!
    expect(servers[0]!.prompts).toHaveLength(2)
    expect(servers[0]!.prompts[0]).toBe('第一轮完整历史')
    expect(servers[0]!.prompts[1]).toBe('第二轮增量') // Delta only!
    // Model/effort unchanged -> zero extra set_config_option RPCs.
    expect(servers[0]!.received.filter((m) => m['method'] === 'session/set_config_option')).toHaveLength(2)
    expect(r2.text).toBe('你好，世界')
    expect(r2.conversationId).toBe(r1.conversationId)
  })

  it('updates model on warm session only when changed and tolerates unsupported effort rungs', async () => {
    const { pool, servers } = makePool({ failEffortValues: ['xhigh'] })
    await pool.chat('turn 1', { sessionKey: 'm1', modelId: 'seed-2-2-preview', effort: 'low' })
    const r2 = await pool.chat('turn 2 换模型', {
      sessionKey: 'm1',
      continueConversation: true,
      modelId: 'person-kimi-k3-2-flash',
      effort: 'xhigh', // Model doesn't support xhigh -> set_config_option fails, turn must still succeed.
    })
    expect(servers).toHaveLength(1)
    expect(r2.text).toBe('你好，世界')
    expect(servers[0]!.settings['model']).toBe('person-kimi-k3-2-flash')
  })

  it('forwards agent_thought_chunk to onThinking and returns reasoningText', async () => {
    const { pool } = makePool({
      onPrompt: (srv, _p, reply) => {
        srv.notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '让我想一想' } })
        srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终答案' } })
        reply({ stopReason: 'end_turn' })
      },
    })
    const thoughts: string[] = []
    const texts: string[] = []
    const r = await pool.chat('q', {
      sessionKey: 't1',
      callbacks: { onThinking: (d) => thoughts.push(d), onText: (d) => texts.push(d) },
    })
    expect(thoughts.join('')).toBe('让我想一想')
    expect(texts.join('')).toBe('最终答案')
    expect(r.thinking).toBe(true)
    expect(r.reasoningText).toBe('让我想一想')
  })

  it('replaces old session when continuation is false (compaction/new thread) and uses fallbackPrompt on cold continuation', async () => {
    const { pool, servers, killSpy } = makePool()
    await pool.chat('旧历史', { sessionKey: 'c1' })
    // Local compaction happened -> shim says continueConversation: false.
    await pool.chat('压缩后的新历史', { sessionKey: 'c1', continueConversation: false })
    expect(servers).toHaveLength(2)
    expect(servers[0]!.killed).toBe(true)
    expect(killSpy).toHaveBeenCalled()
    expect(servers[1]!.prompts[0]).toBe('压缩后的新历史')

    // Simulate cold pool (fresh pool instance) on a continuation turn:
    const fresh = makePool()
    await fresh.pool.chat('增量：继续往下说', {
      sessionKey: 'c1',
      continueConversation: true,
      conversationId: '38462000000000000',
      fallbackPrompt: '全量重放历史：第1轮...第2轮...\n增量：继续往下说',
    })
    expect(fresh.servers[0]!.prompts[0]).toContain('全量重放历史')
  })

  it('answers permission requests with cancelled outcome and other server requests with -32601', async () => {
    const { pool, servers } = makePool({
      onPrompt: (srv, _p, reply) => {
        srv.requestFromServer('session/request_permission', { sessionId: srv.acpSessionId, toolCall: { title: 'Bash' } }, 777)
        srv.requestFromServer('fs/read_text_file', { path: '/etc/passwd' }, 778)
        setTimeout(() => {
          srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
          reply({ stopReason: 'end_turn' })
        }, 15)
      },
    })
    const r = await pool.chat('需要权限的请求', { sessionKey: 'p1' })
    expect(r.text).toBe('done')
    const permResp = servers[0]!.received.find((m) => m['id'] === 777)
    const fsResp = servers[0]!.received.find((m) => m['id'] === 778)
    expect((permResp?.['result'] as { outcome: { outcome: string } }).outcome.outcome).toBe('cancelled')
    expect((fsResp?.['error'] as { code: number }).code).toBe(-32601)
  })

  it('auto-allows read-only Read permission inside workspace (including localized title) and declines outside', async () => {
    const { pool, servers } = makePool({
      onPrompt: (srv, _p, reply) => {
        srv.requestFromServer('session/request_permission', {
          sessionId: srv.acpSessionId,
          toolCall: { title: '读取文件内容', kind: 'read', rawInput: { file_path: join(process.cwd(), 'uploads', 'cat.png') } },
          options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
        }, 801)
        srv.requestFromServer('session/request_permission', {
          sessionId: srv.acpSessionId,
          toolCall: { title: '读取文件内容', kind: 'read', rawInput: { file_path: join(process.cwd(), '..', 'outside-secret.png') } },
          options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
        }, 802)
        srv.requestFromServer('session/request_permission', {
          sessionId: srv.acpSessionId,
          toolCall: { title: 'Edit', kind: 'edit', rawInput: { file_path: join(process.cwd(), 'a.txt') } },
          options: [{ optionId: 'allow_once', kind: 'allow_once' }],
        }, 803)
        setTimeout(() => {
          srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
          reply({ stopReason: 'end_turn' })
        }, 15)
      },
    })
    await pool.chat('看图', { sessionKey: 'read-perm' })
    const r801 = servers[0]!.received.find((m) => m['id'] === 801)
    const r802 = servers[0]!.received.find((m) => m['id'] === 802)
    const r803 = servers[0]!.received.find((m) => m['id'] === 803)
    expect(r801?.['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } })
    expect((r802?.['result'] as { outcome: { outcome: string } }).outcome.outcome).toBe('cancelled')
    expect((r803?.['result'] as { outcome: { outcome: string } }).outcome.outcome).toBe('cancelled')
  })

  it('sends session/cancel on abort and rejects with AbortError', async () => {
    const { pool, servers } = makePool({
      onPrompt: () => { /* never replies unless cancelled */ },
    })
    const ac = new AbortController()
    const p = pool.chat('长任务', { sessionKey: 'a1', signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    expect(servers[0]!.received.some((m) => m['method'] === 'session/cancel')).toBe(true)
  })

  it('evicts LRU idle session child when exceeding maxSessions and never reuses evicted session', async () => {
    const { pool, servers } = makePool({ maxSessions: 2 })
    await pool.chat('s1', { sessionKey: 's1' })
    await pool.chat('s2', { sessionKey: 's2' })
    expect(pool.size).toBe(2)
    await pool.chat('s3', { sessionKey: 's3' }) // Evicts s1
    expect(servers).toHaveLength(3)
    expect(servers[0]!.killed).toBe(true)
    expect(servers[1]!.killed).toBe(false)
    expect(servers[2]!.killed).toBe(false)
    expect(pool.size).toBe(2)

    // s1 later gets a new prompt -> creates fresh warm session (old s2 evicted).
    await pool.chat('s1 再来一轮', { sessionKey: 's1', continueConversation: true, fallbackPrompt: 's1 完整历史重放' })
    expect(servers).toHaveLength(4)
    expect(servers[1]!.killed).toBe(true)
    expect(servers[3]!.prompts[0]).toBe('s1 完整历史重放')
  })

  it('keeps larger warm pool defaults and resets idle turn timer on streaming updates', async () => {
    expect(ACP_POOL_MAX_SESSIONS).toBeGreaterThanOrEqual(8)
    expect(ACP_SESSION_IDLE_TTL_MS).toBeGreaterThanOrEqual(60 * 60 * 1000)
    expect(ACP_TURN_MAX_MS).toBe(0)

    const { pool } = makePool({
      timeoutMs: 80,
      onPrompt: (srv, _p, reply) => {
        // Emit 3 chunks spaced 50ms apart (total ~170ms > 80ms idle timeout).
        let count = 0
        const iv = setInterval(() => {
          count++
          srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `chunk${count}-` } })
          if (count >= 3) {
            clearInterval(iv)
            reply({ stopReason: 'end_turn' })
          }
        }, 50)
      },
    })
    const res = await pool.chat('长流式任务', { sessionKey: 'stream-keepalive' })
    expect(res.text).toBe('chunk1-chunk2-chunk3-')
  })
})

describe('cliChat — ACP primary with safe `-p` fallback', () => {
  function installFakePSpawn(text = '-p 兜底成功', sessionId = '3846999'): Array<{ args: string[]; input: string }> {
    const calls: Array<{ args: string[]; input: string }> = []
    const fakeSpawn = ((_bin: string, args: string[]) => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let input = ''
      const stdin = new Writable({
        write(chunk, _enc, cb) { input += chunk.toString('utf8'); cb() },
      })
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        stdin,
        pid: 520001,
        kill: vi.fn(() => true),
        unref: () => {},
      }) as unknown as ChildProcess
      const rec = { args: [...args], input: '' }
      calls.push(rec)
      stdin.on('finish', () => {
        rec.input = input
        const lines = [
          { type: 'system', subtype: 'init', session_id: sessionId },
          { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
          { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: { type: 'text', content: text } },
        ]
        for (const l of lines) stdout.write(`${JSON.stringify(l)}\n`)
        stdout.end()
        stderr.end()
        setTimeout(() => child.emit('close', 0), 0)
      })
      return child
    }) as unknown as typeof import('node:child_process').spawn
    __setCliProcessImplForTests({ spawn: fakeSpawn })
    return calls
  }

  it('uses ACP result directly when ACP succeeds and forwards sessionKey / model / clamped effort', async () => {
    const calls = installFakePSpawn('不应走到 -p')
    const seen: Array<{ prompt: string; options: AcpChatCallOptions }> = []
    __setAcpChatImplForTests(async (prompt, options) => {
      seen.push({ prompt, options })
      options.callbacks?.onText?.('ACP 回复')
      return { text: 'ACP 回复', conversationId: '38462001', thinking: false, images: [] }
    })
    const deltas: string[] = []
    const r = await cliChat('你好', {
      modelKey: 'seed-2-2-preview',
      reasoningLevel: 'mid',
      sessionKey: 'sk-1',
      callbacks: { onText: (d) => deltas.push(d) },
    })
    expect(r.text).toBe('ACP 回复')
    expect(r.conversationId).toBe('38462001')
    expect(deltas.join('')).toBe('ACP 回复')
    expect(seen[0]!.options.modelId).toBe('seed-2-2-preview')
    expect(seen[0]!.options.effort).toBe('medium')
    expect(seen[0]!.options.sessionKey).toBe('sk-1')
    expect(calls).toHaveLength(0) // No `-p` process spawned.
  })

  it('falls back to `-p` without --resume (full fallbackPrompt) when ACP fails before any text output', async () => {
    const calls = installFakePSpawn('新线程兜底答案', '3846888')
    __setAcpChatImplForTests(async () => {
      throw new Error('ACP child process exited unexpectedly')
    })
    const deltas: string[] = []
    const r = await cliChat('增量提问', {
      conversationId: '3846111',
      continueConversation: true,
      fallbackPrompt: '完整历史前缀\n增量提问',
      callbacks: { onText: (d) => deltas.push(d) },
    })
    expect(r.text).toBe('新线程兜底答案')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).not.toContain('--resume')
    expect(calls[0]!.input).toContain('完整历史前缀')
    expect(deltas.join('')).toBe('新线程兜底答案')
  })

  it('never falls back to `-p` once ACP already emitted text (prevents duplicate output)', async () => {
    const calls = installFakePSpawn('不该出现')
    __setAcpChatImplForTests(async (_p, options) => {
      options.callbacks?.onText?.('半截回复')
      throw new Error('stream broke halfway')
    })
    await expect(cliChat('你好', { callbacks: { onText: () => {} } })).rejects.toThrow('半截回复'.length > 0 ? /stream broke|ACP/ : /./)
    expect(calls).toHaveLength(0)
  })

  it('propagates user AbortError from ACP without falling back to `-p`', async () => {
    const calls = installFakePSpawn('不该出现')
    __setAcpChatImplForTests(async () => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    })
    await expect(cliChat('你好')).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toHaveLength(0)
  })
})

describe('DoubaoStatsTracker — effective throughput instead of broken decodeMs TPS', () => {
  const usage = (tokens: number) => ({
    promptTokens: 100,
    uncachedInputTokens: 100,
    cachedInputTokens: 0,
    completionTokens: tokens,
    reasoningTokens: 0,
    answerTokens: tokens,
    toolCallTokens: 0,
    totalTokens: 100 + tokens,
    openai: {
      prompt_tokens: 100,
      completion_tokens: tokens,
      total_tokens: 100 + tokens,
    },
  })

  it('computes tps/avgTps from end-to-end durationMs (burst output with tiny decodeMs never yields thousands of tok/s)', () => {
    const tracker = new DoubaoStatsTracker()
    // Real shape from CLI: 200 tokens burst out in 80ms after 12s pipeline; decodeMs=80 -> old TPS was 2500 tok/s!
    tracker.recordSuccess({
      model: 'm', stream: true, continuation: false,
      usage: usage(200), ttftMs: 12_000, durationMs: 12_500, decodeMs: 80,
    })
    expect(tracker.snapshot().lastTurn?.tps).toBe(16) // 200 / 12.5s = 16.0 tok/s
    expect(tracker.snapshot().totals.avgTps).toBe(16)
  })

  it('returns finite non-null tps on non-streaming turns (decodeMs=0) and ignores failed durations in avgTps', () => {
    const tracker = new DoubaoStatsTracker()
    // Non-streaming shim passes decodeMs: 0 and ttftMs: null — old code returned tps=null -> '--'.
    tracker.recordSuccess({
      model: 'm', stream: false, continuation: false,
      usage: usage(60), ttftMs: null, durationMs: 3_000, decodeMs: 0,
    })
    expect(tracker.snapshot().lastTurn?.tps).toBe(20)

    // A 60s failed request must NOT dilute throughput denominator.
    tracker.recordFailure({ model: 'm', durationMs: 60_000 })
    tracker.recordSuccess({
      model: 'm', stream: true, continuation: true,
      usage: usage(100), ttftMs: 5_000, durationMs: 5_000, decodeMs: 0, // burst arrival, decodeMs = 0
    })
    const snap = tracker.snapshot()
    expect(snap.lastTurn?.tps).toBe(20)
    // (60 + 100) tokens / (3s + 5s) = 20 tok/s
    expect(snap.totals.avgTps).toBe(20)

    tracker.reset()
    expect(tracker.snapshot().totals.avgTps).toBeNull()
    expect(tracker.snapshot().lastTurn).toBeNull()
  })

  it('safely returns null when durationMs <= 0 or tokens == 0 without NaN/Infinity', () => {
    const tracker = new DoubaoStatsTracker()
    tracker.recordSuccess({
      model: 'm', stream: true, continuation: false,
      usage: usage(0), ttftMs: null, durationMs: 0, decodeMs: 0,
    })
    expect(tracker.snapshot().lastTurn?.tps).toBeNull()
    expect(tracker.snapshot().totals.avgTps).toBeNull()
  })

  it('records non-null tps in shim for both streaming and non-streaming responses with mock chatImpl', async () => {
    const catalog: DoubaoModelInfo[] = [{ id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', reasoning: false, contextWindow: 256_000 }]
    const chatImpl = async (
      _prompt: string,
      options: ChatRequestOptions & { callbacks?: StreamCallbacks } = {},
    ): Promise<DoubaoChatResult> => {
      await new Promise((r) => setTimeout(r, 8))
      options.callbacks?.onText?.('答案')
      return { text: '答案', thinking: false, images: [], conversationId: '38462777' }
    }
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    const base = await shim.baseUrl()

    // Non-streaming
    const res1 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'seed-2-2-preview', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res1.status).toBe(200)
    await res1.json()

    // Streaming
    const res2 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'seed-2-2-preview', stream: true, messages: [{ role: 'user', content: 'hi 再来一次' }] }),
    })
    expect(res2.status).toBe(200)
    await res2.text()

    const snap = shim.stats()
    expect(snap.totals.succeeded).toBe(2)
    expect(snap.totals.avgTps).not.toBeNull()
    expect(Number.isFinite(snap.totals.avgTps!)).toBe(true)
    expect(snap.totals.avgTps!).toBeGreaterThan(0)
  })
})
