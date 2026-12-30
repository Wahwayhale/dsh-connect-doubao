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

afterEach(() => {
  vi.unstubAllGlobals()
  invalidateCheckinCache()
})

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('doubaoSignin network resilience & error classification', () => {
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

  it('classifies business code 710012001 (session rejected) as login_expired for both signin and detail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { code: 710012001, message: '登录状态无效' })))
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
