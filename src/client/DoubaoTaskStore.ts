/** One /tasks poller, write lock and set of in-memory drafts per DSH conversation. */
import { useSyncExternalStore } from 'react'
import { DOUBAO_TASKS_PATH, type DoubaoPendingPlanView, type DoubaoTasksSnapshotView } from './contract.ts'

export const TASK_INPUT_LIMIT = 8_000

export function validTaskInput(value: string): boolean {
  return value.length <= TASK_INPUT_LIMIT && value.trim().length > 0
}

type Action =
  | { action: 'cancel'; id: string }
  | { action: 'start-plan'; prompt: string }
  | { action: 'approve-plan' | 'dismiss-plan'; sessionId: string; updatedAt: number }
  | { action: 'revise-plan'; sessionId: string; updatedAt: number; feedback: string }
  | { action: 'set-goal'; objective: string; sessionId?: never; startedAt?: never }
  | { action: 'set-goal'; objective: string; sessionId: string; startedAt: number }
  | { action: 'delete-goal'; sessionId: string; startedAt: number }

interface Reply {
  ok: boolean
  snapshot?: DoubaoTasksSnapshotView
  text?: string
  error?: string | null
  cancelled?: boolean
}

interface Drafts {
  prompt: string
  objective: string
  edit: { kind: 'plan' | 'goal'; sessionId: string; version: number; text: string } | null
}

type Review = Pick<DoubaoPendingPlanView, 'sessionId' | 'updatedAt'> & { text: string }

interface State extends Drafts {
  review: Review | null
  snapshot: DoubaoTasksSnapshotView | undefined
  busy: boolean
  cancelling: boolean
  result: { ok: boolean; text: string; cancelId?: string } | null
}

function isSnapshot(view: DoubaoTasksSnapshotView | Reply | undefined): view is DoubaoTasksSnapshotView {
  return view?.ok === true && 'activeTasks' in view && Array.isArray(view.activeTasks) && Number.isFinite(view.updatedAt)
}

class TaskStore {
  private state: State = {
    snapshot: undefined, busy: false, cancelling: false, result: null,
    prompt: '', objective: '', edit: null, review: null,
  }
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private reading: Promise<void> | undefined

  constructor(private readonly host: string) {}

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (this.host) headers['x-dsh-doubao-host'] = encodeURIComponent(this.host)
    return headers
  }

  get unused(): boolean {
    return !this.listeners.size && !this.state.busy && !this.state.cancelling
  }

  getState = () => this.state

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1) void this.refresh()
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) clearTimeout(this.timer)
    }
  }

  private schedule(): void {
    clearTimeout(this.timer)
    if (!this.listeners.size) return
    const active = this.state.busy || this.state.snapshot?.activeTasks.length
    this.timer = setTimeout(() => void this.refresh(), active ? 4_000 : 15_000)
  }

  private publish(change: Partial<State>): void {
    const next = { ...this.state, ...change }
    const { review, snapshot } = next
    const plan = snapshot?.pendingPlan
    // A review is permission to approve only the exact text shown in this store.
    if (review && (plan?.sessionId !== review.sessionId || plan.updatedAt !== review.updatedAt
      || (plan.text !== undefined && plan.text !== review.text))) next.review = null
    this.state = next
    for (const listener of this.listeners) listener()
  }

  draft(change: Partial<Drafts>): void {
    if (!this.state.busy) this.publish(change)
  }

  viewPlan(plan: DoubaoPendingPlanView): void {
    if (plan === this.state.snapshot?.pendingPlan && plan.text?.trim()) {
      this.publish({ review: { sessionId: plan.sessionId, updatedAt: plan.updatedAt, text: plan.text } })
    }
  }

  closeReview(): void {
    this.publish({ review: null })
  }

  closeResult(): void {
    this.publish({ result: null })
  }

  private async read(): Promise<DoubaoTasksSnapshotView | undefined> {
    try {
      const response = await fetch(DOUBAO_TASKS_PATH, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: this.headers(),
      })
      if (!response.ok) return
      const data = await response.json() as DoubaoTasksSnapshotView | Reply
      if (isSnapshot(data)) return data
      if (data.ok && isSnapshot(data.snapshot)) return data.snapshot
    } catch {
      // A missing route or transient read failure must not erase a workflow or its reply.
    }
  }

  refresh(): Promise<void> {
    if (this.reading) return this.reading
    const read = this.read().then(snapshot => {
      // A write invalidates reads started before it, even for equal timestamps.
      if (this.reading !== read) return
      this.reading = undefined
      if (snapshot && snapshot.updatedAt >= (this.state.snapshot?.updatedAt ?? 0)) this.publish({ snapshot })
      this.schedule()
    })
    return this.reading = read
  }

  // Recheck the current version at click time, even for a handler captured
  // before a poll, a review was closed, or another slot finished a write.
  private canPost(body: Action): boolean {
    const { snapshot, review, edit } = this.state
    const plan = snapshot?.pendingPlan
    const goal = snapshot?.activeGoal
    switch (body.action) {
      case 'cancel': return !!snapshot?.activeTasks.some(task => task.id === body.id)
      case 'start-plan': return !plan && validTaskInput(body.prompt)
      case 'set-goal':
        if (!validTaskInput(body.objective)) return false
        if (body.sessionId === undefined) return !goal
        return goal?.sessionId === body.sessionId && goal.startedAt === body.startedAt
      case 'delete-goal': return goal?.sessionId === body.sessionId && goal.startedAt === body.startedAt
      default:
        if (plan?.sessionId !== body.sessionId || plan.updatedAt !== body.updatedAt) return false
        if (body.action === 'approve-plan') return review !== null && edit?.kind !== 'plan'
        return body.action !== 'revise-plan' || validTaskInput(body.feedback)
    }
  }

  async post(body: Action): Promise<void> {
    // Claim synchronously: a second click can precede React's disabled render.
    // Keep cancellation available while a long CLI operation is awaiting its reply.
    const cancel = body.action === 'cancel'
    if (this.state.cancelling || (!cancel && this.state.busy) || !this.canPost(body)) return
    this.reading = undefined
    if (cancel) {
      // Retrying a cancellation clears its own error, not a parallel CLI result.
      const result = this.state.result
      this.publish({ cancelling: true, result: result?.cancelId === body.id ? null : result })
    } else this.publish({ busy: true, result: null })
    this.schedule()

    let data: Reply | undefined
    let ok = false
    try {
      const response = await fetch(DOUBAO_TASKS_PATH, {
        method: 'POST', credentials: 'same-origin',
        headers: { ...this.headers(), 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
        body: JSON.stringify(body),
      })
      // A 409 can carry both a useful error and the replacement plan/goal.
      data = await response.json() as Reply
      ok = response.ok && data.ok === true && (!cancel || data.cancelled !== false)
    } catch {
      // Render the localized fallback for transport and non-JSON errors.
    }

    const change: Partial<State> = cancel ? { cancelling: false } : { busy: false }
    const message = ok ? data?.text : data?.error || data?.text
    const text = typeof message === 'string' && message.trim() ? message : ''
    if (!cancel) change.result = { ok, text }
    else if (!ok || text) change.result = { ok, text, cancelId: body.id }
    if (ok && body.action === 'start-plan') change.prompt = ''
    if (ok && body.action === 'set-goal' && !body.sessionId) change.objective = ''
    const edit = this.state.edit
    if (ok && edit && 'sessionId' in body && body.sessionId === edit.sessionId
      && edit.kind === (body.action === 'set-goal' || body.action === 'delete-goal' ? 'goal' : 'plan')) change.edit = null

    // Polling continues while the CLI works. A delayed in-flight GET must not
    // put the old object back after approval, deletion or cancellation.
    this.reading = undefined
    const snapshot = data?.snapshot
    if (isSnapshot(snapshot) && snapshot.updatedAt >= (this.state.snapshot?.updatedAt ?? 0)) {
      change.snapshot = snapshot
      const plan = snapshot.pendingPlan
      // A newly returned full plan is displayed immediately. A restored GET,
      // unrelated reply or superseded revision never opens an approval gate.
      if (ok && text && plan && (plan.text === undefined || plan.text === text)
        && (body.action === 'start-plan' || (body.action === 'revise-plan'
          && plan.sessionId === body.sessionId && plan.updatedAt > body.updatedAt))) {
        change.review = { sessionId: plan.sessionId, updatedAt: plan.updatedAt, text }
        if (plan.text === undefined) change.snapshot = { ...snapshot, pendingPlan: { ...plan, text } }
        change.result = null // The review panel already displays the complete reply.
      }
    }
    this.publish(change)
    if (!change.snapshot) void this.refresh()
    else this.schedule()
  }

  seed(view: DoubaoTasksSnapshotView | undefined): void {
    this.reading = undefined
    this.publish({ snapshot: view, result: null, review: null })
  }
}

const stores = new Map<string, TaskStore>()
function storeFor(host = ''): TaskStore {
  const current = stores.get(host)
  if (current) return current
  // Keep recent drafts across tab changes, but never evict a mounted or writing session.
  for (const [key, store] of stores) {
    if (stores.size < 16) break
    if (store.unused) stores.delete(key)
  }
  const store = new TaskStore(host)
  stores.set(host, store)
  return store
}

const noSubscription = () => () => {}
export function useDoubaoTasks(sessionId?: string, enabled = true) {
  const store = storeFor(sessionId)
  const state = useSyncExternalStore(enabled ? store.subscribe : noSubscription, store.getState, store.getState)
  return { store, ...state }
}

export function refreshDoubaoTasks(sessionId?: string): Promise<void> {
  return storeFor(sessionId).refresh()
}

export function setDoubaoTasksSnapshotForTests(view: DoubaoTasksSnapshotView | undefined, sessionId?: string): void {
  if (sessionId !== undefined || !stores.size && view) return storeFor(sessionId).seed(view)
  // The original banner test seeds all already-rendered slots without a host id.
  for (const store of stores.values()) store.seed(view)
  if (!view) stores.clear()
}
