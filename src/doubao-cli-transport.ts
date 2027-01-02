/** Per-turn stream-json transport and CLI error classification. */
import type { ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  cleanStderr,
  cliEnv,
  cliWorkdir,
  ensureWorkspaceAgentsNote,
  killCliProcessTree,
  resolveCliBinary,
  spawnImpl,
  waitForCliExit,
  watchCliClose,
} from './doubao-cli-process.ts'
import { parseCliTimeoutMs, PendingCliTools } from './doubao-tool-deadlines.ts'
import { abortError } from './doubao-cli-queue.ts'
import { collectImageReferences } from './doubao-image-references.ts'
import { isPtcToolSet, parseToolCalls, type InboundTool } from './doubao-tools.ts'
import { DoubaoUpstreamError, type DoubaoContextWindowUsage } from './doubao-types.ts'

const PTC_HINT = '豆包 CLI 把 DSH 的 run_code 当成了原生函数。若任务受阻，请在 DSH 中将工具调用模式从 PTC 切换为 standard（标准模式），核对已执行的操作后，手动重试未完成的步骤。插件不会自动重放本轮。'
const PTC_DIAGNOSTIC = 'Function(run_code) not found'

const RUN_CODE_NOT_FOUND = /\bFunction\s*\(\s*['"`]?run_code['"`]?\s*\)\s*not\s+found\b/i

/** Per turn: remember a match even when the process log is clipped. */
export class PtcStderr {
  private tail = ''
  private confirmed = false

  push(chunk: string): void {
    if (this.confirmed || !chunk) return
    const text = this.tail + chunk
    const match = RUN_CODE_NOT_FOUND.exec(text)
    // At the very end of a chunk, "found" might still become "foundation".
    // Wait for either the next character or the end of the turn to decide.
    if (match && match.index + match[0].length < text.length) {
      this.confirmed = true
      this.tail = ''
    } else {
      this.tail = text.slice(-4096)
    }
  }

  hasFailure(): boolean {
    return this.confirmed || RUN_CODE_NOT_FOUND.test(this.tail)
  }
}

/** Inspect diagnostic fields only, never the prompt, tool input or reasoning. */
export function isRunCodeNotFound(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return RUN_CODE_NOT_FOUND.test(value)
  if (!value || typeof value !== 'object' || depth >= 7) return false
  if (Array.isArray(value)) return value.some(item => isRunCodeNotFound(item, depth + 1))
  const record = value as Record<string, unknown>
  return ['message', 'error', 'errors', 'cause', 'data', 'detail', 'details', 'rawOutput', 'output', 'content', 'text', 'result']
    .some(key => isRunCodeNotFound(record[key], depth + 1))
}

/** Local rejection: neither the CLI fallback nor the HTTP client should retry this turn. */
export function ptcUnavailableError(): DoubaoUpstreamError {
  return new DoubaoUpstreamError(`${PTC_DIAGNOSTIC}。${PTC_HINT}`, undefined, false, { kind: 'upstream', local: true })
}

/** A later valid DSH call takes precedence over a failed native attempt. */
export function ptcReplyText(text: string, tools: readonly InboundTool[] | undefined, nativeFailure = false): string {
  if (!isPtcToolSet(tools) || text.includes(PTC_HINT)) return text
  const explicit = isRunCodeNotFound(text)
  if (!explicit && !nativeFailure) return text
  if ((text.includes('```') || /doubao-tool/i.test(text)) && parseToolCalls(text, tools!).calls.length) return text
  const hint = explicit ? PTC_HINT : `${PTC_DIAGNOSTIC}。${PTC_HINT}`
  return text.trim() ? `${text}\n\n${hint}` : hint
}

/** Maximum UTF-8 bytes per stdout record (not per pipe read or turn). */
export const CLI_MAX_FRAME_BYTES = 16 * 1024 * 1024

/** Split only the new bytes. Keep one bounded partial record, never a clipped
 * suffix: losing a tool notification can leave a timer armed or allow replay. */
export class CliFrameReader {
  private partial: Buffer | undefined
  private used = 0
  error?: DoubaoUpstreamError

  constructor(private readonly protocol: 'ACP' | 'stream-json') {}

  get hasPartial(): boolean { return this.used > 0 }

  push(chunk: Buffer, onLine: (line: string) => void): void {
    let start = 0
    while (start < chunk.length && !this.error) {
      const nl = chunk.indexOf(0x0a, start)
      const end = nl < 0 ? chunk.length : nl
      const size = this.used + end - start
      if (size > CLI_MAX_FRAME_BYTES) {
        this.partial = undefined
        this.used = 0
        this.error = new DoubaoUpstreamError(
          `豆包 ${this.protocol} 单帧输出超过 ${CLI_MAX_FRAME_BYTES / 1024 / 1024} MiB 上限。本轮不会自动重放，请先核对云端执行结果。`,
          undefined, false, { kind: 'upstream', local: true },
        )
        return
      }
      if (!this.partial && nl >= 0) {
        onLine(chunk.toString('utf8', start, end))
      } else {
        // Geometric growth also bounds allocation overhead for tiny fragments.
        if (!this.partial || size > this.partial.length) {
          const capacity = Math.max(size, (this.partial?.length ?? 2048) * 2)
          const next = Buffer.allocUnsafe(Math.min(capacity, CLI_MAX_FRAME_BYTES))
          this.partial?.copy(next, 0, 0, this.used)
          this.partial = next
        }
        chunk.copy(this.partial, this.used, start, end)
        this.used = size
        if (nl < 0) return
        onLine(this.takeTail())
      }
      start = end + 1
    }
  }

  /** Also drain a final record without a newline when the child closes. */
  takeTail(): string {
    const line = this.partial?.toString('utf8', 0, this.used) ?? ''
    this.partial = undefined
    this.used = 0
    return line
  }
}

/** Default idle timeout for one CLI chat turn (30 min; overridable via DSH_DOUBAO_IDLE_TIMEOUT_MS, 0 = unlimited). */
export const CLI_CHAT_TIMEOUT_MS = 1_800_000
/** Optional hard wall-clock ceiling per turn (`0` = unlimited; idle timeout & AbortSignal still apply). */
export const CLI_CHAT_MAX_TURN_MS = 0

/** Resolve the idle timeout in ms (`0` = unlimited; positive = idle budget). */
export function resolveTurnIdleTimeoutMs(fallbackMs: number = CLI_CHAT_TIMEOUT_MS): number {
  return parseCliTimeoutMs(process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS, fallbackMs)
}

export interface CliStreamTurnInput {
  prompt: string
  /** Inspect native CLI failures only for a DSH run_code-only request. */
  ptc?: boolean
  modelId?: string
  effort?: string
  resumeId?: string
  permissionMode?: string
  /** Additional native CLI flags placed before `-p` (e.g. `--skill-dir`, `--plan`, `--approve-plan`). */
  extraArgs?: readonly string[]
  timeoutMs?: number
  /** Optional hard wall-clock ceiling per turn (`0` or omitted = unlimited). */
  maxTurnMs?: number
  signal?: AbortSignal
  onText?: (delta: string) => void
  onThinking?: (delta: string) => void
  onActivity?: () => void
  cwd?: string
}

export interface CliStreamTurnResult {
  ok: boolean
  text: string
  reasoningText?: string
  sessionId?: string
  logId?: string
  exitCode: number | null
  errorText: string
  durationMs: number
  /** The bounded events array may omit a tool invocation or non-text output. */
  sawNonTextOutput?: boolean
  /** Non-delta events kept for image URL extraction (bounded). */
  events: unknown[]
  /** Only upload URLs, not the user tool-result payload or its other content. */
  uploadedUrls?: string[]
  /** True when CLI stream-json emitted an upstream auto-compaction signal. */
  upstreamCompacted?: boolean
  /** Optional server context window usage snapshot when emitted by CLI. */
  contextWindowUsage?: DoubaoContextWindowUsage
}

function parseRawContextWindowUsage(raw: unknown): DoubaoContextWindowUsage | undefined {
  let obj: Record<string, unknown> | undefined
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>
    } catch { return undefined }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>
  }
  if (!obj) return undefined
  const num = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined
  }
  const systemPrompt = num(obj['system_prompt'] ?? obj['systemPrompt']) ?? 0
  const tools = num(obj['tools']) ?? 0
  const skills = num(obj['skills']) ?? 0
  const messages = num(obj['messages']) ?? 0
  const totalWindowSize = num(obj['total_window_size'] ?? obj['totalWindowSize'] ?? obj['size'])
  const totalUsed = num(obj['total_used'] ?? obj['totalUsed'] ?? obj['used']) ?? (systemPrompt + tools + skills + messages)
  if (!totalWindowSize || totalWindowSize <= 0 || !totalUsed || totalUsed <= 0) return undefined
  return { systemPrompt, messages, skills, tools, totalWindowSize, totalUsed }
}

/** Run `doubao ... -p - --output-format stream-json` and collect NDJSON events. */
export function runCliStreamTurn(input: CliStreamTurnInput): Promise<CliStreamTurnResult> {
  if (input.signal?.aborted) return Promise.reject(abortError())
  const bin = resolveCliBinary()
  const workdir = input.cwd ? resolve(input.cwd) : cliWorkdir()
  mkdirSync(workdir, { recursive: true })
  ensureWorkspaceAgentsNote(workdir)

  // Native options must precede `-p` (official help contract).
  const args: string[] = ['-C', workdir]
  if (input.resumeId) args.push('--resume', input.resumeId)
  if (input.modelId) args.push('--model', input.modelId)
  if (input.effort) args.push('--effort', input.effort)
  if (input.extraArgs !== undefined && input.extraArgs.length > 0) args.push(...input.extraArgs)
  args.push('--permission-mode', input.permissionMode ?? 'ask_always', '--output-format', 'stream-json', '-p', '-')

  const timeoutMs = input.timeoutMs ?? resolveTurnIdleTimeoutMs()
  const maxTurnMs = input.maxTurnMs ?? CLI_CHAT_MAX_TURN_MS
  const hasMaxTurnCap = Number.isFinite(maxTurnMs) && maxTurnMs > 0
  const uploadedUrls = new Set<string>()
  let sawNonTextOutput = false
  const ptcStderr = input.ptc ? new PtcStderr() : undefined
  // A successful result for some other tool is not a recovery. There is no
  // reliable way to pair anonymous failures other than a later actual answer.
  const failedPtcTools = new Set<string | undefined>()
  let diagnosticPtcFailure = false

  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now()
    let child: ChildProcess
    try {
      child = spawnImpl(bin, args, {
        cwd: workdir,
        env: cliEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error: unknown) {
      rejectPromise(error)
      return
    }

    let settled = false
    let exited = false
    const frames = new CliFrameReader('stream-json')
    let stderr = ''
    let initSessionId: string | undefined
    let resultEv: { subtype?: string; is_error?: boolean; session_id?: string; log_id?: string; result?: { content?: unknown } | string; errors?: unknown[]; error?: { code?: string; message?: string } } | undefined
    let reasoningText = ''
    let streamedOut = ''
    let lastAssistantText = ''
    let upstreamCompacted = false
    let contextWindowUsage: DoubaoContextWindowUsage | undefined
    const events: unknown[] = []

    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let maxTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      pendingTools.clear()
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (maxTimer !== undefined) clearTimeout(maxTimer)
      input.signal?.removeEventListener('abort', onAbort)
      detachProcess()
      fn()
    }

    const stop = (report: () => void): void => {
      // Claim the outcome before kill can synchronously emit error/exit/close.
      finish(() => {
        const wait = exited ? undefined : waitForCliExit(child)
        if (!exited) killCliProcessTree(child)
        if (wait) void wait.then(report)
        else report()
      })
    }

    const onAbort = (): void => stop(() => rejectPromise(abortError()))
    const pendingTools = new PendingCliTools<true>(error => stop(() => rejectPromise(error)))
    const startTool = (block: { id?: unknown; name?: unknown }, source: 'block' | 'summary' | 'single-summary'): void => {
      if (!resultEv) pendingTools.start(block.id, block.name === 'FileBatchUpload' ? true : undefined, source)
    }

    const hasPtcFailure = () => input.ptc && (failedPtcTools.size > 0 || diagnosticPtcFailure
      || isRunCodeNotFound(resultEv) || ptcStderr?.hasFailure()
      || isRunCodeNotFound(streamedOut) || isRunCodeNotFound(lastAssistantText))

    const expire = (label: string, ms: number): void => {
      stop(() => resolvePromise({
        ok: false,
        text: '',
        exitCode: null,
        errorText: hasPtcFailure() ? PTC_DIAGNOSTIC : `timeout: 豆包 CLI ${label}（${Math.round(ms / 1000)} 秒）`,
        durationMs: Date.now() - startedAt,
        events,
      }))
    }

    const resetIdleTimer = (): void => {
      if (settled) return
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      // Suspend idle timer while local tools (tests / builds) are running,
      // or when timeoutMs <= 0 (unlimited idle budget).
      if (exited || timeoutMs <= 0 || pendingTools.size > 0) return
      idleTimer = setTimeout(() => expire('长时间无新输出', timeoutMs), timeoutMs)
      idleTimer.unref?.()
    }

    resetIdleTimer()
    if (hasMaxTurnCap) {
      maxTimer = setTimeout(() => expire('单轮总时长超出上限', maxTurnMs), maxTurnMs)
      maxTimer.unref?.()
    }

    const handleLine = (line: string): void => {
      if (settled) return
      const t = line.trim()
      if (!t) return
      let ev: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(t)
        if (parsed === null || typeof parsed !== 'object') return
        ev = parsed as Record<string, unknown>
      } catch {
        if (input.ptc && isRunCodeNotFound(t)) diagnosticPtcFailure = true
        return
      }
      const type = typeof ev['type'] === 'string' ? ev['type'] : ''
      const parsedCtx = parseRawContextWindowUsage(
        ev['context_window_usage']
          ?? (ev['ext'] && typeof ev['ext'] === 'object' ? (ev['ext'] as Record<string, unknown>)['context_window_usage'] : undefined),
      )
      if (parsedCtx !== undefined) contextWindowUsage = parsedCtx
      if (type === 'compaction' || ev['subtype'] === 'compaction' || ev['subtype'] === 'compaction_completed') {
        if (ev['status'] !== 'failed' && ev['status'] !== 'cancelled') upstreamCompacted = true
      }
      if (input.ptc && type === 'error' && isRunCodeNotFound(ev)) diagnosticPtcFailure = true
      if (type === 'system') {
        const sid = ev['session_id']
        if (typeof sid === 'string' && sid !== '' && initSessionId === undefined) initSessionId = sid
        if (events.length < 800) events.push(ev)
      } else if (type === 'stream_event') {
        const inner = ev['event'] as {
          type?: unknown
          content_block?: { type?: unknown; id?: unknown; name?: unknown }
          delta?: { type?: unknown; text?: unknown; thinking?: unknown }
        } | undefined
        if (input.ptc && inner?.type === 'error' && isRunCodeNotFound(inner)) diagnosticPtcFailure = true
        if (inner?.type === 'content_block_start' && inner.content_block?.type && inner.content_block.type !== 'text') {
          sawNonTextOutput = true
          // Even an anonymous block may be the last thing a stalled CLI sends.
          if (inner.content_block.type === 'tool_use') startTool(inner.content_block, 'block')
        }
        if (inner?.type === 'content_block_delta' && inner.delta?.type && inner.delta.type !== 'text_delta') {
          sawNonTextOutput = true
          if (inner.delta.type === 'thinking_delta' && typeof inner.delta.thinking === 'string') {
            reasoningText += inner.delta.thinking
            input.onThinking?.(inner.delta.thinking)
          }
        }
        if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
          const piece = inner.delta.text
          if (failedPtcTools.size && piece.trim()) failedPtcTools.clear()
          streamedOut += piece
          input.onText?.(piece)
        }
      } else if (type === 'assistant') {
        const msg = ev['message'] as { content?: unknown } | undefined
        if (Array.isArray(msg?.content)) {
          const parts: string[] = []
          const singleTool = msg.content.filter(block => block?.type === 'tool_use').length === 1
          for (const block of msg.content) {
            if (block && typeof block === 'object') {
              const b = block as { type?: unknown; text?: unknown; id?: unknown; name?: unknown }
              if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
              if (typeof b.type === 'string' && b.type !== 'text') sawNonTextOutput = true
              if (b.type === 'tool_use') {
                if (b.name === 'MemoryEventTool') upstreamCompacted = true
                startTool(b, singleTool ? 'single-summary' : 'summary')
              }
            }
          }
          if (parts.length > 0) {
            lastAssistantText = parts.join('\n')
            if (failedPtcTools.size && lastAssistantText.trim()) failedPtcTools.clear()
          }
          // Keep EVERY assistant event — pure image blocks carry no text part!
          if (events.length < 800) events.push(ev)
        }
      } else if (type === 'user') {
        const msg = ev['message'] as { content?: unknown } | undefined
        if (Array.isArray(msg?.content)) {
          for (const block of msg.content) {
            if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
              sawNonTextOutput = true
              // The user envelope is intentionally not retained in `events`.
              // Observe just this failure, even after the event cap was reached.
              const id = (block as { tool_use_id?: unknown }).tool_use_id
              const keyed = typeof id === 'string' && id !== ''
              if (input.ptc) {
                if (block.is_error === true && isRunCodeNotFound(block)) failedPtcTools.add(keyed ? id : undefined)
                if (block.is_error === false && keyed) failedPtcTools.delete(id)
              }
              const upload = pendingTools.complete(id)
              // A standalone result can also identify itself as an upload receipt.
              collectImageReferences(uploadedUrls, block, upload)
            }
          }
        }
      } else if (type === 'result') {
        // A terminal frame ends the tool phase even if a result block was omitted.
        pendingTools.clear()
        resultEv = ev as typeof resultEv
        if (events.length < 800) events.push(ev)
      } else {
        if (events.length < 800) events.push(ev)
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      input.onActivity?.()
      frames.push(chunk, handleLine)
      if (frames.error) return stop(() => rejectPromise(frames.error))
      resetIdleTimer()
    })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      ptcStderr?.push(chunk)
      stderr += chunk
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
    })
    child.on('error', (err: Error) => {
      finish(() => rejectPromise(hasPtcFailure() ? ptcUnavailableError() : err))
    })
    const detachProcess = watchCliClose(child, () => {
      exited = true
      pendingTools.disarm()
      resetIdleTimer() // The bounded pipe drain now owns the deadline, even during tools.
    }, (code, drainExpired) => {
      handleLine(frames.takeTail())
      finish(() => {
        const ev = resultEv
        const success = ev !== undefined && ev.subtype === 'success' && ev.is_error === false && code === 0
        let finalText = ''
        if (ev !== undefined && success) {
          const content = ev.result && typeof ev.result === 'object' ? ev.result.content : ev.result
          // A result-only answer can recover just like a later assistant delta.
          if (failedPtcTools.size && typeof content === 'string' && content.trim()
            && content !== streamedOut && content !== lastAssistantText) failedPtcTools.clear()
          // A blank PTC success frame is an acknowledgement, not a replacement
          // for an answer (possibly a complete DSH fence) already delivered.
          finalText = typeof content === 'string' && (!input.ptc || content.trim())
            ? content : (lastAssistantText.trim() ? lastAssistantText : streamedOut)
        } else {
          finalText = streamedOut || lastAssistantText
        }
        // Ensure streaming callers received the whole answer even if the CLI
        // delivered text only in the terminal `result` frame.
        if (input.onText && finalText !== '') {
          if (streamedOut === '') {
            input.onText(finalText)
          } else if (finalText.startsWith(streamedOut) && finalText.length > streamedOut.length) {
            input.onText(finalText.slice(streamedOut.length))
          }
        }
        const errParts: string[] = []
        if (!success && drainExpired) {
          // Incomplete diagnostics cannot authorize a missing-thread replay.
          errParts.push(`豆包 CLI 已退出（exit=${String(code)}），输出管道未关闭`)
        } else if (!success) {
          for (const e of resultEv?.errors ?? []) errParts.push(typeof e === 'string' ? e : JSON.stringify(e))
          if (resultEv?.error?.code) errParts.push(resultEv.error.code)
          if (resultEv?.error?.message) errParts.push(resultEv.error.message)
          const clean = cleanStderr(stderr)
          if (clean) errParts.push(clean)
        }
        // Examine structured errors before the normal stderr/errorText clipping.
        // A successful answer supersedes earlier diagnostics, including stderr.
        const ptcFailure = success && finalText.trim() ? failedPtcTools.size > 0 : hasPtcFailure()
        const out: CliStreamTurnResult = {
          ok: success,
          text: finalText,
          ...(reasoningText ? { reasoningText } : {}),
          exitCode: code,
          errorText: ptcFailure ? PTC_DIAGNOSTIC : errParts.join(' | ').slice(0, 1200),
          sawNonTextOutput,
          ...(uploadedUrls.size ? { uploadedUrls: [...uploadedUrls] } : {}),
          ...(upstreamCompacted ? { upstreamCompacted: true } : {}),
          ...(contextWindowUsage !== undefined ? { contextWindowUsage } : {}),
          durationMs: Date.now() - startedAt,
          events,
        }
        const sid = (typeof resultEv?.session_id === 'string' && resultEv.session_id !== '' ? resultEv.session_id : initSessionId)
        if (sid !== undefined) out.sessionId = sid
        if (typeof resultEv?.log_id === 'string') out.logId = resultEv.log_id
        resolvePromise(out)
      })
    })

    if (input.signal?.aborted) {
      onAbort()
      return
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      child.stdin?.on('error', () => { /* EPIPE when CLI exits early — surfaced via close */ })
      child.stdin?.end(input.prompt, 'utf8')
    } catch {
      // stdin closed early; close event will carry the failure.
    }
  })
}

/* ------------------------------------------------------------------ *
 * Error classification into plugin DoubaoUpstreamError
 * ------------------------------------------------------------------ */

export function isDeadCliConversation(message: string): boolean {
  return /712017001|数据不存在|conversation.{0,24}(not found|不存在|已删除)|session.{0,24}(not found|不存在)/i.test(message)
}

export function toCliUpstreamError(errorText: string, opts: { spawnError?: Error; timeout?: boolean } = {}): DoubaoUpstreamError {
  if (opts.spawnError) {
    const err = opts.spawnError
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || /ENOENT|not recognized|找不到/i.test(err.message)) {
      return new DoubaoUpstreamError(
        '未找到官方豆包 CLI（doubao）。请先执行 npm install -g @bytedance/doubao-cli 安装并重启 DSH。',
        undefined, false, { kind: 'upstream', httpStatus: 503 },
      )
    }
    return new DoubaoUpstreamError(`豆包 CLI 启动失败：${err.message.slice(0, 200)}`, undefined, false, { kind: 'network', transport: true })
  }
  const t = errorText
  if (opts.timeout || /timeout:/i.test(t)) {
    return new DoubaoUpstreamError('豆包 CLI 响应超时。CLI 任务模式偶尔排队较久，请稍后手动重试或换用更快的模型。', undefined, false, { kind: 'network', transport: true })
  }
  if (t.includes('login_required') || /当前未登录|请先登录|login required/i.test(t)) {
    return new DoubaoUpstreamError(
      '豆包 CLI 尚未登录。请打开 DSH 设置中的「豆包连接」卡片，点击顶部的「登录豆包 CLI」扫码（或在终端执行 doubao login）。',
      undefined, false, { kind: 'session_dead', httpStatus: 401 },
    )
  }
  if (/conflict|正在切换账号/.test(t)) {
    return new DoubaoUpstreamError('豆包 CLI 正在登录或切换账号（conflict），请完成扫码或等几秒后重试。', undefined, false, { kind: 'upstream', httpStatus: 409 })
  }
  if (/auth_unavailable|无法连接身份验证服务/.test(t)) {
    return new DoubaoUpstreamError(`豆包 CLI 身份验证服务暂不可用，请稍后重试：${t.slice(0, 200)}`, undefined, false, { kind: 'network', transport: true })
  }
  if (/违反豆包使用规范|内容审核|content.{0,12}(blocked|moderat)/i.test(t)) {
    return new DoubaoUpstreamError('豆包内容审核拦截了这条消息，请调整表达或拆小问题后重试。', undefined, false, { kind: 'content_blocked' })
  }
  if (/710022002|访问频繁|rate.?limit|频率限制/i.test(t)) {
    return new DoubaoUpstreamError(
      '豆包上游额度或请求频率已达上限（限流）。请查看设置卡片里的额度读数并等待恢复，插件不会自动重发。',
      710022002, false, { kind: 'quota_exhausted', httpStatus: 429 },
    )
  }
  if (isDeadCliConversation(t)) {
    return new DoubaoUpstreamError('豆包 CLI 历史会话已不存在（将被清理后重建新会话）。', 710020202, false, { kind: 'upstream' })
  }
  if (/invalid_arguments/.test(t) || /不支持所选|非法参数/.test(t)) {
    if (/长度上限|超出长度|too (long|large)|context length|262,144|262144/i.test(t)) {
      return new DoubaoUpstreamError(
        `context window exceeded: 豆包 CLI 提示词超出长度上限。${t.slice(0, 200)}`,
        undefined, false, { kind: 'context_overflow' },
      )
    }
    return new DoubaoUpstreamError(`豆包 CLI 参数无效（模型 ID 或推理档位不匹配）：${t.slice(0, 260)}`, undefined, false, { kind: 'upstream', httpStatus: 400 })
  }
  if (/710022004/.test(t)) {
    return new DoubaoUpstreamError('豆包上游返回 710022004（可能是额度墙或临时限流）。请查看额度卡片并稍后手动重试。', 710022004, false, { kind: 'upstream', httpStatus: 409 })
  }
  return new DoubaoUpstreamError(`豆包 CLI 执行失败：${t.slice(0, 400) || '无详细输出'}`, undefined, false, { kind: 'upstream' })
}
