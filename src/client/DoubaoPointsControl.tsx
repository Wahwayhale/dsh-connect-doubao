/**
 * Composer points-balance pill & 3-tab floating mini-card (`conversation.input.right`).
 *
 * Placement & progressive disclosure:
 *  - L1 Trigger Pill (`conversation.input.right`): shows Doubao remaining points
 *    with a live ACP warm-pool status dot and subtle unsigned check-in pip.
 *    Hidden completely on non-Doubao models by default (`showNonDoubaoTrigger: false`),
 *    with an opt-in 28x28 mini icon trigger for quick skill templates.
 *  - L2 Floating Mini-Card Popover (portal to `document.body`, right-aligned 8px
 *    above the pill): fixed compact Hero strip with dual-segment bar & contextual
 *    in-card check-in CTA, Pin toggle, and 3 clean tabs:
 *      1) Quota & per-call points consumption ledger (default)
 *      2) Upstream quick-capability templates (Option A: inserts structured prompt
 *         templates into the composer — zero accidental credit spend)
 *      3) Live ACP warm pool & connection status monitor
 *
 * @module dsh-connect-doubao/client-points-control
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import {
  DOUBAO_ACP_POOL_PATH,
  DOUBAO_CHECKIN_PATH,
  DOUBAO_CLI_PATH,
  DOUBAO_CLOUD_SESSIONS_PATH,
  DOUBAO_POINTS_USAGE_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  formatContextWindow,
  lowPointsThresholdOf,
  showNonDoubaoTriggerOf,
  type AcpPoolStatusView,
  type CloudSessionEntry,
  type CloudSessionExportView,
  type CloudSessionsListView,
  type DoubaoCheckinView,
  type DoubaoCliView,
  type DoubaoQuotaView,
  type DoubaoQuotaWindowView,
  type DoubaoSignedInView,
  type PointsUsageView,
} from './contract.ts'
import type { Translate } from './locales.ts'
import {
  findCatalogModelEntry,
  isDoubaoProviderId,
  useDoubaoCatalog,
  useObservedTriggerModel,
} from './DoubaoCatalogStore.ts'
import {
  ensureDoubaoStyles,
  triggerRateText,
  type ComposerRightSlotProps,
} from './DoubaoRateControls.tsx'
import { insertPromptIntoComposer } from './composer-insert.ts'
import {
  ChartVisIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DocOfficeIcon,
  DoubaoBrandIcon,
  GiftCheckinIcon,
  ImageGenIcon,
  MusicGenIcon,
  PinIcon,
  SparkPointsIcon,
  VideoGenIcon,
  WandMediaIcon,
  ZapBoltIcon,
} from './icons.tsx'

export type { ComposerRightSlotProps }

const MIN_POINTS_CLIENT_GAP_MS = 4 * 60_000
const AUTO_REFRESH_INTERVAL_MS = 5 * 60_000
const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

type MiniTab = 'quota' | 'skills' | 'status'

/* ------------------------------------------------------------------ *
 * Shared points store
 * ------------------------------------------------------------------ */

const pointsListeners = new Set<() => void>()
let pointsSnapshot: DoubaoQuotaView | undefined
let pointsInflight: Promise<void> | undefined
let pointsLastFetchedAt = 0

function emitPoints(): void {
  for (const l of pointsListeners) l()
}

function subscribePoints(listener: () => void): () => void {
  pointsListeners.add(listener)
  return () => { pointsListeners.delete(listener) }
}

function getPointsSnapshot(): DoubaoQuotaView | undefined {
  return pointsSnapshot
}

/**
 * Load quota from the host route. `force=false` uses GET (host 5-minute cache);
 * `force=true` sends POST with the plugin write header for immediate refresh.
 * Never throws — failures leave the previous snapshot intact.
 */
export function refreshDoubaoPoints(force = false): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  if (!force && pointsSnapshot !== undefined && Date.now() - pointsLastFetchedAt < MIN_POINTS_CLIENT_GAP_MS) {
    return Promise.resolve()
  }
  if (pointsInflight !== undefined) return pointsInflight
  pointsInflight = (async () => {
    try {
      const init: RequestInit = force
        ? { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json', ...WRITE_HEADERS } }
        : { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } }
      const response = await fetch(DOUBAO_QUOTA_PATH, init)
      if (!response.ok) return
      const view = (await response.json()) as DoubaoQuotaView
      pointsSnapshot = view
      pointsLastFetchedAt = Date.now()
      emitPoints()
    } catch {
      /* Keep previous snapshot on network failure. */
    } finally {
      pointsInflight = undefined
    }
  })()
  return pointsInflight
}

export function useDoubaoPoints(): DoubaoQuotaView | undefined {
  return useSyncExternalStore(subscribePoints, getPointsSnapshot, getPointsSnapshot)
}

export function setDoubaoPointsSnapshotForTests(view: DoubaoQuotaView | undefined): void {
  pointsSnapshot = view
  pointsInflight = undefined
  pointsLastFetchedAt = 0
}

/* ------------------------------------------------------------------ *
 * Points-consumption ledger store (local route — free to poll)
 * ------------------------------------------------------------------ */

const usageListeners = new Set<() => void>()
let usageSnapshot: PointsUsageView | undefined
let usageInflight: Promise<void> | undefined

function emitUsage(): void {
  for (const l of usageListeners) l()
}

function subscribeUsage(listener: () => void): () => void {
  usageListeners.add(listener)
  return () => { usageListeners.delete(listener) }
}

function getUsageSnapshot(): PointsUsageView | undefined {
  return usageSnapshot
}

export function refreshPointsUsage(): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  if (usageInflight !== undefined) return usageInflight
  usageInflight = (async () => {
    try {
      const response = await fetch(DOUBAO_POINTS_USAGE_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return
      usageSnapshot = (await response.json()) as PointsUsageView
      emitUsage()
    } catch {
      /* Keep previous ledger view on transient failure. */
    } finally {
      usageInflight = undefined
    }
  })()
  return usageInflight
}

export function clearPointsUsage(): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  return (async () => {
    try {
      const response = await fetch(DOUBAO_POINTS_USAGE_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'reset' }),
      })
      if (response.ok) {
        usageSnapshot = (await response.json()) as PointsUsageView
      } else {
        usageSnapshot = { ok: true, updatedAt: Date.now(), totalCalls: 0, measuredCount: 0, totalMeasuredPoints: 0, byModel: [], entries: [] }
      }
      emitUsage()
    } catch {
      /* Ignore reset failure. */
    }
  })()
}

export function usePointsUsage(): PointsUsageView | undefined {
  return useSyncExternalStore(subscribeUsage, getUsageSnapshot, getUsageSnapshot)
}

export function setPointsUsageForTests(view: PointsUsageView | undefined): void {
  usageSnapshot = view
  usageInflight = undefined
}

/* ------------------------------------------------------------------ *
 * Shared preferences, check-in & ACP pool stores (lightweight, lazy)
 * ------------------------------------------------------------------ */

export interface DoubaoComposerPrefs {
  showNonDoubaoTrigger: boolean
  lowPointsThresholdPercent: number
}

const DEFAULT_PREFS: DoubaoComposerPrefs = {
  showNonDoubaoTrigger: false,
  lowPointsThresholdPercent: 10,
}

const prefsListeners = new Set<() => void>()
let prefsSnapshot: DoubaoComposerPrefs = DEFAULT_PREFS
let prefsLastFetchedAt = 0
let prefsInflight: Promise<void> | undefined

function emitPrefs(): void {
  for (const l of prefsListeners) l()
}

export function setDoubaoComposerPrefs(raw: unknown): void {
  const next: DoubaoComposerPrefs = {
    showNonDoubaoTrigger: showNonDoubaoTriggerOf(raw),
    lowPointsThresholdPercent: lowPointsThresholdOf(raw),
  }
  if (
    next.showNonDoubaoTrigger === prefsSnapshot.showNonDoubaoTrigger
    && next.lowPointsThresholdPercent === prefsSnapshot.lowPointsThresholdPercent
  ) {
    return
  }
  prefsSnapshot = next
  emitPrefs()
}

export function refreshDoubaoComposerPrefs(force = false): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  if (!force && Date.now() - prefsLastFetchedAt < 60_000) return Promise.resolve()
  if (prefsInflight !== undefined) return prefsInflight
  prefsInflight = (async () => {
    try {
      const response = await fetch(DOUBAO_SAVE_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return
      const body = (await response.json()) as { value?: unknown }
      prefsLastFetchedAt = Date.now()
      setDoubaoComposerPrefs(body.value)
    } catch {
      /* Keep current defaults on transient error. */
    } finally {
      prefsInflight = undefined
    }
  })()
  return prefsInflight
}

function useDoubaoComposerPrefs(): DoubaoComposerPrefs {
  return useSyncExternalStore(
    (l) => { prefsListeners.add(l); return () => { prefsListeners.delete(l) } },
    () => prefsSnapshot,
    () => prefsSnapshot,
  )
}

export function setDoubaoComposerPrefsForTests(next: Partial<DoubaoComposerPrefs> | undefined): void {
  prefsSnapshot = next === undefined ? DEFAULT_PREFS : { ...DEFAULT_PREFS, ...next }
  prefsLastFetchedAt = 0
  prefsInflight = undefined
  emitPrefs()
}

const checkinListeners = new Set<() => void>()
let checkinSnapshot: DoubaoCheckinView | undefined
let checkinLastFetchedAt = 0
let checkinInflight: Promise<void> | undefined

function emitCheckin(): void {
  for (const l of checkinListeners) l()
}

export function refreshMiniCheckin(force = false): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  if (!force && checkinSnapshot !== undefined && Date.now() - checkinLastFetchedAt < 5 * 60_000) {
    return Promise.resolve()
  }
  if (checkinInflight !== undefined) return checkinInflight
  checkinInflight = (async () => {
    try {
      const url = force ? `${DOUBAO_CHECKIN_PATH}?force=1` : DOUBAO_CHECKIN_PATH
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return
      const data = (await response.json()) as DoubaoCheckinView
      if (typeof data.state !== 'string') return
      checkinSnapshot = data
      checkinLastFetchedAt = Date.now()
      emitCheckin()
    } catch {
      /* Best effort. */
    } finally {
      checkinInflight = undefined
    }
  })()
  return checkinInflight
}

export async function runMiniCheckin(): Promise<DoubaoSignedInView | undefined> {
  if (typeof fetch !== 'function') return undefined
  try {
    const response = await fetch(DOUBAO_CHECKIN_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
      body: JSON.stringify({ action: 'signin' }),
    })
    if (!response.ok) return undefined
    const outcome = (await response.json()) as DoubaoSignedInView
    if (outcome.view !== undefined) {
      checkinSnapshot = outcome.view
      checkinLastFetchedAt = Date.now()
      emitCheckin()
    } else if (outcome.ok) {
      void refreshMiniCheckin(true)
    }
    if (outcome.ok) void refreshDoubaoPoints(true)
    return outcome
  } catch {
    return undefined
  }
}

function useMiniCheckin(): DoubaoCheckinView | undefined {
  return useSyncExternalStore(
    (l) => { checkinListeners.add(l); return () => { checkinListeners.delete(l) } },
    () => checkinSnapshot,
    () => checkinSnapshot,
  )
}

export function setDoubaoCheckinSnapshotForTests(view: DoubaoCheckinView | undefined): void {
  checkinSnapshot = view
  checkinLastFetchedAt = 0
  checkinInflight = undefined
}

const poolListeners = new Set<() => void>()
let poolSnapshot: AcpPoolStatusView | undefined
let poolInflight: Promise<void> | undefined

function emitPool(): void {
  for (const l of poolListeners) l()
}

export function refreshMiniAcpPool(): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  if (poolInflight !== undefined) return poolInflight
  poolInflight = (async () => {
    try {
      const response = await fetch(DOUBAO_ACP_POOL_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return
      const data = (await response.json()) as AcpPoolStatusView
      if (typeof data.activeCount !== 'number') return
      poolSnapshot = data
      emitPool()
    } catch {
      /* Older host without route. */
    } finally {
      poolInflight = undefined
    }
  })()
  return poolInflight
}

export async function resetMiniAcpPool(forceAll = false): Promise<void> {
  if (typeof fetch !== 'function') return
  try {
    const response = await fetch(DOUBAO_ACP_POOL_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
      body: JSON.stringify({ action: 'reset', force: forceAll }),
    })
    if (!response.ok) return
    const data = (await response.json()) as AcpPoolStatusView
    if (typeof data.activeCount === 'number') {
      poolSnapshot = data
      emitPool()
    }
  } catch {
    /* Best effort. */
  }
}

function useMiniAcpPool(): AcpPoolStatusView | undefined {
  return useSyncExternalStore(
    (l) => { poolListeners.add(l); return () => { poolListeners.delete(l) } },
    () => poolSnapshot,
    () => poolSnapshot,
  )
}

export function setDoubaoAcpPoolSnapshotForTests(view: AcpPoolStatusView | undefined): void {
  poolSnapshot = view
  poolInflight = undefined
}

/* ------------------------------------------------------------------ *
 * Pure helpers (unit-testable)
 * ------------------------------------------------------------------ */

export function formatPointsNumber(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

/** Remaining points of one window (`total - used`), or null when amounts are absent. */
export function pointsWindowRemaining(w: DoubaoQuotaWindowView | null | undefined): number | null {
  if (w === null || w === undefined) return null
  if (w.totalAmount === null || w.totalAmount === undefined) return null
  return Math.max(0, w.totalAmount - (w.usedAmount ?? 0))
}

/** Headline remaining points from `available`, falling back to summing windows. */
export function computePointsBalance(view: DoubaoQuotaView | undefined): number | null {
  if (view === undefined || view === null || view.ok !== true) {
    if (view !== undefined && view !== null && typeof view.available === 'number') return Math.max(0, view.available)
    return null
  }
  if (typeof view.remainingPoints === 'number' && Number.isFinite(view.remainingPoints)) {
    return Math.max(0, view.remainingPoints)
  }
  if (typeof view.available === 'number' && Number.isFinite(view.available)) return Math.max(0, view.available)
  let sum = 0
  let saw = false
  const add = (w: DoubaoQuotaWindowView | null | undefined): void => {
    const r = pointsWindowRemaining(w)
    if (r !== null) { sum += r; saw = true }
  }
  add(view.windows?.package)
  add(view.windows?.fiveHour)
  add(view.windows?.weekly)
  for (const w of view.windows?.incentive ?? []) add(w)
  return saw ? sum : null
}

interface PopoverCoords {
  bottom: number
  right: number
}

function computePopoverCoords(anchor: HTMLElement | null): PopoverCoords {
  if (anchor === null || typeof window === 'undefined') return { bottom: 64, right: 16 }
  const rect = anchor.getBoundingClientRect()
  const rawRight = Math.round(window.innerWidth - rect.right)
  const maxRight = Math.max(12, window.innerWidth - 388)
  const right = Math.max(12, Math.min(maxRight, rawRight))
  const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8))
  return { bottom, right }
}

function describeWindowTime(
  w: DoubaoQuotaWindowView,
  t: Translate,
  now: number,
): string {
  if (w.startsOnUse && w.resetsInMs === null) return t('quota.startsOnUse')
  const ms = w.resetsInMs !== null && w.resetsInMs !== undefined
    ? Math.max(0, w.resetsInMs)
    : (w.resetsAt !== null && w.resetsAt > 0 ? Math.max(0, w.resetsAt - now) : null)
  if (ms === null) return t('quota.resetUnknown')
  const totalMin = Math.floor(ms / 60_000)
  const d = Math.floor(totalMin / 1440)
  const h = Math.floor((totalMin % 1440) / 60)
  const m = totalMin % 60
  const span = d >= 1
    ? t('points.daysHours', { d, h })
    : h >= 1
      ? t('points.hoursMinutes', { h, m })
      : t('points.minutesOnly', { m: Math.max(1, m) })
  return t('quota.expiresIn', { time: span })
}

function formatIdleShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m`
}

/** Structured prompt templates inserted into the composer on click (Option A). */
export interface QuickSkillCardDef {
  id: string
  titleKey: Parameters<Translate>[0]
  descKey: Parameters<Translate>[0]
  templateZh: string
  templateEn: string
  icon: ReactElement
}

const QUICK_SKILL_CARDS: readonly QuickSkillCardDef[] = [
  {
    id: 'seedream',
    titleKey: 'mini.skillSeedream',
    descKey: 'mini.skillSeedreamDesc',
    templateZh: '请使用豆包 Seedream 生图能力生成高清图片（支持直接粘贴/拖入最多 10 张参考图进行图生图或融合）：\n- 画面主体/修改说明：\n- 风格与光影：\n- 画面比例：16:9（图生图默认保持原图比例）',
    templateEn: 'Generate a clean high-resolution image with Doubao Seedream (attach up to 10 reference images for image-to-image editing/fusion):\n- Subject / edit instructions: \n- Style & lighting: \n- Aspect ratio: 16:9 (keep original ratio for edits)',
    icon: <ImageGenIcon size={15} />,
  },
  {
    id: 'seedance',
    titleKey: 'mini.skillSeedance',
    descKey: 'mini.skillSeedanceDesc',
    templateZh: '请使用 Seedance 2.5（seedance-25）技能生成一段视频：\n- 场景与主体：\n- 镜头运动：\n- 时长与氛围：10秒，电影感',
    templateEn: 'Generate a video using Seedance 2.5 (seedance-25):\n- Scene & subject: \n- Camera motion: \n- Duration & mood: 10s, cinematic',
    icon: <VideoGenIcon size={15} />,
  },
  {
    id: 'seedmusic',
    titleKey: 'mini.skillSeedMusic',
    descKey: 'mini.skillSeedMusicDesc',
    templateZh: '请使用 SeedMusic 1.0（seed-music-doubao）创作一首音乐：\n- 曲风与情绪：\n- 人声/纯音乐：\n- 主题或歌词要点：',
    templateEn: 'Create music using SeedMusic 1.0 (seed-music-doubao):\n- Genre & mood: \n- Vocal / instrumental: \n- Theme or lyrics: ',
    icon: <MusicGenIcon size={15} />,
  },
  {
    id: 'visualize',
    titleKey: 'mini.skillVisualize',
    descKey: 'mini.skillVisualizeDesc',
    templateZh: '请使用豆包可视化技能（doubao-visualization）生成一份交互式 ECharts / HTML / SVG 图表：\n- 可视化主题：\n- 核心数据或流程节点：',
    templateEn: 'Create an interactive ECharts / HTML / SVG visualization (doubao-visualization):\n- Topic: \n- Key data or flow nodes: ',
    icon: <ChartVisIcon size={15} />,
  },
  {
    id: 'mediakit',
    titleKey: 'mini.skillMediaKit',
    descKey: 'mini.skillMediaKitDesc',
    templateZh: '请使用 AI MediaKit 处理以下媒体素材（去背景 / 字幕 / 画质增强 / OCR）：\n- 处理目标：\n- 素材路径或附件说明：',
    templateEn: 'Process media with AI MediaKit (bg-removal / subtitles / enhance / OCR):\n- Goal: \n- Asset path or attachment: ',
    icon: <WandMediaIcon size={15} />,
  },
  {
    id: 'office',
    titleKey: 'mini.skillOffice',
    descKey: 'mini.skillOfficeDesc',
    templateZh: '请使用豆包办公文档技能（PPT / Word / PDF / 表格）生成交付文档：\n- 文档类型：PPT\n- 主题与受众：\n- 核心大纲：',
    templateEn: 'Generate a polished office deliverable (PPT / Word / PDF / Sheet):\n- Format: PPT\n- Topic & audience: \n- Outline: ',
    icon: <DocOfficeIcon size={15} />,
  },
]

function PointsWindowRow({
  label,
  window: w,
  t,
  now,
}: {
  label: string
  window: DoubaoQuotaWindowView
  t: Translate
  now: number
}) {
  const left = pointsWindowRemaining(w)
  const total = w.totalAmount
  const remainPct = Math.max(0, Math.min(100, Math.round(w.remainingPercent)))
  const tone = remainPct <= 0 ? ' dbq-full' : remainPct <= 20 ? ' dbq-warn' : ''
  return (
    <div className="dbq-points-row" data-window={label}>
      <div className="dbq-points-row-head">
        <span className="dbq-points-row-label">{label}</span>
        <span className="dbq-points-row-figure">
          {left !== null && total !== null && total !== undefined
            ? t('points.leftOfTotal', { left: formatPointsNumber(left), total: formatPointsNumber(total) })
            : t('points.leftPercent', { percent: remainPct })}
        </span>
      </div>
      <div className="dbq-bar dbq-bar-thin" role="progressbar" aria-valuenow={remainPct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className={`dbq-fill${tone}`} style={{ width: `${remainPct}%` }} />
      </div>
      <div className="dbq-points-row-foot">
        <span className="dbq-points-row-meta">
          {total !== null && total !== undefined
            ? t('points.usedOfTotal', {
                used: formatPointsNumber(w.usedAmount ?? Math.max(0, total - (left ?? 0))),
                total: formatPointsNumber(total),
              })
            : t('points.leftPercent', { percent: remainPct })}
        </span>
        <span className="dbq-points-row-meta">{describeWindowTime(w, t, now)}</span>
      </div>
    </div>
  )
}

/**
 * Points-balance & upstream capability control placed in `conversation.input.right`.
 */
export function DoubaoComposerPointsControl({
  sessionId,
  useProjection,
  t,
}: ComposerRightSlotProps) {
  const projected = useProjection?.('modelSelection')
  const observed = useObservedTriggerModel(sessionId)
  const selection = projected?.next ?? projected?.lastUsed ?? observed
  const isDoubao = isDoubaoProviderId(selection?.provider)

  const catalog = useDoubaoCatalog()
  const quota = useDoubaoPoints()
  const usage = usePointsUsage()
  const prefs = useDoubaoComposerPrefs()
  const checkin = useMiniCheckin()
  const pool = useMiniAcpPool()

  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [activeTab, setActiveTab] = useState<MiniTab>('quota')
  const [refreshing, setRefreshing] = useState(false)
  const [usageOpen, setUsageOpen] = useState(true)
  const [clearing, setClearing] = useState(false)
  const [checkingIn, setCheckingIn] = useState(false)
  const [resettingPool, setResettingPool] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [cliStatus, setCliStatus] = useState<DoubaoCliView | undefined>(undefined)
  const [cloudSessions, setCloudSessions] = useState<CloudSessionEntry[] | undefined>(undefined)
  const [cloudBusyId, setCloudBusyId] = useState<string | null>(null)
  const [coords, setCoords] = useState<PopoverCoords>({ bottom: 64, right: 16 })
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    ensureDoubaoStyles()
    void refreshDoubaoComposerPrefs(false)
    if (!isDoubao) return
    void refreshDoubaoPoints(false)
    void refreshMiniCheckin(false)
    void refreshMiniAcpPool()
    const timer = setInterval(() => {
      void refreshDoubaoPoints(true)
    }, AUTO_REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isDoubao])

  // Poll local in-memory ledger & ACP pool every 5s only while the mini-card is open.
  useEffect(() => {
    if (!open || !isDoubao) return
    void refreshPointsUsage()
    void refreshMiniAcpPool()
    const timer = setInterval(() => {
      void refreshPointsUsage()
      void refreshMiniAcpPool()
    }, 5_000)
    return () => clearInterval(timer)
  }, [open, isDoubao])

  // Lazy-fetch CLI status & recent cloud sessions only when Tab 3 ("Pool & Status") opens.
  useEffect(() => {
    if (!open || activeTab !== 'status' || typeof fetch !== 'function') return
    void (async () => {
      try {
        const res = await fetch(DOUBAO_CLI_PATH, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } })
        if (res.ok) {
          const data = (await res.json()) as DoubaoCliView
          if (typeof data.loginPending === 'boolean') setCliStatus(data)
        }
      } catch {
        /* Best effort. */
      }
    })()
    void (async () => {
      try {
        const res = await fetch(`${DOUBAO_CLOUD_SESSIONS_PATH}?limit=5`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (res.ok) {
          const data = (await res.json()) as CloudSessionsListView
          if (data.ok && Array.isArray(data.sessions)) setCloudSessions(data.sessions)
        }
      } catch {
        /* Older host without /cloud-sessions route. */
      }
    })()
  }, [open, activeTab])

  useLayoutEffect(() => {
    if (!open) return
    setCoords(computePopoverCoords(rootRef.current))
    const reposition = (): void => setCoords(computePopoverCoords(rootRef.current))
    window.addEventListener('resize', reposition)
    return () => window.removeEventListener('resize', reposition)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: Event): void => {
      if (pinned) return
      const target = event.target as Node | null
      if (target === null) return
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setPinned(false)
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, pinned])

  // Default completely hidden on non-Doubao models unless user opted in.
  if (!isDoubao && !prefs.showNonDoubaoTrigger) return null

  const balance = computePointsBalance(quota)
  const mainWindow = quota?.windows?.package ?? quota?.windows?.incentive?.[0] ?? quota?.windows?.fiveHour ?? quota?.windows?.weekly ?? null
  const remainPct = mainWindow !== null && mainWindow !== undefined ? mainWindow.remainingPercent : null
  const lowThreshold = prefs.lowPointsThresholdPercent
  const isLow = balance !== null && (balance <= 0 || (remainPct !== null && remainPct <= lowThreshold) || quota?.exhausted === true)
  const isUnsigned = checkin?.state === 'unsigned'
  const isWarm = (pool?.activeCount ?? 0) > 0

  const pillText = quota === undefined
    ? t('points.pillLoading')
    : balance !== null
      ? t('points.pillValue', { value: formatPointsNumber(balance) })
      : t('points.pillUnknown')
  const ariaLabel = isDoubao
    ? t('points.pillAria', { value: balance !== null ? formatPointsNumber(balance) : '--' })
    : t('mini.nonDoubaoAria')

  const showBriefToast = (message: string): void => {
    setToast(message)
    setTimeout(() => {
      setToast((curr) => (curr === message ? null : curr))
    }, 2_600)
  }

  const onRefresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await Promise.all([refreshDoubaoPoints(true), refreshPointsUsage()])
    } finally {
      setRefreshing(false)
    }
  }

  const onClearUsage = async (): Promise<void> => {
    setClearing(true)
    try {
      await clearPointsUsage()
    } finally {
      setClearing(false)
    }
  }

  const onQuickCheckin = async (): Promise<void> => {
    setCheckingIn(true)
    try {
      const outcome = await runMiniCheckin()
      if (outcome?.ok) {
        showBriefToast(
          outcome.alreadySigned
            ? t('checkin.already')
            : t('checkin.success', { amount: outcome.rewardAmount }),
        )
      }
    } finally {
      setCheckingIn(false)
    }
  }

  const onInsertSkill = async (template: string): Promise<void> => {
    const result = await insertPromptIntoComposer(template, { anchorEl: rootRef.current })
    if (result === 'inserted') {
      showBriefToast(t('mini.skillInserted'))
      if (!pinned) {
        setTimeout(() => { setOpen(false) }, 260)
      }
    } else if (result === 'copied') {
      showBriefToast(t('mini.skillCopied'))
    } else {
      showBriefToast(t('mini.skillFailed'))
    }
  }

  const onResetPool = async (forceAll: boolean): Promise<void> => {
    setResettingPool(true)
    try {
      await resetMiniAcpPool(forceAll)
    } finally {
      setResettingPool(false)
    }
  }

  const onImportCloudSession = async (id: string): Promise<void> => {
    if (typeof fetch !== 'function') return
    setCloudBusyId(id)
    try {
      const res = await fetch(DOUBAO_CLOUD_SESSIONS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'export', sessionId: id }),
      })
      if (!res.ok) return
      const data = (await res.json()) as CloudSessionExportView
      if (data.ok && data.markdown) {
        const inserted = await insertPromptIntoComposer(data.markdown, { anchorEl: rootRef.current })
        showBriefToast(
          inserted === 'inserted'
            ? t('mini.skillInserted')
            : inserted === 'copied'
              ? t('mini.skillCopied')
              : t('mini.skillFailed'),
        )
        if (inserted === 'inserted' && !pinned) {
          setTimeout(() => { setOpen(false) }, 260)
        }
      }
    } catch {
      /* Ignore transient export failure. */
    } finally {
      setCloudBusyId(null)
    }
  }

  const onCopyCloudSessionId = async (id: string): Promise<void> => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id)
        showBriefToast(t('mini.cloudCopiedId'))
      }
    } catch {
      /* Clipboard unavailable. */
    }
  }

  const now = Date.now()
  const overallPct = remainPct !== null ? Math.max(0, Math.min(100, Math.round(remainPct))) : null
  const rows: Array<{ key: string; label: string; w: DoubaoQuotaWindowView }> = []
  if (quota?.windows?.package) rows.push({ key: 'package', label: t('quota.package'), w: quota.windows.package })
  if (quota?.windows?.fiveHour) rows.push({ key: 'fiveHour', label: t('quota.fiveHour'), w: quota.windows.fiveHour })
  if (quota?.windows?.weekly) rows.push({ key: 'weekly', label: t('quota.weekly'), w: quota.windows.weekly })
  ;(quota?.windows?.incentive ?? []).forEach((w, i) => {
    rows.push({ key: `incentive-${i}`, label: w.label ?? t('quota.incentive'), w })
  })

  // Dual-segment hero bar split when both package and incentive amounts exist.
  const pkgRem = pointsWindowRemaining(quota?.windows?.package) ?? 0
  const bonusRem = (quota?.windows?.incentive ?? []).reduce((sum, w) => sum + (pointsWindowRemaining(w) ?? 0), 0)
  const splitSum = pkgRem + bonusRem
  const hasDualSplit = pkgRem > 0 && bonusRem > 0 && splitSum > 0
  const pkgSharePct = hasDualSplit && overallPct !== null ? Math.round((pkgRem / splitSum) * overallPct) : (overallPct ?? 0)
  const bonusSharePct = hasDualSplit && overallPct !== null ? Math.max(2, overallPct - pkgSharePct) : 0

  const activeEntry = findCatalogModelEntry(catalog, selection?.model)
  const activeCtx = formatContextWindow(activeEntry?.contextWindow)
  const activeRateText = activeEntry?.rate != null ? triggerRateText(activeEntry.rate) : null
  const isZhLocale = t('points.popoverTitle') === '积分余额'

  const openToggle = (): void => {
    setOpen((was) => {
      const next = !was
      if (next && !isDoubao) setActiveTab('skills')
      return next
    })
  }

  const popover = open ? (
    <div
      ref={panelRef}
      className="dbq-rate-popover dbq-points-popover"
      role="dialog"
      aria-label={t('points.popoverTitle')}
      style={{ bottom: `${coords.bottom}px`, right: `${coords.right}px` }}
      onMouseDown={(event) => {
        if (event.target instanceof Element && event.target.closest('button') !== null) {
          event.preventDefault()
        }
      }}
    >
      {/* Fixed header */}
      <div className="dbq-rate-popover-head">
        <div className="dbq-mini-head-left">
          <DoubaoBrandIcon size={15} />
          <span className="dbq-rate-popover-title">{t('points.popoverTitle')}</span>
          {quota?.plan != null && quota.plan !== '' && (
            <span className="dbq-mini-plan-tag">{quota.plan}</span>
          )}
        </div>
        <div className="dbq-mini-head-actions">
          <button
            type="button"
            className="dbq-rate-popover-refresh"
            onClick={() => void onRefresh()}
            disabled={refreshing}
          >
            {refreshing ? t('picker.refreshing') : t('picker.refresh')}
          </button>
          <button
            type="button"
            className={`dbq-icon-btn${pinned ? ' dbq-pin-active' : ''}`}
            aria-pressed={pinned}
            aria-label={pinned ? t('mini.unpin') : t('mini.pin')}
            title={pinned ? t('mini.unpin') : t('mini.pin')}
            onClick={() => setPinned((p) => !p)}
          >
            <PinIcon size={13} filled={pinned} />
          </button>
        </div>
      </div>

      {/* Fixed compact Hero strip (only when on Doubao or quota already loaded) */}
      {(isDoubao || quota !== undefined) && (
        <div className="dbq-points-hero">
          <div className="dbq-points-hero-top">
            <div className="dbq-points-hero-left">
              <span className="dbq-points-hero-label">{t('points.availableTitle')}</span>
              <span className={`dbq-points-hero-figure${isLow ? ' dbq-points-low-text' : ''}`}>
                {balance !== null ? t('points.unitValue', { value: formatPointsNumber(balance) }) : t('points.pillUnknown')}
              </span>
            </div>
            {isUnsigned ? (
              <button
                type="button"
                className="dbq-mini-cta"
                onClick={() => void onQuickCheckin()}
                disabled={checkingIn}
              >
                <GiftCheckinIcon size={12} />
                <span>{checkingIn ? t('checkin.signing') : t('mini.checkinNow')}</span>
              </button>
            ) : checkin?.state === 'signed' && checkin.continuousDays !== null ? (
              <span className="dbq-mini-signed-badge">
                <CheckCircleIcon size={12} />
                <span>{t('mini.checkedInDays', { days: checkin.continuousDays })}</span>
              </span>
            ) : null}
          </div>

          {overallPct !== null && (
            <div className="dbq-bar dbq-bar-thin" role="progressbar" aria-valuenow={overallPct} aria-valuemin={0} aria-valuemax={100}>
              {hasDualSplit ? (
                <>
                  <div className="dbq-fill" style={{ width: `${pkgSharePct}%` }} />
                  <div className="dbq-fill-bonus" style={{ width: `${bonusSharePct}%` }} />
                </>
              ) : (
                <div className={`dbq-fill${overallPct <= lowThreshold ? ' dbq-full' : overallPct <= 20 ? ' dbq-warn' : ''}`} style={{ width: `${overallPct}%` }} />
              )}
            </div>
          )}

          <div className="dbq-points-hero-meta">
            <span>
              {quota?.plan ? t('points.planLabel', { plan: quota.plan }) : ''}
              {overallPct !== null ? `${quota?.plan ? ' · ' : ''}${t('points.leftPercent', { percent: overallPct })}` : ''}
            </span>
            {(usage?.todayCalls ?? 0) > 0 && (
              <span>
                {t('mini.todaySummary', {
                  count: usage?.todayCalls ?? 0,
                  points: formatPointsNumber(usage?.todayMeasuredPoints ?? 0),
                })}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 3-Tab Segmented Navigation */}
      <div className="dbq-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'quota'}
          className={`dbq-tab${activeTab === 'quota' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('quota')}
        >
          {t('mini.tabQuota')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'skills'}
          className={`dbq-tab${activeTab === 'skills' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('skills')}
        >
          {t('mini.tabSkills')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'status'}
          className={`dbq-tab${activeTab === 'status' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('status')}
        >
          {t('mini.tabStatus')}
        </button>
      </div>

      {toast !== null && (
        <div className="dbq-mini-toast" role="status">
          <CheckCircleIcon size={13} />
          <span>{toast}</span>
        </div>
      )}

      <div className="dbq-mini-body">
        {activeTab === 'quota' && (
          <>
            {rows.length === 0 ? (
              <div className="dbq-rate-popover-empty">{t('points.empty')}</div>
            ) : (
              <div className="dbq-points-list">
                {rows.map((r) => (
                  <PointsWindowRow key={r.key} label={r.label} window={r.w} t={t} now={now} />
                ))}
              </div>
            )}

            {(quota?.balanceUsage?.length ?? 0) > 0 && (
              <div className="dbq-balance-split" aria-label={t('mini.balanceSplit')}>
                {(quota?.balanceUsage ?? []).map((b, idx) => (
                  <span key={`${b.title}-${idx}`} className="dbq-balance-pill">
                    <span>{b.title}</span>
                    {b.usedAmount !== undefined && b.totalAmount !== undefined && (
                      <span>{`${formatPointsNumber(Math.max(0, b.totalAmount - b.usedAmount))}/${formatPointsNumber(b.totalAmount)}`}</span>
                    )}
                  </span>
                ))}
              </div>
            )}

            {/* Per-model-call points consumption: collapsible + vertically scrollable */}
            <div className="dbq-points-usage-section">
              <button
                type="button"
                className="dbq-points-usage-head"
                aria-expanded={usageOpen}
                onClick={() => setUsageOpen((was) => !was)}
              >
                <span className="dbq-points-usage-head-left">
                  <span className="dbq-points-usage-caret" aria-hidden="true">
                    {usageOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                  </span>
                  <span>{t('points.usageTitle')}</span>
                </span>
                <span className="dbq-points-usage-summary">
                  {t('points.usageSummary', {
                    count: usage?.totalCalls ?? 0,
                    points: formatPointsNumber(usage?.totalMeasuredPoints ?? 0),
                  })}
                </span>
              </button>

              {usageOpen && (
                <div className="dbq-points-usage-body">
                  {(usage?.byModel.length ?? 0) > 0 && (
                    <div className="dbq-points-usage-models">
                      {(usage?.byModel ?? []).map((m) => (
                        <span key={m.model} className="dbq-points-usage-chip">
                          {m.calls > 1
                            ? t('points.modelChip', { model: m.modelName, count: m.calls, points: formatPointsNumber(m.points) })
                            : t('points.modelChipOne', { model: m.modelName, points: formatPointsNumber(m.points) })}
                        </span>
                      ))}
                    </div>
                  )}

                  {usage === undefined || usage.entries.length === 0 ? (
                    <div className="dbq-points-usage-empty">{t('points.usageEmpty')}</div>
                  ) : (
                    <div className="dbq-points-usage-scroll" role="log" aria-label={t('points.usageTitle')}>
                      {usage.entries.map((entry) => {
                        const costText = entry.points === null
                          ? '--'
                          : entry.points === 0
                            ? t('points.costZero')
                            : t('points.costValue', { value: formatPointsNumber(entry.points) })
                        const seconds = (Math.max(0, entry.durationMs) / 1000).toFixed(1)
                        return (
                          <div key={entry.id} className="dbq-points-usage-item" data-model={entry.model}>
                            <div className="dbq-points-usage-item-top">
                              <span className="dbq-points-usage-model">{entry.modelName || entry.model}</span>
                              <span className={entry.points !== null && entry.points > 0 ? 'dbq-points-cost-num' : 'dbq-points-cost-zero'}>
                                {costText}
                              </span>
                            </div>
                            <div className="dbq-points-usage-item-meta">
                              {t('points.rowMeta', {
                                time: new Date(entry.at).toLocaleTimeString('en-GB', { hour12: false }),
                                seconds,
                                input: formatPointsNumber(entry.inputTokens),
                                output: formatPointsNumber(entry.outputTokens),
                              })}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {(usage?.totalCalls ?? 0) > 0 && (
                    <div className="dbq-points-usage-actions">
                      <span className="dbq-rate-popover-note">{t('points.usageNote')}</span>
                      <button
                        type="button"
                        className="dbq-points-usage-clear"
                        onClick={() => void onClearUsage()}
                        disabled={clearing}
                      >
                        {t('points.clearHistory')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === 'skills' && (
          <>
            <div className="dbq-rate-popover-note">{t('mini.skillsHint')}</div>
            <div className="dbq-mini-grid">
              {QUICK_SKILL_CARDS.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="dbq-mini-skill-card"
                  data-skill-card={card.id}
                  onClick={() => void onInsertSkill(isZhLocale ? card.templateZh : card.templateEn)}
                >
                  <span className="dbq-mini-skill-icon">{card.icon}</span>
                  <span className="dbq-mini-skill-text">
                    <span className="dbq-mini-skill-name">{t(card.titleKey)}</span>
                    <span className="dbq-mini-skill-desc">{t(card.descKey)}</span>
                  </span>
                </button>
              ))}
            </div>
            <div className="dbq-points-row">
              <div className="dbq-points-row-head">
                <span className="dbq-points-row-label">{t('mini.acpQuickTitle')}</span>
              </div>
              <div className="dbq-mini-cmd-row">
                <button type="button" className="dbq-mini-cmd-btn" onClick={() => void onInsertSkill('/compact')}>
                  {t('mini.cmdCompact')}
                </button>
                <button type="button" className="dbq-mini-cmd-btn" onClick={() => void onInsertSkill('/review ')}>
                  {t('mini.cmdReview')}
                </button>
                <button type="button" className="dbq-mini-cmd-btn" onClick={() => void onInsertSkill('/init')}>
                  {t('mini.cmdInit')}
                </button>
                {(pool?.availableCommands ?? [])
                  .filter((c) => !['compact', 'review', 'init'].includes(c.name.replace(/^\//, '').toLowerCase()))
                  .slice(0, 6)
                  .map((cmd) => {
                    const slash = cmd.name.startsWith('/') ? cmd.name : `/${cmd.name}`
                    return (
                      <button
                        key={slash}
                        type="button"
                        className="dbq-mini-cmd-btn"
                        title={cmd.description}
                        onClick={() => void onInsertSkill(`${slash} `)}
                      >
                        {slash}
                      </button>
                    )
                  })}
              </div>
            </div>
          </>
        )}

        {activeTab === 'status' && (
          <>
            <div className="dbq-points-row">
              <div className="dbq-points-row-head">
                <span className="dbq-points-row-label">{t('mini.statusCliLabel')}</span>
                <span className="dbq-points-row-meta">
                  {cliStatus === undefined
                    ? t('cli.unknown')
                    : cliStatus.loggedIn
                      ? `${t('cli.loggedIn')}${cliStatus.version ? ` · ${cliStatus.version}` : ''}`
                      : t('cli.signedOut')}
                </span>
              </div>
              <div className="dbq-points-row-head">
                <span className="dbq-points-row-label">{t('mini.statusPoolLabel')}</span>
                <span className="dbq-points-row-meta">
                  {pool !== undefined
                    ? t('hero.acpPool', { active: pool.activeCount, max: pool.maxSessions })
                    : t('mini.footerStandby')}
                </span>
              </div>
            </div>

            {pool === undefined || pool.sessions.length === 0 ? (
              <div className="dbq-rate-popover-empty">{t('system.poolEmpty')}</div>
            ) : (
              <div className="dbq-points-list">
                {pool.sessions.map((s) => (
                  <div key={s.key} className="dbq-points-usage-item">
                    <div className="dbq-points-usage-item-top">
                      <span className="dbq-points-usage-model">{s.modelId ?? 'Auto'}</span>
                      <span className="dbq-points-cost-zero">
                        {s.busy ? t('system.poolBusy') : t('system.poolIdle', { time: formatIdleShort(s.idleMs) })}
                      </span>
                    </div>
                    <div className="dbq-points-usage-item-meta">
                      {`${s.effort ?? 'default'}${s.hasCloudId ? ` · ${t('system.poolCloudLinked')}` : ''}`}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="dbq-actions">
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                onClick={() => void onResetPool(false)}
                disabled={resettingPool || (pool?.activeCount ?? 0) === 0}
              >
                {resettingPool ? t('system.poolResetting') : t('system.poolResetIdle')}
              </button>
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                onClick={() => void onResetPool(true)}
                disabled={resettingPool || (pool?.activeCount ?? 0) === 0}
              >
                {t('system.poolResetAll')}
              </button>
            </div>

            <div className="dbq-points-row">
              <div className="dbq-points-row-head">
                <span className="dbq-points-row-label">{t('mini.cloudSectionTitle')}</span>
                <span className="dbq-points-row-meta">{cloudSessions !== undefined ? String(cloudSessions.length) : '—'}</span>
              </div>
              {cloudSessions === undefined || cloudSessions.length === 0 ? (
                <div className="dbq-rate-popover-note">{t('mini.cloudEmpty')}</div>
              ) : (
                <div className="dbq-mini-cloud-list">
                  {cloudSessions.map((cs) => (
                    <div key={cs.sessionId} className="dbq-mini-cloud-row">
                      <span className="dbq-mini-cloud-title" title={`${cs.title} (${cs.sessionId})`}>
                        {cs.title}
                      </span>
                      <button
                        type="button"
                        className="dbq-mini-cmd-btn"
                        disabled={cloudBusyId === cs.sessionId}
                        onClick={() => void onImportCloudSession(cs.sessionId)}
                      >
                        {t('mini.cloudImport')}
                      </button>
                      <button
                        type="button"
                        className="dbq-mini-cmd-btn"
                        onClick={() => void onCopyCloudSessionId(cs.sessionId)}
                      >
                        ID
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Fixed micro-footer */}
      <div className="dbq-mini-footer">
        <span className="dbq-mini-footer-left">
          {activeEntry !== undefined ? (
            <>
              <span>{activeEntry.name}</span>
              {activeCtx !== null && <span>{`· ${activeCtx}`}</span>}
              {activeRateText !== null && <span>{`· ${activeRateText}`}</span>}
            </>
          ) : (
            <span>{t('card.title')}</span>
          )}
        </span>
        <span className="dbq-mini-head-left">
          <ZapBoltIcon size={11} />
          <span>
            {pool !== undefined && pool.activeCount > 0
              ? t('mini.footerWarm', { active: pool.activeCount, max: pool.maxSessions })
              : t('mini.footerStandby')}
          </span>
        </span>
      </div>
    </div>
  ) : null

  if (!isDoubao) {
    return (
      <div ref={rootRef} className="dbq-rate-control dbq-points-control">
        <button
          type="button"
          className={`dbq-rate-trigger dbq-mini-skill-trigger${open ? ' dbq-rate-trigger-open' : ''}`}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={ariaLabel}
          title={t('mini.nonDoubaoTooltip')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={openToggle}
        >
          <DoubaoBrandIcon size={15} />
        </button>
        {popover !== null && (typeof document !== 'undefined' && document.body
          ? createPortal(popover, document.body)
          : popover)}
      </div>
    )
  }

  const dotClass = isLow
    ? 'dbq-trigger-dot dbq-trigger-dot-low'
    : isWarm
      ? 'dbq-trigger-dot dbq-trigger-dot-warm'
      : 'dbq-trigger-dot'

  return (
    <div ref={rootRef} className="dbq-rate-control dbq-points-control">
      <button
        type="button"
        className={`dbq-rate-trigger dbq-points-trigger${isLow ? ' dbq-points-trigger-low' : ''}${open ? ' dbq-rate-trigger-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        title={t('points.tooltip')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={openToggle}
      >
        <span className={dotClass} aria-hidden="true" />
        <SparkPointsIcon size={13} className="dbq-spark-gold" />
        <span className="dbq-rate-trigger-text">{pillText}</span>
        {isUnsigned && <span className="dbq-unsigned-pip" aria-hidden="true" />}
        <span className="dbq-rate-trigger-caret" aria-hidden="true">
          <ChevronDownIcon size={11} />
        </span>
      </button>
      {popover !== null && (typeof document !== 'undefined' && document.body
        ? createPortal(popover, document.body)
        : popover)}
    </div>
  )
}
