import type { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setCliProcessImplForTests, enqueueCliTurn } from '../src/doubao-cli-upstream.ts'
import { executeWorkflow } from '../src/doubao-cloud-sessions.ts'
import { __setPointsUsageLedgerForTests, PointsUsageLedger } from '../src/doubao-points-ledger.ts'
import { hostSessionKey } from '../src/doubao-session.ts'
import { registerDoubaoCloudSessionsRoute, registerDoubaoTasksRoute, WRITE_HEADER } from '../src/doubao-status.ts'
import { DoubaoTaskTracker, type DoubaoTasksSnapshotView } from '../src/doubao-tasks.ts'

vi.mock('../src/doubao-auth.ts', async original => ({
  ...await original<typeof import('../src/doubao-auth.ts')>(), loadDoubaoCredentials: () => ({ ok: false, error: 'offline' }),
}))

const host = 'DSH 对话 % 1'
const scope = hostSessionKey(host)
const snapshot = () => tracker.snapshot(Date.now(), scope)
const tracker = new DoubaoTaskTracker()
const workflow = (body: unknown) => executeWorkflow(body, { tracker, scope })
const plan = { sessionId: 'plan-id', updatedAt: 10, summary: 'first', text: 'first version' }
const goal = { sessionId: 'goal-id', startedAt: 11, objective: 'first goal' }
let ledger: PointsUsageLedger
let messages: { id?: string; text: string; error?: boolean }[]
let calls: { args: string[]; stdin: string }[]
const control = vi.fn()

beforeEach(() => {
  ledger = new PointsUsageLedger('quota')
  __setPointsUsageLedgerForTests(ledger)
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('unexpected network') }))
  messages = []
  calls = []
  control.mockImplementation((_bin, _args, _opts, done) => done(null, '', ''))
  const spawnCli = (_bin: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    })
    const call = { args, stdin: '' }
    calls.push(call)
    child.stdin.on('data', chunk => { call.stdin += chunk.toString() })
    const msg = messages.shift() ?? { text: 'unexpected call', error: true }
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({ type: 'result', subtype: msg.error ? 'error' : 'success',
        is_error: !!msg.error, result: { content: msg.text }, session_id: msg.id, errors: msg.error ? [msg.text] : [] }) + '\n')
      child.emit('close', msg.error ? 1 : 0)
    })
    return child
  }
  __setCliProcessImplForTests({ spawn: spawnCli as unknown as typeof spawn, execFile: control as unknown as typeof execFile })
})

afterEach(() => {
  tracker.dispose()
  __setCliProcessImplForTests(undefined)
  __setPointsUsageLedgerForTests(undefined)
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
function route(cloud = false) {
  let handler: Handler
  const ctx = { webServer: { register(r: { handler: Handler }) { handler = r.handler; return () => {} } } }
  if (cloud) registerDoubaoCloudSessionsRoute(ctx, { tracker })
  else registerDoubaoTasksRoute(ctx, { tracker })
  return async (body?: unknown, session: string | null = host, encoded = false) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      method: body === undefined ? 'GET' : 'POST', headers: { host: 'localhost', [WRITE_HEADER]: '1',
        ...(session == null ? {} : { 'x-dsh-doubao-host': encoded ? session : encodeURIComponent(session) }) },
    })
    let data: DoubaoTasksSnapshotView & { text: string; error: string; snapshot: DoubaoTasksSnapshotView; cancelled: boolean }
    const res = { statusCode: 0, writeHead(status: number) { this.statusCode = status }, end(value: string) { data = JSON.parse(value) } }
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    return { status: res.statusCode, data: data! }
  }
}

describe('Plan and Goal commands through the scoped tasks route', () => {
  it('creates and revises a new session, then executes only the reviewed revision and meters each turn', async () => {
    const post = route()
    const full = '方案\n' + '说明'.repeat(200)
    messages.push({ id: plan.sessionId, text: full }, { id: plan.sessionId, text: 'revision' }, { id: plan.sessionId, text: 'output' })
    const first = await post({ action: 'start-plan', prompt: '  --test  ' })
    expect(first.status).toBe(200)
    const view = first.data.snapshot.pendingPlan!
    expect(view.text).toBe(full)
    expect(view.summary).toBe(full.slice(0, 180))
    expect((await post()).data.pendingPlan).toEqual(view)
    expect((await post(undefined, 'other')).data.pendingPlan).toBeNull()
    expect((await post(undefined, null)).data.pendingPlan).toBeNull()
    const stale = { sessionId: view.sessionId, updatedAt: view.updatedAt }
    expect((await post({ action: 'start-plan', prompt: 'duplicate' })).status).toBe(409)
    expect((await post({ action: 'approve-plan', ...stale }, 'other')).status).toBe(409)
    const revision = await post({ action: 'revise-plan', ...stale, feedback: 'make it shorter' })
    const latest = revision.data.snapshot.pendingPlan!
    expect(latest.updatedAt).toBeGreaterThan(view.updatedAt)
    expect(latest.text).toBe('revision')
    expect((await post({ action: 'approve-plan', ...stale })).status).toBe(409)
    const result = await post({ action: 'approve-plan', ...stale, updatedAt: latest.updatedAt })
    expect(result.data.text).toBe('output')
    expect(result.data.snapshot.pendingPlan).toBeNull()
    expect(result.data.snapshot.activeTasks).toHaveLength(0)
    expect(calls.map(c => c.args.find(a => a.endsWith('plan')))).toEqual(['--plan', '--revise-plan', '--approve-plan'])
    expect(calls[0]!.args).not.toContain('--resume')
    expect(calls[0]!.stdin.trim()).toBe('--test')
    for (const call of calls.slice(1)) expect(call.args.slice(2, 4)).toEqual(['--resume', plan.sessionId])
    expect(ledger.view().entries.map(e => e.model)).toEqual(Array(3).fill('workflow:plan'))
    expect(JSON.stringify(ledger.view())).not.toContain('make it shorter')
  })

  it('updates a goal on the same CLI session and terminates it without another billable turn', async () => {
    messages.push({ id: goal.sessionId, text: 'ok' }, { id: goal.sessionId, text: 'ok' })
    const objective = 'test'.repeat(180)
    expect((await workflow({ action: 'set-goal', objective })).ok).toBe(true)
    const first = snapshot().activeGoal!
    expect(first.objective).toBe(objective)
    expect((await workflow({ action: 'set-goal', objective: 'overwrite' })).status).toBe(409)
    expect((await workflow({ action: 'set-goal', ...first, objective: 'new' })).ok).toBe(true)
    expect(calls.map(c => c.args.includes('--goal'))).toEqual([true, true])
    expect(calls[1]!.args.slice(2, 4)).toEqual(['--resume', goal.sessionId])
    const next = snapshot().activeGoal!
    expect(next.startedAt).toBeGreaterThan(first.startedAt)
    expect((await workflow({ action: 'delete-goal', ...first })).status).toBe(409)
    control.mockImplementationOnce((_, _args, _opts, done) => done(Error('sensitive'), '', ''))
    expect((await workflow({ action: 'delete-goal', ...next })).status).toBe(502)
    expect(snapshot().activeGoal).toEqual(next)
    expect((await workflow({ action: 'delete-goal', ...next })).ok).toBe(true)
    expect(snapshot().activeGoal).toBeNull()
    expect(control.mock.calls[1]![1]).toEqual(['--resume', goal.sessionId, '--delete-goal'])
    expect(ledger.view().entries.map(e => e.model)).toEqual(['workflow:goal', 'workflow:goal'])
  })

  it('rejects invalid inputs, untrusted resume ids, bad header encoding and missing versions before dispatch', async () => {
    const post = route()
    tracker.setPendingPlan(plan, scope)
    for (const bad of [null, { action: 'toString' }, { action: 'start-plan', prompt: '  ' },
      { action: 'set-goal', objective: 'a'.repeat(8001) }, { action: 'start-plan', sessionId: 'other', prompt: 'x' },
      { action: 'revise-plan', ...plan, feedback: 5 }]) expect((await post(bad)).status).toBe(400)
    expect((await post(undefined, '%', true)).status).toBe(400)
    expect((await post({ action: 'approve-plan', sessionId: plan.sessionId })).status).toBe(409)
    expect((await post({ action: 'approve-plan', ...plan, sessionId: 'foreign' })).status).toBe(409)
    expect((await post({ action: 'dismiss-plan', ...plan })).data.snapshot.pendingPlan).toBeNull()
    expect(calls).toHaveLength(0)
    expect(control).not.toHaveBeenCalled()
  })

  it('allows cancellation from the owning chat during queue wait and prevents concurrent edits', async () => {
    const post = route()
    tracker.setPendingPlan(plan, scope)
    const gate = Promise.withResolvers<void>()
    const held = enqueueCliTurn(() => gate.promise)
    try {
      const pending = post({ action: 'approve-plan', ...plan })
      await new Promise(resolve => setImmediate(resolve))
      const id = snapshot().activeTasks[0]!.id
      expect((await post({ action: 'dismiss-plan', ...plan })).status).toBe(409)
      expect((await post({ action: 'cancel', id }, 'other')).data.cancelled).toBe(false)
      expect((await post({ action: 'cancel', id })).data.cancelled).toBe(true)
      expect((await pending).status).toBe(409)
      expect(snapshot().pendingPlan).toEqual(plan)
      expect(snapshot().recentTasks[0]?.status).toBe('cancelled')
      expect(calls).toHaveLength(0)
    } finally { gate.resolve(); await held }
  })

  it('does not launch an approval queued behind deletion of its cloud session', async () => {
    tracker.setPendingPlan(plan, scope)
    tracker.setActiveGoal(goal, scope)
    const gate = Promise.withResolvers<void>()
    const held = enqueueCliTurn(() => gate.promise)
    const deletion = route(true)({ action: 'delete', sessionId: plan.sessionId })
    await new Promise(resolve => setImmediate(resolve))
    const approval = workflow({ action: 'approve-plan', ...plan })
    await new Promise(resolve => setImmediate(resolve))
    gate.resolve(); await held
    expect((await deletion).data.ok).toBe(true)
    expect((await approval).status).toBe(409)
    expect(calls).toHaveLength(0)
    expect(snapshot().pendingPlan).toBeNull()
    expect(snapshot().activeGoal).toEqual(goal)
    expect(snapshot().activeTasks).toHaveLength(0)
  })

  it.each(['approve-plan', 'revise-plan'])('retires the old review if %s is cancelled after dispatch', async action => {
    tracker.setPendingPlan(plan, scope)
    const started = Promise.withResolvers<void>()
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    })
    child.stdin.on('data', () => started.resolve())
    __setCliProcessImplForTests({ spawn: (() => child) as unknown as typeof spawn })
    const pending = workflow({ action, ...plan, feedback: 'modify' })
    await started.promise
    tracker.cancel(snapshot().activeTasks[0]!.id, scope)
    expect((await pending).status).toBe(409)
    expect(child.kill).toHaveBeenCalledOnce()
    expect(snapshot().pendingPlan).toBeNull()
    expect(ledger.view().entries).toHaveLength(0)
    expect((await workflow({ action: 'approve-plan', ...plan })).status).toBe(409)
  })

  it('does not resurrect an old account after a late command completes', async () => {
    tracker.setPendingPlan(plan, scope)
    const reply = Promise.withResolvers<{ ok: boolean; text: string; error: null }>()
    const pending = executeWorkflow({ action: 'approve-plan', ...plan }, { tracker, scope, approvePlan: () => reply.promise })
    tracker.dispose()
    tracker.setPendingPlan({ ...plan, sessionId: 'new-plan' }, scope)
    reply.resolve({ ok: true, text: 'old account', error: null })
    expect((await pending).status).toBe(409)
    expect(snapshot().pendingPlan?.sessionId).toBe('new-plan')
    expect(snapshot().recentTasks).toEqual([])
  })

  it('keeps the plan on a failed revision, but never offers the obsolete approval after a successful unreadable revision', async () => {
    tracker.setPendingPlan(plan, scope)
    const revise = { action: 'revise-plan', ...plan, feedback: 'please change' }
    messages.push({ error: true, text: 'private diagnostic' }, { id: plan.sessionId, text: 'a'.repeat(65_537) })
    const failed = await workflow(revise)
    expect(failed.status).toBe(502)
    expect(failed.error).not.toContain('private diagnostic')
    expect(snapshot().pendingPlan).toEqual(plan)
    expect((await workflow(revise)).status).toBe(502)
    expect(snapshot().pendingPlan).toBeNull()
    expect((await workflow({ action: 'approve-plan', ...plan })).status).toBe(409)
  })

  it('requires a real CLI session before exposing an actionable plan', async () => {
    messages.push({ text: 'missing id' }, { id: '--invalid', text: 'bad id' }, { id: 'good-id', text: '   ' })
    for (let i = 0; i < 3; ++i) {
      expect((await workflow({ action: 'start-plan', prompt: 'plan' })).status).toBe(502)
      expect(snapshot().pendingPlan).toBeNull()
      expect(snapshot().activeTasks).toEqual([])
    }
  })
})
