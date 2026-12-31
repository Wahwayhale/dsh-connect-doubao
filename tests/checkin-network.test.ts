import { afterEach, describe, expect, it, vi } from 'vitest'

const loadCredsMock = vi.fn(() => ({ ok: true }))
vi.mock('../src/doubao-auth.ts', () => ({
  loadDoubaoCredentials: () => loadCredsMock(),
}))
vi.mock('../src/doubao-account-http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-account-http.ts')>()
  return {
    ...actual,
    buildHeaders: () => ({ 'content-type': 'application/json' }),
    absorbSetCookies: () => {},
    browserFingerprint: () => null,
  }
})

import { CAMPAIGN_TIMEOUT_MS, doubaoSignin, doubaoCheckinView, invalidateCheckinCache } from '../src/doubao-checkin.ts'
import { registerAutoCheckin, RETRY_INTERVAL_MS } from '../src/doubao-auto-checkin.ts'

const dpapiTimeout = { ok: false, errorKind: 'dpapi_timeout', reason: 'Local decryption timed out' } as const

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  invalidateCheckinCache()
})

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('doubaoSignin network resilience & error classification', () => {
  it('retries auto sign-in the same day after a local DPAPI timeout', async () => {
    loadCredsMock.mockReturnValueOnce(dpapiTimeout)
    const request = vi.fn(async () => jsonResponse(200, { code: 0, data: { idempotent: false } }))
    vi.stubGlobal('fetch', request)
    let now = Date.parse('2026-12-11T02:00:00Z') // 10:00 Beijing time
    const handle = registerAutoCheckin({ enabled: () => true, now: () => now, initialDelayMs: 0, stateFile: false })
    try {
      expect(await handle.tick()).toMatchObject({ attempts: 1, done: false, outcome: null, reason: 'dpapi_timeout' })
      expect(request).not.toHaveBeenCalled()

      now += RETRY_INTERVAL_MS
      expect(await handle.tick()).toMatchObject({ attempts: 2, done: true, outcome: 'signed', reason: null })
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      handle.dispose()
    }
  })

  it('does not send or cache a detail request on DPAPI timeout and can read again after recovery', async () => {
    loadCredsMock.mockReturnValueOnce(dpapiTimeout)
    const request = vi.fn(async () => jsonResponse(200, { code: 0, data: { tasks: [
      { task_kind: 'daily_signin', daily_checkin: { checked_in_today: false } },
    ] } }))
    vi.stubGlobal('fetch', request)
    expect(await doubaoCheckinView()).toMatchObject({ ok: false, state: 'unknown', reason: 'dpapi_timeout', detail: null })
    expect(request).not.toHaveBeenCalled()
    expect(await doubaoCheckinView()).toMatchObject({ ok: true, state: 'unsigned' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([
    { credentials: dpapiTimeout, reason: 'dpapi_timeout' },
    { credentials: { ok: false }, reason: 'login_expired' },
  ])('reports $reason for both sign-in and detail without sending a request', async ({ credentials, reason }) => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    for (const read of [doubaoSignin, doubaoCheckinView]) {
      loadCredsMock.mockReturnValueOnce(credentials)
      expect(await read()).toMatchObject({ ok: false, reason, detail: null })
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('attaches a 15s timeout signal to campaign fetch requests', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return jsonResponse(200, { code: 0, data: { idempotent: false, reward_amount: 200, continuous_days: 3, checkin_date: '2026-12-29' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const r = await doubaoSignin()
    expect(r.ok).toBe(true)
    expect(r.rewardAmount).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(CAMPAIGN_TIMEOUT_MS).toBe(15_000)
  })

  it('returns reason=network_error instead of throwing on network failure / timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('socket hang up') }))
    const r = await doubaoSignin()
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('network_error')
    expect(r.detail).toBeNull()
  })

  it.each([
    { status: 401, body: {} },
    { status: 200, body: { code: 710012001, message: '登录状态无效' } },
  ])('classifies rejected sessions (HTTP $status, $body) as login_expired for both signin and detail', async ({ status, body }) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(status, body)))
    const r = await doubaoSignin()
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('login_expired')

    invalidateCheckinCache()
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('login_expired')
  })

  it('classifies 710010702 as client_required and preserves numeric code in detail without raw message text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { code: 710010702, msg: '系统错误', message: 'system error' })))
    const r = await doubaoSignin()
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('client_required')
    expect(r.detail).toBe('code 710010702')

    invalidateCheckinCache()
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('client_required')

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { code: 710099999, message: 'secret-like fragment' })))
    const u = await doubaoSignin()
    expect(u.ok).toBe(false)
    expect(u.reason).toBe('upstream_error')
    expect(u.detail).toBe('code 710099999')
  })

  it('prioritizes the explicit string code over conflicting upstream hints', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { code: ' 710010702 ', message: '请重新登录，活动验证' })))
    expect(await doubaoSignin()).toMatchObject({ ok: false, reason: 'client_required', detail: 'code 710010702' })
  })

  it.each(['account', 'day'])('does not share an in-flight detail read or restore stale cache after a %s change', async change => {
    vi.useFakeTimers({ now: Date.parse('2026-12-11T15:59:59Z') })
    const detail = (signed: boolean) => jsonResponse(200, { code: 0, data: { tasks: [{
      task_kind: 'daily_signin', daily_checkin: { checked_in_today: signed, last_checkin_date: '2026-12-10' },
    }] } })
    const pending = Promise.withResolvers<Response>()
    const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(detail(false))
    vi.stubGlobal('fetch', request)
    const old = doubaoCheckinView()
    if (change === 'account') invalidateCheckinCache()
    else vi.setSystemTime(Date.parse('2026-12-11T16:00:00Z'))
    const current = doubaoCheckinView()
    expect(request).toHaveBeenCalledTimes(2)
    expect(await current).toMatchObject({ state: 'unsigned', date: change === 'day' ? '2026-12-12' : '2026-12-11' })
    pending.resolve(detail(true))
    await old
    expect((await doubaoCheckinView()).state).toBe('unsigned')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('supersedes a background detail read after official-client check-in and merges concurrent refreshes', async () => {
    const old = Promise.withResolvers<Response>()
    const fresh = Promise.withResolvers<Response>()
    const request = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    vi.stubGlobal('fetch', request)
    const background = doubaoCheckinView()
    const refresh = doubaoCheckinView({ force: true })
    const duplicate = doubaoCheckinView({ force: true })
    expect(request).toHaveBeenCalledTimes(2)
    fresh.resolve(jsonResponse(200, { code: 0, data: { tasks: [{
      task_kind: 'daily_signin', daily_checkin: { checked_in_today: true },
    }] } }))
    for (const view of await Promise.all([refresh, duplicate])) expect(view.state).toBe('signed')
    old.resolve(jsonResponse(200, { code: 0, data: { tasks: [] } }))
    await background
    expect((await doubaoCheckinView()).state).toBe('signed')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('forwards msToken and web_tab_id query params when credentials carry cookie pairs', async () => {
    loadCredsMock.mockReturnValueOnce({
      ok: true,
      pairs: new Map([['msToken', 'tok-abc']]),
    } as never)
    let seenUrl = ''
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      seenUrl = String(url)
      return jsonResponse(200, { code: 0, data: { idempotent: true } })
    }))
    const r = await doubaoSignin()
    expect(r.ok).toBe(true)
    const parsed = new URL(seenUrl)
    expect(parsed.searchParams.get('msToken')).toBe('tok-abc')
    expect(parsed.searchParams.get('web_tab_id')).toMatch(/^[0-9a-f-]{36}$/)
  })
})
