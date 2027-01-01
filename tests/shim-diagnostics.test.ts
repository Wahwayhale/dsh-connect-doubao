import { existsSync, readFileSync, rmSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDoubaoShim, type DoubaoShim, type DoubaoShimOptions } from '../src/doubao-shim.ts'
import { DIAGNOSTICS_ENV, DIAGNOSTICS_LOG_FILE } from '../src/doubao-diagnostics.ts'
import { dshHomePath } from '../src/dsh-home.ts'

const logPath = (): string => dshHomePath(DIAGNOSTICS_LOG_FILE)
const tools = [{ type: 'function', function: { name: 'echo', parameters: { type: 'object' } } }]
const MODEL = 'person-deepseek-v4-1-flash-261017'
let shim: DoubaoShim | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await shim?.close()
  shim = undefined
  rmSync(logPath(), { force: true, recursive: true })
})

function records(): Array<Record<string, unknown>> {
  return readFileSync(logPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function request(
  chatImpl: NonNullable<DoubaoShimOptions['chatImpl']>,
  body: Record<string, unknown> = {},
) {
  shim = createDoubaoShim({
    chatImpl,
    resolveCredentials: () => ({ ok: false, pairs: new Map(), header: '' }),
    modelsProvider: () => [],
  })
  return fetch(`${await shim.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'PROMPT_SECRET_7f3a' }], stream: false, ...body }),
  })
}

const ok = (text = 'ok') => async () => ({ text, thinking: false, images: [], conversationId: 'thread' })

describe('shim diagnostics', () => {
  it('writes nothing when the flag is off', async () => {
    const response = await request(ok(), { model: MODEL, tools })
    expect(response.status).toBe(200)
    await response.text()
    expect(existsSync(logPath())).toBe(false)
  })

  it('records estimated input tokens, window and reserve without prompt text', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const secret = 'PROMPT_SECRET_7f3a'
    const response = await request(ok(), { model: MODEL, messages: [{ role: 'user', content: secret }] })
    expect(response.status).toBe(200)
    await response.text()
    const budget = records().find(r => r.event === 'context-budget')
    expect(budget).toMatchObject({
      model: MODEL,
      contextWindow: 300_000,
      outputReserve: 8_192,
      transcriptMessages: 1,
      sentMessages: 1,
      droppedMessages: 0,
      truncated: false,
      budgetTriggered: false,
    })
    expect(typeof budget!.estimatedContextTokens).toBe('number')
    expect(budget!.estimatedContextTokens as number).toBeGreaterThan(0)
    expect(budget!.sentPromptTokens).toBe(budget!.estimatedContextTokens)
    expect(readFileSync(logPath(), 'utf8')).not.toContain(secret)
  })

  it('flags the turn when the byte-budget fitter drops history', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const huge = 'a'.repeat(900_000)
    const response = await request(ok(), {
      model: MODEL,
      messages: [{ role: 'user', content: huge }, { role: 'user', content: 'tail' }],
    })
    expect(response.status).toBe(200)
    await response.text()
    const budget = records().find(r => r.event === 'context-budget')
    expect(budget).toMatchObject({ droppedMessages: 1, transcriptMessages: 2, sentMessages: 1, budgetTriggered: true, truncated: false })
  })

  it('records a structured tool rejection without the model output', async () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    const secret = 'ARGUMENT_SECRET_5b2c'
    const replyText = '```doubao-tool\n{"name":"ghost_tool","arguments":{"x":"' + secret + '"}}\n```'
    const response = await request(ok(replyText), { model: MODEL, tools })
    expect(response.status).toBe(200)
    await response.text()
    const rejected = records().find(r => r.event === 'tool-rejected')
    expect(rejected).toMatchObject({
      model: MODEL,
      declaredToolCount: 1,
      rejectedCallCount: 1,
      reasonCodes: ['unknown-tool'],
    })
    expect(typeof rejected!.rawLength).toBe('number')
    expect(readFileSync(logPath(), 'utf8')).not.toMatch(/ghost_tool|ARGUMENT_SECRET/)
  })
})