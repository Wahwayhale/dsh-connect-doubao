import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DoubaoAcpPool } from '../src/doubao-acp-pool.ts'
import { __setAcpChatImplForTests, __setCliProcessImplForTests, cliChat, classifyAcpFallbackReason } from '../src/doubao-cli-upstream.ts'
import { DIAGNOSTICS_ENV, DIAGNOSTICS_LOG_FILE } from '../src/doubao-diagnostics.ts'
import { dshHomePath } from '../src/dsh-home.ts'
import { DoubaoUpstreamError } from '../src/doubao-types.ts'

interface DiagEvent {
  event: string
  reason?: string
  busy?: boolean
  [key: string]: unknown
}

const logFile = (): string => dshHomePath(DIAGNOSTICS_LOG_FILE)

function readDiag(): DiagEvent[] {
  if (!existsSync(logFile())) return []
  const text = readFileSync(logFile(), 'utf8').trim()
  if (text === '') return []
  return text.split('\n').map((line) => JSON.parse(line) as DiagEvent)
}

/** Minimal ACP server: enough of the protocol for the warm pool to finish a turn. */
class FakeAcp {
  readonly child: ChildProcess
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly prompts: string[] = []
  readonly acpSessionId: string
  exitCode: number | null = null
  signalCode: string | null = null
  killed = false
  private buf = ''

  constructor(index: number) {
    this.acpSessionId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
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
    this.child = Object.assign(new EventEmitter(), {
      stdout: this.stdout,
      stderr: this.stderr,
      stdin,
      pid: 530000 + index,
      get exitCode() { return self.exitCode },
      get signalCode() { return self.signalCode },
      kill: vi.fn(() => {
        self.killed = true
        self.exitCode = 1
        try { self.stdout.end() } catch { /* already ended */ }
        setTimeout(() => self.child.emit('close', 1), 0)
        return true
      }),
      unref: () => {},
    }) as unknown as ChildProcess
  }

  private send(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  private respond(id: unknown, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result })
  }

  private onMessage(msg: Record<string, unknown>): void {
    const method = typeof msg['method'] === 'string' ? msg['method'] : ''
    const id = msg['id']
    if (method === '' || id === undefined) return
    switch (method) {
      case 'initialize':
        this.respond(id, { protocolVersion: 1 })
        return
      case 'session/new':
        this.respond(id, {
          sessionId: this.acpSessionId,
          configOptions: [
            { id: 'model', currentValue: 'test-model' },
            { id: 'effort', currentValue: 'low' },
          ],
          models: { currentModelId: 'test-model' },
        })
        return
      case 'session/set_mode':
        this.respond(id, {})
        return
      case 'session/set_config_option':
        this.respond(id, {
          configOptions: [
            { id: 'model', currentValue: 'test-model' },
            { id: 'effort', currentValue: 'low' },
          ],
        })
        return
      case 'session/prompt': {
        const params = (msg['params'] ?? {}) as Record<string, unknown>
        const blocks = Array.isArray(params['prompt']) ? params['prompt'] as Array<{ text?: string }> : []
        this.prompts.push(blocks.map((b) => b.text ?? '').join(''))
        setTimeout(() => {
          this.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: this.acpSessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            },
          })
          this.respond(id, { stopReason: 'end_turn' })
        }, 1)
        return
      }
      default:
        this.respond(id, undefined)
    }
  }
}

const pools: DoubaoAcpPool[] = []

function makeDiagPool(opts: {
  maxSessions?: number
  idleTtlMs?: number
  extraSkillDirs?: () => string[]
} = {}): { pool: DoubaoAcpPool; servers: FakeAcp[] } {
  const servers: FakeAcp[] = []
  let seq = 0
  const pool = new DoubaoAcpPool({
    spawn: (() => {
      const srv = new FakeAcp(++seq)
      servers.push(srv)
      return srv.child
    }) as unknown as typeof SpawnType,
    bin: 'fake-doubao',
    cwd: process.cwd(),
    env: () => ({ ...process.env }),
    ...(opts.extraSkillDirs ? { extraSkillDirs: opts.extraSkillDirs } : {}),
    enqueue: fn => fn(),
    killProcessTree: (child) => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    },
    timeoutMs: 5_000,
    readDbValues: () => undefined,
  }, {
    ...(opts.maxSessions !== undefined ? { maxSessions: opts.maxSessions } : {}),
    ...(opts.idleTtlMs !== undefined ? { idleTtlMs: opts.idleTtlMs } : {}),
  })
  pools.push(pool)
  return { pool, servers }
}

interface FakePCall {
  args: string[]
  input: string
}

/** Scripted `-p` process with ACP disabled, reusing the same spawn seam as cli-upstream tests. */
function installFakeP(handler: (index: number) => { lines: unknown[]; exitCode?: number }): FakePCall[] {
  const calls: FakePCall[] = []
  const fakeSpawn = ((_bin: string, args: string[]) => {
    const index = calls.length
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let input = ''
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        input += chunk.toString('utf8')
        cb()
      },
    })
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      stdin,
      pid: 540000 + index,
      kill: vi.fn(() => true),
      unref: () => {},
    }) as unknown as ChildProcess
    const call: FakePCall = { args: [...args], input: '' }
    calls.push(call)
    stdin.on('finish', () => {
      call.input = input
      const plan = handler(index)
      for (const line of plan.lines) stdout.write(`${JSON.stringify(line)}\n`)
      stdout.end()
      stderr.end()
      setTimeout(() => child.emit('close', plan.exitCode ?? 0), 0)
    })
    return child
  }) as unknown as typeof import('node:child_process').spawn
  __setCliProcessImplForTests({ spawn: fakeSpawn, useAcp: false })
  return calls
}

function successLines(text: string, sessionId = '3840001') {
  return [
    { type: 'system', subtype: 'init', session_id: sessionId },
    {
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    },
    { type: 'assistant', session_id: sessionId, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: { type: 'text', content: text }, log_id: 'log-1' },
  ]
}

afterEach(() => {
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  for (const p of pools.splice(0)) p.dispose()
  rmSync(logFile(), { force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('ACP fallback and history replay diagnostics', () => {
  it('classifies errors into fixed short reason codes without raw messages', () => {
    const secret = 'RAW_PRIVATE_UPSTREAM_MESSAGE'
    expect(classifyAcpFallbackReason(new DoubaoUpstreamError(`timeout: ACP ${secret}`, undefined, false, { kind: 'upstream' }))).toBe('upstream-timeout')
    expect(classifyAcpFallbackReason(new DoubaoUpstreamError(`pipe ${secret}`, undefined, false, { transport: true }))).toBe('transport')
    expect(classifyAcpFallbackReason(new DoubaoUpstreamError(`local ${secret}`, undefined, false, { kind: 'upstream', local: true }))).toBe('local')
    const timeout = new Error(secret)
    timeout.name = 'TimeoutError'
    expect(classifyAcpFallbackReason(timeout)).toBe('timeout')
    expect(classifyAcpFallbackReason(new Error(`请求超时 ${secret}`))).toBe('timeout')
    expect(classifyAcpFallbackReason(new Error(secret))).toBe('error')
    expect(classifyAcpFallbackReason(secret)).toBe('error')
  })

  it('records acp-fallback and history-replay when ACP fails before output and -p succeeds', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const secret = 'PRIVATE_ACP_RAW_MESSAGE_4231'
    const calls = installFakeP(() => ({ lines: successLines('兜底答案') }))
    __setAcpChatImplForTests(async () => {
      throw new Error(secret)
    })
    const result = await cliChat('增量提问', { fallbackPrompt: '完整历史\n增量提问' })
    expect(result.text).toBe('兜底答案')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).not.toContain('--resume')
    expect(calls[0]!.input).toContain('完整历史')

    const events = readDiag()
    const fallback = events.filter(e => e.event === 'acp-fallback')
    expect(fallback).toHaveLength(1)
    expect(typeof fallback[0]!.reason).toBe('string')
    expect(fallback[0]!.reason).not.toBe('')
    expect(fallback[0]!.reason!.length).toBeLessThanOrEqual(32)
    expect(fallback[0]!.reason).not.toContain(secret)
    expect(readFileSync(logFile(), 'utf8')).not.toContain(secret)

    const replay = events.filter(e => e.event === 'history-replay')
    expect(replay).toHaveLength(1)
    expect(replay[0]!.reason).toBe('acp-fallback')
  })

  it('records history-replay dead-conversation when a dead --resume thread is restarted', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const calls = installFakeP(index => index === 0
      ? {
          lines: [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['数据不存在（错误码 712017001）'], error: { code: 'internal_error' } }],
          exitCode: 1,
        }
      : { lines: successLines('新线程答案', '9999') })
    const result = await cliChat('增量消息', {
      modelKey: 'seed-2-2-preview',
      conversationId: '1111',
      fallbackPrompt: '完整历史：此前说过的内容\n\n增量消息',
    })
    expect(result.text).toBe('新线程答案')
    expect(result.replayedHistory).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.args).toContain('--resume')

    const replay = readDiag().filter(e => e.event === 'history-replay')
    expect(replay).toHaveLength(1)
    expect(replay[0]!.reason).toBe('dead-conversation')
  })
})

describe('ACP pool session-retired diagnostics', () => {
  it('records reset and idle-ttl retirement with a boolean busy flag', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const { pool } = makeDiagPool()
    await pool.chat('first', { sessionKey: 'reset-key' })
    expect(pool.reset()).toBe(1)
    const resetEvents = readDiag().filter(e => e.event === 'session-retired')
    expect(resetEvents).toHaveLength(1)
    expect(resetEvents[0]).toMatchObject({ reason: 'reset', busy: false })
    expect(typeof resetEvents[0]!.busy).toBe('boolean')

    const idle = makeDiagPool({ idleTtlMs: 1 })
    await idle.pool.chat('second', { sessionKey: 'idle-key' })
    await new Promise(resolve => setTimeout(resolve, 10))
    idle.pool.snapshot()
    const idleEvents = readDiag().filter(e => e.event === 'session-retired' && e.reason === 'idle-ttl')
    expect(idleEvents).toHaveLength(1)
    expect(idleEvents[0]).toMatchObject({ reason: 'idle-ttl', busy: false })
  })

  it('records lru-full retirement when the pool overflows', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const { pool } = makeDiagPool({ maxSessions: 1 })
    await pool.chat('a', { sessionKey: 'a' })
    await pool.chat('b', { sessionKey: 'b' })
    const events = readDiag().filter(e => e.event === 'session-retired')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ reason: 'lru-full', busy: false })
    expect(typeof events[0]!.busy).toBe('boolean')
  })

  it('records accurate replacement reasons for a new conversation and changed skill dirs', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    let skillDirs: string[] = []
    const { pool } = makeDiagPool({ extraSkillDirs: () => skillDirs })
    await pool.chat('first', { sessionKey: 'replace-key' })
    await pool.chat('new conversation', { sessionKey: 'replace-key' })
    let events = readDiag().filter(e => e.event === 'session-retired')
    expect(events.map(e => e.reason)).toEqual(['new-conversation'])
    expect(typeof events[0]!.busy).toBe('boolean')

    skillDirs = [process.cwd()]
    await pool.chat('changed skills', { sessionKey: 'replace-key', continueConversation: true })
    events = readDiag().filter(e => e.event === 'session-retired')
    expect(events.map(e => e.reason)).toEqual(['new-conversation', 'skill-dirs-changed'])
    expect(typeof events[1]!.busy).toBe('boolean')
  })
})

describe('diagnostics opt-in gate', () => {
  it('creates no log file when diagnostics are disabled', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '0')
    rmSync(logFile(), { force: true })
    expect(existsSync(logFile())).toBe(false)

    const { pool } = makeDiagPool({ idleTtlMs: 1 })
    await pool.chat('off', { sessionKey: 'off-key' })
    pool.reset()

    __setAcpChatImplForTests(async () => {
      throw new Error('off-secret')
    })
    installFakeP(() => ({ lines: successLines('ok') }))
    await cliChat('off acp', { fallbackPrompt: 'history' })
    expect(existsSync(logFile())).toBe(false)
  })
})