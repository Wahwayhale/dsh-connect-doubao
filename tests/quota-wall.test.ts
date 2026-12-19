/**
 * The quota wall after heavy use (~20M tokens).
 *
 * Doubao answers a request past the quota with the same umbrella code as
 * throttling — bare `710022004`, no verification decision. The plugin used to
 * relay that as "拒绝，原因未明，等几分钟再试" while the real state was "quota
 * spent" (the 7-day rolling cap can be full while the monthly package still
 * has headroom, so the section-level `usage_exhausted` flag stayed false).
 *
 * These tests pin:
 *   - a single full window blocks its entitlement;
 *   - a preflight with a full window returns a quota message, never 710022004;
 *   - a bare 710022004 is re-labelled as quota once the quota reading confirms
 *     the wall (exhausted or nearly exhausted), with the reset time;
 *   - unrelated refusals (slider, low usage) are left untouched.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeQuotaExhaustion,
  describeQuotaPressure,
  evaluateQuotaExhausted,
  invalidateQuotaCache,
  quotaNearlyExhausted,
  quotaPressure,
} from '../src/doubao-quota.ts'
import {
  classifyDoubaoFailure,
  describeDoubaoFailure,
  DoubaoUpstreamError,
  isRetryableFailure,
  invalidateRenewals,
} from '../src/doubao-upstream.ts'
import { createDoubaoShim, explainQuotaRejection } from '../src/doubao-shim.ts'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'

vi.mock('../src/doubao-profile.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/doubao-profile.ts')>(),
  listDoubaoProfiles: () => [],
  findDoubaoUserDataDir: () => undefined,
}))
vi.mock('../src/doubao-auth.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/doubao-auth.ts')>()
  return {
    ...actual,
    loadDoubaoCredentials: () => ({
      ok: true,
      header: 'sessionid=fixture; msToken=fixture',
      pairs: new Map([
        ...actual.REQUIRED_COOKIE_NAMES.map(name => [name, 'fixture'] as const),
        ['msToken', 'fixture'] as const,
      ]),
    }),
  }
})

const DAY = 86_400_000
let now = Date.now()
let directory = ''

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, 'test-value'])),
}

function quotaData(windows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return {
    window_limit_section: {
      usage_exhausted: false,
      window_limit_groups: [{ feature_group_name: 'general', window_limits: windows }],
    },
    ...extra,
  }
}

const weekly = (percent: number, end = now + 2 * DAY) => ({
  window_type: 2,
  used_percent: percent,
  start_time: 0,
  end_time: end,
})
const pkg = (percent: number, end = now + 20 * DAY) => ({
  window_type: 4,
  used_percent: percent,
  start_time: 0,
  end_time: end,
})

beforeEach(() => {
  now += 10 * 86_400_000
  vi.useFakeTimers({ toFake: ['Date'], now })
  directory = mkdtempSync(join(tmpdir(), 'doubao-quota-wall-'))
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = join(directory, 'circuit.json')
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  delete process.env.DSH_DOUBAO_TASK
  invalidateQuotaCache()
  invalidateRenewals()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  invalidateQuotaCache()
  invalidateRenewals()
  rmSync(directory, { recursive: true, force: true })
  delete process.env.DSH_DOUBAO_RISK_STATE_PATH
  delete process.env.DSH_DOUBAO_BROWSER_RELAY
  delete process.env.DSH_DOUBAO_RISK_COOLDOWN_MS
  delete process.env.DSH_DOUBAO_MIN_INTERVAL_MS
})

describe('quota window exhaustion', () => {
  it('treats ONE full window in the main section as blocking, even when the section flag is false', () => {
    // Weekly rolling cap spent; monthly package still at 40%. This is the
    // shape a burst of ~20M tokens produces, and the old code said "not
    // exhausted" because usage_exhausted was false.
    expect(evaluateQuotaExhausted(quotaData([weekly(100), pkg(40)]))).toBe(true)
    // Same via amounts only (plans that omit used_percent).
    expect(evaluateQuotaExhausted(quotaData([
      { window_type: 2, used_amount: '2,100', total_amount: '2,100' },
      pkg(40),
    ]))).toBe(true)
  })

  it('does not treat nearly-full windows as exhausted (preflight must not cut usable quota)', () => {
    expect(evaluateQuotaExhausted(quotaData([weekly(99), pkg(40)]))).toBe(false)
    expect(evaluateQuotaExhausted(quotaData([weekly(40), pkg(89)]))).toBe(false)
  })

  it('keeps the promotional-bonus rule: bonus exhaustion alone never blocks, main exhaustion alone never blocks while bonus remains', () => {
    const bonus = (percent: number) => ({
      window_type: 3,
      used_percent: percent,
      start_time: 0,
      end_time: now + DAY,
    })
    const incentive = (percent: number) => ({
      usage_exhausted: percent >= 100,
      window_limit_groups: [{ window_limits: [bonus(percent)] }],
    })
    expect(evaluateQuotaExhausted(quotaData([weekly(40), pkg(40)], { incentive_quota_section: incentive(100) }))).toBe(false)
    expect(evaluateQuotaExhausted(quotaData([weekly(100), pkg(40)], { incentive_quota_section: incentive(20) }))).toBe(false)
    expect(evaluateQuotaExhausted(quotaData([weekly(100), pkg(40)], { incentive_quota_section: incentive(100) }))).toBe(true)
  })

  it('reports pressure and names the busiest main window', () => {
    const quota = {
      exhausted: false,
      windows: [
        { type: 'weekly' as const, windowType: 2, usedPercent: 95, remainingPercent: 5, resetsAt: now + 2 * DAY, startedAt: 0, windowMs: 0 },
        { type: 'package' as const, windowType: 4, usedPercent: 40, remainingPercent: 60, resetsAt: now + 20 * DAY, startedAt: 0, windowMs: 0 },
      ],
      fetchedAt: now,
    }
    expect(quotaPressure(quota)).toBe(95)
    expect(quotaNearlyExhausted(quota)).toBe(true)
    expect(quotaNearlyExhausted({ ...quota, windows: [quota.windows[1]!] })).toBe(false)
    const text = describeQuotaPressure(quota, now)
    expect(text).toContain('即将用尽')
    expect(text).toContain('近 7 天额度')
    expect(text).toContain('95%')
    expect(text).toContain('2d')
  })

  it('describes a full window with its recovery time', () => {
    const quota = {
      exhausted: true,
      windows: [
        { type: 'weekly' as const, windowType: 2, usedPercent: 100, remainingPercent: 0, resetsAt: now + 2 * DAY, startedAt: 0, windowMs: 0 },
        { type: 'package' as const, windowType: 4, usedPercent: 40, remainingPercent: 60, resetsAt: now + 20 * DAY, startedAt: 0, windowMs: 0 },
      ],
      fetchedAt: now,
    }
    const text = describeQuotaExhaustion(quota, now)
    expect(text).toContain('额度已用尽')
    expect(text).toContain('近 7 天额度')
    expect(text).toContain('2d')
    expect(text).toContain('订阅与额度管理')
  })
})

describe('bare 710022004 reconciliation', () => {
  const bare = () => new DoubaoUpstreamError('豆包拒绝了这次请求（710022004）', 710022004, false)

  it('re-labels the refusal as quota exhausted when a main window is spent, naming the reset', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      code: 0,
      data: quotaData([weekly(100, now + 2 * DAY), pkg(40)]),
    })))
    const explained = await explainQuotaRejection(bare())
    expect(explained).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(explained as DoubaoUpstreamError)).toBe('quota_exhausted')
    const message = describeDoubaoFailure(explained)
    expect(message).toContain('额度已用尽')
    expect(message).toContain('近 7 天额度')
    expect(message).toContain('2d')
    expect(message).not.toContain('710022004')
    expect(message).not.toContain('原因未明')
    expect(isRetryableFailure(explained)).toBe(false)
  })

  it('re-labels the refusal as quota pressure when the window is nearly spent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      code: 0,
      data: quotaData([weekly(95, now + 2 * DAY), pkg(40)]),
    })))
    const explained = await explainQuotaRejection(bare())
    expect(classifyDoubaoFailure(explained as DoubaoUpstreamError)).toBe('quota_exhausted')
    const message = describeDoubaoFailure(explained)
    expect(message).toContain('即将用尽')
    expect(message).toContain('95%')
    expect(message).toContain('近 7 天额度')
  })

  it('leaves the refusal alone when the quota reading shows plenty of headroom', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      code: 0,
      data: quotaData([weekly(30), pkg(20)]),
    })))
    const original = bare()
    const explained = await explainQuotaRejection(original)
    expect(explained).toBe(original)
    expect(classifyDoubaoFailure(explained as DoubaoUpstreamError)).toBe('upstream')
  })

  it('never touches a real slider challenge or a non-710022004 error', async () => {
    const send = vi.fn(async () => Response.json({ code: 0, data: {} }))
    vi.stubGlobal('fetch', send)
    const slider = new DoubaoUpstreamError('slider', 710022004, true)
    expect(await explainQuotaRejection(slider)).toBe(slider)
    const other = new DoubaoUpstreamError('other', 710020202)
    expect(await explainQuotaRejection(other)).toBe(other)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('shim: quota wall instead of an unexplained 710022004', () => {
  function streamError(payload: Record<string, unknown>): Response {
    return new Response('id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify(payload) + '\n\n', { status: 200 })
  }
  const THROTTLE = { error_code: 710022004, error_msg: 'rate limit' }

  it('blocks before sending when a main window is already full, with the reset time', async () => {
    const localFetch = globalThis.fetch
    const chatCalls = vi.fn(async () => streamError(THROTTLE))
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('/alice/commerce/')) {
        return Response.json({ code: 0, data: quotaData([weekly(100, now + 2 * DAY), pkg(40)]) })
      }
      return chatCalls()
    }))
    const shim = createDoubaoShim({ resolveCredentials: () => credentials })
    try {
      const response = await localFetch(await shim.baseUrl() + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false, model: '0', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const body = await response.text()
      expect(response.status).toBe(429)
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect(body).toContain('额度已用尽')
      expect(body).toContain('近 7 天额度')
      expect(body).toContain('quota_exhausted')
      expect(body).not.toContain('710022004')
      expect(chatCalls).not.toHaveBeenCalled()
    } finally {
      await shim.close()
    }
  })

  it('turns a bare 710022004 into the quota-pressure message when the window is nearly spent', async () => {
    const localFetch = globalThis.fetch
    const chatCalls = vi.fn(async () => streamError(THROTTLE))
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('/alice/commerce/')) {
        return Response.json({ code: 0, data: quotaData([weekly(96, now + 2 * DAY), pkg(40)]) })
      }
      return chatCalls()
    }))
    const shim = createDoubaoShim({ resolveCredentials: () => credentials })
    try {
      const base = await shim.baseUrl()
      const ask = () => localFetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false, model: '0', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const first = await ask()
      const body = await first.text()
      expect(first.status).toBe(429)
      expect(body).toContain('即将用尽')
      expect(body).toContain('96%')
      expect(body).toContain('近 7 天额度')
      expect(body).not.toContain('原因未明')
      expect(chatCalls).toHaveBeenCalledTimes(1)

      // The 60s pause still holds; the second call never reaches the upstream.
      const second = await ask()
      expect(await second.text()).toContain('本轮未发送')
      expect(chatCalls).toHaveBeenCalledTimes(1)
    } finally {
      await shim.close()
    }
  })

  it('still reports the generic refusal when quota is healthy', async () => {
    const localFetch = globalThis.fetch
    const chatCalls = vi.fn(async () => streamError(THROTTLE))
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('/alice/commerce/')) {
        return Response.json({ code: 0, data: quotaData([weekly(20), pkg(20)]) })
      }
      return chatCalls()
    }))
    const shim = createDoubaoShim({ resolveCredentials: () => credentials })
    try {
      const response = await localFetch(await shim.baseUrl() + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false, model: '0', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const body = await response.text()
      expect(response.status).toBe(409)
      expect(body).toContain('DOUBAO_REQUEST_REJECTED')
      expect(body).toContain('710022004')
      expect(body).not.toContain('额度')
      expect(chatCalls).toHaveBeenCalledTimes(1)
    } finally {
      await shim.close()
    }
  })
})
