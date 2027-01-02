import type { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUTO_START_CLI_SERVICE_FIELD,
  DEFAULT_AUTO_START_CLI_SERVICE,
  DOUBAO_SAVE_PATH,
  apply,
  autoStartCliServiceOf,
  ensureCliServiceRunning,
  runCliServiceAction,
  type DoubaoPluginContext,
} from '../src/index.ts'
import { __setCliProcessImplForTests } from '../src/doubao-cli-upstream.ts'
import { settingsFilePath, withStoredSettings, writeStoredSetting } from '../src/doubao-store.ts'
import { CARD_FIELDS, normalizeSettings, validSetting } from '../src/shared/settings.ts'
import type { WebServerLike } from '../src/doubao-status.ts'

vi.mock('../src/doubao-cli-upstream.ts', async original => {
  const cli = await original<typeof import('../src/doubao-cli-upstream.ts')>()
  return {
    ...cli,
    refreshCliModels: vi.fn(async () => []),
    liveCliModels: () => [],
  }
})

const cleanup: Array<() => void> = []

afterEach(() => {
  for (const release of cleanup.splice(0)) release()
  __setCliProcessImplForTests(undefined)
  rmSync(settingsFilePath(), { force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function host() {
  const effects: Array<() => void> = []
  const injections = new Map<string, (child: never) => void>()
  const warn = vi.fn()
  const ctx: DoubaoPluginContext = {
    llm: {
      registerAdapter: () => () => {},
      registerConfigurableProviders: () => () => {},
      registerModelDiscovery: () => () => {},
    },
    effect: init => { effects.push(init()) },
    inject: ([name], init) => { injections.set(name!, init) },
    on: () => {},
    logger: { error: vi.fn(), warn },
  }
  const dispose = () => { for (const release of effects.splice(0)) release() }
  cleanup.push(dispose)
  function web() {
    const handlers = new Map<string, Parameters<WebServerLike['register']>[0]['handler']>()
    const webServer: WebServerLike = {
      register({ path, handler }) {
        handlers.set(path, handler)
        return () => { handlers.delete(path) }
      },
    }
    injections.get('webServer')!({ webServer, effect: (init: () => () => void) => { cleanup.push(init()) } } as never)
    const postJson = async (path: string, payload: unknown) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
        method: 'POST',
        headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
      }) as IncomingMessage
      let status = 0
      let body: Record<string, unknown> = {}
      const res = {
        writeHead(code: number) { status = code },
        setHeader() {},
        end(data: string) { body = JSON.parse(data) },
      } as unknown as ServerResponse
      await handlers.get(path)!(req, res)
      return { status, body }
    }
    return { postJson }
  }
  return { ctx, dispose, web, warn }
}

describe('CLI shared background service auto-start', () => {
  it('defaults autoStartCliService to true and validates/persists overrides', () => {
    expect(DEFAULT_AUTO_START_CLI_SERVICE).toBe(true)
    expect(CARD_FIELDS).toContain(AUTO_START_CLI_SERVICE_FIELD)
    expect(autoStartCliServiceOf({})).toBe(true)
    expect(autoStartCliServiceOf({ autoStartCliService: false })).toBe(false)
    expect(validSetting(AUTO_START_CLI_SERVICE_FIELD, true)).toBe(true)
    expect(validSetting(AUTO_START_CLI_SERVICE_FIELD, false)).toBe(true)
    expect(validSetting(AUTO_START_CLI_SERVICE_FIELD, 'true')).toBe(false)
    expect(normalizeSettings({ autoStartCliService: false })).toEqual({ autoStartCliService: false })

    writeStoredSetting(AUTO_START_CLI_SERVICE_FIELD, false)
    expect(autoStartCliServiceOf(withStoredSettings({}))).toBe(false)
    writeStoredSetting(AUTO_START_CLI_SERVICE_FIELD, true)
    expect(autoStartCliServiceOf(withStoredSettings({ autoStartCliService: false }))).toBe(true)
  })

  it('starts the service when stopped, skips when already running, and skips when CLI is missing', async () => {
    const calls: string[] = []
    let running = false
    __setCliProcessImplForTests({
      execFile: ((_bin, args, _opts, done) => {
        const cmd = args.join(' ')
        calls.push(cmd)
        if (cmd === '--service-status') {
          done(null, running ? '服务任务状态：已开启（运行中）\n服务任务进程号：5501' : '服务任务状态：未开启', '')
          return
        }
        if (cmd === '--service-start') {
          running = true
          done(null, '服务任务已启动', '')
          return
        }
        done(new Error(`unexpected: ${cmd}`), '', '')
      }) as typeof execFile,
    })

    const started = await ensureCliServiceRunning()
    expect(started).toMatchObject({ ok: true, running: true, pid: 5501, attemptedStart: true })
    expect(calls).toEqual(['--service-status', '--service-start', '--service-status'])

    calls.length = 0
    const already = await ensureCliServiceRunning()
    expect(already).toMatchObject({ ok: true, running: true, pid: 5501, attemptedStart: false })
    expect(calls).toEqual(['--service-status'])

    calls.length = 0
    __setCliProcessImplForTests({
      execFile: ((_bin, args, _opts, done) => {
        calls.push(args.join(' '))
        done(new Error('spawn ENOENT'), '', '')
      }) as typeof execFile,
    })
    const missing = await ensureCliServiceRunning()
    expect(missing).toMatchObject({ ok: false, running: false, attemptedStart: false })
    expect(calls).toEqual(['--service-status'])
  })

  it('deduplicates concurrent ensure/start calls and cancels auto-start when stop is requested', async () => {
    const calls: string[] = []
    const statusGate = Promise.withResolvers<void>()
    let running = false
    __setCliProcessImplForTests({
      execFile: ((_bin, args, _opts, done) => {
        const cmd = args.join(' ')
        calls.push(cmd)
        if (cmd === '--service-status' && calls.length === 1) {
          void statusGate.promise.then(() => done(null, '服务任务状态：未开启', ''))
          return
        }
        if (cmd === '--service-start') {
          running = true
          done(null, 'started', '')
          return
        }
        if (cmd === '--service-status') {
          done(null, running ? '服务任务状态：已开启（运行中）\n服务任务进程号：6601' : '服务任务状态：未开启', '')
          return
        }
        done(new Error(`unexpected: ${cmd}`), '', '')
      }) as typeof execFile,
    })

    const first = ensureCliServiceRunning()
    const second = ensureCliServiceRunning()
    const manualStart = runCliServiceAction('start')
    statusGate.resolve()
    const [r1, r2, r3] = await Promise.all([first, second, manualStart])
    expect(r1).toMatchObject({ running: true, pid: 6601, attemptedStart: true })
    expect(r2).toMatchObject({ running: true, pid: 6601, attemptedStart: true })
    expect(r3).toMatchObject({ running: true, pid: 6601 })
    expect(calls.filter(c => c === '--service-start')).toHaveLength(1)

    // Explicit stop while a status check is in flight supersedes auto-start.
    calls.length = 0
    running = false
    const raceGate = Promise.withResolvers<void>()
    __setCliProcessImplForTests({
      execFile: ((_bin, args, _opts, done) => {
        const cmd = args.join(' ')
        calls.push(cmd)
        if (cmd === '--service-status' && calls.length === 1) {
          void raceGate.promise.then(() => done(null, '服务任务状态：未开启', ''))
          return
        }
        if (cmd === '--service-stop') {
          running = false
          done(null, 'stopped', '')
          return
        }
        if (cmd === '--service-status') {
          done(null, '服务任务状态：未开启', '')
          return
        }
        done(new Error(`unexpected: ${cmd}`), '', '')
      }) as typeof execFile,
    })

    const pendingEnsure = ensureCliServiceRunning()
    const stopped = await runCliServiceAction('stop')
    raceGate.resolve()
    const ensureResult = await pendingEnsure
    expect(stopped.running).toBe(false)
    expect(ensureResult).toMatchObject({ running: false, attemptedStart: false })
    expect(calls).not.toContain('--service-start')
  })

  it('aborts the underlying probe only when all callers abort', async () => {
    let aborted = false
    const gate = Promise.withResolvers<void>()
    __setCliProcessImplForTests({
      execFile: ((_bin, args, opts, done) => {
        const cmd = args.join(' ')
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal
        signal?.addEventListener('abort', () => {
          aborted = true
          done(Object.assign(new Error('aborted'), { name: 'AbortError' }), '', '')
        }, { once: true })
        if (cmd === '--service-status') {
          void gate.promise.then(() => {
            if (!signal?.aborted) done(null, '服务任务状态：已开启（运行中）\n服务任务进程号：7701', '')
          })
        }
      }) as typeof execFile,
    })

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = ensureCliServiceRunning({ signal: c1.signal })
    const p2 = ensureCliServiceRunning({ signal: c2.signal })
    c1.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(aborted).toBe(false)
    gate.resolve()
    await expect(p2).resolves.toMatchObject({ running: true, pid: 7701, attemptedStart: false })

    // Single waiter aborting cancels the underlying execFile signal.
    const singleGate = Promise.withResolvers<void>()
    __setCliProcessImplForTests({
      execFile: ((_bin, _args, opts, done) => {
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal
        signal?.addEventListener('abort', () => {
          aborted = true
          done(Object.assign(new Error('aborted'), { name: 'AbortError' }), '', '')
        }, { once: true })
        void singleGate.promise
      }) as typeof execFile,
    })
    const c3 = new AbortController()
    const p3 = ensureCliServiceRunning({ signal: c3.signal })
    c3.abort()
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' })
    expect(aborted).toBe(true)
  })

  it('auto-starts the shared CLI service on plugin mount by default, respects opt-out, and starts when re-enabled', async () => {
    vi.stubEnv('DSH_DOUBAO_DISABLE_AUTO_SERVICE', '')
    const calls: string[] = []
    let running = false
    __setCliProcessImplForTests({
      execFile: ((_bin, args, _opts, done) => {
        const cmd = args.join(' ')
        calls.push(cmd)
        if (cmd === '--service-status') {
          done(null, running ? '服务任务状态：已开启（运行中）\n服务任务进程号：8801' : '服务任务状态：未开启', '')
          return
        }
        if (cmd === '--service-start') {
          running = true
          done(null, 'started', '')
          return
        }
        done(null, '{}', '')
      }) as typeof execFile,
    })

    // 1) Default mount starts the service automatically.
    const h1 = host()
    apply(h1.ctx)
    await vi.waitFor(() => {
      expect(calls).toEqual(['--service-status', '--service-start', '--service-status'])
    })
    expect(running).toBe(true)
    h1.dispose()

    // 2) Opt-out via stored setting skips auto-start on mount, then toggling on starts it immediately.
    calls.length = 0
    running = false
    writeStoredSetting(AUTO_START_CLI_SERVICE_FIELD, false)
    const h2 = host()
    apply(h2.ctx)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(calls).toEqual([])

    const w2 = h2.web()
    const res = await w2.postJson(DOUBAO_SAVE_PATH, { field: AUTO_START_CLI_SERVICE_FIELD, value: true })
    expect(res.status).toBe(200)
    await vi.waitFor(() => {
      expect(calls).toEqual(['--service-status', '--service-start', '--service-status'])
    })
    expect(running).toBe(true)
    h2.dispose()
  })
})
