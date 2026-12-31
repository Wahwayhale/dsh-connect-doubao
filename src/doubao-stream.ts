import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { createToolProseFilter, type InboundTool } from './doubao-tools.ts'
import type { StreamCallbacks } from './doubao-types.ts'
import type { UsageBreakdown } from './doubao-tokens.ts'

/** Only final-only transports need the legacy DSH burst pacing. Never delay a live delta. */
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
  if (maxParts <= 1) return [text]
  const cps = Array.from(text)
  const n = Math.max(1, Math.min(Math.floor(maxParts), cps.length))
  if (n <= 1) return [text]
  const per = Math.ceil(cps.length / n)
  const out: string[] = []
  for (let i = 0; i < cps.length; i += per) out.push(cps.slice(i, i + per).join(''))
  return out
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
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

interface WireToolCall {
  id: string
  type: string
  function: { name: string; arguments: string }
}

/**
 * Keep exactly the prefix that left the socket. A terminal summary can extend
 * that prefix, but cannot replace it or cause a second copy to be appended.
 */
function liveChannel(emit: (text: string) => void) {
  let sent = ''
  let high = ''
  return {
    push(piece: string) {
      if (!piece) return
      const text = high + piece
      high = /[\uD800-\uDBFF]$/.test(text) ? text.slice(-1) : ''
      const safe = high ? text.slice(0, -1) : text
      if (!safe) return
      sent += safe
      emit(safe)
    },
    reconcile: (final: string) => final.startsWith(sent + high) ? final : sent + high,
    tail: (final: string) => final.slice(sent.length),
  }
}

/** Start SSE immediately, but do not announce the assistant role until actual output. */
export function openCompletionStream(
  res: ServerResponse, model: string, signal: AbortSignal,
  tools: readonly InboundTool[] | undefined, heartbeatMs: number,
) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive',
  })
  res.flushHeaders()
  const header = {
    id: `doubao-${randomBytes(8).toString('hex')}`, object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000), model,
  }
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
  }, heartbeatMs)
  heartbeat.unref()
  const send = (frame: unknown) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(frame)}\n\n`)
  }
  const chunk = (delta: object, finish_reason: string | null = null) => {
    send({ ...header, choices: [{ index: 0, delta, finish_reason }] })
  }
  let firstTokenAt: number | undefined
  const emit = (delta: object) => {
    if (firstTokenAt === undefined) {
      firstTokenAt = Date.now()
      chunk({ role: 'assistant' })
    }
    chunk(delta)
  }
  const prose = liveChannel(content => emit({ content }))
  const thoughts = liveChannel(reasoning_content => emit({ reasoning_content }))
  const filter = tools && createToolProseFilter(tools)
  let rawText = ''
  const callbacks: StreamCallbacks = {
    onThinking: thoughts.push,
    onText(piece) {
      rawText += piece
      prose.push(filter ? filter(piece) : piece)
    },
  }
  return {
    callbacks,
    rawText: () => rawText,
    reconcileText: prose.reconcile,
    reconcileReasoning: thoughts.reconcile,
    get firstTokenAt() { return firstTokenAt },
    async finish(
      content: string, reasoning: string, calls: readonly WireToolCall[], usage: UsageBreakdown, includeUsage: boolean,
    ) {
      // A live turn already has a real decode window. Only pace transports
      // that sent no deltas at all, including coalesced tool-only replies.
      const windowMs = firstTokenAt === undefined && !rawText
        ? computePacedWindowMs(usage.completionTokens, calls.length > 0) : 0
      const tail: object[] = []
      for (const reasoning_content of splitTextForPacing(thoughts.tail(reasoning), Math.min(12, Math.ceil(windowMs / 200)))) {
        tail.push({ reasoning_content })
      }
      for (const piece of splitTextForPacing(prose.tail(content), Math.min(24, Math.ceil(windowMs / 140)))) {
        tail.push({ content: piece })
      }
      calls.forEach((call, index) => tail.push({ tool_calls: [{ index, ...call }] }))
      const start = Date.now()
      for (const [i, delta] of tail.entries()) {
        if (windowMs > 0 && i > 0) {
          await sleepWithSignal(start + Math.round(windowMs * i / (tail.length - 1)) - Date.now(), signal)
        }
        signal.throwIfAborted()
        emit(delta)
      }
      if (windowMs > 0 && tail.length === 1) await sleepWithSignal(start + windowMs - Date.now(), signal)
      signal.throwIfAborted()
      chunk({}, calls.length > 0 ? 'tool_calls' : 'stop')
      if (includeUsage) send({ ...header, choices: [], usage: usage.openai })
    },
    fail(code: string, message: string) {
      send({ error: { message, type: code, code } })
      if (!res.writableEnded && !res.destroyed) res.end('data: [DONE]\n\n')
    },
    dispose() { clearInterval(heartbeat) },
  }
}
