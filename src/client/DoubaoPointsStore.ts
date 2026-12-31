/** Shared quota and usage snapshots. The composer controls when to poll each route. */
import { useSyncExternalStore } from 'react'
import {
  DOUBAO_POINTS_USAGE_PATH,
  DOUBAO_QUOTA_PATH,
  WRITE_HEADERS,
  type DoubaoQuotaView,
  type PointsUsageView,
} from './contract.ts'

const MIN_POINTS_CLIENT_GAP_MS = 4 * 60_000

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
let clearInflight: Promise<boolean> | undefined
let clearFailed = false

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

function getUsageClearState(): 'idle' | 'clearing' | 'failed' {
  if (clearInflight) return 'clearing'
  return clearFailed ? 'failed' : 'idle'
}

async function requestUsage(init: RequestInit): Promise<PointsUsageView | undefined> {
  try {
    const response = await fetch(DOUBAO_POINTS_USAGE_PATH, { credentials: 'same-origin', ...init })
    if (!response.ok) return
    const next = await response.json() as PointsUsageView
    if (next?.ok !== true || !Number.isFinite(next.updatedAt) || next.updatedAt < (usageSnapshot?.updatedAt ?? 0)) return
    if (!Array.isArray(next.entries) || !Array.isArray(next.byModel) || next.totalCalls !== next.entries.length) return
    if (next.totalCalls === 0 && (next.byModel.length || next.measuredCount !== 0 || next.totalMeasuredPoints !== 0)) return
    return next
  } catch {
    // A transport or decoding failure is not evidence of an empty ledger.
  }
}

export function refreshPointsUsage(): Promise<void> {
  if (typeof fetch !== 'function' || clearInflight) return Promise.resolve()
  if (usageInflight) return usageInflight
  const read = requestUsage({ method: 'GET', headers: { accept: 'application/json' } }).then(next => {
    if (usageInflight !== read) return
    usageInflight = undefined
    if (!next) return
    usageSnapshot = next
    // Remember the confirmation even if React never renders the intermediate empty view.
    if (next.totalCalls === 0) clearFailed = false
    emitUsage()
  })
  usageInflight = read
  return read
}

export function clearPointsUsage(): Promise<boolean> {
  if (clearInflight) return clearInflight
  // Invalidate even a GET already decoding its body, whether or not the POST reply arrives.
  usageInflight = undefined
  const reset = requestUsage({
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', ...WRITE_HEADERS },
    body: JSON.stringify({ action: 'reset' }),
  }).then(next => {
    if (clearInflight !== reset) return false
    clearInflight = undefined
    const confirmed = next?.totalCalls === 0
    if (confirmed) usageSnapshot = next
    clearFailed = !confirmed
    emitUsage()
    return confirmed
  })
  clearInflight = reset
  emitUsage()
  return reset
}

export function usePointsUsage(): PointsUsageView | undefined {
  return useSyncExternalStore(subscribeUsage, getUsageSnapshot, getUsageSnapshot)
}

export function usePointsUsageClearState() {
  return useSyncExternalStore(subscribeUsage, getUsageClearState, getUsageClearState)
}

export function setPointsUsageForTests(view: PointsUsageView | undefined): void {
  usageSnapshot = view
  usageInflight = undefined
  clearInflight = undefined
  clearFailed = false
}
