/**
 * L3 Conditional Context Banner (`conversation.input.above`).
 *
 * Renders ZERO DOM (`null`) when idle so it adds zero height or visual clutter
 * to the DSH composer. Appears as a slim 32px rounded strip ONLY when:
 *   1. An upstream long-running skill task (Seedance 2.5 / SeedMusic / Seedream / Office) is running
 *   2. A Doubao Plan is waiting for approval or revision
 *   3. A Doubao Goal session is active
 *   4. Doubao points balance drops into the critical danger zone (<= 5%)
 *
 * @module dsh-connect-doubao/client-context-banner
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  DOUBAO_TASKS_PATH,
  type DoubaoTasksSnapshotView,
} from './contract.ts'
import {
  isDoubaoProviderId,
  useObservedTriggerModel,
} from './DoubaoCatalogStore.ts'
import {
  computePointsBalance,
  useDoubaoPoints,
} from './DoubaoPointsControl.tsx'
import {
  ensureDoubaoStyles,
  type ComposerRightSlotProps,
} from './DoubaoRateControls.tsx'
import { SparkPointsIcon } from './icons.tsx'

const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const
const ACTIVE_POLL_MS = 4_000
const IDLE_POLL_MS = 15_000

const tasksListeners = new Set<() => void>()
let tasksSnapshot: DoubaoTasksSnapshotView | undefined
let tasksInflight: Promise<void> | undefined

function emitTasks(): void {
  for (const l of tasksListeners) l()
}

function subscribeTasks(listener: () => void): () => void {
  tasksListeners.add(listener)
  return () => { tasksListeners.delete(listener) }
}

function getTasksSnapshot(): DoubaoTasksSnapshotView | undefined {
  return tasksSnapshot
}

export function refreshDoubaoTasks(): Promise<void> {
  if (typeof fetch !== 'function') return Promise.resolve()
  if (tasksInflight !== undefined) return tasksInflight
  tasksInflight = (async () => {
    try {
      const response = await fetch(DOUBAO_TASKS_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return
      const data = (await response.json()) as DoubaoTasksSnapshotView
      if (data.ok === true && Array.isArray(data.activeTasks)) {
        tasksSnapshot = data
        emitTasks()
      }
    } catch {
      /* Host without /tasks route — remain silent. */
    } finally {
      tasksInflight = undefined
    }
  })()
  return tasksInflight
}

async function postTaskAction(body: Record<string, unknown>): Promise<boolean> {
  if (typeof fetch !== 'function') return false
  try {
    const response = await fetch(DOUBAO_TASKS_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...WRITE_HEADERS,
      },
      body: JSON.stringify(body),
    })
    if (!response.ok) return false
    const data = (await response.json()) as { ok?: boolean; snapshot?: DoubaoTasksSnapshotView }
    if (data.snapshot !== undefined) {
      tasksSnapshot = data.snapshot
      emitTasks()
    } else {
      void refreshDoubaoTasks()
    }
    return data.ok !== false
  } catch {
    return false
  }
}

export function setDoubaoTasksSnapshotForTests(view: DoubaoTasksSnapshotView | undefined): void {
  tasksSnapshot = view
  tasksInflight = undefined
  emitTasks()
}

function formatElapsedShort(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

export function DoubaoContextBanner({
  sessionId,
  useProjection,
  t,
}: ComposerRightSlotProps) {
  const projected = useProjection?.('modelSelection')
  const observed = useObservedTriggerModel(sessionId)
  const selection = projected?.next ?? projected?.lastUsed ?? observed
  const isDoubao = isDoubaoProviderId(selection?.provider)

  const tasks = useSyncExternalStore(subscribeTasks, getTasksSnapshot, getTasksSnapshot)
  const quota = useDoubaoPoints()

  const [busy, setBusy] = useState(false)
  const [revising, setRevising] = useState(false)
  const [reviseInput, setReviseInput] = useState('')
  const [dismissedLow, setDismissedLow] = useState(false)

  const hasActive = (tasks?.activeTasks.length ?? 0) > 0
  const hasAnyBannerState = hasActive || tasks?.pendingPlan !== null && tasks?.pendingPlan !== undefined || tasks?.activeGoal !== null && tasks?.activeGoal !== undefined

  useEffect(() => {
    ensureDoubaoStyles()
    if (!isDoubao && !hasAnyBannerState) return
    void refreshDoubaoTasks()
    const timer = setInterval(() => {
      void refreshDoubaoTasks()
    }, hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS)
    return () => clearInterval(timer)
  }, [isDoubao, hasActive, hasAnyBannerState])

  // Priority 1: Active long-running upstream task
  const activeTask = tasks?.activeTasks[0]
  if (activeTask !== undefined) {
    const onCancel = async (): Promise<void> => {
      setBusy(true)
      try {
        await postTaskAction({ action: 'cancel', id: activeTask.id })
      } finally {
        setBusy(false)
      }
    }
    return (
      <div className="dbq-banner dbq-banner-info" role="status" data-banner-kind="task">
        <div className="dbq-banner-row">
          <span className="dbq-banner-main">
            <span className="dbq-dot dbq-dot-pulse" aria-hidden="true" />
            <span className="dbq-banner-text">
              {t('banner.taskRunning', {
                label: activeTask.label,
                elapsed: formatElapsedShort(activeTask.elapsedMs),
              })}
            </span>
          </span>
          <span className="dbq-banner-actions">
            <button
              type="button"
              className="dbq-banner-btn dbq-banner-btn-danger"
              disabled={busy}
              onClick={() => void onCancel()}
            >
              {t('banner.cancelTask')}
            </button>
          </span>
        </div>
      </div>
    )
  }

  // Priority 2: Pending Plan waiting for user approval/revision
  const plan = tasks?.pendingPlan ?? null
  if (plan !== null) {
    const onApprove = async (): Promise<void> => {
      setBusy(true)
      try {
        await postTaskAction({ action: 'approve-plan', sessionId: plan.sessionId })
        setRevising(false)
      } finally {
        setBusy(false)
      }
    }
    const onDismiss = async (): Promise<void> => {
      setBusy(true)
      try {
        await postTaskAction({ action: 'dismiss-plan' })
        setRevising(false)
      } finally {
        setBusy(false)
      }
    }
    const onSubmitRevise = async (): Promise<void> => {
      const text = reviseInput.trim()
      if (text === '') return
      setBusy(true)
      try {
        await postTaskAction({ action: 'revise-plan', sessionId: plan.sessionId, feedback: text })
        setReviseInput('')
        setRevising(false)
      } finally {
        setBusy(false)
      }
    }
    return (
      <div className="dbq-banner dbq-banner-info" role="region" data-banner-kind="plan">
        <div className="dbq-banner-row">
          <span className="dbq-banner-main">
            <span className="dbq-dot" aria-hidden="true" />
            <span className="dbq-banner-text">
              {t('banner.planReady', { summary: plan.summary })}
            </span>
          </span>
          <span className="dbq-banner-actions">
            <button
              type="button"
              className="dbq-banner-btn dbq-banner-btn-primary"
              disabled={busy}
              onClick={() => void onApprove()}
            >
              {t('banner.approvePlan')}
            </button>
            <button
              type="button"
              className="dbq-banner-btn"
              disabled={busy}
              onClick={() => setRevising((v) => !v)}
            >
              {t('banner.revisePlan')}
            </button>
            <button
              type="button"
              className="dbq-banner-btn"
              disabled={busy}
              onClick={() => void onDismiss()}
            >
              {t('banner.dismiss')}
            </button>
          </span>
        </div>
        {revising && (
          <div className="dbq-banner-revise">
            <input
              type="text"
              className="dbq-banner-input"
              value={reviseInput}
              placeholder={t('banner.revisePlaceholder')}
              onChange={(e) => setReviseInput(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void onSubmitRevise()
              }}
            />
            <button
              type="button"
              className="dbq-banner-btn dbq-banner-btn-primary"
              disabled={busy || reviseInput.trim() === ''}
              onClick={() => void onSubmitRevise()}
            >
              {t('banner.submitRevise')}
            </button>
          </div>
        )}
      </div>
    )
  }

  // Priority 3: Active Goal session
  const goal = tasks?.activeGoal ?? null
  if (goal !== null) {
    const onDeleteGoal = async (): Promise<void> => {
      setBusy(true)
      try {
        await postTaskAction({ action: 'delete-goal', sessionId: goal.sessionId })
      } finally {
        setBusy(false)
      }
    }
    return (
      <div className="dbq-banner dbq-banner-info" role="status" data-banner-kind="goal">
        <div className="dbq-banner-row">
          <span className="dbq-banner-main">
            <span className="dbq-dot dbq-ok" aria-hidden="true" />
            <span className="dbq-banner-text">
              {t('banner.goalActive', { objective: goal.objective })}
            </span>
          </span>
          <span className="dbq-banner-actions">
            <button
              type="button"
              className="dbq-banner-btn dbq-banner-btn-danger"
              disabled={busy}
              onClick={() => void onDeleteGoal()}
            >
              {t('banner.deleteGoal')}
            </button>
          </span>
        </div>
      </div>
    )
  }

  // Priority 4: Critical low balance alert (<= 5% remaining, Doubao sessions only, dismissible)
  const balance = computePointsBalance(quota)
  const mainWindow = quota?.windows?.package ?? quota?.windows?.incentive?.[0] ?? quota?.windows?.fiveHour ?? quota?.windows?.weekly ?? null
  const remainPct = mainWindow !== null && mainWindow !== undefined ? mainWindow.remainingPercent : null
  if (isDoubao && !dismissedLow && balance !== null && remainPct !== null && remainPct <= 5) {
    return (
      <div className="dbq-banner dbq-banner-warn" role="alert" data-banner-kind="low-points">
        <div className="dbq-banner-row">
          <span className="dbq-banner-main">
            <SparkPointsIcon size={13} className="dbq-spark-gold" />
            <span className="dbq-banner-text">
              {t('banner.lowPoints', { percent: Math.max(0, Math.round(remainPct)) })}
            </span>
          </span>
          <span className="dbq-banner-actions">
            <button
              type="button"
              className="dbq-banner-btn"
              onClick={() => setDismissedLow(true)}
            >
              {t('banner.dismiss')}
            </button>
          </span>
        </div>
      </div>
    )
  }

  // Completely idle -> zero DOM / zero height.
  return null
}
