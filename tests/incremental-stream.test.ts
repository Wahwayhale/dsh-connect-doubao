import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDoubaoShim, type DoubaoShim, type DoubaoShimOptions } from '../src/doubao-shim.ts'
import { createToolProseFilter, parseToolCalls } from '../src/doubao-tools.ts'
import { resolveChatUsage } from '../src/doubao-tokens.ts'

const tools = [{ type: 'function', function: { name: 'echo', parameters: { type: 'object' } } }]
const messages = [{ role: 'user', content: 'test' }]
const call = '{"name":"echo","arguments":{"value":"hidden"}}'
const fence = '```doubao-tool\n' + call + '\n```'
const reply = (text: string) => ({ text, thinking: false, images: [], conversationId: 'thread' })
let shim: DoubaoShim

afterEach(async () => {
  vi.restoreAllMocks()
  await shim?.close()
})

async function request(chatImpl: NonNullable<DoubaoShimOptions['chatImpl']>, body: Record<string, unknown> = {}) {
  shim = createDoubaoShim({
    chatImpl,
    resolveCredentials: () => ({ ok: false, pairs: new Map(), header: '' }),
    modelsProvider: () => [],
  })
  return fetch(`${await shim.baseUrl()}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages, stream: true, ...body }),
  })
}

function frames(data: string) {
  return data.split('\n\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
}

function deltas(data: string) {
  return frames(data).flatMap(frame => frame.choices?.map((c: { delta: unknown }) => c.delta) ?? [])
}

describe('incremental SSE', () => {
  it.each([true, false])('delivers live reasoning and prose before upstream resolves (tools=%s)', async enabled => {
    const gate = Promise.withResolvers<void>()
    const prefix = '答案😀'
    const text = prefix + (enabled ? '   ' + fence + '完成' : '')
    const response = await request(async (_p, { callbacks }) => {
      callbacks?.onThinking?.('考虑')
      callbacks?.onText?.('答')
      callbacks?.onText?.('案\ud83d')
      callbacks?.onText?.('\ude00')
      if (enabled) for (const ch of '   ' + fence + '完成') callbacks?.onText?.(ch)
      await gate.promise
      return { ...reply(text + '！'), reasoningText: '考虑' }
    }, enabled ? { tools } : {})
    let data = ''
    const read = (async () => {
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) data += chunk
    })()
    const prose = enabled ? prefix + '\n完成' : prefix
    try {
      await vi.waitFor(() => expect(deltas(data).map(d => d.content).join('')).toBe(prose), { timeout: 2000 })
      expect(deltas(data)[0]).toEqual({ role: 'assistant' })
      expect(deltas(data)[1]).toEqual({ reasoning_content: '考虑' })
      expect(data).not.toMatch(/hidden|doubao-tool|tool_calls|\[DONE\]|\\ud83d/i)
    } finally {
      gate.resolve()
      await read
    }
    const parts = deltas(data)
    expect(parts.filter(d => d.role)).toHaveLength(1)
    expect(parts.map(d => d.content).join('')).toBe(prose + '！')
    expect(parts.map(d => d.reasoning_content).join('')).toBe('考虑')
    const calls = parts.flatMap(d => d.tool_calls ?? [])
    expect(calls).toHaveLength(enabled ? 1 : 0)
    if (enabled) expect(calls[0].function).toEqual({ name: 'echo', arguments: '{"value":"hidden"}' })
    expect(frames(data).at(-2).choices[0].finish_reason).toBe(enabled ? 'tool_calls' : 'stop')
    expect(frames(data).at(-1).usage.completion_tokens).toBe(resolveChatUsage({
      messages, answerText: prose + '！', reasoningText: '考虑', toolCalls: calls.map(c => c.function),
    }).completionTokens)
    expect(data.match(/data: \[DONE\]/g)).toHaveLength(1)
  })

  it('does not append a conflicting final summary or duplicate live reasoning', async () => {
    const response = await request(async (_p, { callbacks }) => {
      callbacks?.onThinking?.('reason')
      callbacks?.onText?.('visible')
      return { ...reply('different'), reasoningText: 'reasoning' }
    }, { stream_options: { include_usage: false } })
    const data = await response.text()
    expect(deltas(data).map(d => d.content).join('')).toBe('visible')
    expect(deltas(data).map(d => d.reasoning_content).join('')).toBe('reasoning')
    expect(data).not.toContain('"usage"')
  })

  it('reports mid-stream errors without flushing a partial tool or committing the conversation', async () => {
    const response = await request(async (_p, { callbacks }) => {
      callbacks?.onText?.('before```doubao-tool\n' + call)
      throw new Error('upstream stopped')
    }, { tools })
    const data = await response.text()
    expect(deltas(data).map(d => d.content).join('')).toBe('before')
    expect(frames(data).at(-1).error.message).toContain('upstream stopped')
    expect(data).not.toMatch(/hidden|doubao-tool|"usage"|"finish_reason":"stop"/)
    expect(shim.stats().totals).toMatchObject({ succeeded: 0, failed: 1 })
    expect(shim.stats().activeConversations).toBe(0)
  })

  it.each([true, false])('separates queue, active upstream, and tail delivery time (stream=%s)', async stream => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const response = await request(async (_p, { callbacks }) => {
      now += 35
      callbacks?.onQueueWait?.(35)
      now += 55
      callbacks?.onQueueWait?.(15)
      callbacks?.onText?.('live')
      now += 100
      return reply('live')
    }, { stream })
    await response.text()
    expect(shim.stats().lastTurn).toMatchObject({
      stream, queueMs: 50, upstreamMs: 140, deliveryMs: 0, durationMs: 190,
      ttftMs: stream ? 90 : null, decodeMs: stream ? 100 : 0,
    })
  })
})

describe('tool-safe incremental prose', () => {
  it('holds a bare doubao-tool marker (missing opening ticks) across LF and CRLF splits without leaking', () => {
    for (const text of [
      '前文。\n\ndoubao-tool\n' + call + '\n```\n后文。',
      '前文。\r\n\r\ndoubao-tool\r\n' + call + '\r\n```\r\n后文。',
      '```json\n{"a":1}\n```\ndoubao-tool\n' + call + '\n```\n后文。',
    ]) {
      const parsed = parseToolCalls(text, tools)
      expect(parsed.calls, text).toHaveLength(1)
      for (let i = 0; i <= text.length; i++) {
        const push = createToolProseFilter(tools)
        const emitted = push(text.slice(0, i)) + push(text.slice(i))
        expect(parsed.text.startsWith(emitted), `${JSON.stringify(text)} split ${i}: ${JSON.stringify(emitted)}`).toBe(true)
        expect(emitted).not.toMatch(/hidden|doubao-tool/)
      }
      const charEmitted = [...text].map(createToolProseFilter(tools)).join('')
      expect(parsed.text.startsWith(charEmitted)).toBe(true)
      expect(charEmitted).not.toMatch(/hidden|doubao-tool/)
    }
  })

  it('preserves full Markdown examples containing bare doubao-tool across every split point', () => {
    const text = '示例：\n```text\ndoubao-tool\n' + call + '\n```\n结束。'
    const parsed = parseToolCalls(text, tools)
    expect(parsed.calls).toEqual([])
    expect(parsed.text).toBe(text)
    for (let i = 0; i <= text.length; i++) {
      const push = createToolProseFilter(tools)
      const emitted = push(text.slice(0, i)) + push(text.slice(i))
      expect(parsed.text.startsWith(emitted), `split ${i}: ${JSON.stringify(emitted)}`).toBe(true)
    }
  })

  it('keeps a pending opener that can reform after removing another fence', () => {
    const open = fence.split('\n')[0]!
    for (const chunks of [
      [open + fence.replace('hidden', 'ok'), fence.slice(open.length)],
      [open + '\r \t', fence.replace('hidden', 'ok'), call + '\n```'],
      ['A' + open + ' ', fence.replace('hidden', 'ok') + '\n', call + '\n```Z'],
    ]) {
      const text = chunks.join('')
      const parsed = parseToolCalls(text, tools)
      expect(parsed.calls).toHaveLength(2)
      for (const parts of [chunks, [...text]]) {
        const emitted = parts.map(createToolProseFilter(tools)).join('')
        expect(parsed.text.startsWith(emitted)).toBe(true)
        expect(emitted).not.toContain('hidden')
      }
    }
  })

  it('defers ambiguous JSON fences whose apparent closing ticks can be removed as a tool opening', () => {
    const text = '```json\n{}\n``````   ```doubao-tool\n``` \n ' + fence + '\nX'
    const parsed = parseToolCalls(text, tools)
    expect(parsed.calls).toHaveLength(1)
    for (let i = 0; i <= text.length; ++i) {
      const push = createToolProseFilter(tools)
      const emitted = push(text.slice(0, i)) + push(text.slice(i))
      expect(emitted).not.toContain('hidden')
      expect(parsed.text.startsWith(emitted)).toBe(true)
    }
  })

  it('keeps the outer JSON pending when its closing ticks start a split tool tag', () => {
    for (const tag of ['doubao-tool\n', ' \tDouBao-Tool \t\r\n', 'doubao-tool ']) {
      const text = '```json\n```' + tag + '{}\n```\n' + call + '\n```'
      const parsed = parseToolCalls(text, tools)
      expect(parsed.calls).toHaveLength(1)
      expect(parsed.text).toMatch(/^工具调用未执行：/)
      for (let i = 0; i <= text.length; ++i) {
        const push = createToolProseFilter(tools)
        expect(push(text.slice(0, i)) + push(text.slice(i)), `split ${i} of ${tag}`).toBe('')
      }
      expect([...text].map(createToolProseFilter(tools)).join('')).toBe('')
    }
  })

  it('releases ordinary JSON and Markdown live once a possible tool tag diverges', () => {
    const json = '```json\n{"a":1}\n```'
    const push = createToolProseFilter(tools)
    expect(push('intro\n' + json + 'do')).toBe('intro')
    expect(push('ne')).toBe('\n' + json + 'done')
    const markdown = '\n```ts\nconst x = 1\n```\nend'
    expect(push(markdown)).toBe(markdown)
    expect(push('\n' + json + '\nnext')).toBe('\n' + json + '\nnext')
  })

  it('does not re-emit lookbehind ticks or promote a four-tick example to a call', () => {
    for (let n = 4; n <= 9; n++) {
      const text = '`'.repeat(n) + 'doubao-tool\n' + call + '\n``` end'
      expect([...text].map(createToolProseFilter(tools)).join('')).toBe(text)
    }
  })

  it('never scans a partial surrogate as a complete live token', async () => {
    const response = await request(async (_, { callbacks }) => {
      callbacks?.onThinking?.('test\ud83d')
      callbacks?.onThinking?.('\ude00')
      callbacks?.onText?.('OK')
      return { ...reply('OK'), reasoningText: 'test😀!' }
    }, { tools })
    const data = await response.text()
    expect(data).not.toMatch(/\\ud83d/i)
    expect(deltas(data).map(d => d.reasoning_content).join('')).toBe('test😀!')
  })

  it('only releases prefixes of the canonical visible text at every split point', () => {
    const json = '```JSON\r\n' + call + '\r\n```'
    const samples = [
      '   前文。  ' + fence + '后文。  ', fence + '\r\n后文', 'a\r\n' + fence + '\n\tb',
      'a' + fence + ' b ' + fence + ' c', 'a ``` DouBao-TooL \t' + call + '``` b',
      'x ```json' + call + '``` y', 'x' + json + 'y' + fence, 'a```json\n{"a":1}\n``` b',
      '代码 ```ts\nconst x = 1\n```\n正文  `inline`  ', '````doubao-tool\n' + call + '\n````',
      'a```doubao-tool\n{"name":"echo","arguments":{"x":"```js"}}\n```b',
      '句中 ```doubao-tool 不是调用', 'a```doubao-tool\n{"name":"missing"}\n```b',
      'a```doubao-tool\n' + call, '   😀\n  ' + fence + '🎉',
    ]
    for (const text of samples) {
      const parsed = parseToolCalls(text, tools)
      for (let i = 0; i <= text.length; i++) {
        const push = createToolProseFilter(tools)
        const first = push(text.slice(0, i))
        const emitted = first + push(text.slice(i))
        expect(parsed.text.startsWith(emitted), JSON.stringify({ text, i, emitted })).toBe(true)
        if (!text.startsWith('````')) expect(emitted).not.toContain('hidden')
      }
    }
  })
})
