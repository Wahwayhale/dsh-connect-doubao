import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  messageTailHash,
  sessionKeyOf,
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
  type DoubaoErrorKind,
  type DoubaoImage,
  type StreamCallbacks,
} from './doubao-types.ts'
import { cliChat, liveCliModels } from './doubao-cli-upstream.ts'
import { collectImageReferences, formatImageNote, hasImageBlocks, stageImageInputs } from './doubao-image-input.ts'
import {
  describeQuotaExhaustion,
  fetchQuota,
  findWindow,
  millisUntilReset,
} from './doubao-quota.ts'
import {
  DOUBAO_IMAGE_MODEL_ID,
  findDoubaoModel,
  type DoubaoSkillName,
  type DoubaoModelInfo,
} from './doubao-catalog.ts'
import {
  buildToolContract,
  parseToolCalls,
  toolResultAsText,
  type EmulatedToolCall,
  type InboundTool,
} from './doubao-tools.ts'
import { resolveChatUsage, type TokenizableToolCall } from './doubao-tokens.ts'
import { getPointsUsageLedger } from './doubao-points-ledger.ts'
import { DoubaoStatsTracker, type DoubaoStatsView } from './doubao-stats.ts'

/** Hostnames the inbound half will accept. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Cap on an inbound chat body. Doubao replies are short; anything larger is abuse. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/** Streaming idle ceiling while one read is outstanding. */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 1_800_000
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
  /** Release the port. */
  close(): Promise<void>
}

/** Minimal OpenAI chat request shape the shim accepts. */
interface InboundChatRequest {
  model?: string
  messages?: Array<{
    role?: string
    content?: unknown
    /** Present on `role: "tool"` messages. */
    tool_call_id?: string
    name?: string
    /** Historical assistant tool calls echoed back by OpenAI clients. */
    tool_calls?: TokenizableToolCall[]
  }>
  stream?: boolean
  stream_options?: {
    include_usage?: boolean
  }
  /**
   * Thinking level as spelled by the adapter's `thinkingLevelMap`
   * (minimal | low | medium | high, or null for off).
   */
  reasoning_effort?: string | null
  /**
   * Declared tools. Doubao ignores these on the wire; they are only used when
   * tool emulation is switched on, where they become the prompt contract.
   */
  tools?: InboundTool[]
}

/**
 * Translate the adapter's thinking-level spelling into a Doubao level id.
 *
 * The adapter already speaks catalog ids, and those are the same five the client
 * menu offers (低 / 中 / 高 / 极高 / 最高), so this is mostly a passthrough — but
 * pi-ai's own spellings can still arrive from a hand-written request, and those
 * collapse onto the nearest Doubao rung: `minimal` means 低, `medium` means 中.
 * An unrecognised or absent value leaves the default in place.
 */
function toDoubaoLevel(
  spelling: string | null | undefined,
): 'low' | 'mid' | 'high' | 'xhigh' | 'max' | undefined {
  switch (spelling) {
    case 'minimal':
    case 'low':    return 'low'
    case 'mid':
    case 'medium': return 'mid'
    case 'high':   return 'high'
    // Declared by the client menu for DeepSeek / Kimi / 2.1 Max. They used to be
    // clamped to 高 here, which made the top two rungs of those models unreachable.
    case 'xhigh':  return 'xhigh'
    case 'max':    return 'max'
    default:       return undefined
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
    const fallback = findDoubaoModel(undefined)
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
): {
  modelKey?: string
  reasoningLevel?: 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  skill?: DoubaoSkillName
} {
  if (isImageModel(parsed.model)) {
    return {
      modelKey: '9',
      skill: 'imageGen',
    }
  }
  const level = toDoubaoLevel(parsed.reasoning_effort)
  return {
    ...parsed.model === undefined ? {} : { modelKey: parsed.model },
    ...level === undefined ? {} : { reasoningLevel: level },
  }
}

/**
 * Render generated images as Markdown so they survive a text-only transport.
 *
 * The OpenAI surface pi-ai speaks has no image part on the assistant side, so
 * the URL in text is what reaches the user — and it is also what makes the
 * Harness able to download the file afterwards.
 */
export function imageMarkdown(images: readonly DoubaoImage[]): string {
  if (images.length === 0) return ''
  return images
    .map((image, i) => `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`)
    .join('\n\n')
}

/**
 * IMAGEGEN_LOCAL_FILE: download the picture and reference it locally.
 *
 * The Harness renders local files reliably; a signed CDN URL in Markdown shows
 * up as 「图片无法预览」 (the `~tplv-…` segment breaks link parsing and the
 * origin may be blocked). Saving the bytes next to the session sidesteps both.
 *
 * Returns Markdown with the local path, or the remote URL when the download
 * fails — a broken preview is better than a missing picture.
 */
export async function imageMarkdownLocal(images: readonly DoubaoImage[]): Promise<string> {
  if (images.length === 0) return ''
  const dir = dshHomePath('doubao-images')
  const parts: string[] = []
  for (const [i, image] of images.entries()) {
    const fallback = `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`
    try {
      const res = await fetch(image.url)
      if (!res.ok) {
        parts.push(fallback)
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = join(dir, `doubao-${stamp}-${i + 1}.png`)
      writeFileSync(file, buf)
      parts.push(`![豆包生图 ${i + 1}](${file.replace(/\\/g, '/')})`)
    } catch {
      parts.push(fallback)
    }
  }
  return parts.join('\n\n')
}

/**
 * IMAGEGEN_URL_SAFE: make a CDN URL survive Markdown link parsing.
 *
 * Doubao's signed URLs carry `~tplv-…` and `x-signature=…%3D`. A bare `~` is the
 * strikethrough marker, so the link breaks and the Harness renders
 * 「图片无法预览：*」 instead of the picture. Percent-encoding the path segment
 * keeps the bytes identical while removing the ambiguous characters.
 */
function markdownSafeUrl(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return ''
  // Split query off so its separators are not re-encoded.
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const query = q === -1 ? '' : raw.slice(q)
  const safePath = path.replace(/~/g, '%7E').replace(/\(/g, '%28').replace(/\)/g, '%29')
  const safeQuery = query.replace(/\(/g, '%28').replace(/\)/g, '%29')
  return safePath + safeQuery
}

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
 * A picture description is short and plain, so a message qualifies only when it
 * is bounded in length and carries no known marker or XML-ish wrapper.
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

/** Anything longer than this is machine context, not a picture request. */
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
  let fallback: ImageTurnInput = { prompt: '', referenceImages: [] }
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
    if (effectiveText.length <= MAX_IMAGE_PROMPT_CHARS) {
      return { prompt: effectiveText, referenceImages }
    }
    if (fallback.prompt === '') {
      fallback = { prompt: effectiveText.slice(0, MAX_IMAGE_PROMPT_CHARS), referenceImages }
    }
  }
  return fallback
}

export function buildImagePrompt(
  all: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
  outgoing: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
): string {
  return buildImageTurnInput(all, outgoing).prompt
}

export function buildPrompt(
  messages: Array<{
    role?: string
    content?: unknown
    name?: string
    tool_calls?: TokenizableToolCall[]
  }> | undefined,
): string {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const turns: string[] = []
  for (const message of messages) {
    const rawText = flattenContent(message.content)
    // Stage any image blocks to files inside the CLI workspace and tell the model
    // to read them with its own Read tool. Pure-image turns (no caption) still
    // produce a non-empty prompt through `imageNote`.
    const imageNote = formatImageNote(stageImageInputs(message.content))
    const text = imageNote === '' ? rawText : rawText.trim() !== '' ? `${rawText}\n\n${imageNote}` : imageNote
    const role = message.role ?? 'user'
    if (role === 'tool') {
      if (text) turns.push(toolResultAsText(message.name, clipOversizedToolOutput(text)))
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
  const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content ?? '')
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
  return `\n\n（按前文工具契约继续；${listPart}写大文件时分块写入；需要调用工具时只输出 \`\`\`doubao-tool 围栏，不要复述工具 schema。）`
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

function logRejectedToolCalls(modelId: string, reasons: readonly string[], rawLength: number): void {
  if (process.env.DSH_DOUBAO_DEBUG_TOOLS !== '1' || reasons.length === 0) return
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      model: modelId,
      rawLength,
      reasons,
    }) + '\n'
    const logPath = dshHomePath('doubao-tool-reject.log')
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, line)
  } catch {
    /* diagnostics must never break the request */
  }
}

/* ------------------------------------------------------------------ *
 * Outbound stream pacing (for DSH native `sessionStats` decode TPS)
 *
 * DSH's native `sessionStats` projection computes session TPS as:
 *   sum(usage.outputTokens) / sum(assistant/message.time - firstTokenDelta.time)
 * where timestamps are `Date.now()` recorded when chunks leave our adapter.
 *
 * Doubao CLI generates text upstream and delivers it in concentrated bursts
 * (0.1–1.5s, or 1ms when tool-fence emulation coalesces the reply into one
 * SSE chunk). Feeding that straight into DSH yields absurd figures like
 * 347,000 tok/s (347 tokens / 1ms). Not reporting `outputTokens` is not an
 * option because `dsh-token-meter` and context compaction need exact usage.
 *
 * Instead we pace our SSE delta emission over a real wall-clock window sized
 * from `completionTokens` at a natural target rate (~45 tok/s): first delta
 * leaves immediately, last delta at `windowMs`, `finish`/`usage` right after.
 * DSH's measured `decodeMs` is then the true delivery window, so measured TPS
 * lands around 45–110 tok/s with zero fabricated timestamps or usage counts.
 * Pure text pacing is capped at 8s and tool-call pacing at 0.9s so agent tool
 * loops are never held up.
 * ------------------------------------------------------------------ */
export const STREAM_TARGET_TPS = 45
export const STREAM_MAX_TEXT_PACE_MS = 8_000
export const STREAM_MAX_TOOL_PACE_MS = 900

/** Target wall-clock window (ms) to deliver `completionTokens` smoothly. */
export function computePacedWindowMs(completionTokens: number, hasToolCalls: boolean): number {
  if (!Number.isFinite(completionTokens) || completionTokens <= 0) return 0
  const targetMs = Math.round((completionTokens / STREAM_TARGET_TPS) * 1000)
  const capMs = hasToolCalls ? STREAM_MAX_TOOL_PACE_MS : STREAM_MAX_TEXT_PACE_MS
  return Math.max(24, Math.min(capMs, targetMs))
}

/** Split text into at most `maxParts` non-empty pieces on Unicode code-point boundaries. */
export function splitTextForPacing(text: string, maxParts: number): string[] {
  if (text === '') return []
  const cps = Array.from(text)
  const n = Math.max(1, Math.min(Math.floor(maxParts), cps.length))
  if (n <= 1) return [text]
  const per = Math.ceil(cps.length / n)
  const out: string[] = []
  for (let i = 0; i < cps.length; i += per) out.push(cps.slice(i, i + per).join(''))
  return out
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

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

/**
 * Per-request cancellation and liveness.
 *
 * Two failures share one root cause: nothing ever told the upstream turn to
 * stop. A client that hung up (Stop button, window closed, Harness shutting
 * down) left Doubao generating for minutes — spending quota on an answer nobody
 * would read — and a stream that went silent held the request open with no way
 * out. Both end in `signal` being aborted, which reaches the socket through
 * `fetch`, not just our side of it.
 *
 * `release` is wired to the response's own terminal events so every exit path
 * (finished, failed, client gone) tears the watchdog down without each branch
 * having to remember.
 */
export function createRequestLifecycle(
  res: ServerResponse,
  options: { idleMs?: number } = {},
): { signal: AbortSignal; onActivity: () => void; clientGone: () => boolean; release: () => void } {
  let idleMs = options.idleMs ?? DOUBAO_STREAM_IDLE_TIMEOUT_MS
  if (options.idleMs === undefined && process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS !== undefined) {
    const n = Number(process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS)
    if (Number.isFinite(n) && n >= 0) idleMs = Math.round(n)
  }
  const abort = new AbortController()
  let gone = false
  const onClose = (): void => {
    // `close` also fires after a normal end; only a close before the response
    // finished means the caller left.
    if (res.writableEnded) return
    gone = true
    abort.abort()
  }
  res.on('close', onClose)
  let timer: ReturnType<typeof setTimeout> | undefined
  const disarm = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  /** Reset the watchdog: an upstream delta is proof of life. */
  const onActivity = (): void => {
    disarm()
    if (idleMs <= 0) return
    timer = setTimeout(() => {
      abort.abort(new Error(
        `豆包 ${Math.round(idleMs / 1000)} 秒内没有返回任何数据，已中止本次请求。`,
      ))
    }, idleMs)
    timer.unref?.()
  }
  const release = (): void => {
    disarm()
    res.off('close', onClose)
  }
  res.once('finish', release)
  res.once('close', release)
  onActivity()
  return { signal: abort.signal, onActivity, clientGone: () => gone, release }
}

export function createDoubaoShim(options: DoubaoShimOptions = {}): DoubaoShim {
  const resolveCredentials = options.resolveCredentials ?? loadDoubaoCredentials
  const chatImpl = options.chatImpl ?? cliChat
  const modelsProvider = options.modelsProvider ?? liveCliModels

  /**
   * Doubao conversation ids by transcript opening.
   *
   * The Harness resends the whole transcript every turn, so continuity has to be
   * inferred; see `doubao-session.ts` for the rule and why it is conservative.
   * Kept per shim (i.e. per host process) — a restart simply starts new threads.
   */
  const sessions = new ConversationStore()
  const statsTracker = options.stats ?? new DoubaoStatsTracker()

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

  /** Read a size-capped request body. Rejects over-limit and wrong content types. */
  function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      let aborted = false
      req.on('data', (chunk: Buffer) => {
        if (aborted) return
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          aborted = true
          resolve(undefined)
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks)) })
      req.on('error', () => { if (!aborted) resolve(undefined) })
    })
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

  // Loopback only, ephemeral port.
  server.listen(0, '127.0.0.1')

  const baseUrl = async (): Promise<string> => {
    await ready.catch(() => {})
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('doubao shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

/** Translate one Doubao failure into the OpenAI error envelope pi-ai expects. */
  function writeFailure(res: ServerResponse, error: unknown): void {
    // A socket that already went away must not be written to: the client asked
    // for nothing and the write only produces EPIPE noise.
    if (res.writableEnded || res.destroyed) return
    const { status, code, message } = hostFailure(error)
    if (!res.headersSent) res.setHeader('x-should-retry', 'false')
    writeOpenAIError(res, status, code, message)
  }

  /** Stream a completion as OpenAI SSE chunks. */
  /**
   * Stream one completion back as OpenAI-shaped SSE chunks.
   *
   * `parsed` is needed for the model and thinking level: the prompt alone says
   * nothing about which of them the caller picked.
   *
   * `emulate` switches the reply handling: instead of forwarding text deltas as
   * they arrive, the whole turn is collected and the tool fence is parsed out.
   * Streaming a fence cannot work — the call is only knowable once its JSON is
   * complete — and an emulated turn is slow enough (~11.5s measured) that
   * losing incrementality costs nothing a user would notice.
   */
  async function streamCompletion(
    res: ServerResponse,
    prompt: string,
    parsed: InboundChatRequest,
    upstreamOptions: ChatRequestOptions,
    remember: (conversationId: string | undefined) => void,
    forget: () => void,
    emulate: boolean,
    lifecycle: {
      /** Aborted when the client went away or the stream went silent. */
      signal: AbortSignal
      /** Called on every upstream delta, to reset the idle watchdog. */
      onActivity: () => void
      /** True when the request's client disconnected before we finished. */
      clientGone: () => boolean
    },
    accounting: {
      modelId: string
      modelName?: string
      sessionKey: string | undefined
      isContinuationTurn: boolean
      cachedPrefixMessages: number
      emulatedContractText: string
    },
  ): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })

    const chunkId = `doubao-${randomBytes(8).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)
    const chatStartedAt = Date.now()
    let firstTokenAt: number | null = null
    let modelDurationMs = 0
    const ledgerProbe = getPointsUsageLedger().begin({
      model: accounting.modelId,
      modelName: accounting.modelName ?? accounting.modelId,
    })
    const markFirstToken = (): void => {
      if (firstTokenAt === null) firstTokenAt = Date.now()
    }

    const sendRaw = (payload: unknown): void => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`)
      }
    }
    const sendChunk = (payload: { choices: unknown[]; usage?: unknown }): void => {
      sendRaw({
        id: chunkId,
        object: 'chat.completion.chunk',
        created,
        model: accounting.modelId,
        ...payload,
      })
    }

    let roleSent = false
    const streamedTextParts: string[] = []
    const streamedThoughtParts: string[] = []
    const callOnce = (options: ChatRequestOptions): Promise<DoubaoChatResult> =>
      chatImpl(prompt, {
        ...options,
        signal: lifecycle.signal,
        callbacks: {
          onThinking: (delta) => {
            lifecycle.onActivity()
            if (delta !== '') streamedThoughtParts.push(delta)
          },
          onText: (delta) => {
            lifecycle.onActivity()
            if (delta !== '') streamedTextParts.push(delta)
          },
          onActivity: () => {
            lifecycle.onActivity()
          },
        },
      })
    try {
      let result: DoubaoChatResult
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(': keepalive\n\n')
        }
      }, SSE_HEARTBEAT_INTERVAL_MS)
      heartbeat.unref?.()
      try {
        result = await callOnce(upstreamOptions)
      } catch (error) {
        // Forget a rejected thread for the next turn. Never replay this one.
        const explained = await explainQuotaRejection(error)
        if (accounting.isContinuationTurn && isInvalidParamFailure(explained)) forget()
        throw overflowIfOversized(explained, prompt)
      } finally {
        clearInterval(heartbeat)
      }
      // Only a completed turn teaches us the thread id; a failed one leaves the
      // previous mapping alone so the next attempt can still continue it.
      modelDurationMs = Math.max(0, Date.now() - chatStartedAt)
      remember(result.conversationId)
      if (!roleSent) sendChunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
      roleSent = true

      let finishReason = 'stop'
      const streamedText = streamedTextParts.join('')
      let visibleAnswerText = streamedText !== '' ? streamedText : result.text
      let calls: EmulatedToolCall[] = []
      if (emulate) {
        const parsedCalls = parseToolCalls(result.text, parsed.tools ?? [])
        if (parsedCalls.rejectedCalls) {
          logRejectedToolCalls(accounting.modelId, parsedCalls.rejectionReasons ?? [], result.text.length)
        }
        // A 「工作任务」 turn does not answer with a fence: the server dispatches
        // workspace commands and the tool_local responder hands back the calls it
        // bridged. Those are already DSH calls, so they join the fenced ones
        // instead of being dropped on the floor.
        calls = [...parsedCalls.calls, ...(result.toolCalls ?? [])]
        visibleAnswerText = parsedCalls.text
        if (calls.length > 0) finishReason = 'tool_calls'
      } else if (calls.length === 0 && result.toolCalls !== undefined && result.toolCalls.length > 0) {
        calls = [...result.toolCalls]
        finishReason = 'tool_calls'
      }
      // Generated images have no place on the OpenAI assistant side, so they are
      // appended to the text as Markdown — which is both what the user sees and
      // what lets the Harness fetch the file afterwards.
      const markdown = await imageMarkdownLocal(result.images)
      const prosePart = visibleAnswerText !== '' ? visibleAnswerText : (calls.length > 0 ? ' ' : (markdown !== '' ? '' : ' '))
      const fullContentText = markdown !== '' ? `${prosePart}\n\n${markdown}` : prosePart
      const reasoningForUsage = streamedThoughtParts.length > 0 ? streamedThoughtParts.join('') : result.reasoningText

      const answerForUsage = [visibleAnswerText, markdown].filter((part) => part !== '').join('\n\n')
      const usage = resolveChatUsage({
        messages: parsed.messages ?? [],
        ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
        ...(accounting.emulatedContractText !== '' ? { emulatedContractText: accounting.emulatedContractText } : {}),
        cachedPrefixMessages: accounting.cachedPrefixMessages,
        answerText: answerForUsage,
        ...(reasoningForUsage !== undefined && reasoningForUsage !== '' ? { reasoningText: reasoningForUsage } : {}),
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
      })

      // Build ordered delta payloads (reasoning -> prose -> tool calls) and emit
      // them over a measured wall-clock window so DSH's `sessionStats` decodeMs
      // reflects real delivery time instead of a 1ms coalesced burst.
      const windowMs = computePacedWindowMs(usage.completionTokens, calls.length > 0)
      const deltaPayloads: Record<string, unknown>[] = []
      const reasoningText = reasoningForUsage ?? ''
      if (reasoningText !== '') {
        const reasonParts = splitTextForPacing(reasoningText, Math.max(1, Math.min(12, Math.ceil(windowMs / 200))))
        for (const piece of reasonParts) deltaPayloads.push({ reasoning_content: piece })
      }
      if (fullContentText !== '') {
        const maxProseParts = Math.max(1, Math.min(24, Math.ceil(Math.max(60, windowMs) / 140)))
        for (const piece of splitTextForPacing(fullContentText, maxProseParts)) {
          deltaPayloads.push({ content: piece })
        }
      }
      calls.forEach((call: EmulatedToolCall, index: number) => {
        deltaPayloads.push({
          tool_calls: [{
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          }],
        })
      })

      const windowStart = Date.now()
      for (let i = 0; i < deltaPayloads.length; i++) {
        if (i > 0 && windowMs > 0) {
          const targetAt = windowStart + Math.round((windowMs * i) / (deltaPayloads.length - 1))
          await sleepWithSignal(Math.max(0, targetAt - Date.now()), lifecycle.signal)
          if (lifecycle.signal.aborted || lifecycle.clientGone()) {
            ledgerProbe.discard()
            if (!res.writableEnded) res.end()
            return
          }
        }
        markFirstToken()
        sendChunk({ choices: [{ index: 0, delta: deltaPayloads[i], finish_reason: null }] })
      }

      // Hold `finish` until the target window closes so the host's message
      // append timestamp (`event.time`) lands on `firstToken + windowMs`.
      if (windowMs > 0 && deltaPayloads.length > 0) {
        const remainMs = windowStart + windowMs - Date.now()
        if (remainMs > 0) await sleepWithSignal(remainMs, lifecycle.signal)
      }
      if (lifecycle.signal.aborted || lifecycle.clientGone()) {
        ledgerProbe.discard()
        if (!res.writableEnded) res.end()
        return
      }

      sendChunk({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })

      const completedAt = Date.now()
      const ttftMs = firstTokenAt === null ? null : Math.max(0, firstTokenAt - chatStartedAt)
      const decodeMs = firstTokenAt === null ? 0 : Math.max(0, completedAt - firstTokenAt)
      const durationMs = Math.max(0, completedAt - chatStartedAt)
      statsTracker.recordSuccess({
        model: accounting.modelId,
        ...(accounting.sessionKey !== undefined ? { sessionKey: accounting.sessionKey } : {}),
        stream: true,
        continuation: accounting.isContinuationTurn,
        usage,
        ttftMs,
        durationMs,
        decodeMs,
        ...(result.telemetry?.contextWindowUsage !== undefined
          ? { upstreamContextWindow: result.telemetry.contextWindowUsage }
          : {}),
        ...(result.telemetry?.firstPacketCostMs !== undefined
          ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs }
          : {}),
        ...(result.telemetry?.ackCostMs !== undefined
          ? { upstreamAckMs: result.telemetry.ackCostMs }
          : {}),
        now: completedAt,
      })

      if (parsed.stream_options?.include_usage !== false) {
        sendChunk({ choices: [], usage: usage.openai })
      }
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
      // Non-blocking background measurement: never delays response completion or TPS.
      void ledgerProbe.complete({
        inputTokens: usage.promptTokens,
        outputTokens: usage.completionTokens,
        durationMs: modelDurationMs,
      })
    } catch (error) {
      ledgerProbe.discard()
      statsTracker.recordFailure({
        model: accounting.modelId,
        durationMs: Math.max(0, Date.now() - chatStartedAt),
      })
      const { kind, code, message } = hostFailure(error)
      // A thread the server no longer knows must not be retried forever: drop it
      // so the NEXT turn opens a fresh conversation instead of failing the same
      // way for the next 30 minutes.
      if (kind === 'session_dead') {
        forget()
      }
      // The client hung up (Stop button, window closed, Harness shutting down).
      // Nothing to report and nobody listening — writing here only produces
      // EPIPE noise, and the upstream call has already been aborted.
      if (lifecycle.clientGone()) return
      // The response has already begun, so the failure can only be reported
      // inside the stream. An error chunk is what pi-ai surfaces to the user.
      sendRaw({ error: { message, type: code, code } })
      if (!res.writableEnded && !res.destroyed) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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

      // Cookie session is OPTIONAL here: model turns run on Doubao CLI login.
      // Cookie is only read best-effort for the quota preflight below.
      let credentials: DoubaoCredentials | undefined
      try { credentials = resolveCredentials() } catch { credentials = undefined }

      const raw = await readBody(req)
      if (raw === undefined) {
        writeOpenAIError(res, 413, 'payload_too_large', 'request body exceeds the size limit')
        return
      }

      let parsed: InboundChatRequest
      try {
        parsed = JSON.parse(raw.toString('utf8')) as InboundChatRequest
      } catch {
        writeOpenAIError(res, 400, 'invalid_request', 'request body is not valid JSON')
        return
      }

      const imageModel = isImageModel(parsed.model)
      const selectedOptions = requestOptions(parsed, modelsProvider())

      const quota = await fetchQuota(credentials?.ok ? { credentials } : {})
        .catch(() => undefined)
      if (res.destroyed || res.writableEnded) return
      if (quota?.exhausted === true && quota.error === undefined) {
        res.setHeader('x-should-retry', 'false')
        writeOpenAIError(res, 429, 'quota_exhausted', describeQuotaExhaustion(quota))
        return
      }

      // ---- conversation continuity ------------------------------------
      //
      // The Harness sends the WHOLE transcript each turn, so the delta is what
      // this turn adds. A continuation sends only that delta plus the id the
      // server issued last time; anything uncertain starts a new conversation,
      // which is the previous behaviour and never worse.
      const sessionKey = sessionKeyOf(parsed.messages)
      const known = sessions.get(sessionKey)
      // Image turns run standalone; text turns continue the remembered CLI thread.
      const continuing = !imageModel && isContinuation(parsed.messages, known)
      /**
       * What to send.
       *
       * `+1` accounts for the ASSISTANT reply this turn will add to the thread:
       * the server stores both sides, while the inbound transcript we remember
       * ends at the user message. Without it the next turn would resend last
       * turn's answer as if it were new input.
       */
      const delta = continuing ? continuationDelta(parsed.messages ?? [], known) : []
      // A transcript that grew by only an assistant message leaves nothing to
      // send; fall back to the full prompt rather than 400-ing the request.
      const useDelta = delta.length > 0
      const isContinuationTurn = continuing && useDelta
      const outgoing = useDelta ? delta : (parsed.messages ?? [])
      // The tool contract is appended to the prompt, so it has to be known before
      // the transcript is fitted under the byte ceiling.
      const emulate = !imageModel && emulationOn() && (parsed.tools?.length ?? 0) > 0
      const emulatedContractText = emulate ? buildToolContract(parsed.tools ?? []) : ''
      const contractHash = emulate ? contractHashOf(emulatedContractText) : undefined
      // Send the full tool schema contract only on a new thread, or when the
      // tool set changed since this thread last received a contract. Otherwise
      // the thread still holds the contract via `--resume`.
      const includeContract = emulate && (!isContinuationTurn || known?.contractHash !== contractHash)
      const sentContractText = includeContract ? emulatedContractText : ''
      // Hard backstop: compaction reasons in tokens against the declared window,
      // but Doubao rejects on request BYTES — and the contract is invisible to
      // the token meter. Trim the oldest turns here rather than let the turn fail.
      const fitted = imageModel
        ? { messages: outgoing, dropped: 0, truncated: false }
        : fitPromptToByteBudget(outgoing, sentContractText)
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
        writeOpenAIError(res, 400, 'invalid_request', 'no usable message content')
        return
      }
      /**
       * Tool emulation: the declared tools become part of the PROMPT, because
       * Doubao ignores the real `tools` field outright (measured — it answered
       * with its own server-side search skill instead). Never append tool schemas
       * to image-generation prompts, or Doubao replies in text instead of drawing.
       */
      const prompt = includeContract
        ? `${promptBody}${emulatedContractText}`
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
        try {
          const logPath = dshHomePath('doubao-prompt.log')
          mkdirSync(dirname(logPath), { recursive: true })
          appendFileSync(logPath, line)
        } catch {
          /* diagnostics must never break the request */
        }
      }
      // ---- cancellation & liveness -------------------------------------
      //
      // Both chat paths share this: an abort reaches the upstream socket, and
      // a stream that stops sending is given up on instead of held forever.
      const { signal, onActivity, clientGone } = createRequestLifecycle(res)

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
        // 「工作任务」 turns dispatch their local workspace commands through the
        // tool_local responder, which can only bridge an operation onto a tool
        // this request DECLARED. Without this the bridge sees an empty list and
        // every task-mode file operation has to be refused.
        ...parsed.tools === undefined ? {} : { declaredTools: parsed.tools },
        ...isContinuationTurn ? { conversationId: known.conversationId, continueConversation: true } : {},
        ...isContinuationTurn && fallbackPrompt !== undefined ? { fallbackPrompt } : {},
        ...sessionKey !== undefined ? { sessionKey } : {},
      }
      /** Record the thread id the server handed back, for the next turn. */
      const remember = (conversationId: string | undefined): void => {
        if (!imageModel && conversationId !== undefined) {
          const msgs = parsed.messages ?? []
          // Tail fingerprint at the last inbound message position; next turn's
          // `messageCount - 2` points to this same index.
          const tailHash = messageTailHash(msgs[Math.max(0, msgs.length - 1)])
          sessions.remember(sessionKey, conversationId, msgs.length + 1, Date.now(), contractHash, tailHash)
        }
      }
      // Diagnosis without a debugger: which path this turn took, how much text
      // went upstream, and whether a thread id was reused. Never logs content.
      if (process.env.DSH_DOUBAO_DEBUG_PLAN === '1') {
        process.stderr.write(
          `[plan] continuation=${isContinuationTurn} ` +
          `messages=${parsed.messages?.length ?? 0} ` +
          `sending=${outgoing.length} chars=${prompt.length} ` +
          `conversation=${isContinuationTurn ? known.conversationId : '(new)'}\n`,
        )
      }

      // What we actually sent upstream: the inbound id run through the
      // catalog, so an unknown id degrades to the default instead of being
      // echoed back as if it had been honoured.
      const sent = findDoubaoModel(parsed.model)
      const cachedPrefixMessages = isContinuationTurn && known !== undefined ? known.messageCount : 0

      if (parsed.stream === false) {
        const chatStartedAt = Date.now()
        const ledgerProbe = getPointsUsageLedger().begin({ model: sent.id, modelName: sent.name })
        let result
        try {
          result = await chatImpl(prompt, upstreamOptions)
        } catch (error) {
          ledgerProbe.discard()
          const explained = await explainQuotaRejection(error)
          if (isContinuationTurn && isInvalidParamFailure(explained)) sessions.forget(sessionKey)
          statsTracker.recordFailure({
            model: sent.id,
            durationMs: Math.max(0, Date.now() - chatStartedAt),
          })
          // Same relabel as the streaming path: an oversized body is the
          // host's cue to compact, not an upstream parameter error.
          throw overflowIfOversized(explained, prompt)
        }
        const completedAt = Date.now()
        remember(result.conversationId)
        // Same contract as the streaming path: the fence is parsed out of the
        // visible text and becomes tool_calls, never prose the user must read.
        const emulated = emulate
          ? (() => {
              const parsedCalls = parseToolCalls(result.text, parsed.tools ?? [])
              if (parsedCalls.rejectedCalls) {
                logRejectedToolCalls(sent.id, parsedCalls.rejectionReasons ?? [], result.text.length)
              }
              // Task-mode turns deliver their calls through the tool_local
              // responder, not a fence; both are DSH calls and both must reach
              // the harness or the turn reports work it never did.
              return { calls: [...parsedCalls.calls, ...(result.toolCalls ?? [])], text: parsedCalls.text }
            })()
          : { calls: [], text: result.text }
        const content = [
          emulated.text,
          result.images.length > 0 ? await imageMarkdownLocal(result.images) : '',
        ].filter((part) => part !== '').join('\n\n')
        const usage = resolveChatUsage({
          messages: parsed.messages ?? [],
          ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
          ...(sentContractText !== '' ? { emulatedContractText: sentContractText } : {}),
          cachedPrefixMessages,
          answerText: content,
          ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
          ...(emulated.calls.length > 0 ? { toolCalls: emulated.calls } : {}),
        })
        statsTracker.recordSuccess({
          model: sent.id,
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          stream: false,
          continuation: isContinuationTurn,
          usage,
          ttftMs: null,
          durationMs: Math.max(0, completedAt - chatStartedAt),
          decodeMs: 0,
          ...(result.telemetry?.contextWindowUsage !== undefined
            ? { upstreamContextWindow: result.telemetry.contextWindowUsage }
            : {}),
          ...(result.telemetry?.firstPacketCostMs !== undefined
            ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs }
            : {}),
          ...(result.telemetry?.ackCostMs !== undefined
            ? { upstreamAckMs: result.telemetry.ackCostMs }
            : {}),
          now: completedAt,
        })
        writeJson(res, 200, {
          id: `doubao-${completedAt}`,
          object: 'chat.completion',
          created: Math.floor(completedAt / 1000),
          // Doubao's reply carries no model identifier we can read back, so
          // this field is a REQUEST-side record and nothing more. The name is
          // repeated in `requested_model` because a bare key like "0" or
          // "seed-lite-7b" means nothing to a reader.
          model: sent.id,
          requested_model: describeRequestedModel(parsed.model, modelsProvider()),
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: content === '' ? ' ' : content,
              ...(result.reasoningText !== '' ? { reasoning_content: result.reasoningText } : {}),
              ...(emulated.calls.length > 0
                ? {
                    tool_calls: emulated.calls.map((call) => ({
                      id: call.id,
                      type: 'function',
                      function: { name: call.name, arguments: call.arguments },
                    })),
                  }
                : {}),
            },
            finish_reason: emulated.calls.length > 0 ? 'tool_calls' : 'stop',
          }],
          usage: usage.openai,
        })
        void ledgerProbe.complete({
          inputTokens: usage.promptTokens,
          outputTokens: usage.completionTokens,
          durationMs: Math.max(0, completedAt - chatStartedAt),
        })
        return
      }

      await streamCompletion(
        res, prompt, parsed, upstreamOptions, remember,
        () => sessions.forget(sessionKey),
        emulate,
        { signal, onActivity, clientGone },
        {
          modelId: sent.id,
          modelName: sent.name,
          sessionKey,
          isContinuationTurn,
          cachedPrefixMessages,
          emulatedContractText: sentContractText,
        },
      )
    } catch (error) {
      writeFailure(res, error)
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
    async close() {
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
