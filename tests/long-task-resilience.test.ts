import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TOOL_TIMEOUT_MS, resolveToolTimeoutMs } from '../src/doubao-tool-deadlines.ts'
import { isRetryableFailure } from '../src/doubao-types.ts'
import { ACP_TURN_MAX_MS, DoubaoAcpPool } from '../src/doubao-acp-pool.ts'
import { __setCliProcessImplForTests, cliChat, enqueueCliTurn, resolveTurnIdleTimeoutMs } from '../src/doubao-cli-upstream.ts'
import { buildPrompt, clipOversizedToolOutput, createRequestLifecycle } from '../src/doubao-shim.ts'

class MiniAcpServer {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly child: ChildProcess
  acpSessionId = '00000000-0000-4000-8000-000000000001'
  killed = false
  private buf = ''
  private activePromptId: unknown
  private activeReply: ((r: unknown) => void) | undefined

  constructor(onPrompt: (srv: MiniAcpServer, reply: (r: unknown) => void) => void) {
    const self = this
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        self.buf += chunk.toString('utf8')
        let nl = self.buf.indexOf('\n')
        while (nl !== -1) {
          const line = self.buf.slice(0, nl)
          self.buf = self.buf.slice(nl + 1)
          if (line.trim()) self.onMessage(JSON.parse(line) as Record<string, unknown>)
          nl = self.buf.indexOf('\n')
        }
        cb()
      },
    })
    this.child = Object.assign(new EventEmitter(), {
      stdout: this.stdout,
      stderr: this.stderr,
      stdin,
      exitCode: null,
      signalCode: null,
      kill: () => {
        self.killed = true
        return true
      },
    }) as unknown as ChildProcess

    this.onPrompt = (reply) => onPrompt(this, reply)
  }

  private onPrompt: (reply: (r: unknown) => void) => void

  send(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  notify(update: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: this.acpSessionId, update } })
  }

  private onMessage(msg: Record<string, unknown>): void {
    const method = msg['method']
    const id = msg['id']
    if (method !== undefined && id === undefined) {
      if (method === 'session/cancel' && this.activeReply) {
        const r = this.activeReply
        this.activeReply = undefined
        r({ stopReason: 'cancelled' })
      }
      return
    }
    if (method === undefined) return
    if (method === 'initialize') {
      this.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } })
    } else if (method === 'session/new') {
      this.send({ jsonrpc: '2.0', id, result: { sessionId: this.acpSessionId } })
    } else if (method === 'session/set_config_option') {
      this.send({ jsonrpc: '2.0', id, result: { configOptions: [] } })
    } else if (method === 'session/prompt') {
      this.activePromptId = id
      this.activeReply = (result) => {
        this.send({ jsonrpc: '2.0', id: this.activePromptId, result })
        this.activeReply = undefined
      }
      this.onPrompt((r) => {
        const reply = this.activeReply
        if (reply) reply(r)
      })
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  __setCliProcessImplForTests(undefined)
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('Long-running task resilience (no total cap, tool-phase idle suspension, activity heartbeat)', () => {
  it('rejects a cancelled waiter immediately without letting the next turn overtake the running one', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const running = enqueueCliTurn(() => gate)
    const ac = new AbortController()
    const skipped = vi.fn(async () => 'skipped')
    const next = vi.fn(async () => 'next')
    const onCancel = vi.fn()
    const onDispatch = vi.fn(() => { throw new Error('telemetry failed') })
    const cancelled = enqueueCliTurn(skipped, ac.signal, onCancel)
    const last = enqueueCliTurn(next, undefined, onDispatch)
    try {
      ac.abort()
      await expect(Promise.race([cancelled, sleep(0)])).rejects.toMatchObject({ name: 'AbortError' })
      await sleep(0)
      expect(next).not.toHaveBeenCalled()
    } finally {
      release()
      await running
    }
    await expect(last).resolves.toBe('next')
    expect(skipped).not.toHaveBeenCalled()
    expect(onCancel).toHaveBeenCalledExactlyOnceWith(expect.any(Number))
    expect(onDispatch).toHaveBeenCalledExactlyOnceWith(expect.any(Number))
  })

  it('reads the production ACP idle setting per turn, never replays a timeout, and respects zero', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_CLI_BIN', 'fake-doubao')
    vi.stubEnv('LOCALAPPDATA', undefined)
    const servers: MiniAcpServer[] = []
    __setCliProcessImplForTests({
      useAcp: true,
      spawn: ((_bin: string, args: string[]) => {
        if (args[0] !== 'acp') throw new Error('unexpected -p replay')
        const srv = new MiniAcpServer(() => {})
        servers.push(srv)
        return srv.child
      }) as unknown as typeof SpawnType,
    })
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '25')
    const timed = expect(cliChat('silent')).rejects.toThrow(/timeout:.*ACP/)
    await vi.advanceTimersByTimeAsync(26)
    await timed
    expect(servers[0]!.killed).toBe(true)

    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '0')
    const ac = new AbortController()
    const unlimited = expect(cliChat('unlimited', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1_800_001)
    expect(servers[1]!.killed).toBe(false)
    ac.abort()
    await unlimited
    expect(servers[1]!.killed).toBe(true)
  })

  it('bounds a stalled ACP tool even with progress, releases the FIFO and never submits it twice', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '10')
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '100')
    const servers: MiniAcpServer[] = []
    const commands: string[] = []
    __setCliProcessImplForTests({
      useAcp: true,
      spawn: ((_bin: string, args: string[]) => {
        commands.push(args[0]!)
        const srv = new MiniAcpServer((server, reply) => {
          if (servers.length === 1) {
            server.notify({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'in_progress' })
          } else {
            server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } })
            reply({ stopReason: 'end_turn' })
          }
        })
        servers.push(srv)
        return srv.child
      }) as unknown as typeof SpawnType,
    })
    const stalled = cliChat('stalled', { sessionKey: 'same' }).catch(error => error)
    const next = cliChat('next', { sessionKey: 'same', continueConversation: true, fallbackPrompt: 'fresh' })
    await vi.advanceTimersByTimeAsync(75)
    servers[0]!.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress' })
    servers[0]!.notify({ sessionUpdate: 'tool_call', toolCallId: 'b', status: 'pending' })
    await vi.advanceTimersByTimeAsync(24)
    expect(servers).toHaveLength(1)
    expect(servers[0]!.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const failure = await stalled
    expect(failure).toMatchObject({ local: true, message: expect.stringMatching(/工具执行超时.*不会自动重放/) })
    expect(isRetryableFailure(failure)).toBe(false)
    expect(servers[0]!.killed).toBe(true)
    await expect(next).resolves.toMatchObject({ text: 'recovered', replayedHistory: true })
    expect(commands).toEqual(['acp', 'acp'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the first deadline after a fragmented 9 MiB ACP completion while a second tool runs', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '100')
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '30')
    const server = new MiniAcpServer((srv, reply) => {
      srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'in_progress' })
      setTimeout(() => {
        const update = { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', rawOutput: 'x'.repeat(9 * 1024 * 1024) }
        const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: srv.acpSessionId, update } }) + '\n')
        const step = 64 * 1024
        for (let i = 0; i < frame.length; i += step) srv.stdout.write(frame.subarray(i, i + step))
        srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'b', status: 'in_progress' })
      }, 60)
      setTimeout(() => {
        srv.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' })
        srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
        reply({ stopReason: 'end_turn' })
      }, 120)
    })
    const spawn = vi.fn(() => server.child)
    __setCliProcessImplForTests({ useAcp: true, spawn: spawn as unknown as typeof SpawnType })
    const result = cliChat('large tool result').catch(error => error)
    await vi.advanceTimersByTimeAsync(120)
    expect(await result).toMatchObject({ text: 'done' })
    expect(server.killed).toBe(false)
    expect(spawn).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('allows sequential healthy tools to outlive a single deadline, and re-reads zero on a warm turn', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '100')
    const server = new MiniAcpServer((srv, reply) => {
      const notify = (toolCallId: string, status: string) => srv.notify({ sessionUpdate: 'tool_call', toolCallId, status })
      notify('a', 'pending')
      setTimeout(() => notify('b', 'in_progress'), 60)
      setTimeout(() => notify('a', 'completed'), 90)
      setTimeout(() => {
        notify('b', 'completed')
        reply({ stopReason: 'end_turn' })
      }, resolveToolTimeoutMs() === 0 ? DEFAULT_TOOL_TIMEOUT_MS + 200 : 150)
    })
    const spawn = vi.fn(() => server.child)
    __setCliProcessImplForTests({ useAcp: true, spawn: spawn as unknown as typeof SpawnType })
    const first = cliChat('first', { sessionKey: 'same' })
    await vi.advanceTimersByTimeAsync(150)
    await first
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '0')
    const second = cliChat('second', { sessionKey: 'same', continueConversation: true })
    await vi.advanceTimersByTimeAsync(DEFAULT_TOOL_TIMEOUT_MS + 200)
    await second
    expect(spawn).toHaveBeenCalledOnce()
    expect(server.killed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects malformed, fractional and oversized timeout overrides instead of scheduling a 1 ms timer', () => {
    for (const value of [undefined, '', '  ', '-1', 'x', '0.1', 'Infinity', '2147483648']) {
      vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', value)
      expect(resolveToolTimeoutMs()).toBe(7_200_000)
      vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', value)
      expect(resolveTurnIdleTimeoutMs()).toBe(1_800_000)
      expect(resolveTurnIdleTimeoutMs(240_000)).toBe(240_000)
    }
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', ' 90000 ')
    expect(resolveToolTimeoutMs()).toBe(90_000)
  })

  it('does not cap total turn duration and suspends idle timeout while CLI tools are running', async () => {
    expect(ACP_TURN_MAX_MS).toBe(0)
    let server: MiniAcpServer | undefined
    const pool = new DoubaoAcpPool({
      spawn: (() => {
        server = new MiniAcpServer((srv, reply) => {
          // Long-running test/build starts — NO output for 5x the 50ms idle budget!
          srv.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc1', kind: 'execute', status: 'in_progress' })
          setTimeout(() => {
            // Emit one progress update and finish cleanly
            srv.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' })
            srv.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '42 tests passed' } })
            reply({ stopReason: 'end_turn' })
          }, 260)
        })
        return server.child
      }) as unknown as typeof SpawnType,
      bin: 'fake-doubao',
      cwd: process.cwd(),
      env: () => ({ ...process.env }),
      enqueue: (fn) => fn(),
      killProcessTree: (c) => { try { c.kill('SIGKILL') } catch { /* noop */ } },
      readDbValues: () => undefined,
      timeoutMs: 50, // 50ms idle budget — without tool suspension this would die in 50ms!
    })

    try {
      let activityCount = 0
      const result = await pool.chat('run long verification suite', {
        callbacks: { onActivity: () => { activityCount += 1 } },
      })
      expect(server?.killed).toBe(false)
      expect(result.text).toBe('42 tests passed')
      expect(activityCount).toBeGreaterThanOrEqual(3)
    } finally {
      pool.dispose()
    }
  })

  it('still expires when a turn produces NO output and NO tool activity beyond idle timeout', async () => {
    let server: MiniAcpServer | undefined
    const pool = new DoubaoAcpPool({
      spawn: (() => {
        server = new MiniAcpServer((_srv, _reply) => {
          // Silent forever — must trip the 50ms idle watchdog
        })
        return server.child
      }) as unknown as typeof SpawnType,
      bin: 'fake-doubao',
      cwd: process.cwd(),
      env: () => ({ ...process.env }),
      enqueue: (fn) => fn(),
      killProcessTree: (c) => { try { c.kill('SIGKILL') } catch { /* noop */ } },
      timeoutMs: 50,
    })
    try {
      await expect(pool.chat('hang forever', {})).rejects.toThrow(/timeout/)
    } finally {
      pool.dispose()
    }
  })

  it('supports unlimited idle timeout via DSH_DOUBAO_IDLE_TIMEOUT_MS=0 and 30min default', () => {
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', undefined)
    expect(resolveTurnIdleTimeoutMs()).toBe(1_800_000)
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '0')
    expect(resolveTurnIdleTimeoutMs()).toBe(0)
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '600000')
    expect(resolveTurnIdleTimeoutMs()).toBe(600_000)
  })

  it('resets request lifecycle watchdog on onActivity heartbeats and supports idleMs=0 (unlimited)', () => {
    vi.useFakeTimers()
    const fakeRes = new EventEmitter() as unknown as ServerResponse
    Object.assign(fakeRes, { writableEnded: false })
    const life = createRequestLifecycle(fakeRes, { idleMs: 60 })
    try {
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(40)
        life.onActivity() // Heartbeat / tool progress keeps watchdog fed
        expect(life.signal.aborted).toBe(false)
      }
      vi.advanceTimersByTime(60)
      expect(life.signal.aborted).toBe(true)
    } finally {
      life.release()
    }

    const unlimitedRes = new EventEmitter() as unknown as ServerResponse
    Object.assign(unlimitedRes, { writableEnded: false })
    const unlimitedLife = createRequestLifecycle(unlimitedRes, { idleMs: 0 })
    try {
      vi.advanceTimersByTime(3_600_000)
      expect(unlimitedLife.signal.aborted).toBe(false)
    } finally {
      unlimitedLife.release()
    }
  })

  it('clips giant test/build logs to head + tail in prompts so 300K context survives repeated verification', () => {
    const bigLog = `HEAD: npm test started\n${'x'.repeat(20_000)}\nTAIL: Test Files 2 failed | 198 passed\nFAIL src/foo.test.ts > boom`
    const clipped = clipOversizedToolOutput(bigLog)
    expect(clipped.length).toBeLessThan(16_500)
    expect(clipped.startsWith('HEAD: npm test started')).toBe(true)
    expect(clipped.endsWith('FAIL src/foo.test.ts > boom')).toBe(true)
    expect(clipped).toContain('已省略中间')

    const prompt = buildPrompt([
      { role: 'user', content: '跑全量测试' },
      { role: 'tool', name: 'bash', content: bigLog },
    ])
    expect(prompt).toContain('FAIL src/foo.test.ts > boom')
    expect(prompt.length).toBeLessThan(17_000)
  })
})
