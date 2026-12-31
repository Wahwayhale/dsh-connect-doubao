/**
 * Behavioral tests for Issue #19: DPAPI `spawnSync` timeout protection and
 * error propagation across both the primary (`ProtectedData`) and fallback
 * (`crypt32.dll`) PowerShell paths.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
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
  invalidateCredentialCache,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from '../src/doubao-auth.ts'
import { registerDoubaoAuthRoute } from '../src/doubao-status.ts'

function timedOutResult() {
  return {
    pid: 1234,
    output: [null, '', ''],
    stdout: '',
    stderr: '',
    status: null,
    signal: 'SIGTERM' as const,
    error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  }
}

describe('DPAPI spawnSync timeout protection (Issue #19)', () => {
  let home: string
  let savedUserProfile: string | undefined
  let savedHome: string | undefined

  beforeEach(() => {
    spawnSyncMock.mockReset()
    browserLoginMock.mockReset()
    invalidateCredentialCache()
    savedUserProfile = process.env.USERPROFILE
    savedHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), 'dsh-doubao-dpapi-timeout-'))
    process.env.USERPROFILE = home
    process.env.HOME = home
  })

  afterEach(() => {
    vi.restoreAllMocks()
    invalidateCredentialCache()
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(home, { recursive: true, force: true })
  })

  it('passes timeout: DPAPI_TIMEOUT_MS to primary spawnSync and does not fall back to native on timeout', () => {
    spawnSyncMock.mockReturnValueOnce(timedOutResult())

    const pairs = new Map(CORE_AUTH_COOKIE_NAMES.map((name) => [name, `val-${name}`]))
    expect(() => saveBrowserCredentials(pairs)).toThrow(DpapiTimeoutError)

    // Primary timed out: must NOT spawn the native fallback and double-block the event loop.
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    const opts = spawnSyncMock.mock.calls[0]?.[2] as { timeout?: number; windowsHide?: boolean } | undefined
    expect(opts?.timeout).toBe(DPAPI_TIMEOUT_MS)
    expect(opts?.windowsHide).toBe(true)
  })

  it('surfaces an explicit timeout reason on loadDoubaoCredentials, classifies it as unreadable, and caches the failure for 15s AFTER timeout completion', () => {
    mkdirSync(join(home, '.dsh'), { recursive: true })
    writeFileSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'), Buffer.from('sealed-bytes'))

    // Simulate wall-clock time actually advancing by DPAPI_TIMEOUT_MS + 10ms during the blocked spawnSync.
    let fakeNow = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    spawnSyncMock.mockImplementation(() => {
      fakeNow += DPAPI_TIMEOUT_MS + 10
      return timedOutResult()
    })

    const first = loadDoubaoCredentials({ force: true })
    expect(first.ok).toBe(false)
    expect(first.reason).toContain(`Windows DPAPI helper timed out (${DPAPI_TIMEOUT_MS}ms)`)
    expect(first.reason).toContain('无法解密')
    expect(first.reason).not.toContain('produced no output')
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)

    expect(classifyQuotaView({
      ok: false,
      profile: '<not found>',
      plan: null,
      exhausted: false,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
      available: null,
      fetchedAt: 1,
      error: first.reason ?? null,
    })).toBe('unreadable')

    // 1ms after the 15s timeout returned, the failure cache MUST still be valid
    // (regression for capturing `now` before the blocking DPAPI call).
    fakeNow += 1
    const second = loadDoubaoCredentials()
    expect(second.ok).toBe(false)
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

  it('also bounds the native fallback spawnSync with DPAPI_TIMEOUT_MS and cleans up its temp script on timeout', () => {
    // Primary fails with a non-timeout, non-rejected error (e.g. System.Security load failure),
    // triggering fallback to dpapiCallNative, which then times out.
    spawnSyncMock
      .mockReturnValueOnce({
        pid: 1001,
        output: [null, '', 'Add-Type failed'],
        stdout: '',
        stderr: 'Add-Type failed',
        status: 1,
        signal: null,
      })
      .mockReturnValueOnce(timedOutResult())

    const pairs = new Map(CORE_AUTH_COOKIE_NAMES.map((name) => [name, `val-${name}`]))
    expect(() => saveBrowserCredentials(pairs)).toThrow(
      `Windows DPAPI helper timed out (${DPAPI_TIMEOUT_MS}ms)`,
    )

    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
    const primaryOpts = spawnSyncMock.mock.calls[0]?.[2] as { timeout?: number } | undefined
    const fallbackArgs = spawnSyncMock.mock.calls[1]?.[1] as string[] | undefined
    const fallbackOpts = spawnSyncMock.mock.calls[1]?.[2] as { timeout?: number } | undefined
    expect(primaryOpts?.timeout).toBe(DPAPI_TIMEOUT_MS)
    expect(fallbackOpts?.timeout).toBe(DPAPI_TIMEOUT_MS)
    expect(fallbackArgs).toContain('-File')

    // Temp scratch directory created by dpapiCallNative must be cleaned up even on timeout.
    const scriptArgIdx = fallbackArgs ? fallbackArgs.indexOf('-File') + 1 : -1
    const scriptPath = scriptArgIdx > 0 ? fallbackArgs?.[scriptArgIdx] : undefined
    expect(scriptPath).toBeTruthy()
    expect(existsSync(scriptPath!)).toBe(false)
    expect(existsSync(dirname(scriptPath!))).toBe(false)
  })

  it('does not trigger a second DPAPI block in POST /auth when saveBrowserCredentials times out', async () => {
    mkdirSync(join(home, '.dsh'), { recursive: true })
    writeFileSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'), Buffer.from('existing-sealed-blob'))

    const pairs = new Map(CORE_AUTH_COOKIE_NAMES.map((name) => [name, `val-${name}`]))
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
    const captured = { status: 0, body: {} as Record<string, unknown> }
    const res = {
      writeHead(status: number) { captured.status = status; return res },
      end(payload: string) { captured.body = JSON.parse(payload) as Record<string, unknown> },
    } as unknown as ServerResponse

    await handler!(req, res)
    expect(captured.status).toBe(200)
    expect(captured.body.signedIn).toBe(false)
    expect(captured.body.expiresAt).toBeNull()
    expect(captured.body.daysLeft).toBeNull()
    expect(String(captured.body.detail)).toContain(`Windows DPAPI helper timed out (${DPAPI_TIMEOUT_MS}ms)`)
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

    const pairs = new Map(CORE_AUTH_COOKIE_NAMES.map((name) => [name, `val-${name}`]))
    saveBrowserCredentials(pairs)
    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
    expect(existsSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'))).toBe(true)
  })

  it('still skips the native fallback when the primary call reports DPAPI_CALL_FAILED', () => {
    mkdirSync(join(home, '.dsh'), { recursive: true })
    writeFileSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'), Buffer.from('corrupt-blob'))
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
