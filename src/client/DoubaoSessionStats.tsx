import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { DOUBAO_STATS_PATH, formatCompactTokens, type DoubaoStatsView } from './contract.ts'
import { useCliAccount } from './DoubaoCliAccount.ts'
import { WRITE_HEADERS } from './DoubaoCardSettings.ts'
import type { Translate } from './locales.ts'

type StatsAction = 'refresh' | 'reset'

async function requestStats(action: StatsAction, signal: AbortSignal): Promise<DoubaoStatsView> {
  const response = await fetch(DOUBAO_STATS_PATH, {
    credentials: 'same-origin',
    signal,
    ...(action === 'reset' ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
      body: JSON.stringify({ action: 'reset' }),
    } : { method: 'GET', headers: { accept: 'application/json' } }),
  })
  if (!response.ok) throw new Error('Stats request failed')
  const data = await response.json() as DoubaoStatsView
  const totals = data?.totals
  // A malformed response is not an empty snapshot. Stage timings are optional on older hosts.
  if (data?.ok !== true || !totals || ![
    data.activeConversations, totals.requests, totals.succeeded, totals.failed, totals.continuations,
    totals.promptTokens, totals.completionTokens, totals.totalTokens, totals.uncachedInputTokens,
    totals.cachedInputTokens, totals.reasoningTokens,
  ].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid stats snapshot')
  return data
}

function averageTurnMs(totals: DoubaoStatsView['totals']): number | null {
  if (totals.avgDurationMs !== undefined) return totals.avgDurationMs
  // Legacy snapshots fold failed requests into totalDurationMs, with no separate subtotal.
  return totals.failed === 0 && totals.succeeded > 0
    ? Math.round(totals.totalDurationMs / totals.succeeded)
    : null
}

function isTimingMs(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0
}

function formatLatencyMs(ms: number | null): string {
  if (!isTimingMs(ms)) return '--'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

function StatsTimings({ stats, t }: { stats: DoubaoStatsView; t: Translate }): ReactElement | null {
  const { lastTurn, totals } = stats
  const { timingSamples = 0, totalQueueMs, totalUpstreamMs, totalDeliveryMs } = totals
  const last = lastTurn != null
    && isTimingMs(lastTurn.queueMs) && isTimingMs(lastTurn.upstreamMs) && isTimingMs(lastTurn.deliveryMs)
    && lastTurn.queueMs + lastTurn.upstreamMs + lastTurn.deliveryMs === lastTurn.durationMs
    ? t('stats.timingBreakdown', {
        label: t('stats.lastTiming', { duration: formatLatencyMs(lastTurn.durationMs) }),
        queue: formatLatencyMs(lastTurn.queueMs),
        upstream: formatLatencyMs(lastTurn.upstreamMs),
        delivery: formatLatencyMs(lastTurn.deliveryMs),
      })
    : null
  // A single measured turn would repeat the exact same breakdown twice.
  const average = Number.isSafeInteger(timingSamples) && timingSamples <= totals.succeeded
    && timingSamples > (last === null ? 0 : 1)
    && isTimingMs(totalQueueMs) && isTimingMs(totalUpstreamMs) && isTimingMs(totalDeliveryMs)
    ? t('stats.timingBreakdown', {
        label: t('stats.avgTiming', { count: timingSamples }),
        queue: formatLatencyMs(totalQueueMs / timingSamples),
        upstream: formatLatencyMs(totalUpstreamMs / timingSamples),
        delivery: formatLatencyMs(totalDeliveryMs / timingSamples),
      })
    : null
  if (average === null && last === null) return null
  return (
    <div className="dbq-note">
      {average !== null && <div>{average}</div>}
      {last !== null && <div>{last}</div>}
    </div>
  )
}

function formatRatePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '--'
  return `${Math.round(rate * 100)}%`
}

/** All stats reads share one owner. A reset supersedes reads and cannot be superseded. */
export function useSessionStats() {
  const account = useCliAccount()
  const [snapshot, setSnapshot] = useState<{ owner: AbortSignal; stats: DoubaoStatsView }>()
  const stats = snapshot?.owner === account.signal ? snapshot.stats : undefined
  const [pending, setPending] = useState<StatsAction | null>(null)
  const [error, setError] = useState<'stats.loadFailed' | 'stats.resetFailed' | null>(null)
  const active = useRef<{ action: StatsAction; controller: AbortController } | null>(null)

  const request = useCallback(async (action: StatsAction): Promise<void> => {
    if (account.pending || account.signal.aborted || active.current?.action === 'reset') return
    active.current?.controller.abort()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, account.signal])
    active.current = { action, controller }
    setPending(action)
    setError(null)
    try {
      const next = await requestStats(action, signal)
      if (!signal.aborted) setSnapshot({ owner: account.signal, stats: next })
    } catch {
      if (!signal.aborted) setError(action === 'reset' ? 'stats.resetFailed' : 'stats.loadFailed')
    } finally {
      if (active.current?.controller === controller) {
        active.current = null
        setPending(null)
      }
    }
  }, [account])

  const onRefreshStats = useCallback(() => request('refresh'), [request])
  const onResetStats = useCallback(() => request('reset'), [request])
  useEffect(() => {
    if (account.pending) {
      setSnapshot(undefined)
      setError(null)
      setPending(null)
      return
    }
    void onRefreshStats()
    return () => {
      active.current?.controller.abort()
      active.current = null
    }
  }, [account, onRefreshStats])

  return { stats, pending, error, onRefreshStats, onResetStats }
}

export function DoubaoSessionStats({ t, state }: {
  t: Translate
  state: ReturnType<typeof useSessionStats>
}): ReactElement {
  const { stats, pending, error, onRefreshStats, onResetStats } = state
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('stats.title')}</span>
        <span className="dbq-count">
          {stats === undefined
            ? '—'
            : t('stats.sessionsActive', { count: stats.activeConversations })}
        </span>
      </div>
      {error !== null && <div role="alert" className="dbq-error">{t(error)}</div>}
      {stats === undefined ? null : stats.totals.requests === 0 ? (
        <div className="dbq-note">{t('stats.empty')}</div>
      ) : (
        <>
          <div className="dbq-kpi-grid">
            <div className="dbq-kpi">
              <span className="dbq-kpi-label">{t('stats.requestsLabel')}</span>
              <span className="dbq-kpi-val">
                {t('stats.requestsValue', {
                  succeeded: stats.totals.succeeded,
                  continuations: stats.totals.continuations,
                  failed: stats.totals.failed,
                })}
              </span>
            </div>
            <div className="dbq-kpi">
              <span className="dbq-kpi-label">{t('stats.totalTokensLabel')}</span>
              <span className="dbq-kpi-val">
                {t('stats.totalTokensValue', {
                  total: formatCompactTokens(stats.totals.totalTokens),
                  input: formatCompactTokens(stats.totals.promptTokens),
                  output: formatCompactTokens(stats.totals.completionTokens),
                })}
              </span>
              <span className="dbq-kpi-sub">
                {t('stats.cacheHitRate', { rate: formatRatePercent(stats.totals.cacheHitRate) })}
              </span>
            </div>
            <div className="dbq-kpi">
              <span className="dbq-kpi-label">{t('stats.latencyLabel')}</span>
              <span className="dbq-kpi-val">
                {t('stats.latencyValue', {
                  ttft: formatLatencyMs(stats.totals.avgTtftMs),
                  duration: formatLatencyMs(averageTurnMs(stats.totals)),
                })}
              </span>
            </div>
          </div>
          <StatsTimings stats={stats} t={t} />
          <div className="dbq-note">
            {t('stats.tokenBreakdown', {
              uncached: formatCompactTokens(stats.totals.uncachedInputTokens),
              cached: formatCompactTokens(stats.totals.cachedInputTokens),
              reasoning: formatCompactTokens(stats.totals.reasoningTokens),
            })}
          </div>
          {stats.lastTurn?.upstreamContextWindow != null && (
            <div className="dbq-row">
              <div className="dbq-row-head">
                <span className="dbq-label">{t('stats.upstreamWindowLabel')}</span>
                <span className="dbq-meta">
                  {t('stats.upstreamWindowValue', {
                    used: formatCompactTokens(stats.lastTurn.upstreamContextWindow.totalUsed),
                    window: formatCompactTokens(stats.lastTurn.upstreamContextWindow.totalWindowSize),
                    system: formatCompactTokens(stats.lastTurn.upstreamContextWindow.systemPrompt),
                    messages: formatCompactTokens(stats.lastTurn.upstreamContextWindow.messages),
                    tools: formatCompactTokens(stats.lastTurn.upstreamContextWindow.tools),
                  })}
                </span>
              </div>
            </div>
          )}
        </>
      )}
      <div className="dbq-actions">
        <button type="button" className="dbq-btn" onClick={() => void onRefreshStats()} disabled={pending !== null}>
          {pending === 'refresh' ? t('stats.refreshing') : t('stats.refresh')}
        </button>
        <button
          type="button"
          className="dbq-btn"
          onClick={() => void onResetStats()}
          disabled={pending === 'reset' || (stats?.totals.requests ?? 0) === 0}
        >
          {pending === 'reset' ? t('stats.resetting') : t('stats.reset')}
        </button>
        <span className="dbq-note">{t('stats.note')}</span>
      </div>
    </div>
  )
}
