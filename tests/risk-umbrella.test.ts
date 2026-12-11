/**
 * `710022004` is an umbrella code, and the two meanings must NOT share a
 * verdict:
 *
 *   extra.decision = {type:'verify', subtype:'slide'}  -> a real slider CAPTCHA,
 *                                                        human only, 1h cooldown;
 *   no decision block                                  -> an upstream throttle
 *                                                        that clears on its own,
 *                                                        and must NOT lock the
 *                                                        plugin for an hour.
 *
 * Before this distinction existed, a model-level throttle was reported as
 * "go clear the slider", which sent people to a CAPTCHA that never appeared.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { classifyDoubaoFailure, describeDoubaoFailure, riskCircuitRemainingMs, streamChat } from '../src/doubao-upstream.ts'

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
const THROTTLE = { error_code: 710022004, error_msg: 'rate limit' }

let directory = ''
let statePath = ''

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'doubao-umbrella-'))
  statePath = join(directory, 'circuit.json')
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = statePath
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '60000'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  delete process.env.DSH_DOUBAO_TASK
})

afterEach(() => {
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
  it('treats a decision-verified turn as the slider challenge', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamError(SLIDER)))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: true })
    expect(classifyDoubaoFailure(error as never)).toBe('rate_limited')
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
    expect(describeDoubaoFailure(error)).toContain('--verify')
  })

  it('treats a turn with no decision block as a throttle, not a slider', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamError(THROTTLE)))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: false })
    expect(classifyDoubaoFailure(error as never)).toBe('upstream')
    // The hour-long local lock is what turned a hiccup into an outage.
    expect(riskCircuitRemainingMs()).toBe(0)
    const message = describeDoubaoFailure(error)
    expect(message).not.toContain('人机验证（滑块）')
    expect(message).toContain('710022004')
  })
})
