/**
 * Pacing and back-off against upstream risk control.
 *
 * A bare `710022004` (or HTTP 429) means upstream refused this account right
 * now. Poking it again every minute — or again right after a host restart —
 * only keeps the account in the refusal state. The pause therefore escalates
 * with consecutive refusals (60s → 5m → 15m → 1h), is persisted to disk, is
 * cleared by the first successful turn, and the normal gap between model
 * requests carries a little random jitter so the cadence is not a metronome.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import {
  checkModelAvailability,
  clearRiskCircuit,
  describeDoubaoFailure,
  modelThrottleRemainingMs,
  modelThrottleStrikes,
  streamChat,
} from '../src/doubao-upstream.ts'

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, 'test-value'])),
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const SUCCESS = frame('STREAM_CHUNK', {
  content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'ok' } } }] },
}) + frame('SSE_REPLY_END', {})

function refusal(): Response {
  return new Response(
    'id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify({ error_code: 710022004, error_msg: 'rate limit' }) + '\n\n',
    { status: 200 },
  )
}

let directory = ''
let riskPath = ''
let throttlePath = ''
let clock = Date.now()

beforeEach(() => {
  clock += 10 * 86_400_000
  vi.useFakeTimers({ toFake: ['Date'], now: clock })
  directory = mkdtempSync(join(tmpdir(), 'doubao-pacing-'))
  riskPath = join(directory, 'circuit.json')
  throttlePath = join(directory, '.throttle-circuit.json')
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = riskPath
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  process.env.DSH_DOUBAO_INTERVAL_JITTER_MS = '0'
  delete process.env.DSH_DOUBAO_TASK
  // A fresh process starts with no in-memory pause; the files are per-test too.
  clearRiskCircuit()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearRiskCircuit()
  rmSync(directory, { recursive: true, force: true })
  delete process.env.DSH_DOUBAO_BROWSER_RELAY
  delete process.env.DSH_DOUBAO_RISK_STATE_PATH
  delete process.env.DSH_DOUBAO_RISK_COOLDOWN_MS
  delete process.env.DSH_DOUBAO_MIN_INTERVAL_MS
  delete process.env.DSH_DOUBAO_INTERVAL_JITTER_MS
})

describe('escalating request pause', () => {
  it('waits 60s, 5m, 15m, then 1h across consecutive bare 710022004 refusals', async () => {
    const send = vi.fn(async () => refusal())
    vi.stubGlobal('fetch', send)
    const expected = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 60 * 60_000]
    for (const [index, wait] of expected.entries()) {
      const error = await streamChat(`turn ${index}`, { credentials }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code: 710022004, local: false })
      expect(modelThrottleStrikes()).toBe(index + 1)
      const remaining = modelThrottleRemainingMs()
      expect(remaining).toBeGreaterThan(wait - 1_000)
      expect(remaining).toBeLessThanOrEqual(wait)
      if (index < expected.length - 1) vi.setSystemTime(Date.now() + wait)
    }
    expect(send).toHaveBeenCalledTimes(5)

    // The fifth refusal still left a full hour on the clock.
    await expect(streamChat('blocked', { credentials })).rejects.toMatchObject({ local: true })
    expect(send).toHaveBeenCalledTimes(5)
  })

  it('survives a restart: a persisted pause blocks before any upstream call', async () => {
    // Simulate a previous process that was refused twice: in-memory state is
    // empty, only the state file remembers.
    clearRiskCircuit()
    writeFileSync(throttlePath, JSON.stringify({
      until: Date.now() + 120_000,
      strikes: 2,
      updatedAt: new Date().toISOString(),
    }), 'utf8')

    expect(modelThrottleRemainingMs()).toBe(120_000)
    expect(modelThrottleStrikes()).toBe(2)
    let message = ''
    try {
      checkModelAvailability()
    } catch (error) {
      message = describeDoubaoFailure(error)
    }
    expect(message).toContain('本轮未发送')
    expect(message).toContain('连续第 2 次')
    expect(message).toContain('120 秒')

    const send = vi.fn(async () => new Response(SUCCESS))
    vi.stubGlobal('fetch', send)
    await expect(streamChat('blocked', { credentials })).rejects.toMatchObject({ local: true })
    expect(send).not.toHaveBeenCalled()

    // Once the persisted deadline passes, the next turn may go out again.
    vi.setSystemTime(Date.now() + 120_000)
    expect((await streamChat('after pause', { credentials })).text).toBe('ok')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('honours a Retry-After longer than the ladder step', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', {
      status: 429,
      headers: { 'retry-after': '600' },
    })))
    await expect(streamChat('busy', { credentials })).rejects.toMatchObject({ httpStatus: 429 })
    expect(modelThrottleStrikes()).toBe(1)
    expect(modelThrottleRemainingMs()).toBe(600_000)
  })

  it('a successful turn clears both the pause and the strike count', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => refusal()))
    await expect(streamChat('first', { credentials })).rejects.toMatchObject({ code: 710022004 })
    expect(modelThrottleStrikes()).toBe(1)
    expect(modelThrottleRemainingMs()).toBeGreaterThan(0)

    vi.setSystemTime(Date.now() + 60_000)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SUCCESS, { status: 200 })))
    expect((await streamChat('second', { credentials })).text).toBe('ok')
    expect(modelThrottleStrikes()).toBe(0)
    expect(modelThrottleRemainingMs()).toBe(0)

    // The next refusal starts the ladder over instead of resuming at 5m.
    vi.stubGlobal('fetch', vi.fn(async () => refusal()))
    await expect(streamChat('third', { credentials })).rejects.toMatchObject({ code: 710022004 })
    expect(modelThrottleStrikes()).toBe(1)
    expect(modelThrottleRemainingMs()).toBeLessThanOrEqual(60_000)
  })
})

describe('request jitter', () => {
  it('adds 0..jitter ms on top of the minimum interval, never less', async () => {
    vi.useFakeTimers({ now: clock, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '25'
    process.env.DSH_DOUBAO_INTERVAL_JITTER_MS = '30'
    const starts: number[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      starts.push(Date.now())
      return new Response(SUCCESS, { status: 200 })
    }))
    const first = streamChat('one', { credentials })
    await vi.advanceTimersByTimeAsync(0)
    expect(starts).toHaveLength(1)

    const second = streamChat('two', { credentials })
    await vi.advanceTimersByTimeAsync(24)
    expect(starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(31)
    expect(starts).toHaveLength(2)
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(25)
    expect(starts[1]! - starts[0]!).toBeLessThanOrEqual(55)
    await Promise.all([first, second])
  })
})
