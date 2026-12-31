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
  /** Full text for review before approval, even after switching tabs. */
  text?: string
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

export interface DoubaoTaskHandle {
  id: string
  signal: AbortSignal
  complete: (detail?: string) => void
  fail: (detail: string) => void
  cancel: () => void
}

const MAX_RECENT_TASKS = 20
const MAX_WORKFLOW_SESSIONS = 128
// Native tools on older DSH hosts expose no session ID. Only those tasks are
// shared; all chat and workflow records stay in their originating host scope.
export const SHARED_SKILL_SCOPE = '*'

type ScopedTask = { scope: string; view: DoubaoTaskView }
type Workflow = 'plan' | 'goal'
interface WorkflowLease {
  signal: AbortSignal
  current(): boolean
  release(): void
}

export class DoubaoTaskTracker {
  private readonly active = new Map<string, ScopedTask & { cancel: () => void }>()
  private readonly recent: ScopedTask[] = []
  private readonly plans = new Map<string, DoubaoPendingPlanView>()
  private readonly goals = new Map<string, DoubaoActiveGoalView>()
  private readonly locks = new Map<string, AbortController>()
  private seq = 0
  private version = 0

  start(kind: string, label: string, parentSignal?: AbortSignal, scope = ''): DoubaoTaskHandle {
    const startedAt = Date.now()
    const id = `task-${startedAt}-${++this.seq}`
    const controller = new AbortController()
    const view: DoubaoTaskView = {
      id, kind, label, startedAt, endedAt: null, elapsedMs: 0, status: 'running', detail: null,
    }
    const settle = (status: Exclude<DoubaoTaskStatus, 'running'>, detail?: string): boolean => {
      if (!this.active.delete(id)) return false
      parentSignal?.removeEventListener('abort', onParentAbort)
      const endedAt = Date.now()
      this.recent.unshift({ scope, view: {
        ...view, endedAt, elapsedMs: Math.max(0, endedAt - startedAt), status, detail: detail?.slice(0, 220) ?? null,
      } })
      if (this.recent.length > MAX_RECENT_TASKS) this.recent.length = MAX_RECENT_TASKS
      return true
    }
    // Settle before notifying the transport: abort listeners can re-enter us.
    const cancel = () => { if (settle('cancelled')) controller.abort() }
    const onParentAbort = () => {
      const reason = parentSignal?.reason
      const timeout = reason?.name === 'TimeoutError'
      if (settle(timeout ? 'failed' : 'cancelled', timeout ? 'timeout' : undefined)) controller.abort(reason)
    }
    this.active.set(id, { view, cancel, scope })
    if (parentSignal?.aborted) onParentAbort()
    else parentSignal?.addEventListener('abort', onParentAbort, { once: true })
    return {
      id, signal: controller.signal, cancel,
      complete: detail => { settle('completed', detail) },
      fail: detail => { settle('failed', detail) },
    }
  }

  cancel(id: string, scope = ''): boolean {
    const task = this.active.get(id)
    if (!task || (scope !== task.scope && task.scope !== SHARED_SKILL_SCOPE)) return false
    task.cancel()
    return true
  }

  /** Approval, revision and local dismissal all compete for the same lease. */
  claimWorkflow(kind: Workflow, scope: string): WorkflowLease | undefined {
    const key = kind + ':' + scope
    const states = kind === 'plan' ? this.plans : this.goals
    if (this.locks.has(key) || (!states.has(scope) && states.size + this.locks.size >= MAX_WORKFLOW_SESSIONS)) return
    const lease = new AbortController()
    this.locks.set(key, lease)
    const current = () => this.locks.get(key) === lease
    return { signal: lease.signal, current, release: () => { if (current()) this.locks.delete(key) } }
  }

  nextVersion(): number {
    return this.version = Math.max(Date.now(), this.version + 1)
  }

  setPendingPlan(plan: DoubaoPendingPlanView | null, scope = ''): void {
    if (plan) {
      this.version = Math.max(this.version, plan.updatedAt)
      this.plans.set(scope, { ...plan, summary: plan.summary.slice(0, 180) })
    } else this.plans.delete(scope)
  }

  setActiveGoal(goal: DoubaoActiveGoalView | null, scope = ''): void {
    if (goal) {
      this.version = Math.max(this.version, goal.startedAt)
      this.goals.set(scope, { ...goal })
    } else this.goals.delete(scope)
  }

  forgetCloudSession(id: string): void {
    for (const [scope, plan] of this.plans) if (plan.sessionId === id) {
      this.plans.delete(scope)
      this.locks.get('plan:' + scope)?.abort()
    }
    for (const [scope, goal] of this.goals) if (goal.sessionId === id) {
      this.goals.delete(scope)
      this.locks.get('goal:' + scope)?.abort()
    }
  }

  snapshot(now = Date.now(), scope = ''): DoubaoTasksSnapshotView {
    const visible = (task: ScopedTask) => task.scope === scope || task.scope === SHARED_SKILL_SCOPE
    const activeTasks: DoubaoTaskView[] = []
    for (const task of this.active.values()) {
      if (visible(task)) activeTasks.push({ ...task.view, elapsedMs: Math.max(0, now - task.view.startedAt) })
    }
    const plan = this.plans.get(scope)
    const goal = this.goals.get(scope)
    return {
      ok: true,
      activeTasks,
      recentTasks: this.recent.filter(visible).map(t => ({ ...t.view })),
      pendingPlan: plan ? { ...plan } : null,
      activeGoal: goal ? { ...goal } : null,
      updatedAt: now,
    }
  }

  dispose(): void {
    for (const task of this.active.values()) task.cancel()
    this.recent.length = 0
    this.plans.clear()
    this.goals.clear()
    this.locks.clear()
  }
}

const defaultTaskTracker = new DoubaoTaskTracker()

export function getDoubaoTaskTracker(): DoubaoTaskTracker {
  return defaultTaskTracker
}
