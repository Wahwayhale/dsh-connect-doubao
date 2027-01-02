/**
 * Warm ACP session pool for official Doubao CLI (`doubao acp serve`).
 *
 * WHY WARM ACP INSTEAD OF PER-TURN `-p`:
 * Measured 2026-12-29 on Doubao CLI 2.42.1 (same account, `low` effort, ~120-char answer):
 *   - Per-turn `doubao -p` fresh process: process init 12.5s, TTFT 19.1s, total 21.4s,
 *     text delivered in a single 0.4s burst at the end, plus ~1.9s of trailing
 *     bookkeeping after the last text delta before `result`/`close`.
 *   - Warm `doubao acp serve` session (`session/new` once, `session/prompt` per turn):
 *     process init + `session/new` + model/effort config = 1.6s once, turn 1 TTFT
 *     4.4s / total 8.2s (1.45s multi-chunk text window), turn 2 TTFT 6.9s / total 9.4s.
 *
 * DESIGN INVARIANTS:
 *   - One ACP child process per warm conversation (`sessionOnly` model/effort via
 *     `session/set_config_option`). LRU eviction (default 8) and idle TTL (60 min)
 *     kill the whole child process tree so memory/session state can never pile up.
 *   - Prompts execute on a shared serialized runner (default: CLI `enqueueCliTurn`)
 *     because parallel ACP turns on one Doubao account measured slower upstream
 *     (20.9s parallel vs ~17.6s sequential). Warm context is what saves time.
 *   - A warm session is only reused when the caller explicitly says this turn is a
 *     continuation (`continueConversation: true`) for the same pool key; otherwise
 *     a fresh ACP session is created with the full transcript so DSH local
 *     compaction never appends onto a stale cloud thread.
 *   - The numeric cloud `conversationId` is read from CLI's own `db_storage.json`
 *     (`acp:session:<uuid>` row written after the first prompt), keeping the shim's
 *     numeric-id session bookkeeping and Doubao client thread IDs compatible.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { ChatRequestOptions, DoubaoChatResult, DoubaoContextWindowUsage, DoubaoUpstreamTelemetry, StreamCallbacks } from './doubao-types.ts'
import { PendingCliTools } from './doubao-tool-deadlines.ts'
import { waitForCliExit, watchCliClose } from './doubao-cli-process.ts'
import { CliFrameReader, isRunCodeNotFound, ptcReplyText, PtcStderr, ptcUnavailableError } from './doubao-cli-transport.ts'
import { isPtcToolSet } from './doubao-tools.ts'
import { buildSkillDirArgs } from './doubao-skill-dirs.ts'
import { DoubaoUpstreamError } from './doubao-types.ts'

export const ACP_POOL_MAX_SESSIONS = 8
export const ACP_SESSION_IDLE_TTL_MS = 60 * 60 * 1000
/** Hard wall-clock cap per turn (`0` = unlimited; idle/tool timeouts and cancellation still apply). */
export const ACP_TURN_MAX_MS = 0
const ACP_HANDSHAKE_TIMEOUT_MS = 45_000
const ACP_ABORT_GRACE_MS = 15_000
const ACP_COMPACT_TIMEOUT_MS = 20_000
/** Break out of runaway `Function(run_code) not found` native loops early (measured 15× / 58.9s in wild). */
export const PTC_MAX_CONSECUTIVE_NOT_FOUND = 3

/**
 * Headroom reserved when sending the first prompt into a `/compact`-cleared ACP
 * section: Doubao CLI prepends up to 12,288 chars of prior-message excerpts
 * (`acp:compact:<id>`) before `\n\nCurrent user request:\n`.
 */
export const ACP_COMPACT_CARRY_MAX_BYTES = 40_000
export const ACP_COMPACT_CARRY_MAX_CODEPOINTS = 16_384

export interface AcpCompactResult {
  ok: boolean
  mode: 'acp-section' | 'retired' | 'noop'
}

type SpawnFn = typeof spawn

export interface AcpPoolDependencies {
  spawn?: SpawnFn
  killTree?: (child: ChildProcess) => void
  /** Read CLI `db_storage.json` `values` map (used to map ACP uuid -> numeric conversationId). */
  readDbValues?: (acpSessionId: string) => Record<string, unknown> | undefined
  /** Resolve numeric cloud conversation id from raw db values for an ACP uuid. */
  resolveConversationId?: (acpSessionId: string) => string | undefined
  bin: string
  cwd: string
  env: () => NodeJS.ProcessEnv
  /** Optional extra `--skill-dir` paths forwarded to `doubao acp serve`. */
  extraSkillDirs?: () => readonly string[]
  /** Serialized execution runner (same queue as `-p` turns). */
  enqueue: <T>(fn: () => Promise<T>, signal?: AbortSignal, onQueueWait?: StreamCallbacks['onQueueWait']) => Promise<T>
  killProcessTree: (child: ChildProcess) => void
  /** Idle timeout (reset whenever ACP emits text/thinking/update chunks). */
  timeoutMs: number
  /** Optional hard wall-clock ceiling per turn (`0` or omitted = unlimited). */
  maxTurnMs?: number
}

export interface AcpChatCallOptions extends ChatRequestOptions {
  signal?: AbortSignal
  callbacks?: StreamCallbacks
  modelId?: string
  effort?: string
  /** Optional ACP execution mode (`default` isolated or `plan` plan-first). */
  mode?: 'default' | 'plan'
  fallbackPrompt?: string
  /** A tool invocation or terminal prompt reply makes a second submission unsafe. */
  onNoReplay?: () => void
}

export interface AcpPoolSessionView {
  key: string
  modelId: string | null
  effort: string | null
  mode: string | null
  busy: boolean
  idleMs: number
  hasCloudId: boolean
}

export interface AcpAvailableCommandView {
  name: string
  description: string
}

export interface AcpPoolStatusView {
  ok: true
  activeCount: number
  busyCount: number
  maxSessions: number
  idleTtlMs: number
  availableCommands: AcpAvailableCommandView[]
  sessions: AcpPoolSessionView[]
}
interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

interface ActiveTurnState {
  ptc: {
    /** ACP can send the diagnostic and terminal status in separate updates. */
    diagnostics: Set<string>
    /** An unkeyed failure cannot be cleared by another unkeyed tool. */
    failedTools: Set<string | undefined>
    /** Consecutive `Function(run_code) not found` failures before any answer prose arrives. */
    consecutiveNotFound: number
    stderr: PtcStderr
  } | undefined
  textParts: string[]
  thoughtParts: string[]
  onText?: ((delta: string) => void) | undefined
  onThinking?: ((delta: string) => void) | undefined
  onExternalActivity?: (() => void) | undefined
  onNoReplay?: (() => void) | undefined
  onActivity?: (() => void) | undefined
  /** Abort this turn immediately with a terminal error (timeout or runaway PTC loop). */
  expire?: ((error: DoubaoUpstreamError) => void) | undefined
  /** Tool calls currently executing inside the CLI (idle timeout is suspended while non-empty). */
  pendingTools: PendingCliTools
  /** True while upstream `compaction_update` is in progress (suspends idle timeout). */
  upstreamCompacting: boolean
  /** True once upstream CLI auto-compaction is observed during this turn. */
  upstreamCompacted: boolean
  /** Non-failed `MemoryEventTool` / compaction tool call ids observed during this turn. */
  compactionToolIds: Set<string>
  /** Optional summary text emitted by `compaction_update` / `compaction_summary_chunk`. */
  compactionSummaryParts: string[]
  /** Latest upstream `usage_update` snapshot reported for this turn. */
  contextWindowUsage: DoubaoContextWindowUsage | undefined
}

interface PoolSession {
  key: string
  skillArgs: readonly string[]
  child: ChildProcess
  acpSessionId: string
  conversationId: string | undefined
  modelId: string | undefined
  effort: string | undefined
  mode: string | undefined
  supportsCompact: boolean
  compactedClean: boolean
  completedTurns: number
  lastUsedAt: number
  busy: boolean
  closed: boolean
  exited: boolean
  detachProcess?: () => void
  exitWait?: Promise<void> | undefined
  closingForReplace: boolean
  nextRpcId: number
  frames: CliFrameReader
  stderr: string
  pending: Map<number, PendingRpc>
  activeTurn: ActiveTurnState | undefined
}

interface AcpRpcErrorShape {
  code?: number
  message?: string
  data?: unknown
}

interface SessionConfigOption {
  id?: string
  currentValue?: unknown
}

interface SessionNewResult {
  sessionId?: string
  configOptions?: SessionConfigOption[]
  models?: { currentModelId?: string }
  modes?: { currentModeId?: string }
}

interface PromptResult {
  stopReason?: string
}

function abortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined
}

const COMPACTION_TOOL_TITLE_RE = /(?:^|\b)MemoryEventTool(?:\b|$)|compact(?:ing|ed)?\s+(?:context|conversation|history|memory)|context\s+compact(?:ion|ed|ing)?|(?:正在)?(?:自动)?压缩(?:上下文|对话|历史|记忆)|(?:上下文|对话)(?:已|自动)?压缩|整理(?:上下文|对话)?记忆/i

/**
 * Detect Doubao CLI's server-side auto-compaction tool updates (`block_type: 10024`
 * `MemoryEventTool`, which ACP publishes as `tool_call` / `tool_call_update` with
 * `kind: "other"`). Never inspects `rawInput`/`rawOutput` or file/shell tool kinds.
 */
export function isUpstreamCompactionToolUpdate(update: Record<string, unknown>): boolean {
  const kind = update['kind']
  if (kind !== undefined && kind !== 'other') return false
  const title = typeof update['title'] === 'string' ? update['title'].trim() : ''
  const name = typeof update['name'] === 'string' ? update['name'].trim() : ''
  return (title !== '' && COMPACTION_TOOL_TITLE_RE.test(title))
    || (name !== '' && COMPACTION_TOOL_TITLE_RE.test(name))
}

/** Parse an ACP `usage_update` payload into `DoubaoContextWindowUsage`. */
export function parseAcpUsageUpdate(update: Record<string, unknown>): DoubaoContextWindowUsage | undefined {
  const used = nonNegInt(update['used'])
  const size = nonNegInt(update['size'])
  if (used === undefined || used <= 0 || size === undefined || size <= 0) return undefined
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined
  const parts = isRecord(meta?.['parts']) ? meta['parts'] : meta
  const systemPrompt = nonNegInt(parts?.['systemPrompt'] ?? parts?.['system_prompt']) ?? 0
  const tools = nonNegInt(parts?.['tools']) ?? 0
  const skills = nonNegInt(parts?.['skills']) ?? 0
  const rawMessages = nonNegInt(parts?.['messages'])
  const messages = rawMessages !== undefined
    ? rawMessages
    : Math.max(0, used - systemPrompt - tools - skills)
  return {
    systemPrompt,
    messages,
    skills,
    tools,
    totalWindowSize: size,
    totalUsed: used,
  }
}

function extractTextFromBlocks(blocks: unknown): string {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const item of blocks) {
    if (typeof item === 'string') { parts.push(item); continue }
    if (isRecord(item) && typeof item['text'] === 'string' && item['text'] !== '') {
      parts.push(item['text'])
    }
  }
  return parts.join('\n')
}

function unwrapJson(value: unknown): unknown {
  let cur: unknown = value
  for (let i = 0; i < 4 && typeof cur === 'string'; i++) {
    try {
      cur = JSON.parse(cur)
    } catch {
      break
    }
  }
  return cur
}

/**
 * Default reader for `db_storage.json` `values` across logged-in uid folders.
 * Retry on later warm turns if the CLI has not finished persisting the row.
 */
function defaultReadDbValues(acpSessionId: string): Record<string, unknown> | undefined {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return undefined
  const root = join(localAppData, 'doubao_cli', 'doubao-cli-pc-login')
  if (!existsSync(root)) return undefined
  let match: Record<string, unknown> | undefined
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const file = join(root, ent.name, 'db_storage.json')
      if (!existsSync(file)) continue
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
        // The first directory can belong to a different, previously logged-in user.
        if (isRecord(parsed) && isRecord(parsed['values']) && Object.hasOwn(parsed['values'], `acp:session:${acpSessionId}`)) {
          // Never choose a deletion target by account directory iteration order.
          if (match) return undefined
          match = parsed['values']
        }
      } catch {
        // Partial write while CLI persists — try other uid folders or return undefined.
      }
    }
  } catch {
    return undefined
  }
  return match
}

function extractConversationIdFromValues(values: Record<string, unknown> | undefined, acpSessionId: string): string | undefined {
  if (!values) return undefined
  const row = unwrapJson(values[`acp:session:${acpSessionId}`])
  if (!isRecord(row)) return undefined
  const cid = row['conversationId']
  if (typeof cid === 'string' && /^\d{6,}$/.test(cid)) return cid
  // Never target a different cloud conversation due to JSON number rounding.
  if (typeof cid === 'number' && Number.isSafeInteger(cid) && cid > 0) return String(cid)
  return undefined
}

export class DoubaoAcpPool {
  private readonly sessions = new Map<string, PoolSession>()
  private readonly maxSessions: number
  private readonly idleTtlMs: number
  private readonly spawnImpl: SpawnFn
  private readonly readDbValues: (acpSessionId: string) => Record<string, unknown> | undefined
  private availableCommands: AcpAvailableCommandView[] = []
  private readonly shutdown = new AbortController()
  private readonly onProcessExit = (): void => {
    for (const s of this.sessions.values()) {
      try { s.child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }

  constructor(
    private readonly deps: AcpPoolDependencies,
    limits: { maxSessions?: number; idleTtlMs?: number } = {},
  ) {
    this.maxSessions = Math.max(1, limits.maxSessions ?? ACP_POOL_MAX_SESSIONS)
    this.idleTtlMs = limits.idleTtlMs ?? ACP_SESSION_IDLE_TTL_MS
    this.spawnImpl = deps.spawn ?? spawn
    this.readDbValues = deps.readDbValues ?? defaultReadDbValues
    if (typeof process !== 'undefined' && typeof process.once === 'function') {
      process.once('exit', this.onProcessExit)
    }
  }

  /** Active pool size (for diagnostics & tests). */
  get size(): number {
    return this.sessions.size
  }

  /** Whether a live warm ACP session exists for this shim session key. */
  hasWarmSession(sessionKey: string): boolean {
    if (!sessionKey) return false
    const s = this.sessions.get(`sk:${sessionKey}`)
    return s !== undefined && this.isReusable(s)
  }

  /** Live snapshot of warm ACP sessions for the UI status monitor (secret-free). */
  snapshot(now = Date.now()): AcpPoolStatusView {
    this.sweepIdle()
    const sessions: AcpPoolSessionView[] = []
    let busyCount = 0
    for (const s of this.sessions.values()) {
      if (s.closed) continue
      if (s.busy) busyCount += 1
      sessions.push({
        key: s.key.slice(0, 32),
        modelId: s.modelId ?? null,
        effort: s.effort ?? null,
        mode: s.mode ?? null,
        busy: s.busy,
        idleMs: Math.max(0, now - s.lastUsedAt),
        hasCloudId: s.conversationId !== undefined,
      })
    }
    return {
      ok: true,
      activeCount: sessions.length,
      busyCount,
      maxSessions: this.maxSessions,
      idleTtlMs: this.idleTtlMs,
      availableCommands: [...this.availableCommands],
      sessions,
    }
  }

  /** Retire all idle (or all when `forceAll=true`) warm sessions. */
  reset(forceAll = false): number {
    let retired = 0
    for (const s of [...this.sessions.values()]) {
      if (!forceAll && s.busy) continue
      s.closingForReplace = true
      this.retireSession(s)
      retired += 1
    }
    return retired
  }

  private writeLine(session: PoolSession, payload: Record<string, unknown>): boolean {
    if (session.closed || session.exited || session.child.stdin === null || session.child.stdin.writableEnded) return false
    try {
      session.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
      return true
    } catch {
      return false
    }
  }

  private sendRequest<T>(
    session: PoolSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    const id = session.nextRpcId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!session.pending.has(id)) return
          session.pending.delete(id)
          reject(new DoubaoUpstreamError(`ACP ${method} 超时（${Math.round(timeoutMs / 1000)}s）`, undefined, false, {
            kind: 'upstream', transport: true,
          }))
        }, timeoutMs)
        timer.unref?.()
      }
      session.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        ...(timer !== undefined ? { timer } : {}),
      })
      if (!this.writeLine(session, { jsonrpc: '2.0', id, method, params })) {
        if (timer !== undefined) clearTimeout(timer)
        session.pending.delete(id)
        reject(new DoubaoUpstreamError('ACP 会话进程管道已关闭', undefined, false, { kind: 'network', transport: true }))
      }
    })
  }

  private sendNotification(session: PoolSession, method: string, params: Record<string, unknown>): void {
    this.writeLine(session, { jsonrpc: '2.0', method, params })
  }

  private rejectAllPending(session: PoolSession, error: Error): void {
    for (const p of session.pending.values()) {
      if (p.timer !== undefined) clearTimeout(p.timer)
      try { p.reject(error) } catch { /* noop */ }
    }
    session.pending.clear()
  }

  private retireSession(session: PoolSession, killChild = true, error?: Error): void {
    if (session.closed) return
    session.closed = true
    session.detachProcess?.()
    this.rejectAllPending(session, error ?? new DoubaoUpstreamError('ACP 会话已关闭', undefined, false, { kind: 'network', transport: true }))
    if (this.sessions.get(session.key) === session) {
      this.sessions.delete(session.key)
    }
    if (killChild && !session.exited) {
      if (session.busy) session.exitWait = waitForCliExit(session.child)
      try { this.deps.killProcessTree(session.child) } catch {
        try { session.child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }
  }

  private handleLine(session: PoolSession, line: string): void {
    if (session.closed) return
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) return
      msg = parsed
    } catch {
      return // Non-JSON diagnostic line.
    }

    const hasId = msg['id'] !== undefined && msg['id'] !== null
    const method = typeof msg['method'] === 'string' ? msg['method'] : ''

    // Server -> Client request (permissions, fs, terminal...). NEVER leave unanswered.
    if (hasId && method !== '') {
      const id = msg['id']
      if (method === 'session/request_permission') {
        session.activeTurn?.onNoReplay?.()
        // Keep declining local mutations / shell commands. Exception: allow
        // read-only `Read` calls inside this workspace so staged user images can
        // be loaded by Doubao CLI's multimodal Read pipeline.
        const optionId = this.workspaceReadAllowOption(msg['params'])
        if (optionId !== undefined) {
          this.writeLine(session, {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'selected', optionId } },
          })
        } else {
          this.writeLine(session, {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          })
        }
      } else {
        this.writeLine(session, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `dsh-connect-doubao: unsupported client method ${method}` },
        })
      }
      return
    }

    // Response to our request.
    if (hasId && method === '') {
      const id = typeof msg['id'] === 'number' ? msg['id'] : Number(msg['id'])
      const p = session.pending.get(id)
      if (!p) return
      session.pending.delete(id)
      if (p.timer !== undefined) clearTimeout(p.timer)
      if (msg['error'] !== undefined && msg['error'] !== null) {
        const err = msg['error'] as AcpRpcErrorShape
        // Some servers put the diagnostic in error.data, or past the display cap.
        if (session.activeTurn?.ptc && isRunCodeNotFound(err)) {
          session.activeTurn.onNoReplay?.()
          p.reject(ptcUnavailableError())
          return
        }
        p.reject(new DoubaoUpstreamError(
          `ACP 请求失败：${err.message ?? JSON.stringify(msg['error'])}`.slice(0, 500),
          err.code,
          err.code === -32000 || /rate|频繁|too many/i.test(err.message ?? ''),
          { kind: 'upstream', transport: true },
        ))
      } else {
        p.resolve(msg['result'])
      }
      return
    }

    // Notification: session/update
    if (method === 'session/update') {
      const params = msg['params']
      if (!isRecord(params)) return
      const update = params['update']
      if (!isRecord(update)) return
      const kind = update['sessionUpdate']
      if (kind === 'available_commands_update' && Array.isArray(update['availableCommands'])) {
        const cmds: AcpAvailableCommandView[] = []
        for (const raw of update['availableCommands']) {
          if (!isRecord(raw) || typeof raw['name'] !== 'string') continue
          cmds.push({
            name: raw['name'],
            description: typeof raw['description'] === 'string' ? raw['description'].slice(0, 140) : '',
          })
          if (cmds.length >= 64) break
        }
        session.supportsCompact = cmds.some((c) => c.name === 'compact')
        if (cmds.length > 0) this.availableCommands = cmds
        return
      }
      const sid = params['sessionId']
      if (sid !== session.acpSessionId) return
      const turn = session.activeTurn
      if (!turn) return
      if (kind === 'usage_update') {
        const usage = parseAcpUsageUpdate(update)
        if (usage !== undefined) turn.contextWindowUsage = usage
        turn.onActivity?.()
        turn.onExternalActivity?.()
        return
      }
      if (kind === 'compaction_update') {
        const status = typeof update['status'] === 'string' ? update['status'] : ''
        if (status === 'in_progress') {
          turn.upstreamCompacting = true
        } else if (status === 'completed') {
          turn.upstreamCompacting = false
          turn.upstreamCompacted = true
          const summary = extractTextFromBlocks(update['summary'])
          if (summary.trim() !== '') turn.compactionSummaryParts.push(summary)
        } else if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
          turn.upstreamCompacting = false
        }
        turn.onActivity?.()
        turn.onExternalActivity?.()
        return
      }
      if (kind === 'compaction_summary_chunk') {
        const content = update['content']
        if (isRecord(content) && content['type'] === 'text' && typeof content['text'] === 'string' && content['text'] !== '') {
          turn.compactionSummaryParts.push(content['text'])
        }
        turn.upstreamCompacted = true
        turn.onActivity?.()
        turn.onExternalActivity?.()
        return
      }
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        turn.onNoReplay?.()
        const id = update['toolCallId']
        const status = update['status']
        const idKey = typeof id === 'string' && id !== '' ? id : '__unnamed__'
        if (isUpstreamCompactionToolUpdate(update)) {
          if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
            turn.compactionToolIds.delete(idKey)
          } else {
            turn.compactionToolIds.add(idKey)
            if (status === 'completed') turn.upstreamCompacted = true
          }
        } else if (turn.compactionToolIds.has(idKey)) {
          if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
            turn.compactionToolIds.delete(idKey)
          } else if (status === 'completed') {
            turn.upstreamCompacted = true
          }
        }
        // Only an actual failed notification is evidence. The input can contain
        // arbitrary example code and this warm child can serve many later turns.
        if (turn.ptc) {
          const keyed = typeof id === 'string' && id !== ''
          const missing = isRunCodeNotFound(update) || isRunCodeNotFound(update['title'])
          if (keyed && missing) turn.ptc.diagnostics.add(id)
          if (status === 'failed' && (missing || (keyed && turn.ptc.diagnostics.has(id)))) {
            turn.ptc.failedTools.add(keyed ? id : undefined)
            turn.ptc.consecutiveNotFound += 1
            if (turn.ptc.consecutiveNotFound >= PTC_MAX_CONSECUTIVE_NOT_FOUND && turn.textParts.length === 0) {
              turn.onNoReplay?.()
              turn.expire?.(ptcUnavailableError())
              return
            }
          } else if (status === 'completed' && keyed) {
            turn.ptc.failedTools.delete(id)
            turn.ptc.consecutiveNotFound = 0
          }
        }
        if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled') {
          if (typeof id === 'string') turn.ptc?.diagnostics.delete(id)
          turn.pendingTools.complete(id)
        } else if (kind === 'tool_call' || status === 'pending' || status === 'in_progress') {
          // An unkeyed progress update is not another invocation.
          if (kind === 'tool_call' || (typeof id === 'string' && id) || !turn.pendingTools.size) {
            turn.pendingTools.start(id)
          }
        }
      }
      // Re-arm once, against the new state (including the last tool finishing).
      turn.onActivity?.()
      turn.onExternalActivity?.()
      const content = update['content']
      if (!isRecord(content) || content['type'] !== 'text' || typeof content['text'] !== 'string') return
      const piece = content['text']
      if (piece === '') return
      if (kind === 'agent_message_chunk') {
        // A later answer can recover from the native attempt. Explicit errors
        // in the answer itself are checked on the assembled text, not per token.
        if (turn.ptc && piece.trim()) {
          if (turn.ptc.failedTools.size) turn.ptc.failedTools.clear()
          turn.ptc.consecutiveNotFound = 0
        }
        turn.textParts.push(piece)
        turn.onText?.(piece)
      } else if (kind === 'agent_thought_chunk') {
        turn.thoughtParts.push(piece)
        turn.onThinking?.(piece)
      }
    }
  }

  /**
   * Return the `allow_once` option id when this permission request is a read-only
   * tool confined to the pool workspace, else `undefined` (caller declines).
   */
  private workspaceReadAllowOption(rawParams: unknown): string | undefined {
    if (!isRecord(rawParams)) return undefined
    const toolCall = rawParams['toolCall']
    if (!isRecord(toolCall)) return undefined
    const kind = toolCall['kind']
    const title = toolCall['title']
    const name = toolCall['name']
    if (kind !== 'read' && title !== 'Read' && name !== 'Read') return undefined

    const rawInput = isRecord(toolCall['rawInput']) ? toolCall['rawInput'] : undefined
    const filePath = rawInput !== undefined
      ? (typeof rawInput['file_path'] === 'string' ? rawInput['file_path'] : typeof rawInput['path'] === 'string' ? rawInput['path'] : undefined)
      : undefined
    if (filePath !== undefined && filePath !== '') {
      const root = resolve(this.deps.cwd)
      const target = resolve(isAbsolute(filePath) ? filePath : join(root, filePath))
      const norm = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
      const r = norm(root)
      const t = norm(target)
      if (t !== r && !t.startsWith(r.endsWith(sep) ? r : r + sep)) return undefined
    }

    const options = rawParams['options']
    if (Array.isArray(options)) {
      for (const opt of options) {
        if (!isRecord(opt)) continue
        if ((opt['optionId'] === 'allow_once' || opt['kind'] === 'allow_once') && typeof opt['optionId'] === 'string' && opt['optionId'] !== '') {
          return opt['optionId']
        }
      }
    }
    return 'allow_once'
  }

  private attachProcessHandlers(session: PoolSession): void {
    const onLine = (line: string) => this.handleLine(session, line)
    session.child.stdout?.on('data', (chunk: Buffer) => {
      if (session.closed) return
      session.frames.push(chunk, onLine)
      if (session.frames.error) this.retireSession(session, true, session.frames.error)
      else if (session.frames.hasPartial) {
        // A large update may span several idle windows before its newline.
        // These heartbeats never extend an individual tool's deadline.
        session.activeTurn?.onActivity?.()
        session.activeTurn?.onExternalActivity?.()
      }
    })
    session.child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      // Only this prompt's stderr may explain a failed RPC or an abrupt exit.
      session.activeTurn?.ptc?.stderr.push(chunk)
      session.stderr += chunk
      if (session.stderr.length > 100_000) session.stderr = session.stderr.slice(-50_000)
    })
    const onDead = (reason: 'error' | 'close', code = session.child.exitCode): void => {
      if (session.closed) return
      const err = new DoubaoUpstreamError(
        reason === 'error' && session.stderr.trim() !== ''
          ? `ACP 子进程异常：${session.stderr.trim().slice(-300)}`
          : `ACP 子进程已退出（exit=${String(code)}）`,
        undefined,
        false,
        { kind: 'network', transport: true },
      )
      // An error (including EPIPE) need not mean the child actually exited.
      this.retireSession(session, reason === 'error', err)
    }
    session.child.stdin?.on('error', () => { if (!session.exited) onDead('error') })
    session.child.on('error', () => onDead('error'))
    session.detachProcess = watchCliClose(session.child, () => {
      session.exited = true
      // Keep parsing this turn's buffered reply, but never reuse the dead child.
      if (this.sessions.get(session.key) === session) this.sessions.delete(session.key)
      session.activeTurn?.pendingTools.disarm()
      session.activeTurn?.onActivity?.()
    }, (code, drainExpired) => {
      onLine(session.frames.takeTail())
      // A stuck pipe leaves the prompt's outcome uncertain even with no visible text.
      if (drainExpired) session.activeTurn?.onNoReplay?.()
      onDead('close', code)
    })
  }

  private sweepIdle(): void {
    const now = Date.now()
    for (const s of [...this.sessions.values()]) {
      if (s.closed || s.child.exitCode !== null || s.child.signalCode !== null) {
        this.retireSession(s)
        continue
      }
      if (!s.busy && now - s.lastUsedAt > this.idleTtlMs) {
        this.retireSession(s)
      }
    }
  }

  private evictLruIfFull(): void {
    while (this.sessions.size >= this.maxSessions) {
      let oldest: PoolSession | undefined
      for (const s of this.sessions.values()) {
        if (s.busy) continue
        if (oldest === undefined || s.lastUsedAt < oldest.lastUsedAt) oldest = s
      }
      if (oldest === undefined) return // Every session busy: allow temporary overflow.
      this.retireSession(oldest)
    }
  }

  private isReusable(s: PoolSession): boolean {
    return !s.closed && s.child.exitCode === null && s.child.signalCode === null
  }

  private spawnSession(key: string, skillArgs: string[]): PoolSession {
    this.evictLruIfFull()
    const workdir = this.deps.cwd
    const env = this.deps.env()
    const spawnArgs = ['acp', 'serve', '-C', workdir, ...skillArgs]
    const child = this.spawnImpl(this.deps.bin, spawnArgs, {
      cwd: workdir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const placeholder: PoolSession = {
      key, skillArgs,
      child,
      acpSessionId: '',
      conversationId: undefined,
      modelId: undefined,
      effort: undefined,
      mode: undefined,
      supportsCompact: false,
      compactedClean: false,
      completedTurns: 0,
      lastUsedAt: Date.now(),
      busy: false,
      closed: false,
      exited: false,
      closingForReplace: false,
      nextRpcId: 1,
      frames: new CliFrameReader('ACP'),
      stderr: '',
      pending: new Map(),
      activeTurn: undefined,
    }
    this.attachProcessHandlers(placeholder)
    // Own the child before the first RPC so dispose/exit also cover a stuck handshake.
    this.sessions.set(key, placeholder)
    return placeholder
  }

  private async initializeSession(session: PoolSession): Promise<void> {
    await this.sendRequest(session, 'initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'dsh-connect-doubao', version: '0.9.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, ACP_HANDSHAKE_TIMEOUT_MS)

    const sn = await this.sendRequest<SessionNewResult>(session, 'session/new', {
      cwd: this.deps.cwd,
      mcpServers: [],
    }, ACP_HANDSHAKE_TIMEOUT_MS)
    if (typeof sn?.sessionId !== 'string' || sn.sessionId === '') {
      throw new DoubaoUpstreamError('ACP session/new 未返回 sessionId', undefined, false, { kind: 'upstream' })
    }
    session.acpSessionId = sn.sessionId

    // Track server-reported initial model & effort so we only call set_config_option on change.
    const modelOpt = Array.isArray(sn.configOptions) ? sn.configOptions.find((c) => c?.id === 'model') : undefined
    const effortOpt = Array.isArray(sn.configOptions) ? sn.configOptions.find((c) => c?.id === 'effort') : undefined
    session.modelId = typeof modelOpt?.currentValue === 'string'
      ? modelOpt.currentValue
      : (typeof sn.models?.currentModelId === 'string' ? sn.models.currentModelId : undefined)
    session.effort = typeof effortOpt?.currentValue === 'string' ? effortOpt.currentValue : undefined
    session.mode = typeof sn.modes?.currentModeId === 'string' ? sn.modes.currentModeId : 'default'
  }

  private async applySessionOptions(
    session: PoolSession,
    modelId: string | undefined,
    effort: string | undefined,
    mode: 'default' | 'plan' | undefined,
  ): Promise<void> {
    if (mode !== undefined && session.mode !== mode) {
      // Older servers start in default mode and need no RPC. If an actual
      // switch fails, retire this child before sending the prompt: cliChat can
      // still use the corresponding non-interactive CLI mode.
      await this.sendRequest(session, 'session/set_mode', {
        sessionId: session.acpSessionId,
        modeId: mode,
      }, 20_000)
      session.mode = mode
    }
    if (modelId !== undefined && modelId !== '' && session.modelId !== modelId) {
      const res = await this.sendRequest<{ configOptions?: SessionConfigOption[] }>(session, 'session/set_config_option', {
        sessionId: session.acpSessionId,
        configId: 'model',
        value: modelId,
      }, 30_000)
      const opt = Array.isArray(res?.configOptions) ? res.configOptions.find((c) => c?.id === 'model') : undefined
      session.modelId = typeof opt?.currentValue === 'string' ? opt.currentValue : modelId
      // A model change can reset effort. Never reuse the previous model's cached value.
      const nextEffort = Array.isArray(res?.configOptions) ? res.configOptions.find(c => c?.id === 'effort') : undefined
      session.effort = typeof nextEffort?.currentValue === 'string' ? nextEffort.currentValue : undefined
    }
    if (effort !== undefined && effort !== '' && session.effort !== effort) {
      try {
        const res = await this.sendRequest<{ configOptions?: SessionConfigOption[] }>(session, 'session/set_config_option', {
          sessionId: session.acpSessionId,
          configId: 'effort',
          value: effort,
        }, 30_000)
        const opt = Array.isArray(res?.configOptions) ? res.configOptions.find((c) => c?.id === 'effort') : undefined
        session.effort = typeof opt?.currentValue === 'string' ? opt.currentValue : effort
      } catch (error) {
        if (session.closed) throw error
        // An unsupported rung is non-fatal. Keep the last confirmed value so a
        // later turn can retry the setting rather than silently skipping it.
      }
    }
  }

  /** Select the process inside the queue: a queued turn must never replace a busy child. */
  private acquire(options: AcpChatCallOptions): { session: PoolSession; warm: boolean } {
    this.sweepIdle()
    const key = options.sessionKey && options.sessionKey !== ''
      ? `sk:${options.sessionKey}`
      : options.conversationId && options.conversationId !== ''
        ? `conv:${options.conversationId}`
        : `turn:${Date.now()}:${Math.random().toString(36).slice(2)}`

    // --skill-dir is a process option, not a per-session RPC. Only the next
    // turn with changed directories has to rebuild its full context.
    const skillArgs = buildSkillDirArgs(this.deps.extraSkillDirs?.())
    const existing = this.sessions.get(key)
    const sameSkills = existing !== undefined
      && existing.skillArgs.length === skillArgs.length
      && existing.skillArgs.every((arg, i) => arg === skillArgs[i])
    if (existing !== undefined && sameSkills && !existing.busy && this.isReusable(existing)
      && !existing.compactedClean
      && options.continueConversation === true
      && (options.conversationId === undefined || options.conversationId === (existing.conversationId ?? existing.acpSessionId))) {
      // Keep LRU ordering fresh: re-insert.
      this.sessions.delete(key)
      this.sessions.set(key, existing)
      return { session: existing, warm: true }
    }
    // Reuse a warm ACP session whose server context section was just cleared via `/compact`.
    // Only allowed when the caller explicitly passes `reuseCompactedSection: true` (post-compaction
    // checkpoint turn); ordinary branches/rewinds still retire and spawn a fresh thread.
    if (existing !== undefined && sameSkills && !existing.busy && this.isReusable(existing)
      && existing.compactedClean
      && options.continueConversation !== true
      && options.reuseCompactedSection === true) {
      existing.compactedClean = false
      this.sessions.delete(key)
      this.sessions.set(key, existing)
      return { session: existing, warm: true }
    }
    if (existing !== undefined) {
      // Either dead, busy on another turn, or caller says this is a NEW conversation
      // (e.g. after DSH compaction without in-place section reset): retire old warm session so we never mix histories.
      existing.closingForReplace = true
      this.retireSession(existing)
    }

    return { session: this.spawnSession(key, skillArgs), warm: false }
  }

  /**
   * Synchronize a DSH compaction onto the corresponding warm ACP session.
   *
   * When Doubao CLI advertises `/compact` (which invokes server `clear_context` /
   * `startContextSection` without an LLM inference call), sends `/compact` on the
   * same warm ACP process so DSH and Doubao CLI reset their context window
   * simultaneously on the same cloud conversation. Falls back to retiring the
   * warm session so the next turn opens cleanly without pre-compaction history.
   */
  async compact(sessionKey: string, externalSignal?: AbortSignal): Promise<AcpCompactResult> {
    if (!sessionKey) return { ok: true, mode: 'noop' }
    const signal = externalSignal ? AbortSignal.any([externalSignal, this.shutdown.signal]) : this.shutdown.signal
    if (signal.aborted) return { ok: false, mode: 'noop' }
    try {
      return await this.deps.enqueue(async () => {
        this.sweepIdle()
        const key = `sk:${sessionKey}`
        const s = this.sessions.get(key)
        if (!s) return { ok: true, mode: 'noop' }
        if (s.busy || !this.isReusable(s)) {
          if (!this.isReusable(s)) this.retireSession(s)
          return { ok: false, mode: 'retired' }
        }
        if (s.compactedClean) return { ok: true, mode: 'acp-section' }
        if (s.conversationId === undefined && s.acpSessionId !== '') {
          s.conversationId = this.deps.resolveConversationId !== undefined
            ? this.deps.resolveConversationId(s.acpSessionId)
            : extractConversationIdFromValues(this.readDbValues(s.acpSessionId), s.acpSessionId)
        }
        if (!s.supportsCompact || s.completedTurns <= 0) {
          s.closingForReplace = true
          this.retireSession(s)
          return { ok: true, mode: 'retired' }
        }
        s.busy = true
        s.stderr = ''
        const onAbort = (): void => {
          this.sendNotification(s, 'session/cancel', { sessionId: s.acpSessionId })
          this.retireSession(s)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          if (signal.aborted) {
            this.retireSession(s)
            return { ok: false, mode: 'retired' }
          }
          const res = await this.sendRequest<PromptResult>(
            s,
            'session/prompt',
            {
              sessionId: s.acpSessionId,
              prompt: [{ type: 'text', text: '/compact' }],
            },
            ACP_COMPACT_TIMEOUT_MS,
          )
          if (signal.aborted || s.closed || s.frames.error || res?.stopReason !== 'end_turn') {
            this.retireSession(s)
            return { ok: false, mode: 'retired' }
          }
          s.compactedClean = true
          return { ok: true, mode: 'acp-section' }
        } catch {
          this.retireSession(s)
          return { ok: false, mode: 'retired' }
        } finally {
          signal.removeEventListener('abort', onAbort)
          s.busy = false
          s.lastUsedAt = Date.now()
          if (s.exitWait) await s.exitWait
        }
      }, signal)
    } catch {
      return { ok: false, mode: 'noop' }
    }
  }

  async chat(prompt: string, options: AcpChatCallOptions): Promise<DoubaoChatResult> {
    const signal = options.signal ? AbortSignal.any([options.signal, this.shutdown.signal]) : this.shutdown.signal
    return this.deps.enqueue(async () => {
      if (signal.aborted) throw abortError()
      const { session: s, warm } = this.acquire(options)
      const replayedHistory = !warm && !!options.fallbackPrompt?.trim()
      const promptToSend = replayedHistory ? options.fallbackPrompt : prompt
      s.busy = true
      // Process errors include this buffer, so reset it before even the warm config RPCs.
      s.stderr = ''
      const textParts: string[] = []
      const thoughtParts: string[] = []
      const timeout = Promise.withResolvers<never>()
      const expire = (error: DoubaoUpstreamError): void => {
        // Settle FIRST: the CLI may synchronously reply 'cancelled' on notification.
        timeout.reject(error)
        s.activeTurn = undefined
        this.sendNotification(s, 'session/cancel', { sessionId: s.acpSessionId })
        this.retireSession(s)
      }
      const turn: ActiveTurnState = {
        ptc: isPtcToolSet(options.declaredTools)
          ? { diagnostics: new Set(), failedTools: new Set(), consecutiveNotFound: 0, stderr: new PtcStderr() }
          : undefined,
        textParts,
        thoughtParts,
        onText: options.callbacks?.onText,
        onThinking: options.callbacks?.onThinking,
        onExternalActivity: options.callbacks?.onActivity,
        onNoReplay: options.onNoReplay,
        expire,
        pendingTools: new PendingCliTools(expire),
        upstreamCompacting: false,
        upstreamCompacted: false,
        compactionToolIds: new Set(),
        compactionSummaryParts: [],
        contextWindowUsage: undefined,
      }

      const idleTimeoutMs = this.deps.timeoutMs
      const maxTurnMs = this.deps.maxTurnMs ?? ACP_TURN_MAX_MS
      const hasMaxTurnCap = Number.isFinite(maxTurnMs) && maxTurnMs > 0
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let maxTimer: ReturnType<typeof setTimeout> | undefined
      let abortGraceTimer: ReturnType<typeof setTimeout> | undefined

      const onAbort = (): void => {
        // No prompt exists to cancel during initialize/new/configuration.
        if (!s.activeTurn || s.exited) {
          this.retireSession(s)
          return
        }
        s.activeTurn = undefined
        turn.pendingTools.clear()
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        if (maxTimer !== undefined) clearTimeout(maxTimer)
        this.sendNotification(s, 'session/cancel', { sessionId: s.acpSessionId })
        abortGraceTimer = setTimeout(() => {
          if (!s.closed) this.retireSession(s)
        }, ACP_ABORT_GRACE_MS)
        abortGraceTimer.unref?.()
      }

      signal.addEventListener('abort', onAbort, { once: true })
      try {
        if (signal.aborted) throw abortError()
        if (!warm) await this.initializeSession(s)
        if (signal.aborted) throw abortError()
        await this.applySessionOptions(s, options.modelId, options.effort, options.mode)
        if (signal.aborted) throw abortError()

        // stdin.write can synchronously deliver the first tool call.
        s.activeTurn = turn
        const timedOut = (label: string, ms: number): void => {
          expire(new DoubaoUpstreamError(`timeout: 豆包 ACP ${label}（${Math.round(ms / 1000)} 秒）`, undefined, false, {
            kind: 'upstream',
          }))
        }
        turn.onActivity = () => {
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          // Tools own independent deadlines. Normal idle time resumes only
          // after the last one finishes (and after any upstream compaction ends).
          if (s.exited || idleTimeoutMs <= 0 || turn.pendingTools.size > 0 || turn.upstreamCompacting) return
          idleTimer = setTimeout(() => timedOut('长时间无新输出', idleTimeoutMs), idleTimeoutMs)
          idleTimer.unref?.()
        }
        turn.onActivity()
        if (hasMaxTurnCap) {
          maxTimer = setTimeout(() => timedOut('单轮总时长超出上限', maxTurnMs), maxTurnMs)
          maxTimer.unref?.()
        }

        const promptPromise = this.sendRequest<PromptResult>(
          s,
          'session/prompt',
          {
            sessionId: s.acpSessionId,
            prompt: [{ type: 'text', text: promptToSend }],
          },
          hasMaxTurnCap ? maxTurnMs + ACP_ABORT_GRACE_MS : undefined,
        )

        const res = await Promise.race([promptPromise, timeout.promise])
        if (signal.aborted) throw abortError()
        if (s.frames.error) throw s.frames.error
        // A terminal result is not a transport failure, even if no text arrived.
        turn.onNoReplay?.()
        const stopReason = res?.stopReason ?? 'end_turn'
        if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') {
          throw new DoubaoUpstreamError(`ACP 回合异常结束（stopReason=${stopReason}）`, undefined, false, {
            kind: 'upstream',
          })
        }

        // Stderr can describe an earlier attempt; only use it for unanswered turns.
        const answer = textParts.join('')
        const ptcFailure = turn.ptc && (turn.ptc.failedTools.size > 0 || (!answer.trim() && turn.ptc.stderr.hasFailure()))
        const text = ptcReplyText(answer, options.declaredTools, ptcFailure)
        const reasoningText = thoughtParts.join('')
        if (s.conversationId === undefined) {
          s.conversationId = this.deps.resolveConversationId !== undefined
            ? this.deps.resolveConversationId(s.acpSessionId)
            : extractConversationIdFromValues(this.readDbValues(s.acpSessionId), s.acpSessionId)
        }
        const conversationId = s.conversationId ?? s.acpSessionId
        s.completedTurns += 1
        const compacted = turn.upstreamCompacted || turn.compactionToolIds.size > 0
        const compactionSummary = turn.compactionSummaryParts.join('').trim()
        const telemetry: DoubaoUpstreamTelemetry | undefined =
          turn.contextWindowUsage !== undefined || compacted
            ? {
                ...(turn.contextWindowUsage !== undefined ? { contextWindowUsage: turn.contextWindowUsage } : {}),
                ...(compacted ? { compacted: true } : {}),
                ...(compactionSummary !== '' ? { compactionSummary } : {}),
              }
            : undefined

        return {
          text: text !== '' ? text : '（豆包 CLI 返回了空回复）',
          conversationId,
          ...(s.conversationId === undefined ? { localConversationId: true as const } : {}),
          ...(replayedHistory ? { replayedHistory: true } : {}),
          thinking: reasoningText.length > 0,
          ...(reasoningText !== '' ? { reasoningText } : {}),
          ...(telemetry !== undefined ? { telemetry } : {}),
          images: [],
        }
      } catch (error) {
        // A failed prompt may already have mutated the child, even if no text
        // arrived. Never resume it after cancellation or a successful -p replay.
        this.retireSession(s)
        if (signal.aborted || s.closingForReplace) throw abortError()
        // This also covers oversized handshake/config replies before activeTurn exists.
        if (s.frames.error) {
          turn.onNoReplay?.()
          throw s.frames.error
        }
        if (turn.ptc && (turn.ptc.failedTools.size || turn.ptc.stderr.hasFailure() || isRunCodeNotFound(textParts.join('')))) {
          turn.onNoReplay?.()
          throw ptcUnavailableError()
        }
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
        turn.pendingTools.clear()
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        if (maxTimer !== undefined) clearTimeout(maxTimer)
        if (abortGraceTimer !== undefined) clearTimeout(abortGraceTimer)
        s.activeTurn = undefined
        s.busy = false
        s.lastUsedAt = Date.now()
        // Keep the FIFO slot through termination, not through pipe closure.
        if (s.exitWait) await s.exitWait
      }
    }, signal, options.callbacks?.onQueueWait)
  }

  dispose(): void {
    if (this.shutdown.signal.aborted) return
    this.shutdown.abort()
    for (const s of [...this.sessions.values()]) {
      s.closingForReplace = true
      this.retireSession(s)
    }
    this.sessions.clear()
    if (typeof process !== 'undefined' && typeof process.removeListener === 'function') {
      process.removeListener('exit', this.onProcessExit)
    }
  }
}
