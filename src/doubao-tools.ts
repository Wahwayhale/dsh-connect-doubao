/**
 * Prompt-level tool calling for a provider that has no tool channel.
 *
 * WHY THIS EXISTS. Doubao's `/chat/completion` silently ignores an OpenAI-style
 * `tools` array — measured 2026-10-22: the request succeeded, the model used its
 * OWN server-side skills (a 「正在搜索」 block appeared) and never once referenced
 * the functions we declared. A bogus `model_item_key` is accepted the same way,
 * so this is not validation we can trigger: the field simply is not read.
 *
 * So the tools are carried in the only channel that IS read — the prompt text —
 * and the model's answer is parsed back into standard `tool_calls`. This is a
 * simulation, not a native tool channel. Parsed calls are restricted to tools
 * declared by the current DSH request; the Harness remains responsible for
 * workspace permissions and actual execution.
 *
 * WHAT WAS MEASURED (2026-11-02, scripts/tool-emul-probe.mjs):
 *   9 tool calls across 5 task rounds · 0 malformed JSON · 1 duplicate call
 *   5/5 rounds converged · ~11.5s per round
 * The failure mode is repetition (there is no native stop token), not
 * malformation — hence {@link dedupeCalls} and the caller's step budget.
 *
 * @module dsh-connect-doubao/tools
 */

import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One inbound OpenAI tool definition, as pi-ai sends it. */
export interface InboundTool {
  type?: string
  function?: {
    name?: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

/** A tool call the model asked for. */
export interface EmulatedToolCall {
  id: string
  name: string
  /** JSON string, because that is the OpenAI wire shape. */
  arguments: string
}

/** The fence the model is told to use, and that we parse back. */
export const TOOL_FENCE_LANGUAGE = 'doubao-tool'

/** PTC is a wire shape, not a keyword in a prompt or in a tool description. */
export function isPtcToolSet(tools: readonly InboundTool[] | undefined): boolean {
  return tools?.length === 1 && tools[0]?.type === 'function' && tools[0].function?.name === 'run_code'
}

/** Extra request context for guarding against redundant staged-image loops. */
export interface ParseToolCallsOptions {
  /** Local upload dir where inbound/tool images are staged for CLI's `Read`. */
  stagedImageDir?: string
  /** DSH `Normalized copy` paths already carried inline and staged this turn. */
  stagedAttachmentPaths?: readonly string[]
}

const STAGED_IMAGE_LOOP_TOOLS = new Set(['read_image', 'read_media'])
const STAGED_IMAGE_FILENAME_RE = /^[0-9a-f]{24}\.(?:png|jpg|webp|gif)$/i

function collectStringValues(value: unknown, out: string[], depth = 0): void {
  if (depth > 10 || out.length >= 64) return
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out, depth + 1)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) collectStringValues(child, out, depth + 1)
  }
}

function findStagedImageLoopError(
  toolName: string,
  args: Record<string, unknown>,
  options?: ParseToolCallsOptions,
): string | undefined {
  if (!STAGED_IMAGE_LOOP_TOOLS.has(toolName.toLowerCase())) return undefined
  const dir = options?.stagedImageDir
  const attached = options?.stagedAttachmentPaths
  if (!dir && (!attached || attached.length === 0)) return undefined

  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
  const stagedRoot = dir ? resolve(dir) : undefined
  const stagedRootNorm = stagedRoot ? norm(stagedRoot) : undefined
  const stagedPrefix = stagedRootNorm
    ? (stagedRootNorm.endsWith(sep) ? stagedRootNorm : stagedRootNorm + sep)
    : undefined
  const stagedParent = stagedRoot ? dirname(stagedRoot) : undefined
  const attachedSet = new Set((attached ?? []).map((p) => norm(resolve(p))))

  const isInsideStaged = (candidatePath: string): boolean => {
    if (!stagedRootNorm || !stagedPrefix) return false
    const t = norm(candidatePath)
    return t === stagedRootNorm || t.startsWith(stagedPrefix)
  }

  const values: string[] = []
  collectStringValues(args, values)
  for (const raw of values) {
    let candidate = raw.trim()
    if (candidate === '' || candidate.length > 2048) continue
    if (/^file:\/\//i.test(candidate)) {
      try {
        candidate = fileURLToPath(candidate)
      } catch {
        continue
      }
    }
    const isAbs = isAbsolute(candidate)
    if (isAbs) {
      const resolved = resolve(candidate)
      if (isInsideStaged(resolved) || attachedSet.has(norm(resolved))) {
        return `工具 "${toolName}" 不可用于已暂存的图片附件，请直接调用你（豆包 CLI）自带的 Read 工具读取已列出的暂存文件，不要输出 doubao-tool 围栏`
      }
    } else if (stagedParent !== undefined) {
      if (
        isInsideStaged(resolve(stagedParent, candidate))
        || (candidate === basename(candidate) && STAGED_IMAGE_FILENAME_RE.test(candidate))
      ) {
        return `工具 "${toolName}" 不可用于已暂存的图片附件，请直接调用你（豆包 CLI）自带的 Read 工具读取已列出的暂存文件，不要输出 doubao-tool 围栏`
      }
    }
  }
  return undefined
}

/** Also sent on warm turns: the SDK and the full schema are already in the thread. */
export const PTC_TOOL_NOTE = [
  '', '',
  '【DSH PTC】唯一的外层工具是 run_code，由外部 DSH 执行，不是豆包 CLI 或 ACP 的原生函数。严禁通过原生 function calling / tool_calls 直接调用 run_code（否则云端会反复报错 Function(run_code) not found 并空耗几十秒），也不要用本地工具代替。',
  '需要操作时，直接在正文中以纯文本输出一个 ```doubao-tool 围栏，内含一个严格 JSON 对象。arguments 必须包含简短的 description 和字符串 code。格式示例（不要照抄执行）：',
  '```' + TOOL_FENCE_LANGUAGE,
  JSON.stringify({ name: 'run_code', arguments: { description: '计算并显示两个数的和', code: 'inspect(1 + 1)' } }),
  '```',
  '按系统提示中的 DSH SDK 和运行时声明编写 code。TypeScript 中用 await tools.name(args) 调用已声明的子工具，用 inspect(...) 输出结果；不要把子工具当成外层函数，也不要递归调用 run_code。',
  '围栏结束后立即停止，等待 [tool result]。根据实际结果继续或回答，不要重复已执行的操作，未收到成功结果不得声称已完成。',
].join('\n')

interface MatchedFence {
  start: number
  end: number
  body: string
}

const TOOL_FENCE_OPEN_RE = new RegExp(
  `(?<!\`)\\\`\\\`\\\`[ \\t]*${TOOL_FENCE_LANGUAGE}(?:[ \\t]*\\r?\\n|[ \\t]*(?=[{\\[]))`,
  'i',
)

const JSON_FENCE_OPEN_RE = /(?<!`)```[ \t]*json(?:[ \t]*\r?\n|[ \t]*(?=[{\[]))/i

/**
 * Recovery for a common model slip: it writes the `doubao-tool` language tag
 * and the JSON payload but omits the opening triple backticks, e.g.
 *
 *     doubao-tool
 *     {"name":"apply_patch","arguments":{...}}
 *     ```
 *
 * Only a marker at the start of its own line counts, and `parseToolCalls`
 * skips lines inside outer Markdown fenced code blocks (` ``` `, ` ```` `,
 * `~~~`) so prose mentions and Markdown examples are never mistaken for calls.
 */
function findBareToolOpen(
  text: string,
  from = 0,
  respectMarkdownFences = true,
): { start: number; bodyStart: number } | null {
  let openFence: { char: '`' | '~'; len: number } | null = null
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEndWithCr = nl < 0 ? text.length : nl
    const lineEnd = lineEndWithCr > pos && text[lineEndWithCr - 1] === '\r'
      ? lineEndWithCr - 1
      : lineEndWithCr
    const line = text.slice(pos, lineEnd)
    const nextPos = nl < 0 ? text.length : nl + 1

    if (respectMarkdownFences) {
      if (openFence !== null) {
        const closeRe = openFence.char === '`' ? /^[ \t]*(`{3,})[ \t]*$/ : /^[ \t]*(~{3,})[ \t]*$/
        const closeMatch = closeRe.exec(line)
        if (closeMatch !== null && closeMatch[1]!.length >= openFence.len) {
          openFence = null
        }
        pos = nextPos
        continue
      }
      const tickOpen = /^[ \t]*(`{3,})([^`]*)$/.exec(line)
      if (tickOpen !== null) {
        openFence = { char: '`', len: tickOpen[1]!.length }
        pos = nextPos
        continue
      }
      const tildeOpen = /^[ \t]*(~{3,}).*$/.exec(line)
      if (tildeOpen !== null) {
        openFence = { char: '~', len: tildeOpen[1]!.length }
        pos = nextPos
        continue
      }
      // Also track an inline-glued code fence opener (`前文。```json`) so its
      // standalone closing ` ``` ` line is not mistaken for a new fence opener.
      const inlineTicks = line.match(/`{3,}/g)
      if (inlineTicks !== null && inlineTicks.length === 1) {
        const glued = /(?<!`)(`{3,})[ \t]*[a-z0-9_.+-]*[ \t]*$/i.exec(line)
        if (glued !== null) {
          openFence = { char: '`', len: glued[1]!.length }
          pos = nextPos
          continue
        }
      }
    }

    if (pos >= from && nl >= 0 && /^[ \t]*doubao-tool[ \t]*$/i.test(line)) {
      let bodyStart = nextPos
      while (bodyStart < text.length && (text[bodyStart] === ' ' || text[bodyStart] === '\t')) {
        bodyStart++
      }
      const first = text[bodyStart]
      if (first === '{' || first === '[') {
        return { start: pos, bodyStart }
      }
    }
    pos = nextPos
  }
  return null
}

/** End index (exclusive) of the first JSON object/array starting at `from`, or -1. */
function findJsonValueEnd(text: string, from: number): number {
  const first = text[from]
  if (first !== '{' && first !== '[') return -1
  let depth = 0
  let quote = ''
  let escaped = false
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!
    if (quote !== '') {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') {
      depth--
      if (depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

function findNextBareToolFence(text: string): MatchedFence | null {
  let searchFrom = 0
  for (;;) {
    const open = findBareToolOpen(text, searchFrom, true)
    if (open === null) return null
    const jsonEnd = findJsonValueEnd(text, open.bodyStart)
    if (jsonEnd < 0) {
      const closeStart = findClosingFence(text, open.bodyStart)
      if (closeStart < 0) {
        searchFrom = open.bodyStart
        continue
      }
      return { start: open.start, end: closeStart + 3, body: text.slice(open.bodyStart, closeStart) }
    }
    let end = jsonEnd
    // Only consume an immediately following standalone closing fence (` ``` `
    // at end-of-line/EOF), never an opening fence for a subsequent code block
    // like ` ```ts ` or ` ```json ` or a next-paragraph untagged fence.
    const closeMatch = /^([ \t]*(?:\r?\n[ \t]*)?```)[ \t]*(?=\r?\n|$)/.exec(text.slice(jsonEnd))
    if (closeMatch !== null) end = jsonEnd + closeMatch[1]!.length
    return { start: open.start, end, body: text.slice(open.bodyStart, jsonEnd) }
  }
}

function findClosingFence(text: string, from: number): number {
  let inString = false
  let escaped = false
  let sawRawNewlineInString = false
  let atLineStart = true
  let lastNonWs = ''
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') {
      if (inString) sawRawNewlineInString = true
      inString = false
      escaped = false
      atLineStart = true
      continue
    }
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      atLineStart = false
      lastNonWs = ch
      continue
    }
    if (
      ch === '`'
      && text[i + 1] === '`'
      && text[i + 2] === '`'
      && (i === 0 || text[i - 1] !== '`')
      && text[i + 3] !== '`'
    ) {
      // When a broken JSON string previously spilled across a raw newline, ignore
      // embedded triple-backtick openers like ```js / ```ts inside code payloads.
      if (!sawRawNewlineInString) return i
      const after = text[i + 3]
      const cleanAfter = after === undefined || after === '\n' || after === '\r' || after === ' ' || after === '\t'
      const afterJsonClose = lastNonWs === '}' || lastNonWs === ']'
      if ((atLineStart || afterJsonClose) && cleanAfter) return i
    }
    if (ch !== undefined && ch !== ' ' && ch !== '\t') {
      atLineStart = false
      lastNonWs = ch
    }
  }
  return -1
}

function findNextFence(text: string, openRe: RegExp, searchFrom = 0): MatchedFence | null {
  const re = new RegExp(openRe.source, openRe.flags.includes('g') ? openRe.flags : `${openRe.flags}g`)
  re.lastIndex = searchFrom
  const match = re.exec(text)
  if (match === null) return null
  const start = match.index
  const bodyStart = start + match[0].length
  const closeStart = findClosingFence(text, bodyStart)
  if (closeStart === -1) return null
  return { start, end: closeStart + 3, body: text.slice(bodyStart, closeStart) }
}

function stripFenceSpan(text: string, start: number, end: number): string {
  const before = text.slice(0, start).replace(/[ \t]+$/, '')
  const after = text.slice(end).replace(/^[ \t]+/, '')
  if (before === '') return after.replace(/^\r?\n/, '')
  if (after === '') return before
  if (before.endsWith('\n')) return before + after.replace(/^\r?\n/, '')
  if (/^\r?\n/.test(after)) return before + after
  return `${before}\n${after}`
}

/**
 * A JSON close can also start a TOOL_FENCE_OPEN_RE match. Track only the
 * language and optional CR across chunks, skipping horizontal padding.
 * On a terminator or mismatch, let the full parser decide which it was.
 */
function advanceToolTag(suffix: string, matched = 0): number | undefined {
  for (const ch of suffix) {
    const complete = matched === TOOL_FENCE_LANGUAGE.length
    if ((matched === 0 || complete) && (ch === ' ' || ch === '\t')) continue
    const expected = complete ? '\r' : TOOL_FENCE_LANGUAGE[matched]
    if (ch.toLowerCase() !== expected) return undefined
    matched++
  }
  return matched
}

/** A partial opening marker may be split anywhere, including inside its language. */
function incompleteFenceStart(text: string): number {
  let start = text.length
  if (text.endsWith('`') && !text.endsWith('```')) {
    // One or two trailing ticks could still start a fence.
    start -= text.endsWith('``') ? 2 : 1
  } else {
    const ticks = text.lastIndexOf('```')
    if (ticks < 0 || text[ticks - 1] === '`') return start
    const suffix = text.slice(ticks + 3).trimStart().toLowerCase()
    const tag = suffix.trimEnd()
    // A removed span can turn a trailing CR + spaces into CRLF.
    if (![TOOL_FENCE_LANGUAGE, 'json'].some(name => tag === suffix ? name.startsWith(tag) : name === tag)) return start
    start = ticks
  }
  // Stripping a nested fence introduces a newline. Even its very first
  // backtick must keep any adjacent, otherwise complete language tags pending.
  while (start >= 3) {
    const previous = text.lastIndexOf('```', start - 3)
    if (previous < 0 || text[previous - 1] === '`') break
    const tag = text.slice(previous + 3, start).trim().toLowerCase()
    if (tag !== TOOL_FENCE_LANGUAGE && tag !== 'json') break
    start = previous
  }
  return start
}

/**
 * A bare marker may be split across stream chunks. Hold any trailing line that
 * could still turn into `doubao-tool` + newline + `{`/`[` (including the blank
 * next line while the payload has not arrived yet); release ordinary prose.
 */
function incompleteBareToolStart(text: string): number {
  const lineStart = text.lastIndexOf('\n') + 1
  const tail = text.slice(lineStart)
  const trimmedTail = tail.replace(/^[ \t]+/, '')
  if (trimmedTail === '') {
    if (lineStart > 0) {
      let prevEnd = lineStart - 1
      if (prevEnd > 0 && text[prevEnd - 1] === '\r') prevEnd--
      const prevStart = prevEnd > 0 ? text.lastIndexOf('\n', prevEnd - 1) + 1 : 0
      const prev = text.slice(prevStart, prevEnd).replace(/^[ \t]+/, '')
      if (/^doubao-tool[ \t]*$/i.test(prev)) return prevStart
    }
    return -1
  }
  // Hold trailing `\r` as well so CRLF chunks split between `\r` and `\n`
  // never flush the marker or following tool payload before `\n` arrives.
  if (
    'doubao-tool'.startsWith(trimmedTail.toLowerCase())
    || /^doubao-tool[ \t]*\r?$/i.test(trimmedTail)
  ) {
    return lineStart
  }
  return -1
}

/**
 * Emit only irrevocable prose. Retain a possible opener and the whitespace
 * a later stripFenceSpan/trim could remove. Never execute or assign IDs here:
 * parseToolCalls remains the authority on the complete reply, including JSON
 * fallback precedence, rejection diagnostics and deduplication.
 */
export function createToolProseFilter(tools: readonly InboundTool[]): (piece: string) => string {
  let previous = '' // context for stripFenceSpan and backtick lookbehind; never emitted
  let pending = ''
  let inFence = false
  let jsonCloseTag: number | undefined
  let deferred = false
  return piece => {
    if (!piece || deferred) return ''
    if (jsonCloseTag !== undefined) jsonCloseTag = advanceToolTag(piece, jsonCloseTag)
    if (jsonCloseTag !== undefined || (inFence && !piece.includes('`') && !pending.endsWith('```'))) {
      // Don't rescan the body on every token of a split tag or open fence.
      pending += piece
      return ''
    }
    let text = previous + pending + piece
    inFence = false
    let end: number
    let cursor = 0
    for (;;) {
      if (!previous) text = text.trimStart()
      const rest = text.slice(cursor)
      const explicit = TOOL_FENCE_OPEN_RE.exec(rest)
      const json = JSON_FENCE_OPEN_RE.exec(rest)
      // Stay conservative on the sliding window: hold any line-start bare
      // marker even if an already-emitted opener wrapped it in Markdown, and
      // let parseToolCalls + reconcileText decide on the complete reply.
      const bare = findBareToolOpen(rest, 0, false)
      let open: { kind: 'explicit' | 'json' | 'bare'; index: number; length: number } | undefined
      if (explicit) open = { kind: 'explicit', index: explicit.index, length: explicit[0].length }
      if (json && (!open || json.index < open.index)) {
        open = { kind: 'json', index: json.index, length: json[0].length }
      }
      if (bare && (!open || bare.start < open.index)) {
        open = { kind: 'bare', index: bare.start, length: bare.bodyStart - bare.start }
      }
      if (!open) {
        const fenceStart = incompleteFenceStart(rest)
        // A trailing prefix like "do" is only a possible bare marker when it
        // starts a line; mid-line continuations (e.g. after a four-tick
        // example) must stay live prose.
        const bareStart = (previous === '' || previous === '\n' || rest.includes('\n'))
          ? incompleteBareToolStart(rest)
          : -1
        end = cursor + (bareStart >= 0 && bareStart < fenceStart ? bareStart : fenceStart)
        break
      }
      const start = cursor + open.index
      const body = start + open.length
      if (open.kind === 'bare') {
        // parseToolCalls is the authority: keep everything from the bare marker
        // pending until the complete reply is known. If it really was prose,
        // the final reconcile pass releases it at finish.
        deferred = true
        end = incompleteFenceStart(text.slice(0, start))
        break
      }
      const close = findClosingFence(text, body)
      // Keep the whole JSON pending until its apparent close is unambiguous.
      const after = close < 0 ? undefined : text.slice(close + 3)
      if (open.kind === 'json' && after !== undefined) jsonCloseTag = advanceToolTag(after)
      if (jsonCloseTag !== undefined || !after?.trim()) {
        inFence = close < 0
        // Removing an inner fence can turn the preceding language marker
        // into a valid opener. Keep that prefix until the join is known.
        end = incompleteFenceStart(text.slice(0, start))
        break
      }
      if (open.kind === 'json') {
        // A later explicit call changes whether a JSON call is prose. Defer
        // just this ambiguous suffix, not the prose which preceded it.
        const raw = text.slice(body, close)
        // Nested delimiters, or a closing delimiter shared with a tool,
        // can change meaning when the explicit pass removes another span.
        const ambiguous = raw.includes('```') || explicit?.index === close - cursor
        const parsed = ambiguous ? undefined : parseCallJsonList(raw.trim(), true, tools)
        if (!parsed || parsed.calls.length || parsed.rejected) {
          deferred = true
          end = incompleteFenceStart(text.slice(0, start))
          break
        }
        cursor = close // an ordinary JSON example; its closing ticks may start another fence
        continue
      }
      text = stripFenceSpan(text, start, close + 3)
    }
    const safe = text.slice(0, end).trimEnd()
    const delta = safe.slice(previous.length)
    // A run already released can only contain four or more ticks. A
    // single tick of lookbehind could join two new ticks into a fake opener.
    previous = safe.endsWith('`') ? '````' : safe.slice(-1)
    pending = deferred ? '' : text.slice(safe.length)
    return delta
  }
}

/**
 * Render the tool contract appended to the prompt.
 *
 * MEASURED, and the reason this reads like a rulebook rather than a suggestion
 * (2026-11-02, same task, same model, only the wording changed):
 *
 *   polite wording  → 0/2 tool calls, and the model answered 「已完成修改：…」
 *                     while touching nothing. That is the worst outcome
 *                     available: the user believes the file changed.
 *   hard wording    → 2/2 tool calls (read first, then edit).
 *
 * So the rules forbid the failure modes explicitly instead of implying them:
 * "never claim completion without a [tool result]", "do not paste code for the
 * user to apply themselves", and "your first reply must be a call". A simulation
 * has no protocol to fall back on — the prompt is the only enforcement there is,
 * and a soft prompt measurably produces the hallucination.
 */
/** Threshold above which standard tool contracts use compact parameter notation to cut first-turn prefill latency. */
const COMPACT_CONTRACT_TOOL_THRESHOLD = 12

function trimContractText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return clean.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

function compactSchemaProp(node: unknown, depth: number, keepDesc: boolean): unknown {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((item) => compactSchemaProp(item, depth + 1, false))
  const rec = node as Record<string, unknown>
  const keys = Object.keys(rec).filter((k) => k !== '$schema' && k !== 'additionalProperties' && k !== 'title')
  const rawDesc = typeof rec['description'] === 'string' ? trimContractText(rec['description'], 64) : ''
  const descObj = keepDesc && rawDesc !== '' ? { desc: rawDesc } : undefined

  if (Array.isArray(rec['enum']) && rec['enum'].length > 0
    && rec['enum'].every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
    const joined = rec['enum'].join('|')
    const base = rec['type'] === 'string' || rec['type'] === undefined ? joined : `${String(rec['type'])}(${joined})`
    return descObj ? { type: base, ...descObj } : base
  }
  const type = rec['type']
  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean') {
    const extra = keys.filter((k) => k !== 'type' && k !== 'description' && k !== 'default')
    if (extra.length === 0) return descObj ? { type, ...descObj } : type
  }
  if (type === 'array' && rec['items'] !== null && typeof rec['items'] === 'object') {
    const inner = compactSchemaProp(rec['items'], depth + 1, false)
    const extra = keys.filter((k) => k !== 'type' && k !== 'items' && k !== 'description' && k !== 'default')
    if (extra.length === 0) return descObj ? { items: inner, ...descObj } : [inner]
  }
  if (type === 'object' && rec['properties'] !== null && typeof rec['properties'] === 'object' && !Array.isArray(rec['properties'])) {
    const nestedReq = new Set(Array.isArray(rec['required']) ? rec['required'].filter((x): x is string => typeof x === 'string') : [])
    const obj: Record<string, unknown> = {}
    for (const [pk, pv] of Object.entries(rec['properties'] as Record<string, unknown>)) {
      obj[pk] = compactSchemaProp(pv, depth + 1, depth < 1 && nestedReq.has(pk))
    }
    if (nestedReq.size > 0) obj['$required'] = [...nestedReq]
    return obj
  }
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    if (k === 'description') {
      if (keepDesc && rawDesc !== '') out['desc'] = rawDesc
      continue
    }
    if (k === 'required' && Array.isArray(rec[k]) && (rec[k] as unknown[]).length === 0) continue
    out[k] = compactSchemaProp(rec[k], depth + 1, false)
  }
  return out
}

/**
 * Strip JSON Schema boilerplate (`$schema`, `additionalProperties`, `title`,
 * verbose nested prose) from tool parameters while preserving every property
 * name, type, enum, nested object/array shape and `required` list.
 *
 * Measured against a real 96-tool DSH session: shrinks the contract from ~90 KB
 * down to ~34 KB (~60% smaller) and cuts cold-turn prefill by ~15k tokens.
 */
export function compactToolParameters(parameters: Record<string, unknown>, compactMode: boolean): unknown {
  if (!compactMode) {
    const stripLight = (node: unknown, depth: number): unknown => {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map((item) => stripLight(item, depth + 1))
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === '$schema' || k === 'additionalProperties' || k === 'title') continue
        if (k === 'required' && Array.isArray(v) && v.length === 0) continue
        if (k === 'description' && typeof v === 'string') {
          const trimmed = trimContractText(v, depth <= 1 ? 160 : 100)
          if (trimmed !== '') out[k] = trimmed
          continue
        }
        out[k] = stripLight(v, depth + 1)
      }
      return out
    }
    return stripLight(parameters, 0)
  }
  const propsRaw = parameters['properties']
  if (propsRaw !== null && typeof propsRaw === 'object' && !Array.isArray(propsRaw)) {
    const reqList = Array.isArray(parameters['required'])
      ? parameters['required'].filter((x): x is string => typeof x === 'string')
      : []
    const reqSet = new Set(reqList)
    const props: Record<string, unknown> = {}
    for (const [pk, pv] of Object.entries(propsRaw as Record<string, unknown>)) {
      props[pk] = compactSchemaProp(pv, 1, reqSet.has(pk))
    }
    return reqList.length > 0 ? { props, required: reqList } : { props }
  }
  return compactSchemaProp(parameters, 0, true)
}

export function buildToolContract(tools: readonly InboundTool[]): string {
  const validTools = tools.filter(
    (tool): tool is InboundTool & { function: { name: string; description?: string; parameters?: Record<string, unknown> } } =>
      tool.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name !== '',
  )
  if (validTools.length === 0) return ''
  if (isPtcToolSet(tools)) {
    const lines = validTools.map((tool) => {
      const fn = tool.function
      const schema = fn.parameters === undefined ? '' : ` — 参数: ${JSON.stringify(fn.parameters)}`
      const desc = fn.description === undefined ? '' : ` — ${fn.description}`
      return `- ${fn.name}${desc}${schema}`
    })
    return `\n\n${lines.join('\n')}${PTC_TOOL_NOTE}`
  }
  const compactMode = validTools.length > COMPACT_CONTRACT_TOOL_THRESHOLD
  const maxDescChars = compactMode ? 180 : 280
  const lines = validTools.map((tool) => {
    const fn = tool.function
    const schema = fn.parameters === undefined
      ? ''
      : ` — 参数: ${JSON.stringify(compactToolParameters(fn.parameters, compactMode))}`
    const desc = fn.description === undefined ? '' : ` — ${trimContractText(fn.description, maxDescChars)}`
    return `- ${fn.name}${desc}${schema}`
  })
  return [
    '',
    '',
    '你是执行型助手，只能通过本次 DSH 请求明确列出的工具操作当前工作区。',
    '【最高优先级调用协议】以下全部 DSH 工具均由外部宿主执行，**不是**豆包 CLI 原生函数。严禁通过原生 function calling / tool_calls 调用这些工具名（调用必报 `Function(<工具名>) not found` 并反复重试严重拖慢速度）！调用工具的唯一方式：在回复正文中直接以纯文本输出 `' + '```' + TOOL_FENCE_LANGUAGE + '` 代码围栏（`{"name":"<工具名>","arguments":{...}}`），输出后立即结束本轮等待 `[tool result]`。',
    '',
    '可用工具：',
    ...lines,
    '',
    '需要调用工具时，可先用一句话告诉用户当前要做的步骤，然后直接在正文中输出代码围栏，语言标记为 ' + TOOL_FENCE_LANGUAGE + '，' +
      '围栏内放严格 JSON 对象：{"name":"<工具名>","arguments":{...}}（严禁改走原生 tool_calls 调用）。',
    '只调用上面的工具名，不要伪造工具或绕过 DSH 权限。执行结果会以 [tool result] 开头的消息回给你，然后你继续推进。',
    '向用户显示简短进度与操作结果，不输出隐藏的逐步思维链。',
    '',
    '硬性规则：',
    '- 严禁通过原生函数通道调用任何 DSH 工具名（如 pwsh / read_file / apply_patch 等），一律输出纯文本 ```' + TOOL_FENCE_LANGUAGE + ' 围栏；围栏结束后立即停止，等待 [tool result]。',
    '- 需要文件操作时，先用一句简短进度说明，再调用工具；不要长篇计划或贴代码让用户手工执行。',
    '- 严禁在回复里声称「已完成」「已修改」——除非你真的执行了工具调用并收到 [tool result]。没有结果就等于没做。',
    '- 不要把修改后的代码贴给用户让他自己粘贴；直接调用工具去改。',
    '- 多个互不依赖的只读工具（如同时读取多个文件、搜索多个目录）可在同一轮连续输出多个 ```' + TOOL_FENCE_LANGUAGE + ' 围栏（或放入一个 JSON 数组）批量执行以减少往返；涉及文件修改/写入/命令执行时一次只调用一个工具；JSON 必须严格合法（双引号、无注释、无尾逗号）。',
    '- 写入超过约 150 行的大文件或测试文件时，先创建骨架，再分块编辑/追加（每块 50–100 行），避免在单个 JSON 字符串里一次性写入超长代码导致截断或转义出错。',
    '- 验证大型项目（全量测试、构建、E2E 等长耗时任务）时，优先分模块/分片执行，或将完整输出重定向到日志文件（如 `npm test > .dsh-test.log 2>&1`）后读取末尾摘要；单次工具输出超过 16000 字符时中间部分会被省略（失败堆栈与总结保留在末尾）。',
    '- 不要重复刚刚已经做过的调用。',
    // MEASURED: without this rule the model chains several blind edits, and
    // because `old_string` must be unique, edit N invalidates the text edit N+1
    // was computed against. The observed run made 4 edits, 2 failed with
    // 「出现 75 次」/「出现 0 次」, and left a corrupted file. Reading after every
    // mutation is what keeps a multi-step edit honest.
    '- 每次修改文件之后，先重新读取该文件，再决定下一步；不要凭记忆连续拼接多次改动。',
    '- 全部完成后，用下列格式说明你做了什么（不要只说「已修改」）：',
    '  **改了哪个文件** → 具体改了什么（哪个函数/哪一行），为什么这么改。',
    '  报告新增/删除行数时，必须引用工具结果中的 diff 或统计；没有数据就明确写「工具未提供」，不能估算。',
    '  如果有多处改动，逐条列出。',
  ].join('\n')
}

/**
 * Parse a tool-call fence body into standard `EmulatedToolCall` entries.
 *
 * Applies conservative JSON recovery (comments, trailing commas, single/smart
 * quotes, raw control chars inside strings) and safe tool-name tolerance
 * (case-insensitive, unique 1-edit typo for length >= 4), while emitting
 * explicit per-reason diagnostics so failures are actionable instead of opaque.
 */
export function parseToolCalls(
  text: string,
  declaredTools: readonly InboundTool[],
  makeId: (index: number) => string = (i) => 'call_' + Date.now() + '_' + i,
  typedCalls: readonly EmulatedToolCall[] = [],
  options?: ParseToolCallsOptions,
): { calls: EmulatedToolCall[]; text: string; rejectedCalls: boolean; rejectionReasons?: string[] } {
  const calls: EmulatedToolCall[] = []
  let rejectedCalls = false
  const rejectionReasons: string[] = []
  let rest = text
  for (;;) {
    const match = findNextFence(rest, TOOL_FENCE_OPEN_RE)
    if (match === null) break
    const raw = match.body.trim()
    rest = stripFenceSpan(rest, match.start, match.end)
    const parsed = parseCallJsonList(raw, false, declaredTools, options)
    rejectedCalls ||= parsed.rejected
    for (const r of parsed.reasons) rejectionReasons.push(r)
    for (const call of parsed.calls) calls.push({ id: makeId(calls.length), ...call })
  }
  // Recover replies where the model wrote the bare `doubao-tool` marker but
  // forgot the opening triple backticks (2027-01-01, observed in the wild).
  for (;;) {
    const match = findNextBareToolFence(rest)
    if (match === null) break
    const raw = match.body.trim()
    rest = stripFenceSpan(rest, match.start, match.end)
    const parsed = parseCallJsonList(raw, false, declaredTools, options)
    rejectedCalls ||= parsed.rejected
    for (const r of parsed.reasons) rejectionReasons.push(r)
    for (const call of parsed.calls) calls.push({ id: makeId(calls.length), ...call })
  }
  rest = rest.trim()
  // Fallback only for JSON objects that look like tool calls. Ordinary JSON code
  // fences stay visible and do not get mistaken for a function invocation.
  // A PTC code example is never executable just because it looks like JSON.
  const ptc = isPtcToolSet(declaredTools)
  if (!ptc && calls.length === 0 && rest.includes('```')) {
    let cursor = 0
    for (;;) {
      const match = findNextFence(rest, JSON_FENCE_OPEN_RE, cursor)
      if (match === null) break
      const parsed = parseCallJsonList(match.body.trim(), true, declaredTools, options)
      if (parsed.calls.length === 0 && !parsed.rejected) {
        cursor = match.end
        continue
      }
      rejectedCalls ||= parsed.rejected
      for (const r of parsed.reasons) rejectionReasons.push(r)
      for (const call of parsed.calls) calls.push({ id: makeId(calls.length), ...call })
      const nextBeforeLen = rest.slice(0, match.start).replace(/[ \t]+$/, '').length
      rest = stripFenceSpan(rest, match.start, match.end)
      cursor = nextBeforeLen
    }
    rest = rest.trim()
  }
  // A typed PTC call is a fallback only. A valid fence takes precedence, and
  // a rejected one must not be bypassed via the second channel.
  if (!ptc || (!calls.length && !rejectedCalls)) {
    for (const call of typedCalls) {
      if ((ptc || call.name === 'run_code') && !authorizedRunCode(call, declaredTools)) continue
      calls.push(call)
    }
  }
  const distinct = dedupeCalls(calls)
  if (ptc && distinct.length > 1) {
    // Never choose which of several different programs should run on the user's behalf.
    rejectedCalls = true
    rejectionReasons.push('PTC 每轮只允许一个 run_code 程序，请分轮调用')
  }
  if (ptc && rejectedCalls) distinct.length = 0
  const uniqueReasons = [...new Set(rejectionReasons.filter(Boolean))]
  const detail = uniqueReasons.length > 0
    ? uniqueReasons.slice(0, 4).join('；')
    : '调用未在本次 DSH 工具列表中，或参数不符合声明'
  const cleanText = rejectedCalls
    ? [rest, `工具调用未执行：${detail}。`].filter(Boolean).join('\n\n')
    : rest
  return {
    calls: distinct,
    text: cleanText,
    rejectedCalls,
    ...(uniqueReasons.length > 0 ? { rejectionReasons: uniqueReasons } : {}),
  }
}

/** Format declared tool names compactly for diagnostic messages. */
function formatDeclaredNames(declaredTools: readonly InboundTool[]): string {
  const names = declaredTools
    .filter((tool) => tool.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name !== '')
    .map((tool) => tool.function!.name!)
  if (names.length === 0) return '（无）'
  return names.length <= 12 ? names.join(', ') : `${names.slice(0, 12).join(', ')} 等 ${names.length} 个`
}

/** Strip JS comments, trailing commas, smart/single quotes, and escape raw control chars in strings. */
function repairJsonSyntax(raw: string): string {
  let out = ''
  let mode: 'none' | 'double' | 'single' = 'none'
  let escaped = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (mode === 'none') {
      if (ch === '/' && next === '/') {
        while (i < raw.length && raw[i] !== '\n') i++
        out += '\n'
        continue
      }
      if (ch === '/' && next === '*') {
        i += 2
        while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
        i++
        continue
      }
      if (ch === '"' || ch === '\u201C' || ch === '\u201D') {
        mode = 'double'
        out += '"'
        continue
      }
      if (ch === '\'' || ch === '\u2018' || ch === '\u2019') {
        mode = 'single'
        out += '"'
        continue
      }
      out += ch
      continue
    }
    if (mode === 'double') {
      if (escaped) {
        escaped = false
        out += ch
        continue
      }
      if (ch === '\\') {
        escaped = true
        out += ch
        continue
      }
      if (ch === '"') {
        mode = 'none'
        out += '"'
        continue
      }
      if (ch === '\n') { out += '\\n'; continue }
      if (ch === '\r') { out += '\\r'; continue }
      if (ch === '\t') { out += '\\t'; continue }
      const code = ch.charCodeAt(0)
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, '0')}`
        continue
      }
      out += ch
      continue
    }
    // mode === 'single'
    if (escaped) {
      escaped = false
      out += ch === '\'' ? '\'' : `\\${ch}`
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '\'' || ch === '\u2018' || ch === '\u2019') {
      mode = 'none'
      out += '"'
      continue
    }
    if (ch === '"') { out += '\\"'; continue }
    if (ch === '\n') { out += '\\n'; continue }
    if (ch === '\r') { out += '\\r'; continue }
    if (ch === '\t') { out += '\\t'; continue }
    const code = ch.charCodeAt(0)
    if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
      continue
    }
    out += ch
  }
  // Remove trailing commas before `}` or `]` outside double-quoted strings.
  let cleaned = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!
    if (inStr) {
      cleaned += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < out.length && (out[j] === ' ' || out[j] === '\t' || out[j] === '\n' || out[j] === '\r')) j++
      if (out[j] === '}' || out[j] === ']') continue
    }
    cleaned += ch
  }
  return cleaned
}

function tryParseRelaxedJson(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (firstErr: unknown) {
    try {
      return { ok: true, value: JSON.parse(repairJsonSyntax(raw)) }
    } catch {
      return { ok: false, error: firstErr instanceof Error ? firstErr.message : String(firstErr) }
    }
  }
}

/** True when two strings differ by at most one single-character edit (insert/delete/substitute). */
function isEditDistanceOne(a: string, b: string): boolean {
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0
  let j = 0
  let diffs = 0
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++
      j++
      continue
    }
    if (++diffs > 1) return false
    if (la > lb) i++
    else if (lb > la) j++
    else { i++; j++ }
  }
  if (i < la || j < lb) diffs++
  return diffs === 1
}

/** Resolve a requested tool name against declared tools (exact -> case-insensitive -> unique 1-edit typo). */
function resolveDeclaredTool(name: string, declaredTools: readonly InboundTool[]): InboundTool | undefined {
  const usable = declaredTools.filter((tool) => tool.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name !== '')
  const exact = usable.find((tool) => tool.function!.name === name)
  if (exact !== undefined) return exact
  // Never turn a typo into a program, or redirect an undeclared program to a similar tool.
  const lower = name.toLowerCase()
  if (lower === 'run_code') return undefined
  const ciMatches = usable.filter((tool) => tool.function!.name!.toLowerCase() === lower)
  if (ciMatches.length === 1) return ciMatches[0]
  if (lower.length >= 4) {
    // Keep run_code in ambiguity checks: dropping it can redirect a typo to a different tool.
    const nearMatches = usable.filter((tool) => {
      const target = tool.function!.name!.toLowerCase()
      return target.length >= 4 && isEditDistanceOne(lower, target)
    })
    if (nearMatches.length === 1 && nearMatches[0]?.function?.name !== 'run_code') return nearMatches[0]
  }
  return undefined
}

function hasPtcCode(args: Record<string, unknown>): boolean {
  return typeof args.code === 'string' && args.code.trim() !== ''
}

/** Typed upstream calls must not bypass the current request's PTC boundary. */
function authorizedRunCode(call: EmulatedToolCall, tools: readonly InboundTool[] | undefined): boolean {
  const declared = tools?.find(tool => tool.type === 'function' && tool.function?.name === 'run_code')
  if (!declared || call.name !== 'run_code') return false
  try {
    const args: unknown = JSON.parse(call.arguments)
    return isJsonObject(args) && (!isPtcToolSet(tools) || hasPtcCode(args))
      && !findSchemaTypeError(declared.function?.parameters, args)
  } catch {
    return false
  }
}

/** Parse one fence body and enforce the current request's tool allow-list. */
function parseCallJsonList(
  raw: string,
  strictKeys: boolean,
  declaredTools: readonly InboundTool[],
  options?: ParseToolCallsOptions,
): { calls: Array<{ name: string; arguments: string }>; rejected: boolean; reasons: string[] } {
  let parsedOuter = tryParseRelaxedJson(raw)
  if (!parsedOuter.ok) {
    // Tolerate a stray closing fence left at the tail of the payload
    // ("...}\n```"), the observed shape of "Unexpected non-whitespace
    // character after JSON at position N (line 2 column 1)".
    const withoutFence = raw.replace(/\r?\n?[ \t]*`{3,}[ \t]*$/, '').trimEnd()
    if (withoutFence !== raw) parsedOuter = tryParseRelaxedJson(withoutFence)
  }
  if (!parsedOuter.ok) {
    return {
      calls: [],
      rejected: !strictKeys,
      reasons: strictKeys ? [] : [`JSON 解析失败（${parsedOuter.error.slice(0, 100)}；如为大文件写入请分块进行）`],
    }
  }
  const items = Array.isArray(parsedOuter.value) ? parsedOuter.value : [parsedOuter.value]
  const calls: Array<{ name: string; arguments: string }> = []
  const reasons: string[] = []
  let rejected = false
  for (const item of items) {
    const single = parseSingleCallObject(item, strictKeys)
    if (!single.ok) {
      if (!strictKeys) {
        rejected = true
        reasons.push(single.reason)
      }
      continue
    }
    const declared = resolveDeclaredTool(single.name, declaredTools)
    if (declared === undefined) {
      rejected = true
      reasons.push(`未知工具 "${single.name}"（可用：${formatDeclaredNames(declaredTools)}）`)
      continue
    }
    const canonicalName = declared.function!.name!
    const parsedArgs = tryParseRelaxedJson(single.arguments)
    if (!parsedArgs.ok) {
      rejected = true
      reasons.push(`工具 "${canonicalName}" arguments JSON 解析失败（${parsedArgs.error.slice(0, 100)}）`)
      continue
    }
    if (!isJsonObject(parsedArgs.value)) {
      rejected = true
      reasons.push(`工具 "${canonicalName}" arguments 必须是 JSON 对象`)
      continue
    }
    if (canonicalName === 'run_code' && isPtcToolSet(declaredTools) && !hasPtcCode(parsedArgs.value)) {
      rejected = true
      reasons.push('工具 "run_code" 需要非空字符串 code')
      continue
    }
    const typeError = findSchemaTypeError(declared.function?.parameters, parsedArgs.value)
    if (typeError !== undefined) {
      rejected = true
      reasons.push(`工具 "${canonicalName}" 参数类型不符（${typeError}）`)
      continue
    }
    const stagedError = findStagedImageLoopError(canonicalName, parsedArgs.value, options)
    if (stagedError !== undefined) {
      rejected = true
      reasons.push(stagedError)
      continue
    }
    calls.push({ name: canonicalName, arguments: JSON.stringify(parsedArgs.value) })
  }
  return { calls, rejected, reasons }
}


function parseSingleCallObject(
  value: unknown,
  strictKeys = false,
): { ok: true; name: string; arguments: string } | { ok: false; reason: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: '工具调用必须是 JSON 对象' }
  }
  const outer = value as Record<string, unknown>
  const record =
    outer.function !== null && typeof outer.function === 'object' && !Array.isArray(outer.function)
      ? (outer.function as Record<string, unknown>)
      : outer
  if (strictKeys && !('name' in record && ('arguments' in record || 'params' in record))) {
    return { ok: false, reason: '非工具调用 JSON 对象' }
  }
  const name = record.name ?? record.tool ?? record.function
  if (typeof name !== 'string' || name === '') {
    return { ok: false, reason: '缺少工具名字段 name' }
  }
  const args = record.arguments ?? record.params ?? record.input ?? {}
  let parsedArgs: unknown = args
  if (typeof args === 'string') {
    const recovered = tryParseRelaxedJson(args)
    if (!recovered.ok) {
      return { ok: false, reason: `工具 "${name}" arguments 字符串不是合法 JSON` }
    }
    parsedArgs = recovered.value
  }
  if (!isJsonObject(parsedArgs)) {
    return { ok: false, reason: `工具 "${name}" arguments 必须是 JSON 对象` }
  }
  return { ok: true, name, arguments: JSON.stringify(parsedArgs) }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate explicit JSON value types in tool arguments while intentionally
 * letting `required` and `additionalProperties: false` pass through to DSH's
 * execution gate so the host returns exact, self-correctable error messages.
 */
function findSchemaTypeError(
  schema: Record<string, unknown> | undefined,
  value: unknown,
  path = '',
  depth = 0,
): string | undefined {
  if (schema === undefined) return isJsonObject(value) ? undefined : '期望 object'
  if (depth > 24) return '嵌套层级过深'

  const typeMatches = (type: unknown): boolean => {
    if (typeof type !== 'string') return true
    switch (type) {
      case 'object': return isJsonObject(value)
      case 'array': return Array.isArray(value)
      case 'string': return typeof value === 'string'
      case 'number': return typeof value === 'number' && Number.isFinite(value)
      case 'integer': return typeof value === 'number' && Number.isInteger(value)
      case 'boolean': return typeof value === 'boolean'
      case 'null': return value === null
      default: return false
    }
  }

  const label = path || 'arguments'
  const type = schema.type
  if (Array.isArray(type) ? !type.some(typeMatches) : !typeMatches(type)) {
    return `${label} 期望 ${Array.isArray(type) ? type.join('|') : String(type)}，实际为 ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`
  }
  if ('const' in schema && !jsonDeepEqual(value, schema.const)) {
    return `${label} 必须等于 ${JSON.stringify(schema.const)}`
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => jsonDeepEqual(value, candidate))) {
    return `${label} 取值不在枚举列表中`
  }

  if (isJsonObject(value)) {
    const properties = isJsonObject(schema.properties) ? schema.properties : {}
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key
      if (key in properties) {
        const childSchema = properties[key]
        if (isJsonObject(childSchema)) {
          const err = findSchemaTypeError(childSchema, child, childPath, depth + 1)
          if (err !== undefined) return err
        }
      } else if (isJsonObject(schema.additionalProperties)) {
        const err = findSchemaTypeError(schema.additionalProperties, child, childPath, depth + 1)
        if (err !== undefined) return err
      }
    }
  }
  if (Array.isArray(value) && isJsonObject(schema.items)) {
    for (let i = 0; i < value.length; i++) {
      const err = findSchemaTypeError(schema.items as Record<string, unknown>, value[i], `${label}[${i}]`, depth + 1)
      if (err !== undefined) return err
    }
  }
  return undefined
}

function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => jsonDeepEqual(value, right[index]))
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    const leftKeys = Object.keys(left).sort()
    const rightKeys = Object.keys(right).sort()
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && jsonDeepEqual(left[key], right[key]))
  }
  return false
}

/** Legacy task conversion only. The caller must enforce workspace permissions at execution. */
function buildRunCodeProgram(
  operations: readonly Record<string, unknown>[],
  normalizePath: (value: unknown) => string | undefined,
): string | undefined {
  const lines: string[] = []
  for (const operation of operations) {
    const type = operation.type
    const path = normalizePath(operation.path)
    if (path === undefined) return undefined
    const quoted = JSON.stringify(path)
    if (type === 'ensure_dir') lines.push('  await fs.mkdir(' + quoted + ', { recursive: true })')
    else if (type === 'ensure_file') {
      lines.push('  await fs.mkdir(path.dirname(' + quoted + '), { recursive: true })')
      lines.push('  await fs.appendFile(' + quoted + ', \'\')')
    } else if (type === 'write_file' || type === 'write') {
      if (typeof operation.content !== 'string') return undefined
      if (operation.mode !== undefined && operation.mode !== 'replace' && operation.mode !== 'append') return undefined
      lines.push('  await fs.mkdir(path.dirname(' + quoted + '), { recursive: true })')
      const verb = operation.mode === 'append' ? 'appendFile' : 'writeFile'
      lines.push('  await fs.' + verb + '(' + quoted + ', ' + JSON.stringify(operation.content) + ', \'utf8\')')
    } else if (type === 'append_file') {
      if (typeof operation.content !== 'string') return undefined
      lines.push('  await fs.mkdir(path.dirname(' + quoted + '), { recursive: true })')
      lines.push('  await fs.appendFile(' + quoted + ', ' + JSON.stringify(operation.content) + ', \'utf8\')')
    } else return undefined
  }
  if (lines.length === 0) return undefined
  // `node:fs/promises` and `node:path` are imported by the program itself so the
  // caller needs no ambient bindings; the result reports what ran.
  return [
    'const fs = await import("node:fs/promises")',
    'const path = await import("node:path")',
    'await (async () => {',
    ...lines,
    '})()',
    'return { ok: true, performed: ' + JSON.stringify(operations.map((operation) => String(operation.type) + ' ' + String(operation.path))) + ' }',
  ].join('\n')
}

/**
 * Convert a conservative subset of task-local filesystem operations into
 * functions declared by this DSH request. This helper never accesses disk.
 *
 * @deprecated Compatibility export for the retired HTTP `tool_local` protocol.
 * CLI/ACP turns use buildToolContract and parseToolCalls, including for PTC.
 */
export function taskWorkspaceOperationsToDshCalls(input: unknown, declaredTools: readonly InboundTool[]): { calls: EmulatedToolCall[]; reason?: string } {
  if (!isJsonObject(input) || !Array.isArray(input.operations) || input.operations.length === 0) return { calls: [], reason: '任务操作格式无效或为空。' }
  if (input.operations.length > 64) return { calls: [], reason: '单次任务操作数量超过桥接上限。' }
  const operations = input.operations.filter(isJsonObject)
  if (operations.length !== input.operations.length) return { calls: [], reason: '任务操作包含无效项目。' }
  const normalizePath = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || value.includes(String.fromCharCode(0))) return undefined
    const slashes = value.split(String.fromCharCode(92)).join('/')
    if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) return undefined
    const parts = slashes.split('/').filter((part) => part !== '' && part !== '.')
    if (parts.length === 0 || parts.some((part) => part === '..')) return undefined
    return parts.join('/')
  }
  const q = String.fromCharCode(39)
  const bs = String.fromCharCode(92)
  const shellQuote = (value: string): string => q + value.split(q).join(q + bs + q + q) + q
  const allowed = (names: readonly string[]): InboundTool[] => declaredTools.filter((tool) => tool.type === 'function' && names.includes(tool.function?.name ?? ''))
  const validate = (tool: InboundTool, args: Record<string, unknown>): EmulatedToolCall | undefined => {
    const name = tool.function?.name
    if (!name) return undefined
    const fence = String.fromCharCode(96).repeat(3) + TOOL_FENCE_LANGUAGE + String.fromCharCode(10) + JSON.stringify({ name, arguments: args }) + String.fromCharCode(10) + String.fromCharCode(96).repeat(3)
    return parseToolCalls(fence, declaredTools).calls[0]
  }
  const types = operations.map((operation) => operation.type)
  const runCodeTool = isPtcToolSet(declaredTools) ? declaredTools[0] : undefined
  if (runCodeTool !== undefined) {
    const code = buildRunCodeProgram(operations, normalizePath)
    if (code !== undefined) {
      const props = isJsonObject(runCodeTool.function?.parameters?.properties) ? runCodeTool.function.parameters.properties : {}
      const args: Record<string, unknown> = { code }
      if ('description' in props) args.description = '在当前 DSH 工作区执行工作任务下发的文件操作'
      const call = validate(runCodeTool, args)
      if (call) return { calls: [call] }
    }
  }
  if (types.every((type) => type === 'ensure_dir' || type === 'ensure_file')) {
    const commands: string[] = []
    for (const operation of operations) {
      const path = normalizePath(operation.path)
      if (!path) return { calls: [], reason: '目录/文件路径不是相对工作区路径。' }
      if (operation.type === 'ensure_dir') commands.push('mkdir -p -- ' + shellQuote(path))
      else {
        const slashAt = path.lastIndexOf('/')
        const parent = slashAt < 0 ? '' : path.slice(0, slashAt)
        if (parent) commands.push('mkdir -p -- ' + shellQuote(parent))
        commands.push('touch -- ' + shellQuote(path))
      }
    }
    const command = commands.join(' && ')
    if (command.length > 16_000) return { calls: [], reason: '目录/文件初始化超过桥接上限。' }
    for (const tool of allowed(['ops_bash', 'bash', 'run_command', 'shell', 'execute_command', 'terminal'])) {
      const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {}
      const key = 'command' in props ? 'command' : 'cmd' in props ? 'cmd' : 'command'
      const args: Record<string, unknown> = { [key]: command }
      if ('description' in props) args.description = '在当前 DSH 工作区创建任务所需目录或空文件'
      const call = validate(tool, args)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明 Bash 工作区工具。' }
  }
  if (operations.length === 1 && (types[0] === 'write_file' || types[0] === 'write')) {
    const operation = operations[0]!
    const path = normalizePath(operation.path)
    if (!path || typeof operation.content !== 'string') return { calls: [], reason: '写文件路径或内容格式无效。' }
    if (operation.mode !== undefined && operation.mode !== 'replace') return { calls: [], reason: '当前桥接只支持 replace 写入模式。' }
    for (const tool of allowed(['write_file', 'write', 'ops_write_file', 'create_file'])) {
      const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {}
      const key = 'file_path' in props || tool.function?.name === 'write' ? 'file_path' : 'path'
      const args: Record<string, unknown> = { [key]: path, content: operation.content }
      if ('mode' in props && operation.mode !== undefined) args.mode = operation.mode
      if ('revision' in props && operation.revision !== undefined) args.revision = operation.revision
      const call = validate(tool, args)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明兼容的写文件工具。' }
  }
  // Task turns also append to their own bookkeeping files (trajectory, memory).
  // An append is a write when the tool has no append mode, so only route it to a
  // tool that declares one — never silently truncate the file it appends to.
  if (operations.length === 1 && types[0] === 'append_file') {
    const operation = operations[0]!
    const path = normalizePath(operation.path)
    if (!path || typeof operation.content !== 'string') return { calls: [], reason: '追加文件路径或内容格式无效。' }
    for (const tool of allowed(['append_file', 'edit_file', 'write_file'])) {
      const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {}
      if (!('append' in props) && !('mode' in props) && tool.function?.name !== 'append_file') continue
      const key = 'file_path' in props || tool.function?.name === 'edit_file' ? 'file_path' : 'path'
      const args: Record<string, unknown> = { [key]: path, content: operation.content }
      if ('append' in props) args.append = true
      else if ('mode' in props) args.mode = 'append'
      const call = validate(tool, args)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明支持追加语义的写文件工具。' }
  }
  return { calls: [], reason: '这组工作任务操作不属于已支持的安全映射。' }
}

/**
 * Drop calls repeated within the same reply.
 *
 * The model occasionally emits the same call twice in one turn; executing it
 * twice is at best wasteful and at worst destructive (a second write of the
 * same file with different content).
 */
export function dedupeCalls(calls: readonly EmulatedToolCall[]): EmulatedToolCall[] {
  const seen = new Set<string>()
  const out: EmulatedToolCall[] = []
  for (const call of calls) {
    const key = `${call.name}\u0000${call.arguments}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/**
 * Fold a tool result into the flattened prompt.
 *
 * Doubao's endpoint takes one text block, so the OpenAI `role: "tool"` message
 * has to become text. The `[tool result]` prefix is what the contract above
 * promises, and it is what the probe measured against.
 */
export function toolResultAsText(name: string | undefined, content: unknown): string {
  const body = typeof content === 'string' ? content : JSON.stringify(content ?? '')
  return `[tool result] ${name === undefined ? '' : `${name}: `}${body}`
}
