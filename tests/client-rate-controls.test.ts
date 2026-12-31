import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0
let lastSetState: ((next: unknown) => void) | undefined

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
      lastSetState = stateHooks[idx]!.setter
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})

vi.mock('react-dom', () => ({
  createPortal: (children: unknown) => children,
}))

import { getCheckinSnapshot, resetCheckin } from '../src/client/DoubaoCheckinStore.ts'
import { DOUBAO_CATALOG_PATH, DOUBAO_CHECKIN_PATH, DOUBAO_POINTS_USAGE_PATH, DOUBAO_QUOTA_PATH, type DoubaoCatalogView, type DoubaoQuotaView } from '../src/client/contract.ts'
import {
  findCatalogModelEntry,
  isDoubaoProviderId,
  normalizeDoubaoModelId,
  recordObservedTriggerModel,
  refreshDoubaoCatalog,
  resetCatalogStoreForTests,
  resolveClientText,
  setDoubaoCatalogSnapshot,
  useDoubaoCatalog,
} from '../src/client/DoubaoCatalogStore.ts'
import {
  DoubaoModelOptionLabel,
  triggerRateText,
  type ModelSelectionProjection,
} from '../src/client/DoubaoRateControls.tsx'
import {
  clearPointsUsage,
  computePointsBalance,
  DoubaoComposerPointsControl,
  pointsWindowRemaining,
  refreshDoubaoPoints,
  refreshPointsUsage,
  setDoubaoPointsSnapshotForTests,
  setPointsUsageForTests,
} from '../src/client/DoubaoPointsControl.tsx'
import { apply, en, translator, zh } from '../src/client/index.ts'

const tZh = translator(zh)
const tEn = translator(en)

const SAMPLE_CATALOG: DoubaoCatalogView = {
  ok: true,
  fetchedAt: 1_700_000_000_000,
  source: 'fixture',
  models: [
    {
      id: '5',
      name: 'Doubao Seed 2.1 Pro',
      badge: '工作任务',
      rate: { text: '0.65x', kind: 'ratio' },
      reasoningLevels: [{ id: 'low', name: '低', verified: true }],
    },
    {
      id: 'seed-lite-7b',
      name: 'Doubao Seed 2.1 Lite',
      badge: null,
      rate: { text: '限时优惠 0.01x', kind: 'promo' },
      reasoningLevels: [],
    },
    {
      id: 'doubao-image-gen',
      name: '豆包 生图',
      badge: '生图',
      rate: null,
      reasoningLevels: [],
    },
  ],
}

/** Collect all rendered text, elements, and props recursively from a React element tree. */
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
    if (typeof item === 'object' && 'props' in item) {
      const el = item as { type: unknown; props: Record<string, unknown> }
      if (typeof el.type === 'function') {
        const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props)
        walk(rendered)
        return
      }
      elements.push(el)
      if ('children' in el.props) walk(el.props.children)
    }
  }
  walk(node)
  return { texts, elements }
}

function resetHookState(): void {
  stateHooks.length = 0
  stateCursor = 0
  lastSetState = undefined
}

const SAMPLE_QUOTA: DoubaoQuotaView = {
  ok: true,
  profile: 'C:\\Users\\test',
  plan: '免费体验',
  exhausted: false,
  windows: {
    package: null,
    fiveHour: null,
    weekly: null,
    incentive: [{
      usedPercent: 92,
      remainingPercent: 8,
      resetsAt: 1_700_000_000_000,
      resetsInMs: null,
      label: '活动赠送额度',
      startsOnUse: true,
      usedAmount: 6_010,
      totalAmount: 6_500,
    }],
  },
  available: 490,
  fetchedAt: 1_700_000_000_000,
  error: null,
}

beforeEach(() => {
  resetHookState()
  resetCatalogStoreForTests()
  setDoubaoPointsSnapshotForTests(undefined)
  setPointsUsageForTests(undefined)
})

afterEach(() => {
  resetCheckin()
  vi.unstubAllGlobals()
  resetCatalogStoreForTests()
  setDoubaoPointsSnapshotForTests(undefined)
  setPointsUsageForTests(undefined)
})

describe('DoubaoCatalogStore helpers', () => {
  it('normalizes doubao provider/model ids and finds catalog entries', () => {
    expect(isDoubaoProviderId('doubao')).toBe(true)
    expect(isDoubaoProviderId('Doubao-Connector')).toBe(true)
    expect(isDoubaoProviderId('openai')).toBe(false)
    expect(normalizeDoubaoModelId('doubao/seed-lite-7b')).toBe('seed-lite-7b')
    expect(findCatalogModelEntry(SAMPLE_CATALOG, 'doubao/5')?.rate?.text).toBe('0.65x')
    expect(findCatalogModelEntry(SAMPLE_CATALOG, 'seed-lite-7b')?.rate?.kind).toBe('promo')
  })

  it('resolves LocalizedText using host callback or language fallback', () => {
    expect(resolveClientText('Free')).toBe('Free')
    expect(resolveClientText({ en: 'Fast', zh: '极速' })).toMatch(/Fast|极速/)
    expect(resolveClientText({ en: 'Fast', zh: '极速' }, () => '极速')).toBe('极速')
  })

  it('keeps a newer settings catalog when a late or unsuccessful composer read resolves', async () => {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ ok: false, models: [] })))
    const read = refreshDoubaoCatalog(true)
    setDoubaoCatalogSnapshot(SAMPLE_CATALOG)
    finish(Response.json({ ok: true, models: [] }))
    await read
    expect(useDoubaoCatalog()).toBe(SAMPLE_CATALOG)
    await refreshDoubaoCatalog(true)
    expect(useDoubaoCatalog()).toBe(SAMPLE_CATALOG)
  })

  it('fetches catalog snapshot from DOUBAO_CATALOG_PATH and deduplicates inflight requests', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SAMPLE_CATALOG), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await Promise.all([refreshDoubaoCatalog(true), refreshDoubaoCatalog(true)])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(DOUBAO_CATALOG_PATH)

    // Subsequent non-forced refresh within cooldown skips network.
    await refreshDoubaoCatalog(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('DoubaoModelOptionLabel (conversation.input.model.label)', () => {
  it('renders multiplier & promo pills inside option and menu placements for Doubao models', () => {
    setDoubaoCatalogSnapshot(SAMPLE_CATALOG)

    const optionTree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'doubao', name: '豆包' },
        model: { id: 'seed-lite-7b', name: 'Doubao Seed 2.1 Lite' },
        placement: 'option',
        selected: true,
        t: tZh,
      }),
    )
    expect(optionTree.texts.join(' ')).toContain('Doubao Seed 2.1 Lite')
    expect(optionTree.texts.join(' ')).toContain('限时优惠 0.01x')
    const promoEl = optionTree.elements.find((el) => el.props.className === 'dbq-picker-rate dbq-picker-rate-promo')
    expect(promoEl).toBeDefined()

    resetHookState()
    const menuTree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'doubao', name: '豆包' },
        model: { id: '5', name: 'Doubao Seed 2.1 Pro' },
        placement: 'menu',
        selected: true,
        t: tZh,
      }),
    )
    expect(menuTree.texts.join(' ')).toContain('Doubao Seed 2.1 Pro')
    expect(menuTree.texts.join(' ')).toContain('0.65x')
    expect(menuTree.elements.some((el) => el.props.className === 'dbq-picker-rate')).toBe(true)
  })

  it('shows compact numeric rate on composer trigger and full tag in dropdown/tooltip', () => {
    expect(triggerRateText({ text: '0.65x', kind: 'ratio' })).toBe('0.65x')
    expect(triggerRateText({ text: '限时优惠 0.05x', kind: 'promo' })).toBe('0.05x')
    expect(triggerRateText({ text: '0.76X', kind: 'ratio' })).toBe('0.76X') // ratio passthrough

    setDoubaoCatalogSnapshot(SAMPLE_CATALOG)
    const triggerTree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'doubao', name: '豆包' },
        model: { id: 'seed-lite-7b', name: 'Doubao Seed 2.1 Lite' },
        placement: 'trigger',
        selected: true,
        t: tZh,
      }),
    )
    // Promo rate on trigger is compressed to numeric ratio only.
    expect(triggerTree.texts.join(' ')).toContain('Doubao Seed 2.1 Lite')
    expect(triggerTree.texts.join(' ')).toContain('0.01x')
    expect(triggerTree.texts.join(' ')).not.toContain('限时优惠 0.01x')
    // Full verbatim promo label appears in tooltip.
    const pill = triggerTree.elements.find((el) => String(el.props.className ?? '').includes('dbq-picker-rate'))
    expect(pill).toBeDefined()
    expect(String(pill!.props.title)).toContain('限时优惠 0.01x')
  })

  it('omits trigger rate pill when active model has no rate (e.g. Auto or image-gen)', () => {
    setDoubaoCatalogSnapshot(SAMPLE_CATALOG)
    const tree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'doubao', name: '豆包' },
        model: { id: 'doubao-image-gen', name: '豆包 生图' },
        placement: 'trigger',
        selected: true,
        t: tZh,
      }),
    )
    expect(tree.texts.join('')).toBe('豆包 生图')
    expect(tree.elements.some((el) => String(el.props.className ?? '').includes('dbq-picker-rate'))).toBe(false)
  })

  it('preserves non-Doubao model labels and localized badges cleanly', () => {
    setDoubaoCatalogSnapshot(SAMPLE_CATALOG)

    const plainTree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'deepseek', name: 'DeepSeek' },
        model: { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        placement: 'option',
        selected: false,
        t: tEn,
      }),
    )
    expect(plainTree.texts.join('')).toBe('DeepSeek Chat')
    expect(plainTree.elements.some((el) => String(el.props.className ?? '').includes('dbq-picker-rate'))).toBe(false)

    // Non-destructive composition: when PrevLabel is provided, non-Doubao models delegate to it.
    resetHookState()
    const delegatedTree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'wb-cn', name: 'WB CN' },
        model: { id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash' },
        placement: 'trigger',
        selected: true,
        t: tZh,
        PrevLabel: (props: Record<string, unknown>) => ({
          type: 'span',
          props: { 'data-delegated': 'true', children: `prev:${String((props['model'] as { name: string }).name)}` },
        }),
      }),
    )
    expect(delegatedTree.elements.some((el) => el.props['data-delegated'] === 'true')).toBe(true)
    expect(delegatedTree.texts.join('')).toBe('prev:Kimi-K3.2-Flash')

    resetHookState()
    const badgedTree = inspectTree(
      DoubaoModelOptionLabel({
        provider: { id: 'anthropic', name: 'Anthropic' },
        model: {
          id: 'claude',
          name: 'Claude',
          badge: { text: { en: 'New', zh: '新' }, tone: 'info' },
        },
        placement: 'option',
        selected: false,
        resolveText: (val) => (val as { zh: string }).zh,
        t: tZh,
      }),
    )
    expect(badgedTree.texts.join('')).toContain('Claude')
    expect(badgedTree.texts.join('')).toContain('新')
    const badgeEl = badgedTree.elements.find((el) => el.props.className === 'dbq-host-badge')
    expect(badgeEl?.props['data-tone']).toBe('info')
  })
})

describe('DoubaoComposerPointsControl (conversation.input.right — replaces multiplier pill)', () => {
  it('computes remaining points balance from `available` or window amounts', () => {
    expect(computePointsBalance(SAMPLE_QUOTA)).toBe(490)
    expect(pointsWindowRemaining(SAMPLE_QUOTA.windows.incentive[0])).toBe(490)
    const withPackage: DoubaoQuotaView = {
      ...SAMPLE_QUOTA,
      available: null,
      windows: {
        ...SAMPLE_QUOTA.windows,
        package: {
          usedPercent: 5, remainingPercent: 95, resetsAt: null, resetsInMs: null,
          label: null, startsOnUse: false, usedAmount: 449, totalAmount: 9_000,
        },
      },
    }
    expect(computePointsBalance(withPackage)).toBe(9_041) // 8,551 package + 490 incentive
    expect(computePointsBalance(undefined)).toBeNull()
  })

  it('stays hidden when the active session provider is not Doubao', () => {
    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    const tree = inspectTree(
      DoubaoComposerPointsControl({
        sessionId: 'sess-1',
        useProjection: () => ({ next: { provider: 'openai', model: 'gpt-4o' } }),
        t: tZh,
      }),
    )
    expect(tree.elements).toEqual([])
    expect(tree.texts).toEqual([])
  })

  it('shows remaining points pill with low-balance highlight and opens popover breakdown + force refresh', async () => {
    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    const projection: ModelSelectionProjection = {
      next: { provider: 'doubao', model: 'seed-2-2-preview' },
    }
    const renderControl = () => {
      stateCursor = 0
      return inspectTree(
        DoubaoComposerPointsControl({
          sessionId: 'sess-doubao',
          useProjection: () => projection,
          t: tZh,
        }),
      )
    }

    const closed = renderControl()
    expect(closed.texts.join(' ')).toContain('积分 490')
    expect(closed.texts.join(' ')).not.toContain('倍率')
    expect(closed.elements.some((el) => el.props.className === 'dbq-rate-popover dbq-points-popover')).toBe(false)
    const triggerBtn = closed.elements.find((el) =>
      typeof el.props.className === 'string' && el.props.className.includes('dbq-points-trigger'),
    )
    expect(triggerBtn).toBeDefined()
    expect(String(triggerBtn!.props.className)).toContain('dbq-points-trigger-low') // 8% remaining -> low warning
    expect(triggerBtn?.props['aria-expanded']).toBe(false)

    ;(triggerBtn!.props.onClick as () => void)()
    const opened = renderControl()
    expect(opened.elements.some((el) => el.props.className === 'dbq-rate-popover dbq-points-popover')).toBe(true)
    const joined = opened.texts.join(' ')
    expect(joined).toContain('积分余额')
    expect(joined).toContain('可用积分')
    expect(joined).toContain('490 积分')
    expect(joined).toContain('免费体验')
    expect(joined).toContain('活动赠送额度')
    expect(joined).toContain('剩 490 / 6,500')
    expect(joined).toContain('已用 6,010 / 6,500')

    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === `${DOUBAO_CHECKIN_PATH}?force=1`) return Response.json({ ok: true, state: 'signed' })
      if (url === DOUBAO_POINTS_USAGE_PATH) {
        return new Response(JSON.stringify({
          ok: true, updatedAt: 1, totalCalls: 0, measuredCount: 0, totalMeasuredPoints: 0, byModel: [], entries: [],
        }), { status: 200 })
      }
      return new Response(JSON.stringify(SAMPLE_QUOTA), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const refreshBtn = opened.elements.find((el) => el.type === 'button' && el.props.children === '刷新')
    expect(refreshBtn).toBeDefined()
    ;(refreshBtn!.props.onClick as () => void)()
    // A user may have checked in through the client. Refresh status without posting a sign-in.
    await vi.waitFor(() => expect(getCheckinSnapshot()?.state).toBe('signed'))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenCalledWith(`${DOUBAO_CHECKIN_PATH}?force=1`, expect.objectContaining({ method: 'GET' }))
    expect(fetchMock).toHaveBeenCalledWith(DOUBAO_POINTS_USAGE_PATH, expect.objectContaining({ method: 'GET' }))
    expect(fetchMock).toHaveBeenCalledWith(DOUBAO_QUOTA_PATH, expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'x-dsh-doubao-write': '1' }),
    }))
  })

  it('distinguishes unknown, partial and zero costs across today, all calls and model chips', () => {
    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    const today = new Date(2026, 11, 31, 12).getTime()
    const image = { id: 'i', at: today, model: 'image-gen', modelName: 'Seedream', points: null,
      inputTokens: 20, outputTokens: 1, durationMs: 500 }
    const one = {
      ok: true as const, updatedAt: today, totalCalls: 1, measuredCount: 0, totalMeasuredPoints: 0,
      todayCalls: 1, todayMeasuredPoints: 0, entries: [image],
      byModel: [{ model: 'image-gen', modelName: 'Seedream', calls: 1, points: 0 }],
    }
    setPointsUsageForTests(one)
    const render = (t = tZh) => {
      stateCursor = 0
      return inspectTree(DoubaoComposerPointsControl({
        sessionId: 's-cost', useProjection: () => ({ next: { provider: 'doubao', model: 'image-gen' } }), t,
      }))
    }
    const trigger = render().elements.find(el => String(el.props.className).includes('dbq-points-trigger'))!
    ;(trigger.props.onClick as () => void)()
    expect(render().texts).toEqual(expect.arrayContaining(['今日 1 次 · 消耗未测', '1 次 · 消耗未测', 'Seedream：消耗未测', '--']))
    expect(render(tEn).texts).toContain('Seedream: Not measured')
    expect(render().texts.join(' ')).not.toMatch(/共耗 0|已测 0|-0 积分/)

    const yesterday = new Date(2026, 11, 30, 12).getTime()
    setPointsUsageForTests({
      ...one, totalCalls: 4, measuredCount: 2, totalMeasuredPoints: 6, todayCalls: 2,
      entries: [image, { ...image, id: 'zero', model: 'flash', modelName: 'Flash', points: 0 },
        { ...image, id: 'old', at: yesterday, points: 6 },
        { ...image, id: 'other', at: yesterday, model: 'pro', modelName: 'Pro' }],
      byModel: [
        { model: 'image-gen', modelName: 'Seedream', calls: 2, points: 6 },
        { model: 'flash', modelName: 'Flash', calls: 1, points: 0 },
        { model: 'pro', modelName: 'Pro', calls: 1, points: 0 },
      ],
    })
    expect(render().texts).toEqual(expect.arrayContaining([
      '4 次 · 已测 6 积分 · 2 次未测', '今日 2 次 · 已测 0 积分 · 1 次未测',
      'Seedream ×2：已测 6 积分 · 1 次未测', 'Flash：0 积分', 'Pro：消耗未测',
    ]))
    expect(render(tEn).texts).toEqual(expect.arrayContaining([
      'Calls: 4 · 6 pts measured · 2 unknown', 'Seedream ×2: 6 pts measured · 1 unknown', 'Flash: 0 pts',
    ]))
    setPointsUsageForTests({ ...one, measuredCount: 1, entries: [{ ...image, points: 0 }] })
    expect(render().texts).toEqual(expect.arrayContaining(['1 次 · 共耗 0 积分', 'Seedream：0 积分']))
  })

  it('uses the server measured count when only the client has crossed midnight', () => {
    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    const midnight = new Date(2026, 11, 31).getTime()
    const image = { id: 'image', at: midnight - 1, model: 'image-gen', modelName: 'Seedream', points: null,
      inputTokens: 20, outputTokens: 1, durationMs: 500 }
    const older = { ...image, id: 'older', at: new Date(2026, 11, 30, 12).getTime() }
    const snapshot = {
      ok: true, updatedAt: midnight + 1, totalCalls: 2, measuredCount: 0, totalMeasuredPoints: 0,
      todayCalls: 1, todayMeasuredCount: 0, todayMeasuredPoints: 0, entries: [image, older],
      byModel: [{ model: image.model, modelName: image.modelName, calls: 2, points: 0 }],
    }
    setPointsUsageForTests(snapshot)
    const render = () => {
      stateCursor = 0
      return inspectTree(DoubaoComposerPointsControl({
        sessionId: 's-midnight', useProjection: () => ({ next: { provider: 'doubao', model: image.model } }), t: tZh,
      }))
    }
    const trigger = render().elements.find(el => String(el.props.className).includes('dbq-points-trigger'))!
    ;(trigger.props.onClick as () => void)()
    expect(render().texts).toContain('今日 1 次 · 消耗未测')

    const zero = { ...image, id: 'zero', at: midnight, model: 'flash', modelName: 'Flash', points: 0 }
    setPointsUsageForTests({
      ...snapshot, totalCalls: 3, measuredCount: 1, todayCalls: 2, todayMeasuredCount: 1,
      entries: [zero, ...snapshot.entries],
      byModel: [...snapshot.byModel, { model: 'flash', modelName: 'Flash', calls: 1, points: 0 }],
    })
    expect(render().texts).toEqual(expect.arrayContaining([
      '今日 2 次 · 已测 0 积分 · 1 次未测', '3 次 · 已测 0 积分 · 2 次未测',
      'Seedream ×2：消耗未测', 'Flash：0 积分',
    ]))
  })

  it('never invents an empty ledger on a failed read or clear, or restores stale data after a clear', async () => {
    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    const render = () => {
      stateCursor = 0
      return inspectTree(DoubaoComposerPointsControl({
        sessionId: 's-clear', useProjection: () => ({ next: { provider: 'doubao', model: 'm' } }), t: tZh,
      }))
    }
    const trigger = render().elements.find(el => String(el.props.className).includes('dbq-points-trigger'))!
    ;(trigger.props.onClick as () => void)()
    const get = Promise.withResolvers<Response>()
    const empty = { ok: true as const, updatedAt: 1, totalCalls: 0, measuredCount: 0, totalMeasuredPoints: 0, entries: [], byModel: [] }
    const full = { ...empty, totalCalls: 1, measuredCount: 1, totalMeasuredPoints: 6,
      entries: [{ id: 'x', model: 'm', modelName: 'M', at: 1, points: 6, durationMs: 1, inputTokens: 1, outputTokens: 1 }] }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 })).mockReturnValueOnce(get.promise)
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ ...full, updatedAt: 2 }))
      .mockRejectedValueOnce(new Error('lost POST reply'))
      .mockResolvedValueOnce(Response.json({ ...empty, updatedAt: 3 }))
      .mockResolvedValueOnce(Response.json({ ...full, updatedAt: 4 })))
    await refreshPointsUsage()
    expect(render().texts).not.toContain('0 次 · 共耗 0 积分')
    setPointsUsageForTests(full)
    const clear = render().elements.find(el => el.props.className === 'dbq-points-usage-clear')!
    ;(clear.props.onClick as () => void)()
    await vi.waitFor(() => expect(render().texts).toContain('未能确认清空结果，请刷新后重试。'))
    expect(render().texts).toContain('1 次 · 共耗 6 积分')
    const pending = refreshPointsUsage()
    expect(await clearPointsUsage()).toBe(true)
    get.resolve(Response.json(full))
    await pending
    expect(render().texts).toContain('0 次 · 共耗 0 积分')
    await refreshPointsUsage()
    expect(render().texts).toContain('1 次 · 共耗 6 积分')
    expect(render().texts).not.toContain('未能确认清空结果，请刷新后重试。')
    ;(clear.props.onClick as () => void)()
    expect(await clearPointsUsage()).toBe(false)
    expect(render().texts).toContain('未能确认清空结果，请刷新后重试。')
    await refreshPointsUsage() // Empty confirmation and new usage arrive between renders.
    await refreshPointsUsage()
    expect(render().texts).toContain('1 次 · 共耗 6 积分')
    expect(render().texts).not.toContain('未能确认清空结果，请刷新后重试。')
  })

  it('renders collapsible and scrollable per-model consumption section with summary chips and clear action', async () => {
    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    const usageFixture = {
      ok: true,
      updatedAt: 1,
      totalCalls: 3,
      measuredCount: 3,
      totalMeasuredPoints: 14,
      byModel: [
        { model: 'm1', modelName: 'DeepSeek V4.1 Flash', calls: 2, points: 11 },
        { model: 'm2', modelName: '豆包 2.2 Turbo', calls: 1, points: 3 },
      ],
      entries: [
        { id: 'e3', at: 1_700_000_010_000, model: 'm2', modelName: '豆包 2.2 Turbo', points: 3, inputTokens: 800, outputTokens: 60, durationMs: 6_200 },
        { id: 'e2', at: 1_700_000_005_000, model: 'm1', modelName: 'DeepSeek V4.1 Flash', points: 5, inputTokens: 900, outputTokens: 120, durationMs: 8_100 },
        { id: 'e1', at: 1_700_000_000_000, model: 'm1', modelName: 'DeepSeek V4.1 Flash', points: 6, inputTokens: 700, outputTokens: 95, durationMs: 7_400 },
      ],
    }
    setPointsUsageForTests(usageFixture)
    const renderControl = () => {
      stateCursor = 0
      return inspectTree(
        DoubaoComposerPointsControl({
          sessionId: 's-usage',
          useProjection: () => ({ next: { provider: 'doubao', model: 'm1' } }),
          t: tZh,
        }),
      )
    }

    // Default popover closed; open it via trigger click (open state slot index 0).
    const closed = renderControl()
    const trigger = closed.elements.find((el) => String(el.props.className ?? '').includes('dbq-points-trigger'))
    ;(trigger!.props.onClick as () => void)()
    const opened = renderControl()
    const joined = opened.texts.join(' ')
    expect(joined).toContain('积分消耗明细')
    expect(joined).toContain('3 次 · 共耗 14 积分')
    expect(joined).toContain('DeepSeek V4.1 Flash ×2：11 积分')
    expect(joined).toContain('豆包 2.2 Turbo：3 积分')
    expect(joined).toContain('-6 积分')
    expect(joined).toContain('-3 积分')
    expect(joined).toContain('耗时 6.2s')
    expect(joined).toContain('入800/出60 tok')

    // Scrollable list container exists with all 3 rows inside.
    const scrollEl = opened.elements.find((el) => el.props.className === 'dbq-points-usage-scroll')
    expect(scrollEl).toBeDefined()
    expect(opened.elements.filter((el) => String(el.props.className ?? '') === 'dbq-points-usage-item')).toHaveLength(3)

    // Toggle collapse via section header -> list hidden.
    const headBtn = opened.elements.find((el) => el.type === 'button' && String(el.props.className).includes('dbq-points-usage-head'))
    expect(headBtn?.props['aria-expanded']).toBe(true)
    ;(headBtn!.props.onClick as () => void)()
    const collapsed = renderControl()
    expect(collapsed.elements.some((el) => el.props.className === 'dbq-points-usage-scroll')).toBe(false)
    const headAfter = collapsed.elements.find((el) => el.type === 'button' && String(el.props.className).includes('dbq-points-usage-head'))
    expect(headAfter?.props['aria-expanded']).toBe(false)

    // Expand again and click clear -> POSTs reset to points-usage route.
    ;(headAfter!.props.onClick as () => void)()
    const reopened = renderControl()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true, updatedAt: 2, totalCalls: 0, measuredCount: 0, totalMeasuredPoints: 0, byModel: [], entries: [],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const clearBtn = reopened.elements.find((el) => el.type === 'button' && String(el.props.className).includes('dbq-points-usage-clear'))
    expect(clearBtn).toBeDefined()
    ;(clearBtn!.props.onClick as () => void)()
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(String(url)).toContain('points-usage')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ action: 'reset' }))
    expect(renderControl().texts).toContain('0 次 · 共耗 0 积分')

    expect(DOUBAO_POINTS_USAGE_PATH).toContain('points-usage')
    // Direct store helpers work too.
    await refreshPointsUsage()
    await clearPointsUsage()
  })

  it('shows loading placeholder before first load and English points label after load', () => {
    const treeLoading = inspectTree(
      DoubaoComposerPointsControl({
        sessionId: 's-en',
        useProjection: () => ({ next: { provider: 'doubao', model: '5' } }),
        t: tEn,
      }),
    )
    expect(treeLoading.texts.join(' ')).toContain('Points …')

    setDoubaoPointsSnapshotForTests(SAMPLE_QUOTA)
    resetHookState()
    const treeEn = inspectTree(
      DoubaoComposerPointsControl({
        sessionId: 's-en',
        useProjection: () => ({ next: { provider: 'doubao', model: '5' } }),
        t: tEn,
      }),
    )
    expect(treeEn.texts.join(' ')).toContain('Points 490')
  })

  it('deduplicates GET loads and coalesces manual POST refreshes via shared store', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SAMPLE_QUOTA), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await Promise.all([refreshDoubaoPoints(false), refreshDoubaoPoints(false)])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ method: 'GET' })

    await refreshDoubaoPoints(false) // within client cooldown -> skipped
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await refreshDoubaoPoints(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((fetchMock.mock.calls[1] as unknown[])[1]).toMatchObject({ method: 'POST' })
  })
})

describe('client apply(ctx) slot registrations', () => {
  it('registers model label and composer right points control alongside settings card', () => {
    const injectedSlots: string[] = []
    const registrations: Array<{ options: Record<string, unknown>; component: unknown }> = []

    const fakeCtx = {
      effect: (fn: () => unknown) => fn(),
      get: () => undefined,
      locale: {
        register: () => () => {},
        bind: () => tZh,
        resolveText: (value: unknown) => typeof value === 'string' ? value : 'localized',
      },
      slots: {
        inject: (slotName: string, fn: () => unknown) => {
          injectedSlots.push(slotName)
          fn()
          return () => {}
        },
        register: (options: Record<string, unknown>, component: unknown) => {
          registrations.push({ options, component })
          return () => {}
        },
      },
    }

    apply(fakeCtx as never)

    expect(injectedSlots).toContain('plugins.bundle.config')
    expect(injectedSlots).toContain('plugins.row.config')
    expect(injectedSlots).toContain('settings.section')
    expect(injectedSlots).toContain('conversation.input.model.label')
    expect(injectedSlots).toContain('conversation.input.right')

    const modelLabelReg = registrations.find((r) => r.options.name === 'conversation.input.model.label')
    expect(modelLabelReg?.options.priority).toBe(-1000)
    expect(modelLabelReg?.component).toBe(DoubaoModelOptionLabel)
    const labelInjected = (modelLabelReg?.options.inject as () => { t: unknown; resolveText?: unknown })()
    expect(typeof labelInjected.t).toBe('function')

    const pointsCtrlReg = registrations.find((r) => r.options.name === 'conversation.input.right')
    expect(pointsCtrlReg?.options.id).toBe('doubao-points')
    expect(pointsCtrlReg?.options.order).toBe(90)
    expect(pointsCtrlReg?.component).toBe(DoubaoComposerPointsControl)
  })
})
