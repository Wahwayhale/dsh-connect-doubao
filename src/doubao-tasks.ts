/**
 * Runtime tracker for long-running upstream tasks, Plan approval banners,
 * and active Goal sessions.
 *
 * Powers `/plugins/dsh-connect-doubao/tasks` and the L3 conditional context
 * banner (`conversation.input.above`) so users see live progress while
 * Seedance 2.5 / SeedMusic / Seedream / Office skills execute, and can approve
 * or revise pending Plans or cancel active Goals in one click.
 *
 * @module dsh-connect-doubao/tasks
 */

export type DoubaoTaskStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface DoubaoTaskView {
  id: string
  kind: string
  label: string
  startedAt: number
  endedAt: number | null
  elapsedMs: number
  status: DoubaoTaskStatus
  detail: string | null
}

export interface DoubaoPendingPlanView {
  sessionId: string
  summary: string
  updatedAt: number
}

export interface DoubaoActiveGoalView {
  sessionId: string
  objective: string
  startedAt: number
}

export interface DoubaoTasksSnapshotView {
  ok: true
  activeTasks: DoubaoTaskView[]
  recentTasks: DoubaoTaskView[]
  pendingPlan: DoubaoPendingPlanView | null
  activeGoal: DoubaoActiveGoalView | null
  updatedAt: number
}

interface InternalTask {
  id: string
  kind: string
  label: string
  startedAt: number
  endedAt: number | null
  status: DoubaoTaskStatus
  detail: string | null
  controller: AbortController
}

const MAX_RECENT_TASKS = 20

export class DoubaoTaskTracker {
  private readonly active = new Map<string, InternalTask>()
  private readonly recent: DoubaoTaskView[] = []
  private pendingPlan: DoubaoPendingPlanView | null = null
  private activeGoal: DoubaoActiveGoalView | null = null
  private seq = 0

  start(kind: string, label: string, parentSignal?: AbortSignal): {
    id: string
    signal: AbortSignal
    complete: (detail?: string) => void
    fail: (detail: string) => void
    cancel: () => void
  } {
    const id = `task-${Date.now()}-${++this.seq}`
    const controller = new AbortController()
    const onParentAbort = (): void => { controller.abort() }
    if (parentSignal !== undefined) {
      if (parentSignal.aborted) controller.abort()
      else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const task: InternalTask = {
      id,
      kind,
      label,
      startedAt: Date.now(),
      endedAt: null,
      status: 'running',
      detail: null,
      controller,
    }
    this.active.set(id, task)

    const settle = (status: Exclude<DoubaoTaskStatus, 'running'>, detail: string | null): void => {
      parentSignal?.removeEventListener('abort', onParentAbort)
      if (!this.active.has(id)) return
      this.active.delete(id)
      const endedAt = Date.now()
      this.recent.unshift({
        id: task.id,
        kind: task.kind,
        label: task.label,
        startedAt: task.startedAt,
        endedAt,
        elapsedMs: Math.max(0, endedAt - task.startedAt),
        status,
        detail,
      })
      if (this.recent.length > MAX_RECENT_TASKS) this.recent.length = MAX_RECENT_TASKS
    }

    return {
      id,
      signal: controller.signal,
      complete: (detail) => settle('completed', detail ?? null),
      fail: (detail) => settle('failed', detail.slice(0, 220)),
      cancel: () => {
        if (!controller.signal.aborted) controller.abort()
        settle('cancelled', null)
      },
    }
  }

  cancel(id: string): boolean {
    const task = this.active.get(id)
    if (task === undefined) return false
    task.controller.abort()
    this.active.delete(id)
    const endedAt = Date.now()
    this.recent.unshift({
      id: task.id,
      kind: task.kind,
      label: task.label,
      startedAt: task.startedAt,
      endedAt,
      elapsedMs: Math.max(0, endedAt - task.startedAt),
      status: 'cancelled',
      detail: null,
    })
    if (this.recent.length > MAX_RECENT_TASKS) this.recent.length = MAX_RECENT_TASKS
    return true
  }

  setPendingPlan(plan: DoubaoPendingPlanView | null): void {
    this.pendingPlan = plan
  }

  setActiveGoal(goal: DoubaoActiveGoalView | null): void {
    this.activeGoal = goal
  }

  snapshot(now = Date.now()): DoubaoTasksSnapshotView {
    const activeTasks: DoubaoTaskView[] = []
    for (const t of this.active.values()) {
      activeTasks.push({
        id: t.id,
        kind: t.kind,
        label: t.label,
        startedAt: t.startedAt,
        endedAt: null,
        elapsedMs: Math.max(0, now - t.startedAt),
        status: t.status,
        detail: t.detail,
      })
    }
    return {
      ok: true,
      activeTasks,
      recentTasks: [...this.recent],
      pendingPlan: this.pendingPlan,
      activeGoal: this.activeGoal,
      updatedAt: now,
    }
  }

  dispose(): void {
    for (const task of this.active.values()) {
      try { task.controller.abort() } catch { /* noop */ }
    }
    this.active.clear()
    this.pendingPlan = null
    this.activeGoal = null
  }
}

const defaultTaskTracker = new DoubaoTaskTracker()

export function getDoubaoTaskTracker(): DoubaoTaskTracker {
  return defaultTaskTracker
}
