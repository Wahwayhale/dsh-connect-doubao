import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACP_POOL_MAX_SESSIONS, ACP_SESSION_IDLE_TTL_MS, ACP_TURN_MAX_MS, DoubaoAcpPool, type AcpChatCallOptions } from '../src/doubao-acp-pool.ts'
import { CLI_KILL_WAIT_MS, CLI_STDIO_DRAIN_MS } from '../src/doubao-cli-process.ts'
import { CLI_MAX_FRAME_BYTES } from '../src/doubao-cli-transport.ts'
import { isRetryableFailure } from '../src/doubao-types.ts'
import {
  __setAcpChatImplForTests,
  __setCliProcessImplForTests,
  createCliRuntime,
  cliChat,
  enqueueCliTurn,
} from '../src/doubao-cli-upstream.ts'
import { DoubaoStatsTracker } from '../src/doubao-stats.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import type { DoubaoModelInfo } from '../src/doubao-catalog.ts'
import type { ChatRequestOptions, DoubaoChatResult, StreamCallbacks } from '../src/doubao-types.ts'

interface FakeAcpServerOptions {
  stallAt?: string
  initialModel?: string
  initialEffort?: string
  effortAfterModelChange?: string
  failEffortValues?: string[]
  rejectMode?: boolean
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

    if (method === this.opts.stallAt) return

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
      case 'session/set_mode':
        if (this.opts.rejectMode) this.respond(id, undefined, { code: -32601, message: 'Method not found' })
        else this.respond(id, {})
        return
      case 'session/set_config_option': {
        const cfgId = String(params['configId'])
        const value = String(params['value'])
        if (cfgId === 'effort' && this.opts.failEffortValues?.includes(value)) {
          this.respond(id, undefined, { code: -32602, message: 'Unknown configuration.' })
          return
        }
        this.settings[cfgId] = value
        if (cfgId === 'model' && this.opts.effortAfterModelChange) {
          this.settings['effort'] = this.opts.effortAfterModelChange
        }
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
  hooks: { onSpawn?: (srv: FakeAcpServer) => void; extraSkillDirs?: () => string[]; enqueue?: typeof enqueueCliTurn } = {},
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
    ...(hooks.extraSkillDirs ? { extraSkillDirs: hooks.extraSkillDirs } : {}),
    bin: 'fake-doubao',
    cwd: process.cwd(),
    env: () => ({ ...process.env }),
    enqueue: hooks.enqueue ?? (fn => fn()),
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
  vi.useRealTimers()
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  for (const p of pools.splice(0)) p.dispose()
  for (const s of shims.splice(0)) await s.close()
})

describe('DoubaoAcpPool — warm ACP session reuse & isolation', () => {
  it('keeps independent warm workers for the same session key in separate plugin mounts', async () => {
    const servers: FakeAcpServer[] = []
    const spawn = ((bin: string) => {
      if (bin === 'taskkill') return Object.assign(new EventEmitter(), { unref() {} })
      const server = new FakeAcpServer(++serverSeq)
      servers.push(server)
      return server.child
    }) as unknown as typeof SpawnType
    __setCliProcessImplForTests({ spawn, useAcp: true })
    const first = createCliRuntime()
    const second = createCliRuntime()
    try {
      expect(first.read().activeCount).toBe(0)
      expect(servers).toHaveLength(0)
      await first.chat('a', { sessionKey: 'same' })
      await second.chat('b', { sessionKey: 'same' })
      expect(servers).toHaveLength(2)
      expect(first.read().activeCount).toBe(1)
      first.dispose()
      expect(first.read().activeCount).toBe(0)
      expect(second.read().activeCount).toBe(1)
      expect(servers.map(s => s.killed)).toEqual([true, false])
      expect(second.reset(true).activeCount).toBe(0)
    } finally { first.dispose(); second.dispose() }
  })

  it('distinguishes verified cloud IDs from local ACP handles across CLI account directories', async () => {
    const root = join(process.env.LOCALAPPDATA!, 'doubao_cli', 'doubao-cli-pc-login')
    const write = (user: string, session: string, conversationId: string | number) => {
      const dir = join(root, user)
      mkdirSync(dir, { recursive: true })
      const row = JSON.stringify({ conversationId })
      writeFileSync(join(dir, 'db_storage.json'), JSON.stringify({ values: { [`acp:session:${session}`]: row } }))
    }
    const server = new FakeAcpServer(++serverSeq)
    const pool = new DoubaoAcpPool({
      spawn: (() => server.child) as unknown as typeof SpawnType,
      bin: 'fake', cwd: process.cwd(), env: () => ({}), enqueue: fn => fn(),
      killProcessTree: child => { child.kill() }, timeoutMs: 5_000,
    })
    pools.push(pool)
    const sessionKey = 'db-lookup'
    const id = server.acpSessionId
    const resume = { sessionKey, continueConversation: true, conversationId: id }
    const local = { conversationId: id, localConversationId: true }
    write('001', id, '12345678901234567')
    write('002', id, '12345678901234568')
    expect(await pool.chat('ambiguous', { sessionKey })).toMatchObject(local)
    write('001', 'unrelated', '12345678901234567')
    write('002', id, Number('12345678901234568'))
    expect(await pool.chat('unsafe numeric ID', resume)).toMatchObject(local)
    write('002', id, '12345678901234568')
    const resolved = await pool.chat('correct record', resume)
    expect(resolved.conversationId).toBe('12345678901234568')
    expect(resolved.localConversationId).toBeUndefined()
  })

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

  it('restarts only when effective skill directories change and replays the full transcript', async () => {
    let dirs = [process.cwd()]
    const { pool, servers } = makePool({}, { extraSkillDirs: () => dirs })
    const first = await pool.chat('first', { sessionKey: 'skills' })
    const next = { sessionKey: 'skills', continueConversation: true, conversationId: first.conversationId, fallbackPrompt: 'full' }
    dirs = [process.cwd(), '.', 'missing-dir', 'package.json']
    await pool.chat('delta', next)
    expect(servers).toHaveLength(1)
    dirs = []
    const result = await pool.chat('new delta', next)
    expect(result.replayedHistory).toBe(true)
    expect(servers[0]!.killed).toBe(true)
    expect(servers[1]!.prompts).toEqual(['full'])
  })

  it('never sends a plan prompt to an ACP session that rejected the mode switch', async () => {
    const { pool, servers } = makePool({ rejectMode: true })
    await expect(pool.chat('plan only', { mode: 'plan' })).rejects.toThrow()
    expect(servers[0]!.prompts).toEqual([])
    expect(servers[0]!.killed).toBe(true)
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

  it('reapplies effort after a model reset and never caches a rejected change as successful', async () => {
    const rejected = ['xhigh']
    const { pool, servers } = makePool({ initialEffort: 'high', effortAfterModelChange: 'low', failEffortValues: rejected })
    const key = { sessionKey: 'switch' }
    await pool.chat('one', { ...key, effort: 'high' })
    const warm = { ...key, continueConversation: true, modelId: 'other' }
    await pool.chat('two', { ...warm, effort: 'high' })
    expect(servers[0]!.settings['effort']).toBe('high')
    await pool.chat('three', { ...warm, effort: 'xhigh' })
    expect(pool.snapshot().sessions[0]?.effort).toBe('high')
    rejected.length = 0
    await pool.chat('four', { ...warm, effort: 'xhigh' })
    expect(servers[0]!.settings['effort']).toBe('xhigh')
  })

  it('replays full history when the stored thread id no longer matches the warm process', async () => {
    const { pool, servers } = makePool()
    await pool.chat('first', { sessionKey: 'branch' })
    await pool.chat('delta', {
      sessionKey: 'branch', continueConversation: true, conversationId: 'other-thread', fallbackPrompt: 'full transcript',
    })
    expect(servers[0]!.killed).toBe(true)
    expect(servers[1]!.prompts).toEqual(['full transcript'])
  })

  it('keeps idle alive across a fragmented standalone ACP tool result', async () => {
    vi.useFakeTimers()
    const { pool, killSpy } = makePool({
      timeoutMs: 30,
      onPrompt: (srv, _prompt, reply) => {
        const update = { sessionUpdate: 'tool_call', toolCallId: 'a', status: 'completed', rawOutput: 'x'.repeat(128 * 1024) }
        const line = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: srv.acpSessionId, update } })
        setTimeout(() => srv.stdout.write(line.slice(0, 65536)), 20)
        setTimeout(() => srv.stdout.write(line.slice(65536, 131072)), 40)
        setTimeout(() => {
          srv.stdout.write(line.slice(131072) + '\n')
          srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
          reply({ stopReason: 'end_turn' })
        }, 60)
      },
    })
    const result = pool.chat('work', {}).catch(error => error)
    await vi.advanceTimersByTimeAsync(60)
    expect(await result).toMatchObject({ text: 'done' })
    expect(killSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves multi-byte characters split between ACP pipe writes', async () => {
    const text = '你😀'
    const { pool } = makePool({ onPrompt: (srv, _p, reply) => {
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
      const line = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: srv.acpSessionId, update } })
      for (const byte of Buffer.from(line + '\n')) srv.stdout.write(Buffer.from([byte]))
      reply({ stopReason: 'end_turn' })
    } })
    const pieces: string[] = []
    const result = await pool.chat('hello', { sessionKey: 'split', callbacks: { onText: p => pieces.push(p) } })
    expect(pieces).toEqual([text])
    expect(result.text).toBe(text)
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

  it.each([
    ['initialize', 'abort'],
    ['session/new', 'dispose'],
    ['session/set_mode', 'abort'],
    ['session/set_config_option', 'dispose'],
  ])('cleans up a stalled %s on %s without sending a prompt', async (stallAt, action) => {
    const { pool, servers, killSpy } = makePool({ stallAt })
    const ac = new AbortController()
    const pending = pool.chat('never send', { signal: ac.signal, mode: 'plan', effort: 'low' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(servers[0]!.received.at(-1)?.['method']).toBe(stallAt)
    if (action === 'abort') ac.abort()
    else pool.dispose()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(servers[0]!.prompts).toEqual([])
    expect(killSpy).toHaveBeenCalledTimes(1)
    expect(pool.size).toBe(0)
  })

  it('suspends on a synchronous tool update and restores idle only after the last tool finishes', async () => {
    vi.useFakeTimers()
    try {
      const { pool, servers } = makePool({
        timeoutMs: 20,
        onPrompt: (srv) => {
          srv.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress' })
          srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'b', status: 'pending' })
          srv.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' })
        },
      })
      const pending = expect(pool.chat('tools', {})).rejects.toThrow(/timeout/)
      await vi.advanceTimersByTimeAsync(100)
      expect(servers[0]!.killed).toBe(false)
      servers[0]!.notify({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'failed' })
      await vi.advanceTimersByTimeAsync(21)
      await pending
      expect(servers[0]!.killed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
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

  it('drains a final ACP reply after exit without reusing the dead process', async () => {
    vi.useFakeTimers()
    const { pool, servers } = makePool({
      timeoutMs: 20,
      onPrompt: (srv, _prompt, reply) => {
        srv.child.emit('exit', 0, null)
        setTimeout(() => {
          srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } })
          reply({ stopReason: 'end_turn' })
          srv.child.emit('close', 0, null)
        }, 40)
      },
    })
    const result = pool.chat('question', { sessionKey: 'one' })
    await vi.advanceTimersByTimeAsync(40)
    await expect(result).resolves.toMatchObject({ text: 'late' })
    expect(servers[0]!.killed).toBe(false)
    expect(pool.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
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
    vi.useFakeTimers()

    const { pool } = makePool({
      timeoutMs: 80,
      onPrompt: (srv, _p, reply) => {
        // Each gap is under the idle limit, but 150ms in total exceeds it.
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
    const result = expect(pool.chat('长流式任务', { sessionKey: 'stream-keepalive' }))
      .resolves.toMatchObject({ text: 'chunk1-chunk2-chunk3-' })
    await vi.advanceTimersByTimeAsync(150)
    await result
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

  it('does not replay an RPC failure after a fragmented 9 MiB tool-only notification', async () => {
    const fallback = installFakePSpawn('unexpected replay')
    const { pool } = makePool({
      onPrompt: (srv, _prompt, reply) => {
        const update = { sessionUpdate: 'tool_call', toolCallId: 'a', status: 'completed', rawOutput: 'x'.repeat(9 * 1024 * 1024) }
        const frame = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: srv.acpSessionId, update } })
        srv.stdout.write(frame.slice(0, -1))
        srv.stdout.write(frame.slice(-1) + '\n')
        reply(undefined, { code: -32001, message: 'failed prompt' })
      },
    })
    __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
    await expect(cliChat('work')).rejects.toThrow(/failed prompt/)
    expect(fallback).toHaveLength(0)
  })

  it.each(['fragmented', 'one write'])('rejects oversized ACP records without replay and releases the FIFO (%s)', async mode => {
    vi.useFakeTimers()
    const fallback = installFakePSpawn('unexpected replay')
    const { pool, servers, killSpy } = makePool({
      timeoutMs: 0,
      onPrompt: (srv, prompt, reply) => {
        if (prompt !== 'next') return
        srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } })
        reply({ stopReason: 'end_turn' })
      },
    }, { enqueue: enqueueCliTurn })
    __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
    const first = cliChat('work', { sessionKey: 'same' }).catch(error => error)
    const next = cliChat('next', { sessionKey: 'same', continueConversation: true })
    await vi.advanceTimersByTimeAsync(0)
    const old = servers[0]!
    if (mode === 'fragmented') {
      // Multibyte input, no newline and no terminal reply. Reject at limit + 1, not on close.
      const chunk = Buffer.alloc(64 * 1024, '😀')
      for (let i = 0; i < CLI_MAX_FRAME_BYTES; i += chunk.length) old.stdout.write(chunk)
      expect(old.killed).toBe(false)
      old.stdout.write('x')
    } else {
      const frame = Buffer.alloc(CLI_MAX_FRAME_BYTES + 2, 'x')
      frame[frame.length - 1] = 10
      old.stdout.write(frame)
    }
    expect(killSpy).toHaveBeenCalledOnce()
    expect(old.stdout.destroyed).toBe(true)
    await vi.advanceTimersByTimeAsync(5)
    const failure = await first
    expect(failure).toMatchObject({ local: true, message: expect.stringMatching(/ACP.*单帧.*上限.*不会自动重放/) })
    expect(isRetryableFailure(failure)).toBe(false)
    await expect(next).resolves.toMatchObject({ text: 'recovered' })
    expect(servers.map(s => s.prompts)).toEqual([['work'], ['next']])
    expect(fallback).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('forbids fallback on an oversized handshake frame before there is an active turn', async () => {
    const fallback = installFakePSpawn('unexpected replay')
    const { pool, servers } = makePool({ stallAt: 'initialize' })
    __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
    const first = cliChat('work')
    servers[0]!.stdout.write(Buffer.alloc(CLI_MAX_FRAME_BYTES + 1, 'x'))
    await expect(first).rejects.toMatchObject({ local: true, message: expect.stringMatching(/ACP.*单帧/) })
    expect(pool.size).toBe(0)
    expect(fallback).toHaveLength(0)
  })

  it.each([true, false])('releases the FIFO after exit with inherited pipes, without replay (tool=%s)', async tool => {
    vi.useFakeTimers()
    const fallback = installFakePSpawn('unexpected replay')
    const { pool, servers } = makePool({
      timeoutMs: tool ? 20 : 0,
      onPrompt: (srv, prompt, reply) => {
        if (prompt === 'next') return reply({ stopReason: 'end_turn' })
        if (tool) srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'in_progress' })
      },
    }, { enqueue: enqueueCliTurn })
    __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
    const interrupted = expect(cliChat('work', { sessionKey: 'one' })).rejects.toThrow(/exit=1/)
    const next = cliChat('next', { sessionKey: 'one' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(servers).toHaveLength(1)
    const old = servers[0]!
    expect(old.killed).toBe(false)
    old.child.emit('exit', 1, null) // No close, no tool result, no status polling.
    await vi.advanceTimersByTimeAsync(CLI_STDIO_DRAIN_MS)
    await interrupted
    await next
    expect(fallback).toHaveLength(0)
    expect(old.killed).toBe(false)
    expect(old.stdout.destroyed).toBe(true)
    old.child.emit('close', 1, null)
    expect(servers[1]!.prompts).toEqual(['next'])
    expect(pool.size).toBe(1)
  })

  it.each([false, true])('holds a cancelled warm turn until exit or a bounded wait (ignores cancel=%s)', async ignores => {
    vi.useFakeTimers()
    const fallback = installFakePSpawn('unexpected replay')
    const { pool, servers } = makePool({
      ...(ignores ? { stallAt: 'session/cancel' } : {}),
      onPrompt: (srv, prompt, reply) => {
        if (prompt !== 'delta') return reply({ stopReason: 'end_turn' })
        srv.notify({ sessionUpdate: 'tool_call', toolCallId: 't', status: 'in_progress' })
      },
    }, { enqueue: enqueueCliTurn })
    __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
    const sessionKey = 'same'
    const first = await cliChat('first', { sessionKey })
    const old = servers[0]!
    vi.mocked(old.child.kill).mockReturnValue(true) // kill requested, not yet exited
    const ac = new AbortController()
    const cancelled = expect(cliChat('delta', {
      sessionKey, conversationId: first.conversationId, continueConversation: true, signal: ac.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(old.prompts).toEqual(['first', 'delta'])
    ac.abort()
    const next = cliChat('rebuild', { sessionKey })
    await vi.advanceTimersByTimeAsync(ignores ? 15_000 : 0)
    expect(old.child.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(CLI_KILL_WAIT_MS - 1)
    expect(servers).toHaveLength(1)
    if (ignores) await vi.advanceTimersByTimeAsync(1)
    else old.child.emit('exit', null, 'SIGKILL')
    await cancelled
    await next
    expect(old.child.listenerCount('exit') + old.child.listenerCount('close')).toBe(0)
    expect(old.stdout.destroyed).toBe(true)
    expect(old.stderr.destroyed).toBe(true)
    expect(servers[1]!.prompts).toEqual(['rebuild'])
    expect(fallback).toHaveLength(0)
  })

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

  describe('DSH PTC native failures', () => {
    const declaredTools = [{ type: 'function', function: { name: 'run_code' } }]
    const diagnostic = 'Function(run_code) not found'
    const failed = { sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'failed' }
    const content = [{ type: 'content', content: { type: 'text', text: diagnostic } }]
    const options = { sessionKey: 'ptc', continueConversation: true, declaredTools, fallbackPrompt: 'full history' }

    it.each(['rawOutput', 'content', 'split', 'title'])('surfaces failed %s without executing input or contaminating the warm turn', async source => {
      const fallback = installFakePSpawn()
      const { pool, servers } = makePool({
        onPrompt(srv, _, reply) {
          if (srv.prompts.length === 1) {
            srv.requestFromServer('session/request_permission', {
              toolCall: { name: 'run_code', kind: 'execute', rawInput: { code: 'PRIVATE_PROGRAM' } },
              options: [{ optionId: 'allow_once', kind: 'allow_once' }],
            })
            srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'run_code', status: 'pending',
              ...(source === 'split' ? { content } : {}) })
            srv.notify({ ...failed, rawInput: { code: 'PRIVATE_PROGRAM' },
              ...(source === 'split' ? {} : { [source]: source === 'content' ? content : diagnostic }) })
          }
          reply({ stopReason: 'end_turn' })
        },
      })
      __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
      const first = await cliChat('delta', options)
      expect(first.text).toContain(diagnostic)
      expect(first.text.match(/standard/g)).toHaveLength(1)
      expect(first.text).not.toContain('PRIVATE_PROGRAM')
      expect(first.toolCalls).toBeUndefined()
      const warm = await cliChat('[tool result] ok', { ...options, conversationId: first.conversationId })
      expect(warm.text).not.toContain('standard')
      expect(servers).toHaveLength(1)
      const server = servers[0]!
      expect(server.received).toContainEqual(expect.objectContaining({ id: 99001, result: { outcome: { outcome: 'cancelled' } } }))
      expect(server.prompts).toEqual([expect.stringMatching(/^full history/), expect.stringMatching(/^\[tool result\] ok/)])
      for (const prompt of server.prompts) {
        expect(prompt.match(/【DSH PTC】/g)).toHaveLength(1)
        expect(prompt).toContain('严禁调用你自带的 Bash')
      }
      expect(fallback).toHaveLength(0)
    })

    it.each(['rpc', 'native', 'stream', 'stderr', 'clipped stderr'])('does not replay %s failures through -p even on a dead-session error', async source => {
      const fallback = installFakePSpawn()
      const { pool, servers } = makePool({
        onPrompt(srv, _, reply) {
          if (source === 'native') srv.notify({ ...failed, content })
          if (source === 'stderr' || source === 'clipped stderr') {
            srv.stderr.write('Function(run_')
            srv.stderr.write('code) not found' + (source === 'clipped stderr' ? '\n' + 'x'.repeat(110_000) : ''))
          }
          if (source === 'stream') for (const text of ['Function(run_', 'code) not found']) {
            srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
          }
          reply(undefined, { code: -32001, message: 'session not found ' + 'x'.repeat(600),
            ...(source === 'rpc' ? { data: { error: { message: diagnostic } } } : {}) })
        },
      })
      __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
      await expect(cliChat('delta', options)).rejects.toMatchObject({ local: true, transport: false, message: expect.stringContaining('standard') })
      expect(servers[0]!.prompts).toHaveLength(1)
      expect(fallback).toHaveLength(0)
    })

    it.each(['rpc', 'stderr'])('marks a %s-only failure unsafe to replay without a tool update or terminal result', async source => {
      const onNoReplay = vi.fn()
      const { pool } = makePool({
        onPrompt(srv, _, reply) {
          if (source === 'rpc') return reply(undefined, { code: -32001, message: 'session not found', data: diagnostic })
          srv.stderr.write(diagnostic + '\n' + 'x'.repeat(110_000))
          srv.child.emit('error', new Error('pipe lost'))
        },
      })
      await expect(pool.chat('question', { ...options, onNoReplay })).rejects.toMatchObject({ local: true, transport: false })
      expect(onNoReplay).toHaveBeenCalled()
      expect(pool.size).toBe(0)
    })

    it('keeps clipped stderr on an empty end_turn, but not on later replies or warm turns', async () => {
      const { pool, servers } = makePool({
        onPrompt(srv, _, reply) {
          if (srv.prompts.length === 1) {
            srv.stderr.write('Function(run_')
            srv.stderr.write('code) not found\n' + 'x'.repeat(110_000))
          } else if (srv.prompts.length === 2) {
            srv.stderr.write(diagnostic)
            srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
          }
          reply({ stopReason: 'end_turn' })
        },
      })
      const first = await pool.chat('first', options)
      expect(first.text.match(/standard/g)).toHaveLength(1)
      expect(first.text).not.toContain('x'.repeat(100))
      expect((await pool.chat('recovered', options)).text).toBe('done')
      expect((await pool.chat('empty', options)).text).not.toContain('standard')
      expect(servers).toHaveLength(1)
    })

    it('does not classify a new process error using the previous warm prompt’s stderr', async () => {
      const fallback = installFakePSpawn('fresh fallback')
      const { pool, servers } = makePool({
        onPrompt(srv, _, reply) {
          if (srv.prompts.length === 1) {
            srv.stderr.write(diagnostic)
            srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
            reply({ stopReason: 'end_turn' })
          } else {
            srv.child.emit('error', new Error('pipe lost'))
          }
        },
      })
      __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
      expect((await cliChat('first', options)).text).toBe('done')
      expect((await cliChat('second', options)).text).toBe('fresh fallback')
      expect(servers).toHaveLength(1)
      expect(fallback).toHaveLength(1)
    })

    it.each(['unrelated', 'same', 'multiple'])('correlates native recovery by toolCallId (%s)', async source => {
      const { pool } = makePool({
        onPrompt(srv, _, reply) {
          srv.notify({ ...failed, content })
          if (source === 'multiple') srv.notify({ ...failed, toolCallId: 'other', content })
          srv.notify({ ...failed, toolCallId: source === 'same' ? 'r' : 'other', status: 'completed' })
          reply({ stopReason: 'end_turn' })
        },
      })
      const result = await pool.chat('question', options)
      expect(result.text.includes('standard')).toBe(source !== 'same')
    })

    it('does not pair a failed tool with a completion when both lack an ID', async () => {
      const { pool } = makePool({
        onPrompt(srv, _, reply) {
          srv.notify({ sessionUpdate: 'tool_call_update', status: 'failed', content })
          srv.notify({ sessionUpdate: 'tool_call_update', status: 'completed' })
          reply({ stopReason: 'end_turn' })
        },
      })
      expect((await pool.chat('question', options)).text).toContain('standard')
    })

    it.each(['r', 'other'])('never replays an RPC error after tool %s completes, even after recovery', async toolCallId => {
      const fallback = installFakePSpawn()
      const { pool, servers } = makePool({
        onPrompt(srv, _, reply) {
          srv.notify({ ...failed, content })
          srv.notify({ ...failed, toolCallId, status: 'completed' })
          reply(undefined, { code: -32001, message: 'session not found' })
        },
      })
      __setAcpChatImplForTests((prompt, opts) => pool.chat(prompt, opts))
      await expect(cliChat('delta', options)).rejects.toMatchObject(toolCallId === 'r'
        ? { message: expect.stringContaining('session not found'), local: false }
        : { message: expect.stringContaining('standard'), local: true, transport: false })
      expect(servers[0]!.prompts).toHaveLength(1)
      expect(fallback).toHaveLength(0)
    })

    it.each(['completed', 'rawInput', 'other id', 'recovered', 'ordinary'])('ignores %s as evidence of a PTC failure', async source => {
      const { pool } = makePool({
        onPrompt(srv, _, reply) {
          srv.notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: diagnostic } })
          if (source === 'other id') srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'other', status: 'pending', content })
          if (source === 'completed') srv.notify({ ...failed, status: 'completed', content })
          else if (source === 'rawInput' || source === 'other id') srv.notify({ ...failed, rawInput: { code: diagnostic } })
          else srv.notify({ ...failed, content })
          if (source === 'recovered') srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
          reply({ stopReason: 'end_turn' })
        },
      })
      const reply = await pool.chat('question', source === 'ordinary' ? { declaredTools: [{ type: 'function', function: { name: 'read' } }] } : options)
      expect(reply.text).not.toContain('standard')
      if (source === 'recovered') expect(reply.text).toBe('done')
    })
  })

  it('does not replay partially answered non-streaming requests without external callbacks', async () => {
    const calls = installFakePSpawn('unwanted replay')
    __setAcpChatImplForTests(async (_prompt, options) => {
      options.callbacks?.onText?.('partial answer')
      throw new Error('stream broke halfway')
    })
    await expect(cliChat('question')).rejects.toThrow(/stream broke/)
    expect(calls).toHaveLength(0)
  })

  it.each(['thinking', 'tool', 'cancelled'])('never replays a %s turn without visible text', async (phase) => {
    const calls = installFakePSpawn('unwanted replay')
    const { pool } = makePool({
      onPrompt: (srv, _prompt, reply) => {
        if (phase === 'cancelled') return reply({ stopReason: 'cancelled' })
        if (phase === 'thinking') {
          srv.notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'partial' } })
        } else {
          srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'in_progress' })
          srv.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' })
        }
        reply(undefined, { code: -32001, message: 'failed prompt' })
      },
    })
    __setAcpChatImplForTests((prompt, options) => pool.chat(prompt, options))
    await expect(cliChat('question')).rejects.toThrow(/failed prompt|cancelled/)
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['cancelled', 'partial'], ['refusal', 'partial'], ['refusal', ''],
  ])('rejects terminal stop %s with output "%s" without a second submission', async (stopReason, text) => {
    const calls = installFakePSpawn('unwanted replay')
    const { pool } = makePool({
      onPrompt: (srv, _prompt, reply) => {
        if (text) srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
        reply({ stopReason })
      },
    })
    __setAcpChatImplForTests((prompt, options) => pool.chat(prompt, options))
    await expect(cliChat('question')).rejects.toThrow('stopReason=' + stopReason)
    expect(calls).toHaveLength(0)
    expect(pool.snapshot().activeCount).toBe(0)
  })

  it('retires a live ACP child after an RPC failure and rebuilds from the successful fallback on turn three', async () => {
    const calls = installFakePSpawn('fallback answer', 'fallback-id')
    const { pool, servers } = makePool({
      onPrompt: (srv, prompt, reply) => {
        if (prompt === 'second') return reply(undefined, { code: -32001, message: 'failed prompt' })
        srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
        reply({ stopReason: 'end_turn' })
      },
    })
    __setAcpChatImplForTests((prompt, options) => pool.chat(prompt, options))
    const sessionKey = 'three-turns'
    const first = await cliChat('first', { sessionKey })
    const second = await cliChat('second', {
      sessionKey, conversationId: first.conversationId, continueConversation: true, fallbackPrompt: 'first + second',
    })
    expect(second.conversationId).toBe('fallback-id')
    expect(second.replayedHistory).toBe(true)
    expect(servers[0]!.killed).toBe(true)
    const full = 'first + second + fallback answer + third'
    await cliChat('third', { sessionKey, conversationId: second.conversationId, continueConversation: true, fallbackPrompt: full })
    expect(calls).toHaveLength(1)
    expect(servers[1]!.prompts).toEqual([full])
  })

  it.each([false, true])('keeps the same DSH tool instructions on cold ACP replay and warm delta (images=%s)', async hasImages => {
    const { pool, servers } = makePool()
    __setAcpChatImplForTests((prompt, options) => pool.chat(prompt, options))
    const options = {
      sessionKey: 'tool-rebuild', continueConversation: true, hasImages,
      declaredTools: [{ type: 'function', function: { name: 'read_file' } }],
    }
    const cold = await cliChat('delta', { ...options, conversationId: 'gone', fallbackPrompt: 'history + delta' })
    const warm = await cliChat('next', { ...options, conversationId: cold.conversationId, fallbackPrompt: 'history + delta + next' })
    expect(cold.replayedHistory).toBe(true)
    expect(warm.replayedHistory).not.toBe(true)
    const [full, delta] = servers[0]!.prompts
    expect(full).toMatch(/^history \+ delta/)
    expect(delta).toMatch(/^next/)
    const note = full!.slice('history + delta'.length)
    expect(note).toContain('严禁调用你自带的 Bash/PowerShell')
    expect(note).toBe(delta!.slice('next'.length))
    expect(note.includes('图片附件')).toBe(hasImages)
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
