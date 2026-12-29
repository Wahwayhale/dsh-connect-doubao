import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computePacedWindowMs,
  createDoubaoShim,
  splitTextForPacing,
  STREAM_MAX_TEXT_PACE_MS,
  STREAM_MAX_TOOL_PACE_MS,
  STREAM_TARGET_TPS,
  type DoubaoShim,
} from '../src/doubao-shim.ts'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import { resolveChatUsage } from '../src/doubao-tokens.ts'
import type { DoubaoModelInfo } from '../src/doubao-catalog.ts'
import type { ChatRequestOptions, DoubaoChatResult } from '../src/doubao-types.ts'
import type { StreamCallbacks } from '../src/doubao-types.ts'

const catalog: DoubaoModelInfo[] = [
  { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', reasoning: true, contextWindow: 256_000 },
]
const tools = [{
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
}]

const shims: DoubaoShim[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const s of shims.splice(0)) await s.close()
})

describe('Stream pacing math for DSH native sessionStats TPS', () => {
  it('sizes the 347-token burst window so DSH decodeMs yields ~45 tok/s instead of 347,000 tok/s', () => {
    // Screenshot repro: 347 output tokens delivered in ~1ms used to give 347,000 tok/s.
    const w = computePacedWindowMs(347, false)
    expect(w).toBe(7_711)
    const expectedTps = 347 / (w / 1000)
    expect(expectedTps).toBeCloseTo(45, 0)
    // Small / zero edge cases never divide by zero and stay near target rate.
    expect(computePacedWindowMs(0, false)).toBe(0)
    expect(computePacedWindowMs(2, false)).toBe(44)
    // Very long essays are capped so pacing never drags on for minutes.
    expect(computePacedWindowMs(10_000, false)).toBe(STREAM_MAX_TEXT_PACE_MS)
    expect(computePacedWindowMs(500, true)).toBe(STREAM_MAX_TOOL_PACE_MS)
  })

  it('splits on code-point boundaries without breaking surrogate pairs', () => {
    const text = 'a😀b🎉c中d'
    const parts = splitTextForPacing(text, 3)
    expect(parts.join('')).toBe(text)
    expect(parts.length).toBeLessThanOrEqual(3)
    for (const p of parts) {
      // No unpaired surrogates
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(p)).toBe(false)
    }
    expect(splitTextForPacing('', 5)).toEqual([])
    expect(splitTextForPacing('hi', 10).join('')).toBe('hi')
    expect(splitTextForPacing('hello', 1)).toEqual(['hello'])
  })

  it('measures realistic TPS through real adapter stream for a coalesced tool-emulated burst (~45 tok/s)', async () => {
    // Build an answer of ~45 completion tokens (window ~1s) delivered by mock chatImpl
    // WITHOUT calling callbacks.onText — the worst-case "all at the end" burst shape.
    const answerText = '这是一段用于验证输出速度统计口径的中文正文，长度大约四十五个令牌左右，用来模拟集中返回。'
    const est = resolveChatUsage({ messages: [{ role: 'user', content: 'hi' }], tools, answerText }).completionTokens
    const expectedWindowMs = computePacedWindowMs(est, false)

    const chatImpl = async (_prompt: string, _o: ChatRequestOptions): Promise<DoubaoChatResult> => ({
      text: answerText,
      thinking: false,
      images: [],
      conversationId: 'conv-pace-1',
    })
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    await shim.baseUrl()

    const { adapter } = createDoubaoAdapter({ shim, modelsProvider: () => catalog })

    let firstTokenAt: number | null = null
    let lastFinishAt = 0
    let outputTokens = 0
    let assembledText = ''
    for await (const c of adapter.stream({
      provider: 'doubao',
      model: 'seed-2-2-preview',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      })),
    } as never)) {
      if (c.type === 'text-delta') {
        assembledText += c.text
        if (c.text !== '' && firstTokenAt === null) firstTokenAt = Date.now()
      } else if (c.type === 'tool-call-delta') {
        if ((c.argumentsDelta !== '' || c.name !== undefined) && firstTokenAt === null) firstTokenAt = Date.now()
      } else if (c.type === 'usage') {
        outputTokens = c.usage.outputTokens
      } else if (c.type === 'finish') {
        lastFinishAt = Date.now()
      }
    }

    expect(assembledText).toBe(answerText)
    expect(outputTokens).toBe(est)
    expect(firstTokenAt).not.toBeNull()
    const measuredDecodeMs = Math.max(1, lastFinishAt - firstTokenAt!)
    const measuredTps = outputTokens / (measuredDecodeMs / 1000)
    const expectedTps = outputTokens / (expectedWindowMs / 1000)
    console.log(`[stream-pacing test] tokens=${outputTokens} decodeMs=${measuredDecodeMs} measuredTps=${measuredTps.toFixed(1)} expectedTps=${expectedTps.toFixed(1)}`)
    expect(measuredTps).toBeGreaterThan(25)
    expect(measuredTps).toBeLessThan(90)
  }, 15_000)

  it('paces emulated tool-call turns within sub-second cap so tool steps do not spike session TPS', async () => {
    const fence = '```doubao-tool\n{"name":"read_file","arguments":{"path":"src/index.ts"}}\n```'
    const chatImpl = async (_p: string, _o: ChatRequestOptions & { callbacks?: StreamCallbacks }): Promise<DoubaoChatResult> => ({
      text: fence,
      thinking: false,
      images: [],
      conversationId: 'conv-pace-2',
    })
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    await shim.baseUrl()
    const { adapter } = createDoubaoAdapter({ shim, modelsProvider: () => catalog })

    let firstTokenAt: number | null = null
    let finishAt = 0
    let outputTokens = 0
    let sawToolCall = false
    for await (const c of adapter.stream({
      provider: 'doubao',
      model: 'seed-2-2-preview',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read index' }] }],
      tools: tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      })),
    } as never)) {
      if (c.type === 'text-delta' || c.type === 'reasoning-delta') {
        if (c.text !== '' && firstTokenAt === null) firstTokenAt = Date.now()
      } else if (c.type === 'tool-call-delta') {
        sawToolCall = true
        if ((c.argumentsDelta !== '' || c.name !== undefined) && firstTokenAt === null) firstTokenAt = Date.now()
      } else if (c.type === 'usage') {
        outputTokens = c.usage.outputTokens
      } else if (c.type === 'finish') {
        finishAt = Date.now()
      }
    }

    expect(sawToolCall).toBe(true)
    expect(firstTokenAt).not.toBeNull()
    const decodeMs = Math.max(1, finishAt - firstTokenAt!)
    const tps = outputTokens / (decodeMs / 1000)
    console.log(`[stream-pacing tool test] tokens=${outputTokens} decodeMs=${decodeMs} tps=${tps.toFixed(1)}`)
    expect(tps).toBeGreaterThan(20)
    expect(tps).toBeLessThan(250)
  }, 15_000)
})
