/**
 * Code 710022004 alone does not confirm why a request was declined.
 * Only an explicit slider decision warrants a verification prompt and cooldown.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { classifyDoubaoFailure, clearRiskCircuit, describeDoubaoFailure, DoubaoUpstreamError, isRetryableFailure, riskCircuitRemainingMs, streamChat } from '../src/doubao-upstream.ts'
import { createDoubaoShim } from '../src/doubao-shim.ts'

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, 'test-value'])),
}

function streamError(payload: Record<string, unknown>): Response {
  return new Response(
    'id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify(payload) + '\n\n',
    { status: 200 },
  )
}

const SLIDER = {
  error_code: 710022004,
  error_msg: 'rate limit',
  extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'slide' } },
}
const SEMANTIC_REASONING = {
  error_code: 710022004,
  error_msg: 'rate limit',
  extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'semantic_reasoning' } },
}
const THROTTLE = { error_code: 710022004, error_msg: 'rate limit' }

let directory = ''
let statePath = ''
let clock = Date.now()

beforeEach(() => {
  // A case can advance by 90s and receive another 90s Retry-After.
  clock += 300_000
  vi.useFakeTimers({ toFake: ['Date'], now: clock })
  directory = mkdtempSync(join(tmpdir(), 'doubao-umbrella-'))
  statePath = join(directory, 'circuit.json')
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = statePath
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '60000'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  delete process.env.DSH_DOUBAO_TASK
  // Fresh process state for every case: the escalating pause is in-memory AND
  // persisted, and a case that ended on a 5-minute strike must not leak it.
  clearRiskCircuit()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  rmSync(directory, { recursive: true, force: true })
  for (const name of [
    'DSH_DOUBAO_BROWSER_RELAY',
    'DSH_DOUBAO_RISK_STATE_PATH',
    'DSH_DOUBAO_RISK_COOLDOWN_MS',
    'DSH_DOUBAO_MIN_INTERVAL_MS',
    'DSH_DOUBAO_TASK',
  ]) delete process.env[name]
})

describe('710022004 umbrella code', () => {
  it.each([
    SLIDER,
    { ...SLIDER, error_code: '710022004', extra: JSON.stringify({ decision: JSON.stringify(SLIDER.extra.decision) }) },
  ])('recognizes structured and JSON-encoded slider decisions %#', async (payload) => {
    vi.stubGlobal('fetch', vi.fn(async () => streamError(payload)))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: true })
    expect(classifyDoubaoFailure(error as never)).toBe('rate_limited')
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
    expect(describeDoubaoFailure(error)).toContain('--verify')
  })

  it.each([
    SEMANTIC_REASONING,
    { ...SEMANTIC_REASONING, error_code: '710022004', extra: JSON.stringify({ decision: JSON.stringify(SEMANTIC_REASONING.extra.decision) }) },
  ])('recognizes structured and JSON-encoded semantic_reasoning verification decisions %#', async (payload) => {
    vi.stubGlobal('fetch', vi.fn(async () => streamError(payload)))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: true, verifySubtype: 'semantic_reasoning' })
    expect(classifyDoubaoFailure(error as never)).toBe('rate_limited')
    expect(isRetryableFailure(error)).toBe(false)
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
    const message = describeDoubaoFailure(error)
    expect(message).toContain('语义推理')
    expect(message).toContain('710022004')
    expect(message).toContain('--verify')
    expect(message).not.toMatch(/滑块|原因未明/)
  })

  it('keeps a refusal with no verification evidence out of the slider cooldown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamError(THROTTLE)))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: false })
    expect(classifyDoubaoFailure(error as never)).toBe('upstream')
    // The hour-long local lock is what turned a hiccup into an outage.
    expect(riskCircuitRemainingMs()).toBe(0)
    const message = describeDoubaoFailure(error)
    expect(message).not.toContain('人机验证（滑块）')
    expect(message).toContain('710022004')
    expect(message).not.toMatch(/--verify|--resume|extra[.]decision|那是上游限流/)
    expect(isRetryableFailure(error)).toBe(false)
  })

  it('does not infer a challenge from an unannotated error code', () => {
    const error = new DoubaoUpstreamError('error', 710022004)
    expect(classifyDoubaoFailure(error)).toBe('upstream')
    expect(describeDoubaoFailure(error)).toContain('710022004')
  })

  it('stops the queue on a refusal and waits for a new request after the pause', async () => {
    const upstream = vi.fn(async () => streamError(THROTTLE))
    vi.stubGlobal('fetch', upstream)
    const [first, pending] = await Promise.allSettled([
      streamChat('first', { credentials }), streamChat('queued', { credentials }),
    ])
    expect(first).toMatchObject({ status: 'rejected', reason: { code: 710022004, local: false } })
    expect(pending).toMatchObject({ status: 'rejected', reason: { local: true, rateLimited: false } })
    vi.setSystemTime(clock + 59_999)
    const local = await streamChat('early', { credentials }).catch(error => error)
    expect(describeDoubaoFailure(local)).toContain('本轮未发送')
    expect(describeDoubaoFailure(local)).not.toMatch(/--verify|--resume/)
    vi.setSystemTime(clock + 60_000)
    expect(upstream).toHaveBeenCalledTimes(1)
    await expect(streamChat('manual', { credentials })).rejects.toMatchObject({ local: false })
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it.each(['seconds', 'date'])('respects a longer HTTP Retry-After (%s)', async (format) => {
    const deadline = Math.floor(clock / 1000) * 1000 + 90_000
    const upstream = vi.fn(async () => new Response('', {
      status: 429,
      headers: { 'retry-after': format === 'seconds' ? '90' : new Date(deadline).toUTCString() },
    }))
    vi.stubGlobal('fetch', upstream)
    await expect(streamChat('busy', { credentials })).rejects.toMatchObject({ httpStatus: 429 })
    vi.setSystemTime(deadline - 1)
    await expect(streamChat('early', { credentials })).rejects.toMatchObject({ local: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    vi.setSystemTime(clock + 90_000)
    await expect(streamChat('later', { credentials })).rejects.toMatchObject({ httpStatus: 429 })
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it.each([
    { error_code: '710022004', error_msg: 'rate limit' },
    { ...THROTTLE, extra: { decision: { type: 'unknown' } } },
    { ...THROTTLE, extra: { decision: { type: 'verify', subtype: 'slide' } } },
    { ...THROTTLE, extra: { decision: { from: 'other', type: 'verify', subtype: 'slide' } } },
    { ...THROTTLE, extra: { decision: { type: 'verify', subtype: 'semantic_reasoning' } } },
    { ...THROTTLE, extra: { decision: { from: 'other', type: 'verify', subtype: 'semantic_reasoning' } } },
    { ...THROTTLE, extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'other' } } },
    { ...THROTTLE, extra: { decision: 'unrecognized' } },
  ])('handles ambiguous feedback without claiming a slider or a missing field %#', async (payload) => {
    const upstream = vi.fn(async () => streamError(payload))
    vi.stubGlobal('fetch', upstream)
    const failure = await streamChat('hi', { credentials }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 710022004, rateLimited: false })
    expect(describeDoubaoFailure(failure)).not.toMatch(/--verify|extra[.]decision|rate limit/i)
    expect(riskCircuitRemainingMs()).toBe(0)
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('returns a non-retryable failure to the host, stream=%s', async (stream) => {
    const localFetch = globalThis.fetch
    const upstream = vi.fn(async () => streamError(THROTTLE))
    vi.stubGlobal('fetch', async (url: string | URL) => String(url).includes('/chat/completion')
      ? upstream() : Response.json({ code: 0, data: {} }))
    const shim = createDoubaoShim({ resolveCredentials: () => credentials })
    try {
      const response = await localFetch(await shim.baseUrl() + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ stream, model: '0', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const body = await response.text()
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(response.status).toBe(stream ? 200 : 409)
      if (!stream) expect(response.headers.get('x-should-retry')).toBe('false')
      expect(body).toContain('DOUBAO_REQUEST_REJECTED')
      expect(body).toContain('710022004')
      expect(body).toContain('几分钟')
      expect(body).not.toMatch(/extra[.]decision|--verify|--resume|rate limit|SERVER|RISK_CHALLENGE/i)
      if (stream) expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true)
    } finally {
      await shim.close()
    }
  })

  it.each([false, true])('returns RISK_CHALLENGE and opens cooldown for verify/semantic_reasoning, stream=%s', async (stream) => {
    const localFetch = globalThis.fetch
    const upstream = vi.fn(async () => streamError(SEMANTIC_REASONING))
    vi.stubGlobal('fetch', async (url: string | URL) => String(url).includes('/chat/completion')
      ? upstream() : Response.json({ code: 0, data: {} }))
    const shim = createDoubaoShim({ resolveCredentials: () => credentials })
    try {
      const response = await localFetch(await shim.baseUrl() + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ stream, model: '0', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const body = await response.text()
      expect(upstream).toHaveBeenCalledTimes(1)
      // `KIND_STATUS.rate_limited` intentionally uses 409 rather than 429 so the host will not retry.
      expect(response.status).toBe(stream ? 200 : 409)
      if (!stream) expect(response.headers.get('x-should-retry')).toBe('false')
      expect(body).toContain('RISK_CHALLENGE')
      expect(body).toContain('710022004')
      expect(body).toContain('语义推理')
      expect(body).toContain('--verify')
      expect(body).not.toMatch(/DOUBAO_REQUEST_REJECTED|原因未明|滑块/)
      expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
      if (stream) expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true)
    } finally {
      await shim.close()
    }
  })
})
