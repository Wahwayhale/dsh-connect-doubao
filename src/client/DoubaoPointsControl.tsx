/**
 * Composer points-balance pill (`conversation.input.right`), replacing the
 * former billing-multiplier control right beside the model selector.
 *
 * Shows remaining Doubao points (`套餐积分` + `活动赠送额度` remaining amounts,
 * the same `available` figure the settings card computes) for Doubao sessions.
 * Clicking opens a popover with the package / bonus breakdown, expiry countdowns
 * and a manual force-refresh button. Never renders for non-Doubao providers.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  DOUBAO_POINTS_USAGE_PATH,
  DOUBAO_QUOTA_PATH,
  type DoubaoQuotaView,
  type DoubaoQuotaWindowView,
  type PointsUsageView,
} from './contract.ts'
import type { Translate } from './locales.ts'
import {
  isDoubaoProviderId,
  useObservedTriggerModel,
} from './DoubaoCatalogStore.ts'
import {
  ensureDoubaoStyles,
  type ComposerRightSlotProps,
} from './DoubaoRateControls.tsx'

export type { ComposerRightSlotProps }

const MIN_POINTS_CLIENT_GAP_MS = 4 * 60_000
const AUTO_REFRESH_INTERVAL_MS = 5 * 60_000
const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

/* ------------------------------------------------------------------ *
 * Shared points store (mirrors DoubaoCatalogStore's subscription model)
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
 * Points-consumption ledger store (local in-memory route — free to poll)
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
    // Even when ok=false (e.g. transient error) keep a last-known numeric available if present.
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
  const right = Math.max(12, Math.round(window.innerWidth - rect.right))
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
      <div className="dbq-bar" role="progressbar" aria-valuenow={remainPct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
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
 * Points-balance control placed in `conversation.input.right` directly adjacent
 * to the dialog model selector button (the seat the multiplier pill used to occupy).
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

  const quota = useDoubaoPoints()
  const usage = usePointsUsage()
  const [open, setOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [usageOpen, setUsageOpen] = useState(true)
  const [clearing, setClearing] = useState(false)
  const [coords, setCoords] = useState<PopoverCoords>({ bottom: 64, right: 16 })
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    ensureDoubaoStyles()
    if (!isDoubao) return
    void refreshDoubaoPoints(false)
    const timer = setInterval(() => {
      void refreshDoubaoPoints(true)
    }, AUTO_REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isDoubao])

  // While the popover is open, poll the local in-memory ledger route every 5s so
  // newly completed model calls appear without touching Doubao's quota API.
  useEffect(() => {
    if (!open || !isDoubao) return
    void refreshPointsUsage()
    const timer = setInterval(() => { void refreshPointsUsage() }, 5_000)
    return () => clearInterval(timer)
  }, [open, isDoubao])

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
      const target = event.target as Node | null
      if (target === null) return
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!isDoubao) return null

  const balance = computePointsBalance(quota)
  const mainWindow = quota?.windows?.package ?? quota?.windows?.incentive?.[0] ?? quota?.windows?.fiveHour ?? quota?.windows?.weekly ?? null
  const remainPct = mainWindow !== null && mainWindow !== undefined ? mainWindow.remainingPercent : null
  const isLow = balance !== null && (balance <= 0 || (remainPct !== null && remainPct <= 10) || quota?.exhausted === true)

  const pillText = quota === undefined
    ? t('points.pillLoading')
    : balance !== null
      ? t('points.pillValue', { value: formatPointsNumber(balance) })
      : t('points.pillUnknown')
  const ariaLabel = t('points.pillAria', {
    value: balance !== null ? formatPointsNumber(balance) : '--',
  })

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

  const now = Date.now()
  const overallPct = remainPct !== null ? Math.max(0, Math.min(100, Math.round(remainPct))) : null
  const rows: Array<{ key: string; label: string; w: DoubaoQuotaWindowView }> = []
  if (quota?.windows?.package) rows.push({ key: 'package', label: t('quota.package'), w: quota.windows.package })
  if (quota?.windows?.fiveHour) rows.push({ key: 'fiveHour', label: t('quota.fiveHour'), w: quota.windows.fiveHour })
  if (quota?.windows?.weekly) rows.push({ key: 'weekly', label: t('quota.weekly'), w: quota.windows.weekly })
  ;(quota?.windows?.incentive ?? []).forEach((w, i) => {
    rows.push({ key: `incentive-${i}`, label: w.label ?? t('quota.incentive'), w })
  })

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
      <div className="dbq-rate-popover-head">
        <span className="dbq-rate-popover-title">{t('points.popoverTitle')}</span>
        <button
          type="button"
          className="dbq-rate-popover-refresh"
          onClick={() => void onRefresh()}
          disabled={refreshing}
        >
          {refreshing ? t('picker.refreshing') : t('picker.refresh')}
        </button>
      </div>

      <div className="dbq-points-hero">
        <div className="dbq-points-hero-top">
          <span className="dbq-points-hero-label">{t('points.availableTitle')}</span>
          <span className={`dbq-points-hero-figure${isLow ? ' dbq-points-low-text' : ''}`}>
            {balance !== null ? t('points.unitValue', { value: formatPointsNumber(balance) }) : t('points.pillUnknown')}
          </span>
        </div>
        {overallPct !== null && (
          <div className="dbq-bar" role="progressbar" aria-valuenow={overallPct} aria-valuemin={0} aria-valuemax={100}>
            <div className={`dbq-fill${overallPct <= 10 ? ' dbq-full' : overallPct <= 20 ? ' dbq-warn' : ''}`} style={{ width: `${overallPct}%` }} />
          </div>
        )}
        <div className="dbq-points-hero-meta">
          {quota?.plan ? t('points.planLabel', { plan: quota.plan }) : ''}
          {overallPct !== null ? ` · ${t('points.leftPercent', { percent: overallPct })}` : ''}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="dbq-rate-popover-empty">{t('points.empty')}</div>
      ) : (
        <div className="dbq-points-list">
          {rows.map((r) => (
            <PointsWindowRow key={r.key} label={r.label} window={r.w} t={t} now={now} />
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
            <span className="dbq-points-usage-caret" aria-hidden="true">{usageOpen ? '▾' : '▸'}</span>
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

      <div className="dbq-rate-popover-note">{t('points.usageNote')}</div>
    </div>
  ) : null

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
        onClick={() => setOpen((was) => !was)}
      >
        <span className="dbq-rate-trigger-text">{pillText}</span>
        <span className="dbq-rate-trigger-caret" aria-hidden="true">▾</span>
      </button>
      {popover !== null && (typeof document !== 'undefined' && document.body
        ? createPortal(popover, document.body)
        : popover)}
    </div>
  )
}
