import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PointsUsageView } from '../src/client/contract.ts'
import {
  clearPointsUsage, refreshPointsUsage, setPointsUsageForTests, usePointsUsage, usePointsUsageClearState,
} from '../src/client/DoubaoPointsStore.ts'

vi.mock('react', () => ({
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}))

const empty: PointsUsageView = {
  ok: true, updatedAt: 2, totalCalls: 0, measuredCount: 0, totalMeasuredPoints: 0, entries: [], byModel: [],
}
const full: PointsUsageView = {
  ok: true, updatedAt: 1, totalCalls: 1, measuredCount: 1, totalMeasuredPoints: 6,
  entries: [{ id: 'old', at: 1, model: 'm', modelName: 'M', points: 6, durationMs: 1, inputTokens: 1, outputTokens: 1 }],
  byModel: [{ model: 'm', modelName: 'M', calls: 1, points: 6 }],
}
const spentAgain = { ...full, updatedAt: 3, entries: [{ ...full.entries[0]!, id: 'new', at: 3 }] }
const request = vi.fn()

beforeEach(() => {
  setPointsUsageForTests(full)
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(() => {
  vi.unstubAllGlobals()
  setPointsUsageForTests(undefined)
})

it('retires a lost reset reply on a confirmed empty poll, even if the next render sees new spending', async () => {
  request.mockRejectedValueOnce(new Error('reset reply lost'))
    .mockResolvedValueOnce(Response.json(empty))
    .mockResolvedValueOnce(Response.json(spentAgain))

  expect(await clearPointsUsage()).toBe(false)
  expect(usePointsUsage()).toBe(full)
  expect(usePointsUsageClearState()).toBe('failed')
  await refreshPointsUsage()
  await refreshPointsUsage()
  expect(usePointsUsage()).toEqual(spentAgain)
  expect(usePointsUsageClearState()).toBe('idle')
  expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'GET'])
})

it('does not accept a pre-reset GET body or let it release a newer poll after a failed reset', async () => {
  const decoding = Promise.withResolvers<void>()
  const body = Promise.withResolvers<PointsUsageView>()
  const fresh = Promise.withResolvers<Response>()
  request.mockResolvedValueOnce({ ok: true, json: () => { decoding.resolve(); return body.promise } })
    .mockRejectedValueOnce(new Error('reset reply lost'))
    .mockReturnValueOnce(fresh.promise)

  const old = refreshPointsUsage()
  await decoding.promise
  expect(await clearPointsUsage()).toBe(false)
  const current = refreshPointsUsage()
  body.resolve(empty)
  await old
  expect(usePointsUsage()).toBe(full)
  expect(usePointsUsageClearState()).toBe('failed')
  expect(refreshPointsUsage()).toBe(current)
  fresh.resolve(Response.json(empty))
  await current
  expect(usePointsUsage()).toEqual(empty)
  expect(usePointsUsageClearState()).toBe('idle')
})

it('keeps the failure through transient errors, invalid zeroes and successful non-empty polls', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 500 }))
  expect(await clearPointsUsage()).toBe(false)
  for (const result of [
    new Error('offline'), Response.json(empty, { status: 503 }), new Response('{'),
    Response.json({ ...empty, ok: false }), Response.json({ ...empty, totalCalls: undefined }),
    Response.json({ ...empty, entries: full.entries }), Response.json({ ...empty, updatedAt: 0 }),
  ]) {
    if (result instanceof Error) request.mockRejectedValueOnce(result)
    else request.mockResolvedValueOnce(result)
    await refreshPointsUsage()
    expect(usePointsUsage()).toBe(full)
    expect(usePointsUsageClearState()).toBe('failed')
  }
  request.mockResolvedValueOnce(Response.json(spentAgain))
  await refreshPointsUsage()
  expect(usePointsUsage()).toEqual(spentAgain)
  expect(usePointsUsageClearState()).toBe('failed')
})

it('shares a pending retry and ignores old reads after a successful reset', async () => {
  const old = Promise.withResolvers<Response>()
  const retry = Promise.withResolvers<Response>()
  request.mockResolvedValueOnce(Response.json({ ...empty, ok: false }))
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(retry.promise)
  expect(await clearPointsUsage()).toBe(false)
  const pending = refreshPointsUsage()
  const clear = clearPointsUsage()
  expect(usePointsUsageClearState()).toBe('clearing')
  expect(clearPointsUsage()).toBe(clear)
  retry.resolve(Response.json(empty))
  expect(await clear).toBe(true)
  old.resolve(Response.json(spentAgain))
  await pending
  expect(usePointsUsage()).toEqual(empty)
  expect(usePointsUsageClearState()).toBe('idle')
  expect(request).toHaveBeenCalledTimes(3)
})
