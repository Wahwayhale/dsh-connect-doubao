/**
 * Per-model-call points consumption ledger.
 *
 * Doubao CLI's `result` event carries no billing/cost field. Verified empirically
 * (2026-12-29, CLI 2.42.1): account `quota/summary` updates `used_amount` and
 * `quota_remaining_amount` IMMEDIATELY and in integer points after each turn
 * (e.g. `6,010 -> 6,011` used, `490 -> 489` remaining for one tiny turn).
 *
 * So for each successful model turn we read the account's remaining points before
 * and after the turn. Only comparable readings yield a cost estimate; an
 * ambiguous change is unknown, not zero. No extra blocking reads are needed:
 *   - the shim hands off its fresh preflight; callers without a preflight
 *     start a before-read concurrently with `chatImpl`;
 *   - after-read + ledger append runs AFTER the response has finished to DSH
 *     (0ms added to turn duration and 0 impact on stream pacing / native TPS).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, rename, unlink as unlinkAsync, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import { claimQuotaPreflight, fetchQuota, remainingPointsOfQuota, type DoubaoQuota } from './doubao-quota.ts'
import { loadDoubaoCredentials, type DoubaoCredentials } from './doubao-auth.ts'

export { remainingPointsOfQuota }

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
  /** Measured points deducted (remaining balance delta); null if unknown. */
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
  /** Calls recorded on the server's local calendar day at updatedAt. */
  todayCalls?: number
  /** Calls in todayCalls with a measured cost, including zero. */
  todayMeasuredCount?: number
  /** Measured points deducted across those calls. */
  todayMeasuredPoints?: number
  byModel: PointsUsageModelSummary[]
  /** Newest first. */
  entries: PointsUsageEntry[]
}

export interface PointsCallHandle {
  complete: (stats: { inputTokens: number; outputTokens: number; durationMs: number }) => Promise<void>
  discard: () => void
}

export interface PointsPreflight {
  credentials: DoubaoCredentials | undefined
  quota: DoubaoQuota | undefined
  resolveCredentials: () => DoubaoCredentials
}

type ReadPoints = () => Promise<number | undefined>

export class PointsUsageLedger {
  private entries: PointsUsageEntry[] = []
  private readonly maxEntries: number
  private readonly retentionMs: number
  private readonly now: () => number
  private readonly storagePath: string | undefined
  private seq = 0
  private mutationEpoch = 0
  private dirty = false
  private saving: Promise<void> | undefined

  constructor(
    private readonly readRemainingPoints: ReadPoints | 'quota',
    options: { maxEntries?: number; retentionMs?: number; now?: () => number; storagePath?: string } = {},
  ) {
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_POINTS_LEDGER_ENTRIES)
    this.retentionMs = options.retentionMs ?? POINTS_LEDGER_RETENTION_MS
    this.now = options.now ?? (() => Date.now())
    this.storagePath = options.storagePath
    if (this.storagePath !== undefined) this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (this.storagePath === undefined || !existsSync(this.storagePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.storagePath, 'utf8')) as { entries?: unknown }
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

  private saveToDisk(): Promise<void> {
    if (this.storagePath === undefined) return Promise.resolve()
    this.dirty = true
    // All callers, including a reset during rename, wait for the same drain.
    // Coalesce pending snapshots instead of queuing a full JSON copy per turn.
    return this.saving ??= this.flushSnapshots(this.storagePath)
  }

  private async flushSnapshots(path: string): Promise<void> {
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      while (this.dirty) {
        this.dirty = false
        const epoch = this.mutationEpoch
        try {
          const payload = JSON.stringify({ updatedAt: this.now(), entries: this.entries }) + '\n'
          await mkdir(dirname(path), { recursive: true })
          await writeFile(temp, payload, 'utf8')
          if (epoch !== this.mutationEpoch) {
            await unlinkAsync(temp)
            continue
          }
          await rename(temp, path)
          // Only a reset invalidates an already published snapshot. A normal
          // append must preserve it in case the next write fails.
          if (epoch !== this.mutationEpoch) await unlinkAsync(path)
        } catch {
          try { await unlinkAsync(temp) } catch { /* already gone */ }
          // Preserve the last valid file. A later save gets a fresh attempt.
        }
      }
    } finally {
      this.saving = undefined
    }
  }

  private pruneExpired(now: number): void {
    const cutoff = now - this.retentionMs
    if (this.entries.length === 0) return
    const filtered = this.entries.filter((e) => e.at >= cutoff)
    if (filtered.length !== this.entries.length) this.entries = filtered
  }

  private async startMeasurement(
    preflight: PointsPreflight | undefined,
    onClaim: (release: () => void) => void,
  ): Promise<{ before: number; readAfter: ReadPoints } | undefined> {
    // Injected readers own both sides of the measurement, even inside the shim.
    if (this.readRemainingPoints !== 'quota') {
      const before = await this.readRemainingPoints()
      if (before === undefined || !Number.isFinite(before)) return undefined
      return { before, readAfter: this.readRemainingPoints }
    }

    // Only legacy one-argument begin() may resolve the machine's account here.
    // A failed/missing preflight is not permission to retry with another source.
    const credentials = preflight === undefined ? loadDoubaoCredentials() : preflight.credentials
    if (!credentials?.ok) return undefined
    const resolveCredentials = preflight === undefined ? loadDoubaoCredentials : preflight.resolveCredentials
    const quota = preflight === undefined ? await fetchQuota({ credentials, resolveCredentials }) : preflight.quota
    if (!quota) return undefined
    const claimed = claimQuotaPreflight(quota, credentials, resolveCredentials)
    if (!claimed) return undefined
    onClaim(claimed.discard)
    const baseline = claimed.before
    if (!baseline) return undefined
    const before = remainingPointsOfQuota(baseline)
    if (before === undefined || !Number.isFinite(before)) return undefined
    return {
      before,
      readAfter: async () => {
        const after = await claimed.readAfter()
        return after && remainingPointsOfQuota(after)
      },
    }
  }

  /** Pass the shim's preflight even when it failed, to keep the turn account-bound. */
  begin(meta: { model: string; modelName: string }, preflight?: PointsPreflight): PointsCallHandle {
    const startAt = this.now()
    const id = `${startAt}-${++this.seq}`
    const epoch = this.mutationEpoch
    let discarded = false
    let release: (() => void) | undefined
    // A supplied preflight is claimed synchronously. Release it in discard()
    // before the next turn can sample the balance, even in the same tick.
    const measurement = this.startMeasurement(preflight, discard => {
      if (discarded || epoch !== this.mutationEpoch) discard()
      else release = discard
    }).catch(() => undefined)
    let completion: Promise<void> | undefined

    const finish = async (stats: Parameters<PointsCallHandle['complete']>[0]) => {
      const baseline = await measurement
      if (discarded || epoch !== this.mutationEpoch) {
        release?.()
        return
      }
      let after: number | undefined
      try {
        if (baseline) after = await baseline.readAfter()
      } catch {
        // A failed after-read does not erase a successful model call.
      } finally {
        release?.()
      }
      if (discarded || epoch !== this.mutationEpoch) return
      const points = baseline && after !== undefined && Number.isFinite(after) && after <= baseline.before
        ? Math.round(baseline.before - after)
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
      this.entries.unshift(entry)
      this.pruneExpired(this.now())
      if (this.entries.length > this.maxEntries) {
        this.entries.length = this.maxEntries
      }
      await this.saveToDisk()
    }

    return {
      complete: stats => completion ??= finish(stats),
      discard: () => {
        if (discarded) return
        discarded = true
        release?.()
      },
    }
  }

  clear(): void {
    this.mutationEpoch++
    this.entries = []
    // Remove the old publication synchronously so readers cannot observe it
    // while a previously started rename is still waiting on the filesystem.
    if (this.storagePath !== undefined) {
      try { unlinkSync(this.storagePath) } catch { /* already gone */ }
    }
    void this.saveToDisk()
  }

  view(now = this.now()): PointsUsageView {
    this.pruneExpired(now)
    const measured = this.entries.filter((e) => e.points !== null)
    const totalMeasuredPoints = measured.reduce((sum, e) => sum + (e.points ?? 0), 0)
    const startOfToday = new Date(now)
    startOfToday.setHours(0, 0, 0, 0)
    const todayCutoff = startOfToday.getTime()
    let todayCalls = 0
    let todayMeasuredCount = 0
    let todayMeasuredPoints = 0
    const modelMap = new Map<string, PointsUsageModelSummary>()
    for (const e of this.entries) {
      if (e.at >= todayCutoff) {
        todayCalls += 1
        if (e.points !== null) {
          todayMeasuredCount += 1
          todayMeasuredPoints += e.points
        }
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
      todayMeasuredCount,
      todayMeasuredPoints,
      byModel,
      entries: [...this.entries],
    }
  }
}

const defaultPointsUsageLedger = new PointsUsageLedger('quota', { storagePath: pointsLedgerFilePath() })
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
