import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { DOUBAO_AUTO_CHECKIN_FIELD, autoCheckinOf, type DoubaoCheckinView } from './contract.ts'
import { useBooleanSetting, type CardSettings } from './DoubaoCardSettings.ts'
import { checkinState, getCheckinSnapshot, isCheckinBusy, postCheckin, refreshCheckin, subscribeCheckin } from './DoubaoCheckinStore.ts'
import { GiftCheckinIcon } from './icons.tsx'
import type { DoubaoCardKey, Translate } from './locales.ts'

function failureReason(reason: string | null, t: Translate): string {
  const key = `checkin.reason.${reason ?? 'upstream_error'}` as DoubaoCardKey
  const text = t(key)
  return text === key ? t('checkin.reason.upstream_error') : text
}

/** Human-readable auto-checkin status line under the toggle (pure & testable). */
export function autoCheckinStatusText(
  view: DoubaoCheckinView | undefined,
  t: Translate,
): { text: string; error: boolean } | null {
  const auto = view?.auto
  if (auto === undefined || !auto.enabled) return null
  const state = checkinState(view)
  if (state === 'signed') {
    const automatic = auto.outcome === 'signed' && auto.attempts > 0
    return { text: t(automatic ? 'checkin.auto.lastSigned' : 'checkin.signed'), error: false }
  }
  if (state === 'client_required') {
    const reason = t('checkin.reason.client_required')
    return { text: auto.done && auto.reason === 'client_required' ? t('checkin.auto.clientRequired', { reason }) : reason, error: true }
  }
  if (auto.outcome === 'failed') {
    return { text: t('checkin.auto.lastFailed', { reason: failureReason(auto.reason, t) }), error: true }
  }
  if (auto.attempts > 0) return { text: t('checkin.auto.retrying', { attempts: auto.attempts }), error: false }
  return { text: t('checkin.auto.pending'), error: false }
}

/** Shared by the header shortcut and the full daily check-in section. */
export function useCheckin(t: Translate, settings: CardSettings) {
  const [checkin, setCheckin] = useState(getCheckinSnapshot)
  const [checkinBusy, setCheckinBusy] = useState(isCheckinBusy)
  const [checkinNotice, setCheckinNotice] = useState<string | null>(null)
  const auto = useBooleanSetting(settings, DOUBAO_AUTO_CHECKIN_FIELD, autoCheckinOf, t)

  useEffect(() => {
    const sync = () => {
      const next = getCheckinSnapshot()
      setCheckin(next)
      setCheckinBusy(isCheckinBusy())
      const state = checkinState(next)
      if (!next || state === 'signed' || state === 'client_required') setCheckinNotice(null)
    }
    const unsubscribe = subscribeCheckin(sync)
    sync()
    void refreshCheckin()
    return unsubscribe
  }, [])

  const onSignin = useCallback(async (): Promise<void> => {
    setCheckinNotice(null)
    try {
      const outcome = await postCheckin()
      if (!outcome || outcome.reason === 'client_required') return
      if (!outcome.ok) {
        const baseReason = failureReason(outcome.reason, t)
        const codeSuffix = outcome.reason === 'upstream_error' && outcome.detail !== null && /^code \d+$/.test(outcome.detail)
          ? ` (${outcome.detail})`
          : ''
        setCheckinNotice(t('checkin.failed', {
          reason: `${baseReason}${codeSuffix}`,
        }))
      } else if (outcome.alreadySigned) {
        setCheckinNotice(t('checkin.already'))
      } else {
        setCheckinNotice(t('checkin.success', { amount: outcome.rewardAmount }))
      }
      if (!outcome.view) await refreshCheckin()
    } catch {
      setCheckinNotice(t('checkin.reason.network_error'))
    }
  }, [t])

  return { checkin, checkinBusy, checkinNotice, onSignin, loadCheckin: refreshCheckin, auto }
}

export type CheckinState = ReturnType<typeof useCheckin>

export function DoubaoCheckinSection({ t, canWrite, state }: {
  t: Translate
  canWrite: boolean
  state: CheckinState
}): ReactElement {
  const { checkin, checkinBusy, checkinNotice, onSignin, loadCheckin, auto } = state
  const { checked: autoOn, toggle: onToggleAuto, error: autoError } = auto
  const dailyState = checkinState(checkin)
  const clientOnly = dailyState === 'client_required'
  const status = autoCheckinStatusText(checkin, t)
  const showDetailTimeout = dailyState === 'unknown' && checkin?.reason === 'dpapi_timeout'
    && checkinNotice === null && !(status && checkin.auto?.outcome === 'failed' && checkin.auto.reason === checkin.reason)
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span className="dbq-section-title-left">
          <GiftCheckinIcon size={13} />
          <span>{t('checkin.title')}</span>
        </span>
        <span className="dbq-count">
          {checkin === undefined
            ? '—'
            : dailyState === 'signed'
              ? t('checkin.signed')
              : checkin.state === 'unsigned'
                ? t('checkin.unsigned')
                : t('checkin.unknown')}
        </span>
      </div>
      {checkin !== undefined && (
        <div className="dbq-row">
          <div className="dbq-row-head">
            <span className="dbq-label">
              {showDetailTimeout
                ? t('checkin.reason.dpapi_timeout')
                : checkin.continuousDays !== null
                  ? t('checkin.continuous', { days: checkin.continuousDays })
                  : t('checkin.unknown')}
            </span>
            <span className="dbq-figure">
              {checkin.totalEarned !== null ? t('checkin.earned', { amount: checkin.totalEarned }) : ''}
            </span>
          </div>
          {checkin.claimableCount > 0 && (
            <div className="dbq-row-foot">
              <span className="dbq-note">
                {t('checkin.claimable', { count: checkin.claimableCount })}
              </span>
            </div>
          )}
        </div>
      )}
      {clientOnly ? (
        <div className="dbq-error" role="status">{status?.text ?? t('checkin.reason.client_required')}</div>
      ) : checkinNotice !== null && <div className="dbq-note">{checkinNotice}</div>}
      <div className="dbq-actions">
        <button
          type="button"
          className={dailyState === 'unsigned' ? 'dbq-btn dbq-btn-gold' : 'dbq-btn'}
          onClick={() => void onSignin()}
          disabled={checkinBusy || dailyState === 'signed' || clientOnly}
        >
          {clientOnly ? t('checkin.clientOnly') : dailyState === 'signed' ? t('checkin.signed')
            : checkinBusy ? t('checkin.signing') : t('checkin.button')}
        </button>
        <button
          type="button"
          className="dbq-btn"
          onClick={() => void loadCheckin(true)}
          disabled={checkinBusy}
        >
          {t('checkin.refresh')}
        </button>
      </div>
      <label className="dbq-model">
        <input
          type="checkbox"
          checked={autoOn}
          disabled={!canWrite}
          onChange={event => void onToggleAuto(event.currentTarget.checked)}
        />
        <span className="dbq-model-main">
          <span className="dbq-model-name"><span>{t('checkin.auto.toggle')}</span></span>
          {!clientOnly && <span className="dbq-model-desc">{autoOn ? t('checkin.auto.note') : t('checkin.auto.offNote')}</span>}
        </span>
      </label>
      {!clientOnly && status !== null && <div className={status.error ? 'dbq-error' : 'dbq-note'}>{status.text}</div>}
      {autoError !== null && <span className="dbq-error">{autoError}</span>}
    </div>
  )
}
