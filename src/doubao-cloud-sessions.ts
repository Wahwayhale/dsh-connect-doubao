/**
 * Cross-device Doubao cloud sessions & Plan/Goal CLI orchestration.
 *
 * Wraps verified official `doubao` CLI commands:
 *   - `doubao --list [--limit N | --all] [--cursor C] --json`
 *   - `doubao --export <session_id>`
 *   - `doubao rename <session_id> "<title>"`
 *   - `doubao delete <session_id> --yes`
 *   - Plan workflow: `--plan`, `--approve-plan`, `--revise-plan`
 *   - Goal workflow: `--goal`, `--delete-goal`
 *
 * @module dsh-connect-doubao/cloud-sessions
 */
import { cloudSessionTitle } from './shared/cloud-session.ts'
import { enqueueCliTurn, execCliJson } from './doubao-cli-upstream.ts'
import { buildSkillDirArgs } from './doubao-skills.ts'
import { getDoubaoTaskTracker, type DoubaoTaskTracker } from './doubao-tasks.ts'
import { runMeteredCliTurn } from './doubao-turn-meter.ts'
import { DoubaoUpstreamError } from './doubao-types.ts'

export interface CloudSessionEntry {
  sessionId: string
  title: string
  updatedAt: string
  cwd: string | null
}

export interface CloudSessionsListView {
  ok: boolean
  count: number
  sessions: CloudSessionEntry[]
  nextCursor: string | null
  hasMore: boolean
  error: string | null
}

export interface CloudSessionTurn {
  query: string
  response: string
}

export interface CloudSessionExportView {
  ok: boolean
  sessionId: string
  turns: CloudSessionTurn[]
  markdown: string
  error: string | null
}

const VALID_SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{1,79}$/

export function isValidCloudSessionId(id: unknown): id is string {
  return typeof id === 'string' && VALID_SESSION_ID_RE.test(id.trim())
}

function parseJsonLine(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.replace(/^\uFEFF/, '').trim()
  const tryObj = (s: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(s)
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
  const direct = tryObj(trimmed)
  if (direct) return direct
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    const t = line.trim()
    if (t.startsWith('{')) {
      const obj = tryObj(t)
      if (obj) return obj
    }
  }
  return undefined
}

/** Parse raw `doubao --list --json` stdout into a structured view (pure). */
export function parseCloudSessionsJson(stdout: string): CloudSessionsListView {
  const parsed = parseJsonLine(stdout)
  const result = parsed?.['result'] as {
    count?: unknown
    sessions?: unknown[]
    next_cursor?: unknown
    has_more?: unknown
  } | undefined
  const rawSessions = Array.isArray(result?.sessions) ? result.sessions : []
  const sessions: CloudSessionEntry[] = []
  for (const item of rawSessions) {
    if (item === null || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const sessionId = typeof r['session_id'] === 'string' ? r['session_id'].trim() : ''
    if (!sessionId) continue
    sessions.push({
      sessionId,
      title: typeof r['title'] === 'string' && r['title'].trim() !== '' ? r['title'].trim() : sessionId,
      updatedAt: typeof r['updated_at'] === 'string' ? r['updated_at'] : '',
      cwd: typeof r['cwd'] === 'string' && r['cwd'].trim() !== '' ? r['cwd'].trim() : null,
    })
  }
  return {
    ok: true,
    count: typeof result?.count === 'number' ? result.count : sessions.length,
    sessions,
    nextCursor: typeof result?.next_cursor === 'string' && result.next_cursor !== '' ? result.next_cursor : null,
    hasMore: result?.has_more === true,
    error: null,
  }
}

/** List cross-device unarchived Doubao cloud sessions (`doubao --list --json`). */
export async function listCloudSessions(options: {
  limit?: number
  cursor?: string
  all?: boolean
} = {}): Promise<CloudSessionsListView> {
  const args: string[] = ['--list']
  if (options.all === true) {
    args.push('--all')
  } else {
    const limit = Math.min(100, Math.max(1, Math.round(options.limit ?? 20)))
    args.push('--limit', String(limit))
  }
  if (typeof options.cursor === 'string' && options.cursor.trim() !== '') {
    args.push('--cursor', options.cursor.trim())
  }
  args.push('--json')
  try {
    const { stdout } = await execCliJson(args, { timeoutMs: 25_000 })
    return parseCloudSessionsJson(stdout)
  } catch (error: unknown) {
    return {
      ok: false,
      count: 0,
      sessions: [],
      nextCursor: null,
      hasMore: false,
      error: ((error as Error)?.message ?? 'list sessions failed').slice(0, 220),
    }
  }
}

/** Format exported turns into a clean Markdown digest ready to inject into DSH composer. */
export function formatExportMarkdown(sessionId: string, turns: readonly CloudSessionTurn[], maxChars = 6000): string {
  const lines: string[] = [`<!-- Doubao cloud session ${sessionId} -->`, `### 豆包云端会话导入（ID: ${sessionId}）`, '']
  const recent = turns.slice(-8)
  for (let i = 0; i < recent.length; i++) {
    const turn = recent[i]!
    const q = turn.query.trim().slice(0, 600)
    const a = turn.response.trim().slice(0, 1200)
    lines.push(`**用户 #${i + 1}**：${q}`)
    lines.push(`**豆包 #${i + 1}**：${a}`)
    lines.push('')
  }
  const joined = lines.join('\n').trim()
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…（已截断）` : joined
}

/** Read-only export of one cloud session's history (`doubao --export <id>`). */
export async function exportCloudSession(sessionId: string): Promise<CloudSessionExportView> {
  if (!isValidCloudSessionId(sessionId)) {
    return { ok: false, sessionId: String(sessionId), turns: [], markdown: '', error: 'invalid session id' }
  }
  try {
    const { stdout } = await execCliJson(['--export', sessionId.trim()], { timeoutMs: 25_000 })
    const start = stdout.indexOf('[')
    if (start < 0) {
      return { ok: true, sessionId, turns: [], markdown: formatExportMarkdown(sessionId, []), error: null }
    }
    const raw: unknown = JSON.parse(stdout.slice(start))
    const turns: CloudSessionTurn[] = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item !== null && typeof item === 'object') {
          const r = item as Record<string, unknown>
          turns.push({
            query: typeof r['query'] === 'string' ? r['query'] : '',
            response: typeof r['response'] === 'string' ? r['response'] : '',
          })
        }
      }
    }
    return {
      ok: true,
      sessionId,
      turns,
      markdown: formatExportMarkdown(sessionId, turns),
      error: null,
    }
  } catch (error: unknown) {
    return {
      ok: false,
      sessionId,
      turns: [],
      markdown: '',
      error: ((error as Error)?.message ?? 'export failed').slice(0, 220),
    }
  }
}

/** Rename a cloud session (`doubao rename <id> "<title>"`). */
export async function renameCloudSession(sessionId: string, newTitle: string): Promise<{ ok: boolean; error: string | null }> {
  const cleanTitle = cloudSessionTitle(newTitle)
  if (!isValidCloudSessionId(sessionId)) return { ok: false, error: 'invalid session id' }
  if (cleanTitle === '') return { ok: false, error: 'title must not be empty' }
  try {
    await execCliJson(['rename', sessionId.trim(), cleanTitle], { timeoutMs: 20_000 })
    return { ok: true, error: null }
  } catch (error: unknown) {
    return { ok: false, error: ((error as Error)?.message ?? 'rename failed').slice(0, 220) }
  }
}

/** Delete a cloud session (`doubao delete <id> --yes`). */
export async function deleteCloudSession(
  sessionId: string, tracker = getDoubaoTaskTracker(),
  guard?: { signal: AbortSignal; beforeDelete: () => Promise<boolean> },
): Promise<{ ok: boolean; error: string | null }> {
  if (!isValidCloudSessionId(sessionId)) return { ok: false, error: 'invalid session id' }
  try {
    await enqueueCliTurn(async () => {
      // Account, consent and ownership may all change while waiting for a long turn.
      if (guard && !await guard.beforeDelete()) throw new Error('cloud session deletion skipped')
      await execCliJson(['delete', sessionId.trim(), '--yes'], { timeoutMs: 20_000, ...(guard && { signal: guard.signal }) })
      // Invalidate queued resumes before the scheduler can dispatch the next turn.
      tracker.forgetCloudSession(sessionId.trim())
    }, guard?.signal)
    return { ok: true, error: null }
  } catch (error: unknown) {
    return { ok: false, error: ((error as Error)?.message ?? 'delete failed').slice(0, 220) }
  }
}

/* ------------------------------------------------------------------ *
 * Plan & Goal CLI workflows (`--plan` / `--approve-plan` / `--goal`)
 * ------------------------------------------------------------------ */

/** Only explicit CLI workflow commands produce actionable state. A normal chat
 * (including ACP's plan-first mode) has no reliable pending-plan/goal event. */
export interface WorkflowOptions {
  tracker?: DoubaoTaskTracker
  scope?: string
  signal?: AbortSignal
  extraSkillDirs?: () => readonly string[]
  /** Command seam for host integrations. State changes are owned here. */
  approvePlan?: (sessionId: string, signal: AbortSignal) => Promise<{ ok: boolean; text: string; error: string | null }>
}

type WorkflowOutcome = { ok: boolean; status: number; text: string; error: string | null }
const failure = (status: number, error: string): WorkflowOutcome => ({ ok: false, status, text: '', error })
const success = (text = ''): WorkflowOutcome => ({ ok: true, status: 200, text, error: null })

const WORKFLOW_LABELS = {
  'start-plan': '生成方案', 'revise-plan': '修订方案', 'approve-plan': '执行已批准方案',
  'dismiss-plan': '收起方案', 'set-goal': '设置目标', 'delete-goal': '终止目标',
}

export async function executeWorkflow(body: unknown, options: WorkflowOptions = {}): Promise<WorkflowOutcome> {
  const { tracker = getDoubaoTaskTracker(), scope = '' } = options
  const payload = (body ?? {}) as Record<string, unknown>
  const action = payload.action
  if (typeof action !== 'string' || !Object.hasOwn(WORKFLOW_LABELS, action)) return failure(400, 'unsupported tasks action')
  const kind = action === 'set-goal' || action === 'delete-goal' ? 'goal' : 'plan'
  const field = action === 'start-plan' ? 'prompt' : action === 'set-goal' ? 'objective' : action === 'revise-plan' ? 'feedback' : undefined
  const value = field ? payload[field] : undefined
  const prompt = typeof value === 'string' ? value.trim() : ''
  if (field && (!prompt || prompt.length > 8000)) return failure(400, `${field} must be 1–8000 characters`)

  // Check the exact reviewed revision before the first await. Never resume an
  // arbitrary browser-supplied session, or replay an old approval after edits.
  const { pendingPlan, activeGoal } = tracker.snapshot(Date.now(), scope)
  const current = kind === 'plan' ? pendingPlan : activeGoal
  const creating = action === 'start-plan' || (action === 'set-goal' && payload.sessionId === undefined && payload.startedAt === undefined)
  if (creating) {
    if (payload.sessionId !== undefined || payload.updatedAt !== undefined) return failure(400, 'new workflows require a fresh session')
    if (current) return failure(409, 'A workflow already exists. Refresh and review it before continuing.')
  } else if (!current || !isValidCloudSessionId(current.sessionId) || payload.sessionId !== current.sessionId
    || (kind === 'plan' ? payload.updatedAt !== pendingPlan?.updatedAt : payload.startedAt !== activeGoal?.startedAt)) {
    return failure(409, 'Workflow changed or expired. Refresh and review the latest state.')
  }
  const lease = tracker.claimWorkflow(kind, scope)
  if (!lease) return failure(409, 'Workflow busy or limit reached. Try again after the current task finishes.')
  try {
    if (action === 'dismiss-plan') {
      tracker.setPendingPlan(null, scope)
      return success()
    }
    const label = WORKFLOW_LABELS[action as keyof typeof WORKFLOW_LABELS]
    const parent = options.signal ? AbortSignal.any([lease.signal, options.signal]) : lease.signal
    const handle = tracker.start(kind, label, parent, scope)
    const { signal } = handle
    const resumeId = current?.sessionId
    // Queue cancellation is safe to retry. Once a resume has been dispatched,
    // a timeout or abort cannot tell us whether the CLI applied it remotely.
    let dispatched = false
    const onDispatch = () => { dispatched = true }
    const retireReview = () => {
      if (resumeId && kind === 'plan' && lease.current()) tracker.setPendingPlan(null, scope)
    }
    try {
      signal.throwIfAborted()
      let text = ''
      let sessionId = resumeId
      if (action === 'delete-goal') {
        // This is a control command, not a model turn. Let it run even at zero quota.
        await enqueueCliTurn(() => execCliJson(['--resume', resumeId!, '--delete-goal'], { timeoutMs: 20_000, signal }), signal)
      } else if (action === 'approve-plan' && options.approvePlan) {
        onDispatch()
        const reply = await options.approvePlan(resumeId!, signal)
        if (!reply.ok) throw new Error('approval failed')
        text = reply.text
      } else {
        const flag = action === 'start-plan' ? '--plan' : action === 'set-goal' ? '--goal' : `--${action}`
        const reply = await runMeteredCliTurn({
          prompt: action === 'approve-plan' ? '请按已确认的计划继续执行。' : prompt,
          ...(resumeId ? { resumeId } : {}),
          extraArgs: [flag, ...buildSkillDirArgs(options.extraSkillDirs?.())],
          permissionMode: action === 'approve-plan' ? 'ask_risky' : 'ask_always',
          signal,
        }, { model: `workflow:${kind}`, modelName: kind === 'plan' ? 'Plan' : 'Goal' }, onDispatch)
        if (!reply.ok) {
          if (reply.exitCode === null) retireReview()
          throw new Error('CLI command failed')
        }
        sessionId = reply.sessionId ?? resumeId
        text = reply.text
      }
      signal.throwIfAborted()
      if (!lease.current()) return failure(409, 'Workflow was invalidated.')
      // A successful revision replaces the upstream plan even when the result
      // cannot be displayed. Never let the old preview authorize the new plan.
      retireReview()
      if (!isValidCloudSessionId(sessionId) || (resumeId && sessionId !== resumeId)) {
        handle.fail('invalid_session')
        return failure(502, 'The CLI returned a missing or mismatched session ID. Check cloud sessions before retrying.')
      }
      if (action === 'delete-goal') tracker.setActiveGoal(null, scope)
      else if (action === 'set-goal') {
        tracker.setActiveGoal({ sessionId: sessionId.trim(), objective: prompt, startedAt: tracker.nextVersion() }, scope)
      } else if (action !== 'approve-plan') {
        if (!text.trim() || text.length > 65_536) {
          handle.fail('invalid_plan')
          return failure(502, 'Cannot display the complete plan. Review it in the CLI before continuing.')
        }
        tracker.setPendingPlan({ sessionId: sessionId.trim(), summary: text.trim(), text, updatedAt: tracker.nextVersion() }, scope)
      }
      handle.complete()
      return success(text)
    } catch (error) {
      if (signal.aborted) {
        if (dispatched) retireReview()
        return failure(409, 'Task cancelled. Check the CLI before retrying.')
      }
      const exhausted = error instanceof DoubaoUpstreamError && error.kindHint === 'quota_exhausted'
      handle.fail(exhausted ? 'quota_exhausted' : 'workflow_failed')
      return exhausted ? failure(429, error.message) : failure(502, `${label}失败，请检查 CLI 登录与云端会话状态。`)
    } finally {
      // A session can be removed or an account switched during queue wait.
      // No idle handle may remain after a lost lease or a late completion.
      handle.fail('invalidated')
    }
  } finally { lease.release() }
}

/** Existing programmatic API uses the unscoped tracker, not browser-provided IDs. */
export async function approvePendingPlan(sessionId: string, signal?: AbortSignal) {
  const updatedAt = getDoubaoTaskTracker().snapshot().pendingPlan?.updatedAt
  return executeWorkflow({ action: 'approve-plan', sessionId, updatedAt }, signal ? { signal } : {})
}

export async function revisePendingPlan(sessionId: string, feedback: string, signal?: AbortSignal) {
  const updatedAt = getDoubaoTaskTracker().snapshot().pendingPlan?.updatedAt
  return executeWorkflow({ action: 'revise-plan', sessionId, updatedAt, feedback }, signal ? { signal } : {})
}

export async function deleteActiveGoal(sessionId: string) {
  const startedAt = getDoubaoTaskTracker().snapshot().activeGoal?.startedAt
  return executeWorkflow({ action: 'delete-goal', sessionId, startedAt })
}
