import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0
const refs: Array<{ current: unknown }> = []
let refCursor = 0
let effectQueue: Array<() => unknown> = []
const ranMountEffects = new Set<number>()
let effectCursor = 0

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        const slot = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
          setter: (next: unknown) => {
            slot.value = typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(slot.value)
              : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: (fn: () => unknown, deps?: unknown[]) => {
      const idx = effectCursor++
      if (deps === undefined || deps.length > 0 || !ranMountEffects.has(idx)) {
        ranMountEffects.add(idx)
        effectQueue.push(fn)
      }
    },
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: (initial: unknown) => refs[refCursor++] ??= { current: initial },
  }
})

vi.mock('react-dom', () => ({
  createPortal: (node: unknown) => node,
}))

import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  formatCompactTokens,
  type DoubaoStatsView,
} from '../src/client/contract.ts'
import { observeCliLogin } from '../src/client/DoubaoCliAccount.ts'
import { DoubaoQuotaCard } from '../src/client/DoubaoQuotaCard.tsx'
import { DoubaoStatsTracker } from '../src/doubao-stats.ts'
import { resolveChatUsage } from '../src/doubao-tokens.ts'
import { en, translator, zh } from '../src/client/index.ts'

function inspectTree(node: unknown): {
  texts: string[]
  elements: Array<{ type: unknown; props: Record<string, unknown> }>
} {
  const texts: string[] = []
  const elements: Array<{ type: unknown; props: Record<string, unknown> }> = []
  const walk = (item: unknown): void => {
    if (item === null || item === undefined || typeof item === 'boolean') return
    if (typeof item === 'string' || typeof item === 'number') {
      texts.push(String(item))
      return
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child)
      return
    }
    if (typeof item === 'object') {
      const el = item as { type?: unknown; props?: Record<string, unknown> }
      if (typeof el.type === 'function') {
        walk((el.type as (p: unknown) => unknown)(el.props ?? {}))
        return
      }
      if (el.type !== undefined && el.props !== undefined) {
        elements.push({ type: el.type, props: el.props })
      }
      if (el.props?.children !== undefined) walk(el.props.children)
    }
  }
  walk(node)
  return { texts, elements }
}

function renderCard(t: ReturnType<typeof translator>) {
  stateCursor = 0
  refCursor = 0
  effectCursor = 0
  return inspectTree(DoubaoQuotaCard({ t: (key, vars) => t(key as never, vars) }))
}

beforeEach(() => {
  refs.length = 0
  stateHooks.length = 0
  stateCursor = 0
  effectQueue = []
  ranMountEffects.clear()
  effectCursor = 0
  vi.stubGlobal('document', {
    head: { appendChild: () => {} },
    getElementById: () => ({ id: 'exists' }),
    createElement: () => ({}),
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  })
})

const effectCleanups: Array<() => void> = []

async function mountCard(t: ReturnType<typeof translator>) {
  renderCard(t)
  for (const fn of effectQueue.splice(0)) {
    const cleanup = fn()
    if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  return renderCard(t)
}

async function clickStats(card: ReturnType<typeof renderCard>, label: string) {
  const button = card.elements.find(el => el.type === 'button' && el.props.children === label)
  expect(button).toBeDefined()
  expect(button!.props.disabled).not.toBe(true)
  ;(button!.props.onClick as () => void)()
  await new Promise<void>(resolve => setImmediate(resolve))
}

afterEach(() => {
  for (const cleanup of effectCleanups.splice(0)) {
    try { cleanup() } catch {}
  }
  observeCliLogin(false)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function statsFixture() {
  const tracker = new DoubaoStatsTracker()
  tracker.recordFailure({ model: '5', durationMs: 40 })
  const stats = vi.fn(async (init?: RequestInit) => {
    if (init?.method === 'POST') tracker.reset()
    return Response.json(tracker.snapshot())
  })
  const quota = vi.fn(async () => Response.json({ ok: true, windows: {}, plan: 'Initial' }))
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url === DOUBAO_STATS_PATH) return stats(init)
    if (url === DOUBAO_QUOTA_PATH) return quota()
    return Promise.resolve(new Response(null, { status: 404 }))
  })
  return { stats, quota, tracker }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

describe('DoubaoQuotaCard session stats & token usage rendering', () => {
  it('formats compact token counts consistently', () => {
    expect(formatCompactTokens(0)).toBe('0')
    expect(formatCompactTokens(842)).toBe('842')
    expect(formatCompactTokens(12_340)).toBe('12.3k')
    expect(formatCompactTokens(1_250_000)).toBe('1.25M')
  })

  it('does not replay pre-reset stats when a slow quota refresh finally completes', async () => {
    const { quota, stats } = statsFixture()
    const t = translator(zh)
    const card = await mountCard(t)
    const slowQuota = Promise.withResolvers<Response>()
    quota.mockReturnValueOnce(slowQuota.promise)
    await clickStats(card, t('quota.refresh'))
    expect(stats).toHaveBeenCalledTimes(2)
    await clickStats(renderCard(t), t('stats.reset'))
    expect(renderCard(t).texts).toContain(t('stats.empty'))
    slowQuota.resolve(Response.json({ ok: true, windows: {}, plan: 'Updated' }))
    await flush()
    const settled = renderCard(t)
    expect(settled.texts).toContain('Updated')
    expect(settled.texts).toContain(t('stats.empty'))
    expect(settled.texts).not.toContain(t('stats.requestsLabel'))
  })

  it.each(['success', 'failure'])('ignores a late stats GET %s even when fetch ignores abort', async outcome => {
    const { stats, tracker } = statsFixture()
    const t = translator(en)
    const card = await mountCard(t)
    const stale = Response.json(tracker.snapshot())
    const late = Promise.withResolvers<Response>()
    stats.mockReturnValueOnce(late.promise)
    await clickStats(card, t('quota.refresh'))
    await clickStats(renderCard(t), t('stats.reset'))
    expect(renderCard(t).texts).toContain(t('stats.empty'))
    if (outcome === 'success') late.resolve(stale)
    else late.reject(new Error('offline'))
    await flush()
    expect(renderCard(t).texts).toContain(t('stats.empty'))
    expect(renderCard(t).texts).not.toContain(t('stats.loadFailed'))
    tracker.recordFailure({ model: '5', durationMs: 60 })
    await clickStats(renderCard(t), t('stats.refresh'))
    expect(renderCard(t).texts).toContain(t('stats.requestsLabel'))
  })

  it('keeps reset in control when an older GET finishes parsing mid-reset', async () => {
    const { stats } = statsFixture()
    const t = translator(en)
    const card = await mountCard(t)
    const body = Promise.withResolvers<DoubaoStatsView>()
    const response = Response.json({})
    vi.spyOn(response, 'json').mockReturnValue(body.promise)
    const reset = Promise.withResolvers<Response>()
    stats.mockResolvedValueOnce(response).mockReturnValueOnce(reset.promise)
    await clickStats(card, t('stats.refresh'))
    expect(response.json).toHaveBeenCalledOnce()
    await clickStats(renderCard(t), t('stats.reset'))
    body.resolve(new DoubaoStatsTracker().snapshot())
    await flush()
    const pending = renderCard(t)
    expect(pending.texts).toContain(t('stats.resetting'))
    expect(pending.texts).toContain(t('stats.requestsLabel'))
    expect(pending.elements.find(el => el.props.children === t('stats.refresh'))?.props.disabled).toBe(true)
    await clickStats(card, t('stats.refresh'))
    expect(stats).toHaveBeenCalledTimes(3)
    reset.resolve(Response.json({ ok: false }))
    await flush()
    const failed = renderCard(t)
    expect(failed.texts).toContain(t('stats.resetFailed'))
    expect(failed.texts).toContain(t('stats.requestsLabel'))
    await clickStats(failed, t('stats.reset'))
    expect(renderCard(t).texts).toContain(t('stats.empty'))
  })

  it('blocks duplicate resets and quota-triggered reads until the reset settles', async () => {
    const { stats, quota } = statsFixture()
    const t = translator(en)
    const card = await mountCard(t)
    const reset = Promise.withResolvers<Response>()
    stats.mockReturnValueOnce(reset.promise)
    await clickStats(card, t('stats.reset'))
    await clickStats(card, t('stats.reset')) // Previously captured handler.
    await clickStats(renderCard(t), t('quota.refresh'))
    expect(quota).toHaveBeenCalledTimes(2)
    expect(stats.mock.calls.map(([init]) => init?.method)).toEqual(['GET', 'POST'])
    expect(stats.mock.calls[1]![0]).toMatchObject({
      headers: { 'x-dsh-doubao-write': '1' }, body: JSON.stringify({ action: 'reset' }),
    })
    reset.resolve(Response.json(new DoubaoStatsTracker().snapshot()))
    await flush()
    expect(renderCard(t).texts).toContain(t('stats.empty'))
  })

  it.each([
    ['HTTP error with a valid snapshot', async () => Response.json(new DoubaoStatsTracker().snapshot(), { status: 503 })],
    ['rejection', async () => { throw new Error('offline') }],
    ['invalid JSON', async () => new Response('{')],
    ['unsuccessful response', async () => Response.json({ ...new DoubaoStatsTracker().snapshot(), ok: false })],
    ['invalid snapshot', async () => Response.json({ ok: true, totals: {} })],
  ] as const)('retains the last good stats on %s, reports failures and allows retry', async (_, fail) => {
    const { stats } = statsFixture()
    const t = translator(zh)
    const card = await mountCard(t)
    stats.mockImplementationOnce(fail).mockImplementationOnce(fail)
    await clickStats(card, t('stats.reset'))
    const refused = renderCard(t)
    expect(refused.texts).toContain(t('stats.resetFailed'))
    expect(refused.texts).toContain(t('stats.requestsLabel'))
    expect(renderCard(translator(en)).texts).toContain(en['stats.resetFailed'])
    await clickStats(refused, t('stats.refresh'))
    const offline = renderCard(t)
    expect(offline.texts).toContain(t('stats.loadFailed'))
    expect(offline.texts).toContain(t('stats.requestsLabel'))
    await clickStats(offline, t('stats.reset'))
    const cleared = renderCard(t)
    expect(cleared.texts).toContain(t('stats.empty'))
    expect(cleared.texts).not.toContain(t('stats.loadFailed'))
    expect(cleared.texts).not.toContain(t('stats.resetFailed'))
  })

  it('renders measured turns once, then averages only complete samples across refreshes', async () => {
    const tracker = new DoubaoStatsTracker()
    const turn = {
      model: '5', stream: true, continuation: false, ttftMs: 450, decodeMs: 300,
      usage: resolveChatUsage({ messages: [], answerText: 'ok' }),
    }
    tracker.recordSuccess({ ...turn, durationMs: 2_000, queueMs: 0, upstreamMs: 1_600, deliveryMs: 400 })
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== DOUBAO_STATS_PATH) return new Response(null, { status: 404 })
      if (init?.method === 'POST') tracker.reset()
      const stats: DoubaoStatsView = tracker.snapshot()
      return Response.json(stats)
    })
    const tZh = translator(zh)
    const first = await mountCard(tZh)
    expect(first.texts).toContain('最近一轮（2.00s）：CLI 排队 0ms · 上游执行 1.60s · 后处理与发送 400ms')
    expect(first.texts.join(' ')).not.toContain('分段平均（')

    tracker.recordSuccess({ ...turn, durationMs: 1_000 })
    await clickStats(first, '刷新统计')
    const untimed = renderCard(tZh)
    expect(untimed.texts).toContain('分段平均（1 轮）：CLI 排队 0ms · 上游执行 1.60s · 后处理与发送 400ms')
    expect(untimed.texts.join(' ')).not.toContain('最近一轮（')

    tracker.recordSuccess({ ...turn, durationMs: 3_000, queueMs: 100, upstreamMs: 2_900, deliveryMs: 0 })
    tracker.recordFailure({ model: '5', durationMs: 60_000 })
    await clickStats(untimed, '刷新统计')
    const measured = renderCard(tZh)
    expect(measured.texts).toContain('首字 450ms · 平均整轮 2.00s')
    expect(measured.texts).toContain('分段平均（2 轮）：CLI 排队 50ms · 上游执行 2.25s · 后处理与发送 200ms')
    const english = renderCard(translator(en))
    expect(english.texts).toContain('Stage averages (n=2): CLI queue 50ms · Upstream 2.25s · Post-processing & delivery 200ms')
    expect(english.texts).toContain('Last turn (3.00s): CLI queue 100ms · Upstream 2.90s · Post-processing & delivery 0ms')

    await clickStats(measured, '清零统计')
    expect(renderCard(tZh).texts.join(' ')).not.toContain('CLI 排队')
  })

  it('loads legacy stats, renders zh/en metrics + upstream window, and resets via guarded POST', async () => {
    let currentStats: DoubaoStatsView = {
      ok: true,
      startedAt: 1000,
      updatedAt: 5000,
      activeConversations: 2,
      totals: {
        requests: 3,
        succeeded: 3,
        failed: 0,
        continuations: 1,
        promptTokens: 12_400,
        uncachedInputTokens: 8_400,
        cachedInputTokens: 4_000,
        completionTokens: 1_200,
        reasoningTokens: 450,
        totalTokens: 13_600,
        cacheHitRate: 0.32,
        avgTtftMs: 420,
        avgTps: 48.5,
        totalDurationMs: 6_000,
        decodeMs: 2_500,
        decodeTokens: 1_200,
      },
      byModel: [],
      sessions: [],
      lastTurn: {
        at: 5000,
        model: '5',
        stream: true,
        continuation: true,
        promptTokens: 5_000,
        uncachedInputTokens: 1_000,
        cachedInputTokens: 4_000,
        completionTokens: 500,
        reasoningTokens: 200,
        totalTokens: 5_500,
        ttftMs: 380,
        durationMs: 1_800,
        decodeMs: 1_000,
        tps: 50,
        upstreamContextWindow: {
          systemPrompt: 6_640,
          messages: 13_910,
          skills: 0,
          tools: 35_639,
          totalWindowSize: 256_000,
          totalUsed: 56_189,
        },
        upstreamFirstPacketMs: 2922,
        upstreamAckMs: 266,
      },
    }

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === DOUBAO_QUOTA_PATH) {
        return new Response(
          JSON.stringify({
            ok: true,
            profile: 'C:\\Users\\test',
            plan: '标准套餐',
            exhausted: false,
            windows: { package: null, fiveHour: null, weekly: null, incentive: [] }, available: null,
            fetchedAt: 5000,
            error: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === DOUBAO_STATS_PATH) {
        if (init?.method === 'POST') {
          expect((init.headers as Record<string, string>)['x-dsh-doubao-write']).toBe('1')
          currentStats = {
            ...currentStats,
            activeConversations: 0,
            totals: {
              ...currentStats.totals,
              requests: 0,
              succeeded: 0,
              failed: 0,
              totalDurationMs: 0,
              continuations: 0,
              promptTokens: 0,
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              completionTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              cacheHitRate: null,
              avgTtftMs: null,
              avgTps: null,
              decodeMs: 0,
              decodeTokens: 0,
            },
            lastTurn: null,
          }
        }
        return new Response(JSON.stringify(currentStats), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === DOUBAO_CATALOG_PATH) {
        return new Response(JSON.stringify({ ok: true, models: [], error: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === DOUBAO_SAVE_PATH) {
        return new Response(JSON.stringify({ ok: true, value: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === DOUBAO_AUTH_PATH) {
        return new Response(
          JSON.stringify({ ok: true, signedIn: true, expiresAt: null, daysLeft: null, detail: null }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const tZh = translator(zh)
    const tEn = translator(en)
    const loadedZh = await mountCard(tZh)
    const joinedZh = loadedZh.texts.join(' | ')
    expect(joinedZh).toContain('会话统计与 Token 用量')
    expect(joinedZh).toContain('活跃会话 2')
    expect(joinedZh).toContain('13.6k')
    expect(joinedZh).toContain('420ms')
    expect(joinedZh).toContain('首字 420ms · 平均整轮 2.00s')
    expect(joinedZh).toContain('56.2k / 256.0k')

    const loadedEn = renderCard(tEn)
    const joinedEn = loadedEn.texts.join(' | ')
    expect(joinedEn).toContain('Session stats & token usage')
    expect(joinedEn).toContain('2 active sessions')
    expect(joinedEn).toContain('Last upstream window')
    expect(joinedEn).toContain('TTFT 420ms · avg turn 2.00s')

    expect(joinedZh).not.toContain('CLI 排队')
    expect(joinedEn).not.toContain('CLI queue')

    // Legacy totals cannot recover a success-only average once a request failed.
    currentStats.totals = { ...currentStats.totals, requests: 4, failed: 1, totalDurationMs: 66_000 }
    await clickStats(loadedZh, '刷新统计')
    const mixed = renderCard(tZh)
    expect(mixed.texts).toContain('首字 420ms · 平均整轮 --')
    await clickStats(mixed, '清零统计')

    const afterReset = renderCard(tZh)
    expect(afterReset.texts.join(' | ')).toContain('暂无已完成的对话轮次')
    expect(afterReset.texts.join(' | ')).toContain('刷新统计')
    expect(
      fetchMock.mock.calls.some(([u, init]) => String(u) === DOUBAO_STATS_PATH && init?.method === 'POST'),
    ).toBe(true)
  })
})

it('hides the previous CLI statistics immediately and discards the pending refresh after a scan', async () => {
  const { stats, tracker } = statsFixture()
  const t = translator(en)
  const card = await mountCard(t)
  expect(card.texts).toContain(t('stats.requestsLabel'))
  const old = Response.json(tracker.snapshot())
  const late = Promise.withResolvers<Response>()
  stats.mockReturnValueOnce(late.promise)
  await clickStats(card, t('stats.refresh'))
  observeCliLogin(true)
  expect(stats.mock.calls.at(-1)?.[0]?.signal?.aborted).toBe(true)
  expect(renderCard(t).texts).not.toContain(t('stats.requestsLabel'))
  tracker.reset()
  observeCliLogin(false)
  expect((await mountCard(t)).texts).toContain(t('stats.empty'))
  late.resolve(old)
  await flush()
  expect(renderCard(t).texts).toContain(t('stats.empty'))
  expect(renderCard(t).texts).not.toContain(t('stats.requestsLabel'))
})
