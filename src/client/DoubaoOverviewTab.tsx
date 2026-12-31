import { useCallback, useEffect, useState, type ReactElement } from 'react'
import {
  DOUBAO_QUOTA_PATH,
  clampPercent,
  classifyQuotaView,
  formatCountdown,
  type DoubaoAccountState,
  type DoubaoQuotaView,
  type DoubaoQuotaWindowView,
} from './contract.ts'
import { WRITE_HEADERS } from './DoubaoCardSettings.ts'
import { DoubaoCheckinSection, type CheckinState } from './DoubaoCheckinSection.tsx'
import { DoubaoAuthSection, type AuthSession } from './DoubaoLogin.tsx'
import { formatPointsNumber } from './DoubaoPointsControl.tsx'
import { DoubaoSessionStats, useSessionStats } from './DoubaoSessionStats.tsx'
import type { Translate } from './locales.ts'

/** How often the local clock ticks, so countdowns move without any request. */
const TICK_MS = 1000

async function readQuotaResponse(response: Response): Promise<DoubaoQuotaView> {
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: unknown } | null
    const message = typeof detail?.error === 'string' && detail.error !== ''
      ? detail.error
      : `HTTP ${String(response.status)}`
    throw new Error(message)
  }
  return (await response.json()) as DoubaoQuotaView
}

async function fetchQuota(signal: AbortSignal): Promise<DoubaoQuotaView> {
  const response = await fetch(DOUBAO_QUOTA_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    signal,
    headers: { accept: 'application/json' },
  })
  return readQuotaResponse(response)
}

async function refreshQuota(signal?: AbortSignal): Promise<DoubaoQuotaView> {
  const response = await fetch(DOUBAO_QUOTA_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
    headers: { accept: 'application/json', ...WRITE_HEADERS },
  })
  return readQuotaResponse(response)
}

/** Initial reads settle independently; a manual refresh updates both snapshots. */
export function useQuotaOverview(setBusy: (busy: boolean) => void) {
  const [quota, setQuota] = useState<DoubaoQuotaView | undefined>(undefined)
  const [quotaLoading, setQuotaLoading] = useState(true)
  const [quotaFetchError, setQuotaFetchError] = useState<string | null>(null)
  const stats = useSessionStats()
  const { onRefreshStats } = stats

  // Read once on open (strictly zero background polling in the settings card).
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const loadQuota = async (): Promise<void> => {
      try {
        const quotaView = await fetchQuota(controller.signal)
        if (!alive) return
        setQuota(quotaView)
        setQuotaFetchError(null)
      } catch (error: unknown) {
        if (!alive || controller.signal.aborted) return
        setQuotaFetchError((error as Error)?.message ?? 'unknown error')
      } finally {
        if (alive && !controller.signal.aborted) setQuotaLoading(false)
      }
    }
    void loadQuota()
    return () => {
      alive = false
      controller.abort()
    }
  }, [])

  const onRefresh = useCallback(async (): Promise<void> => {
    setBusy(true)
    setQuotaLoading(true)
    setQuotaFetchError(null)
    // Never hold a stats snapshot until the (potentially much slower) quota request settles.
    void onRefreshStats()
    try {
      setQuota(await refreshQuota())
    } catch (error: unknown) {
      setQuotaFetchError((error as Error)?.message ?? 'unknown error')
    } finally {
      setQuotaLoading(false)
      setBusy(false)
    }
  }, [setBusy, onRefreshStats])

  return { quota, quotaLoading, quotaFetchError, onRefresh, stats }
}

function instantLabel(t: Translate, resetsInMs: number | null | undefined, kind: 'reset' | 'expire'): string {
  if (resetsInMs !== null && resetsInMs !== undefined) {
    return kind === 'expire'
      ? t('quota.expiresIn', { time: formatCountdown(resetsInMs) })
      : t('quota.resetsIn', { time: formatCountdown(resetsInMs) })
  }
  return t('quota.resetUnknown')
}

function QuotaBar({ label, window, instantKind = 'reset', t, now }: {
  label: string
  window: DoubaoQuotaWindowView
  instantKind?: 'reset' | 'expire'
  t: Translate
  now: number
}): ReactElement {
  const { usedPercent, resetsAt, resetsInMs, usedAmount, totalAmount } = window
  // Incentive windows expire; only reset windows can start on first use.
  const startsOnUse = instantKind === 'reset' && window.startsOnUse
  if (usedPercent === undefined) {
    return (
      <div className="dbq-row">
        <div className="dbq-row-head">
          <span className="dbq-label">{label}</span>
          <span className="dbq-meta">{t('quota.windowMissing')}</span>
        </div>
      </div>
    )
  }
  const used = clampPercent(usedPercent)
  const percent = clampPercent(100 - used)
  const instantMs =
    resetsAt !== null && resetsAt !== undefined && resetsAt > 0 ? Math.max(0, resetsAt - now) : null
  const liveMs = instantMs ?? resetsInMs
  const remainingAmount =
    totalAmount !== null && totalAmount !== undefined && totalAmount > 0
      ? Math.max(0, totalAmount - (usedAmount ?? 0))
      : null
  const tone = percent <= 0 ? ' dbq-full' : percent <= 20 ? ' dbq-warn' : ''
  return (
    <div className="dbq-row">
      <div className="dbq-row-head">
        <span className="dbq-label">{label}</span>
        <span className="dbq-figure">
          {remainingAmount !== null
            ? t('quota.remainingAmount', {
                remaining: remainingAmount,
                total: totalAmount ?? 0,
              })
            : t('quota.remainingPercent', { percent })}
        </span>
      </div>
      <div
        className="dbq-bar"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuetext={t('quota.remainingPercent', { percent })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
      >
        <div className={`dbq-fill${tone}`} style={{ width: `${percent}%` }} />
      </div>
      <div className="dbq-row-foot">
        <span className="dbq-meta">
          {startsOnUse === true && (liveMs === null || liveMs === undefined)
            ? t('quota.startsOnUse')
            : instantLabel(t, liveMs, instantKind)}
        </span>
        {remainingAmount !== null && (
          <span className="dbq-figure-sub">{t('quota.usedAmounts', { used: usedAmount ?? used, total: totalAmount ?? 0 })}</span>
        )}
      </div>
      <span className="dbq-meta" hidden>{`now=${now}`}</span>
    </div>
  )
}

export function DoubaoOverviewTab({ active, t, canWrite, busy, overview, session, checkin }: {
  active: boolean
  t: Translate
  canWrite: boolean
  busy: boolean
  overview: ReturnType<typeof useQuotaOverview>
  session: AuthSession
  checkin: CheckinState
}): ReactElement | null {
  const [now, setNow] = useState<number>(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])
  if (!active) return null

  const { quota, quotaLoading, quotaFetchError, onRefresh, stats } = overview
  const { auth } = session
  const state: DoubaoAccountState = classifyQuotaView(quota, {
    loading: quotaLoading && quota === undefined,
    auth,
    routeError: quotaFetchError,
  })
  const stateText = t(`account.${state}`)
  const stateTone = state === 'ok'
    ? ' dbq-ok'
    : state === 'loading'
      ? ''
      : state === 'exhausted' || state === 'network' ? ' dbq-bad' : ' dbq-warn'
  const hasQuotaGuidance = state === 'dpapi_timeout' || state === 'request_rejected' || state === 'risk_challenge' || state === 'quota_throttled'
  const quotaFailure = quotaFetchError ?? quota?.error ?? null
  const refresh = () => {
    void onRefresh()
    // Retry only reads affected by the same local timeout, never a login or sign-in.
    if (auth?.errorKind === 'dpapi_timeout' && !session.authBusy && !session.authLoading) void session.loadAuth()
    if (checkin.checkin?.reason === 'dpapi_timeout') void checkin.loadCheckin(true)
  }

  return (
    <>
      <div className="dbq-section">
        <div className="dbq-section-title">
          <span>{t('quota.plan')}</span>
          <span className="dbq-count">{quota?.plan ?? '—'}</span>
        </div>
        {quota?.available !== null && quota?.available !== undefined && (
          <div className="dbq-row">
            <div className="dbq-row-head">
              <span className="dbq-label">{t('quota.available')}</span>
              <span className="dbq-figure">{quota.available.toLocaleString('en-US')}</span>
            </div>
            {(quota.balanceUsage?.length ?? 0) > 0 && (
              <div className="dbq-balance-split">
                {(quota.balanceUsage ?? []).map((b, i) => (
                  <span key={`${b.title}-${i}`} className="dbq-balance-pill">
                    <span>{b.title}</span>
                    {b.usedAmount !== undefined && b.totalAmount !== undefined && (
                      <span>{`${formatPointsNumber(Math.max(0, b.totalAmount - b.usedAmount))} / ${formatPointsNumber(b.totalAmount)}`}</span>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
        {quota?.windows.package != null && (
          <QuotaBar label={t('quota.package')} window={quota.windows.package} t={t} now={now} />
        )}
        {(quota?.windows.incentive ?? []).map((window, index) => (
          <QuotaBar
            key={`incentive-${index}`}
            label={window.label ?? t('quota.incentive')}
            window={window}
            instantKind="expire"
            t={t}
            now={now}
          />
        ))}
        {quota?.windows.fiveHour != null && (
          <QuotaBar label={t('quota.fiveHour')} window={quota.windows.fiveHour} t={t} now={now} />
        )}
        {quota?.windows.weekly != null && (
          <QuotaBar label={t('quota.weekly')} window={quota.windows.weekly} t={t} now={now} />
        )}
        {quotaFailure && (
          <div className="dbq-note dbq-error">
            {hasQuotaGuidance && !quotaFetchError ? stateText : t('quota.fetchFailed', { reason: quotaFailure })}
          </div>
        )}
        <div className="dbq-actions">
          <button type="button" className="dbq-btn" onClick={refresh} disabled={busy || quotaLoading}>
            {busy ? t('quota.refreshing') : t('quota.refresh')}
          </button>
          <span className="dbq-note">{t('quota.autoNote')}</span>
        </div>
      </div>
      <DoubaoCheckinSection t={t} canWrite={canWrite} state={checkin} />
      <DoubaoSessionStats t={t} state={stats} />
      <DoubaoAuthSection
        t={t}
        canWrite={canWrite}
        session={session}
        overview={{ stateText, stateTone, profile: quota?.profile, error: quota === undefined ? quotaFetchError : null }}
      />
    </>
  )
}
