import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadDoubaoCredentials } from '../src/doubao-auth.ts'
import { doubaoCheckinView, invalidateCheckinCache } from '../src/doubao-checkin.ts'
import { invalidateDiscovery, refreshDiscovery } from '../src/doubao-discovery.ts'
import { fetchQuota, invalidateQuotaCache } from '../src/doubao-quota.ts'
import { streamChat } from '../src/doubao-upstream.ts'

vi.mock('../src/doubao-profile.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/doubao-profile.ts')>(),
  listDoubaoProfiles: () => [], findDoubaoUserDataDir: () => undefined,
}))
vi.mock('../src/doubao-auth.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/doubao-auth.ts')>()
  return {
    ...actual,
    loadDoubaoCredentials: () => ({
      ok: true, header: 'fixture', pairs: new Map(actual.REQUIRED_COOKIE_NAMES.map(name => [name, 'fixture'])),
    }),
  }
})

const reply = 'event: STREAM_CHUNK\ndata: {"content":{"content_block":[{"block_type":10000,"content":{"text_block":{"text":"ok"}}}]}}\n\nevent: SSE_REPLY_END\ndata: {}\n\n'
let now = Date.now()
beforeEach(() => {
  now += 3_600_000
  vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.stubEnv('DSH_DOUBAO_MIN_INTERVAL_MS', undefined)
  invalidateQuotaCache()
  invalidateDiscovery()
  invalidateCheckinCache()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('model requests', () => {
  it('paces starts across chat and task modes and drops cancelled queue entries', async () => {
    const first = Promise.withResolvers<Response>()
    const send = vi.fn(async () => new Response(reply)).mockImplementationOnce(() => first.promise)
    vi.stubGlobal('fetch', send)
    const controller = new AbortController()
    const active = streamChat('one')
    const cancelled = streamChat('two', { signal: controller.signal })
    const next = streamChat('three', { taskMode: true })
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(send).toHaveBeenCalledTimes(1)
    first.resolve(new Response(reply))
    await active
    await vi.advanceTimersByTimeAsync(5_999)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect((await next).text).toBe('ok')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('does not overlap a long generation or delay the next one another eight seconds', async () => {
    const first = Promise.withResolvers<Response>()
    const send = vi.fn(async () => new Response(reply)).mockImplementationOnce(() => first.promise)
    vi.stubGlobal('fetch', send)
    const active = streamChat('slow')
    const next = streamChat('next')
    await vi.advanceTimersByTimeAsync(12_000)
    expect(send).toHaveBeenCalledTimes(1)
    first.resolve(new Response(reply))
    await Promise.all([active, next])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('polls idle tasks at 1, 3, 7, 12 seconds, then stops with the stream', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller } })
    const reads: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/chat/completion')) return new Response(stream)
      reads.push(Date.now() - now)
      return Response.json({ code: 0, data: { msgs: [] } })
    }))
    const task = streamChat('task', { taskMode: true })
    await vi.advanceTimersByTimeAsync(12_001)
    expect(reads).toEqual([1_000, 3_000, 7_000, 12_000])
    body.enqueue(new TextEncoder().encode(reply))
    body.close()
    expect((await task).text).toBe('ok')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads).toHaveLength(4)
  })

  it('stops polling on a rejected command read even when the stream stays open', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller } })
    const send = vi.fn(async (url: string) => url.includes('/chat/completion')
      ? new Response(stream) : Response.json({ code: 710022004 }))
    vi.stubGlobal('fetch', send)
    const task = streamChat('task', { taskMode: true })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(send).toHaveBeenCalledTimes(2)
    body.enqueue(new TextEncoder().encode(reply))
    body.close()
    await task
  })
})

describe('shared account reads', () => {
  it('merges 20 simultaneous quota reads and bounds manual and normal refreshes', async () => {
    const send = vi.fn(async () => Response.json({ code: 0, data: {} }))
    vi.stubGlobal('fetch', send)
    await Promise.all(Array.from({ length: 20 }, (_, i) => fetchQuota({ force: i % 2 === 0 })))
    await fetchQuota({ force: true })
    expect(send).toHaveBeenCalledTimes(1)
    vi.setSystemTime(now + 30_000)
    await fetchQuota({ force: true })
    vi.setSystemTime(now + 329_999)
    await fetchQuota()
    expect(send).toHaveBeenCalledTimes(2)
    vi.setSystemTime(now + 330_000)
    await fetchQuota()
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('shares a failed quota reading and ignores repeated refresh clicks for one minute', async () => {
    const send = vi.fn(async () => Response.json({ code: 710022004 }))
    vi.stubGlobal('fetch', send)
    expect((await fetchQuota()).errorKind).toBe('request_rejected')
    vi.setSystemTime(now + 59_999)
    await Promise.all([fetchQuota(), fetchQuota({ force: true })])
    expect(send).toHaveBeenCalledTimes(1)
    vi.setSystemTime(now + 60_000)
    await fetchQuota()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('does not mix a late quota reading into a new profile', async () => {
    const old = Promise.withResolvers<Response>()
    const send = vi.fn(async () => Response.json({ code: 0, data: {} })).mockImplementationOnce(() => old.promise)
    vi.stubGlobal('fetch', send)
    const pending = fetchQuota()
    invalidateQuotaCache()
    const fresh = await fetchQuota()
    old.resolve(Response.json({ code: 710022004 }))
    expect((await pending).errorKind).toBe('request_rejected')
    expect(await fetchQuota()).toBe(fresh)
    expect(send).toHaveBeenCalledTimes(2)
    await fetchQuota({ credentials: loadDoubaoCredentials() })
    expect(await fetchQuota()).toBe(fresh)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('coalesces catalog and status lookups independently, including a failed catalog fetch', async () => {
    const send = vi.fn(async () => Response.json({ code: 0, data: {} }))
    vi.stubGlobal('fetch', send)
    await Promise.all([refreshDiscovery(), refreshDiscovery({ force: true }), doubaoCheckinView(), doubaoCheckinView()])
    await refreshDiscovery({ force: true })
    await doubaoCheckinView()
    expect(send).toHaveBeenCalledTimes(2)
  })
})
