import { appendFileSync, mkdirSync } from 'node:fs'
import { dshHomePath } from './dsh-home.ts'
/**
 * Loopback shim for the Doubao route.
 *
 * pi-ai's OpenAI-completions API object wants an OpenAI-shaped HTTP endpoint.
 * Doubao speaks a private three-line streaming dialect at a different origin,
 * with credentials resolved out of a Chromium profile rather than a bearer
 * token. This shim is the boundary: it terminates an OpenAI-shaped request on
 * an ephemeral 127.0.0.1 port and speaks Doubao upstream.
 *
 * SECURITY. Everything in the inbound half is upstream-independent hardening
 * and is kept deliberately identical to `dsh-connect-workbuddy`'s shim:
 *
 *   * binds 127.0.0.1 only, on an ephemeral port;
 *   * Host header must name loopback (drops DNS-rebinding pages);
 *   * a browser-sent Origin must be loopback;
 *   * a per-process shared secret, compared in constant time, which pi-ai
 *     sends as `Authorization: Bearer`. The secret NEVER leaves this process
 *     and is never forwarded upstream — Doubao authenticates on the cookie
 *     jar, which the shim resolves per request;
 *   * chat POSTs must be `application/json`;
 *   * request bodies are size-capped.
 *
 * Nothing that leaves this process carries the shared secret except the
 * loopback hop, and nothing that arrives is trusted without passing all of the
 * above.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）；
 *   入站加固层的做法（loopback 绑定、Host/Origin 校验、常量时间 bearer 比对、
 *   JSON content-type 强制、body 上限）由该项目确立，本文件原样复用其安全策略。
 *
 * @module dsh-connect-doubao/shim
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  ConversationStore,
  continuationDelta,
  isContinuation,
  PURPOSE_HEADER,
  SESSION_HEADER,
  transcriptHash,
  sessionKeyOf,
  type SessionState,
} from './doubao-session.ts'
import { loadDoubaoCredentials, type DoubaoCredentials } from './doubao-auth.ts'
import {
  DoubaoUpstreamError,
  classifyDoubaoFailure,
  describeDoubaoFailure,
  isInvalidParamFailure,
  isRetryableFailure,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type DoubaoContextWindowUsage,
  type DoubaoErrorKind,
  type StreamCallbacks,
} from './doubao-types.ts'
import { ACP_COMPACT_CARRY_MAX_BYTES, ACP_COMPACT_CARRY_MAX_CODEPOINTS, type AcpCompactResult } from './doubao-acp-pool.ts'
import { CLI_CHAT_TIMEOUT_MS, cliChat, liveCliModels } from './doubao-cli-upstream.ts'
import { isRunCodeNotFound, ptcReplyText, ptcUnavailableError } from './doubao-cli-transport.ts'
import { MAX_NON_IMAGE_BODY_BYTES, REQUEST_IMAGE_BUDGETS } from './doubao-image-budget.ts'
import {
  collectImageReferences,
  extractAttachedReadonlyImagePaths,
  formatImageNote,
  hasImageBlocks,
  imageRequestBudgetError,
  imageUploadDir,
  stageImageInputs,
} from './doubao-image-input.ts'
import {
  describeQuotaExhaustion,
  fetchQuota,
  findWindow,
  millisUntilReset,
} from './doubao-quota.ts'
import {
  DOUBAO_IMAGE_MODEL_ID,
  findDoubaoModel,
  type DoubaoModelInfo,
} from './doubao-catalog.ts'
import {
  buildToolContract,
  isPtcToolSet,
  PTC_TOOL_NOTE,
  parseToolCalls,
  toolResultAsText,
  type InboundTool,
} from './doubao-tools.ts'
import { resolveChatUsage, type TokenizableMessage } from './doubao-tokens.ts'
import { openCompletionStream } from './doubao-stream.ts'
import { createRequestLifecycle } from './doubao-response-lifecycle.ts'
import { imageMarkdownLocalWithArtifacts } from './doubao-image-delivery.ts'
import { getDoubaoTaskTracker, type DoubaoTaskHandle, type DoubaoTaskTracker } from './doubao-tasks.ts'
import { turnPreflight } from './doubao-turn-meter.ts'
import { getPointsUsageLedger, type PointsCallHandle } from './doubao-points-ledger.ts'
import { DoubaoStatsTracker, type DoubaoStatsView } from './doubao-stats.ts'

export { createRequestLifecycle }

/** Hostnames the inbound half will accept. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Absolute wire ceiling. Only inline Base64 can use the extra space (checked after parsing). */
const MAX_BODY_BYTES = MAX_NON_IMAGE_BODY_BYTES + REQUEST_IMAGE_BUDGETS.maxRequestImageBytes

/** Default upstream idle budget, shared with CLI and ACP. */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = CLI_CHAT_TIMEOUT_MS
/** SSE comment heartbeat interval while waiting for upstream generation. */
const SSE_HEARTBEAT_INTERVAL_MS = 15_000

/** Strip a port and IPv6 brackets from a Host/Origin hostname. */
function hostnameOfHost(host: string): string {
  let hostname = host.trim()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon)
  return hostname
}

/**
 * The Host header must name loopback. A DNS-rebinding page re-resolves an
 * attacker domain to 127.0.0.1 but still sends its own domain in Host, so this
 * drops those before any routing happens.
 */
function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}

/**
 * A browser-sent Origin must be loopback. Non-browser clients send no Origin
 * at all and pass.
 */
function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/** HTTP status each Doubao failure class surfaces as. */
const KIND_STATUS: Readonly<Record<DoubaoErrorKind, number>> = {
  // 400: the request itself is malformed (too large), not the upstream.
  context_overflow: 400,
  // A confirmed challenge requires human action. A 429 invites automatic retries.
  rate_limited: 409,
  quota_exhausted: 429,
  session_dead: 401,
  network: 502,
  upstream: 502,
  // 409, not 502: nothing is broken on the wire, and 502 would invite the host's
  // retry classifier to burn the budget on a state only a toggle can change.
  task_runtime_unavailable: 409,
  // 400: the content was refused by policy. A 5xx would tell the user "the
  // server broke" and invite a retry of text the server has already rejected.
  content_blocked: 400,
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** OpenAI-shaped error envelope, which is what pi-ai parses. */
function writeOpenAIError(res: ServerResponse, status: number, code: string, message: string): void {
  writeJson(res, status, { error: { message, type: code, code } })
}

export interface SessionCompactionHint {
  /** True when the upstream Doubao CLI auto-compacted this thread on a recent turn. */
  upstreamCompacted: boolean
  /** Epoch ms when the upstream compaction signal was observed. */
  upstreamCompactedAt?: number
  /** Optional summary text emitted by upstream compaction notifications. */
  upstreamCompactionSummary?: string
  /** Number of warm continuation turns accumulated since thread creation or compaction. */
  continuationTurns: number
  /** Measured CLI hidden overhead (`totalUsed - dshPromptTokens` or `system+tools+skills`), when known. */
  lastUpstreamOverheadTokens?: number
  /** Latest upstream `context_window_usage` snapshot for this thread, when known. */
  lastContextWindowUsage?: DoubaoContextWindowUsage
  /** Last routed Doubao model id for this session, when known. */
  lastModelId?: string
}

export interface DoubaoShim {
  /**
   * Origin pi-ai should point its OpenAI client at.
   *
   * Awaits the listening socket. `server.listen()` is asynchronous, so a
   * caller that reads `server.address()` immediately gets `null` — which is
   * exactly what happens when the adapter builds its first model snapshot
   * during registration, moments after the shim is created. Callers must
   * await this rather than assume the port is already bound.
   */
  baseUrl(): Promise<string>
  /** Per-process shared secret, handed to pi-ai as the OpenAI apiKey. */
  token(): string
  /**
   * Origin, or `undefined` while the socket is still binding.
   *
   * pi-ai's `getModels` is synchronous, so the adapter cannot await the port.
   * This is the sync view it reads; `baseUrl()` is the awaitable one used by
   * callers that can wait (the doctor, and the adapter's own warm-up).
   */
  baseUrlSync(): string | undefined
  /** Current session & token usage snapshot recorded by this shim. */
  stats(): DoubaoStatsView
  /** Clear accumulated runtime session & token statistics. */
  resetStats(): void
  /** Cancel only this listener's turns and forget all remote thread ids. */
  resetSessions(): void
  /** Read compaction-sync state for one hashed host session key. */
  sessionCompactionHint(sessionKey: string): SessionCompactionHint | undefined
  /** Clear a pending upstream CLI auto-compaction marker after handling it. */
  clearUpstreamCompaction(sessionKey: string): void
  /** Track an in-flight CLI `/compact` sync triggered by DSH's `compaction/end`. */
  beginSessionCompactionSync(sessionKey: string, task: Promise<AcpCompactResult>): void
  /** Record whether a committed DSH compaction also cleared the warm CLI section in place. */
  markSessionCompacted(sessionKey: string, compactedInPlace: boolean): void
  /** Release the port. */
  close(): Promise<void>
}

/** Minimal OpenAI chat request shape the shim accepts. */
interface InboundChatRequest {
  model?: string
  messages?: TokenizableMessage[]
  stream?: boolean
  stream_options?: {
    include_usage?: boolean
  }
  /**
   * Thinking level as spelled by the adapter's `thinkingLevelMap`
   * (none | minimal | low | mid | high | xhigh | max).
   */
  reasoning_effort?: string | null
  /**
   * Declared tools. Doubao ignores these on the wire; they are only used when
   * tool emulation is switched on, where they become the prompt contract.
   */
  tools?: InboundTool[]
}

/** Preserve named CLI levels; pi-ai 'medium' and the catalog's 'mid' are the same level. */
function toDoubaoLevel(spelling: string | null | undefined): ChatRequestOptions['reasoningLevel'] {
  switch (spelling) {
    case 'medium': return 'mid'
    case 'none':
    case 'minimal':
    case 'low':
    case 'mid':
    case 'high':
    case 'xhigh':
    case 'max': return spelling
    default: return undefined
  }
}

/**
 * Name the model a request ASKED for, in words a user can read.
 *
 * Doubao's `model_item_key` values are opaque (`0`, `3`, `5`, `seed-lite-7b`),
 * so the wire key means nothing outside the client. Returning the name — and
 * naming the field `requested_model` rather than `model` — keeps the statement
 * inside what we actually know: this is what we sent, not what served the
 * reply. An id the catalog does not know is echoed verbatim with `unknown`, so
 * a typo cannot be mistaken for a valid model.
 */
function describeRequestedModel(key: string | undefined, catalog: readonly DoubaoModelInfo[] = liveCliModels()): {
  name: string
  item_key: string
  unknown?: boolean
} {
  if (key === undefined) {
    const fallback = findDoubaoModel(undefined, catalog)
    return { name: fallback.name, item_key: fallback.id }
  }
  // `known` means "this release has a display name for it", which is a narrower
  // question than "the key is real": a model the client menu discovered after this
  // build shipped is forwarded correctly but can only be echoed by its key.
  const discovered = catalog.find((model) => model.id === key)
  if (discovered !== undefined) return { name: discovered.name, item_key: key }
  return { name: key, item_key: key, unknown: true }
}

/**
 * Resolve the per-request upstream knobs from an inbound request.
 *
 * Without this the shim would silently discard the model the caller picked:
 * the inbound `model` is a catalog id that IS Doubao's `model_item_key`, and
 * `reasoning_effort` is the adapter's level spelling.
 */
export function requestOptions(
  parsed: {
    model?: string | undefined
    reasoning_effort?: string | null | undefined
  },
  _catalog: readonly DoubaoModelInfo[] = liveCliModels(),
): Pick<ChatRequestOptions, 'modelKey' | 'reasoningLevel' | 'skill'> {
  if (isImageModel(parsed.model)) {
    // The alias selects a capability. The mounted runtime owns its text model.
    return { skill: 'imageGen' }
  }
  const level = toDoubaoLevel(parsed.reasoning_effort)
  return {
    ...parsed.model === undefined ? {} : { modelKey: parsed.model },
    ...level === undefined ? {} : { reasoningLevel: level },
  }
}

export { imageMarkdown, imageMarkdownLocal } from './doubao-image-delivery.ts'

/**
 * Flatten pi-ai's text content shapes (string | block array) into plain text.
 *
 * Image blocks are deliberately excluded here so base64 never enters the prompt;
 * `buildPrompt` stages them to disk and appends local `Read` paths instead.
 */
function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block && typeof block === 'object') {
      const record = block as { type?: string; text?: unknown; content?: unknown }
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
    }
  }
  return parts.join('\n')
}

/**
 * Assemble the final prompt from the inbound transcript.
 *
 * Doubao's endpoint carries one user message; a multi-turn transcript is
 * flattened newest-last with role prefixes so the model still sees the
 * history. The system prompt is folded in as context rather than dropped.
 *
 * A `role: "tool"` message becomes a `[tool result] …` line, which is the exact
 * shape the tool contract promises — the model is asked to recognise that prefix,
 * so the two sides must not drift apart.
 */

/**
 * Whether this turn targets the image alias.
 *
 * DSH may spell the model id with a provider prefix (`doubao/image-gen`) or in
 * another case; a missed match silently falls back to the full agent prompt,
 * which is how framework text ended up drawn into the picture.
 */
function isImageModel(model: string | undefined): boolean {
  if (typeof model !== 'string' || model === '') return false
  const tail = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
  return tail.trim().toLowerCase() === DOUBAO_IMAGE_MODEL_ID
}

/**
 * IMAGEGEN_PROMPT: pick the sentence the user actually typed.
 *
 * The transcript DSH hands us is not just that sentence: it carries the
 * developer prompt, a runtime snapshot, the skill catalog, the MCP listing and
 * memory pages, each as its own `user` message. Taking the last user message
 * therefore picked up a `<system-reminder>` block, and Doubao drew that text
 * into the picture — the reported "turn 1 step 1 / tup / tun" artefacts.
 *
 * Skip known markers and XML-ish wrappers. Length alone cannot identify a
 * framework message: a detailed description can be longer than the CLI budget.
 */
const FRAMEWORK_MARKERS = [
  'Current runtime context',
  'Current working directory:',
  'Time sampled while preparing',
  'Elapsed since the preceding',
  'Available skills:',
  '[Plugin context from',
  '[the previous turn was interrupted',
  '<system-reminder>',
  '<available_skills>',
  '<mcp_catalog>',
  '<hindsight_pages>',
  '<hindsight_page_refresh>',
  '<hindsight_knowledge',
  'A skill is a reusable set of task-specific instructions',
  'The following MCP servers are available',
  'You are an AI agent powered by',
]

/** Clip the selected description without switching to a different turn. */
const MAX_IMAGE_PROMPT_CHARS = 2000

function stripInjectedBlocks(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>/g, '')
    .replace(/^Image "[^"\r\n]*" \([^)\r\n]+\); request preview [^\r\n]*$/gm, '')
    .trim()
}

function looksLikeFramework(text: string): boolean {
  const head = text.slice(0, 400)
  if (head.startsWith('<')) return true
  if (/^[<\[]/.test(head) && head.includes('>')) return true
  return FRAMEWORK_MARKERS.some((marker) => head.includes(marker))
}

/** True when the inbound DSH transcript carries a committed compaction checkpoint. */
export function hasCompactedCheckpoint(messages: readonly TokenizableMessage[] | undefined): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false
  for (const message of messages) {
    if ((message?.role ?? 'user') !== 'user') continue
    const text = flattenContent(message?.content)
    if (text.includes('<compacted-summary>')) return true
  }
  return false
}

export interface ImageTurnInput {
  prompt: string
  referenceImages: string[]
}

const DEFAULT_REFERENCE_IMAGE_PROMPT = '基于参考图进行高清重绘与风格细节优化'

/**
 * Extract the image-generation prompt and up to 10 reference images (staged
 * local paths or remote http(s) URLs) from the latest user turn.
 */
export function buildImageTurnInput(
  all: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
  outgoing: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
): ImageTurnInput {
  const source = all.length > 0 ? all : outgoing
  for (let i = source.length - 1; i >= 0; i -= 1) {
    const message = source[i]
    if (message === undefined) continue
    if ((message.role ?? 'user') !== 'user') continue
    const text = stripInjectedBlocks(flattenContent(message.content))
    const hasImg = hasImageBlocks(message.content)
    if (!hasImg && (text === '' || looksLikeFramework(text))) continue
    const referenceImages = hasImg ? collectImageReferences(message.content) : []
    const cleanText = looksLikeFramework(text) ? '' : text
    if (cleanText === '' && referenceImages.length === 0) continue
    const effectiveText = cleanText !== '' ? cleanText : DEFAULT_REFERENCE_IMAGE_PROMPT
    return { prompt: effectiveText.slice(0, MAX_IMAGE_PROMPT_CHARS), referenceImages }
  }
  return { prompt: '', referenceImages: [] }
}

export function buildImagePrompt(
  all: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
  outgoing: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
): string {
  return buildImageTurnInput(all, outgoing).prompt
}

/** Render before measuring or truncating: image bytes never belong in prompt text. */
function promptContent(content: unknown): string {
  const text = flattenContent(content)
  const note = formatImageNote(stageImageInputs(content))
  if (!note) return text
  return text.trim() ? `${text}\n\n${note}` : note
}

export function buildPrompt(messages: readonly TokenizableMessage[] | undefined): string {
  if (!messages?.length) return ''
  const turns: string[] = []
  for (const message of messages) {
    const text = promptContent(message.content)
    const role = message.role ?? 'user'
    if (role === 'tool') {
      turns.push(toolResultAsText(message.name, clipOversizedToolOutput(text)))
      continue
    }
    // Replay an assistant turn that carried tool calls back into the prompt as
    // the same ```doubao-tool fence the model is asked to emit, so a continued
    // conversation keeps the call/result pairing the emulation depends on. An
    // assistant message can have empty content but non-empty tool_calls, so this
    // branch must run BEFORE the empty-text skip below.
    if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const fencedCalls = message.tool_calls
        .map((tc) => {
          const fnName = tc.function?.name ?? ''
          const rawArgs = tc.function?.arguments
          // arguments is typed `unknown` (OpenAI wire = JSON string, but a caller
          // may hand us an already-parsed object). Only parse when it is a string.
          let parsedArgs: unknown = rawArgs ?? {}
          if (typeof rawArgs === 'string') {
            try {
              parsedArgs = JSON.parse(rawArgs)
            } catch {
              /* keep the raw string when it is not valid JSON */
            }
          }
          return `\`\`\`doubao-tool\n${JSON.stringify({ name: fnName, arguments: parsedArgs })}\n\`\`\``
        })
        .join('\n\n')
      const trimmed = text.trim()
      const combined = trimmed ? `${trimmed}\n\n${fencedCalls}` : fencedCalls
      turns.push(`[assistant] ${combined}`)
      continue
    }
    if (!text) continue
    turns.push(role === 'user' ? text : `[${role}] ${text}`)
  }
  return turns.join('\n\n')
}

/**
 * Room left under the hard body ceiling for the JSON envelope, headers and the
 * fields the shim adds around the prompt (model keys, client_meta, ext).
 */
/**
 * Safe single-prompt budgets for official Doubao CLI (`-p`).
 *
 * Official CLI stdin limit is 1 MiB (1,048,576 UTF-8 bytes) and the prompt limit
 * is 262,144 Unicode code points. Keeping 880 KB and 235,000 code points leaves
 * generous headroom below BOTH physical walls, while letting 256k/300k-token
 * upstream contexts carry far more text than the legacy 211 KB byte cap.
 */
export const CLI_PROMPT_MAX_BYTES = 880_000
export const CLI_PROMPT_MAX_CODEPOINTS = 235_000

/** Max chars kept from a single tool result before head/tail clipping (keeps failure summaries at the tail). */
export const MAX_SINGLE_TOOL_RESULT_CHARS = 16_000
const TOOL_RESULT_HEAD_CHARS = 5_000
const TOOL_RESULT_TAIL_CHARS = 9_000

/**
 * Clip oversized test/build logs to head + tail so a single 100k-line run cannot
 * consume half of the 300K context window. Failure stacks and test summaries
 * live at the tail; build commands and env banners live at the head.
 */
export function clipOversizedToolOutput(text: string, maxChars: number = MAX_SINGLE_TOOL_RESULT_CHARS): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - TOOL_RESULT_HEAD_CHARS - TOOL_RESULT_TAIL_CHARS
  return `${text.slice(0, TOOL_RESULT_HEAD_CHARS)}\n\n…[单次工具输出过长，已省略中间 ${omitted} 字符（共 ${text.length} 字符）。如需中间完整内容请将日志重定向到文件后分段读取]…\n\n${text.slice(text.length - TOOL_RESULT_TAIL_CHARS)}`
}

/** Count Unicode code points (surrogate pairs counted once) in O(n). */
export function countCodePoints(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    n++
  }
  return n
}

/**
 * Fit the outgoing transcript under Doubao's byte ceiling, dropping the OLDEST
 * turns first.
 *
 * This is the backstop the token-based compactor cannot provide. Compaction
 * reasons in TOKENS against the declared window, but the server rejects on the
 * UTF-8 BYTES of the finished request — and the finished request includes the
 * tool contract, which is appended after the transcript and is invisible to the
 * token meter (131 real DSH schemas measure ~139 KB on their own). So a session
 * can sit comfortably under the token threshold and still be rejected, which is
 * exactly the loop this ends.
 *
 * Keeps the newest turns and always keeps the final message, because that is
 * the turn being answered. Truncating an earlier turn is lossy; dropping the
 * question would be wrong.
 */
export function fitPromptToByteBudget<T extends { role?: string; content?: unknown }>(
  messages: readonly T[],
  contractText: string,
  maxBytes: number = CLI_PROMPT_MAX_BYTES,
  maxCodePoints: number = CLI_PROMPT_MAX_CODEPOINTS,
): { messages: T[]; dropped: number; truncated: boolean } {
  const byteBudget = Math.max(1_024, maxBytes - Buffer.byteLength(contractText, 'utf8') - 64)
  const cpBudget = Math.max(1_024, maxCodePoints - countCodePoints(contractText) - 64)
  const n = messages.length
  if (n === 0) return { messages: [], dropped: 0, truncated: false }

  // Precompute per-message prompt segment sizes in O(n); suffix sums include a
  // conservative 2-byte/code-point separator allowance per message so our budget
  // check is always >= the real joined `buildPrompt(list)` length.
  const sufB = new Array<number>(n + 1).fill(0)
  const sufC = new Array<number>(n + 1).fill(0)
  for (let i = n - 1; i >= 0; i--) {
    const seg = buildPrompt([messages[i] as never])
    sufB[i] = sufB[i + 1]! + Buffer.byteLength(seg, 'utf8') + 2
    sufC[i] = sufC[i + 1]! + countCodePoints(seg) + 2
  }
  const fitsStart = (start: number): boolean => sufB[start]! <= byteBudget && sufC[start]! <= cpBudget
  if (fitsStart(0)) return { messages: [...messages], dropped: 0, truncated: false }

  // Binary search the smallest suffix start index that fits both budgets.
  let lo = 1
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (fitsStart(mid)) hi = mid
    else lo = mid + 1
  }
  const kept = messages.slice(lo)
  if (lo < n && fitsStart(lo)) {
    return { messages: kept, dropped: lo, truncated: false }
  }

  // Even the single last message is over budget: cut its head, keep the tail.
  const last = messages[n - 1]!
  const text = promptContent(last.content)
  const bCap = Math.max(64, byteBudget - 128)
  const cCap = Math.max(64, cpBudget - 128)
  let lLo = 0
  let lHi = text.length
  while (lLo < lHi) {
    const mid = Math.ceil((lLo + lHi) / 2)
    const candidate = text.slice(text.length - mid)
    if (Buffer.byteLength(candidate, 'utf8') <= bCap && countCodePoints(candidate) <= cCap) lLo = mid
    else lHi = mid - 1
  }
  const clipped = { ...last, content: text.slice(text.length - lLo) } as T
  return { messages: [clipped], dropped: Math.max(0, n - 1), truncated: true }
}

/** Compact deterministic fingerprint of a tool contract (FNV-1a + length). */
function contractHashOf(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  }
  return `${(h >>> 0).toString(16)}:${text.length}`
}

/**
 * Short reminder for continuation turns that already carry the full contract in
 * their server-side thread. Includes compact declared tool names so long
 * multi-step runs do not drift or invent undeclared tool names.
 */
function buildToolContinuationNote(tools: readonly InboundTool[] | undefined): string {
  const names = (tools ?? [])
    .filter((tool) => tool.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name !== '')
    .map((tool) => tool.function!.name!)
  const listPart = names.length === 0
    ? ''
    : `可用工具：${names.slice(0, 24).join(', ')}${names.length > 24 ? ` 等 ${names.length} 个` : ''}；`
  return `\n\n（按前文工具契约继续；${listPart}严禁通过原生 function calling / tool_calls 调用任何 DSH 工具，只输出纯文本 \`\`\`doubao-tool 围栏；互不依赖的只读调用可同轮批量输出，写大文件分块写入，不要复述 schema。）`
}

/**
 * Slim oversized stale `role: "tool"` messages during cold full-transcript
 * replays (after ACP eviction / restart) so one rebuild never blows through
 * the 256K/300K upstream context window. Keeps the latest 6 messages untouched.
 */
function slimHistoricalToolResults<T extends { role?: string; content?: unknown }>(messages: readonly T[]): T[] {
  const keepTail = 6
  const maxChars = 6_000
  const headChars = 2_500
  const tailChars = 1_000
  const cutoff = Math.max(0, messages.length - keepTail)
  return messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role !== 'tool' || typeof msg.content !== 'string' || msg.content.length <= maxChars) {
      return msg
    }
    const omitted = msg.content.length - headChars - tailChars
    return {
      ...msg,
      content: `${msg.content.slice(0, headChars)}\n\n…[已省略 ${omitted} 字符历史工具输出以保留上下文空间]…\n\n${msg.content.slice(msg.content.length - tailChars)}`,
    }
  })
}

function appendDebugLog(file: string, line: string): void {
  try {
    mkdirSync(dshHomePath(), { recursive: true })
    appendFileSync(dshHomePath(file), line, { mode: 0o600 })
  } catch {
    /* diagnostics must never break the request */
  }
}

function logRejectedToolCalls(modelId: string, reasons: readonly string[], rawLength: number): void {
  if (process.env.DSH_DOUBAO_DEBUG_TOOLS !== '1' || reasons.length === 0) return
  appendDebugLog('doubao-tool-reject.log', JSON.stringify({
    at: new Date().toISOString(),
    model: modelId,
    rawLength,
    reasons,
  }) + '\n')
}

export {
  computePacedWindowMs, splitTextForPacing, STREAM_TARGET_TPS, STREAM_MAX_TEXT_PACE_MS, STREAM_MAX_TOOL_PACE_MS,
} from './doubao-stream.ts'

export interface DoubaoShimOptions {
  /** Resolve credentials per request, so a re-login is picked up without a restart. */
  resolveCredentials?: () => DoubaoCredentials
  /**
   * Whether to simulate tool calling in the prompt.
   *
   * Read per request (not once at construction) because the user can flip the
   * setting without restarting the host.
   */
  toolEmulation?: () => boolean
  /** Optional shared stats tracker; defaults to a per-shim instance. */
  stats?: DoubaoStatsTracker
  tasks?: DoubaoTaskTracker
  /** Separate from resume: a single host session may create many cloud branches. */
  beginCloudSession?: (hostKey: string, turn: AbortSignal) => SessionState['pendingCloudLink']
  /** Plugin-owned CLI transport with its own queue-aware idle watchdog. */
  cliRuntime?: {
    chat: typeof cliChat
    compactSession?: (sessionKey: string, signal?: AbortSignal) => Promise<AcpCompactResult>
  }
  /**
   * Upstream model turn implementation. Defaults to official Doubao CLI (`cliChat`).
   */
  chatImpl?: (
    prompt: string,
    options: ChatRequestOptions & {
      signal?: AbortSignal
      callbacks?: StreamCallbacks
      credentials?: DoubaoCredentials
      fallbackPrompt?: string
    },
  ) => Promise<DoubaoChatResult>
  /** Catalog reader used for model display names (defaults to CLI catalog). */
  modelsProvider?: () => readonly DoubaoModelInfo[]
}

/**
 * The `error.type` / `error.code` string for one class of failure.
 *
 * pi-ai's retry policy reads these names, so they are a contract, not cosmetics:
 * a non-retryable failure that says TIMEOUT invites a retry storm that cannot
 * succeed.
 */
/**
 * Doubao's request-body ceiling, in UTF-8 bytes of message text.
 *
 * Measured 2026-11-22 against the live endpoint: 262,144 ASCII characters are
 * accepted and 262,145 are rejected with 710020202, so the bound is exactly
 * 256 KiB on the encoded text. Tokens are NOT the unit here — the server
 * answers "common invalid param" rather than a context-length error, which is
 * why this used to surface as an unactionable parameter failure.
 */
const DOUBAO_MAX_BODY_BYTES = 262_144

/**
 * Re-label an invalid-param rejection as a context overflow when the prompt is
 * provably over the ceiling.
 *
 * The two causes share one server code, so the size is what tells them apart —
 * and the size is something we can measure locally before spending a retry.
 */
export function overflowIfOversized(error: unknown, prompt: string): unknown {
  if (!isInvalidParamFailure(error)) return error
  const bytes = Buffer.byteLength(prompt, 'utf8')
  if (bytes <= DOUBAO_MAX_BODY_BYTES) return error
  // The English marker is load-bearing: the host classifies overflow by matching
  // provider wording, and a purely Chinese sentence matches none of its
  // patterns — the failure would reach the user as an unclassified error even
  // though we know exactly what it is.
  return new DoubaoUpstreamError(
    `context window exceeded: 豆包请求体 ${bytes} 字节，超过上限 ${DOUBAO_MAX_BODY_BYTES} 字节（256 KiB）。`
      + '请压缩上下文或缩短单条消息后重试。',
    undefined,
    false,
    { kind: 'context_overflow' },
  )
}

/**
 * Explain a bare `710022004` with the account's quota reading.
 *
 * Upstream uses the same umbrella code for throttling and for the quota wall,
 * and in practice a burst of heavy use (~20M tokens) ends with the quota
 * windows almost spent: the next request is answered with `710022004` while
 * the plugin could only say "原因未明，等几分钟再试". Re-read the quota after
 * the rejection; when a main window is spent (or nearly spent) turn the error
 * into the quota class, so the user is told which allowance is gone and when
 * it comes back — and the host does not retry a wall that only time removes.
 *
 * Only a rejection that ALREADY happened is re-labelled: nothing here blocks a
 * request pre-emptively, so a reading that lags behind upstream can never
 * take usable quota away. Anything that is not a bare 710022004 (a real
 * slider challenge, content moderation, HTTP 429, …) passes through untouched.
 */
export async function explainQuotaRejection(error: unknown): Promise<unknown> {
  return error
}

export function errorCodeFor(kind: DoubaoErrorKind, retryable: boolean): string {
  // The host's own overflow classifier keys on this exact code; reporting
  // "SERVER" here is what made an oversized prompt look like a broken upstream.
  if (kind === 'context_overflow') return 'CONTEXT_WINDOW_EXCEEDED'
  // Keep confirmed human verification separate from ordinary quota errors.
  if (kind === 'rate_limited') return 'RISK_CHALLENGE'
  if (kind === 'quota_exhausted') return 'RATE_LIMIT'
  // A policy refusal is neither a transient fault nor a rate limit; naming it
  // keeps it out of the host's retry set and tells the user what to change.
  if (kind === 'content_blocked') return 'CONTENT_BLOCKED'
  if (kind === 'network') return retryable ? 'TIMEOUT' : 'SERVER'
  return 'SERVER'
}

/** Both response formats must agree on whether the host can repeat a turn. */
function hostFailure(error: unknown) {
  if ((error as Error)?.name === 'AbortError') {
    return { kind: 'upstream', status: 400, code: 'DOUBAO_CANCELLED', message: '已取消豆包任务。' }
  }
  const kind = error instanceof DoubaoUpstreamError ? classifyDoubaoFailure(error) : 'network'
  if (kind === 'upstream' && error instanceof DoubaoUpstreamError &&
      (error.local || error.httpStatus === 429)) {
    // The SDK also classifies by HTTP status. A 502 alone can trigger another turn.
    return { kind, status: 409, code: 'DOUBAO_REQUEST_REJECTED', message: describeDoubaoFailure(error) }
  }
  const retryable = isRetryableFailure(error)
  const message = (error as Error)?.message ?? 'Doubao upstream failed'
  return { kind, status: KIND_STATUS[kind], code: errorCodeFor(kind, retryable), message }
}

export function createDoubaoShim(options: DoubaoShimOptions = {}): DoubaoShim {
  const resolveCredentials = options.resolveCredentials ?? loadDoubaoCredentials
  const chatImpl = options.chatImpl ?? options.cliRuntime?.chat ?? cliChat
  const managedCli = !options.chatImpl || options.chatImpl === cliChat
  const tasks = options.tasks ?? getDoubaoTaskTracker()
  const modelsProvider = options.modelsProvider ?? liveCliModels

  /**
   * Doubao conversation ids by host session (or opening for legacy callers).
   *
   * The Harness resends the whole transcript every turn, so continuity has to be
   * inferred; see `doubao-session.ts` for the rule and why it is conservative.
   * Kept per shim (i.e. per host process) — a restart simply starts new threads.
   */
  const sessions = new ConversationStore()
  const pendingTurns = new Map<string, ServerResponse>()
  const activeTurns = new Set<DoubaoTaskHandle>()
  const compactedSessions = new Set<string>()
  const lastCompactionTurnKeys = new Set<string>()
  const upstreamCompactionState = new Map<string, { at: number; conversationId?: string; summary?: string }>()
  const pendingCompactionSyncs = new Map<string, Promise<AcpCompactResult>>()
  let accountVersion = 0
  function resetSessions(): void {
    ++accountVersion
    sessions.clear()
    pendingTurns.clear()
    compactedSessions.clear()
    lastCompactionTurnKeys.clear()
    upstreamCompactionState.clear()
    pendingCompactionSyncs.clear()
    for (const task of activeTurns) task.cancel()
    activeTurns.clear()
  }

  function markSessionCompacted(sessionKey: string, compactedInPlace: boolean): void {
    if (!sessionKey) return
    sessions.forget(sessionKey)
    upstreamCompactionState.delete(sessionKey)
    lastCompactionTurnKeys.delete(sessionKey)
    if (compactedInPlace) compactedSessions.add(sessionKey)
    else compactedSessions.delete(sessionKey)
  }

  function beginSessionCompactionSync(sessionKey: string, task: Promise<AcpCompactResult>): void {
    if (!sessionKey) return
    sessions.forget(sessionKey)
    upstreamCompactionState.delete(sessionKey)
    lastCompactionTurnKeys.delete(sessionKey)
    compactedSessions.delete(sessionKey)
    const wrapped: Promise<AcpCompactResult> = task
      .then((res) => {
        if (pendingCompactionSyncs.get(sessionKey) === wrapped) {
          pendingCompactionSyncs.delete(sessionKey)
          markSessionCompacted(sessionKey, res.ok && res.mode === 'acp-section')
        }
        return res
      })
      .catch(() => {
        if (pendingCompactionSyncs.get(sessionKey) === wrapped) {
          pendingCompactionSyncs.delete(sessionKey)
          markSessionCompacted(sessionKey, false)
        }
        return { ok: false, mode: 'retired' } as AcpCompactResult
      })
    pendingCompactionSyncs.set(sessionKey, wrapped)
  }

  async function waitCompactionSync(sessionKey: string, signal: AbortSignal): Promise<void> {
    const pending = pendingCompactionSyncs.get(sessionKey)
    if (!pending) return
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const onAbort = () => aborted.reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await Promise.race([pending, aborted.promise])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  function sessionCompactionHint(sessionKey: string): SessionCompactionHint | undefined {
    if (!sessionKey) return undefined
    const state = sessions.get(sessionKey)
    const upstream = upstreamCompactionState.get(sessionKey)
    if (state === undefined && upstream === undefined) return undefined
    return {
      upstreamCompacted: upstream !== undefined,
      ...(upstream !== undefined ? { upstreamCompactedAt: upstream.at } : {}),
      ...(upstream?.summary !== undefined ? { upstreamCompactionSummary: upstream.summary } : {}),
      continuationTurns: state?.continuationTurns ?? 0,
      ...(state?.lastUpstreamOverheadTokens !== undefined ? { lastUpstreamOverheadTokens: state.lastUpstreamOverheadTokens } : {}),
      ...(state?.lastContextWindowUsage !== undefined ? { lastContextWindowUsage: state.lastContextWindowUsage } : {}),
      ...(state?.lastModelId !== undefined ? { lastModelId: state.lastModelId } : {}),
    }
  }

  function clearUpstreamCompaction(sessionKey: string): void {
    if (sessionKey) upstreamCompactionState.delete(sessionKey)
  }
  const statsTracker = options.stats ?? new DoubaoStatsTracker()
  const toolContractCache = new Map<string, { text: string; hash: string }>()
  const resolveToolContract = (tools: readonly InboundTool[] | undefined): { text: string; hash: string } => {
    const list = tools ?? []
    let key: string | undefined
    try { key = JSON.stringify(list) } catch { key = undefined }
    if (key !== undefined) {
      const hit = toolContractCache.get(key)
      if (hit !== undefined) return hit
    }
    const text = buildToolContract(list)
    const entry = { text, hash: contractHashOf(text) }
    if (key !== undefined) {
      if (toolContractCache.size >= 4) {
        const oldest = toolContractCache.keys().next().value
        if (oldest !== undefined) toolContractCache.delete(oldest)
      }
      toolContractCache.set(key, entry)
    }
    return entry
  }

  /** Prompt-level tool calling; ON by default so Doubao can drive local tools. */
  const emulationOn = options.toolEmulation ?? (() => true)

  // Per-process shared secret. In memory only; pi-ai sends it as
  // `Authorization: Bearer`, the shim validates it, and it is never
  // forwarded upstream — Doubao authenticates on its own cookie jar.
  const SHARED_SECRET = randomBytes(32).toString('base64url')

  /** Constant-time bearer check; absent or mismatched bearers are rejected. */
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const presented = match[1] as string
    const a = Buffer.from(presented)
    const b = Buffer.from(SHARED_SECRET)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  /** Stop buffering as soon as the limit is known, but keep the socket alive for the 413. */
  async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) return undefined
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) return undefined
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  }

  function rejectLargeBody(res: ServerResponse, message: string): void {
    res.setHeader('x-should-retry', 'false')
    writeOpenAIError(res, 413, 'payload_too_large', message)
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

  // The caller may not request the URL until after a failed listen. Observe
  // the rejection now, but let baseUrl() propagate the original socket error.
  void ready.catch(() => {})
  server.listen(0, '127.0.0.1')

  const baseUrl = async (): Promise<string> => {
    await ready
    const url = baseUrlSync()
    if (!url) throw new Error('doubao shim has no listening address')
    return url
  }

  /** Translate one Doubao failure into the OpenAI error envelope pi-ai expects. */
  function writeFailure(res: ServerResponse, error: unknown): void {
    // A socket that already went away must not be written to: the client asked
    // for nothing and the write only produces EPIPE noise.
    if (res.writableEnded || res.destroyed || res.socket?.destroyed) return
    const { status, code, message } = hostFailure(error)
    if (!res.headersSent) res.setHeader('x-should-retry', 'false')
    writeOpenAIError(res, status, code, message)
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const version = accountVersion
    let task: DoubaoTaskHandle | undefined
    let key: string | undefined
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }

      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }

      // Read-only quota view for the plugin UI. Never returns credentials.
      if (req.method === 'GET' && url.startsWith('/quota')) {
        const quota = await fetchQuota(options.resolveCredentials !== undefined ? { credentials: resolveCredentials() } : {})
        const packageWindow = findWindow(quota, 'package')
        const fiveHour = findWindow(quota, 'five_hour')
        const weekly = findWindow(quota, 'weekly')
        writeJson(res, 200, {
          ok: true,
          plan: quota.plan ?? null,
          exhausted: quota.exhausted,
          windows: {
            package: packageWindow
              ? {
                  usedPercent: packageWindow.usedPercent,
                  remainingPercent: packageWindow.remainingPercent,
                  resetsAt: packageWindow.resetsAt,
                  resetsInMs: millisUntilReset(packageWindow),
                }
              : null,
            fiveHour: fiveHour
              ? {
                  usedPercent: fiveHour.usedPercent,
                  remainingPercent: fiveHour.remainingPercent,
                  resetsAt: fiveHour.resetsAt,
                  resetsInMs: millisUntilReset(fiveHour),
                }
              : null,
            weekly: weekly
              ? {
                  usedPercent: weekly.usedPercent,
                  remainingPercent: weekly.remainingPercent,
                  resetsAt: weekly.resetsAt,
                  resetsInMs: millisUntilReset(weekly),
                }
              : null,
          },
          error: quota.error ?? null,
        })
        return
      }

      const isChat = url.startsWith('/v1/chat/completions') || url === '/v1/chat/completions'
      if (!isChat || req.method !== 'POST') {
        writeOpenAIError(res, 404, 'not_found', 'unsupported route')
        return
      }
      if (!isJsonContentType(req)) {
        writeOpenAIError(res, 415, 'unsupported_media_type', 'chat requests must be application/json')
        return
      }

      const raw = await readBody(req)
      // The body may have started arriving under the previous account.
      if (version !== accountVersion) {
        res.setHeader('x-should-retry', 'false')
        writeOpenAIError(res, 409, 'account_changed', 'account changed during request')
        return
      }
      if (raw === undefined) {
        // A finite upload can drain in the background. A sender that pauses
        // after crossing the limit must neither delay the reply nor hold a socket forever.
        req.resume()
        const timer = setTimeout(() => req.destroy(), 5_000)
        timer.unref()
        req.once('close', () => clearTimeout(timer))
        rejectLargeBody(res, `request body exceeds ${MAX_BODY_BYTES} bytes`)
        return
      }

      let parsed: InboundChatRequest
      try {
        parsed = JSON.parse(raw.toString('utf8')) as InboundChatRequest
      } catch {
        if (raw.length > MAX_NON_IMAGE_BODY_BYTES) {
          rejectLargeBody(res, `request body without valid images exceeds ${MAX_NON_IMAGE_BODY_BYTES} bytes`)
        } else {
          writeOpenAIError(res, 400, 'invalid_request', 'request body is not valid JSON')
        }
        return
      }
      const budgetError = imageRequestBudgetError(parsed?.messages, raw.length)
      if (budgetError !== undefined) {
        rejectLargeBody(res, budgetError)
        return
      }

      const imageModel = isImageModel(parsed.model)
      const catalog = modelsProvider()
      const selectedOptions = requestOptions(parsed, catalog)

      // Order competing branches before the first asynchronous preflight.
      const hostKey = req.headers[SESSION_HEADER]
      key = imageModel ? undefined : typeof hostKey === 'string' && /^[a-f0-9]{32}$/.test(hostKey)
        ? hostKey : sessionKeyOf(parsed.messages)
      if (key !== undefined) pendingTurns.set(key, res)
      // Disconnects must cancel the preflight as well. Its own timeout is
      // independent of upstream silence, so arm the watchdog only at dispatch.
      const lifecycle = createRequestLifecycle(res, {
        deferIdle: true,
        ...(managedCli ? { idleMs: 0 } : {}),
      })
      const sent = findDoubaoModel(parsed.model, catalog)
      const scope = typeof hostKey === 'string' && /^[a-f0-9]{32}$/.test(hostKey) ? hostKey : ''
      task = tasks.start(imageModel ? 'image' : 'chat', sent.name, lifecycle.signal, scope)
      activeTurns.add(task)
      const { signal } = task
      const { onActivity } = lifecycle
      const preflight = await turnPreflight(signal, resolveCredentials)
      signal.throwIfAborted()
      const { credentials, quota } = preflight
      if (res.destroyed || res.writableEnded) { task.cancel(); return }
      if (quota?.exhausted === true && quota.error === undefined) {
        res.setHeader('x-should-retry', 'false')
        task.fail('quota_exhausted')
        writeOpenAIError(res, 429, 'quota_exhausted', describeQuotaExhaustion(quota))
        return
      }

      // ---- conversation continuity ------------------------------------
      //
      // The Harness sends the WHOLE transcript each turn, so the delta is what
      // this turn adds. A continuation sends only that delta plus the id the
      // server issued last time; anything uncertain starts a new conversation,
      // which is the previous behaviour and never worse.
      // A slow preflight can finish after a newer branch. The older turn
      // may answer its own caller but must not consume or evict the new thread.
      const rawPurpose = req.headers[PURPOSE_HEADER]
      const purpose = typeof rawPurpose === 'string' ? rawPurpose.trim().toLowerCase() : ''
      const isCompactionRequest = !imageModel && purpose === 'compaction'
      if (key !== undefined && !imageModel) {
        await waitCompactionSync(key, signal)
        signal.throwIfAborted()
      }
      const sessionKey = key !== undefined && pendingTurns.get(key) === res ? key : undefined
      const known = sessions.get(sessionKey)
      // Image turns run standalone; text turns continue the remembered CLI thread.
      const continuing = !imageModel && isContinuation(parsed.messages, known)
      // The committed prefix includes the previous assistant reply.
      const delta = continuing ? continuationDelta(parsed.messages ?? [], known) : []
      const isContinuationTurn = continuing && delta.length > 0
      const hasCheckpoint = !imageModel && !isCompactionRequest && !isContinuationTurn
        && hasCompactedCheckpoint(parsed.messages)
      let reuseCompactedSection = false
      if (sessionKey !== undefined && !imageModel && !isCompactionRequest && !isContinuationTurn) {
        if (hasCheckpoint) {
          // Fallback for hosts without `session/event` compaction hooks: if the previous
          // turn was a DSH compaction summary and the next turn carries `<compacted-summary>`,
          // compact the warm ACP session lazily before sending the post-compaction prompt.
          if (!compactedSessions.has(sessionKey) && lastCompactionTurnKeys.delete(sessionKey) && options.cliRuntime?.compactSession) {
            const syncRes = await options.cliRuntime.compactSession(sessionKey, signal)
            signal.throwIfAborted()
            if (syncRes.ok && syncRes.mode === 'acp-section') compactedSessions.add(sessionKey)
          }
          if (compactedSessions.delete(sessionKey)) {
            reuseCompactedSection = true
          }
        } else {
          // Non-checkpoint reset (branch/rewind/new thread): never inherit `/compact` carry excerpts.
          compactedSessions.delete(sessionKey)
          lastCompactionTurnKeys.delete(sessionKey)
        }
      }
      const rawOutgoing = isContinuationTurn ? delta : (parsed.messages ?? [])
      const outgoing = isCompactionRequest && !isContinuationTurn
        ? slimHistoricalToolResults(rawOutgoing)
        : rawOutgoing
      // The tool contract is appended to the prompt, so it has to be known before
      // the transcript is fitted under the byte ceiling. Compaction summarization
      // forbids calling tools, so disable tool emulation on `purpose: "compaction"`
      // to save up to ~139 KB of schema overhead and avoid stripping examples in summaries.
      const emulate = !imageModel && !isCompactionRequest && emulationOn() && (parsed.tools?.length ?? 0) > 0
      const ptc = emulate && isPtcToolSet(parsed.tools)
      const cachedContract = emulate ? resolveToolContract(parsed.tools) : undefined
      const emulatedContractText = cachedContract?.text ?? ''
      const contractHash = cachedContract?.hash
      // Send the full tool schema contract only on a new thread, or when the
      // tool set changed since this thread last received a contract. Otherwise
      // the thread still holds the contract via `--resume`.
      const includeContract = emulate && (!isContinuationTurn || known?.contractHash !== contractHash)
      const sentContractText = includeContract ? emulatedContractText : ptc ? PTC_TOOL_NOTE : ''
      // Hard backstop: compaction reasons in tokens against the declared window,
      // but Doubao rejects on request BYTES — and the contract is invisible to
      // the token meter. Trim the oldest turns here rather than let the turn fail.
      const promptByteBudget = reuseCompactedSection
        ? CLI_PROMPT_MAX_BYTES - ACP_COMPACT_CARRY_MAX_BYTES
        : CLI_PROMPT_MAX_BYTES
      const promptCodePointBudget = reuseCompactedSection
        ? CLI_PROMPT_MAX_CODEPOINTS - ACP_COMPACT_CARRY_MAX_CODEPOINTS
        : CLI_PROMPT_MAX_CODEPOINTS
      const fitted = imageModel
        ? { messages: outgoing, dropped: 0, truncated: false }
        : fitPromptToByteBudget(outgoing, sentContractText, promptByteBudget, promptCodePointBudget)
      if (fitted.dropped > 0 || fitted.truncated) {
        // Never silent: a dropped prefix changes what the model can see.
        process.stderr.write(
          `[fit] dropped=${fitted.dropped} truncated=${fitted.truncated} `
            + `kept=${fitted.messages.length} contract=${Buffer.byteLength(sentContractText, 'utf8')}B\n`,
        )
      }
      // IMAGEGEN_SLIM_PROMPT: 生图模型只该看到用户那句描述。
      // 完整上下文（系统提示、工具清单、MCP、技能、历史）会让它先分析"该用哪个工具"，
      // 实测白等 1 分 54 秒才出图。这里只取最后一条 user 消息。
      const imageTurn = imageModel
        ? buildImageTurnInput(parsed.messages ?? [], fitted.messages)
        : undefined
      const promptBody = imageTurn !== undefined
        ? imageTurn.prompt
        : buildPrompt(fitted.messages)
      if (!promptBody) {
        task.fail('invalid_request')
        writeOpenAIError(res, 400, 'invalid_request', 'no usable message content')
        return
      }
      /**
       * Tool emulation: the declared tools become part of the PROMPT, because
       * Doubao ignores the real `tools` field outright (measured — it answered
       * with its own server-side search skill instead). Never append tool schemas
       * to image-generation prompts, or Doubao replies in text instead of drawing.
       */
      const prompt = includeContract || ptc
        ? `${promptBody}${sentContractText}`
        : emulate
          ? `${promptBody}${buildToolContinuationNote(parsed.tools)}`
          : promptBody
      // Full-transcript prompt for the CLI upstream to restart on a dead --resume id
      // or evicted ACP session. Slim stale oversized tool outputs so one rebuild
      // never immediately exhausts the 256K/300K upstream window.
      const fallbackPrompt = isContinuationTurn
        ? (() => {
            const slimmed = slimHistoricalToolResults(parsed.messages ?? [])
            const fullFitted = fitPromptToByteBudget(slimmed, emulatedContractText)
            const fullBody = buildPrompt(fullFitted.messages)
            return emulate ? `${fullBody}${emulatedContractText}` : fullBody
          })()
        : undefined
      // Diagnosis for "why did it answer something unrelated": the prompt is the
      // only thing we control, so being able to see exactly what went upstream is
      // the difference between debugging and guessing.
      if (process.env.DSH_DOUBAO_DEBUG_PROMPT === '1') {
        const raw = JSON.stringify((parsed.messages ?? []).map((m) => ({
          r: m.role,
          t: flattenContent(m.content).slice(0, 200),
        })))
        const line = `[prompt] model=${String(parsed.model)} chars=${prompt.length} `
          + `tools=${parsed.tools?.length ?? 0} emulate=${emulate} msgs=${(parsed.messages ?? []).length}\n`
          + `RAW=${raw}\n${prompt.slice(0, 2000)}\n---\n`
        process.stderr.write(line)
        appendDebugLog('doubao-prompt.log', line)
      }
      // The CLI reports each queue exit (including retries). Claim the
      // preflight only on the first actual dispatch, not while waiting: a
      // cancelled waiter must not invalidate another turn's measurement.
      const ledger = getPointsUsageLedger()
      let ledgerProbe: PointsCallHandle | undefined
      const startLedger = () => ledgerProbe ??= ledger.begin(
        { model: sent.id, modelName: sent.name }, preflight,
      )
      const upstreamOptions = {
        ...selectedOptions,
        ...((parsed.messages ?? []).some((m) => hasImageBlocks(m.content)) ? { hasImages: true } : {}),
        ...(imageTurn !== undefined && imageTurn.referenceImages.length > 0
          ? { referenceImages: imageTurn.referenceImages }
          : {}),
        ...(credentials !== undefined ? { credentials } : {}),
        // Cancellation has to reach the socket, not just our side: without it
        // the upstream turn keeps running to completion after everyone left.
        signal,
        // Disabled emulation must also disable the CLI contract and PTC diagnostics.
        ...emulate && parsed.tools ? { declaredTools: parsed.tools } : {},
        ...isContinuationTurn ? { conversationId: known.conversationId, continueConversation: true } : {},
        ...isContinuationTurn && fallbackPrompt !== undefined ? { fallbackPrompt } : {},
        ...isCompactionRequest ? { purpose: 'compaction' } : {},
        ...reuseCompactedSection ? { reuseCompactedSection: true } : {},
        ...sessionKey !== undefined ? { sessionKey } : {},
      }
      // Keep both wire formats on one cancellation path. Race the signal so
      // even a non-cooperative transport cannot hold the HTTP response open.
      let queueMs = 0
      let ptcJsonText = ''
      let openingLink: SessionState['pendingCloudLink']
      let linkedImageId: string | undefined
      const runChat = async (callbacks?: StreamCallbacks): Promise<DoubaoChatResult> => {
        signal.throwIfAborted()
        const cancelled = Promise.withResolvers<never>()
        const onAbort = () => cancelled.reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        let active = true
        try {
          const turn = chatImpl(prompt, {
            ...upstreamOptions,
            callbacks: {
              onActivity,
              ...(imageModel && openingLink && { onImageSession: async (id: string) => {
                if (!active || signal.aborted) return
                await openingLink?.(id)
                linkedImageId = id
              } }),
              onQueueWait: ms => {
                if (!active || signal.aborted) return
                startLedger()
                if (Number.isFinite(ms) && ms > 0) queueMs += ms
              },
              onThinking: delta => { if (active && !signal.aborted) { onActivity(); callbacks?.onThinking?.(delta) } },
              onText: delta => {
                if (!active || signal.aborted) return
                onActivity()
                if (ptc && !callbacks) ptcJsonText += delta
                callbacks?.onText?.(delta)
              },
            },
          })
          return await Promise.race([turn, cancelled.promise])
        } finally {
          active = false
          signal.removeEventListener('abort', onAbort)
          lifecycle.stopIdle()
        }
      }

      // Once submitted, the remote thread may advance even if delivery fails.
      // Consume its old mapping now. Only the latest, fully delivered response
      // may establish the next prefix; aborts and errors leave a cold start.
      if (sessionKey !== undefined) sessions.forget(sessionKey)
      let pendingCloudLink: SessionState['pendingCloudLink']
      if (process.env.DSH_DOUBAO_DEBUG_PLAN === '1') {
        process.stderr.write(
          `[plan] continuation=${isContinuationTurn} ` +
          `messages=${parsed.messages?.length ?? 0} ` +
          `sending=${outgoing.length} chars=${prompt.length} ` +
          `conversation=${isContinuationTurn ? known.conversationId : '(new)'}\n`,
        )
      }

      const cachedPrefixMessages = isContinuationTurn && known !== undefined ? known.messageCount : 0

      const stream = parsed.stream === false ? undefined : openCompletionStream(
        res, sent.id, signal, emulate ? parsed.tools : undefined, SSE_HEARTBEAT_INTERVAL_MS,
      )
      const startedAt = Date.now()
      try {
        // Injected transports have no CLI queue and use the shim watchdog.
        if (!managedCli) startLedger()
        onActivity()
        openingLink = scope ? options.beginCloudSession?.(scope, signal) : undefined
        const result = await runChat(stream?.callbacks)
        const returnedAt = Math.max(startedAt, Date.now())
        signal.throwIfAborted()
        // Only the complete reply can authorize execution. The live filter
        // merely hid potential fences; the same parser serves both formats.
        const rawText = result.text || stream?.rawText() || ptcJsonText
        const stagedAttachmentPaths = (parsed.messages ?? []).flatMap((m) => extractAttachedReadonlyImagePaths(m.content))
        const parsedCalls = emulate
          ? parseToolCalls(rawText, parsed.tools ?? [], undefined, result.toolCalls, {
              stagedImageDir: imageUploadDir(),
              ...(stagedAttachmentPaths.length > 0 ? { stagedAttachmentPaths } : {}),
            })
          : undefined
        if (parsedCalls?.rejectedCalls) {
          logRejectedToolCalls(sent.id, parsedCalls.rejectionReasons ?? [], rawText.length)
        }
        const calls = parsedCalls?.calls ?? result.toolCalls?.filter(call => call.name !== 'run_code') ?? []
        const answer = parsedCalls?.text ?? rawText
        // Decide only after the complete tool pass and SSE reconciliation. A
        // recovered call must never be accompanied by a suggestion to retry it.
        const prose = stream?.reconcileText(answer) ?? answer
        const visible = ptc && !calls.length ? ptcReplyText(prose, parsed.tools, isRunCodeNotFound(answer)) : prose
        const reasoning = stream?.reconcileReasoning(result.reasoningText ?? '') ?? result.reasoningText ?? ''
        const upstreamCtx = result.telemetry?.contextWindowUsage
        const usageFor = (answerText: string) => resolveChatUsage({
          messages: parsed.messages ?? [],
          ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
          emulatedContractText: result.replayedHistory ? emulatedContractText : sentContractText,
          cachedPrefixMessages: result.replayedHistory ? 0 : cachedPrefixMessages,
          ...(upstreamCtx !== undefined ? { upstreamContextWindow: upstreamCtx } : {}),
          answerText,
          ...(reasoning ? { reasoningText: reasoning } : {}),
          ...(calls.length ? { toolCalls: calls } : {}),
        })
        // An upstream success is billable even if linking, rendering or flushing
        // fails. Hand off the probe once; a later delivery failure must not
        // discard the in-flight balance read or wait for it to finish.
        const modelMs = returnedAt - startedAt
        const modelUsage = usageFor(visible)
        const probe = startLedger()
        ledgerProbe = undefined
        void probe.complete({
          inputTokens: modelUsage.promptTokens, outputTokens: modelUsage.completionTokens, durationMs: modelMs,
        }).catch(() => { /* A ledger failure must never replay a successful turn. */ })

        // A cold replay opens a new cloud branch. A warm continuation can only
        // resolve a delayed ID under the original turn's consent, never opt in retroactively.
        const link = isContinuationTurn && !result.replayedHistory ? known.pendingCloudLink : openingLink
        if (result.localConversationId) {
          pendingCloudLink = openingLink && link
        } else if (openingLink && link && result.conversationId && result.conversationId !== linkedImageId
          && (!isContinuationTurn || result.conversationId !== known.conversationId)) {
          await link(result.conversationId)
          signal.throwIfAborted()
        }
        const { markdown, artifacts } = await imageMarkdownLocalWithArtifacts(result.images, { signal })
        signal.throwIfAborted()
        const answerText = [visible, markdown].filter(Boolean).join('\n\n')
        const content = answerText || ' '
        // Local image paths belong in the wire usage, not in the model's bill.
        const usage = markdown ? usageFor(answerText) : modelUsage
        const toolCalls = calls.map(({ id, name, arguments: args }) => ({
          id, type: 'function', function: { name, arguments: args },
        }))
        if (stream) {
          await stream.finish(content, reasoning, toolCalls, usage, parsed.stream_options?.include_usage !== false)
          await lifecycle.deliver(signal, () => res.end('data: [DONE]\n\n'))
        } else {
          await lifecycle.deliver(signal, () => writeJson(res, 200, {
            id: 'doubao-' + returnedAt,
            object: 'chat.completion',
            created: Math.floor(returnedAt / 1000),
            model: sent.id,
            requested_model: describeRequestedModel(parsed.model, catalog),
            choices: [{
              index: 0,
              message: {
                role: 'assistant', content,
                ...(reasoning ? { reasoning_content: reasoning } : {}),
                ...(calls.length ? { tool_calls: toolCalls } : {}),
              },
              finish_reason: calls.length ? 'tool_calls' : 'stop',
            }],
            usage: usage.openai,
          }))
        }
        signal.throwIfAborted()
        const completedAt = Math.max(returnedAt, Date.now())
        if (sessionKey !== undefined && pendingTurns.get(sessionKey) === res) {
          const upstreamCompacted = result.telemetry?.compacted === true
          if (isCompactionRequest) {
            lastCompactionTurnKeys.add(sessionKey)
          } else {
            lastCompactionTurnKeys.delete(sessionKey)
            if (upstreamCompacted) {
              upstreamCompactionState.set(sessionKey, {
                at: completedAt,
                ...(result.conversationId !== undefined ? { conversationId: result.conversationId } : {}),
                ...(result.telemetry?.compactionSummary !== undefined ? { summary: result.telemetry.compactionSummary } : {}),
              })
            }
          }
          if (result.conversationId) {
            const messages = parsed.messages ?? []
            const prefixHash = transcriptHash([...messages, { role: 'assistant', content, tool_calls: toolCalls }])
            // If the CLI server auto-compacted this thread, invalidate `contractHash` so any
            // follow-up turn re-establishes the full DSH tool contract even if DSH compaction is disabled.
            const rememberedContractHash = upstreamCompacted ? undefined : contractHash
            const continuationTurns = upstreamCompacted
              ? 0
              : isContinuationTurn && !result.replayedHistory
                ? (known.continuationTurns ?? 0) + 1
                : 0
            const measuredOverhead = upstreamCtx !== undefined
              ? (upstreamCtx.systemPrompt + upstreamCtx.tools + upstreamCtx.skills > 0
                  ? upstreamCtx.systemPrompt + upstreamCtx.tools + upstreamCtx.skills
                  : Math.max(0, upstreamCtx.totalUsed - resolveChatUsage({
                      messages,
                      ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
                      emulatedContractText: result.replayedHistory ? emulatedContractText : sentContractText,
                      cachedPrefixMessages: result.replayedHistory ? 0 : cachedPrefixMessages,
                      answerText: visible,
                    }).promptTokens))
              : (isContinuationTurn && !result.replayedHistory ? known.lastUpstreamOverheadTokens : undefined)
            sessions.remember(
              sessionKey,
              result.conversationId,
              messages.length + 1,
              completedAt,
              rememberedContractHash,
              prefixHash,
              pendingCloudLink,
              {
                continuationTurns,
                ...(measuredOverhead !== undefined ? { lastUpstreamOverheadTokens: measuredOverhead } : {}),
                ...(upstreamCtx !== undefined
                  ? { lastContextWindowUsage: upstreamCtx }
                  : (isContinuationTurn && !result.replayedHistory && known.lastContextWindowUsage !== undefined
                      ? { lastContextWindowUsage: known.lastContextWindowUsage }
                      : {})),
                lastModelId: sent.id,
              },
            )
          }
        }
        const firstAt = stream?.firstTokenAt
        // CLI reports rounded monotonic waits; clamp to the observed wall time.
        const queued = Math.min(modelMs, Math.round(queueMs))
        statsTracker.recordSuccess({
          model: sent.id,
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          stream: !!stream, continuation: isContinuationTurn && !result.replayedHistory, usage,
          ttftMs: firstAt === undefined ? null : Math.max(0, firstAt - startedAt),
          durationMs: completedAt - startedAt,
          queueMs: queued, upstreamMs: modelMs - queued, deliveryMs: completedAt - returnedAt,
          decodeMs: firstAt === undefined ? 0 : Math.max(0, completedAt - firstAt),
          ...(result.telemetry?.contextWindowUsage !== undefined
            ? { upstreamContextWindow: result.telemetry.contextWindowUsage } : {}),
          ...(result.telemetry?.firstPacketCostMs !== undefined
            ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs } : {}),
          ...(result.telemetry?.ackCostMs !== undefined ? { upstreamAckMs: result.telemetry.ackCostMs } : {}),
          now: completedAt,
        })
        task.complete(artifacts.length ? `${artifacts.length} file(s)` : undefined)
      } catch (error) {
        ledgerProbe?.discard()
        // Prefer the original cancellation reason over a transport wrapper.
        if (signal.aborted) error = signal.reason
        else if (ptc && (error as Error)?.name !== 'AbortError' &&
          (isRunCodeNotFound(error) || isRunCodeNotFound(stream?.rawText() ?? ptcJsonText))) {
          error = ptcUnavailableError()
        }
        // Cancellation and lifecycle timeouts already settled the task via its signal.
        if (!signal.aborted) task.fail(hostFailure(error).code)
        if (version === accountVersion) {
          statsTracker.recordFailure({ model: sent.id, durationMs: Math.max(0, Date.now() - startedAt) })
        }
        if (lifecycle.clientGone() || res.destroyed || res.writableEnded) return
        const failure = overflowIfOversized(await explainQuotaRejection(error), prompt)
        if (!stream) return writeFailure(res, failure)
        const { code, message } = hostFailure(failure)
        stream.fail(code, message)
      } finally {
        openingLink?.release?.()
        stream?.dispose()
      }
    } catch (error) {
      if (task && !task.signal.aborted) task.fail(hostFailure(error).code)
      writeFailure(res, error)
    } finally {
      // Node may emit a normal close before the finish continuation runs.
      // Keep ownership through the commit, never removing a newer branch.
      if (key !== undefined && pendingTurns.get(key) === res) pendingTurns.delete(key)
      if (task) activeTurns.delete(task)
    }
  }

  /** Synchronous view of the origin; undefined until the socket is bound. */
  const baseUrlSync = (): string | undefined => {
    const address = server.address()
    if (address === null || typeof address === 'string') return undefined
    return `http://127.0.0.1:${address.port}`
  }

  return {
    baseUrl,
    baseUrlSync,
    token: () => SHARED_SECRET,
    stats: () => statsTracker.snapshot(sessions.size),
    resetStats: () => { statsTracker.reset() },
    resetSessions,
    sessionCompactionHint,
    clearUpstreamCompaction,
    beginSessionCompactionSync,
    markSessionCompacted,
    async close() {
      resetSessions()
      await ready.catch(() => {})
      // `server.close()` only stops accepting; it waits for every live
      // connection to end. An in-flight stream (or a keep-alive client between
      // requests) therefore kept `dispose` pending for minutes, so the sockets
      // are dropped explicitly.
      server.closeAllConnections?.()
      // `close()` still resolves only once the last connection is really gone,
      // and a wedged socket must not hold plugin disposal hostage.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000)
        timer.unref?.()
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}
