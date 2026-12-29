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
import { fetchQuota, type DoubaoQuota } from './doubao-quota.ts'
import { loadDoubaoCredentials } from './doubao-auth.ts'

export const MAX_POINTS_LEDGER_ENTRIES = 100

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
  private readonly now: () => number
  private seq = 0

  constructor(
    private readonly readRemainingPoints: () => Promise<number | undefined>,
    options: { maxEntries?: number; now?: () => number } = {},
  ) {
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_POINTS_LEDGER_ENTRIES)
    this.now = options.now ?? (() => Date.now())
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
        this.entries.unshift(entry)
        if (this.entries.length > this.maxEntries) {
          this.entries.length = this.maxEntries
        }
      },
      discard: () => {
        discarded = true
      },
    }
  }

  clear(): void {
    this.entries = []
  }

  view(now = this.now()): PointsUsageView {
    const measured = this.entries.filter((e) => e.points !== null)
    const totalMeasuredPoints = measured.reduce((sum, e) => sum + (e.points ?? 0), 0)
    const modelMap = new Map<string, PointsUsageModelSummary>()
    for (const e of this.entries) {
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
})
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
