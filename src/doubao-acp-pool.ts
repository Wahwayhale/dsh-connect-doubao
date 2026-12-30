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
 *     `session/set_config_option`). LRU eviction (default 3) and idle TTL (20 min)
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
import type { ChatRequestOptions, DoubaoChatResult, StreamCallbacks } from './doubao-types.ts'
import { DoubaoUpstreamError } from './doubao-types.ts'

export const ACP_POOL_MAX_SESSIONS = 8
export const ACP_SESSION_IDLE_TTL_MS = 60 * 60 * 1000
/** Hard wall-clock cap per turn (`0` = unlimited; governed only by idle timeout & AbortSignal). */
export const ACP_TURN_MAX_MS = 0
const ACP_HANDSHAKE_TIMEOUT_MS = 45_000
const ACP_ABORT_GRACE_MS = 15_000

type SpawnFn = typeof spawn

export interface AcpPoolDependencies {
  spawn?: SpawnFn
  killTree?: (child: ChildProcess) => void
  /** Read CLI `db_storage.json` `values` map (used to map ACP uuid -> numeric conversationId). */
  readDbValues?: () => Record<string, unknown> | undefined
  /** Resolve numeric cloud conversation id from raw db values for an ACP uuid. */
  resolveConversationId?: (acpSessionId: string) => string | undefined
  bin: string
  cwd: string
  env: () => NodeJS.ProcessEnv
  /** Optional extra `--skill-dir` paths forwarded to `doubao acp serve`. */
  extraSkillDirs?: () => readonly string[]
  /** Serialized execution runner (same queue as `-p` turns). */
  enqueue: <T>(fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>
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
  textParts: string[]
  thoughtParts: string[]
  onText?: ((delta: string) => void) | undefined
  onThinking?: ((delta: string) => void) | undefined
  onExternalActivity?: (() => void) | undefined
  onActivity?: (() => void) | undefined
  /** Tool calls currently executing inside the CLI (idle timeout is suspended while non-empty). */
  pendingTools: Set<string>
}

interface PoolSession {
  key: string
  child: ChildProcess
  acpSessionId: string
  conversationId: string | undefined
  modelId: string | undefined
  effort: string | undefined
  mode: string | undefined
  lastUsedAt: number
  busy: boolean
  closed: boolean
  closingForReplace: boolean
  nextRpcId: number
  buf: string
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
 * Pure local JSON read — only invoked once per newly created warm ACP session.
 */
function defaultReadDbValues(): Record<string, unknown> | undefined {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return undefined
  const root = join(localAppData, 'doubao_cli', 'doubao-cli-pc-login')
  if (!existsSync(root)) return undefined
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const file = join(root, ent.name, 'db_storage.json')
      if (!existsSync(file)) continue
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (isRecord(parsed) && isRecord(parsed['values'])) return parsed['values']
      } catch {
        // Partial write while CLI persists — try other uid folders or return undefined.
      }
    }
  } catch {
    // Best effort.
  }
  return undefined
}

function extractConversationIdFromValues(values: Record<string, unknown> | undefined, acpSessionId: string): string | undefined {
  if (!values) return undefined
  const row = unwrapJson(values[`acp:session:${acpSessionId}`])
  if (!isRecord(row)) return undefined
  const cid = row['conversationId']
  if (typeof cid === 'string' && /^\d{6,}$/.test(cid)) return cid
  if (typeof cid === 'number' && Number.isInteger(cid) && cid > 0) return String(cid)
  return undefined
}

export class DoubaoAcpPool {
  private readonly sessions = new Map<string, PoolSession>()
  private readonly maxSessions: number
  private readonly idleTtlMs: number
  private readonly spawnImpl: SpawnFn
  private readonly readDbValues: () => Record<string, unknown> | undefined
  private availableCommands: AcpAvailableCommandView[] = []
  private disposed = false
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
    if (session.closed || session.child.stdin === null || session.child.stdin.writableEnded) return false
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

  private retireSession(session: PoolSession, killChild = true): void {
    if (!session.closed) {
      session.closed = true
      this.rejectAllPending(session, new DoubaoUpstreamError('ACP 会话已关闭', undefined, false, { kind: 'network', transport: true }))
    }
    if (this.sessions.get(session.key) === session) {
      this.sessions.delete(session.key)
    }
    if (killChild) {
      try { this.deps.killProcessTree(session.child) } catch {
        try { session.child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }
  }

  private handleLine(session: PoolSession, line: string): void {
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
        if (cmds.length > 0) this.availableCommands = cmds
        return
      }
      const sid = params['sessionId']
      if (sid !== session.acpSessionId) return
      const turn = session.activeTurn
      if (!turn) return
      turn.onActivity?.()
      turn.onExternalActivity?.()
      if (kind === 'tool_call' && typeof update['toolCallId'] === 'string') {
        const status = update['status']
        if (status !== 'completed' && status !== 'failed') {
          turn.pendingTools.add(update['toolCallId'])
          turn.onActivity?.()
        }
        return
      }
      if (kind === 'tool_call_update' && typeof update['toolCallId'] === 'string') {
        const status = update['status']
        if (status === 'completed' || status === 'failed') {
          turn.pendingTools.delete(update['toolCallId'])
          turn.onActivity?.()
        }
        return
      }
      const content = update['content']
      if (!isRecord(content) || content['type'] !== 'text' || typeof content['text'] !== 'string') return
      const piece = content['text']
      if (piece === '') return
      if (kind === 'agent_message_chunk') {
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
    session.child.stdout?.on('data', (chunk: Buffer | string) => {
      session.buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let nl = session.buf.indexOf('\n')
      while (nl !== -1) {
        const line = session.buf.slice(0, nl)
        session.buf = session.buf.slice(nl + 1)
        this.handleLine(session, line)
        nl = session.buf.indexOf('\n')
      }
      if (session.buf.length > 8 * 1024 * 1024) session.buf = session.buf.slice(-1_048_576)
    })
    session.child.stderr?.on('data', (chunk: Buffer | string) => {
      session.stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (session.stderr.length > 100_000) session.stderr = session.stderr.slice(-50_000)
    })
    const onDead = (reason: string): void => {
      const wasReplace = session.closingForReplace
      if (!session.closed) {
        session.closed = true
        const err = new DoubaoUpstreamError(
          reason === 'error' && session.stderr.trim() !== ''
            ? `ACP 子进程异常：${session.stderr.trim().slice(-300)}`
            : `ACP 子进程已退出（exit=${String(session.child.exitCode)}）`,
          undefined,
          false,
          { kind: 'network', transport: true },
        )
        this.rejectAllPending(session, err)
      }
      if (!wasReplace && this.sessions.get(session.key) === session) {
        this.sessions.delete(session.key)
      }
    }
    session.child.on('error', () => onDead('error'))
    session.child.on('close', () => onDead('close'))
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

  private async createWarmSession(key: string): Promise<PoolSession> {
    this.evictLruIfFull()
    const workdir = this.deps.cwd
    const env = this.deps.env()
    const spawnArgs = ['acp', 'serve', '-C', workdir]
    for (const dir of this.deps.extraSkillDirs?.() ?? []) {
      const trimmed = dir.trim()
      if (trimmed !== '' && existsSync(trimmed)) spawnArgs.push('--skill-dir', resolve(trimmed))
    }
    const child = this.spawnImpl(this.deps.bin, spawnArgs, {
      cwd: workdir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const placeholder: PoolSession = {
      key,
      child,
      acpSessionId: '',
      conversationId: undefined,
      modelId: undefined,
      effort: undefined,
      mode: undefined,
      lastUsedAt: Date.now(),
      busy: false,
      closed: false,
      closingForReplace: false,
      nextRpcId: 1,
      buf: '',
      stderr: '',
      pending: new Map(),
      activeTurn: undefined,
    }
    this.attachProcessHandlers(placeholder)
    try {
      await this.sendRequest(placeholder, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-connect-doubao', version: '0.9.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, ACP_HANDSHAKE_TIMEOUT_MS)

      const sn = await this.sendRequest<SessionNewResult>(placeholder, 'session/new', {
        cwd: workdir,
        mcpServers: [],
      }, ACP_HANDSHAKE_TIMEOUT_MS)
      if (typeof sn?.sessionId !== 'string' || sn.sessionId === '') {
        throw new DoubaoUpstreamError('ACP session/new 未返回 sessionId', undefined, false, { kind: 'upstream' })
      }
      placeholder.acpSessionId = sn.sessionId

      // Track server-reported initial model & effort so we only call set_config_option on change.
      const modelOpt = Array.isArray(sn.configOptions) ? sn.configOptions.find((c) => c?.id === 'model') : undefined
      const effortOpt = Array.isArray(sn.configOptions) ? sn.configOptions.find((c) => c?.id === 'effort') : undefined
      placeholder.modelId = typeof modelOpt?.currentValue === 'string'
        ? modelOpt.currentValue
        : (typeof sn.models?.currentModelId === 'string' ? sn.models.currentModelId : undefined)
      placeholder.effort = typeof effortOpt?.currentValue === 'string' ? effortOpt.currentValue : undefined
      placeholder.mode = typeof sn.modes?.currentModeId === 'string' ? sn.modes.currentModeId : 'default'

      this.sessions.set(key, placeholder)
      return placeholder
    } catch (error) {
      this.retireSession(placeholder)
      throw error
    }
  }

  private async applySessionOptions(
    session: PoolSession,
    modelId: string | undefined,
    effort: string | undefined,
    mode: 'default' | 'plan' | undefined,
  ): Promise<void> {
    if (mode !== undefined && session.mode !== mode) {
      try {
        await this.sendRequest(session, 'session/set_mode', {
          sessionId: session.acpSessionId,
          modeId: mode,
        }, 20_000)
        session.mode = mode
      } catch {
        // Older CLI builds without session/set_mode still work cleanly in default mode.
      }
    }
    if (modelId !== undefined && modelId !== '' && session.modelId !== modelId) {
      const res = await this.sendRequest<{ configOptions?: SessionConfigOption[] }>(session, 'session/set_config_option', {
        sessionId: session.acpSessionId,
        configId: 'model',
        value: modelId,
      }, 30_000)
      const opt = Array.isArray(res?.configOptions) ? res.configOptions.find((c) => c?.id === 'model') : undefined
      session.modelId = typeof opt?.currentValue === 'string' ? opt.currentValue : modelId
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
      } catch {
        // Effort availability varies by model (`Unknown configuration` on a rung a model lacks).
        // Never fail a whole turn for effort — keep session's current effort and move on.
        session.effort = effort
      }
    }
  }

  /**
   * Run one chat turn on a warm ACP session. Caller (`cliChat`) handles fallback
   * to `-p` if this rejects before any text was emitted to the caller.
   */
  async chat(prompt: string, options: AcpChatCallOptions): Promise<DoubaoChatResult> {
    if (this.disposed) throw new DoubaoUpstreamError('ACP 会话池已销毁', undefined, false, { kind: 'upstream', local: true })
    if (options.signal?.aborted) throw abortError()

    this.sweepIdle()
    const key = options.sessionKey && options.sessionKey !== ''
      ? `sk:${options.sessionKey}`
      : options.conversationId && options.conversationId !== ''
        ? `conv:${options.conversationId}`
        : `turn:${Date.now()}:${Math.random().toString(36).slice(2)}`

    let session: PoolSession | undefined
    const existing = this.sessions.get(key)
    if (existing !== undefined && this.isReusable(existing) && options.continueConversation === true) {
      session = existing
      // Keep LRU ordering fresh: re-insert.
      this.sessions.delete(key)
      this.sessions.set(key, existing)
    } else if (existing !== undefined) {
      // Either dead, busy on another turn, or caller says this is a NEW conversation
      // (e.g. after DSH compaction): retire old warm session so we never mix histories.
      existing.closingForReplace = true
      this.retireSession(existing)
    }

    const isWarmContinuation = session !== undefined
    // Warm continuation sends only the delta; a cold session (even on a continuation
    // turn where pool lost the warm process after restart/eviction) gets full history.
    const promptToSend = isWarmContinuation
      ? prompt
      : (options.fallbackPrompt !== undefined && options.fallbackPrompt.trim() !== '' ? options.fallbackPrompt : prompt)

    if (session === undefined) {
      session = await this.createWarmSession(key)
    }
    const s: PoolSession = session

    return this.deps.enqueue(async () => {
      if (options.signal?.aborted) throw abortError()
      if (!this.isReusable(s)) {
        throw new DoubaoUpstreamError('ACP 热会话子进程已退出', undefined, false, { kind: 'network', transport: true })
      }

      s.busy = true
      const textParts: string[] = []
      const thoughtParts: string[] = []
      const turn: ActiveTurnState = {
        textParts,
        thoughtParts,
        onText: options.callbacks?.onText,
        onThinking: options.callbacks?.onThinking,
        onExternalActivity: options.callbacks?.onActivity,
        pendingTools: new Set<string>(),
      }
      s.activeTurn = turn

      const idleTimeoutMs = this.deps.timeoutMs
      const maxTurnMs = this.deps.maxTurnMs ?? ACP_TURN_MAX_MS
      const hasMaxTurnCap = Number.isFinite(maxTurnMs) && maxTurnMs > 0
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let maxTimer: ReturnType<typeof setTimeout> | undefined
      let abortGraceTimer: ReturnType<typeof setTimeout> | undefined

      try {
        if (options.signal?.aborted) throw abortError()
        await this.applySessionOptions(s, options.modelId, options.effort, options.mode)

        const onAbort = (): void => {
          // Best-effort graceful cancel; if CLI ignores it, force-kill after grace period
          // so the HTTP caller is never held hostage by a stuck session.
          this.sendNotification(s, 'session/cancel', { sessionId: s.acpSessionId })
          abortGraceTimer = setTimeout(() => {
            if (!s.closed) this.retireSession(s)
          }, ACP_ABORT_GRACE_MS)
          abortGraceTimer.unref?.()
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

        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          const expire = (label: string, ms: number): void => {
            // Settle the race FIRST so a fast `cancelled` reply from the CLI
            // cannot overwrite the timeout diagnostic in Promise.race.
            reject(new DoubaoUpstreamError(`timeout: 豆包 ACP ${label}（${Math.round(ms / 1000)} 秒）`, undefined, false, {
              kind: 'upstream',
            }))
            this.sendNotification(s, 'session/cancel', { sessionId: s.acpSessionId })
            // Retire the child so its desynchronized state can never poison the next turn.
            this.retireSession(s)
          }
          const armIdle = (): void => {
            if (idleTimer !== undefined) clearTimeout(idleTimer)
            // Never kill a turn while CLI is executing a long tool (test/build suite)
            // or when idle timeout is configured as 0 (unlimited).
            if (idleTimeoutMs <= 0 || turn.pendingTools.size > 0) return
            idleTimer = setTimeout(() => expire('长时间无新输出', idleTimeoutMs), idleTimeoutMs)
            idleTimer.unref?.()
          }
          turn.onActivity = armIdle
          armIdle()
          if (hasMaxTurnCap) {
            maxTimer = setTimeout(() => expire('单轮总时长超出上限', maxTurnMs), maxTurnMs)
            maxTimer.unref?.()
          }
        })

        if (options.signal !== undefined) {
          if (options.signal.aborted) onAbort()
          else options.signal.addEventListener('abort', onAbort, { once: true })
        }

        try {
          const res = await Promise.race([promptPromise, timeoutPromise])
          if (options.signal?.aborted) throw abortError()

          const text = textParts.join('')
          const reasoningText = thoughtParts.join('')
          if (s.conversationId === undefined) {
            s.conversationId = this.deps.resolveConversationId !== undefined
              ? this.deps.resolveConversationId(s.acpSessionId)
              : extractConversationIdFromValues(this.readDbValues(), s.acpSessionId)
          }
          const conversationId = s.conversationId ?? s.acpSessionId
          const stopReason = res?.stopReason ?? 'end_turn'

          if (stopReason !== 'end_turn' && stopReason !== 'max_tokens' && text === '') {
            throw new DoubaoUpstreamError(`ACP 回合异常结束（stopReason=${stopReason}）`, undefined, false, {
              kind: stopReason === 'cancelled' ? 'upstream' : 'upstream',
            })
          }

          return {
            text: text !== '' ? text : '（豆包 CLI 返回了空回复）',
            conversationId,
            thinking: reasoningText.length > 0,
            ...(reasoningText !== '' ? { reasoningText } : {}),
            images: [],
          }
        } finally {
          turn.onActivity = undefined
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          if (maxTimer !== undefined) clearTimeout(maxTimer)
          if (abortGraceTimer !== undefined) clearTimeout(abortGraceTimer)
          options.signal?.removeEventListener('abort', onAbort)
        }
      } finally {
        s.activeTurn = undefined
        s.busy = false
        s.lastUsedAt = Date.now()
      }
    }, options.signal)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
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
