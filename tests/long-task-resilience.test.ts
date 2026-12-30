import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACP_TURN_MAX_MS, DoubaoAcpPool } from '../src/doubao-acp-pool.ts'
import { resolveTurnIdleTimeoutMs } from '../src/doubao-cli-upstream.ts'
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
      pid: 590001,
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
  delete process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS
})

describe('Long-running task resilience (no total cap, tool-phase idle suspension, activity heartbeat)', () => {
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
    expect(resolveTurnIdleTimeoutMs()).toBe(1_800_000)
    process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS = '0'
    expect(resolveTurnIdleTimeoutMs()).toBe(0)
    process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS = '600000'
    expect(resolveTurnIdleTimeoutMs()).toBe(600_000)
  })

  it('resets request lifecycle watchdog on onActivity heartbeats and supports idleMs=0 (unlimited)', async () => {
    const fakeRes = new EventEmitter() as unknown as ServerResponse
    Object.assign(fakeRes, { writableEnded: false })
    const life = createRequestLifecycle(fakeRes, { idleMs: 60 })
    try {
      for (let i = 0; i < 4; i++) {
        await sleep(40)
        life.onActivity() // Heartbeat / tool progress keeps watchdog fed
        expect(life.signal.aborted).toBe(false)
      }
    } finally {
      life.release()
    }

    const unlimitedRes = new EventEmitter() as unknown as ServerResponse
    Object.assign(unlimitedRes, { writableEnded: false })
    const unlimitedLife = createRequestLifecycle(unlimitedRes, { idleMs: 0 })
    try {
      await sleep(90)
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
