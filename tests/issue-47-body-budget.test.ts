/**
 * Regression suite for issue #47 (710020202 "common invalid param" caused by
 * serialized request bodies exceeding Doubao's 262,144-byte ceiling).
 *
 * Covers:
 *   1. Large tool contracts that exceed the 256 KiB ceiling on their own even
 *      when the user sends a short turn (e.g. 「回复四个字」).
 *   2. JSON escaping expansion + buildChatBody envelope pushing an under-220 KB
 *      raw prompt past 262,144 UTF-8 bytes on the wire.
 *   3. Multi-byte UTF-8, surrogate pairs, array content blocks, and large
 *      assistant tool_calls in fitPromptToByteBudget.
 *   4. overflowIfOversized inspecting full serialized body bytes (not just raw
 *      prompt bytes) and surfacing CONTEXT_WINDOW_EXCEEDED with actual sizes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { DOUBAO_CONTEXT_WINDOW, DOUBAO_MAX_TOKENS } from '../src/doubao-catalog.ts'
import {
  buildPrompt,
  createDoubaoShim,
  fitPromptToByteBudget,
  overflowIfOversized,
  type DoubaoShim,
} from '../src/doubao-shim.ts'
import {
  TOOL_FENCE_LANGUAGE,
  buildToolContract,
  fitToolContractToBudget,
  jsonStringValueBytes,
  type InboundTool,
} from '../src/doubao-tools.ts'
import {
  DoubaoUpstreamError,
  buildChatBody,
  classifyDoubaoFailure,
  measureChatBodyBytes,
  streamChat,
} from '../src/doubao-upstream.ts'

vi.mock('../src/doubao-profile.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-profile.ts')>()
  return { ...actual, listDoubaoProfiles: () => [], findDoubaoUserDataDir: () => undefined }
})

const realFetch = globalThis.fetch

const credentials: DoubaoCredentials = {
  ok: true,
  header: REQUIRED_COOKIE_NAMES.map((name) => `${name}=test`).join('; '),
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'test'])),
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Build realistic verbose MCP/DSH tool definitions with nested schemas. */
function makeVerboseTools(count: number): InboundTool[] {
  return Array.from({ length: count }, (_, i) => ({
    type: 'function',
    function: {
      name: `mcp_workspace_tool_${i}`,
      description:
        `Execute structured workspace operation #${i}. `
        + 'Always validate inputs, inspect workspace boundaries, and report exact metrics before mutating files. '.repeat(3),
      parameters: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        title: `Tool${i}Input`,
        type: 'object',
        additionalProperties: false,
        required: ['path', 'mode'],
        properties: {
          path: {
            type: 'string',
            title: 'Target Path',
            description: 'Relative path inside the active workspace directory with forward slashes and no parent traversal.',
            examples: ['src/index.ts', 'docs/README.md'],
          },
          mode: {
            type: 'string',
            enum: ['read', 'check', 'patch'],
            default: 'read',
            description: 'Execution mode controlling whether the tool inspects or updates the target resource.',
          },
          options: {
            type: 'object',
            description: 'Optional advanced configuration bag forwarded to the underlying provider implementation.',
            properties: {
              encoding: { type: 'string', default: 'utf8', description: 'Character encoding used to decode file contents.' },
              maxBytes: { type: 'integer', minimum: 1, maximum: 1048576, description: 'Hard byte cap for returned payload.' },
            },
          },
        },
      },
    },
  }))
}

let shims: DoubaoShim[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const shim of shims.splice(0)) {
    await shim.close()
  }
})

function stubUpstreamEnforcing256KiB(
  onAccepted?: (rawBody: string) => Response,
): { bodies: string[] } {
  const bodies: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init)
      if (url.includes('/quota/summary/')) {
        return new Response(
          JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/chat/completion')) {
        const rawBody = String(init?.body ?? '')
        bodies.push(rawBody)
        if (Buffer.byteLength(rawBody, 'utf8') > 262_144) {
          return sseResponse([
            frame('STREAM_ERROR', { error_code: 710020202, error_msg: 'common invalid param' }),
          ])
        }
        if (onAccepted) return onAccepted(rawBody)
        return sseResponse([
          frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-ok' } }),
          frame('STREAM_CHUNK', {
            block_type: 10000,
            block_id: 'ans-1',
            parent_id: '',
            content: { text_block: { text: '测试通过' } },
          }),
          frame('SSE_REPLY_END', { end_type: 1 }),
        ])
      }
      throw new Error(`unexpected fetch in test: ${url}`)
    }),
  )
  return { bodies }
}

describe('issue #47 — request body 256 KiB budget & 710020202 prevention', () => {
  it('succeeds on a short user turn even when the raw tool contract alone exceeds 256 KiB', async () => {
    const shim = createDoubaoShim({
      resolveCredentials: () => credentials,
      toolEmulation: () => true,
    })
    shims.push(shim)
    const base = await shim.baseUrl()
    const tools = makeVerboseTools(260) // > 280 KB uncompacted contract

    const { bodies } = stubUpstreamEnforcing256KiB()
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: '0',
        stream: false,
        tools,
        messages: [{ role: 'user', content: '请只回复四个字：测试通过' }],
      }),
    })

    expect(res.status).toBe(200)
    expect(bodies).toHaveLength(1)
    const wireBytes = Buffer.byteLength(bodies[0]!, 'utf8')
    expect(wireBytes).toBeLessThanOrEqual(262_144)

    const sent = JSON.parse(bodies[0]!) as {
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
    }
    const promptText = sent.messages[0]!.content_block[0]!.content.text_block.text
    // User's message must survive intact — never clipped empty by a large tool list.
    expect(promptText).toContain('请只回复四个字：测试通过')
    // Tool emulation contract and declared tool names must remain usable.
    expect(promptText).toContain(TOOL_FENCE_LANGUAGE)
    expect(promptText).toContain('mcp_workspace_tool_0')
  })

  it('keeps the full JSON-escaped wire body under 262,144 bytes when prompt + tools are heavy in quotes/newlines', async () => {
    const shim = createDoubaoShim({
      resolveCredentials: () => credentials,
      toolEmulation: () => true,
    })
    shims.push(shim)
    const base = await shim.baseUrl()
    // 100 tools (~132 KB raw) + a single JSON-heavy message (~72 KB raw):
    // combined raw UTF-8 is ~204 KB (< 211,808 raw budget, so 0.8.7 does NOT trim),
    // yet JSON escaping of quotes/backslashes/newlines + buildChatBody envelope
    // pushes the wire body past 262,144 bytes and triggers 710020202 upstream.
    const tools = makeVerboseTools(100)
    const quoteHeavyPayload = '"\\n'.repeat(24_000) // 72,000 raw bytes → 144,000 JSON-escaped bytes!

    const { bodies } = stubUpstreamEnforcing256KiB()
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: '0',
        stream: false,
        tools,
        messages: [{ role: 'user', content: `${quoteHeavyPayload}\n请总结` }],
      }),
    })

    expect(res.status).toBe(200)
    expect(bodies).toHaveLength(1)
    expect(Buffer.byteLength(bodies[0]!, 'utf8')).toBeLessThanOrEqual(262_144)
  })

  it('keeps task-mode (larger general_task_param envelope) wire body under 262,144 bytes', async () => {
    const shim = createDoubaoShim({
      resolveCredentials: () => credentials,
      toolEmulation: () => true,
    })
    shims.push(shim)
    const base = await shim.baseUrl()
    const tools = makeVerboseTools(240)

    const { bodies } = stubUpstreamEnforcing256KiB()
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: '5', // 工作任务 model
        stream: false,
        tools,
        messages: [{ role: 'user', content: '检查仓库状态' }],
      }),
    })

    expect(res.status).toBe(200)
    expect(bodies).toHaveLength(1)
    expect(Buffer.byteLength(bodies[0]!, 'utf8')).toBeLessThanOrEqual(262_144)
  })

  it('does not wipe multi-byte Chinese content or split UTF-16 surrogate pairs when clipping a single long message', () => {
    // 40,000 Chinese chars = 120,000 UTF-8 bytes; with a 150,000-byte contract
    // the remaining budget is ~61,808 bytes (~20,600 Chinese chars).
    // The old `text.slice(overshoot + 1)` cut >58,000 chars and wiped the message to "".
    const chinese = '测'.repeat(39_996) + '尾部保留'
    const contract = 'x'.repeat(150_000)
    const fit = fitPromptToByteBudget([{ role: 'user', content: chinese }], contract)
    expect(fit.truncated).toBe(true)
    const rendered = buildPrompt(fit.messages)
    expect(rendered).toContain('尾部保留')
    expect(Buffer.byteLength(rendered, 'utf8')).toBeGreaterThan(40_000)
    expect(Buffer.byteLength(rendered + contract, 'utf8')).toBeLessThanOrEqual(220_000)

    // Surrogate pairs (emoji = 2 UTF-16 code units, 4 UTF-8 bytes) must never be split.
    const emojis = '😀'.repeat(70_000) // 280,000 UTF-8 bytes
    const emojiFit = fitPromptToByteBudget([{ role: 'user', content: emojis }], '')
    const emojiRendered = buildPrompt(emojiFit.messages)
    expect(emojiRendered.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(emojiRendered, 'utf8')).toBeLessThanOrEqual(220_000)
    // A lone surrogate fails round-trip UTF-8 encoding (replaced with U+FFFD).
    expect(Buffer.from(emojiRendered, 'utf8').toString('utf8')).toBe(emojiRendered)
  })

  it('fits multi-part array content and oversized assistant tool_calls within budget', () => {
    const arrayMsg = {
      role: 'user',
      content: [{ type: 'text', text: '前'.repeat(90_000) + '最后提问' }],
    }
    const fitArr = fitPromptToByteBudget([arrayMsg], '')
    const renderedArr = buildPrompt(fitArr.messages)
    expect(renderedArr).toContain('最后提问')
    expect(renderedArr).not.toContain('"type":"text"')
    expect(Buffer.byteLength(renderedArr, 'utf8')).toBeLessThanOrEqual(220_000)

    const hugeCallMsg = {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'c1',
        type: 'function',
        function: { name: 'write_file', arguments: JSON.stringify({ content: 'a'.repeat(300_000) }) },
      }],
    }
    const fitCall = fitPromptToByteBudget([hugeCallMsg], '')
    const renderedCall = buildPrompt(fitCall.messages)
    expect(Buffer.byteLength(renderedCall, 'utf8')).toBeLessThanOrEqual(220_000)
  })

  it('relabels 710020202 as CONTEXT_WINDOW_EXCEEDED when full serialized body exceeds 262,144 even if raw prompt is below it', () => {
    // Raw prompt is 215,000 bytes of quotes (below 262,144 raw),
    // but JSON.stringify(buildChatBody(prompt)) escapes every quote → ~432 KB!
    const quoteHeavyPrompt = '"'.repeat(215_000)
    expect(Buffer.byteLength(quoteHeavyPrompt, 'utf8')).toBeLessThan(262_144)
    const fullBodyBytes = Buffer.byteLength(JSON.stringify(buildChatBody(quoteHeavyPrompt)), 'utf8')
    expect(fullBodyBytes).toBeGreaterThan(262_144)

    const err = new DoubaoUpstreamError('Doubao stream error 710020202: common invalid param', 710020202)
    const relabelled = overflowIfOversized(err, quoteHeavyPrompt, fullBodyBytes)
    expect(relabelled).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(relabelled as DoubaoUpstreamError)).toBe('context_overflow')
    expect((relabelled as Error).message).toContain(String(fullBodyBytes))
    expect((relabelled as Error).message).toContain(String(Buffer.byteLength(quoteHeavyPrompt, 'utf8')))
  })

  it('attaches exact requestBodyBytes on streamChat 710020202 errors so 2-arg overflowIfOversized detects full-body overflow', async () => {
    const quoteHeavyPrompt = '"'.repeat(215_000)
    const expectedBodyBytes = measureChatBodyBytes(quoteHeavyPrompt)
    expect(Buffer.byteLength(quoteHeavyPrompt, 'utf8')).toBeLessThan(262_144)
    expect(expectedBodyBytes).toBeGreaterThan(262_144)

    stubUpstreamEnforcing256KiB()
    let caught: unknown
    try {
      await streamChat(quoteHeavyPrompt, { credentials })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    expect((caught as DoubaoUpstreamError).code).toBe(710020202)
    expect((caught as DoubaoUpstreamError).requestBodyBytes).toBeGreaterThan(262_144)

    // Even a legacy 2-argument caller gets accurate full-body overflow classification.
    const mapped = overflowIfOversized(caught, quoteHeavyPrompt)
    expect(mapped).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(mapped as DoubaoUpstreamError)).toBe('context_overflow')
  })

  it('supports streaming emulated tool calls even when the declared toolset is compressed to fit 256 KiB', async () => {
    const shim = createDoubaoShim({
      resolveCredentials: () => credentials,
      toolEmulation: () => true,
    })
    shims.push(shim)
    const base = await shim.baseUrl()
    const tools = makeVerboseTools(260)

    const { bodies } = stubUpstreamEnforcing256KiB(() => {
      const reply = `检查文件。\n\`\`\`${TOOL_FENCE_LANGUAGE}\n`
        + JSON.stringify({ name: 'mcp_workspace_tool_0', arguments: { path: 'src/index.ts', mode: 'read' } })
        + '\n```'
      return sseResponse([
        frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-stream-tools' } }),
        frame('STREAM_CHUNK', {
          block_type: 10000,
          block_id: 'ans-stream',
          parent_id: '',
          content: { text_block: { text: reply } },
        }),
        frame('SSE_REPLY_END', { end_type: 1 }),
      ])
    })

    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: '0',
        stream: true,
        tools,
        messages: [{ role: 'user', content: '读取 src/index.ts' }],
      }),
    })

    expect(res.status).toBe(200)
    expect(bodies).toHaveLength(1)
    expect(Buffer.byteLength(bodies[0]!, 'utf8')).toBeLessThanOrEqual(262_144)

    const rawSse = await res.text()
    expect(rawSse).toContain('"mcp_workspace_tool_0"')
    expect(rawSse).toContain('"finish_reason":"tool_calls"')
  })

  it('trims an oversized role="tool" message safely while keeping the [tool result] tail within budget', () => {
    const hugeToolMsg = {
      role: 'tool',
      name: 'read_file',
      content: 'line\n'.repeat(60_000) + 'TAIL-MARKER-END',
    }
    const fit = fitPromptToByteBudget([hugeToolMsg], '')
    const rendered = buildPrompt(fit.messages)
    expect(fit.truncated).toBe(true)
    expect(rendered.startsWith('[tool result] read_file: ')).toBe(true)
    expect(rendered).toContain('TAIL-MARKER-END')
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(220_000)
  })

  it('degrades fitToolContractToBudget cleanly across Levels 0 → 1 → 2 → 3', () => {
    const small = makeVerboseTools(2)
    const l0 = fitToolContractToBudget(small, 200_000)
    expect(l0.level).toBe(0)
    expect(l0.omittedTools).toBe(0)
    expect(l0.text).toBe(buildToolContract(small))

    const medium = makeVerboseTools(120)
    const l1Budget = 100_000
    const l1 = fitToolContractToBudget(medium, l1Budget)
    expect(l1.level).toBe(1)
    expect(l1.omittedTools).toBe(0)
    expect(jsonStringValueBytes(l1.text)).toBeLessThanOrEqual(l1Budget)
    expect(l1.text).toContain('mcp_workspace_tool_119')
    expect(l1.text).not.toContain('$schema')

    const large = makeVerboseTools(220)
    const l2Budget = 45_000
    const l2 = fitToolContractToBudget(large, l2Budget)
    expect(l2.level).toBe(2)
    expect(l2.omittedTools).toBe(0)
    expect(jsonStringValueBytes(l2.text)).toBeLessThanOrEqual(l2Budget)
    expect(l2.text).toContain('mcp_workspace_tool_219(path*:string')

    const massive = makeVerboseTools(1_500)
    const l3Budget = 18_000
    const l3 = fitToolContractToBudget(massive, l3Budget)
    expect(l3.level).toBe(3)
    expect(l3.omittedTools).toBeGreaterThan(0)
    expect(jsonStringValueBytes(l3.text)).toBeLessThanOrEqual(l3Budget)
    expect(l3.text).toContain(`其余 ${l3.omittedTools} 个工具定义已省略`)
    expect(l3.text).toContain(TOOL_FENCE_LANGUAGE)
  })

  it('declares a context window large enough that tool-heavy hosts (e.g. ~80k static tokens) are not blocked before reaching the shim', () => {
    // DSH computes compaction threshold from `W - headroom` (65,536) or `W - O - 65,536`.
    // At 128k that yields 62,464 / 54,272, which blocks DS Bot 0.4.15 (173 tools ≈ 79k tokens)
    // with MODEL_SWITCH_FAILED before the shim can compress the tool contract.
    expect(DOUBAO_CONTEXT_WINDOW).toBe(256_000)
    expect(DOUBAO_CONTEXT_WINDOW - DOUBAO_MAX_TOKENS - 65_536).toBeGreaterThan(100_000)
  })
})
