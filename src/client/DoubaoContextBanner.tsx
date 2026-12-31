/** L3 composer slot: discover native tasks on every provider; render nothing when idle. */
import { useEffect, useState } from 'react'
import { isDoubaoProviderId, useObservedTriggerModel } from './DoubaoCatalogStore.ts'
import { computePointsBalance, useDoubaoPoints } from './DoubaoPointsControl.tsx'
import { ensureDoubaoStyles, type ComposerRightSlotProps } from './DoubaoRateControls.tsx'
import { TASK_INPUT_LIMIT, useDoubaoTasks, validTaskInput } from './DoubaoTaskStore.ts'
import { SparkPointsIcon } from './icons.tsx'

export { refreshDoubaoTasks, setDoubaoTasksSnapshotForTests } from './DoubaoTaskStore.ts'

function formatElapsedShort(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

export function DoubaoContextBanner({ sessionId, useProjection, t }: ComposerRightSlotProps) {
  const projected = useProjection?.('modelSelection')
  const observed = useObservedTriggerModel(sessionId)
  const selection = projected?.next ?? projected?.lastUsed ?? observed
  const isDoubao = isDoubaoProviderId(selection?.provider)
  const quota = useDoubaoPoints()
  const [dismissedLow, setDismissedLow] = useState<string | null>(null)
  useEffect(ensureDoubaoStyles, [])

  // Native skills can be invoked by other models even with the L2 trigger hidden.
  const { store, snapshot, busy, cancelling, result, review, edit } = useDoubaoTasks(sessionId)
  const active = snapshot?.activeTasks ?? []
  const plan = snapshot?.pendingPlan
  const goal = snapshot?.activeGoal
  const locked = busy || cancelling
  const editingPlan = edit?.kind === 'plan'
  const stale = edit && (editingPlan
    ? edit.sessionId !== plan?.sessionId || edit.version !== plan.updatedAt
    : edit.sessionId !== goal?.sessionId || edit.version !== goal.startedAt)

  const submitEdit = () => {
    if (!edit || stale || locked || !validTaskInput(edit.text)) return
    const { sessionId, version, text } = edit
    void store.post(edit.kind === 'plan'
      ? { action: 'revise-plan', sessionId, updatedAt: version, feedback: text.trim() }
      : { action: 'set-goal', sessionId, startedAt: version, objective: text.trim() })
  }

  if (active.length || plan || goal || edit || locked || result) {
    const kind = active.length ? 'task' : plan ? 'plan' : goal ? 'goal' : 'result'
    return (
      <div className="dbq-banner dbq-banner-info" role="region" data-banner-kind={kind}>
        {active.map(task => (
          <div className="dbq-banner-row" key={task.id}>
            <span className="dbq-banner-main">
              <span className="dbq-dot dbq-dot-pulse" aria-hidden="true" />
              <span className="dbq-banner-text">
                {t('banner.taskRunning', { label: task.label, elapsed: formatElapsedShort(task.elapsedMs) })}
              </span>
            </span>
            <button
              type="button" className="dbq-banner-btn dbq-banner-btn-danger" disabled={cancelling}
              onClick={() => void store.post({ action: 'cancel', id: task.id })}
            >
              {t('banner.cancelTask')}
            </button>
          </div>
        ))}
        {busy && active.length === 0 && <div role="status">{t('banner.working')}</div>}
        {result && (
          <div className="dbq-banner-row">
            <div className="dbq-workflow-output" role={result.ok ? 'status' : 'alert'}>
              {result.text || t(result.ok ? 'banner.actionDone' : 'banner.actionFailed')}
            </div>
            <button type="button" className="dbq-banner-btn" onClick={() => store.closeResult()}>
              {t('banner.closeResult')}
            </button>
          </div>
        )}
        {plan && (
          <>
            <div className="dbq-banner-row">
              <span className="dbq-banner-main">
                <span className="dbq-dot" aria-hidden="true" />
                <span className="dbq-banner-text">
                  {plan.summary.trim() === plan.text?.trim()
                    ? t('banner.planTitle')
                    : t('banner.planReady', { summary: plan.summary })}
                </span>
              </span>
              <span className="dbq-banner-actions">
                {review ? (
                  <button type="button" className="dbq-banner-btn" onClick={() => store.closeReview()}>
                    {t(result ? 'banner.hidePlan' : 'banner.closeResult')}
                  </button>
                ) : (
                  <button
                    type="button" className="dbq-banner-btn" disabled={!plan.text?.trim()}
                    onClick={() => store.viewPlan(plan)}
                  >
                    {t('banner.viewPlan')}
                  </button>
                )}
                <button
                  type="button" className="dbq-banner-btn" disabled={locked || !!edit}
                  onClick={() => store.draft({ edit: { kind: 'plan', sessionId: plan.sessionId, version: plan.updatedAt, text: '' } })}
                >
                  {t('banner.revisePlan')}
                </button>
                <button
                  type="button" className="dbq-banner-btn" disabled={locked}
                  onClick={() => void store.post({ action: 'dismiss-plan', sessionId: plan.sessionId, updatedAt: plan.updatedAt })}
                >
                  {t('banner.dismissPlan')}
                </button>
              </span>
            </div>
            {review && <div className="dbq-workflow-output" tabIndex={0}>{review.text}</div>}
            <div className="dbq-banner-row">
              <span className="dbq-workflow-note">{t(review || plan.text?.trim() ? 'banner.reviewNote' : 'banner.noPlanText')}</span>
              <button
                type="button" className="dbq-banner-btn dbq-banner-btn-primary"
                disabled={locked || !review || editingPlan}
                onClick={() => void store.post({ action: 'approve-plan', sessionId: plan.sessionId, updatedAt: plan.updatedAt })}
              >
                {t('banner.approvePlan')}
              </button>
            </div>
          </>
        )}
        {goal && (
          <div className="dbq-banner-row">
            <span className="dbq-banner-main">
              <span className="dbq-dot dbq-ok" aria-hidden="true" />
              <span className="dbq-banner-text" title={goal.objective}>{t('banner.goalActive', { objective: goal.objective })}</span>
            </span>
            <span className="dbq-banner-actions">
              <button
                type="button" className="dbq-banner-btn" disabled={locked || !!edit}
                onClick={() => store.draft({ edit: { kind: 'goal', sessionId: goal.sessionId, version: goal.startedAt, text: goal.objective } })}
              >
                {t('banner.editGoal')}
              </button>
              <button
                type="button" className="dbq-banner-btn dbq-banner-btn-danger" disabled={locked}
                onClick={() => void store.post({ action: 'delete-goal', sessionId: goal.sessionId, startedAt: goal.startedAt })}
              >
                {t('banner.deleteGoal')}
              </button>
            </span>
          </div>
        )}
        {/* The composer insertion helper excludes .dbq-card editors from template targets. */}
        {edit && (
          <div className="dbq-card dbq-banner-revise">
            <textarea
              className="dbq-banner-input" rows={2} maxLength={TASK_INPUT_LIMIT}
              aria-label={t(editingPlan ? 'banner.revisePlan' : 'banner.editGoal')}
              placeholder={t(editingPlan ? 'banner.revisePlaceholder' : 'banner.objective')}
              value={edit.text} disabled={locked} readOnly={!!stale}
              onChange={event => store.draft({ edit: { ...edit, text: event.currentTarget.value } })}
              onKeyDown={event => event.stopPropagation()}
            />
            {stale && <div role="alert">{t('banner.staleEdit')}</div>}
            {!editingPlan && <span className="dbq-workflow-note">{t('banner.updateNote')}</span>}
            <div className="dbq-banner-row">
              <span className="dbq-workflow-note">{edit.text.length}/{TASK_INPUT_LIMIT}</span>
              <span className="dbq-banner-actions">
                <button type="button" className="dbq-banner-btn" disabled={locked} onClick={() => store.draft({ edit: null })}>
                  {t('banner.cancelEdit')}
                </button>
                <button
                  type="button" className="dbq-banner-btn dbq-banner-btn-primary"
                  disabled={locked || !!stale || !validTaskInput(edit.text)} onClick={submitEdit}
                >
                  {t(editingPlan ? 'banner.submitRevise' : 'banner.updateGoal')}
                </button>
              </span>
            </div>
          </div>
        )}
      </div>
    )
  }

  const mainWindow = quota?.windows?.package ?? quota?.windows?.incentive?.[0] ?? quota?.windows?.fiveHour ?? quota?.windows?.weekly
  const remainPct = mainWindow?.remainingPercent
  if (!isDoubao || dismissedLow === (sessionId ?? '') || computePointsBalance(quota) === null || remainPct == null || remainPct > 5) return null
  return (
    <div className="dbq-banner dbq-banner-warn" role="alert" data-banner-kind="low-points">
      <div className="dbq-banner-row">
        <span className="dbq-banner-main">
          <SparkPointsIcon size={13} className="dbq-spark-gold" />
          <span className="dbq-banner-text">{t('banner.lowPoints', { percent: Math.max(0, Math.round(remainPct)) })}</span>
        </span>
        <button type="button" className="dbq-banner-btn" onClick={() => setDismissedLow(sessionId ?? '')}>
          {t('banner.dismiss')}
        </button>
      </div>
    </div>
  )
}
