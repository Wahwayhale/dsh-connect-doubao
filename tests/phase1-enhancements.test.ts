import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0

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
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})

vi.mock('react-dom', () => ({
  createPortal: (node: unknown) => node,
}))

import {
  DOUBAO_ACP_POOL_PATH,
  DOUBAO_CHECKIN_PATH,
  registerDoubaoAcpPoolRoute,
  registerDoubaoSaveRoute,
} from '../src/doubao-status.ts'
import { readStoredSettings, withStoredSettings, writeStoredSetting } from '../src/doubao-store.ts'
import {
  acpDefaultModeOf,
  enabledSkillGroupsOf,
  lowPointsThresholdOf,
  showNonDoubaoTriggerOf,
} from '../src/doubao-config.ts'
import { PointsUsageLedger } from '../src/doubao-points-ledger.ts'
import {
  DoubaoComposerPointsControl,
  setDoubaoAcpPoolSnapshotForTests,
  setDoubaoCheckinSnapshotForTests,
  setDoubaoComposerPrefsForTests,
  setDoubaoPointsSnapshotForTests,
  setPointsUsageForTests,
} from '../src/client/DoubaoPointsControl.tsx'
import { classifyModelVendor, DoubaoQuotaCard } from '../src/client/DoubaoQuotaCard.tsx'
import { DoubaoNavIcon } from '../src/client/icons.tsx'
import { insertPromptIntoComposer } from '../src/client/composer-insert.ts'
import { apply, translator, zh } from '../src/client/index.ts'

const tZh = translator(zh)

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
        walk((el.type as (p: Record<string, unknown>) => unknown)(el.props))
        return
      }
      elements.push(el)
      if ('children' in el.props) walk(el.props.children)
    }
  }
  walk(node)
  return { texts, elements }
}

function resetHooks(): void {
  stateHooks.length = 0
  stateCursor = 0
}

function makeReq(method: string, body?: unknown, writeHeader = true): IncomingMessage {
  const headers: Record<string, string> = { host: '127.0.0.1:39517', 'content-type': 'application/json' }
  if (method === 'POST' && writeHeader) headers['x-dsh-doubao-write'] = '1'
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  return Object.assign({ method, headers }, {
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }) as unknown as IncomingMessage
}

function makeRes(): { res: ServerResponse; state: { status: number; body: Record<string, unknown> } } {
  const state = { status: 0, body: {} as Record<string, unknown> }
  const res = {
    writeHead(status: number) { state.status = status; return res },
    end(payload?: string) { state.body = payload ? JSON.parse(payload) as Record<string, unknown> : {} },
  } as unknown as ServerResponse
  return { res, state }
}

let tempDir = ''

beforeEach(() => {
  resetHooks()
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-doubao-p1-'))
  setDoubaoComposerPrefsForTests(undefined)
  setDoubaoPointsSnapshotForTests(undefined)
  setDoubaoCheckinSnapshotForTests(undefined)
  setDoubaoAcpPoolSnapshotForTests(undefined)
  setPointsUsageForTests(undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setDoubaoComposerPrefsForTests(undefined)
  setDoubaoPointsSnapshotForTests(undefined)
  setDoubaoCheckinSnapshotForTests(undefined)
  setDoubaoAcpPoolSnapshotForTests(undefined)
  setPointsUsageForTests(undefined)
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

describe('Phase 1: DSH 0.4 admission gate & extended settings persistence', () => {
  it('declares auth:"required" and enforces ctx.connection.admit when peer is not supplied', async () => {
    let registeredAuth: string | undefined
    let handler: ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void>) | undefined
    let allow = false
    const ctx = {
      webServer: {
        register(route: { auth?: string; handler: typeof handler }) {
          registeredAuth = route.auth
          handler = route.handler
          return () => {}
        },
      },
      get: (name: string) => name === 'connection'
        ? { admit: () => (allow ? { kind: 'allow' } : { kind: 'deny', status: 401 }) }
        : undefined,
    }
    registerDoubaoSaveRoute(ctx as never, { write: () => {}, read: () => ({ ok: true }) })
    expect(registeredAuth).toBe('required')

    const denied = makeRes()
    await handler!(makeReq('GET'), denied.res)
    expect(denied.state.status).toBe(401)
    expect(denied.state.body.error).toBe('host-admission-denied')

    // Pre-admitted peer from DSH 0.4 webServer bypasses fallback admit check.
    const admittedByWebServer = makeRes()
    await handler!(makeReq('GET'), admittedByWebServer.res, { id: 'peer-1' })
    expect(admittedByWebServer.state.status).toBe(200)

    allow = true
    const allowed = makeRes()
    await handler!(makeReq('GET'), allowed.res)
    expect(allowed.state.status).toBe(200)
  })

  it('persists and validates showNonDoubaoTrigger, lowPointsThresholdPercent, enabledSkillGroups, acpDefaultMode', async () => {
    const file = join(tempDir, 'settings.json')
    const defaults = withStoredSettings({}, file)
    expect(showNonDoubaoTriggerOf(defaults)).toBe(false)
    expect(lowPointsThresholdOf(defaults)).toBe(10)
    expect(enabledSkillGroupsOf(defaults)).toEqual(['creative', 'mediakit', 'office'])
    expect(acpDefaultModeOf(defaults)).toBe('default')

    let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    registerDoubaoSaveRoute({
      webServer: { register(r) { handler = r.handler as typeof handler; return () => {} } },
    }, {
      write: (field, value) => writeStoredSetting(field, value, file),
      read: () => readStoredSettings(file),
    })

    const r1 = makeRes()
    await handler!(makeReq('POST', { field: 'showNonDoubaoTrigger', value: true }), r1.res)
    expect(r1.state.status).toBe(200)

    const r2 = makeRes()
    await handler!(makeReq('POST', { field: 'lowPointsThresholdPercent', value: 15 }), r2.res)
    expect(r2.state.status).toBe(200)

    const r3 = makeRes()
    await handler!(makeReq('POST', { field: 'enabledSkillGroups', value: ['creative', 'lark'] }), r3.res)
    expect(r3.state.status).toBe(200)

    const r4 = makeRes()
    await handler!(makeReq('POST', { field: 'acpDefaultMode', value: 'plan' }), r4.res)
    expect(r4.state.status).toBe(200)

    // Invalid bounds/values rejected cleanly with 400.
    const badThreshold = makeRes()
    await handler!(makeReq('POST', { field: 'lowPointsThresholdPercent', value: 99 }), badThreshold.res)
    expect(badThreshold.state.status).toBe(400)

    const badSkill = makeRes()
    await handler!(makeReq('POST', { field: 'enabledSkillGroups', value: ['bogus'] }), badSkill.res)
    expect(badSkill.state.status).toBe(400)

    const badMode = makeRes()
    await handler!(makeReq('POST', { field: 'acpDefaultMode', value: 'yolo' }), badMode.res)
    expect(badMode.state.status).toBe(400)

    const merged = withStoredSettings({}, file)
    expect(showNonDoubaoTriggerOf(merged)).toBe(true)
    expect(lowPointsThresholdOf(merged)).toBe(15)
    expect(enabledSkillGroupsOf(merged)).toEqual(['creative', 'lark'])
    expect(acpDefaultModeOf(merged)).toBe('plan')
  })
})

describe('Phase 1: persistent PointsUsageLedger & ACP pool route', () => {
  it('persists entries to disk, reloads them across restarts, computes today totals, and clears on reset', async () => {
    const file = join(tempDir, 'points-ledger.json')
    const now = Date.now()
    const readings = [500, 495, 495, 491]
    const ledger1 = new PointsUsageLedger(async () => readings.shift(), { storagePath: file, now: () => now })
    await ledger1.begin({ model: 'm1', modelName: 'Model 1' }).complete({ inputTokens: 100, outputTokens: 50, durationMs: 2_000 })
    await ledger1.begin({ model: 'm2', modelName: 'Model 2' }).complete({ inputTokens: 200, outputTokens: 60, durationMs: 3_000 })

    // Simulate process restart by creating a new ledger pointing at the same file.
    const ledger2 = new PointsUsageLedger(async () => undefined, { storagePath: file, now: () => now })
    const v = ledger2.view(now)
    expect(v.totalCalls).toBe(2)
    expect(v.totalMeasuredPoints).toBe(9)
    expect(v.todayCalls).toBe(2)
    expect(v.todayMeasuredPoints).toBe(9)

    ledger2.clear()
    const ledger3 = new PointsUsageLedger(async () => undefined, { storagePath: file, now: () => now })
    expect(ledger3.view(now).totalCalls).toBe(0)
  })

  it('serves live ACP pool status and write-guarded reset via registerDoubaoAcpPoolRoute', async () => {
    let routePath: string | undefined
    let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    let active = 2
    registerDoubaoAcpPoolRoute({
      webServer: {
        register(r) {
          routePath = r.path
          handler = r.handler as typeof handler
          return () => {}
        },
      },
    }, {
      read: () => ({ ok: true, activeCount: active, busyCount: 0, maxSessions: 3, idleTtlMs: 1_200_000, sessions: [], availableCommands: [] }),
      reset: () => {
        active = 0
        return { ok: true, activeCount: 0, busyCount: 0, maxSessions: 3, idleTtlMs: 1_200_000, sessions: [], availableCommands: [] }
      },
    })
    expect(routePath).toBe(DOUBAO_ACP_POOL_PATH)

    const getRes = makeRes()
    await handler!(makeReq('GET'), getRes.res)
    expect(getRes.state.status).toBe(200)
    expect(getRes.state.body.activeCount).toBe(2)

    const noHeader = makeRes()
    await handler!(makeReq('POST', { action: 'reset' }, false), noHeader.res)
    expect(noHeader.state.status).toBe(403)

    const postRes = makeRes()
    await handler!(makeReq('POST', { action: 'reset', force: true }), postRes.res)
    expect(postRes.state.status).toBe(200)
    expect(postRes.state.body.activeCount).toBe(0)
  })
})

describe('Phase 1: settings.section.icon, Dialog Mini-Card v2, and 4-Tab Settings', () => {
  it('registers custom DoubaoNavIcon on settings.section.icon matching settings.section id', () => {
    const registrations: Array<{ options: Record<string, unknown>; component: unknown }> = []
    const fakeCtx = {
      effect: (fn: () => unknown) => fn(),
      get: () => undefined,
      locale: { register: () => () => {}, bind: () => tZh },
      slots: {
        inject: (_name: string, fn: () => unknown) => { fn(); return () => {} },
        register: (options: Record<string, unknown>, component: unknown) => {
          registrations.push({ options, component })
          return () => {}
        },
      },
    }
    apply(fakeCtx as never)
    const iconReg = registrations.find((r) => r.options.name === 'settings.section.icon')
    expect(iconReg).toBeDefined()
    expect(iconReg?.options.id).toBe('dsh-connect-doubao')
    expect(iconReg?.component).toBe(DoubaoNavIcon)

    const iconTree = inspectTree(DoubaoNavIcon({ size: 18, active: true }))
    const svg = iconTree.elements.find((e) => e.type === 'svg')
    expect(svg?.props.width).toBe(18)
    expect(svg?.props.height).toBe(18)
  })

  it('hides non-Doubao mini trigger by default and shows icon-only skills trigger when opted in', () => {
    const hiddenTree = inspectTree(DoubaoComposerPointsControl({
      sessionId: 's-non-db',
      useProjection: () => ({ next: { provider: 'deepseek', model: 'deepseek-chat' } }),
      t: tZh,
    }))
    expect(hiddenTree.elements).toEqual([])

    setDoubaoComposerPrefsForTests({ showNonDoubaoTrigger: true })
    resetHooks()
    const renderMini = () => {
      stateCursor = 0
      return inspectTree(DoubaoComposerPointsControl({
        sessionId: 's-non-db',
        useProjection: () => ({ next: { provider: 'deepseek', model: 'deepseek-chat' } }),
        t: tZh,
      }))
    }
    const closed = renderMini()
    const btn = closed.elements.find((e) => String(e.props.className ?? '').includes('dbq-mini-skill-trigger'))
    expect(btn).toBeDefined()
    ;(btn!.props.onClick as () => void)()

    // Opening from a non-Doubao session jumps straight to the Upstream Capabilities tab!
    const opened = renderMini()
    const joined = opened.texts.join(' ')
    expect(joined).toContain('Seedream 生图')
    expect(joined).toContain('Seedance 2.5 视频')
    expect(joined).toContain('SeedMusic 音乐')
  })

  it('supports in-card check-in CTA, Pin toggle, and Option A prompt template insertion', async () => {
    setDoubaoPointsSnapshotForTests({
      ok: true,
      profile: 'p',
      plan: '标准套餐',
      exhausted: false,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
      available: 1200,
      remainingPoints: 1200,
      fetchedAt: Date.now(),
      error: null,
    })
    setDoubaoCheckinSnapshotForTests({
      ok: true,
      state: 'unsigned',
      date: '2026-12-30',
      continuousDays: 2,
      totalDays: 10,
      rewardAmount: 200,
      claimableCount: 0,
      totalEarned: 2000,
      reason: null,
      detail: null,
    })
    setDoubaoAcpPoolSnapshotForTests({
      ok: true,
      activeCount: 1,
      busyCount: 0,
      maxSessions: 3,
      idleTtlMs: 1_200_000,
      sessions: [{ key: 'sk:1', modelId: 'seed-2-2-preview', effort: 'high', busy: false, idleMs: 12_000, hasCloudId: true }],
    })

    const renderCtrl = () => {
      stateCursor = 0
      return inspectTree(DoubaoComposerPointsControl({
        sessionId: 's-db',
        useProjection: () => ({ next: { provider: 'doubao', model: 'seed-2-2-preview' } }),
        t: tZh,
      }))
    }
    const closed = renderCtrl()
    expect(closed.elements.some((e) => e.props.className === 'dbq-unsigned-pip')).toBe(true)
    const trigger = closed.elements.find((e) => String(e.props.className ?? '').includes('dbq-points-trigger'))!
    ;(trigger.props.onClick as () => void)()

    const opened = renderCtrl()
    const pinBtn = opened.elements.find((e) => e.type === 'button' && String(e.props['aria-label'] ?? '').includes('钉住'))
    expect(pinBtn?.props['aria-pressed']).toBe(false)
    ;(pinBtn!.props.onClick as () => void)()
    const pinned = renderCtrl()
    const pinAfter = pinned.elements.find((e) => e.type === 'button' && String(e.props['aria-label'] ?? '').includes('取消钉住'))
    expect(pinAfter?.props['aria-pressed']).toBe(true)

    const fetchMock = vi.fn(async (url: string) => {
      if (String(url) === DOUBAO_CHECKIN_PATH) {
        return new Response(JSON.stringify({ ok: true, alreadySigned: false, rewardAmount: 200, continuousDays: 3, date: '2026-12-30', reason: null, detail: null }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, available: 1400, windows: { package: null, fiveHour: null, weekly: null, incentive: [] }, fetchedAt: Date.now(), error: null, profile: '', plan: '标准套餐', exhausted: false }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const checkinBtn = pinned.elements.find((e) => e.type === 'button' && String(e.props.className ?? '').includes('dbq-mini-cta'))
    expect(checkinBtn).toBeDefined()
    ;(checkinBtn!.props.onClick as () => void)()
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchMock.mock.calls.some(([u, init]) => String(u) === DOUBAO_CHECKIN_PATH && (init as RequestInit)?.method === 'POST')).toBe(true)

    let dispatchedInput = false
    const fakeTextarea = {
      value: '',
      closest: () => null,
      getBoundingClientRect: () => ({ top: 600, width: 500, height: 60 }),
      dispatchEvent: (ev: Event) => { if (ev.type === 'input') dispatchedInput = true; return true },
      focus: () => {},
      setSelectionRange: () => {},
    }
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => sel.startsWith('textarea') ? [fakeTextarea] : [],
    })
    const insertRes = await insertPromptIntoComposer('请使用 Seedance 2.5 生成视频')
    expect(insertRes).toBe('inserted')
    expect(fakeTextarea.value).toContain('Seedance 2.5')
    expect(dispatchedInput).toBe(true)
  })

  it('classifies model vendors and switches cleanly across the 4 Settings tabs', () => {
    expect(classifyModelVendor({ id: 'seed-2-2-preview', name: '豆包 2.2 Turbo' })).toBe('doubao')
    expect(classifyModelVendor({ id: 'person-deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash' })).toBe('deepseek')
    expect(classifyModelVendor({ id: 'person-kimi-k3-2-flash', name: 'Kimi K3.2 Flash' })).toBe('kimi')
    expect(classifyModelVendor({ id: 'person-qwen4-max', name: 'Qwen 4 Max' })).toBe('qwen')
    expect(classifyModelVendor({ id: 'person-glm-5-4', name: 'GLM 5.4' })).toBe('glm')
    expect(classifyModelVendor({ id: 'image-gen', name: '豆包 生图（Seedream 5.5）' })).toBe('image')
    expect(classifyModelVendor({ id: 'person-step-5', name: 'Step 5' })).toBe('other')

    const renderCard = () => {
      stateCursor = 0
      return inspectTree(DoubaoQuotaCard({ t: tZh }))
    }
    const overview = renderCard()
    expect(overview.texts.join(' ')).toContain('概览与额度')
    expect(overview.texts.join(' ')).toContain('模型与倍率')
    expect(overview.texts.join(' ')).toContain('能力与偏好')
    expect(overview.texts.join(' ')).toContain('登录与运维')

    const capTab = overview.elements.find((e) => e.type === 'button' && e.props.role === 'tab' && inspectTree(e.props.children).texts.join('').includes('能力与偏好'))!
    ;(capTab.props.onClick as () => void)()
    const capView = renderCard()
    const capText = capView.texts.join(' ')
    expect(capText).toContain('上游官方在线技能分组')
    expect(capText).toContain('视觉与影音创作')
    expect(capText).toContain('飞书 / Lark 办公协作套件')
    expect(capText).toContain('在非豆包模型会话显示迷你豆包技能入口')
    expect(capText).toContain('低积分预警阈值')
  })
})
