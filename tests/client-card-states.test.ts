import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0
let effectQueue: Array<() => unknown> = []
const memoHooks: Array<{ deps: unknown[]; value: unknown }> = []
let memoCursor = 0

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  // Respect dependencies so flushing effects after a preference save doesn't remount the catalog.
  function memo<T>(fn: () => T, deps?: unknown[]): T {
    if (deps === undefined) return fn()
    const idx = memoCursor++
    const prev = memoHooks[idx]
    if (prev && prev.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, prev.deps[i]))) {
      return prev.value as T
    }
    const value = fn()
    memoHooks[idx] = { deps, value }
    return value
  }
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
      memo(() => effectQueue.push(fn), deps)
    },
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useCallback: <T>(fn: T, deps?: unknown[]) => memo(() => fn, deps),
    useMemo: memo,
    useRef: (initial: unknown) => memo(() => ({ current: initial }), []),
  }
})

vi.mock('react-dom', () => ({
  createPortal: (node: unknown) => node,
}))

import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CHECKIN_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_LOW_POINTS_THRESHOLD_FIELD,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_SKILLS_PATH,
  DOUBAO_STATS_PATH,
} from '../src/client/contract.ts'
import { getCatalogSnapshot, setDoubaoCatalogSnapshot } from '../src/client/DoubaoCatalogStore.ts'
import { DoubaoQuotaCard } from '../src/client/DoubaoQuotaCard.tsx'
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
  memoCursor = 0
  return inspectTree(DoubaoQuotaCard({ t: (key, vars) => t(key as never, vars) }))
}

const effectCleanups: Array<() => void> = []

beforeEach(() => {
  stateHooks.length = 0
  stateCursor = 0
  effectQueue = []
  memoHooks.length = 0
  memoCursor = 0
  vi.stubGlobal('document', {
    head: { appendChild: () => {} },
    getElementById: () => ({ id: 'exists' }),
    createElement: () => ({}),
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  })
})

afterEach(() => {
  for (const cleanup of effectCleanups.splice(0)) {
    try { cleanup() } catch {}
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('DoubaoQuotaCard honest loading/error presentation', () => {
  it('reads once on open and stays idle for an hour, including tab changes', async () => {
    vi.useFakeTimers()
    const handlers = new Set<() => void>()
    document.addEventListener = vi.fn((type, handler) => {
      if (type === 'visibilitychange') handlers.add(handler as () => void)
    }) as typeof document.addEventListener
    const reads: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      reads.push(`${init?.method ?? 'GET'} ${url}`)
      return jsonRes({ ok: false, models: [], error: 'test' })
    }))
    renderCard(translator(zh))
    for (const fn of effectQueue.splice(0)) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
    }
    await vi.advanceTimersByTimeAsync(0)
    const opening = [...reads]
    expect(opening.filter(line => line.endsWith(DOUBAO_QUOTA_PATH))).toEqual([`GET ${DOUBAO_QUOTA_PATH}`])
    expect(opening).toContain(`GET ${DOUBAO_CATALOG_PATH}`)
    for (let i = 0; i < 5; i++) for (const handler of handlers) handler()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(reads).toEqual(opening)
  })

  it('shows loading state (never DPAPI failure) while quota is pending, and shows real quota error without blaming DPAPI when signed in', async () => {
    let resolveQuota!: (res: Response) => void
    let quotaCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === DOUBAO_AUTH_PATH) {
        return jsonRes({ ok: true, signedIn: true, expiresAt: Date.now() + 86_400_000 * 30, daysLeft: 30, detail: null })
      }
      if (url === DOUBAO_QUOTA_PATH) {
        quotaCalls += 1
        if (quotaCalls === 1) {
          return await new Promise<Response>((resolve) => { resolveQuota = resolve })
        }
        return jsonRes({ error: 'upstream quota timeout' }, 500)
      }
      if (url === DOUBAO_STATS_PATH) {
        return jsonRes({
          ok: true,
          startedAt: 1,
          updatedAt: 1,
          activeConversations: 1,
          totals: {
            requests: 1,
            succeeded: 1,
            failed: 0,
            continuations: 0,
            promptTokens: 10,
            uncachedInputTokens: 10,
            cachedInputTokens: 0,
            completionTokens: 5,
            reasoningTokens: 0,
            totalTokens: 15,
            cacheHitRate: 0,
            avgTtftMs: 100,
            avgTps: 10,
            totalDurationMs: 200,
            decodeMs: 100,
            decodeTokens: 5,
          },
          byModel: [],
          sessions: [],
          lastTurn: null,
        })
      }
      if (url === DOUBAO_CATALOG_PATH) return jsonRes({ ok: true, models: [], error: null })
      if (url === DOUBAO_SAVE_PATH) return jsonRes({ ok: true, value: {} })
      throw new Error(`unexpected fetch: ${url}`)
    }))

    const t = translator(zh)
    renderCard(t)
    for (const fn of effectQueue.splice(0)) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
    }
    await new Promise((r) => setTimeout(r, 20))

    // Auth & stats already settled while quota is still in flight:
    // must say loading, NEVER "本机保存的会话无法解密", and stats must already be visible!
    const whilePending = renderCard(t).texts.join(' | ')
    expect(whilePending).toContain('正在读取豆包额度')
    expect(whilePending).not.toContain('无法解密')
    expect(whilePending).toContain('已登录')
    expect(whilePending).toContain('30 天后到期')
    expect(whilePending).toContain('活跃会话 1')

    // Now quota fails with HTTP 500: must still NOT lie about DPAPI decryption!
    resolveQuota(jsonRes({ error: 'quota endpoint failed' }, 500))
    await new Promise((r) => setTimeout(r, 20))

    const afterError = renderCard(t).texts.join(' | ')
    expect(afterError).not.toContain('无法解密')
    expect(afterError).toContain('额度获取失败：quota endpoint failed')
    expect(afterError).toContain('连接豆包失败')
  })

  it('refreshes timed-out local reads without asking for another sign-in', async () => {
    vi.useFakeTimers()
    const t = translator(en)
    let recovered = false
    const reads: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]
      const timeout = { errorKind: 'dpapi_timeout', detail: 'raw DPAPI error' }
      if (path === DOUBAO_AUTH_PATH || path === DOUBAO_CHECKIN_PATH) reads.push(`${init?.method} ${path}`)
      if (path === DOUBAO_AUTH_PATH) return jsonRes({
        ok: true, signedIn: recovered, expiresAt: null, daysLeft: null, ...(recovered ? {} : timeout),
      })
      if (path === DOUBAO_CHECKIN_PATH) return jsonRes({
        ok: recovered, state: recovered ? 'unsigned' : 'unknown', reason: recovered ? null : 'dpapi_timeout',
        continuousDays: null, totalEarned: null, claimableCount: 0,
      })
      if (path === DOUBAO_QUOTA_PATH) return jsonRes({
        ok: recovered, windows: { incentive: [] }, ...(recovered ? {} : { ...timeout, error: timeout.detail }),
      })
      return jsonRes({}, 503)
    })
    renderCard(t)
    for (const effect of effectQueue.splice(0)) {
      const cleanup = effect()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
    }
    await vi.advanceTimersByTimeAsync(0)
    const card = renderCard(t)
    expect(card.texts).toContain(t('account.dpapi_timeout'))
    expect(card.texts).not.toContain(t('auth.signedOut'))
    expect(card.texts.join(' ')).not.toContain('raw DPAPI error')
    recovered = true
    reads.length = 0
    const refresh = card.elements.find(el => el.type === 'button' && el.props.children === t('quota.refresh'))!
    ;(refresh.props.onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(reads.sort()).toEqual([`GET ${DOUBAO_AUTH_PATH}`, `GET ${DOUBAO_CHECKIN_PATH}`].sort())
    const { texts } = renderCard(t)
    expect(texts).toContain(t('auth.signedIn'))
    expect(texts).not.toContain(t('account.dpapi_timeout'))
    expect(texts).not.toContain(t('checkin.reason.dpapi_timeout'))
  })

  it('keeps existing quota visible if a later refresh fails and keeps relogin enabled when GET /auth errors', async () => {
    let quotaCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === DOUBAO_AUTH_PATH) return jsonRes({ error: 'auth probe failed' }, 500)
      if (url === DOUBAO_QUOTA_PATH) {
        quotaCalls += 1
        if (quotaCalls === 1) {
          return jsonRes({
            ok: true,
            profile: '<not found>',
            plan: '标准套餐',
            exhausted: false,
            windows: {
              package: {
                usedPercent: 10,
                remainingPercent: 90,
                resetsAt: Date.now() + 3_600_000,
                resetsInMs: 3_600_000,
                label: null,
                startsOnUse: false,
                usedAmount: 100,
                totalAmount: 1000,
              },
              fiveHour: null,
              weekly: null,
              incentive: [],
            },
            available: 900,
            fetchedAt: Date.now(),
            error: null,
          })
        }
        return jsonRes({ error: 'transient 502' }, 502)
      }
      if (url === DOUBAO_STATS_PATH) return jsonRes({ ok: true, startedAt: 1, updatedAt: 1, activeConversations: 0, totals: { requests: 0, succeeded: 0, failed: 0, continuations: 0, promptTokens: 0, uncachedInputTokens: 0, cachedInputTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0, cacheHitRate: null, avgTtftMs: null, avgTps: null, totalDurationMs: 0, decodeMs: 0, decodeTokens: 0 }, byModel: [], sessions: [], lastTurn: null })
      if (url === DOUBAO_CATALOG_PATH) return jsonRes({ ok: true, models: [], error: null })
      if (url === DOUBAO_SAVE_PATH) return jsonRes({ ok: true, value: {} })
      throw new Error(`unexpected fetch: ${url}`)
    }))

    const t = translator(zh)
    renderCard(t)
    for (const fn of effectQueue.splice(0)) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
    }
    await new Promise((r) => setTimeout(r, 20))

    const initial = renderCard(t)
    expect(initial.texts.join(' | ')).toContain('标准套餐')
    const reloginBtn = initial.elements.find((el) => el.type === 'button' && String(el.props.children) === '重新登录')
    expect(reloginBtn?.props.disabled).toBe(false)

    const refreshBtn = initial.elements.find((el) => el.type === 'button' && String(el.props.children) === '刷新额度')
    expect(refreshBtn).toBeDefined()
    ;(refreshBtn!.props.onClick as () => void)()
    await new Promise((r) => setTimeout(r, 20))

    const afterRefreshFail = renderCard(t).texts.join(' | ')
    expect(afterRefreshFail).toContain('标准套餐')
    expect(afterRefreshFail).toContain('额度获取失败：transient 502')
    expect(afterRefreshFail).not.toContain('无法解密')
  })
})

describe('DoubaoQuotaCard model selection', () => {
  async function openModels(value: Record<string, unknown>, postReadback?: unknown) {
    vi.useFakeTimers()
    const posts: unknown[] = []
    const models = ['person-a', 'person-b'].map(id => ({ id, name: id, rate: null, badge: null, reasoningLevels: [] }))
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === DOUBAO_CATALOG_PATH) return jsonRes({ ok: true, models, error: null })
      if (url !== DOUBAO_SAVE_PATH) return jsonRes({ error: 'unused' }, 503)
      if (init?.method !== 'POST') return jsonRes({ ok: true, value })
      const body = JSON.parse(String(init.body))
      posts.push(body)
      value = { ...value, [body.field]: body.value }
      return jsonRes({ ok: true, value: postReadback ?? value })
    }))

    const t = translator(zh)
    const runEffects = async () => {
      for (const fn of effectQueue.splice(0)) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
      }
      await vi.advanceTimersByTimeAsync(0)
    }
    let view = renderCard(t)
    const selectTab = (label: string) => {
      const tab = view.elements.find(el => el.props.role === 'tab' && inspectTree(el.props.children).texts.includes(label))
      ;(tab!.props.onClick as () => void)()
    }
    selectTab(t('tabs.models'))
    await runEffects() // load catalog and settings
    view = renderCard(t)
    await runEffects() // settle the resolved catalog and settings
    view = renderCard(t)
    const boxes = () => view.elements.filter(el => el.type === 'input' && el.props.type === 'checkbox')
    const button = (label: string) => view.elements.find(el => el.type === 'button' && el.props.children === label)!.props
    const save = () => button(t('models.save'))
    const render = () => {
      view = renderCard(t)
      return view
    }
    const refresh = async () => {
      ;(button(t('models.refresh')).onClick as () => void)()
      render()
      expect(save().disabled).toBe(true)
      await runEffects()
      render()
      await runEffects()
      return render()
    }
    return { t, posts, boxes, button, save, render, selectTab, runEffects, refresh }
  }

  it('discovers skills on demand, distinguishes local namesakes and keeps the last list on a refresh error', async () => {
    const { t, selectTab, button, render, runEffects } = await openModels({})
    selectTab(t('tabs.capabilities'))
    render()
    await runEffects()
    const list = vi.fn().mockResolvedValueOnce(jsonRes({
      ok: true, count: 3, officialCount: 1, localCount: 1, warnings: ['warning'], skills: [
        { id: 'word', name: 'Online Word', group: 'office', source: 'online', available: false },
        { id: 'word', name: 'Local Word', group: 'local', source: 'extra', available: true },
        { id: 'third', name: 'Other Skill', group: 'other', source: 'unknown', available: true },
      ],
    })).mockResolvedValueOnce(jsonRes({ ok: false }, 503))
    vi.stubGlobal('fetch', list)
    ;(button(t('skills.showList')).onClick as () => void)()
    render()
    await runEffects()
    expect(list.mock.calls[0]![0]).toBe(DOUBAO_SKILLS_PATH)
    expect(render().texts).toEqual(expect.arrayContaining(['Online Word', 'Local Word', t('skills.unmapped'), t('skills.unavailable'), t('skills.partial')]))
    ;(button(t('skills.hideList')).onClick as () => void)()
    render()
    await runEffects()
    const collapsed = render().texts
    expect(collapsed).toContain(t('skills.liveCount', { total: 3, official: 1, local: 1 }))
    expect(collapsed).not.toContain('Local Word')
    ;(button(t('skills.showList')).onClick as () => void)()
    render()
    await runEffects()
    expect(render().texts).toContain('Local Word')
    expect(list).toHaveBeenCalledTimes(1)
    ;(button(t('skills.refresh')).onClick as () => void)()
    await runEffects()
    expect(list.mock.calls[1]![0]).toBe(DOUBAO_SKILLS_PATH + '?force=1')
    expect(render().texts).toEqual(expect.arrayContaining(['Online Word', t('skills.stale')]))
  })

  it('forces a fresh list after removing an open skill directory and ignores its late response', async () => {
    const { t, selectTab, button, render, runEffects, posts } = await openModels({ extraSkillDirs: ['old'] })
    selectTab(t('tabs.capabilities'))
    render()
    await runEffects()
    const request = vi.mocked(fetch).mockClear()
    let finishOld!: (response: Response) => void
    request.mockReturnValueOnce(new Promise<Response>(resolve => { finishOld = resolve }))
    ;(button(t('skills.showList')).onClick as () => void)()
    render()
    await runEffects()
    ;(button(t('skills.removeDir')).onClick as () => void)()
    await runEffects()
    expect(posts).toEqual([{ field: 'extraSkillDirs', value: [] }])

    request.mockResolvedValueOnce(jsonRes({ ok: true, count: 0, officialCount: 0, localCount: 0, skills: [] }))
    render()
    await runEffects()
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      DOUBAO_SKILLS_PATH, DOUBAO_SAVE_PATH, DOUBAO_SKILLS_PATH + '?force=1',
    ])
    finishOld(jsonRes({
      ok: true, count: 1, officialCount: 0, localCount: 1,
      skills: [{ id: 'old', name: 'Removed skill', group: 'local', source: 'extra', available: true }],
    }))
    await runEffects()
    const view = render()
    expect(view.texts).toContain(t('skills.liveCount', { total: 0, official: 0, local: 0 }))
    expect(view.texts).not.toContain('Removed skill')
  })

  it('preserves edits through a catalog refresh and saves only IDs still present', async () => {
    const { t, boxes, save, posts, render, refresh } = await openModels({ enabledModelIds: ['person-a'] })
    ;(boxes()[1]!.props.onChange as () => void)()
    render()
    // Even a byte-identical response is a new JS object, not a user reset.
    expect((await refresh()).texts).toContain(t('models.dirty'))
    expect(boxes().map(box => box.props.checked)).toEqual([true, true])
    expect(save().disabled).toBe(false)
    const models = ['person-b', 'person-c'].map(id => ({ id, name: id, rate: null, badge: null, reasoningLevels: [] }))
    vi.mocked(fetch).mockResolvedValueOnce(jsonRes({ ok: true, models, error: null }))
    await refresh()
    expect(boxes().map(box => box.props.checked)).toEqual([true, false])
    ;(save().onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ field: 'enabledModelIds', value: ['person-b'] }])
  })

  it('follows new models only for an untouched implicit all selection', async () => {
    const { t, boxes, button, render, refresh, save } = await openModels({})
    const changedCatalog = (ids: string[]) => jsonRes({ ok: true, error: null, models: ids.map(id => ({
      id, name: id, rate: null, badge: null, reasoningLevels: [],
    })) })
    vi.mocked(fetch).mockResolvedValueOnce(changedCatalog(['person-a', 'person-b', 'person-c']))
    await refresh()
    expect(boxes().map(box => box.props.checked)).toEqual([true, true, true])
    expect(save().disabled).toBe(true)
    ;(button(t('models.selectAll')).onClick as () => void)()
    render()
    vi.mocked(fetch).mockResolvedValueOnce(changedCatalog(['person-a', 'person-c', 'person-d']))
    await refresh()
    expect(boxes().map(box => box.props.checked)).toEqual([true, true, false])
    expect(save().disabled).toBe(false)
  })

  it('blocks stale saves until a valid catalog is returned and keeps the draft through retries', async () => {
    const { t, boxes, save, posts, render, refresh } = await openModels({ enabledModelIds: ['person-a'] })
    ;(boxes()[1]!.props.onChange as () => void)()
    render()
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(jsonRes({ ok: true, models: [null] }))
    for (let i = 0; i < 2; i++) {
      expect((await refresh()).texts).toContain(t('models.stale'))
      expect(boxes().map(box => box.props.checked)).toEqual([true, true])
      expect(save().disabled).toBe(true)
      ;(save().onClick as () => void)()
      expect(posts).toEqual([])
    }
    expect((await refresh()).texts).not.toContain(t('models.stale'))
    expect(save().disabled).toBe(false)
  })

  it('keeps the last catalog and an empty draft when refresh fails, then clears the warning on retry', async () => {
    const { t, boxes, button, save, posts, render, refresh } = await openModels({})
    ;(button(t('models.selectNone')).onClick as () => void)()
    render()
    vi.mocked(fetch).mockResolvedValueOnce(jsonRes({}, 503))
    expect((await refresh()).texts).toContain(t('models.stale'))
    expect(boxes().map(box => box.props.checked)).toEqual([false, false])
    vi.mocked(fetch).mockResolvedValueOnce(jsonRes({ ok: false, models: [], error: 'offline' }))
    expect((await refresh()).texts).toContain(t('models.stale'))
    expect((await refresh()).texts).not.toContain(t('models.stale'))
    expect(boxes().map(box => box.props.checked)).toEqual([false, false])
    expect(save().disabled).toBe(true)
    expect(posts).toEqual([])
  })

  it('keeps a newer composer list when the initial settings GET arrives late', async () => {
    const response = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === DOUBAO_CATALOG_PATH
      ? response.promise : jsonRes({ ok: true, value: {} })))
    const t = translator(zh)
    renderCard(t)
    for (const effect of effectQueue.splice(0)) {
      const cleanup = effect()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
    }
    const latest = { ok: true, error: null, models: [{ id: 'new', name: 'New', rate: null, badge: null, reasoningLevels: [] }] }
    setDoubaoCatalogSnapshot(latest)
    response.resolve(jsonRes({ ok: true, error: null, models: [{ ...latest.models[0], id: 'old', name: 'Old' }] }))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(getCatalogSnapshot()).toBe(latest)
  })

  it('rebases surviving edits on disk settings when another window retired a selected model', async () => {
    const { t, boxes, save, render, runEffects } = await openModels({ enabledModelIds: ['person-a'] })
    ;(boxes()[1]!.props.onChange as () => void)()
    render()
    const models = ['person-a', 'person-c'].map(id => ({ id, name: id, rate: null, badge: null, reasoningLevels: [] }))
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === DOUBAO_SAVE_PATH) return init?.method === 'POST'
        ? jsonRes({ ok: false, error: 'catalog-changed' }, 409)
        : jsonRes({ ok: true, value: { enabledModelIds: ['person-c'] } })
      if (url === DOUBAO_CATALOG_PATH && init?.method === 'POST') return jsonRes({ ok: true, models, error: null })
      return jsonRes({}, 503)
    })
    ;(save().onClick as () => void)()
    await runEffects()
    render()
    await runEffects()
    expect(render().texts).toContain(t('models.catalogChanged'))
    await runEffects()
    render()
    expect(boxes().map(box => box.props.checked)).toEqual([true, false])
    expect(save().disabled).toBe(false)
  })

  it.each(['settings', 'catalog', 'unchanged'])('recovers a stale save when the next read is %s', async outcome => {
    const { t, boxes, save, render, refresh, runEffects } = await openModels({ enabledModelIds: ['person-a'] })
    ;(boxes()[1]!.props.onChange as () => void)()
    render()
    const models = ['person-a', 'person-c'].map(id => ({ id, name: id, rate: null, badge: null, reasoningLevels: [] }))
    let retry = false
    let disk = ['person-a']
    const writes: string[][] = []
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === DOUBAO_CATALOG_PATH) return !retry && outcome === 'catalog'
        ? jsonRes({}, 503) : jsonRes({ ok: true, models, error: null })
      if (url !== DOUBAO_SAVE_PATH) return jsonRes({}, 503)
      if (init?.method === 'POST') {
        if (!retry) return jsonRes({ ok: false, error: 'catalog-changed' }, 409)
        disk = JSON.parse(String(init.body)).value
        writes.push(disk)
      } else if (!retry && outcome === 'settings') return jsonRes({}, 503)
      return jsonRes({ ok: true, value: { enabledModelIds: disk } })
    })
    ;(save().onClick as () => void)()
    await runEffects()
    render()
    await runEffects()
    const failed = render()
    expect(save().disabled).toBe(true)
    expect(failed.texts).not.toContain(t('models.catalogChanged'))
    if (outcome === 'unchanged') {
      expect(failed.texts).toContain(t('models.selectionCurrent'))
      expect(boxes().map(box => box.props.checked)).toEqual([true, false])
      return
    }
    expect(failed.texts).toContain(t(outcome === 'settings' ? 'models.settingsFailed' : 'models.stale'))
    // The other window committed after our failed refresh. Retry must read BOTH resources.
    disk = ['person-c']
    retry = true
    const recovered = await refresh()
    expect(recovered.texts).not.toContain(t('models.settingsFailed'))
    expect(boxes().map(box => box.props.checked)).toEqual([true, false])
    expect(save().disabled).toBe(false)
    ;(save().onClick as () => void)()
    await runEffects()
    expect(render().texts).toContain(t('models.saved'))
    expect(save().disabled).toBe(true)
    expect(writes).toEqual([['person-a']])
  })

  it.each([
    { committed: ['person-a'] },
    { committed: ['person-a', 'person-b'] },
  ])('keeps the draft when another preference save returns $committed', async ({ committed }) => {
    const { t, posts, boxes, button, save, render, selectTab, runEffects } = await openModels({
      enabledModelIds: ['person-a'], [DOUBAO_LOW_POINTS_THRESHOLD_FIELD]: 10,
    }, { enabledModelIds: committed, [DOUBAO_LOW_POINTS_THRESHOLD_FIELD]: 20 })
    ;(boxes()[0]!.props.onChange as () => void)()
    render()
    ;(boxes()[1]!.props.onChange as () => void)()
    expect(render().texts).toContain(t('models.dirty'))

    selectTab(t('tabs.capabilities'))
    render()
    ;(button('20%').onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ field: DOUBAO_LOW_POINTS_THRESHOLD_FIELD, value: 20 }])
    render()
    await runEffects() // apply the settings readback before returning to the model tab

    selectTab(t('tabs.models'))
    expect(render().texts).toContain(t('models.dirty'))
    expect(boxes().map(box => box.props.checked)).toEqual([false, true])
    expect(save().disabled).toBe(false)
    ;(save().onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(posts[1]).toEqual({ field: 'enabledModelIds', value: ['person-b'] })
  })

  it.each([
    { value: { enabledModelIds: [] }, checks: [true, true], clear: 'select none' },
    { value: { enabledModelIds: ['retired', 'person-a'] }, checks: [true, false], clear: 'uncheck last' },
    { value: { effectiveEnabledModelIds: ['person-a'] }, checks: [true, false], clear: 'uncheck inherited id without a scope' },
  ])('allows $clear for editing, but saves only a non-empty replacement', async ({ value, checks, clear }) => {
    const { t, posts, boxes, button, save, render } = await openModels(value)
    expect(boxes().map(box => box.props.checked)).toEqual(checks)
    expect(save().disabled).toBe(true)
    if (clear === 'select none') (button(t('models.selectNone')).onClick as () => void)()
    else (boxes()[0]!.props.onChange as () => void)()

    const view = render()
    expect(boxes().map(box => box.props.checked)).toEqual([false, false])
    expect(view.texts).toContain(t('models.selectionRequired'))
    expect(save().disabled).toBe(true)
    ;(save().onClick as () => void)() // also guard the handler itself
    expect(posts).toEqual([])

    ;(boxes()[1]!.props.onChange as () => void)()
    expect(render().texts).not.toContain(t('models.selectionRequired'))
    expect(save().disabled).toBe(false)
    ;(save().onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ field: 'enabledModelIds', value: ['person-b'] }])
  })

  it.each([{}, { enabledModelIds: [] }])('pins an implicit all selection only after Select all (%j)', async value => {
    const { t, posts, button, save, render } = await openModels(value)
    expect(save().disabled).toBe(true)
    ;(button(t('models.selectAll')).onClick as () => void)()
    expect(render().texts).toContain(t('models.dirty'))
    expect(save().disabled).toBe(false)
    ;(save().onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ field: 'enabledModelIds', value: ['person-a', 'person-b'] }])
    expect(render().texts).toContain(t('models.saved'))
    expect(save().disabled).toBe(true)
  })

  it('keeps an existing explicit all selection clean on Select all', async () => {
    const { t, posts, button, save, render } = await openModels({ enabledModelIds: ['person-b', 'person-a'] })
    ;(button(t('models.selectAll')).onClick as () => void)()
    expect(render().texts).not.toContain(t('models.dirty'))
    expect(save().disabled).toBe(true)
    expect(posts).toEqual([])
  })

  it('does not treat a matching Loader fallback as a persisted selection', async () => {
    const { t, boxes, save, render } = await openModels({}, { effectiveEnabledModelIds: ['person-b'] })
    ;(boxes()[0]!.props.onChange as () => void)()
    render()
    expect(save().disabled).toBe(false)
    ;(save().onClick as () => void)()
    await vi.advanceTimersByTimeAsync(0)
    const { texts } = render()
    expect(texts).not.toContain(t('models.saved'))
    expect(texts.some(text => text.startsWith(t('models.saveFailed', { reason: '' })))).toBe(true)
  })
})
