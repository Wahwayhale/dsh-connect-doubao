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
import { enqueueCliTurn, execCliJson, runCliStreamTurn, toCliUpstreamError } from './doubao-cli-upstream.ts'
import { getDoubaoTaskTracker } from './doubao-tasks.ts'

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

const VALID_SESSION_ID_RE = /^[A-Za-z0-9_-]{2,80}$/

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
  const cleanTitle = newTitle.trim().slice(0, 120)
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
export async function deleteCloudSession(sessionId: string): Promise<{ ok: boolean; error: string | null }> {
  if (!isValidCloudSessionId(sessionId)) return { ok: false, error: 'invalid session id' }
  try {
    await execCliJson(['delete', sessionId.trim(), '--yes'], { timeoutMs: 20_000 })
    return { ok: true, error: null }
  } catch (error: unknown) {
    return { ok: false, error: ((error as Error)?.message ?? 'delete failed').slice(0, 220) }
  }
}

/* ------------------------------------------------------------------ *
 * Plan & Goal CLI workflows (`--plan` / `--approve-plan` / `--goal`)
 * ------------------------------------------------------------------ */

export async function approvePendingPlan(sessionId: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string; error: string | null }> {
  if (!isValidCloudSessionId(sessionId)) return { ok: false, text: '', error: 'invalid session id' }
  const tracker = getDoubaoTaskTracker()
  const handle = tracker.start('plan', '执行已批准方案', signal)
  try {
    const res = await enqueueCliTurn(() => runCliStreamTurn({
      prompt: '请按已确认的计划继续执行。',
      resumeId: sessionId.trim(),
      extraArgs: ['--approve-plan'],
      permissionMode: 'ask_risky',
      signal: handle.signal,
    }), handle.signal)
    if (!res.ok) {
      const err = toCliUpstreamError(res.errorText)
      handle.fail(err.message)
      return { ok: false, text: '', error: err.message }
    }
    tracker.setPendingPlan(null)
    handle.complete('approved')
    return { ok: true, text: res.text, error: null }
  } catch (error: unknown) {
    const msg = (error as Error)?.message ?? 'approve failed'
    handle.fail(msg)
    return { ok: false, text: '', error: msg }
  }
}

export async function revisePendingPlan(sessionId: string, feedback: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string; error: string | null }> {
  if (!isValidCloudSessionId(sessionId)) return { ok: false, text: '', error: 'invalid session id' }
  const clean = feedback.trim()
  if (clean === '') return { ok: false, text: '', error: 'feedback must not be empty' }
  const tracker = getDoubaoTaskTracker()
  const handle = tracker.start('plan', '修订方案', signal)
  try {
    const res = await enqueueCliTurn(() => runCliStreamTurn({
      prompt: clean,
      resumeId: sessionId.trim(),
      extraArgs: ['--revise-plan'],
      signal: handle.signal,
    }), handle.signal)
    if (!res.ok) {
      const err = toCliUpstreamError(res.errorText)
      handle.fail(err.message)
      return { ok: false, text: '', error: err.message }
    }
    tracker.setPendingPlan({ sessionId: sessionId.trim(), summary: res.text.slice(0, 140), updatedAt: Date.now() })
    handle.complete('revised')
    return { ok: true, text: res.text, error: null }
  } catch (error: unknown) {
    const msg = (error as Error)?.message ?? 'revise failed'
    handle.fail(msg)
    return { ok: false, text: '', error: msg }
  }
}

export async function deleteActiveGoal(sessionId: string): Promise<{ ok: boolean; error: string | null }> {
  const tracker = getDoubaoTaskTracker()
  if (!isValidCloudSessionId(sessionId)) {
    tracker.setActiveGoal(null)
    return { ok: false, error: 'invalid session id' }
  }
  try {
    await execCliJson(['--resume', sessionId.trim(), '--delete-goal'], { timeoutMs: 20_000 })
    tracker.setActiveGoal(null)
    return { ok: true, error: null }
  } catch (error: unknown) {
    return { ok: false, error: ((error as Error)?.message ?? 'delete goal failed').slice(0, 220) }
  }
}
