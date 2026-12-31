/**
 * Per-model-call points consumption ledger.
 *
 * Doubao CLI's `result` event carries no billing/cost field. Verified empirically
 * (2026-12-29, CLI 2.42.1): account `quota/summary` updates `used_amount` and
 * `quota_remaining_amount` IMMEDIATELY and in integer points after each turn
 * (e.g. `6,010 -> 6,011` used, `490 -> 489` remaining for one tiny turn).
 *
 * So for each successful model turn we read the account's remaining points before
 * and after the turn and record the difference as the points consumed by that
 * model call. Both reads run off the critical path:
 *   - before-read starts concurrently with `chatImpl` and finishes during the
 *     multi-second model call (0ms added to TTFT);
 *   - after-read + ledger append runs AFTER the response has finished to DSH
 *     (0ms added to turn duration and 0 impact on stream pacing / native TPS).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import { fetchQuota, type DoubaoQuota } from './doubao-quota.ts'
import { loadDoubaoCredentials } from './doubao-auth.ts'

export const MAX_POINTS_LEDGER_ENTRIES = 300
export const POINTS_LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Default on-disk persistence path for the measured points ledger. */
export function pointsLedgerFilePath(): string {
  return dshHomePath('dsh-connect-doubao-points-ledger.json')
}

export interface PointsUsageEntry {
  id: string
  /** Epoch ms when the model call started. */
  at: number
  model: string
  modelName: string
  /** Measured points deducted (remaining balance delta); null if unreadable. */
  points: number | null
  inputTokens: number
  outputTokens: number
  durationMs: number
}

export interface PointsUsageModelSummary {
  model: string
  modelName: string
  calls: number
  points: number
}

export interface PointsUsageView {
  ok: true
  updatedAt: number
  totalCalls: number
  measuredCount: number
  totalMeasuredPoints: number
  /** Calls recorded on today's local calendar day. */
  todayCalls?: number
  /** Measured points deducted on today's local calendar day. */
  todayMeasuredPoints?: number
  byModel: PointsUsageModelSummary[]
  /** Newest first. */
  entries: PointsUsageEntry[]
}

export interface PointsCallHandle {
  complete: (stats: { inputTokens: number; outputTokens: number; durationMs: number }) => Promise<void>
  discard: () => void
}

export class PointsUsageLedger {
  private entries: PointsUsageEntry[] = []
  private readonly maxEntries: number
  private readonly retentionMs: number
  private readonly now: () => number
  private readonly storagePath: string | (() => string) | undefined
  private loadedPath: string | undefined
  private seq = 0

  constructor(
    private readonly readRemainingPoints: () => Promise<number | undefined>,
    options: { maxEntries?: number; retentionMs?: number; now?: () => number; storagePath?: string | (() => string) } = {},
  ) {
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_POINTS_LEDGER_ENTRIES)
    this.retentionMs = options.retentionMs ?? POINTS_LEDGER_RETENTION_MS
    this.now = options.now ?? (() => Date.now())
    this.storagePath = options.storagePath
    if (typeof this.storagePath === 'string') {
      this.loadedPath = this.storagePath
      this.loadFromDisk(this.storagePath)
    }
  }

  private resolveStoragePath(): string | undefined {
    return typeof this.storagePath === 'function' ? this.storagePath() : this.storagePath
  }

  private ensureLoaded(): string | undefined {
    const path = this.resolveStoragePath()
    if (path === undefined) return undefined
    if (this.loadedPath !== path) {
      this.entries = []
      this.loadedPath = path
      this.loadFromDisk(path)
    }
    return path
  }

  private loadFromDisk(path: string): void {
    if (!existsSync(path)) return
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { entries?: unknown }
      if (!Array.isArray(parsed?.entries)) return
      const cutoff = this.now() - this.retentionMs
      const loaded: PointsUsageEntry[] = []
      for (const raw of parsed.entries) {
        if (raw === null || typeof raw !== 'object') continue
        const r = raw as Record<string, unknown>
        if (typeof r.id !== 'string' || typeof r.at !== 'number' || !Number.isFinite(r.at)) continue
        if (r.at < cutoff) continue
        if (typeof r.model !== 'string' || typeof r.modelName !== 'string') continue
        const points = r.points === null ? null : (typeof r.points === 'number' && Number.isFinite(r.points) ? Math.max(0, Math.round(r.points)) : null)
        loaded.push({
          id: r.id,
          at: r.at,
          model: r.model,
          modelName: r.modelName,
          points,
          inputTokens: typeof r.inputTokens === 'number' && Number.isFinite(r.inputTokens) ? Math.max(0, Math.round(r.inputTokens)) : 0,
          outputTokens: typeof r.outputTokens === 'number' && Number.isFinite(r.outputTokens) ? Math.max(0, Math.round(r.outputTokens)) : 0,
          durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? Math.max(0, Math.round(r.durationMs)) : 0,
        })
        if (loaded.length >= this.maxEntries) break
      }
      this.entries = loaded
    } catch {
      // Corrupt or unreadable ledger file never blocks startup.
    }
  }

  private saveToDisk(path: string | undefined = this.resolveStoragePath()): void {
    if (path === undefined) return
    const temp = `${path}.${process.pid.toString()}.tmp`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(temp, `${JSON.stringify({ updatedAt: this.now(), entries: this.entries })}\n`, 'utf8')
      renameSync(temp, path)
    } catch {
      try { unlinkSync(temp) } catch { /* already gone */ }
    }
  }

  private pruneExpired(now: number): void {
    const cutoff = now - this.retentionMs
    if (this.entries.length === 0) return
    const filtered = this.entries.filter((e) => e.at >= cutoff)
    if (filtered.length !== this.entries.length) this.entries = filtered
  }

  private async safeRead(): Promise<number | undefined> {
    try {
      const v = await this.readRemainingPoints()
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined
    } catch {
      return undefined
    }
  }

  /** Start a probe for one model turn; immediately kicks off the before-balance read. */
  begin(meta: { model: string; modelName: string }): PointsCallHandle {
    const startAt = this.now()
    const id = `${startAt}-${++this.seq}`
    const beforePromise = this.safeRead()
    let discarded = false
    let completed = false

    return {
      complete: async (stats) => {
        if (discarded || completed) return
        completed = true
        const before = await beforePromise
        const after = await this.safeRead()
        if (discarded) return
        const points = before !== undefined && after !== undefined
          ? Math.max(0, Math.round(before - after))
          : null
        const entry: PointsUsageEntry = {
          id,
          at: startAt,
          model: meta.model,
          modelName: meta.modelName,
          points,
          inputTokens: Math.max(0, Math.round(stats.inputTokens)),
          outputTokens: Math.max(0, Math.round(stats.outputTokens)),
          durationMs: Math.max(0, Math.round(stats.durationMs)),
        }
        const path = this.ensureLoaded()
        this.entries.unshift(entry)
        this.pruneExpired(this.now())
        if (this.entries.length > this.maxEntries) {
          this.entries.length = this.maxEntries
        }
        this.saveToDisk(path)
      },
      discard: () => {
        discarded = true
      },
    }
  }

  clear(): void {
    const path = this.ensureLoaded()
    this.entries = []
    this.saveToDisk(path)
  }

  view(now = this.now()): PointsUsageView {
    this.ensureLoaded()
    this.pruneExpired(now)
    const measured = this.entries.filter((e) => e.points !== null)
    const totalMeasuredPoints = measured.reduce((sum, e) => sum + (e.points ?? 0), 0)
    const startOfToday = new Date(now)
    startOfToday.setHours(0, 0, 0, 0)
    const todayCutoff = startOfToday.getTime()
    let todayCalls = 0
    let todayMeasuredPoints = 0
    const modelMap = new Map<string, PointsUsageModelSummary>()
    for (const e of this.entries) {
      if (e.at >= todayCutoff) {
        todayCalls += 1
        todayMeasuredPoints += e.points ?? 0
      }
      const cur = modelMap.get(e.model) ?? { model: e.model, modelName: e.modelName, calls: 0, points: 0 }
      cur.calls += 1
      cur.points += e.points ?? 0
      modelMap.set(e.model, cur)
    }
    const byModel = [...modelMap.values()].sort((a, b) => b.points - a.points || b.calls - a.calls)
    return {
      ok: true,
      updatedAt: now,
      totalCalls: this.entries.length,
      measuredCount: measured.length,
      totalMeasuredPoints,
      todayCalls,
      todayMeasuredPoints,
      byModel,
      entries: [...this.entries],
    }
  }
}

/** Extract remaining points from one quota reading (official field or window sum). */
export function remainingPointsOfQuota(quota: DoubaoQuota): number | undefined {
  if (quota.error !== undefined) return undefined
  if (typeof quota.remainingPoints === 'number' && Number.isFinite(quota.remainingPoints)) {
    return quota.remainingPoints
  }
  let sum = 0
  let saw = false
  for (const w of quota.windows) {
    if (w.usedAmount === undefined || w.totalAmount === undefined) continue
    sum += Math.max(0, w.totalAmount - w.usedAmount)
    saw = true
  }
  return saw ? sum : undefined
}

/**
 * Default process-wide ledger. Reads quota bypassing the 5-minute module cache by
 * passing explicit `credentials` (`fetchQuota` routes those straight to `readQuota`).
 */
const defaultPointsUsageLedger = new PointsUsageLedger(async () => {
  const creds = loadDoubaoCredentials()
  if (!creds.ok) return undefined
  const quota = await fetchQuota({ credentials: creds })
  return remainingPointsOfQuota(quota)
}, { storagePath: pointsLedgerFilePath })
export { defaultPointsUsageLedger as pointsUsageLedger }

let activeLedger: PointsUsageLedger = defaultPointsUsageLedger

/** Active ledger used by the shim and route (overridable in tests). */
export function getPointsUsageLedger(): PointsUsageLedger {
  return activeLedger
}

/** @internal Test seam — pass undefined to restore the production singleton. */
export function __setPointsUsageLedgerForTests(ledger: PointsUsageLedger | undefined): void {
  activeLedger = ledger ?? defaultPointsUsageLedger
}
