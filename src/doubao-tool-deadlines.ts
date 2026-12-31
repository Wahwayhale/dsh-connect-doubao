import { DoubaoUpstreamError } from './doubao-types.ts'

/** Silent builds may outlast the normal chat idle budget. Bound individual
 * tools, not a whole turn, the queue wait, or a chain of tools. */
export const DEFAULT_TOOL_TIMEOUT_MS = 2 * 60 * 60 * 1000

/** Node turns out-of-range timeouts into 1 ms. Only an explicit zero opts out. */
export function parseCliTimeoutMs(value: string | undefined, fallback: number): number {
  const raw = value?.trim()
  if (!raw || !/^\d+$/.test(raw)) return fallback
  const ms = Number(raw)
  return ms <= 2_147_483_647 ? ms : fallback
}

export function resolveToolTimeoutMs(): number {
  return parseCliTimeoutMs(process.env.DSH_DOUBAO_TOOL_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS)
}

interface PendingCall<T> {
  data: T | undefined
  timer?: NodeJS.Timeout
}

/** ACP and stream-json share the same per-call deadline. Progress reports
 * and duplicate starts never extend it. Unkeyed CLI results pair in order. */
export class PendingCliTools<T = undefined> {
  private readonly timeoutMs = resolveToolTimeoutMs()
  private readonly calls = new Map<string | symbol, PendingCall<T>>()
  private readonly anonymous = new Set<string | symbol>()
  private readonly namedBlocks = new Set<string>()
  private readonly unconfirmed = new Set<symbol>()
  private stopped = false

  constructor(private readonly expire: (error: DoubaoUpstreamError) => void) {}

  get size(): number { return this.calls.size }

  start(id: unknown, data?: T, source?: 'block' | 'summary' | 'single-summary'): void {
    const named = typeof id === 'string' && id ? id : undefined
    // Exact IDs win. Otherwise match one outstanding anonymous block in wire
    // order, retaining its original clock even if the summary supplies an ID.
    const provisional = (source === 'summary' || source === 'single-summary') && !(named && this.calls.has(named))
      ? this.unconfirmed.values().next().value : undefined
    // The reverse is possible too: only the streamed block has an ID. Don't
    // guess between siblings; accept either form of receipt for a lone match.
    const soleBlock = source === 'single-summary' && !named && !provisional && this.namedBlocks.size === 1
      ? this.namedBlocks.values().next().value : undefined
    const key = named ?? provisional ?? soleBlock ?? Symbol()
    if (soleBlock) this.anonymous.add(soleBlock)
    if (typeof key === 'string' && source !== 'block') this.namedBlocks.delete(key)
    if (provisional !== undefined) {
      this.unconfirmed.delete(provisional)
      if (named) {
        this.calls.set(named, this.calls.get(provisional)!)
        this.calls.delete(provisional)
        this.anonymous.delete(provisional)
      }
    }
    const previous = this.calls.get(key)
    if (previous) {
      // An assistant summary may supply a name omitted by content_block_start.
      if (data !== undefined) previous.data = data
      return
    }
    if (typeof key === 'symbol') {
      this.anonymous.add(key)
      if (source === 'block') this.unconfirmed.add(key)
    } else if (source === 'block') {
      this.namedBlocks.add(key)
    }
    const call: PendingCall<T> = { data }
    this.calls.set(key, call)
    if (this.stopped || this.timeoutMs === 0) return
    call.timer = setTimeout(() => {
      this.disarm()
      // A remote operation may have committed. A network failure here could
      // tell the host to repeat that operation, so surface a local rejection.
      this.expire(new DoubaoUpstreamError(
        `豆包 CLI 单个工具执行超时（${this.timeoutMs} 毫秒）。本轮不会自动重放，请先核对云端执行结果。`,
        undefined, false, { kind: 'upstream', local: true },
      ))
    }, this.timeoutMs)
    call.timer.unref()
  }

  complete(id: unknown): T | undefined {
    const key = typeof id === 'string' && id ? id : this.anonymous.values().next().value
    if (key === undefined) return
    const call = this.calls.get(key)
    if (!call) return
    clearTimeout(call.timer)
    this.calls.delete(key)
    this.anonymous.delete(key)
    if (typeof key === 'symbol') this.unconfirmed.delete(key)
    else this.namedBlocks.delete(key)
    return call.data
  }

  /** On exit the bounded stdio drain owns the clock, but late upload receipts
   * still need the original call's metadata until the stream closes. */
  disarm(): void {
    this.stopped = true
    for (const call of this.calls.values()) clearTimeout(call.timer)
  }

  clear(): void {
    this.disarm()
    this.calls.clear()
    this.anonymous.clear()
    this.unconfirmed.clear()
    this.namedBlocks.clear()
  }
}
