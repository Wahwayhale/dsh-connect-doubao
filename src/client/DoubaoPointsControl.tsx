/**
 * Composer points-balance pill & 3-tab floating mini-card (`conversation.input.right`).
 *
 * Placement & progressive disclosure:
 *  - L1 Trigger Pill (`conversation.input.right`): shows Doubao remaining points
 *    with a live ACP warm-pool status dot and subtle unsigned check-in pip.
 *    Hidden completely on non-Doubao models by default (`showNonDoubaoTrigger: false`),
 *    with an opt-in 28x28 mini icon trigger for quick skill templates.
 *  - L2 Floating Mini-Card Popover (portal to `document.body`, fitted to the
 *    composer and visible viewport): scrollable balance strip with dual-segment bar & contextual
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
  DOUBAO_SAVE_PATH,
  formatContextWindow,
  lowPointsThresholdOf,
  showNonDoubaoTriggerOf,
  type DoubaoCheckinView,
  type DoubaoQuotaView,
  type DoubaoQuotaWindowView,
  type DoubaoSignedInView,
} from './contract.ts'
import type { Translate } from './locales.ts'
import { checkinState, getCheckinSnapshot, isCheckinBusy, postCheckin, refreshCheckin, subscribeCheckin } from './DoubaoCheckinStore.ts'
export { setDoubaoCheckinSnapshotForTests } from './DoubaoCheckinStore.ts'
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
import {
  clearPointsUsage,
  refreshDoubaoPoints,
  refreshPointsUsage,
  useDoubaoPoints,
  usePointsUsage,
  usePointsUsageClearState,
} from './DoubaoPointsStore.ts'
import { importCloudSession, type ImportNotice } from './DoubaoCloudApi.ts'
import { useMiniStatus } from './DoubaoMiniStatus.ts'
import { refreshAcpPool as refreshMiniAcpPool, useAcpPool } from './DoubaoAcpPoolStore.ts'
export {
  refreshAcpPool as refreshMiniAcpPool, resetAcpPool as resetMiniAcpPool, setDoubaoAcpPoolSnapshotForTests,
} from './DoubaoAcpPoolStore.ts'
import { TASK_INPUT_LIMIT, useDoubaoTasks, validTaskInput } from './DoubaoTaskStore.ts'
import { insertPromptIntoComposer } from './composer-insert.ts'
import { observeComposerPopover, type ComposerPopoverLayout } from './composer-popover.ts'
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
export { clearPointsUsage, refreshDoubaoPoints, refreshPointsUsage, useDoubaoPoints, usePointsUsage }
export { setDoubaoPointsSnapshotForTests, setPointsUsageForTests } from './DoubaoPointsStore.ts'

const AUTO_REFRESH_INTERVAL_MS = 5 * 60_000

type MiniTab = 'quota' | 'skills' | 'status'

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

export function refreshMiniCheckin(force = false): Promise<void> {
  return refreshCheckin(force, 5 * 60_000)
}

export async function runMiniCheckin(): Promise<DoubaoSignedInView | undefined> {
  if (typeof fetch !== 'function') return undefined
  try {
    const outcome = await postCheckin()
    if (outcome?.ok) {
      if (!outcome.view) void refreshMiniCheckin(true)
      void refreshDoubaoPoints(true)
    }
    return outcome
  } catch {
    return undefined
  }
}

function useMiniCheckin(): DoubaoCheckinView | undefined {
  return useSyncExternalStore(subscribeCheckin, getCheckinSnapshot, getCheckinSnapshot)
}

/* ------------------------------------------------------------------ *
 * Pure helpers (unit-testable)
 * ------------------------------------------------------------------ */

export function formatPointsNumber(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function usageCost(t: Translate, count: number, points: number, unknown: number): string {
  if (unknown === 0) return t('points.unitValue', { value: formatPointsNumber(points) })
  if (unknown === count) return t('points.costUnmeasured')
  return t('points.costPartial', { points: formatPointsNumber(points), unknown })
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
        <span className="dbq-points-row-label" title={label}>{label}</span>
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

  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [activeTab, setActiveTab] = useState<MiniTab>('quota')
  const tasks = useDoubaoTasks(sessionId, open && activeTab === 'skills' && (isDoubao || prefs.showNonDoubaoTrigger))
  const locked = tasks.busy || tasks.cancelling
  const [refreshing, setRefreshing] = useState(false)
  const [usageOpen, setUsageOpen] = useState(true)
  const clearState = usePointsUsageClearState()
  const checkingIn = useSyncExternalStore(subscribeCheckin, isCheckinBusy, isCheckinBusy)
  const [toast, setToast] = useState<{ message: string; failed: boolean } | ImportNotice | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const activeImport = useRef<AbortController | null>(null)
  const [coords, setCoords] = useState<ComposerPopoverLayout>()
  const visible = isDoubao || prefs.showNonDoubaoTrigger
  const { account, acpPool: pool, poolBusy: resettingPool, onResetAcpPool: onResetPool } = useAcpPool(visible)
  const { cliStatus, cloudSessions } = useMiniStatus(open && visible && activeTab === 'status', account)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    ensureDoubaoStyles()
    void refreshDoubaoComposerPrefs(false)
    if (!isDoubao) return
    void refreshDoubaoPoints(false)
    void refreshMiniCheckin(false)
    const timer = setInterval(() => {
      void refreshDoubaoPoints(true)
    }, AUTO_REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isDoubao])

  // Poll local in-memory ledger & ACP pool every 5s only while the mini-card is open.
  useEffect(() => {
    if (!open || !isDoubao) return
    void refreshMiniCheckin()
    void refreshPointsUsage()
    void refreshMiniAcpPool()
    const timer = setInterval(() => {
      void refreshPointsUsage()
      void refreshMiniAcpPool()
    }, 5_000)
    return () => clearInterval(timer)
  }, [open, isDoubao])

  // Revoke the old composer's ownership before a late response can target a new chat.
  useLayoutEffect(() => {
    if (!open || !visible) return
    return () => {
      activeImport.current?.abort()
      activeImport.current = null
      setImportBusy(false)
      setToast(prev => prev && 'key' in prev ? null : prev)
    }
  }, [sessionId, open, visible, account])

  // A new import, cancellation or pin must also retire the previous auto-close.
  useEffect(() => {
    if (!open || pinned || !toast || !('key' in toast) || toast.key !== 'sessions.imported') return
    const timer = setTimeout(() => setOpen(false), 260)
    return () => clearTimeout(timer)
  }, [open, pinned, toast])

  useLayoutEffect(() => {
    const anchor = rootRef.current
    if (!open || !visible || !anchor) return
    return observeComposerPopover(anchor, setCoords)
  }, [open, visible])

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
  if (!visible) return null

  const balance = computePointsBalance(quota)
  const mainWindow = quota?.windows?.package ?? quota?.windows?.incentive?.[0] ?? quota?.windows?.fiveHour ?? quota?.windows?.weekly ?? null
  const remainPct = mainWindow !== null && mainWindow !== undefined ? mainWindow.remainingPercent : null
  const lowThreshold = prefs.lowPointsThresholdPercent
  const isLow = balance !== null && (balance <= 0 || (remainPct !== null && remainPct <= lowThreshold) || quota?.exhausted === true)
  const dailyState = checkinState(checkin)
  const isUnsigned = dailyState === 'unsigned'
  const isWarm = (pool?.activeCount ?? 0) > 0

  const pillText = quota === undefined
    ? t('points.pillLoading')
    : balance !== null
      ? t('points.pillValue', { value: formatPointsNumber(balance) })
      : t('points.pillUnknown')
  const ariaLabel = isDoubao
    ? t('points.pillAria', { value: balance !== null ? formatPointsNumber(balance) : '--' })
    : t('mini.nonDoubaoAria')

  const showBriefToast = (message: string | ImportNotice, error = false): void => {
    const next = typeof message === 'string' ? { message, failed: error } : message
    setToast(next)
    setTimeout(() => {
      setToast((curr) => (curr === next ? null : curr))
    }, 2_600)
  }

  const onRefresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await Promise.all([refreshDoubaoPoints(true), refreshPointsUsage(), isDoubao && refreshMiniCheckin(true)])
    } finally {
      setRefreshing(false)
    }
  }

  const onQuickCheckin = async (): Promise<void> => {
    const outcome = await runMiniCheckin()
    if (outcome?.ok) {
      showBriefToast(
        outcome.alreadySigned
          ? t('checkin.already')
          : t('checkin.success', { amount: outcome.rewardAmount }),
      )
    } else if (outcome?.reason === 'dpapi_timeout') {
      showBriefToast(t('checkin.reason.dpapi_timeout'), true)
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

  const onImportCloudSession = async (id: string): Promise<void> => {
    // A ref also blocks clicks dispatched before React disables all rows.
    if (activeImport.current || account.pending || account.signal.aborted) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, account.signal])
    activeImport.current = controller
    setImportBusy(true)
    setToast(null)
    try {
      const outcome = await importCloudSession(id, signal, rootRef.current)
      if (!signal.aborted) showBriefToast(outcome)
    } catch {
      if (!signal.aborted) showBriefToast({ key: 'sessions.exportFailed', failed: true })
    } finally {
      if (activeImport.current === controller) {
        activeImport.current = null
        setImportBusy(false)
      }
    }
  }

  const onCopyCloudSessionId = async (id: string): Promise<void> => {
    if (account.pending || account.signal.aborted) return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id)
        if (!account.signal.aborted) showBriefToast(t('mini.cloudCopiedId'))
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

  const headerTag = activeTab === 'quota' || balance === null ? quota?.plan : pillText
  const openToggle = (): void => {
    setOpen((was) => {
      const next = !was
      if (next && !isDoubao) setActiveTab('skills')
      return next
    })
  }

  const todayCalls = usage?.todayCalls ?? 0
  const todayPoints = usage?.todayMeasuredPoints ?? 0
  const unknownCalls = usage ? usage.totalCalls - usage.measuredCount : 0
  const unknownByModel = new Map<string, number>()
  let unknownToday = 0
  if (open && usage && unknownCalls > 0) {
    // Only older snapshots need a client-local approximation of server midnight.
    let legacyMidnight: number | undefined
    if (usage.todayMeasuredCount !== undefined) unknownToday = todayCalls - usage.todayMeasuredCount
    else legacyMidnight = new Date(usage.updatedAt).setHours(0, 0, 0, 0)
    for (const entry of usage.entries) {
      if (entry.points !== null) continue
      unknownByModel.set(entry.model, (unknownByModel.get(entry.model) ?? 0) + 1)
      if (legacyMidnight !== undefined && entry.at >= legacyMidnight) unknownToday++
    }
  }

  const popover = open ? (
    <div
      ref={panelRef}
      className="dbq-rate-popover dbq-points-popover"
      role="dialog"
      aria-label={t('points.popoverTitle')}
      style={coords}
      data-compact={coords !== undefined && coords.maxHeight < 240 ? '' : undefined}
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
          {headerTag && (
            <span className="dbq-mini-plan-tag" title={headerTag}>{headerTag}</span>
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
        <div className={toast.failed ? 'dbq-error' : 'dbq-mini-toast'} role={toast.failed ? 'alert' : 'status'}>
          {!toast.failed && <CheckCircleIcon size={13} />}
          <span>{'key' in toast ? t(toast.key) : toast.message}</span>
        </div>
      )}

      <div className="dbq-mini-body" key={activeTab}>
        {activeTab === 'quota' && (isDoubao || quota !== undefined) && (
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
              ) : dailyState === 'signed' && checkin?.continuousDays != null ? (
                <span className="dbq-mini-signed-badge">
                  <CheckCircleIcon size={12} />
                  <span>{t('mini.checkedInDays', { days: checkin.continuousDays })}</span>
                </span>
              ) : null}
            </div>

            {dailyState === 'client_required' && (
              <div className="dbq-note" role="status">{t('checkin.reason.client_required')}</div>
            )}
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
                {quota?.plan && <span title={quota.plan}>{t('points.planLabel', { plan: quota.plan })}</span>}
                {overallPct !== null ? `${quota?.plan ? '· ' : ''}${t('points.leftPercent', { percent: overallPct })}` : ''}
              </span>
              {todayCalls > 0 && (
                <span>
                  {t('mini.todaySummary', {
                    count: todayCalls,
                    cost: unknownToday === 0 && todayPoints > 0
                      ? t('points.costValue', { value: formatPointsNumber(todayPoints) })
                      : usageCost(t, todayCalls, todayPoints, unknownToday),
                  })}
                </span>
              )}
            </div>
          </div>
        )}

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
                    <span title={b.title}>{b.title}</span>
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
                  {usage === undefined ? t('points.pillUnknown') : unknownCalls > 0
                    ? t('points.usageIncomplete', {
                        count: usage.totalCalls,
                        cost: usageCost(t, usage.totalCalls, usage.totalMeasuredPoints, unknownCalls),
                      })
                    : t('points.usageSummary', {
                        count: usage.totalCalls,
                        points: formatPointsNumber(usage.totalMeasuredPoints),
                      })}
                </span>
              </button>

              {usageOpen && (
                <div className="dbq-points-usage-body">
                  {(usage?.byModel.length ?? 0) > 0 && (
                    <div className="dbq-points-usage-models">
                      {(usage?.byModel ?? []).map((m) => (
                        <span key={m.model} className="dbq-points-usage-chip">
                          {t(m.calls > 1 ? 'points.modelChip' : 'points.modelChipOne', {
                            model: m.modelName, count: m.calls,
                            cost: usageCost(t, m.calls, m.points, unknownByModel.get(m.model) ?? 0),
                          })}
                        </span>
                      ))}
                    </div>
                  )}

                  {usage === undefined || usage.entries.length === 0 ? (
                    <div className="dbq-points-usage-empty">{t(usage ? 'points.usageEmpty' : 'points.usageUnavailable')}</div>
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
                              <span className="dbq-points-usage-model" title={entry.modelName || entry.model}>{entry.modelName || entry.model}</span>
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

                  {clearState === 'failed' && (usage?.totalCalls ?? 0) > 0 && (
                    <span className="dbq-error" role="alert">{t('points.clearFailed')}</span>
                  )}
                  {(usage?.totalCalls ?? 0) > 0 && (
                    <div className="dbq-points-usage-actions">
                      <span className="dbq-rate-popover-note">{t('points.usageNote')}</span>
                      <button
                        type="button"
                        className="dbq-points-usage-clear"
                        onClick={() => void clearPointsUsage()}
                        disabled={clearState === 'clearing'}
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
            <section className="dbq-workflows" aria-label={t('banner.workflowTitle')}>
              <strong>{t('banner.workflowTitle')}</strong>
              <div className="dbq-workflow-note">{t('banner.workflowNote')}</div>
              {(['prompt', 'objective'] as const).map(field => {
                const isPlan = field === 'prompt'
                const exists = isPlan ? tasks.snapshot?.pendingPlan : tasks.snapshot?.activeGoal
                const value = tasks[field]
                const label = t(isPlan ? 'banner.prompt' : 'banner.objective')
                return (
                  <div className="dbq-workflow-field" key={field}>
                    <textarea
                      className="dbq-banner-input" rows={2} maxLength={TASK_INPUT_LIMIT}
                      aria-label={label} placeholder={label} value={value} disabled={locked}
                      onChange={event => tasks.store.draft({ [field]: event.currentTarget.value })}
                      onKeyDown={event => event.stopPropagation()}
                    />
                    <div className="dbq-banner-row">
                      <span className="dbq-workflow-note">{value.length}/{TASK_INPUT_LIMIT}</span>
                      <button
                        type="button" className="dbq-banner-btn dbq-banner-btn-primary"
                        disabled={locked || !!exists || !validTaskInput(value)}
                        onClick={() => void tasks.store.post(isPlan
                          ? { action: 'start-plan', prompt: value.trim() }
                          : { action: 'set-goal', objective: value.trim() })}
                      >
                        {t(isPlan ? 'banner.startPlan' : 'banner.setGoal')}
                      </button>
                    </div>
                    {exists && <div className="dbq-workflow-note">{t(isPlan ? 'banner.planExists' : 'banner.goalExists')}</div>}
                  </div>
                )
              })}
              {tasks.busy && <div role="status">{t('banner.working')}</div>}
              {tasks.result && (
                <div className="dbq-workflow-output" role={tasks.result.ok ? 'status' : 'alert'}>
                  {tasks.result.text || t(tasks.result.ok ? 'banner.actionDone' : 'banner.actionFailed')}
                </div>
              )}
            </section>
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
                        title={cmd.description ? `${slash} · ${cmd.description}` : slash}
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
                  {account.pending ? t('cli.logging') : cliStatus === undefined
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
                      <span className="dbq-points-usage-model" title={s.modelId ?? 'Auto'}>{s.modelId ?? 'Auto'}</span>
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
                        disabled={importBusy}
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
              <span title={activeEntry.name}>{activeEntry.name}</span>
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
        <span className="dbq-rate-trigger-text" title={pillText}>{pillText}</span>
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
