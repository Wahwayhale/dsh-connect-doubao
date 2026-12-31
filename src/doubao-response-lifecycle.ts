import type { ServerResponse } from 'node:http'
import { resolveTurnIdleTimeoutMs } from './doubao-cli-transport.ts'

// Bound only the final loopback write, even when upstream idle is unlimited.
const FLUSH_TIMEOUT_MS = 30_000

interface RequestLifecycle {
  signal: AbortSignal
  onActivity: () => void
  stopIdle: () => void
  clientGone: () => boolean
  /** End a successful response and wait for local flush, not a peer acknowledgement. */
  deliver: (signal: AbortSignal, end: () => void) => Promise<void>
  release: () => void
}

/** Abort on disconnect or upstream silence; release all listeners on finish or close. */
export function createRequestLifecycle(
  res: ServerResponse,
  options: { idleMs?: number; deferIdle?: boolean } = {},
): RequestLifecycle {
  const idleMs = options.idleMs ?? resolveTurnIdleTimeoutMs()
  let watching = idleMs > 0
  const abort = new AbortController()
  let gone = false
  let state: 'open' | 'ending' | 'settled' = 'open'
  const disconnected = () => res.destroyed || res.socket?.destroyed
  const terminal = Promise.withResolvers<boolean>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const disarm = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  /** Reset the watchdog: an upstream delta is proof of life. */
  const onActivity = (): void => {
    disarm()
    if (!watching || abort.signal.aborted) return
    timer = setTimeout(() => {
      abort.abort(new DOMException(
        `豆包 ${Math.ceil(idleMs / 1000)} 秒内没有返回任何数据，已中止本次请求。`, 'TimeoutError',
      ))
    }, idleMs)
    timer.unref?.()
  }
  // Once the model returns, rendering and pacing still need cancellation,
  // but they are not upstream silence and must not spend the idle budget.
  const stopIdle = (): void => {
    watching = false
    disarm()
  }
  const settle = (finished: boolean): void => {
    if (state === 'settled') return
    state = 'settled'
    stopIdle()
    res.off('close', onClose)
    res.off('error', onError)
    res.off('finish', onFinish)
    terminal.resolve(finished)
  }
  const release = () => settle(false)
  const onClose = () => {
    gone = true
    release()
    abort.abort()
  }
  const onError = () => {
    onClose()
    if (!res.destroyed) res.destroy()
  }
  // A destroyed socket can run the queued write callback and emit finish
  // before close. Check it before Node's own finish listener detaches it.
  const onFinish = () => disconnected() ? onClose() : settle(true)
  res.prependOnceListener('finish', onFinish)
  res.once('close', onClose)
  res.once('error', onError)
  if (disconnected()) onClose()
  else if (!options.deferIdle) onActivity()

  async function deliver(signal: AbortSignal, end: () => void): Promise<void> {
    signal.throwIfAborted()
    abort.signal.throwIfAborted()
    if (state !== 'open' || res.writableEnded) throw new Error('Response already ended')
    state = 'ending'
    stopIdle()
    // A connected client can stop reading without ever emitting close.
    const deadline = setTimeout(() => {
      release()
      abort.abort(new DOMException('Response flush timed out', 'TimeoutError'))
    }, FLUSH_TIMEOUT_MS)
    deadline.unref?.()
    // A task cancellation or plugin reset can also win while end() is draining.
    // Subscribe before writing: even synchronous finish/close must be observed.
    signal.addEventListener('abort', release, { once: true })
    try {
      if (disconnected()) onClose()
      else end()
      if (!await terminal.promise) throw signal.reason ?? abort.signal.reason ?? new Error('Response not flushed')
    } catch (error) {
      // Never send a second response or leave a cancelled write in the socket.
      if (!res.destroyed) res.destroy()
      throw error
    } finally {
      clearTimeout(deadline)
      signal.removeEventListener('abort', release)
      release()
    }
  }
  return { signal: abort.signal, onActivity, stopIdle, clientGone: () => gone, deliver, release }
}
