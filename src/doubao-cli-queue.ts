/** One FIFO for ACP, stream-json and other CLI commands that share the account. */
import { addAbortListener } from 'node:events'
import type { StreamCallbacks } from './doubao-types.ts'

export function abortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

// Set iteration is FIFO and includes arrivals during an await. Unlike a promise
// chain, it lets a cancelled waiter unlink itself without waiting for the head.
const waitingCliTurns = new Set<() => Promise<void>>()
let drainingCliTurns = false

async function drainCliTurns(): Promise<void> {
  drainingCliTurns = true
  await Promise.resolve() // Preserve asynchronous dispatch, even for the first turn.
  for (const run of waitingCliTurns) {
    waitingCliTurns.delete(run)
    // Only the transport settling releases the account, never a waiter's abort.
    await run()
  }
  drainingCliTurns = false
}

export function enqueueCliTurn<T>(
  fn: () => Promise<T>, signal?: AbortSignal, onQueueWait?: StreamCallbacks['onQueueWait'],
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError())
  const queuedAt = onQueueWait ? performance.now() : 0
  return new Promise<T>((resolve, reject) => {
    const leaveQueue = (): void => {
      listener?.[Symbol.dispose]()
      try { onQueueWait?.(Math.round(performance.now() - queuedAt)) } catch { /* Telemetry must not trigger a replay. */ }
    }
    const run = async (): Promise<void> => {
      leaveQueue()
      try {
        if (signal?.aborted) throw abortError()
        resolve(await fn())
      } catch (error) { reject(error) }
    }
    const listener = signal && addAbortListener(signal, () => {
      if (!waitingCliTurns.delete(run)) return
      leaveQueue()
      reject(abortError())
    })
    waitingCliTurns.add(run)
    if (!drainingCliTurns) void drainCliTurns()
  })
}
