/**
 * Behavioral tests for Issue #19: DPAPI `spawnSync` timeout protection and
 * error propagation across both the primary (`ProtectedData`) and fallback
 * (`crypt32.dll`) PowerShell paths.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyQuotaView } from '../src/client/contract.ts'

const { spawnSyncMock, browserLoginMock } = vi.hoisted(() => ({
  spawnSyncMock: vi.fn(),
  browserLoginMock: vi.fn(),
}))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    spawnSync: spawnSyncMock,
  }
})

vi.mock('../src/doubao-auth-browser.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/doubao-auth-browser.ts')>('../src/doubao-auth-browser.ts')
  return {
    ...actual,
    browserLogin: browserLoginMock,
  }
})

import {
  CORE_AUTH_COOKIE_NAMES,
  DPAPI_TIMEOUT_MS,
  DpapiTimeoutError,
  clearCredentialCache,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from '../src/doubao-auth.ts'
import { doubaoQuotaView, registerDoubaoAuthRoute, type DoubaoAuthView } from '../src/doubao-status.ts'

function timedOutResult() {
  return {
    pid: 1234,
    output: [null, '', ''],
    stdout: 'DSH_DPAPI_OK:YWJj', // Partial output must never override ETIMEDOUT.
    stderr: '',
    status: null,
    signal: 'SIGTERM' as const,
    error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  }
}

describe('DPAPI spawnSync timeout protection (Issue #19)', () => {
  // setup-env isolates the worker home BEFORE the plugin resolves its data root.
  const file = join(homedir(), '.dsh', 'doubao-credentials-browser.dpapi')
  const pairs = new Map(CORE_AUTH_COOKIE_NAMES.map(name => [name, `val-${name}`]))

  beforeEach(() => {
    spawnSyncMock.mockReset()
    browserLoginMock.mockReset()
    mkdirSync(dirname(file), { recursive: true })
    vi.spyOn(performance, 'now').mockReturnValue(0)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearCredentialCache()
  })

  it('passes timeout: DPAPI_TIMEOUT_MS to primary spawnSync and does not fall back to native on timeout', () => {
    spawnSyncMock.mockReturnValueOnce(timedOutResult())

    expect(() => saveBrowserCredentials(pairs)).toThrow(DpapiTimeoutError)

    // Primary timed out: must NOT spawn the native fallback and double-block the event loop.
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    const opts = spawnSyncMock.mock.calls[0]?.[2] as { timeout?: number; windowsHide?: boolean } | undefined
    expect(opts?.timeout).toBe(DPAPI_TIMEOUT_MS)
    expect(opts?.windowsHide).toBe(true)
  })

  it('limits module discovery to Windows PowerShell built-ins before either helper loads Add-Type', () => {
    const scripts: string[] = []
    spawnSyncMock.mockImplementation((_exe: string, args: string[]) => {
      const encoded = args.indexOf('-EncodedCommand')
      scripts.push(encoded >= 0
        ? Buffer.from(args[encoded + 1]!, 'base64').toString('utf16le')
        : readFileSync(args[args.indexOf('-File') + 1]!, 'utf8'))
      return { status: 1, stdout: '', stderr: '' }
    })
    expect(() => saveBrowserCredentials(pairs)).toThrow('exited with status 1')
    expect(scripts).toHaveLength(2)
    for (const script of scripts) {
      const limit = script.indexOf('$env:PSModulePath = "$PSHOME\\Modules"')
      expect(limit).toBeGreaterThanOrEqual(0)
      expect(script.indexOf('Add-Type')).toBeGreaterThan(limit)
    }
  })

  it('reports a distinct quota timeout and caches the failure for 15s after completion', async () => {
    writeFileSync(file, Buffer.from('sealed-bytes'))

    // Simulate wall-clock time actually advancing by DPAPI_TIMEOUT_MS + 10ms during the blocked spawnSync.
    let fakeNow = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    spawnSyncMock.mockImplementation(() => {
      fakeNow += DPAPI_TIMEOUT_MS + 10
      return timedOutResult()
    })

    const first = loadDoubaoCredentials({ force: true })
    expect(first).toMatchObject({ ok: false, errorKind: 'dpapi_timeout' })
    expect(first.reason).toContain('超时')
    expect(first.reason).not.toContain('重新登录')
    const quota = await doubaoQuotaView()
    expect(quota).toMatchObject({ ok: false, errorKind: 'dpapi_timeout' })
    expect(classifyQuotaView(quota)).toBe('dpapi_timeout')
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)

    // 1ms after the 15s timeout returned, the failure cache MUST still be valid
    // (regression for capturing `now` before the blocking DPAPI call).
    fakeNow += 1
    const second = loadDoubaoCredentials()
    expect(second).toBe(first)
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)

    // Still cached just before the 15s post-completion TTL expires.
    fakeNow += 14_998
    expect(loadDoubaoCredentials().ok).toBe(false)
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)

    // Once 15s have elapsed after completion, a fresh attempt is allowed.
    fakeNow += 1
    expect(loadDoubaoCredentials().ok).toBe(false)
    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
  })

  it('gives the native fallback only the remaining time and cleans its temp script on timeout', () => {
    spawnSyncMock
      .mockImplementationOnce(() => {
        vi.mocked(performance.now).mockReturnValue(12_000)
        return { status: 1, stdout: '', stderr: 'Add-Type failed' }
      })
      .mockReturnValueOnce(timedOutResult())

    expect(() => saveBrowserCredentials(pairs)).toThrow(
      `Windows DPAPI helper timed out (${DPAPI_TIMEOUT_MS}ms)`,
    )

    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
    const primaryOpts = spawnSyncMock.mock.calls[0]?.[2] as { timeout?: number } | undefined
    const fallbackArgs = spawnSyncMock.mock.calls[1]?.[1] as string[] | undefined
    const fallbackOpts = spawnSyncMock.mock.calls[1]?.[2] as { timeout?: number } | undefined
    expect(primaryOpts?.timeout).toBe(DPAPI_TIMEOUT_MS)
    expect(fallbackOpts?.timeout).toBe(DPAPI_TIMEOUT_MS - 12_000)
    expect(fallbackArgs).toContain('-File')

    // Temp scratch directory created by dpapiCallNative must be cleaned up even on timeout.
    const scriptArgIdx = fallbackArgs ? fallbackArgs.indexOf('-File') + 1 : -1
    const scriptPath = scriptArgIdx > 0 ? fallbackArgs?.[scriptArgIdx] : undefined
    expect(scriptPath).toBeTruthy()
    expect(existsSync(scriptPath!)).toBe(false)
    expect(existsSync(dirname(scriptPath!))).toBe(false)
  })

  it('never starts a fallback with timeout zero when the primary used the entire budget', () => {
    spawnSyncMock.mockImplementationOnce(() => {
      vi.mocked(performance.now).mockReturnValue(DPAPI_TIMEOUT_MS)
      return { status: 1, stdout: '', stderr: 'Add-Type failed' }
    })
    expect(() => saveBrowserCredentials(pairs)).toThrow(DpapiTimeoutError)
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    { status: null, signal: 'SIGTERM', stdout: 'DSH_DPAPI_OK:YWJj', message: 'signal SIGTERM' },
    { status: 1, signal: null, stdout: 'AccessDenied', message: 'exited with status 1' },
    { status: 0, signal: null, stdout: '', message: 'no usable output' },
  ])('never persists output from a failed helper: $message', ({ message, ...result }) => {
    spawnSyncMock.mockReturnValue({ ...result, stderr: 'private diagnostics' })
    expect(() => saveBrowserCredentials(pairs)).toThrow(message)
    expect(existsSync(file)).toBe(false)
  })

  it('does not trigger a second DPAPI block in POST /auth when saveBrowserCredentials times out', async () => {
    writeFileSync(file, Buffer.from('existing-sealed-blob'))

    browserLoginMock.mockResolvedValueOnce({ ok: true, pairs })
    spawnSyncMock.mockReturnValueOnce(timedOutResult())

    let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
    registerDoubaoAuthRoute({
      webServer: {
        register(route: { handler: typeof handler }) {
          handler = route.handler
          return () => { handler = undefined }
        },
      },
    } as never)

    const body = Buffer.from(JSON.stringify({ action: 'login' }), 'utf8')
    const req = Object.assign({
      method: 'POST',
      headers: {
        host: '127.0.0.1:63052',
        'content-type': 'application/json',
        'x-dsh-doubao-write': '1',
      },
    }, {
      async *[Symbol.asyncIterator]() { yield body },
    }) as unknown as IncomingMessage
    const captured = { status: 0, body: {} as DoubaoAuthView }
    const res = {
      writeHead(status: number) { captured.status = status; return res },
      end(payload: string) { captured.body = JSON.parse(payload) as DoubaoAuthView },
    } as unknown as ServerResponse

    await handler!(req, res)
    expect(captured.status).toBe(200)
    expect(captured.body.signedIn).toBe(false)
    expect(captured.body.expiresAt).toBeNull()
    expect(captured.body.daysLeft).toBeNull()
    expect(captured.body.errorKind).toBe('dpapi_timeout')
    expect(captured.body.detail).toContain('超时')
    expect(classifyQuotaView(undefined, { auth: captured.body })).toBe('dpapi_timeout')
    expect(readFileSync(file, 'utf8')).toBe('existing-sealed-blob')
    // Only the save attempt spawned PowerShell — catch block must NOT re-enter DPAPI via authView().
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
  })

  it('still falls back to native DPAPI and succeeds when primary fails for a non-timeout reason', () => {
    const sealedPayload = Buffer.from('native-sealed-bytes', 'utf8').toString('base64')
    spawnSyncMock
      .mockReturnValueOnce({
        pid: 3001,
        output: [null, '', 'Add-Type System.Security blocked'],
        stdout: '',
        stderr: 'Add-Type System.Security blocked',
        status: 1,
        signal: null,
      })
      .mockReturnValueOnce({
        pid: 3002,
        output: [null, `DSH_DPAPI_OK:${sealedPayload}`, ''],
        stdout: `DSH_DPAPI_OK:${sealedPayload}`,
        stderr: '',
        status: 0,
        signal: null,
      })

    saveBrowserCredentials(pairs)
    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
    expect(readFileSync(file, 'utf8')).toBe('native-sealed-bytes')
  })

  it('still skips the native fallback when the primary call reports DPAPI_CALL_FAILED', () => {
    writeFileSync(file, Buffer.from('corrupt-blob'))
    spawnSyncMock.mockReturnValueOnce({
      pid: 2002,
      output: [null, 'DPAPI_CALL_FAILED', ''],
      stdout: 'DPAPI_CALL_FAILED',
      stderr: '',
      status: 3,
      signal: null,
    })

    const res = loadDoubaoCredentials({ force: true })
    expect(res.ok).toBe(false)
    expect(res.reason).toContain('rejected the blob')
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
  })
})
