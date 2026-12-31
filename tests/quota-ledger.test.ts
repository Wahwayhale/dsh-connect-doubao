import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentCookieValue, invalidateRenewals } from '../src/doubao-account-http.ts'
import { loadDoubaoCredentials, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { __setAcpChatImplForTests, enqueueCliTurn } from '../src/doubao-cli-upstream.ts'
import { __setPointsUsageLedgerForTests, PointsUsageLedger } from '../src/doubao-points-ledger.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { fetchQuota, invalidateQuotaCache } from '../src/doubao-quota.ts'

vi.mock('../src/doubao-auth.ts', async (original) => ({
  ...await original<typeof import('../src/doubao-auth.ts')>(),
  loadDoubaoCredentials: vi.fn(),
}))

const meta = { model: 'm', modelName: 'Model' }
const stats = { inputTokens: 2, outputTokens: 1, durationMs: 10 }
const loopbackFetch = globalThis.fetch
const http = vi.fn<typeof fetch>()
function account(id: string): DoubaoCredentials {
  return {
    ok: true, header: `sessionid=${id}; msToken=${id}`,
    pairs: new Map([['sessionid', id], ['msToken', id]]),
  }
}
function balance(points: number, token?: string): Response {
  return Response.json({ data: { quota_remaining_amount: points } }, {
    headers: token ? { 'x-ms-token': token } : {},
  })
}

function grant(remaining: number, total: number, used = total - remaining, categoryTotal = total) {
  return Response.json({ data: {
    quota_remaining_amount: remaining,
    quota_blance_usage: [{ category: 3, title: '赠送', total_amount: categoryTotal, used_amount: used }],
    incentive_quota_section: { window_limit_groups: [{ window_limits: [
      { window_type: 3, total_amount: total, used_amount: used },
    ] }] },
  } })
}

let active: DoubaoCredentials
let ledger: PointsUsageLedger
beforeEach(() => {
  active = account('active')
  vi.mocked(loadDoubaoCredentials).mockImplementation(() => active)
  ledger = new PointsUsageLedger('quota')
  vi.stubGlobal('fetch', http)
})
afterEach(() => {
  invalidateQuotaCache()
  invalidateRenewals()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('shim quota lifecycle', () => {
  let shim: DoubaoShim
  beforeEach(() => {
    __setPointsUsageLedgerForTests(ledger)
    shim = createDoubaoShim({ modelsProvider: () => [] })
  })
  afterEach(async () => {
    await shim.close()
    __setAcpChatImplForTests(undefined)
    __setPointsUsageLedgerForTests(undefined)
  })

  async function messageContent(response: Response) {
    const body = await response.json() as { choices: [{ message: { content: string } }] }
    return body.choices[0].message.content
  }

  async function send(content: unknown, signal?: AbortSignal, model?: string) {
    return loopbackFetch((await shim.baseUrl()) + '/v1/chat/completions', {
      method: 'POST', ...(signal ? { signal } : {}),
      headers: { authorization: 'Bearer ' + shim.token(), 'content-type': 'application/json' },
      body: JSON.stringify({ stream: false, model, messages: [{ role: 'user', content }] }),
    })
  }

  it('delivers each image once even when grant changes or a failed balance read prevent settlement', async () => {
    const reference = 'https://example.test/reference.png'
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const chat = vi.fn(async () => ({
      text: '', thinking: false, images: [{ url: 'https://example.test/output.png', verifiedBytes: png }],
    }))
    await shim.close()
    shim = createDoubaoShim({ modelsProvider: () => [], chatImpl: chat })
    http.mockResolvedValueOnce(grant(100, 500)).mockResolvedValueOnce(grant(94, 500))
      .mockResolvedValueOnce(grant(94, 500)).mockResolvedValueOnce(grant(294, 700))
      .mockResolvedValueOnce(grant(294, 700)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(grant(294, 700)).mockResolvedValueOnce(grant(294, 700))
    const edit = [{ type: 'text', text: '改为蓝色' }, { type: 'image_url', image_url: { url: reference } }]
    for (const [i, content] of ['画一个方块', edit, edit, '画一个圆'].entries()) {
      const reply = await send(content, undefined, 'image-gen')
      expect(reply.status).toBe(200)
      const markdown = await messageContent(reply)
      const links = Array.from(String(markdown).matchAll(/!\[豆包生图 \d+\]\((.*)\)/g))
      expect(links).toHaveLength(1)
      expect(await readFile(links[0]![1]!)).toEqual(png)
      await vi.waitFor(() => expect(ledger.view().totalCalls).toBe(i + 1))
    }
    expect(chat).toHaveBeenCalledTimes(4)
    expect(chat).toHaveBeenNthCalledWith(2, '改为蓝色', expect.objectContaining({ skill: 'imageGen', referenceImages: [reference] }))
    expect(http).toHaveBeenCalledTimes(8)
    expect(ledger.view()).toMatchObject({
      measuredCount: 2, totalMeasuredPoints: 6, byModel: [{ model: 'image-gen', calls: 4, points: 6 }],
      entries: [{ points: 0 }, { points: null }, { points: null }, { points: 6 }],
    })
  })

  it('does not invalidate a running turn when a second caller cancels in the CLI queue', async () => {
    http.mockResolvedValueOnce(balance(100)).mockResolvedValueOnce(balance(100)).mockResolvedValueOnce(balance(94))
    const release = Promise.withResolvers<void>()
    const started = vi.fn()
    const queued = vi.fn()
    const cancelled = vi.fn()
    __setAcpChatImplForTests((_prompt, options) => {
      queued()
      options.signal?.addEventListener('abort', cancelled, { once: true })
      return enqueueCliTurn(async () => {
        started()
        await release.promise
        return { text: 'ok', thinking: false, images: [] }
      }, options.signal, options.callbacks?.onQueueWait)
    })
    const first = send('first')
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce())
      const controller = new AbortController()
      const second = send('second', controller.signal)
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2))
      controller.abort()
      await expect(second).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce())
    } finally { release.resolve() }
    expect(await messageContent(await first)).toBe('ok')
    await vi.waitFor(() => expect(ledger.view().totalCalls).toBe(1))
    expect(started).toHaveBeenCalledOnce()
    expect(ledger.view().entries[0]?.points).toBe(6)
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('aborts an in-flight quota preflight on disconnect without dispatching a turn', async () => {
    const chat = vi.fn(async () => ({ text: 'unexpected', thinking: false, images: [] }))
    __setAcpChatImplForTests(chat)
    const pending = Promise.withResolvers<Response>()
    http.mockReturnValueOnce(pending.promise)
    const controller = new AbortController()
    const response = send('cancel during preflight', controller.signal)
    try {
      await vi.waitFor(() => expect(http).toHaveBeenCalledOnce())
      controller.abort()
      await expect(response).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(http.mock.calls[0]?.[1]?.signal?.aborted).toBe(true))
    } finally { pending.resolve(balance(100)) }
    expect(chat).not.toHaveBeenCalled()
    expect(ledger.view().totalCalls).toBe(0)
  })
})

describe('quota preflight → points ledger', () => {
  it('ignores panel cache hits, reuses the exact preflight once and reads again only after completion', async () => {
    http.mockResolvedValueOnce(balance(999)).mockResolvedValueOnce(balance(100, 'rotated')).mockResolvedValueOnce(balance(93))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const panel = await fetchQuota()
    expect(await fetchQuota({ force: true })).toBe(panel)
    await ledger.begin(meta, { ...scope, quota: panel }).complete(stats)
    const quota = await fetchQuota(scope)
    const turn = ledger.begin(meta, { ...scope, quota })
    await ledger.begin(meta, { ...scope, quota }).complete(stats)
    expect(http).toHaveBeenCalledTimes(2)
    await Promise.all([turn.complete(stats), turn.complete(stats)])
    expect(http).toHaveBeenCalledTimes(3)
    expect(new Headers(http.mock.calls[2]![1]?.headers).get('cookie')).toContain('msToken=rotated')
    expect(ledger.view().entries.map(e => e.points)).toEqual([7, null, null])
    expect(await fetchQuota()).toBe(panel)
  })

  it('never joins a pending request or lets an after-read overwrite another turn’s handoff', async () => {
    const pending = Promise.withResolvers<Response>()
    http.mockResolvedValueOnce(balance(100)).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(balance(96)).mockResolvedValueOnce(balance(94))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const first = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    const secondRead = fetchQuota(scope)
    await first.complete(stats)
    expect(http).toHaveBeenCalledTimes(3)
    pending.resolve(balance(96))
    await ledger.begin(meta, { ...scope, quota: await secondRead }).complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([2, 4])
  })

  it('does not lose a successful handoff when another preflight using the same credentials fails', async () => {
    const pending = Promise.withResolvers<Response>()
    http.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('cancelled')).mockResolvedValueOnce(balance(96))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const firstRead = fetchQuota(scope)
    expect((await fetchQuota(scope)).error).toBeDefined()
    pending.resolve(balance(100))
    await ledger.begin(meta, { ...scope, quota: await firstRead }).complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([4])
  })

  it('does not bill an already settled turn twice if the next preflight sampled a stale balance', async () => {
    const pending = Promise.withResolvers<Response>()
    http.mockResolvedValueOnce(balance(100)).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(balance(96)).mockResolvedValueOnce(balance(94))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const first = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    const secondRead = fetchQuota(scope)
    await first.complete(stats)
    pending.resolve(balance(100))
    await ledger.begin(meta, { ...scope, quota: await secondRead }).complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([2, 4])
    expect(http).toHaveBeenCalledTimes(4)
  })

  it('keeps a measurement across a known msToken renewal, without sharing it with a different session', async () => {
    http.mockResolvedValueOnce(balance(100, 'rotated')).mockResolvedValueOnce(balance(96))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const first = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    active = { ...active, header: 'sessionid=active; msToken=rotated', pairs: new Map(active.pairs).set('msToken', 'rotated') }
    await first.complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([4])
  })

  it('does not guess a cost for overlapping turns and releases abandoned measurements', async () => {
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    for (const points of [100, 100, 98, 97, 94]) http.mockResolvedValueOnce(balance(points))
    const begin = async () => ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    const first = await begin()
    const second = await begin()
    await first.complete(stats)
    await second.complete(stats)
    const abandoned = await begin()
    abandoned.discard()
    await (await begin()).complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([3, null, null])
    expect(http).toHaveBeenCalledTimes(5)
  })

  it('does not bill an overlapping turn with a failed preflight to a healthy turn', async () => {
    http.mockResolvedValueOnce(balance(100)).mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(balance(85))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const first = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    const second = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    await second.complete(stats)
    await first.complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([null, null])
    expect(http).toHaveBeenCalledTimes(2)
  })

  it('never subtracts a partial window sum from an official account balance', async () => {
    http.mockResolvedValueOnce(balance(950)).mockResolvedValueOnce(Response.json({ data: {
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { window_type: 4, used_amount: 10, total_amount: 100 },
      ] }] },
    } }))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    expect(ledger.view().entries[0]?.points).toBeNull()
  })

  it.each([
    ['a top-up without a breakdown', () => balance(100), () => balance(294)],
    ['a grant offsetting a larger debit', () => grant(100, 500), () => grant(94, 700)],
    ['an expired grant', () => grant(300, 700), () => grant(94, 500)],
    ['a change only in the category total', () => grant(100, 500), () => grant(94, 500, 406, 700)],
    ['a change only in the window total', () => grant(100, 500), () => grant(94, 700, 406, 500)],
    ['a usage counter reset', () => grant(100, 500), () => grant(94, 500, 1)],
    ['usage rising without a balance change', () => grant(100, 500), () => grant(100, 500, 406)],
    ['a debit smaller than reported usage', () => grant(100, 500), () => grant(94, 500, 410)],
    ['a debit with unchanged complete counters', () => grant(100, 500), () => grant(94, 500, 400)],
    ['a missing breakdown', () => grant(100, 500), () => balance(94)],
  ] as const)('leaves image cost unknown across %s and recovers on a stable pair', async (_label, before, after) => {
    http.mockResolvedValueOnce(before()).mockResolvedValueOnce(after())
      .mockResolvedValueOnce(grant(94, 500)).mockResolvedValueOnce(grant(94, 500))
      .mockResolvedValueOnce(grant(94, 500)).mockResolvedValueOnce(grant(88, 500))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    for (let i = 0; i < 3; i++) {
      await ledger.begin({ model: 'image-gen', modelName: 'Seedream' }, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    }
    expect(ledger.view().entries.map(e => e.points)).toEqual([6, 0, null])
    expect(ledger.view()).toMatchObject({ totalCalls: 3, measuredCount: 2, totalMeasuredPoints: 6 })
    expect(http).toHaveBeenCalledTimes(6)
  })

  it('does not rebase a queued preflight onto a different grant', async () => {
    http.mockResolvedValueOnce(grant(100, 500)).mockResolvedValueOnce(grant(100, 500))
      .mockResolvedValueOnce(grant(294, 700)).mockResolvedValueOnce(grant(290, 700))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const first = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    const queued = await fetchQuota(scope)
    await first.complete(stats)
    await ledger.begin(meta, { ...scope, quota: queued }).complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([null, null])
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('does not reuse a queued snapshot with the same balance but different counters', async () => {
    http.mockResolvedValueOnce(grant(110, 500)).mockResolvedValueOnce(grant(100, 500, 390))
      .mockResolvedValueOnce(grant(100, 500)).mockResolvedValueOnce(grant(94, 500, 396))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const first = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    const queued = await fetchQuota(scope)
    await first.complete(stats)
    await ledger.begin(meta, { ...scope, quota: queued }).complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([null, 10])
    expect(http).toHaveBeenCalledTimes(3)
  })

  it.each(['categories', 'windows'] as const)('matches reordered %s by identity, rejecting ambiguous or inconsistent counters', async kind => {
    const expiry = Date.now() + 90_000
    const sample = (debit: number, used: number, duplicate = false) => {
      const rows = [40 + used, 60].map((amount, i) => ({
        category: duplicate ? 3 : 3 + i, window_type: 3, end_time: duplicate ? expiry : expiry + i * 10_000,
        total_amount: 100, used_amount: amount,
      }))
      if (used) rows.reverse()
      return Response.json({ data: {
        quota_remaining_amount: 100 - debit,
        ...(kind === 'categories' ? { quota_blance_usage: rows }
          : { incentive_quota_section: { window_limit_groups: [{ window_limits: rows }] } }),
      } })
    }
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    for (const [debit, used, duplicate] of [[6, 6, false], [0, 6, false], [6, 6, true]] as const) {
      http.mockResolvedValueOnce(sample(0, 0, duplicate)).mockResolvedValueOnce(sample(debit, used, duplicate))
      await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    }
    expect(ledger.view().entries.map(e => e.points)).toEqual([null, null, 6])
  })

  describe.each(['categories', 'windows'] as const)('reported percentages in %s', kind => {
    function sample(points: number, percent: number | undefined, used?: number) {
      const rows = [{ category: 3, window_type: 3, total_amount: 500, used_amount: used, used_percent: percent }]
      return Response.json({ data: { quota_remaining_amount: points,
        ...(kind === 'categories' ? { quota_blance_usage: rows }
          : { incentive_quota_section: { window_limit_groups: [{ window_limits: rows }] } }),
      } })
    }

    it('rejects a reset even without amounts', async () => {
      const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
      http.mockResolvedValueOnce(sample(100, 80)).mockResolvedValueOnce(sample(94, 5))
      await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
      expect(ledger.view().entries[0]?.points).toBeNull()
    })

    it.each([
      // [case, used before, reported % before, used after, reported % after, cost]
      ['rejects a percentage rise on unchanged usage', 400, 80, 400, 90, null],
      ['rejects even a one-point rise from reported zero on flat usage', 0, 0, 0, 1, null],
      ['rejects a percentage reset despite a debit', 400, 80, 406, 5, null],
      ['rejects a jump too large for the debit', 400, 80, 406, 90, null],
      ['counts stable readings as measured zero', 400, 80, 400, 80, 0],
      ['allows a debit within a rounded percentage', 400, 80, 401, 80, 1],
      ['allows a debit across a rounding boundary', 404, 80, 405, 81, 1],
      ['accepts a missing first percentage and a rounded second', 401, undefined, 402, 80, 1],
      ['accepts a rounded first percentage and a missing second', 403, 81, 404, undefined, 1],
      ['preserves stable usage when one percentage is absent', 401, 80, 401, undefined, 0],
    ] as const)('%s', async (_label, start, a, end, b, expected) => {
      const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
      http.mockResolvedValueOnce(sample(500 - start, a, start)).mockResolvedValueOnce(sample(500 - end, b, end))
      await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
      expect(ledger.view()).toMatchObject({ measuredCount: expected === null ? 0 : 1, entries: [{ points: expected }] })
    })
  })

  it.each([
    // Both main caps track the same spend. The two grants are independent.
    ['rejects grants exceeding the debit', 0, [6, 6], 6, null],
    ['rejects grants plus main spend exceeding the debit', 2, [3, 3], 6, null],
    ['rejects a debit with all counters unchanged', 0, [0, 0], 6, null],
    ['counts the same main spend only once', 6, [0, 0], 6, 6],
    ['accepts a split across both grants', 0, [2, 4], 6, 6],
    ['accepts a split across the main balance and grants', 2, [1, 3], 6, 6],
    ['preserves a measured zero', 0, [0, 0], 0, 0],
  ] as const)('stacked caps: %s', async (_label, main, grants, debit, expected) => {
    const expiry = Date.now() + 90_000
    const sample = (spent: number, caps: number, bonuses: readonly number[]) => Response.json({ data: {
      quota_remaining_amount: 300 - spent,
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { window_type: 4, total_amount: 100, used_amount: caps },
        { window_type: 2, total_amount: 50, used_amount: caps },
      ] }] },
      incentive_quota_section: { window_limit_groups: [{ window_limits: bonuses.map((used, i) => ({
        window_type: 3, total_amount: 100, used_amount: used, end_time: expiry + i * 10_000,
      })) }] },
    } })
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    http.mockResolvedValueOnce(sample(0, 0, [0, 0])).mockResolvedValueOnce(sample(debit, main, grants))
    await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    expect(ledger.view()).toMatchObject({ measuredCount: expected === null ? 0 : 1, entries: [{ points: expected }] })
  })

  it.each(['stacked', 'incomplete', 'independent'] as const)('only sums independent, complete balances: %s', async kind => {
    const sample = (used: number) => Response.json({ data: {
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { window_type: 4, used_amount: kind === 'stacked' ? used : 10, total_amount: 100 },
        ...(kind === 'stacked' ? [{ window_type: 2, used_amount: used, total_amount: 50 }] : []),
      ] }] },
      ...(kind === 'stacked' ? {} : { incentive_quota_section: { window_limit_groups: [{ window_limits: [
        { window_type: 3, used_amount: used, total_amount: kind === 'independent' ? 100 : undefined },
      ] }] } }),
    } })
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    http.mockResolvedValueOnce(sample(20)).mockResolvedValueOnce(sample(26))
    await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    expect(ledger.view().entries[0]?.points).toBe(kind === 'independent' ? 6 : null)
  })

  it('only compares matching fallback windows when the account balance is missing', async () => {
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const window = (used: number, total: number) => Response.json({ data: {
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { window_type: 4, used_amount: used, total_amount: total },
      ] }] },
    } })
    http.mockResolvedValueOnce(window(10, 100)).mockResolvedValueOnce(window(13, 100))
      .mockResolvedValueOnce(window(13, 100)).mockResolvedValueOnce(window(14, 50))
    for (let i = 0; i < 2; i++) {
      await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    }
    expect(ledger.view().entries.map(e => e.points)).toEqual([null, 3])
  })

  it('keeps custom accounts separate from profile cookies, panel results and each other', async () => {
    http.mockResolvedValueOnce(balance(200, 'rotated')).mockResolvedValueOnce(balance(80, 'foreign'))
      .mockResolvedValueOnce(balance(30)).mockResolvedValueOnce(balance(28)).mockResolvedValueOnce(balance(75))
    const panel = await fetchQuota()
    const a = account('a'), b = account('b')
    const one = { credentials: a, resolveCredentials: () => ({ ...a }) }
    const two = { credentials: b, resolveCredentials: () => b }
    const quota = await fetchQuota(one)
    await ledger.begin(meta, { ...two, quota }).complete(stats)
    const first = ledger.begin(meta, { ...one, quota })
    const second = ledger.begin(meta, { ...two, quota: await fetchQuota(two) })
    await second.complete(stats)
    await first.complete(stats)
    expect(ledger.view().entries.map(e => e.points)).toEqual([5, 2, null])
    expect(currentCookieValue(active, 'msToken')).toBe('rotated')
    expect(await fetchQuota()).toBe(panel)
    expect(http.mock.calls.slice(1).map(([url, init]) => [
      new URL(String(url)).searchParams.get('msToken'), new Headers(init?.headers).get('cookie'),
    ])).toEqual([['a', a.header], ['b', b.header], ['b', b.header], ['a', a.header]])
  })

  it('does not retry missing, failed or unreadable baselines against the machine account', async () => {
    const missing = { credentials: undefined, resolveCredentials: loadDoubaoCredentials }
    expect((await fetchQuota(missing)).error).toBeDefined()
    await ledger.begin(meta, { ...missing, quota: undefined }).complete(stats)
    const credentials = account('custom')
    const scope = { credentials, resolveCredentials: () => credentials }
    http.mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(Response.json({ data: {} }))
    for (const quota of [undefined, await fetchQuota(scope)]) await ledger.begin(meta, { ...scope, quota }).complete(stats)
    await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    expect(loadDoubaoCredentials).not.toHaveBeenCalled()
    expect(http).toHaveBeenCalledTimes(2)
    expect(ledger.view()).toMatchObject({ totalCalls: 4, measuredCount: 0 })
  })

  it('rejects a slow preflight, and a reset during the model call, without another request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    http.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 5_000)
      return balance(90)
    })
    await ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) }).complete(stats)
    http.mockResolvedValueOnce(Response.json({ data: {
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { window_type: 4, used_amount: 10, total_amount: 100, end_time: Date.now() + 100 },
      ] }] },
    } }))
    const turn = ledger.begin(meta, { ...scope, quota: await fetchQuota(scope) })
    vi.setSystemTime(Date.now() + 101)
    await turn.complete(stats)
    expect(http).toHaveBeenCalledTimes(2)
    expect(ledger.view()).toMatchObject({ totalCalls: 2, measuredCount: 0 })
  })

  it.each(['before begin', 'before completion', 'invalidation', 'in-place switch'])('drops a changed session: %s', async phase => {
    http.mockResolvedValueOnce(balance(90))
    const scope = { credentials: active, resolveCredentials: loadDoubaoCredentials }
    const quota = await fetchQuota(scope)
    if (phase === 'before begin') active = account('other')
    const turn = ledger.begin(meta, { ...scope, quota })
    if (phase === 'before completion') active = account('other')
    if (phase === 'invalidation') invalidateQuotaCache()
    if (phase === 'in-place switch') Object.assign(active, account('other'))
    await turn.complete(stats)
    expect(http).toHaveBeenCalledTimes(1)
    expect(ledger.view().entries[0]?.points).toBeNull()
  })

  it('reports a mid-request DPAPI timeout without caching it or accepting unverified cookies', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const pending = Promise.withResolvers<Response>()
    http.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(balance(77))
    const panel = fetchQuota()
    const reason = '本机读取登录凭据超时'
    vi.mocked(loadDoubaoCredentials).mockReturnValueOnce({
      ok: false, header: '', pairs: new Map(), errorKind: 'dpapi_timeout', reason,
    })
    pending.resolve(balance(0, 'unverified'))
    expect(await panel).toMatchObject({ errorKind: 'dpapi_timeout', error: reason, exhausted: false, windows: [] })
    expect(currentCookieValue(active, 'msToken')).toBe('active')

    // Auth has recovered after its 15s cooldown, well inside the quota failure TTL.
    vi.setSystemTime(Date.now() + 16_000)
    expect((await fetchQuota({ force: true })).remainingPoints).toBe(77)
    expect(http).toHaveBeenCalledTimes(2)
  })

  it('ignores a stale in-flight profile response including its rotated cookies', async () => {
    const pending = Promise.withResolvers<Response>()
    http.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(balance(77))
    const preflight = fetchQuota({ credentials: active, resolveCredentials: loadDoubaoCredentials })
    active = account('new')
    pending.resolve(balance(0, 'stale'))
    expect(await preflight).toMatchObject({ exhausted: false, error: expect.any(String) })
    expect(currentCookieValue(active, 'msToken')).toBe('new')
    expect((await fetchQuota()).remainingPoints).toBe(77)
  })

  it('keeps standalone begin fresh and rejects a switch while the after-read is in flight', async () => {
    const pending = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    http.mockResolvedValueOnce(balance(999)).mockResolvedValueOnce(balance(80))
      .mockImplementationOnce(() => { started.resolve(); return pending.promise })
    await fetchQuota()
    const done = ledger.begin(meta).complete(stats)
    await started.promise
    active = account('other')
    pending.resolve(balance(1, 'stale'))
    await done
    expect(ledger.view().entries[0]?.points).toBeNull()
    expect(currentCookieValue(active, 'msToken')).toBe('other')
  })
})
