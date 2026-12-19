/**
 * msToken is a ROLLING credential, not a login-time constant.
 *
 * Doubao hands a fresh token back on every response (`x-ms-token`, and
 * occasionally `Set-Cookie`). The official page keeps the cookie jar and the
 * `msToken` query parameter in lockstep. The plugin used to rotate only the
 * cookie header: the query kept the login-time value, which is accepted for
 * roughly twenty minutes and then answered with 710022004 — for every later
 * request, until the user signed in again.
 *
 * These tests pin the whole chain:
 *   - a rotation is absorbed from every upstream response kind;
 *   - the next chat / quota / task-poll request carries the NEW token in BOTH
 *     the Cookie header and the URL query;
 *   - the merged jar can be sealed back to disk so a host restart keeps it;
 *   - a fresh login drops the cached web identity along with the old rotations.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { fetchQuota, invalidateQuotaCache } from '../src/doubao-quota.ts'
import {
  absorbSetCookies,
  browserFingerprint,
  currentCookiePairs,
  currentCookieValue,
  invalidateBrowserFingerprint,
  invalidateRenewals,
  persistRenewals,
  streamChat,
} from '../src/doubao-upstream.ts'

function credentialsWith(msToken: string): DoubaoCredentials {
  const pairs = new Map<string, string>(REQUIRED_COOKIE_NAMES.map((name) => [name, `login-${name}`]))
  pairs.set('msToken', msToken)
  return {
    ok: true,
    header: [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; '),
    pairs,
  }
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const SUCCESS_BODY = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-1' } })
  + frame('STREAM_CHUNK', {
    content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'ok' } } }] },
  })
  + frame('SSE_REPLY_END', {})

function success(headers: Record<string, string> = {}): Response {
  return new Response(SUCCESS_BODY, { status: 200, headers })
}

function cookieHeaderOf(init: RequestInit | undefined): string {
  const headers = new Headers(init?.headers)
  return headers.get('cookie') ?? ''
}

let directory = ''
let savedUserProfile: string | undefined
let savedHome: string | undefined

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'doubao-ms-token-'))
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = join(directory, 'circuit.json')
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  delete process.env.DSH_DOUBAO_TASK
  invalidateRenewals()
  invalidateQuotaCache()
  // Keep the fingerprint file inside the scratch directory.
  savedUserProfile = process.env.USERPROFILE
  savedHome = process.env.HOME
  process.env.USERPROFILE = directory
  process.env.HOME = directory
  invalidateBrowserFingerprint()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  invalidateRenewals()
  invalidateBrowserFingerprint()
  invalidateQuotaCache()
  rmSync(directory, { recursive: true, force: true })
  if (savedUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedUserProfile
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  delete process.env.DSH_DOUBAO_BROWSER_RELAY
  delete process.env.DSH_DOUBAO_RISK_STATE_PATH
  delete process.env.DSH_DOUBAO_RISK_COOLDOWN_MS
  delete process.env.DSH_DOUBAO_MIN_INTERVAL_MS
})

describe('msToken rotation', () => {
  it('sends the rotated msToken in both the query and the Cookie header of the next turn', async () => {
    const credentials = credentialsWith('login-token')
    const seen: Array<{ url: URL; cookie: string }> = []
    const send = vi.fn(async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: new URL(String(url)), cookie: cookieHeaderOf(init) })
      return seen.length === 1 ? success({ 'x-ms-token': 'rotated-1' }) : success()
    })
    vi.stubGlobal('fetch', send)

    await streamChat('first', { credentials })
    await streamChat('second', { credentials })

    expect(seen).toHaveLength(2)
    // First request: login-time token, in both places.
    expect(seen[0]!.url.searchParams.get('msToken')).toBe('login-token')
    expect(seen[0]!.cookie).toContain('msToken=login-token')
    // Second request: the token the server just rolled, in both places.
    expect(seen[1]!.url.searchParams.get('msToken')).toBe('rotated-1')
    expect(seen[1]!.cookie).toContain('msToken=rotated-1')
    expect(seen[1]!.cookie).not.toContain('msToken=login-token')
  })

  it('also rotates on Set-Cookie values, not only on x-ms-token', () => {
    const credentials = credentialsWith('login-token')
    absorbSetCookies(new Headers({
      'set-cookie': 'bd_sso_hi3jfd=renewed-sso; Domain=doubao.com; Max-Age=31536000',
    }), credentials)
    expect(currentCookieValue(credentials, 'bd_sso_hi3jfd')).toBe('renewed-sso')
    expect(currentCookieValue(credentials, 'msToken')).toBe('login-token')
    expect(currentCookieValue(credentials, 'sessionid')).toBe('login-sessionid')
  })

  it('keeps the rotation from a quota read for the next chat request', async () => {
    const credentials = credentialsWith('login-token')
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      urls.push(String(url))
      if (String(url).includes('/quota/summary')) {
        return Response.json({ code: 0, data: {} }, { headers: { 'x-ms-token': 'quota-rotated' } })
      }
      return success()
    }))

    await fetchQuota({ credentials })
    await streamChat('after quota', { credentials })

    const quotaUrl = new URL(urls[0]!)
    expect(quotaUrl.searchParams.get('msToken')).toBe('login-token')
    const chatUrl = new URL(urls[1]!)
    expect(chatUrl.searchParams.get('msToken')).toBe('quota-rotated')
  })

  it('re-reads the token for every task poll instead of freezing it at task start', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const credentials = credentialsWith('login-token')
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller } })
    const pollTokens: Array<string | null> = []
    let pollCount = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const href = String(url)
      if (href.includes('/chat/completion')) return new Response(stream)
      pollTokens.push(new URL(href).searchParams.get('msToken'))
      pollCount += 1
      return Response.json({ code: 0, data: { msgs: [] } }, { headers: { 'x-ms-token': `poll-${pollCount}` } })
    }))

    const task = streamChat('long task', { credentials, taskMode: true })
    await vi.advanceTimersByTimeAsync(12_001)
    expect(pollTokens).toEqual(['login-token', 'poll-1', 'poll-2', 'poll-3'])

    body.enqueue(new TextEncoder().encode(SUCCESS_BODY))
    body.close()
    expect((await task).text).toBe('ok')
  })

  it('drops the rotation on a fresh login (invalidateRenewals)', () => {
    const credentials = credentialsWith('login-token')
    absorbSetCookies(new Headers({ 'x-ms-token': 'rotated-1' }), credentials)
    expect(currentCookieValue(credentials, 'msToken')).toBe('rotated-1')
    invalidateRenewals()
    expect(currentCookieValue(credentials, 'msToken')).toBe('login-token')
  })

  it('seals the merged jar so a restart does not fall back to the login-time token', () => {
    const credentials = credentialsWith('login-token')
    absorbSetCookies(new Headers({
      'x-ms-token': 'rotated-2',
      'set-cookie': 'bd_sso_hi3jfd=renewed-sso; Domain=doubao.com; Max-Age=31536000',
    }), credentials)
    const saved: Array<Map<string, string>> = []
    expect(persistRenewals((pairs) => { saved.push(pairs) }, credentials)).toBe(true)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.get('msToken')).toBe('rotated-2')
    expect(saved[0]!.get('bd_sso_hi3jfd')).toBe('renewed-sso')
    expect(saved[0]!.get('sessionid')).toBe('login-sessionid')
    // The caller's own jar is never mutated by a rotation.
    expect(credentials.pairs.get('msToken')).toBe('login-token')
    expect(currentCookiePairs(credentials).get('msToken')).toBe('rotated-2')
  })
})

describe('browser fingerprint refresh', () => {
  it('picks up the fingerprint written by a new sign-in without a restart', () => {
    const path = join(directory, '.dsh', 'doubao-browser-fingerprint.json')
    rmSync(join(directory, '.dsh'), { recursive: true, force: true })
    mkdirSync(join(directory, '.dsh'), { recursive: true })
    const write = (ua: string, deviceId: string): void => {
      writeFileSync(path, JSON.stringify({
        userAgent: ua,
        referer: 'https://www.doubao.com/chat/',
        query: { aid: '497858', device_id: deviceId },
      }), 'utf8')
    }
    write('UA-old', 'device-old')
    expect(browserFingerprint()?.userAgent).toBe('UA-old')
    write('UA-new', 'device-new')
    // Still the cached identity until the login route invalidates it.
    expect(browserFingerprint()?.userAgent).toBe('UA-old')
    invalidateBrowserFingerprint()
    expect(browserFingerprint()?.userAgent).toBe('UA-new')
    expect(browserFingerprint()?.query?.device_id).toBe('device-new')
  })
})
