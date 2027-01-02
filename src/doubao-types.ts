/**
 * Shared model-turn result types and error taxonomy for the CLI-backed Doubao plugin.
 *
 * Pure types and pure classifiers only — no network, no child_process, no CDP.
 * Model inference runs on official Doubao CLI (`doubao-cli-upstream.ts`);
 * account Cookie HTTP helpers for quota & check-in live in `doubao-account-http.ts`.
 */
import type { InboundTool, EmulatedToolCall } from './doubao-tools.ts'
import type { DoubaoSkillName } from './doubao-catalog.ts'
import type { DoubaoVerifySubtype } from './doubao-account-http.ts'

/** Server-reported context window breakdown (kept optional on stats snapshots). */
export interface DoubaoContextWindowUsage {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  totalUsed: number
}

/** Optional timing and window telemetry emitted on a turn. */
export interface DoubaoUpstreamTelemetry {
  contextWindowUsage?: DoubaoContextWindowUsage
  /** True when the upstream CLI auto-compacted its own thread during this turn. */
  compacted?: boolean
  /** Optional summary text emitted by upstream compaction notifications. */
  compactionSummary?: string
  ackCostMs?: number
  firstPacketCostMs?: number
  finishTimeMs?: number
  finishReasonChat?: string
}

/** One generated image produced by a turn. */
export interface DoubaoImage {
  taskId?: string
  key?: string
  url: string
  /** In-process only; CLI attaches the validated download non-enumerably for local delivery. */
  readonly verifiedBytes?: Buffer
  width?: number
  height?: number
}

/** Result of one model turn handed back to the OpenAI loopback shim. */
export interface DoubaoChatResult {
  /** A cold or recovered upstream received the full transcript, not a cached prefix. */
  replayedHistory?: boolean
  text: string
  model?: string
  conversationId?: string
  /** ACP can resume a local handle before the CLI persists its real cloud ID. */
  localConversationId?: true
  messageId?: string
  reasoningText?: string
  thinking: boolean
  toolCalls?: EmulatedToolCall[]
  images: DoubaoImage[]
  intentionAgent?: string
  telemetry?: DoubaoUpstreamTelemetry
}

export interface DoubaoUpstreamErrorMeta {
  httpStatus?: number
  transport?: boolean
  truncated?: boolean
  kind?: DoubaoErrorKind
  verifySubtype?: DoubaoVerifySubtype
  local?: boolean
}

export class DoubaoUpstreamError extends Error {
  readonly httpStatus: number | undefined
  readonly transport: boolean
  readonly truncated: boolean
  readonly kindHint: DoubaoErrorKind | undefined
  readonly verifySubtype: DoubaoVerifySubtype | undefined
  readonly local: boolean

  constructor(
    message: string,
    readonly code?: number,
    readonly rateLimited = false,
    meta: DoubaoUpstreamErrorMeta = {},
  ) {
    super(message)
    this.name = 'DoubaoUpstreamError'
    this.httpStatus = meta.httpStatus
    this.transport = meta.transport === true
    this.truncated = meta.truncated === true
    this.kindHint = meta.kind
    this.verifySubtype = meta.verifySubtype
    this.local = meta.local === true
  }
}

/** Per-request knobs consumed by the official Doubao CLI upstream. */
export interface ChatRequestOptions {
  /** Continue an existing Doubao CLI session (`--resume <session_id>`). */
  conversationId?: string
  continueConversation?: boolean
  /** Stable shim session key used by the warm ACP pool to find a warm process. */
  sessionKey?: string
  /** CLI model ID (from `doubao model list`) or legacy alias mapped by the CLI upstream. */
  modelKey?: string
  /** Image-generation capability alias (`imageGen` for `image-gen` model). */
  skill?: DoubaoSkillName
  /** Reasoning effort mapped to CLI `--effort` and clamped per model. */
  reasoningLevel?: 'none' | 'minimal' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  /** Declared DSH tools for prompt-emulated tool calling. */
  declaredTools?: readonly InboundTool[]
  /** Full-transcript prompt to restart a fresh thread when `--resume` fails upstream. */
  fallbackPrompt?: string
  /** Optional workspace override for the CLI child (defaults to isolated workspace). */
  workspace?: string
  /** True when this turn carries user image attachments staged for CLI `Read`. */
  hasImages?: boolean
  /**
   * Optional reference images (local file paths staged from attachments or
   * remote http(s) URLs, up to 10) for Seedream reference-image generation
   * (`FileBatchUpload` + `image_edit`).
   */
  referenceImages?: readonly string[]
  /** Optional DSH request purpose (e.g. `'compaction'` for checkpoint summarization). */
  purpose?: string
  /** Allow reusing a warm ACP process whose server context section was just cleared via `/compact`. */
  reuseCompactedSection?: boolean
}

export interface StreamCallbacks {
  /** An image turn can create a cloud thread even if media delivery later fails. */
  onImageSession?: (id: string) => Promise<void>
  onText?: (delta: string) => void
  onThinking?: (delta: string) => void
  onEvent?: (event: string) => void
  /** Fired on any upstream liveness signal (tool progress, RPC updates) even when no text delta is produced. */
  onActivity?: () => void
  /** Wait for one CLI queue entry, reported on dispatch or queued cancellation. Sum across retries. */
  onQueueWait?: (elapsedMs: number) => void
}

export type DoubaoErrorKind =
  | 'rate_limited'
  | 'quota_exhausted'
  | 'session_dead'
  | 'network'
  | 'upstream'
  | 'task_runtime_unavailable'
  | 'context_overflow'
  | 'content_blocked'

/** Invalid/dead conversation parameter code — triggers forgetting a dead thread id. */
export const CODE_INVALID_PARAM = 710020202

/** True when the conversation thread id was rejected as nonexistent/invalid. */
export function isInvalidParamFailure(error: unknown): boolean {
  return error instanceof DoubaoUpstreamError && error.code === CODE_INVALID_PARAM
}

/** Map one turn failure onto its coarse class. */
export function classifyDoubaoFailure(error: DoubaoUpstreamError): DoubaoErrorKind {
  if (error.kindHint !== undefined) return error.kindHint
  if (error.rateLimited) return 'rate_limited'
  if (error.httpStatus === 401 || error.httpStatus === 403 || error.code === 710012001) return 'session_dead'
  if (error.httpStatus === 429 || error.code === 710022002) return 'quota_exhausted'
  if (error.transport) return 'network'
  return 'upstream'
}

/** Only transport failures before any answer are safe to retry; never auto-replay a turn. */
export function isRetryableFailure(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  if (error.transport && classifyDoubaoFailure(error) === 'network') return true
  if (error.httpStatus !== undefined) return error.httpStatus >= 500
  return false
}

const DOUBAO_ERROR_HINTS: Readonly<Record<DoubaoErrorKind, string>> = {
  rate_limited: '豆包上游限流，请稍后手动重试，不要连续重发。',
  quota_exhausted: '豆包额度已用尽或触发频率上限，请查看额度卡片并等待窗口恢复。',
  session_dead: '豆包登录态失效：模型对话请在「豆包连接」卡片顶部登录豆包 CLI；额度/签到请重新登录 Cookie 会话。',
  network: '连接豆包 CLI 失败（网络或超时）。请检查网络后重试。',
  task_runtime_unavailable: '上游任务运行时不可用，请重试。',
  upstream: '豆包 CLI 返回了错误响应。',
  content_blocked: '这条消息被豆包内容审核拦截，请换一种表达或拆小后重试。',
  context_overflow: '提示词超出豆包单次长度上限，请压缩上下文或缩短消息后重试。',
}

/** Build a user-facing error message from a CLI upstream failure. */
export function describeDoubaoFailure(error: unknown): string {
  if (error instanceof DoubaoUpstreamError) {
    if (error.local) return error.message
    const kind = classifyDoubaoFailure(error)
    if (kind === 'quota_exhausted') return error.message
    if (kind === 'session_dead') return error.message
    const hint = DOUBAO_ERROR_HINTS[kind]
    return hint === error.message ? hint : `${hint}（${error.message}）`
  }
  return `豆包请求失败：${(error as Error)?.message ?? String(error)}`
}
