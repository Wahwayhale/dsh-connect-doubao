import { describe, expect, it } from 'vitest'
import {
  estimateContentTokens,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolsTokens,
  resolveChatUsage,
} from '../src/doubao-tokens.ts'

describe('doubao-tokens estimation & OpenAI usage resolution', () => {
  it('returns 0 for empty text and stays at or above the 4-chars/token floor for any non-empty string', () => {
    expect(estimateTextTokens('')).toBe(0)

    const samples = [
      'a',
      'hello world',
      '    indented    spaces    here    ',
      'function sum(a: number, b: number): number { return a + b }',
      '中文与English混排🚀测试123',
      '{"type":"object","properties":{"path":{"type":"string"}}}',
    ]
    for (const sample of samples) {
      expect(estimateTextTokens(sample)).toBeGreaterThanOrEqual(Math.ceil(sample.length / 4))
    }
    // CJK ideographs count ~1 token/char rather than 4 chars/token.
    expect(estimateTextTokens('你好世界')).toBe(4)
  })

  it('matches the original weights for every ASCII code unit, including controls and DEL', () => {
    for (let code = 0; code < 0x80; code += 1) {
      const char = String.fromCharCode(code)
      const weight = code <= 0x20 ? 0.25 : /\w/.test(char) ? 0.27 : 0.35
      expect(estimateTextTokens(char.repeat(64)), 'ASCII ' + code).toBe(Math.ceil(64 * weight))
    }
  })

  it('preserves sequential floating-point rounding on long and mixed inputs', () => {
    // Golden counts from the original scan. Multiplying instead of adding, or
    // using float32 weights, can move the score across an integer boundary.
    expect(estimateTextTokens('a'.repeat(100_000))).toBe(27_001)
    expect(estimateTextTokens('!'.repeat(100))).toBe(36)
    expect(estimateTextTokens('a !中🙂'.repeat(1_000_000))).toBe(3_870_001)
  })

  it('keeps CJK endpoints and paired vs. unpaired surrogate weights distinct', () => {
    for (const [first, last] of [
      [0x2E80, 0x30FF], [0x3400, 0x4DBF], [0x4E00, 0x9FFF],
      [0xAC00, 0xD7AF], [0xF900, 0xFAFF], [0xFF00, 0xFFEF],
    ] as const) {
      for (const code of [first - 1, first, last, last + 1]) {
        const text = String.fromCharCode(code).repeat(4)
        expect(estimateTextTokens(text)).toBe(code === first || code === last ? 4 : 3)
      }
    }
    expect(estimateTextTokens('\uD800\uDC00\uDBFF\uDFFF')).toBe(4)
    expect(estimateTextTokens('\uDFFF\uDC00\uD800\uDBFF')).toBe(3)
  })

  it('prices image parts with bounded placeholder tokens instead of base64 payload bytes', () => {
    const hugeBase64 = 'A'.repeat(200_000)
    const tokens = estimateContentTokens([
      { type: 'text', text: '看看这张图' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${hugeBase64}` } },
    ])
    expect(tokens).toBeGreaterThanOrEqual(256)
    expect(tokens).toBeLessThan(400)
  })

  it('counts message tool_calls, tool_call_id, and tools schemas', () => {
    const msgTokens = estimateMessageTokens({
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"README.md"}' },
        },
      ],
    })
    expect(msgTokens).toBeGreaterThan(10)

    const toolsTokens = estimateToolsTokens(
      [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } } }],
      'short emulated contract',
    )
    expect(toolsTokens).toBeGreaterThan(10)
  })

  it('resolves uncached, cached continuation, reasoning, and tool-call tokens consistently', () => {
    const messages = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮追问，结合刚才的内容继续分析' },
    ]
    const tools = [
      { type: 'function', function: { name: 'search', description: 'Search code', parameters: { type: 'object' } } },
    ]

    const turn1 = resolveChatUsage({
      messages: messages.slice(0, 2),
      tools,
      cachedPrefixMessages: 0,
      answerText: '第一轮回答',
      reasoningText: '先思考一下问题',
    })
    expect(turn1.cachedInputTokens).toBe(0)
    expect(turn1.uncachedInputTokens).toBe(turn1.promptTokens)
    expect(turn1.reasoningTokens).toBe(7)
    expect(turn1.answerTokens).toBe(5)
    expect(turn1.completionTokens).toBe(12)
    expect(turn1.totalTokens).toBe(turn1.promptTokens + 12)
    expect(turn1.openai.prompt_tokens_details).toBeUndefined()
    expect(turn1.openai.completion_tokens_details).toEqual({ reasoning_tokens: 7 })

    const turn2 = resolveChatUsage({
      messages,
      tools,
      cachedPrefixMessages: 2,
      answerText: '好的',
      toolCalls: [{ name: 'search', arguments: '{"q":"tokens"}' }],
    })
    expect(turn2.promptTokens).toBeGreaterThan(turn1.promptTokens)
    expect(turn2.cachedInputTokens).toBeGreaterThan(0)
    expect(turn2.uncachedInputTokens).toBeGreaterThanOrEqual(4)
    expect(turn2.uncachedInputTokens + turn2.cachedInputTokens).toBe(turn2.promptTokens)
    expect(turn2.toolCallTokens).toBeGreaterThan(4)
    expect(turn2.openai.prompt_tokens_details).toEqual({ cached_tokens: turn2.cachedInputTokens })
    expect(turn2.openai.completion_tokens_details).toBeUndefined()

    // Non-continuation boundary (>= messages.length) never marks cached tokens.
    const invalidPrefix = resolveChatUsage({
      messages,
      cachedPrefixMessages: messages.length,
      answerText: 'ok',
    })
    expect(invalidPrefix.cachedInputTokens).toBe(0)
  })
})
