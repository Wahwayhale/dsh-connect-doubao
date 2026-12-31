/**
 * Cancellation reaches the upstream socket, and a silent stream has a way out.
 *
 * The response object is faked down to the members the lifecycle touches;
 * the point is the contract, not HTTP plumbing: a client that leaves aborts the
 * turn, a response that already finished does not, and a stream that stops
 * sending is aborted after the idle window instead of holding the request open
 * until the host gives up.
 */
import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequestLifecycle } from '../src/doubao-shim.ts'

class FakeResponse extends EventEmitter {
  writableEnded = false
  destroyed = false
  socket: { destroyed: boolean } | null = { destroyed: false }
  destroy = vi.fn(() => { this.destroyed = true })
}

function fakeRes(): { res: ServerResponse; fake: FakeResponse } {
  const fake = new FakeResponse()
  return { res: fake as unknown as ServerResponse, fake }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  vi.useRealTimers()
})

describe('request lifecycle', () => {
  it('aborts upstream when the client hangs up', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10_000 })
    expect(lifecycle.signal.aborted).toBe(false)

    fake.emit('close')
    expect(lifecycle.signal.aborted).toBe(true)
    expect(lifecycle.clientGone()).toBe(true)
    lifecycle.release()
  })

  it('does not abort when close follows a finished response', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10_000 })
    fake.writableEnded = true
    fake.emit('finish')
    fake.emit('close')
    expect(lifecycle.signal.aborted).toBe(false)
    expect(lifecycle.clientGone()).toBe(false)
  })

  it('treats close after end but before finish as a disconnect, even if finish arrives late', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 0 })
    fake.writableEnded = true
    fake.emit('close')
    fake.emit('finish')
    expect(lifecycle.clientGone()).toBe(true)
    expect(lifecycle.signal.aborted).toBe(true)
    expect(fake.listenerCount('finish')).toBe(0)
  })

  it('checks the socket before Node detaches it on finish, even without a response close', async () => {
    const { res, fake } = fakeRes()
    fake.once('finish', () => { fake.socket = null })
    const lifecycle = createRequestLifecycle(res, { idleMs: 0 })
    const delivery = lifecycle.deliver(lifecycle.signal, () => {
      fake.writableEnded = true
      fake.socket = { destroyed: true }
      fake.emit('finish')
    })
    await expect(delivery).rejects.toMatchObject({ name: 'AbortError' })
    expect(lifecycle.clientGone()).toBe(true)
    expect(fake.eventNames()).toEqual([])
  })

  it.each(['error', 'throw'])('cleans up a failed end without a second write (%s)', async mode => {
    vi.useFakeTimers()
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res)
    const error = new Error('write failed')
    const end = vi.fn(() => {
      if (mode === 'throw') throw error
      fake.emit('error', error)
    })
    const delivery = lifecycle.deliver(lifecycle.signal, end)
    if (mode === 'throw') await expect(delivery).rejects.toBe(error)
    else await expect(delivery).rejects.toMatchObject({ name: 'AbortError' })
    expect(end).toHaveBeenCalledOnce()
    expect(fake.destroy).toHaveBeenCalledOnce()
    expect(fake.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds a stalled final write independently of upstream idle and ignores late finish', async () => {
    vi.useFakeTimers()
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 0 })
    const task = new AbortController()
    const delivery = lifecycle.deliver(task.signal, () => { fake.writableEnded = true })
    lifecycle.onActivity()
    vi.advanceTimersByTime(30_000)
    await expect(delivery).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(lifecycle.signal.reason).toMatchObject({ name: 'TimeoutError' })
    expect(fake.eventNames()).toEqual([])
    fake.emit('finish')
    task.abort()
    expect(fake.destroy).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('only ends once and clears the drain deadline on synchronous finish', async () => {
    vi.useFakeTimers()
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10 })
    const end = vi.fn(() => { fake.emit('finish') })
    await lifecycle.deliver(lifecycle.signal, end)
    await expect(lifecycle.deliver(lifecycle.signal, end)).rejects.toThrow()
    expect(end).toHaveBeenCalledOnce()
    expect(fake.destroy).not.toHaveBeenCalled()
    expect(fake.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives up on a stream that stops sending', async () => {
    const { res } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 5 })
    await sleep(20)
    expect(lifecycle.signal.aborted).toBe(true)
    expect((lifecycle.signal.reason as Error).message).toMatch(/没有返回任何数据/)
    lifecycle.release()
  })

  it('keeps waiting while upstream keeps talking', () => {
    vi.useFakeTimers()
    const { res } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 20 })
    // A delta every 5ms is proof of life; fake timers keep this assertion
    // independent of the host test runner's scheduling latency.
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(5)
      expect(lifecycle.signal.aborted).toBe(false)
      lifecycle.onActivity()
    }
    lifecycle.release()
    vi.advanceTimersByTime(30)
    // release disarms: nothing fires after the request is over.
    expect(lifecycle.signal.aborted).toBe(false)
  })

  it('ignores late activity after finish and does not leave a watchdog behind', () => {
    vi.useFakeTimers()
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 100 })
    fake.emit('finish')
    lifecycle.onActivity()
    vi.advanceTimersByTime(200)
    expect(lifecycle.signal.aborted).toBe(false)
    expect(fake.listenerCount('close')).toBe(0)
  })

  it('stops listening once released', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10_000 })
    lifecycle.release()
    fake.emit('close')
    expect(lifecycle.signal.aborted).toBe(false)
  })
})