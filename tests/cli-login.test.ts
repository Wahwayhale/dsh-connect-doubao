import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Lightweight hook harness so `DoubaoCliSection` can be rendered and inspected without a DOM.
const stateHooks: Array<{ value: unknown }> = []
let stateCursor = 0
let effectQueue: Array<() => unknown> = []
let collectEffects = true

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        stateHooks[idx] = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
        }
      }
      const slot = stateHooks[idx]!
      return [slot.value, (next: unknown) => {
        slot.value = typeof next === 'function'
          ? (next as (prev: unknown) => unknown)(slot.value)
          : next
      }]
    },
    useRef: (current: unknown) => ({ current }),
    useEffect: (fn: () => unknown) => {
      if (collectEffects) effectQueue.push(fn)
    },
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
  }
})

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import {
  __resetCliLoginForTests,
  __setCliProcessImplForTests,
  cancelCliLogin,
  cliAuthStatus,
  cliLoginSnapshot,
  extractLastQrImagePath,
  startCliLogin,
} from '../src/doubao-cli-upstream.ts'
import { DOUBAO_CLI_PATH, registerDoubaoCliRoute } from '../src/doubao-status.ts'
import { DOUBAO_CLI_PATH as CLIENT_CLI_PATH } from '../src/client/contract.ts'
import { DoubaoCliSection } from '../src/client/DoubaoQuotaCard.tsx'
import { translator, zh } from '../src/client/index.ts'

function pngBytes(tag: number): Buffer {
  const buf = Buffer.alloc(256, tag)
  buf[0] = 0x89; buf[1] = 0x50; buf[2] = 0x4e; buf[3] = 0x47
  buf.write('IEND', 248, 'ascii')
  return buf
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await sleep(40)
  }
}

interface SpawnHandle {
  args: string[]
  stdinEnded: boolean
  stdout: PassThrough
  stderr: PassThrough
  emitClose: (code: number) => void
}

interface FakeCliRig {
  spawns: SpawnHandle[]
  execCalls: string[][]
  spawnOpts: Array<{ stdin?: unknown; cwd?: string }>
  /** Control what `auth status --verify` reports on each call. */
  verifyResults: Array<{ ok: boolean; text: string }>
  verifications: number
}

function installFakeCli(hooks: {
  onSpawn?: (callIndex: number, handle: SpawnHandle) => void
  onLogout?: () => void
  logoutError?: Error
  onVerify?: () => void
} = {}): FakeCliRig {
  const rig: FakeCliRig = { spawns: [], execCalls: [], spawnOpts: [], verifyResults: [], verifications: 0 }

  const fakeSpawn = ((bin: string, args: string[], opts?: Record<string, unknown>) => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let stdinEnded = false
    const stdin = new Writable({
      write(_chunk, _enc, cb) { cb() },
      final(cb) { stdinEnded = true; cb() },
    })
    const child = Object.assign(new EventEmitter(), {
      pid: 985_000 + rig.spawns.length,
      stdout,
      stderr,
      stdin,
      kill: () => true,
      unref: () => {},
    }) as unknown as ChildProcess
    const handle: SpawnHandle = {
      args: [...args],
      get stdinEnded() { return stdinEnded },
      set stdinEnded(v: boolean) { stdinEnded = v },
      stdout,
      stderr,
      emitClose(code: number) {
        stdout.end()
        stderr.end()
        setTimeout(() => child.emit('close', code), 5)
      },
    }
    const idx = rig.spawns.length
    rig.spawns.push(handle)
    rig.spawnOpts.push(opts ?? {})
    setTimeout(() => hooks.onSpawn?.(idx, handle), 5)
    return child
  }) as unknown as typeof import('node:child_process').spawn

  const fakeExecFile = ((bin: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
    const callArgs = [...args]
    rig.execCalls.push(callArgs)
    setTimeout(() => {
      if (callArgs[0] === '--version') {
        cb(null, 'doubao 2.42.1\n', '')
        return
      }
      if (callArgs[0] === 'logout') {
        hooks.onLogout?.()
        cb(hooks.logoutError ?? null, '已退出登录\n', '')
        return
      }
      if (callArgs[0] === 'auth' && callArgs[1] === 'status') {
        rig.verifications++
        hooks.onVerify?.()
        const next = rig.verifyResults.length > 1 ? rig.verifyResults.shift()! : (rig.verifyResults[0] ?? { ok: false, text: '当前未登录' })
        if (next.ok) cb(null, '登录成功，账号已通过验证\n', '')
        else cb(new Error('exit 1'), '', next.text)
        return
      }
      if (callArgs[0] === 'model') {
        cb(null, '[]\n', '')
        return
      }
      cb(null, '', '')
    }, 2)
    return Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }) as unknown as ChildProcess
  }) as unknown as typeof import('node:child_process').execFile

  __setCliProcessImplForTests({ spawn: fakeSpawn, execFile: fakeExecFile })
  return rig
}

let tempDir = ''
const testTimers: NodeJS.Timeout[] = []
function later(fn: () => void, ms: number): void {
  const t = setTimeout(() => {
    const i = testTimers.indexOf(t)
    if (i !== -1) testTimers.splice(i, 1)
    fn()
  }, ms)
  testTimers.push(t)
}

beforeEach(() => {
  __resetCliLoginForTests()
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-cli-login-test-'))
  stateHooks.length = 0
  stateCursor = 0
  effectQueue = []
})

afterEach(() => {
  for (const t of testTimers.splice(0)) clearTimeout(t)
  __resetCliLoginForTests()
  __setCliProcessImplForTests(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

describe('CLI login output parsing', () => {
  it('extracts the LAST QR_IMAGE path, stripping ANSI color codes and quotes', () => {
    const p1 = join(tempDir, 'first.png').replace(/\\/g, '/')
    const p2 = join(tempDir, '张 三 qr.png')
    const raw = `\x1b[32mQR_IMAGE="${p1}"\x1b[0m\n用户已在手机上拒绝本次登录，请扫描下方的新二维码\nQR_IMAGE=${p2}  (临时文件)\n`
    expect(extractLastQrImagePath(raw)).toBe(resolve(p2))
    expect(extractLastQrImagePath('no qr here')).toBeNull()
  })
})

describe('CLI QR login manager', () => {
  it('reads a PNG that finishes writing AFTER its output chunk (polls instead of giving up), keeps stdin open, and never runs concurrent auth status while pending', async () => {
    const pngPath = join(tempDir, 'qrcode.png')
    // Only a partial file exists when `QR_IMAGE=` line is first emitted.
    writeFileSync(pngPath, pngBytes(0x22).subarray(0, 60))

    const rig = installFakeCli({
      onSpawn: (_idx, h) => {
        // Emit marker on stderr (CLI may use either stream), file still incomplete.
        h.stderr.write(`QR_IMAGE=${pngPath}\n`)
        // File finishes writing 450ms later, AFTER the stdout/stderr data event.
        later(() => { try { writeFileSync(pngPath, pngBytes(0x22)) } catch { /* cleaned up */ } }, 450)
      },
    })
    rig.verifyResults.push({ ok: false, text: '当前未登录' })

    startCliLogin()
    const started = await cliLoginSnapshot()
    expect(started).toMatchObject({ loginPending: true, qrDataUrl: null })
    await waitFor(() => rig.spawns.length === 1)
    const opts0 = rig.spawnOpts[0] as { stdio?: unknown[] } | undefined
    expect(opts0?.stdio?.[0]).toBe('pipe')

    await waitFor(() => rig.spawns.length === 1)
    // While login is pending, cliAuthStatus must NOT spawn a competing process.
    const busyStatus = await cliAuthStatus({ force: true })
    expect(busyStatus.loggedIn).toBe(false)
    expect(rig.execCalls.filter((c) => c[0] === 'auth')).toHaveLength(0)

    // After file is fully written on disk, the 300ms file poller picks it up even with no new stdout data.
    await waitFor(async () => false, 10).catch(() => undefined)
    const deadline = Date.now() + 3_000
    let view = await cliLoginSnapshot()
    while (view.qrDataUrl === null && Date.now() < deadline) {
      await sleep(60)
      view = await cliLoginSnapshot()
    }
    expect(view.qrDataUrl).toBe(`data:image/png;base64,${pngBytes(0x22).toString('base64')}`)
    expect(view.stage).toBe('qr_ready')
    expect(view.loginGeneration).toBe(started.loginGeneration)
    expect(view.loginPending).toBe(true)
    // Process still waiting for scan — stdin must remain open (not ended).
    expect(rig.spawns[0]!.stdinEnded).toBe(false)

    // Scan progress updates stage to `scanned` so the card tells user to confirm on phone.
    rig.spawns[0]!.stderr.write('已扫描二维码，正在等待手机确认...\n')
    await waitFor(() => false, 20).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 30))
    expect(await cliLoginSnapshot()).toMatchObject({ stage: 'scanned', loginGeneration: started.loginGeneration })

    // Complete sign-in on phone -> CLI exits 0 -> manager verifies online status.
    rig.verifyResults[0] = { ok: true, text: 'ok' }
    rig.spawns[0]!.emitClose(0)
    await waitFor(() => false, 80).catch(() => undefined)
    await sleep(80)
    const done = await cliLoginSnapshot()
    expect(done.loginGeneration).toBe(started.loginGeneration)
    expect(done.loginPending).toBe(false)
    expect(done.loggedIn).toBe(true)
    expect(done.qrDataUrl).toBeNull()
    expect(done.detail).toBeNull()
  }, 15_000)

  it('switches to a NEW QR image when CLI issues a replacement code after phone rejection', async () => {
    const p1 = join(tempDir, 'qr1.png')
    const p2 = join(tempDir, 'qr2.png')
    writeFileSync(p1, pngBytes(0x11))

    const rig = installFakeCli({
      onSpawn: (_idx, h) => {
        h.stdout.write(`QR_IMAGE=${p1}\n`)
        later(() => {
          try {
            writeFileSync(p2, pngBytes(0x77))
            h.stdout.write('用户已在手机上拒绝本次登录，请扫描下方的新二维码\n')
            h.stdout.write(`QR_IMAGE=${p2}\n`)
          } catch { /* cleaned up */ }
        }, 600)
      },
    })
    rig.verifyResults.push({ ok: false, text: '当前未登录' })

    startCliLogin()
    await sleep(200)
    const first = await cliLoginSnapshot()
    expect(first.qrDataUrl).toBe(`data:image/png;base64,${pngBytes(0x11).toString('base64')}`)

    await sleep(650)
    const second = await cliLoginSnapshot()
    expect(second.qrDataUrl).toBe(`data:image/png;base64,${pngBytes(0x77).toString('base64')}`)
    expect(second.qrDataUrl).not.toBe(first.qrDataUrl)

    cancelCliLogin()
  }, 15_000)

  it('auto-recovers a stale local session that exits 0 without a QR (runs logout once and retries once)', async () => {
    const pngPath = join(tempDir, 'retry.png')
    writeFileSync(pngPath, pngBytes(0x55))
    let logoutCount = 0
    let loginCount = 0
    const rig = installFakeCli({
      onLogout: () => { logoutCount += 1 },
      onSpawn: (_idx, h) => {
        loginCount += 1
        if (loginCount === 1) {
          // Local session still present -> CLI prints "已登录" and exits 0 WITHOUT a QR.
          h.stdout.write('已登录时保留当前会话，不重复扫码。\n')
          h.emitClose(0)
        } else {
          h.stdout.write(`QR_IMAGE=${pngPath}\n`)
        }
      },
    })
    rig.verifyResults.push({ ok: false, text: '保存的会话验证失败' })

    startCliLogin()
    await sleep(1_800)
    const view = await cliLoginSnapshot()
    expect(logoutCount).toBe(1)
    expect(loginCount).toBe(2)
    expect(view.loginPending).toBe(true)
    expect(view.qrDataUrl).toBe(`data:image/png;base64,${pngBytes(0x55).toString('base64')}`)

    cancelCliLogin()
  }, 15_000)

  it('does NOT logout or retry blindly on network errors, and surfaces the real CLI reason in `detail`', async () => {
    let logoutCount = 0
    const rig = installFakeCli({
      onLogout: () => { logoutCount += 1 },
      onSpawn: (_idx, h) => {
        h.stderr.write('无法连接登录服务，请检查网络后重试\n')
        h.emitClose(1)
      },
    })
    rig.verifyResults.push({ ok: false, text: '当前未登录' })

    startCliLogin()
    await sleep(600)
    const view = await cliLoginSnapshot()
    expect(logoutCount).toBe(0)
    expect(rig.spawns.filter((s) => s.args[0] === 'login')).toHaveLength(1)
    expect(view.loginPending).toBe(false)
    expect(view.detail).toContain('无法连接登录服务')
    expect(view.qrDataUrl).toBeNull()
  })

  it.each(['ETIMEDOUT', 'unexpected failure'])('does not log out a valid local session on verification error: %s', async detail => {
    const rig = installFakeCli({ onSpawn: (_, handle) => {
      handle.stdout.write('已登录，保留当前会话')
      handle.emitClose(0)
    } })
    rig.verifyResults.push({ ok: false, text: detail })
    startCliLogin()
    await waitFor(() => rig.verifications > 0)
    const view = await cliLoginSnapshot()
    expect(rig.execCalls.some(args => args[0] === 'logout')).toBe(false)
    expect(view).toMatchObject({ loginPending: false, detail: expect.stringContaining(detail === 'ETIMEDOUT' ? '网络' : '无法验证') })
  })

  it('does not report a successful switch if logout failed and login only verified the old session', async () => {
    const onSignedIn = vi.fn()
    const rig = installFakeCli({ logoutError: new Error('logout timeout'), onSpawn: (_, h) => h.emitClose(0) })
    rig.verifyResults.push({ ok: true, text: 'existing session' })
    startCliLogin({ relogin: true, onSignedIn })
    await waitFor(() => rig.verifications > 0)
    expect(await cliLoginSnapshot()).toMatchObject({ loginPending: false, detail: expect.stringContaining('切换') })
    expect(onSignedIn).not.toHaveBeenCalled()
    expect(rig.execCalls.some(args => args[0] === 'model')).toBe(false)
  })

  it('discards the former identity when a QR login is cancelled during verification', async () => {
    const onSignedIn = vi.fn()
    const onRelogin = vi.fn()
    const png = join(tempDir, 'confirmed.png')
    writeFileSync(png, pngBytes(0x33))
    const rig = installFakeCli({
      onSpawn: (_, h) => { h.stdout.write('QR_IMAGE=' + png + '\n'); h.emitClose(0) },
      onVerify: () => cancelCliLogin(),
    })
    rig.verifyResults.push({ ok: true, text: 'changed' })
    startCliLogin({ onRelogin, onSignedIn })
    await waitFor(() => rig.verifications > 0)
    expect(onRelogin).toHaveBeenCalledOnce()
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('invalidates the previous account on cancellation after phone confirmation, before CLI exit', () => {
    const rig = installFakeCli()
    const onRelogin = vi.fn()
    startCliLogin({ onRelogin })
    rig.spawns[0]!.stdout.write('手机已确认')
    cancelCliLogin()
    expect(onRelogin).toHaveBeenCalledOnce()
    expect(rig.execCalls).toEqual([])
  })

  it('does not let a slow pre-login poll hide a newer pending scan', async () => {
    const rig = installFakeCli()
    const pending = cliLoginSnapshot({ force: true })
    startCliLogin()
    const current = await cliLoginSnapshot()
    expect(await pending).toMatchObject({
      loginPending: true, loggedIn: false, stage: 'preparing', loginGeneration: current.loginGeneration,
    })
    expect(rig.execCalls).toEqual([['--version']])
  })

  it('never labels a cached signed-in result with a newer cancelled generation', async () => {
    const rig = installFakeCli()
    rig.verifyResults.push({ ok: true, text: '' }, { ok: false, text: 'not logged in' })
    expect((await cliLoginSnapshot()).loggedIn).toBe(true)
    // The cached read resumes only after both transitions have occurred.
    const stale = cliLoginSnapshot()
    startCliLogin()
    cancelCliLogin()
    const result = await stale
    const current = await cliLoginSnapshot()
    expect(result).toMatchObject({ loginGeneration: current.loginGeneration, loginPending: false, loggedIn: false })
  })

  it('cancels the pending logout with the login flow instead of leaving it running', async () => {
    let signal: AbortSignal | undefined
    let finish!: () => void
    const spawn = vi.fn()
    __setCliProcessImplForTests({
      spawn: spawn as unknown as typeof import('node:child_process').spawn,
      execFile: ((_bin, _args, opts, cb) => {
        signal = opts.signal
        finish = () => cb(null, '', '')
      }) as typeof import('node:child_process').execFile,
    })
    startCliLogin({ relogin: true })
    cancelCliLogin()
    finish()
    await new Promise(resolve => setImmediate(resolve))
    expect(spawn).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(true)
  })

  it('ends the entire scan at the deadline, even if the QR child never closes', async () => {
    vi.useFakeTimers()
    try {
      const rig = installFakeCli()
      startCliLogin()
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      // Timeout itself must not launch a fresh verification or recovery logout.
      expect(rig.execCalls).toEqual([])
      const snapshot = cliLoginSnapshot()
      await vi.advanceTimersByTimeAsync(10)
      expect(await snapshot).toMatchObject({ loginPending: false, stage: null, detail: expect.stringContaining('超时') })
      expect(rig.execCalls.map(args => args[0])).toEqual(['--version', 'auth'])
    } finally { vi.useRealTimers() }
  })

  it('does not launch a second process after a status read has been invalidated', async () => {
    const rig = installFakeCli()
    const stale = cliAuthStatus({ force: true })
    expect(rig.execCalls).toEqual([['--version']])
    cancelCliLogin()
    expect((await stale).loggedIn).toBe(false)
    expect(rig.execCalls).toEqual([['--version']])
  })

  it('ignores late progress and stops polling immediately on cancellation, even before process close', async () => {
    const rig = installFakeCli()
    const clear = vi.spyOn(globalThis, 'clearInterval')
    startCliLogin()
    const previous = rig.spawns[0]!
    cancelCliLogin()
    const stopped = clear.mock.calls.length
    startCliLogin()
    previous.stderr.write('已扫描二维码，正在等待手机确认...\n')
    previous.emitClose(1)
    expect((await cliLoginSnapshot()).stage).toBe('preparing')
    expect(stopped).toBeGreaterThan(0)
    rig.spawns.find((h, i) => i > 0 && h.args[0] === 'login')!.emitClose(1)
  })

  it('announces verified login once without a status poll, ignoring duplicate starts', async () => {
    const rig = installFakeCli({ onSpawn: (_, handle) => handle.emitClose(0) })
    rig.verifyResults.push({ ok: true, text: '' })
    const onLoginStart = vi.fn()
    const onSignedIn = vi.fn()
    const onRelogin = vi.fn()
    startCliLogin({ onLoginStart, onSignedIn })
    startCliLogin({ relogin: true, onLoginStart, onRelogin, onSignedIn })
    await waitFor(() => onSignedIn.mock.calls.length === 1)
    expect(onLoginStart).toHaveBeenCalledTimes(1)
    expect(onRelogin).not.toHaveBeenCalled()
    expect((await cliLoginSnapshot()).loggedIn).toBe(true)
    expect((await cliLoginSnapshot()).loginPending).toBe(false)
    expect(onSignedIn).toHaveBeenCalledTimes(1)
    expect(rig.execCalls.filter(args => args[0] === 'model')).toHaveLength(1)
  })

  it('relogin:true logs out first; cancelCliLogin stops pending cleanly and ignores late process close', async () => {
    const events: string[] = []
    const rig = installFakeCli({
      onLogout: () => { events.push('logout') },
      onSpawn: (_idx, h) => {
        events.push('login')
        h.stdout.write('正在获取登录二维码...\n')
      },
    })
    rig.verifyResults.push({ ok: false, text: '当前未登录' })

    startCliLogin({ relogin: true })
    // The rig registers its child before the asynchronous onSpawn hook runs.
    await waitFor(() => events.includes('login'))
    expect(rig.spawns).toHaveLength(1)
    expect(events).toEqual(['logout', 'login'])
    expect((await cliLoginSnapshot()).loginPending).toBe(true)

    cancelCliLogin()
    rig.spawns[0]!.emitClose(1)
    await sleep(50)
    const after = await cliLoginSnapshot({ force: true })
    expect(after.loginPending).toBe(false)
    expect(after.detail).toBeNull()
    expect(after.stage).toBeNull()
  })

  it('keeps the generation stable on reads but distinguishes two signed-in accounts even if polling missed the switch', async () => {
    const rig = installFakeCli({ onSpawn: (_, h) => {
      h.stdout.write('手机已确认\n')
      h.emitClose(0)
    } })
    rig.verifyResults.push({ ok: true, text: '' })
    const before = await cliLoginSnapshot()
    expect(before.loggedIn).toBe(true)
    expect((await cliLoginSnapshot()).loginGeneration).toBe(before.loginGeneration)
    expect((await cliLoginSnapshot({ force: true })).loginGeneration).toBe(before.loginGeneration)

    const onSignedIn = vi.fn()
    startCliLogin({ relogin: true, onSignedIn })
    await waitFor(() => onSignedIn.mock.calls.length === 1)
    const after = await cliLoginSnapshot()
    expect(after).toMatchObject({ loggedIn: true, loginPending: false })
    expect(after.loginGeneration).toBeGreaterThan(before.loginGeneration)
  })

  it('guards CLI writes and returns the current login generation on GET and every successful action', async () => {
    installFakeCli()

    let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
    const ctx = {
      webServer: {
        register(route: { path: string; handler: typeof handler }): () => void {
          expect(route.path).toBe(DOUBAO_CLI_PATH)
          handler = route.handler
          return () => undefined
        },
      },
    }
    registerDoubaoCliRoute(ctx as never)

    const call = async (method: string, body?: unknown, withWrite = true) => {
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
      const headers: Record<string, string> = { host: '127.0.0.1:39517', 'content-type': 'application/json' }
      if (method === 'POST' && withWrite) headers['x-dsh-doubao-write'] = '1'
      const req = { method, headers, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c } } as unknown as IncomingMessage
      let status = 0
      let parsed: Record<string, unknown> = {}
      const res = {
        writeHead(s: number) { status = s; return res },
        setHeader() { return res },
        end(payload: string) { parsed = JSON.parse(payload) as Record<string, unknown> },
      } as unknown as ServerResponse
      await handler!(req, res)
      return { status, body: parsed }
    }

    const initial = (await cliLoginSnapshot()).loginGeneration
    expect((await call('POST', { action: 'relogin' }, false)).status).toBe(403)
    expect((await call('GET')).body.loginGeneration).toBe(initial)
    expect((await call('POST', { action: 'refresh' })).body.loginGeneration).toBe(initial)

    const started = await call('POST', { action: 'login' })
    expect(started.status).toBe(200)
    expect(started.body.loginPending).toBe(true)
    expect(started.body.stage).toBe('preparing')
    const scanning = (await cliLoginSnapshot()).loginGeneration
    expect(scanning).toBeGreaterThan(initial)
    expect(started.body.loginGeneration).toBe(scanning)
    expect((await call('GET')).body.loginGeneration).toBe(scanning)
    expect((await call('POST', { action: 'login' })).body.loginGeneration).toBe(scanning)

    const cancelled = await call('POST', { action: 'cancel-login' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.loginPending).toBe(false)
    const stopped = (await cliLoginSnapshot()).loginGeneration
    expect(stopped).toBeGreaterThan(scanning)
    expect(cancelled.body.loginGeneration).toBe(stopped)

    const switching = await call('POST', { action: 'relogin' })
    expect(switching.body.loginGeneration).toBeGreaterThan(stopped)
    expect(switching.body.loginGeneration).toBe((await cliLoginSnapshot()).loginGeneration)

    expect((await call('POST', { action: 'bogus' })).status).toBe(400)
    cancelCliLogin()
  })
})

/* ------------------------------------------------------------------ *
 * DoubaoCliSection UI rendering — errors & stage text must be visible
 * ------------------------------------------------------------------ */

function collectTexts(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const n of node) collectTexts(n, out); return out }
  if (typeof node === 'object') {
    const el = node as { type?: unknown; props?: Record<string, unknown> }
    if (typeof el.type === 'function') collectTexts((el.type as (p: unknown) => unknown)(el.props ?? {}), out)
    else if (el.props?.children !== undefined) collectTexts(el.props.children, out)
  }
  return out
}

function collectButtons(node: unknown, out: Array<{ text: string; onClick?: () => void; disabled?: boolean }> = []): Array<{ text: string; onClick?: () => void; disabled?: boolean }> {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) collectButtons(n, out); return out }
  const el = node as { type?: unknown; props?: Record<string, unknown> }
  if (typeof el.type === 'function') {
    collectButtons((el.type as (p: unknown) => unknown)(el.props ?? {}), out)
    return out
  }
  if (el.type === 'button') {
    out.push({
      text: collectTexts(el.props?.children).join(''),
      onClick: el.props?.onClick as (() => void) | undefined,
      disabled: Boolean(el.props?.disabled),
    })
    return out
  }
  if (el.props?.children !== undefined) collectButtons(el.props.children, out)
  return out
}

describe('DoubaoCliSection error & stage visibility', () => {
  function renderWithView(view: Record<string, unknown>, postSpy?: (body: unknown) => void) {
    stateCursor = 0
    effectQueue = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postSpy?.(JSON.parse(String(init.body)))
      }
      return new Response(JSON.stringify(view), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const t = translator(zh)
    const render = () => {
      stateCursor = 0
      effectQueue = []
      return DoubaoCliSection({ t: (key, vars) => t(key, vars), canWrite: true })
    }
    collectEffects = true
    render()
    collectEffects = false
    for (const fn of effectQueue.splice(0)) fn()
    return { render }
  }

  it('shows real login failure reasons (view.detail) on the card instead of swallowing them', async () => {
    const { render } = renderWithView({
      ok: true, loggedIn: false, version: '2.42.1',
      detail: '连接共享服务超时，请稍后重试', loginPending: false, qrDataUrl: null, stage: null,
    })
    await sleep(20)
    const texts = collectTexts(render()).join(' | ')
    expect(texts).toContain('连接共享服务超时，请稍后重试')
    expect(texts).toContain('登录豆包 CLI')
  })

  it('shows preparing and scanned stage guidance while pending, and cancel button works', async () => {
    const { render } = renderWithView({
      ok: true, loggedIn: false, version: null, detail: null,
      loginPending: true, qrDataUrl: `data:image/png;base64,${pngBytes(1).toString('base64')}`, stage: 'scanned',
    })
    await sleep(20)
    const texts = collectTexts(render()).join(' | ')
    expect(texts).toContain('已扫码！请在手机豆包 App 上点击「确认登录」')
    const buttons = collectButtons(render())
    expect(buttons.map((b) => b.text)).toContain('取消扫码')
  })

  it('shows a dedicated CLI re-login button when signed in that posts action=relogin', async () => {
    let posted: unknown = null
    const { render } = renderWithView({
      ok: true, loggedIn: true, version: '2.42.1', detail: null,
      loginPending: false, qrDataUrl: null, stage: null,
    }, (b) => { posted = b })
    await sleep(20)
    const buttons = collectButtons(render())
    const relogin = buttons.find((b) => b.text === 'CLI 重新登录')
    expect(relogin).toBeDefined()
    expect(buttons.some((b) => b.text === '登录豆包 CLI')).toBe(false)
    relogin!.onClick!()
    await sleep(20)
    expect(posted).toEqual({ action: 'relogin' })
    expect(CLIENT_CLI_PATH).toBe(DOUBAO_CLI_PATH)
  })
})
