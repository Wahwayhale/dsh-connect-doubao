/**
 * Official Doubao CLI upstream for the plugin.
 *
 * Replaces BOTH legacy model-serving transports (`/chat/completion` HTTP direct
 * with fingerprint alignment, and CDP `browser-relay` through an open page):
 * every text turn, image turn and model catalog read now goes through the
 * official `@bytedance/doubao-cli` native binary (`doubao`), which carries its
 * own client signing and session.
 *
 * What stays outside this module: the quota card and daily check-in, which read
 * Doubao's account endpoints over plain Cookie HTTP (no desktop client, no CDP,
 * no `/chat/completion`) and therefore keep their own `doubao-auth.ts` cookie jar.
 *
 * Measured against `@bytedance/doubao-cli` 2.42.1 on Windows x64 (2026-12-29):
 *   - `doubao model list --json` lists ~20 models and per-model `efforts`
 *     (`low|medium|high|xhigh|max`); passing an effort a model does not declare
 *     fails with exit 2 `invalid_arguments`, so we clamp to declared efforts.
 *   - `-p -` reads UTF-8 prompt from stdin (`stdio: 'pipe'` works on Windows),
 *     native flags must precede `-p`, `--output-format stream-json` emits NDJSON:
 *     `system/init` → `stream_event` (`content_block_delta.text_delta`) →
 *     `assistant` → `result` (`result.result.content`, `session_id`, `log_id`).
 *   - `--resume <numeric session_id>` continues the same cloud thread.
 *     A deleted/expired thread fails with `712017001` / 数据不存在 (exit 1);
 *     `fallbackPrompt` lets us restart a fresh thread with the full transcript.
 *   - Image generation works without any local skill by explicitly asking for
 *     Doubao's own Seedream (`buildCliImagePrompt` prompt wrapper) and returns an
 *     `https://aka.doubaocdn.com/s/...` short link that 302s to the PNG bytes.
 */
import type { ChildProcess, execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ACP_POOL_MAX_SESSIONS, ACP_SESSION_IDLE_TTL_MS, DoubaoAcpPool, type AcpChatCallOptions, type AcpPoolStatusView } from './doubao-acp-pool.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'
import { emitDiagnostic } from './doubao-diagnostics.ts'
import { DOUBAO_IMAGE_MODEL_ID } from './doubao-catalog.ts'
import { isImageTextModelId } from './shared/settings.ts'
import { runCliImageTurn } from './doubao-cli-images.ts'
import {
  cancelCatalogRefresh,
  invalidateCliCatalog,
  liveCliModels,
  refreshCliModels as discoverCliModels,
  resolveCliEffort,
  resolveCliModelId,
  settledCliModels,
} from './doubao-cli-models.ts'
import {
  cliEnv,
  cliWorkdir,
  ensureWorkspaceAgentsNote,
  execCliJson,
  killCliProcessTree,
  resolveCliBinary,
  setCliProcessOverrides,
  spawnImpl,
} from './doubao-cli-process.ts'
import { abortError, enqueueCliTurn } from './doubao-cli-queue.ts'
import {
  CLI_CHAT_MAX_TURN_MS,
  isDeadCliConversation,
  isRunCodeNotFound,
  ptcReplyText,
  ptcUnavailableError,
  resolveTurnIdleTimeoutMs,
  runCliStreamTurn,
  toCliUpstreamError,
  type CliStreamTurnResult,
} from './doubao-cli-transport.ts'
import { buildToolContract, isPtcToolSet, PTC_TOOL_NOTE } from './doubao-tools.ts'
import { buildSkillDirArgs } from './doubao-skill-dirs.ts'
import {
  DoubaoUpstreamError,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from './doubao-types.ts'

// Keep existing callers and test doubles on the same entry point.
export { FALLBACK_CLI_MODELS, contextWindowForCliModel, type RawCliModel } from './doubao-catalog.ts'
export {
  CLI_IMAGE_TIMEOUT_MS,
  SEEDREAM_MODEL_VERSIONS,
  buildCliImagePrompt,
  collectSessionImageUris,
  extractCliImageUrls,
  type CliImagePromptOptions,
  type SeedreamModelVersion,
} from './doubao-cli-images.ts'
export {
  CLI_EFFORT_ORDER,
  CLI_MODEL_TTL_MS,
  clampCliEffort,
  liveCliModels,
  rateFromTagList,
  readUpstreamRateMap,
  readUpstreamWindowMap,
  resolveCliEffort,
  resolveCliModelId,
  toCliModelInfoList,
  type CliEffort,
} from './doubao-cli-models.ts'
export { cliWorkdir, execCliJson, killCliProcessTree, resolveCliBinary } from './doubao-cli-process.ts'
export { enqueueCliTurn } from './doubao-cli-queue.ts'
export {
  CLI_CHAT_MAX_TURN_MS,
  CLI_CHAT_TIMEOUT_MS,
  isDeadCliConversation,
  resolveTurnIdleTimeoutMs,
  runCliStreamTurn,
  toCliUpstreamError,
  type CliStreamTurnInput,
  type CliStreamTurnResult,
} from './doubao-cli-transport.ts'

/** Discovery and plugin startup share the same CLI account lock as settings. */
export const refreshCliModels: typeof discoverCliModels = options => loginState.loginPending
  ? Promise.resolve(liveCliModels(options?.now))
  : discoverCliModels(options)

/** Pin the exact CLI id, never a display name, legacy mapping or offline fallback.
 * A login or catalog refresh can also happen while the turn waits in the FIFO. */
export async function prepareImageTextModel(modelId: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const generation = loginState.generation
  const unavailable = () => new DoubaoUpstreamError(
    '无法确认所选生图调度模型可用，未发送生图请求。请在豆包设置的模型页刷新目录或重新选择文本模型。',
    undefined, false, { local: true },
  )
  if (!isImageTextModelId(modelId) || loginState.loginPending) throw unavailable()
  if (!settledCliModels().length) {
    // Discovery may be shared by other windows; abort this waiter, not their CLI read.
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(abortError())
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await Promise.race([refreshCliModels(), cancelled.promise])
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }
  const onDispatch = () => {
    signal?.throwIfAborted()
    if (generation !== loginState.generation || loginState.loginPending || !settledCliModels().some(m => m.id === modelId)) {
      throw unavailable()
    }
  }
  onDispatch()
  return { modelId, onDispatch }
}

/** Drop in-memory model catalog and auth caches so the next read reloads fresh. */
export function invalidateCliModels(options: { accountChanged?: boolean } = {}): void {
  invalidateCliCatalog(options.accountChanged)
  authStatusMemo = undefined
}

/* ------------------------------------------------------------------ *
 * Public chat implementation (injectable into createDoubaoShim)
 * ------------------------------------------------------------------ */

/** Keep the staged-image exception consistent with the CLI workspace note. */
function cliToolNote(hasImages: boolean): string {
  return [
    '',
    '',
    '【运行环境约束】当前 CLI 工作目录不是用户的 DSH 工作区。',
    hasImages
      ? '仅可用 Read 查看本轮由插件暂存并列出的图片附件：请直接调用你自带的 Read 工具读取暂存路径，不要输出 doubao-tool 围栏，也不要把已暂存或已附带的图片再传给 DSH 的 read_image。若需读取用户项目工作区内的其他图片文件，可先通过 DSH 的 read_image 获取，待结果暂存后再用自带 Read 查看。严禁调用你自带的 Bash/PowerShell/Write/Edit 等本地工具或读取其他本地文件。'
      : '严禁调用你自带的 Bash/PowerShell/Read/Write/Edit 等本地工具或读取本地文件。',
    '用户工作区的文件与命令操作只能通过上面声明的 DSH 工具并以 ```doubao-tool 代码围栏输出，由外部 DSH 执行后把 [tool result] 发回给你。',
  ].join('\n')
}

function isTimeoutOrCancellation(message: string): boolean {
  return /timeout|timed ?out|cancell?ed|aborted|超时|已取消/i.test(message)
}

function isTimeoutMessage(message: string): boolean {
  return /timeout|timed ?out|超时/i.test(message)
}

/**
 * Coarse reason code for an ACP failure that fell back to `-p`.
 * Only fixed codes leave this function: never the raw upstream message.
 */
export function classifyAcpFallbackReason(error: unknown): string {
  if (error instanceof DoubaoUpstreamError) {
    if (error.local) return 'local'
    if (isTimeoutMessage(error.message)) return 'upstream-timeout'
    if (error.kindHint !== undefined) return error.kindHint
    if (error.transport) return 'transport'
    return 'upstream'
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || isTimeoutMessage(error.message)) return 'timeout'
    return 'error'
  }
  return 'error'
}

type SpawnFn = typeof spawn
type ExecFileFn = typeof execFile
type AcpChatFn = (prompt: string, options: AcpChatCallOptions) => Promise<DoubaoChatResult>

let useAcpByDefault = true
let acpChatOverride: AcpChatFn | undefined
interface CliRuntimeOptions {
  extraSkillDirs?: () => readonly string[]
  acpDefaultMode?: () => 'default' | 'plan'
  imageTextModelId?: () => string
}

type CliChatOptions = ChatRequestOptions & {
  signal?: AbortSignal
  callbacks?: StreamCallbacks
  credentials?: DoubaoCredentials
  /** Full transcript to replay if the CLI rejects a dead thread. */
  fallbackPrompt?: string
}

/** @internal Test seam — pass `undefined` to restore real child_process functions. */
export function __setCliProcessImplForTests(
  next: { spawn?: SpawnFn; execFile?: ExecFileFn; useAcp?: boolean } | undefined,
): void {
  disposeCliAcpPool()
  // Scripted `-p` fakes in existing unit tests exercise the `-p` transport directly;
  // ACP pool has its own unit tests (`tests/acp-pool.test.ts`) with a fake ACP server.
  useAcpByDefault = next === undefined || next.useAcp === true
  setCliProcessOverrides(next)
}

/** Each plugin mount owns its live configuration and lazy ACP workers. The
 * standalone API keeps a separate default so unloading a plugin cannot stop it. */
export function createCliRuntime(config: CliRuntimeOptions = {}) {
  let pool: DoubaoAcpPool | undefined
  const chatAcp: AcpChatFn = (prompt, options) => {
    if (!pool) {
      const workdir = cliWorkdir()
      ensureWorkspaceAgentsNote(workdir)
      pool = new DoubaoAcpPool({
        bin: resolveCliBinary(),
        cwd: workdir,
        env: cliEnv,
        extraSkillDirs: () => config.extraSkillDirs?.() ?? [],
        enqueue: enqueueCliTurn,
        killProcessTree: killCliProcessTree,
        get timeoutMs() { return resolveTurnIdleTimeoutMs() },
        maxTurnMs: CLI_CHAT_MAX_TURN_MS,
        spawn: ((command: string, args: readonly string[], opts: Parameters<SpawnFn>[2]) =>
          spawnImpl(command, args as string[], opts as Parameters<SpawnFn>[2])) as unknown as SpawnFn,
      })
    }
    return pool.chat(prompt, options)
  }
  const read = (): AcpPoolStatusView => pool?.snapshot() ?? {
    ok: true, activeCount: 0, busyCount: 0, maxSessions: ACP_POOL_MAX_SESSIONS,
    idleTtlMs: ACP_SESSION_IDLE_TTL_MS, availableCommands: [], sessions: [],
  }
  return {
    chat: (prompt: string, options: CliChatOptions = {}) => runCliChat(prompt, options, config, chatAcp),
    read,
    reset(forceAll = false): AcpPoolStatusView {
      pool?.reset(forceAll)
      return read()
    },
    dispose() {
      const old = pool
      pool = undefined
      old?.dispose()
    },
  }
}

const defaults: CliRuntimeOptions = {}
const standalone = createCliRuntime(defaults)
export const cliChat = standalone.chat
export const disposeCliAcpPool = standalone.dispose
export const acpPoolStatus = standalone.read
export const resetCliAcpPool = standalone.reset

/** Configure only the standalone API, never a mounted plugin. */
export function configureCliRuntimeOptions(options: CliRuntimeOptions): void {
  delete defaults.extraSkillDirs
  delete defaults.acpDefaultMode
  delete defaults.imageTextModelId
  Object.assign(defaults, options)
}

/** @internal Test seam — inject a fake ACP chat implementation (pass undefined to clear). */
export function __setAcpChatImplForTests(fn: AcpChatFn | undefined): void {
  acpChatOverride = fn
}

/**
 * Text + image model turn entry. Text turns prefer the warm ACP session pool
 * (2–4x lower TTFT, no per-turn process cold start) and fall back cleanly to
 * per-turn `-p` stream-json when ACP fails before emitting any text.
 */
async function runCliChat(
  prompt: string, options: CliChatOptions, config: CliRuntimeOptions, chatAcp: AcpChatFn,
): Promise<DoubaoChatResult> {
  if (options.signal?.aborted) throw abortError()
  if (options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID) {
    const modelId = config.imageTextModelId?.() || (options.modelKey === DOUBAO_IMAGE_MODEL_ID ? undefined : options.modelKey)
    const selection = modelId ? await prepareImageTextModel(modelId, options.signal) : undefined
    return runCliImageTurn(prompt, options, selection)
  }

  const modelId = resolveCliModelId(options.modelKey)
  const effort = resolveCliEffort(modelId, options.reasoningLevel)
  const resumeId = options.conversationId && options.conversationId !== '' ? options.conversationId : undefined
  const hasDeclaredTools = Array.isArray(options.declaredTools) && options.declaredTools.length > 0
  // A transcript can contain old fences even after emulation was turned off.
  const ptc = isPtcToolSet(options.declaredTools)
  const toolSuffix = hasDeclaredTools ? cliToolNote(options.hasImages === true) : ''
  const withTools = (body: string, warm: boolean) => {
    // The shim already budgeted its contract. Direct CLI callers also need
    // the host schema on a new thread, including a cold ACP rebuild.
    if (ptc && !body.endsWith(PTC_TOOL_NOTE)) {
      body += warm ? PTC_TOOL_NOTE : buildToolContract(options.declaredTools!)
    }
    return body + toolSuffix
  }
  const basePrompt = withTools(prompt, options.continueConversation === true)
  const fallbackPrompt = options.fallbackPrompt !== undefined && options.fallbackPrompt.trim() !== ''
    ? withTools(options.fallbackPrompt, false)
    : undefined

  // A turn with output, a tool call or a terminal reply must not be replayed, even for JSON callers.
  let replayUnsafe = false
  let ptcText = ''
  const wrappedCallbacks: StreamCallbacks = {
    ...options.callbacks,
    onText: (delta) => {
      if (delta !== '') replayUnsafe = true
      if (ptc) ptcText += delta
      options.callbacks?.onText?.(delta)
    },
    onThinking: (delta) => {
      if (delta !== '') replayUnsafe = true
      options.callbacks?.onThinking?.(delta)
    },
  }

  let fellBackFromAcp = false
  const acpFn: AcpChatFn | undefined = acpChatOverride
    ?? (useAcpByDefault ? chatAcp : undefined)

  const mode = config.acpDefaultMode?.()
  if (acpFn !== undefined) {
    try {
      const reply = await acpFn(basePrompt, {
        ...options,
        // A cold ACP child sends the full transcript instead of basePrompt.
        ...(fallbackPrompt !== undefined ? { fallbackPrompt } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(mode !== undefined ? { mode } : {}),
        callbacks: wrappedCallbacks,
        onNoReplay: () => { replayUnsafe = true },
      })
      if (!ptc || reply.toolCalls?.length) return reply
      return { ...reply, text: ptcReplyText(reply.text || ptcText, options.declaredTools) }
    } catch (error: unknown) {
      if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error
      // An RPC error can be the only evidence of a native tool invocation.
      if (ptc && (isRunCodeNotFound(error) || isRunCodeNotFound(ptcText))) throw ptcUnavailableError()
      const message = (error as Error)?.message ?? String(error)
      if (replayUnsafe || (error as Error)?.name === 'TimeoutError' || isTimeoutOrCancellation(message)) {
        if (error instanceof DoubaoUpstreamError) throw error
        throw toCliUpstreamError(message)
      }
      // ACP failed before producing output or calling a tool: fall through to `-p` on a clean new
      // thread (never `--resume` a thread that ACP may have already submitted to).
      fellBackFromAcp = true
      emitDiagnostic('acp-fallback', { reason: classifyAcpFallbackReason(error) })
    }
  }

  const executeOnce = (id: string | undefined, text: string): Promise<CliStreamTurnResult> =>
    enqueueCliTurn(() => runCliStreamTurn({
      prompt: text,
      ptc,
      ...(modelId !== undefined ? { modelId } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(id !== undefined ? { resumeId: id } : {}),
      // `-p` is non-interactive: under `ask_always` a Read permission prompt is
      // refused or stalls. For image turns switch to `ask_risky`, where reading a
      // staged image runs unattended while risky commands still require approval.
      permissionMode: options.hasImages ? 'ask_risky' : 'ask_always',
      // An unsupported ACP mode must never turn a plan request into execution.
      extraArgs: [...(mode === 'plan' ? ['--plan'] : []), ...buildSkillDirArgs(config.extraSkillDirs?.())],
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.callbacks?.onText !== undefined ? { onText: options.callbacks.onText } : {}),
      ...(options.callbacks?.onThinking !== undefined ? { onThinking: options.callbacks.onThinking } : {}),
      ...(options.callbacks?.onActivity !== undefined ? { onActivity: options.callbacks.onActivity } : {}),
    }), options.signal, options.callbacks?.onQueueWait)

  let result: CliStreamTurnResult
  let replayedHistory = fellBackFromAcp && fallbackPrompt !== undefined
  try {
    if (fellBackFromAcp) {
      if (replayedHistory) emitDiagnostic('history-replay', { reason: 'acp-fallback' })
      result = await executeOnce(undefined, fallbackPrompt ?? basePrompt)
    } else {
      result = await executeOnce(resumeId, basePrompt)
      // A thread deleted upstream (or expired) should not cost the user this turn:
      // restart once with the full transcript supplied by the shim.
      if (!result.ok && !result.sawNonTextOutput && result.text === '' && resumeId !== undefined && fallbackPrompt !== undefined
        && !(ptc && isRunCodeNotFound(result.errorText))
        && isDeadCliConversation(result.errorText) && !isTimeoutOrCancellation(result.errorText)) {
        replayedHistory = true
        emitDiagnostic('history-replay', { reason: 'dead-conversation' })
        result = await executeOnce(undefined, fallbackPrompt)
      }
    }
  } catch (error: unknown) {
    if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error
    if (ptc && isRunCodeNotFound(error)) throw ptcUnavailableError()
    if (error instanceof DoubaoUpstreamError) throw error
    throw toCliUpstreamError((error as Error)?.message ?? String(error), { spawnError: error as Error })
  }

  const missingRunCode = ptc && isRunCodeNotFound(result.errorText)
  if (!result.ok) {
    if (missingRunCode) throw ptcUnavailableError()
    throw toCliUpstreamError(result.errorText, { timeout: result.exitCode === null && result.errorText.startsWith('timeout:') })
  }

  const text = ptcReplyText(result.text, options.declaredTools, missingRunCode) || '（豆包 CLI 返回了空回复）'
  return {
    text,
    ...(result.sessionId !== undefined ? { conversationId: result.sessionId } : {}),
    ...(result.logId !== undefined ? { messageId: result.logId } : {}),
    ...(replayedHistory ? { replayedHistory: true } : {}),
    thinking: !!result.reasoningText,
    ...(result.reasoningText ? { reasoningText: result.reasoningText } : {}),
    images: [],
  }
}

/* ------------------------------------------------------------------ *
 * Auth status & QR-code login manager (for the settings card)
 * ------------------------------------------------------------------ */

export interface CliAuthStatus {
  installed: boolean
  loggedIn: boolean
  version: string | null
  detail: string | null
  binary: string
}

let authStatusMemo: { at: number; value: CliAuthStatus } | undefined

interface CliAuthOptions { force?: boolean; verify?: boolean; signal?: AbortSignal }

export async function cliAuthStatus(options: CliAuthOptions = {}): Promise<CliAuthStatus> {
  // Never spawn a competing `auth status` process while QR login holds the
  // account/session lock — concurrent auth commands can abort the login flow.
  if (loginState.loginPending) {
    return {
      installed: true,
      loggedIn: false,
      version: authStatusMemo?.value.version ?? null,
      detail: 'CLI 登录进行中，暂不并发查询登录状态',
      binary: resolveCliBinary(),
    }
  }
  return checkCliAuthStatusNow(options)
}

async function checkCliAuthStatusNow(options: CliAuthOptions): Promise<CliAuthStatus> {
  const generation = loginState.generation
  const current = () => generation === loginState.generation && !options.signal?.aborted
  const signal = options.signal ? { signal: options.signal } : {}
  options.signal?.throwIfAborted()
  const now = Date.now()
  if (!options.force && authStatusMemo !== undefined && now - authStatusMemo.at < 15_000) {
    return authStatusMemo.value
  }
  const binary = resolveCliBinary()
  let version: string | null = null
  try {
    const v = await execCliJson(['--version'], { timeoutMs: 10_000, ...signal })
    version = (v.stdout || v.stderr).trim().slice(0, 60) || null
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code
    const out: CliAuthStatus = {
      installed: false,
      loggedIn: false,
      version: null,
      detail: code === 'ENOENT' ? '未安装官方豆包 CLI（npm i -g @bytedance/doubao-cli）' : ((error as Error)?.message ?? 'CLI 无法启动').slice(0, 200),
      binary,
    }
    if (current()) authStatusMemo = { at: now, value: out }
    return out
  }

  try {
    const args = options.verify === false ? ['auth', 'status'] : ['auth', 'status', '--verify']
    // A newer login or an unloaded caller owns the next read. Never restart a stale poll.
    if (!current()) throw abortError()
    await execCliJson(args, { timeoutMs: 15_000, ...signal })
    if (!current()) throw abortError()
    const out: CliAuthStatus = { installed: true, loggedIn: true, version, detail: null, binary }
    authStatusMemo = { at: Date.now(), value: out }
    return out
  } catch (error: unknown) {
    const msg = (error as Error)?.message ?? '未登录'
    const out: CliAuthStatus = { installed: true, loggedIn: false, version, detail: msg.slice(0, 200), binary }
    if (current()) authStatusMemo = { at: now, value: out }
    return out
  }
}

/** Progress phase of an in-flight QR login, localized by the card. */
export type CliLoginStage = 'preparing' | 'fetching_qr' | 'qr_ready' | 'scanned' | 'finalizing'

export interface CliLoginSnapshot {
  /** Process-local revision, not a user or device identifier. */
  loginGeneration: number
  loggedIn: boolean
  version: string | null
  /** Human-readable login error / notice from the login flow (null on normal signed-out state). */
  detail: string | null
  loginPending: boolean
  /** `data:image/png;base64,...` while a QR scan is in progress. */
  qrDataUrl: string | null
  /** Current phase while `loginPending` is true. */
  stage: CliLoginStage | null
}

const LOGIN_TIMEOUT_MS = 5 * 60_000
const QR_FILE_POLL_MS = 300
const LOGIN_RETRY_DELAY_MS = 800

const loginState: {
  controller: AbortController | null
  readonly loginPending: boolean
  unverifiedScan: CliLoginOptions | null
  qrDataUrl: string | null
  lastError: string | null
  stage: CliLoginStage | null
  qrPath: string | null
  timer: NodeJS.Timeout | null
  generation: number
} = {
  controller: null,
  get loginPending() { return this.controller !== null },
  unverifiedScan: null,
  qrDataUrl: null,
  lastError: null,
  stage: null,
  qrPath: null,
  timer: null,
  generation: 0,
}

/** Other settings windows must not compete with the CLI's account lock. */
export function isCliLoginPending(): boolean {
  return loginState.loginPending
}

function endLogin(message: string | null): void {
  const unverified = loginState.unverifiedScan
  loginState.unverifiedScan = null
  if (loginState.timer !== null) clearTimeout(loginState.timer)
  loginState.timer = null
  loginState.controller = null
  loginState.qrDataUrl = null
  loginState.qrPath = null
  loginState.stage = null
  loginState.lastError = message
  authStatusMemo = undefined
  // A QR confirmation can replace credentials before auth --verify finishes.
  // Cancellation, timeout or verification failure must not restore the old identity.
  if (unverified) notifyLogin('onRelogin', unverified)
}

/** Strip ANSI CSI/OSC escape codes so paths and Chinese notices match cleanly. */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
}

function isCompletePng(buf: Buffer): boolean {
  if (buf.length < 200) return false
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return false
  const tailStart = Math.max(0, buf.length - 64)
  return buf.indexOf(Buffer.from('IEND', 'ascii'), tailStart) !== -1
}

/** Extract the LAST `QR_IMAGE=` path (CLI may re-issue a fresh code after expiry/rejection). */
export function extractLastQrImagePath(captured: string): string | null {
  const clean = stripAnsi(captured)
  const re = /QR_IMAGE\s*=\s*["']?([^"'\r\n]+?\.png)/gi
  let last: string | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    if (m[1]) last = m[1].trim()
  }
  if (!last) return null
  return resolve(last)
}

function applyLoginProgressText(captured: string): void {
  const clean = stripAnsi(captured)
  if (clean.includes('手机已确认') || clean.includes('正在重新登录')) {
    loginState.stage = 'finalizing'
    return
  }
  if (clean.includes('已扫描二维码') || clean.includes('正在等待手机确认')) {
    loginState.stage = 'scanned'
    return
  }
  // If a fresh code is issued after rejection, `qrPath` change will restore qr_ready once loaded.
  if (clean.includes('正在获取登录二维码') && loginState.qrDataUrl === null) {
    loginState.stage = 'fetching_qr'
  }
}

/** Extract concise, user-actionable Chinese notices from CLI output (never raw log noise). */
function extractLoginError(captured: string, code: number | null): string {
  const lines = stripAnsi(captured)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.includes('[cli-chat]') && !l.includes('QR_IMAGE=') && !l.startsWith('QR_'))
  const cjkLines = lines.filter((l) => /[\u4e00-\u9fff]/.test(l))
  const picked = (cjkLines.length > 0 ? cjkLines : lines).slice(-3)
  const text = picked.join(' | ') || `登录进程退出（code=${String(code)}）`
  return text.slice(0, 260)
}

function isLoginNetworkFailure(message: string): boolean {
  return /无法连接登录服务|检查网络连接|网络连接后重试|网络.*超时|ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ERR_NAME|ERR_CONNECTION|timed? ?out/i.test(message)
}

/** Current combined CLI status (never runs `auth status` while QR login holds the lock). */
export async function cliLoginSnapshot(options: Pick<CliAuthOptions, 'force' | 'signal'> = {}): Promise<CliLoginSnapshot & { ok: boolean }> {
  // A status check may straddle a scan started (and even finished) by
  // another mount. Prefer live state, without issuing a second CLI command.
  const generation = loginState.generation
  const status = loginState.loginPending ? undefined : await cliAuthStatus(options)
  if (loginState.loginPending) {
    return {
      ok: true,
      loggedIn: false,
      version: authStatusMemo?.value.version ?? null,
      loginGeneration: loginState.generation,
      detail: loginState.lastError,
      loginPending: true,
      qrDataUrl: loginState.qrDataUrl,
      stage: loginState.stage,
    }
  }
  const st = generation === loginState.generation ? status : authStatusMemo?.value
  return {
    ok: st?.installed ?? false,
    loginGeneration: loginState.generation,
    loggedIn: st?.loggedIn ?? false,
    version: st?.version ?? null,
    detail: loginState.lastError,
    loginPending: false,
    qrDataUrl: null,
    stage: null,
  }
}

interface LoginAttemptResult {
  code: number | null
  captured: string
  gotAnyQr: boolean
  spawnFailed: string | null
  cancelled: boolean
}

/** Spawn one `doubao login --qr=png` round with open stdin and file polling. */
function spawnOneLoginAttempt(gen: number, signal: AbortSignal, initialLogin?: CliLoginOptions): Promise<LoginAttemptResult> {
  return new Promise((resolvePromise) => {
    if (gen !== loginState.generation || !loginState.loginPending) {
      resolvePromise({ code: null, captured: '', gotAnyQr: false, spawnFailed: null, cancelled: true })
      return
    }
    const bin = resolveCliBinary()
    const workdir = cliWorkdir()
    let child: ChildProcess
    try {
      child = spawnImpl(bin, ['login', '--qr=png'], {
        cwd: workdir,
        env: { ...cliEnv(), NO_COLOR: '1' },
        // Keep stdin as an open pipe (never EOF): some non-interactive CLIs treat
        // stdin EOF as "user cancelled" and abort QR login immediately.
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error: unknown) {
      resolvePromise({
        code: null,
        captured: '',
        gotAnyQr: false,
        spawnFailed: `无法启动 CLI 登录：${(error as Error)?.message ?? String(error)}`.slice(0, 200),
        cancelled: false,
      })
      return
    }
    if (gen !== loginState.generation) {
      killCliProcessTree(child)
      resolvePromise({ code: null, captured: '', gotAnyQr: false, spawnFailed: null, cancelled: true })
      return
    }

    try { child.stdin?.on('error', () => { /* ignore EPIPE when child exits */ }) } catch { /* fake streams */ }

    let captured = ''
    let gotAnyQr = false
    let loadedPath: string | null = null
    let settled = false

    const tryLoadQrFile = (): void => {
      if (settled || gen !== loginState.generation) return
      const target = loginState.qrPath
      if (!target) return
      if (loginState.qrDataUrl !== null && target === loadedPath) return
      try {
        const png = readFileSync(target)
        if (!isCompletePng(png)) return
        loginState.qrDataUrl = `data:image/png;base64,${png.toString('base64')}`
        loadedPath = target
        gotAnyQr = true
        if (loginState.stage !== 'scanned' && loginState.stage !== 'finalizing') {
          loginState.stage = 'qr_ready'
        }
      } catch {
        // File may be mid-write or briefly locked — the interval retries until readable.
      }
    }

    const pollTimer = setInterval(tryLoadQrFile, QR_FILE_POLL_MS)
    pollTimer.unref?.()

    const inspectOutput = (chunk: Buffer | string): void => {
      if (settled || gen !== loginState.generation) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      captured = (captured + text).slice(-32_000)
      const qrPath = extractLastQrImagePath(captured)
      if (qrPath !== null) loginState.qrPath = qrPath
      applyLoginProgressText(captured)
      if (initialLogin && loginState.stage === 'finalizing') loginState.unverifiedScan = initialLogin
      tryLoadQrFile()
    }
    child.stdout?.on('data', inspectOutput)
    child.stderr?.on('data', inspectOutput)

    const finish = (result: Omit<LoginAttemptResult, 'gotAnyQr' | 'cancelled' | 'captured'>, cancelled = false): void => {
      if (settled) return
      settled = true
      clearInterval(pollTimer)
      child.stdout?.off('data', inspectOutput)
      child.stderr?.off('data', inspectOutput)
      signal.removeEventListener('abort', stop)
      try { child.stdin?.destroy() } catch { /* already closed */ }
      resolvePromise({
        ...result,
        captured,
        gotAnyQr,
        cancelled: cancelled || gen !== loginState.generation || !loginState.loginPending,
      })
    }

    const stop = () => {
      // Cancellation cannot depend on a child emitting close (e.g. inherited pipes).
      finish({ code: null, spawnFailed: null })
      killCliProcessTree(child)
    }
    signal.addEventListener('abort', stop, { once: true })
    child.on('error', (err) => {
      finish({ code: null, spawnFailed: `CLI 登录启动失败：${err.message}`.slice(0, 200) })
    })
    child.on('close', (code) => {
      tryLoadQrFile()
      finish({ code, spawnFailed: null })
    })
  })
}

async function bestEffortLogout(signal: AbortSignal): Promise<boolean> {
  try {
    await execCliJson(['logout'], { timeoutMs: 20_000, signal })
    return true
  } catch {
    // Already signed out is possible. A subsequent QR can still prove a new login.
    return false
  }
}

interface CliLoginHooks {
  onLoginStart?: () => void
  onRelogin?: () => void
  onSignedIn?: () => void
}

export interface CliLoginOptions extends CliLoginHooks {
  relogin?: boolean
  signal?: AbortSignal
}

// The official CLI has one account lock per process environment. A change
// invalidates every live mount, not just the card which initiated the scan.
const loginObservers = new Set<CliLoginHooks>()
export function watchCliLogin(hooks: CliLoginHooks): () => void {
  loginObservers.add(hooks)
  return () => { loginObservers.delete(hooks) }
}

function notifyLogin(event: keyof CliLoginHooks, initiator: CliLoginOptions): void {
  if (event === 'onRelogin') invalidateCliModels({ accountChanged: true })
  for (const observer of [initiator, ...loginObservers]) {
    try { observer[event]?.() } catch { /* one observer must not block the others */ }
  }
}

function completeLoginSuccess(gen: number, verified: CliAuthStatus, options: CliLoginOptions): void {
  if (gen !== loginState.generation) return
  loginState.unverifiedScan = null
  endLogin(null)
  invalidateCliCatalog(true)
  authStatusMemo = { at: Date.now(), value: verified }
  // Notify exactly once at verification, even when the card that started the
  // login has been closed. A GET or a stale poll must never reset a live turn.
  notifyLogin('onSignedIn', options)
  void refreshCliModels({ force: true }).catch(() => undefined)
}

function completeLoginFailure(gen: number, message: string | null): void {
  if (gen !== loginState.generation) return
  endLogin(message)
}

/**
 * Orchestrate QR login:
 *  1. Release our own warm ACP processes so they do not hold the account lock.
 *  2. For explicit `relogin` (or a dead local session that exits without a QR),
 *     run `logout` first, then `login --qr=png`.
 *  3. Verify real online sign-in on exit (exit code 0 alone does NOT prove login).
 */
async function runCliLoginFlow(gen: number, options: CliLoginOptions, signal: AbortSignal): Promise<void> {
  disposeCliAcpPool()
  notifyLogin('onLoginStart', options)
  if (gen !== loginState.generation) return

  let logoutFailed = false
  if (options.relogin) {
    loginState.stage = 'preparing'
    notifyLogin('onRelogin', options)
    logoutFailed = !(await bestEffortLogout(signal))
    if (gen !== loginState.generation || !loginState.loginPending) return
  }

  for (let round = 1; round <= 2; round++) {
    loginState.qrPath = null
    loginState.qrDataUrl = null
    if (loginState.stage === null) loginState.stage = 'preparing'

    const initialLogin = !options.relogin && round === 1 ? options : undefined
    const res = await spawnOneLoginAttempt(gen, signal, initialLogin)
    if (res.cancelled || gen !== loginState.generation || !loginState.loginPending) return

    if (res.spawnFailed !== null) {
      completeLoginFailure(gen, res.spawnFailed)
      return
    }

    // Always verify real online login on exit — never trust exit code 0 alone.
    const qrIssued = res.gotAnyQr || loginState.qrPath !== null
    if (initialLogin && qrIssued && res.code === 0) loginState.unverifiedScan = initialLogin
    loginState.stage = 'finalizing'
    const verified = await checkCliAuthStatusNow({ signal, force: true })
    if (gen !== loginState.generation || !loginState.loginPending) return
    if (verified.loggedIn) {
      if (logoutFailed && (!qrIssued || res.code !== 0)) {
        completeLoginFailure(gen, '未能确认原账号已退出，无法确认账号切换。请检查 CLI 登录状态后重试。')
        return
      }
      completeLoginSuccess(gen, verified, options)
      return
    }

    const reason = extractLoginError(res.captured, res.code)
    if (isLoginNetworkFailure(verified.detail ?? '')) {
      completeLoginFailure(gen, '网络异常，无法验证 CLI 登录状态。请检查网络后重试。')
      return
    }
    // An unknown verification error is not permission to destroy a local session.
    const signedOut = /未登录|会话(?:已)?(?:失效|过期|验证失败)|login_required|not logged in|session expired/i.test(verified.detail ?? '')
    if (initialLogin && !qrIssued && signedOut && !isLoginNetworkFailure(reason)) {
      loginState.stage = 'preparing'
      loginState.qrDataUrl = null
      notifyLogin('onRelogin', options)
      logoutFailed = !(await bestEffortLogout(signal))
      if (gen !== loginState.generation || !loginState.loginPending) return
      await delay(LOGIN_RETRY_DELAY_MS, undefined, { signal })
      if (gen !== loginState.generation || !loginState.loginPending) return
      loginState.stage = 'preparing'
      continue
    }

    const message = res.code === 0 ? '无法验证 CLI 登录状态，请检查后重试。' : reason
    completeLoginFailure(gen, message)
    return
  }

  completeLoginFailure(gen, '登录未完成，请稍后重试或在终端运行 doubao login')
}

/**
 * Start QR login asynchronously (idempotent while one is already running).
 * POST callers get `{ loginPending: true }` immediately and poll GET for the PNG.
 */
export function startCliLogin(options: CliLoginOptions = {}): void {
  if (loginState.loginPending || options.signal?.aborted) return
  const gen = ++loginState.generation
  const cancel = () => {
    if (gen === loginState.generation && loginState.loginPending) cancelCliLogin()
  }
  options.signal?.addEventListener('abort', cancel, { once: true })
  // One cancellation boundary for logout, the QR process, retry delay and
  // verification. A timeout between attempts must not launch another process.
  const controller = new AbortController()
  loginState.controller = controller
  cancelCatalogRefresh()
  loginState.lastError = null
  loginState.stage = 'preparing'
  loginState.timer = setTimeout(() => {
    if (loginState.controller !== controller) return
    cancelCliLogin()
    loginState.lastError = '等待扫码确认超时（超过 5 分钟），请重新点击登录生成新二维码。'
  }, LOGIN_TIMEOUT_MS)
  loginState.timer.unref?.()
  void runCliLoginFlow(gen, options, controller.signal).catch((error: unknown) => {
    completeLoginFailure(gen, `CLI 登录异常：${((error as Error)?.message ?? String(error)).slice(0, 200)}`)
  }).finally(() => options.signal?.removeEventListener('abort', cancel))
}

/** Cancel an in-flight QR login attempt. */
export function cancelCliLogin(): void {
  const controller = loginState.controller
  ++loginState.generation
  endLogin(null)
  controller?.abort()
}

/** Test helper — reset login manager state without spawning processes. */
export function __resetCliLoginForTests(): void {
  cancelCliLogin()
}
