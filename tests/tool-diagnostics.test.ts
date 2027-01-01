/**
 * Structured rejection diagnostics for the prompt-level tool parser.
 *
 * The callback must report counts and stable reason codes without ever
 * carrying the rejected payload, and adding the callback must not change what
 * `parseToolCalls` returns.
 */
import { describe, expect, it } from 'vitest'
import {
  buildToolContract,
  classifyToolRejectionReason,
  parseToolCalls,
  type InboundTool,
  type ToolCallDiagnostics,
  type ToolRejectionCode,
} from '../src/doubao-tools.ts'

const tools: InboundTool[] = [
  { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'write_file' } },
]

const ptcTools: InboundTool[] = [{ type: 'function', function: { name: 'run_code' } }]

/** Wrap one payload (object) or a list of payloads in a doubao-tool fence. */
function toolFence(...items: unknown[]): string {
  const payload = items.length === 1 ? items[0] : items
  return '```doubao-tool\n' + JSON.stringify(payload) + '\n```'
}

const makeId = (index: number): string => `call_${index}`

function parseWithDiagnostics(text: string, declared: readonly InboundTool[]) {
  const events: ToolCallDiagnostics[] = []
  const result = parseToolCalls(text, declared, makeId, [], undefined, (diagnostics) => {
    events.push(diagnostics)
  })
  return { result, events }
}

describe('classifyToolRejectionReason', () => {
  it('maps every reason this module can emit to a stable code', () => {
    const cases: Array<[string, ToolRejectionCode]> = [
      ['JSON 解析失败（Unexpected token；如为大文件写入请分块进行）', 'json-parse'],
      ['未知工具 "totally_missing"（可用：read_file, write_file）', 'unknown-tool'],
      ['工具 "read_file" arguments JSON 解析失败（Unexpected token）', 'arguments-json'],
      ['工具 "read_file" arguments 字符串不是合法 JSON', 'arguments-json'],
      ['工具 "read_file" arguments 必须是 JSON 对象', 'arguments-not-object'],
      ['工具调用必须是 JSON 对象', 'call-not-object'],
      ['缺少工具名字段 name', 'missing-name'],
      ['工具 "run_code" 需要非空字符串 code', 'run-code-invalid'],
      ['工具 "read_file" 参数类型不符（path 期望 string，实际为 number）', 'schema-type'],
      ['工具 "any_tool" 不可用于已暂存的图片附件，请直接调用你（豆包 CLI）自带的 Read 工具读取已列出的暂存文件，不要输出 doubao-tool 围栏', 'staged-image-loop'],
      ['PTC 每轮只允许一个 run_code 程序，请分轮调用', 'ptc-multiple-programs'],
    ]
    for (const [reason, code] of cases) {
      expect(classifyToolRejectionReason(reason), reason).toBe(code)
    }
  })

  it('classifies by structure, not by a particular tool name', () => {
    expect(classifyToolRejectionReason('工具 "另一个名字" 参数类型不符（x 期望 number，实际为 string）')).toBe('schema-type')
    expect(classifyToolRejectionReason('工具 "另一个名字" arguments 必须是 JSON 对象')).toBe('arguments-not-object')
  })

  it('falls back to other for unknown or internal-only text', () => {
    for (const reason of ['', '   ', '完全未知的原因', '非工具调用 JSON 对象', '模型自己编的拒绝理由']) {
      expect(classifyToolRejectionReason(reason), JSON.stringify(reason)).toBe('other')
    }
  })
})

describe('parseToolCalls onDiagnostics', () => {
  it('does not fire for an accepted call and returns the same result with or without a callback', () => {
    const reply = '我先读一下。\n\n' + toolFence({ name: 'read_file', arguments: { path: 'a.txt' } })
    const events: ToolCallDiagnostics[] = []
    const withCallback = parseToolCalls(reply, tools, makeId, [], undefined, (diagnostics) => events.push(diagnostics))
    const withoutCallback = parseToolCalls(reply, tools, makeId)
    expect(events).toEqual([])
    expect(withCallback).toEqual(withoutCallback)
    expect(withCallback.rejectedCalls).toBe(false)
    expect(Object.keys(withCallback).sort()).toEqual(['calls', 'rejectedCalls', 'text'])
  })

  it('reports a malformed fence as json-parse without changing the result shape', () => {
    const reply = '结论如下\n```doubao-tool\n{name: 缺引号}\n```'
    const { result, events } = parseWithDiagnostics(reply, tools)
    const withoutCallback = parseToolCalls(reply, tools, makeId)
    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ declaredToolCount: 2, rejectedCallCount: 1, reasonCodes: ['json-parse'] })
    expect(result).toEqual(withoutCallback)
    expect(Object.keys(result).sort()).toEqual(['calls', 'rejectedCalls', 'rejectionReasons', 'text'])
    expect(Object.keys(events[0]!).sort()).toEqual(['declaredToolCount', 'reasonCodes', 'rejectedCallCount'])
  })

  it('maps each known rejection path to its code with one rejected attempt', () => {
    const cases: Array<{ label: string; reply: string; declared: readonly InboundTool[]; codes: ToolRejectionCode[] }> = [
      {
        label: 'unknown tool',
        reply: toolFence({ name: 'totally_missing', arguments: {} }),
        declared: tools,
        codes: ['unknown-tool'],
      },
      {
        label: 'arguments not valid JSON',
        reply: toolFence({ name: 'read_file', arguments: '{broken' }),
        declared: tools,
        codes: ['arguments-json'],
      },
      {
        label: 'arguments not an object',
        reply: toolFence({ name: 'read_file', arguments: ['a.txt'] }),
        declared: tools,
        codes: ['arguments-not-object'],
      },
      {
        label: 'schema type mismatch',
        reply: toolFence({ name: 'read_file', arguments: { path: 42 } }),
        declared: tools,
        codes: ['schema-type'],
      },
      {
        label: 'call is not a JSON object',
        reply: toolFence('just a string'),
        declared: tools,
        codes: ['call-not-object'],
      },
      {
        label: 'missing tool name',
        reply: toolFence({ arguments: {} }),
        declared: tools,
        codes: ['missing-name'],
      },
      {
        label: 'run_code without code',
        reply: toolFence({ name: 'run_code', arguments: { description: 'x' } }),
        declared: ptcTools,
        codes: ['run-code-invalid'],
      },
    ]
    for (const testCase of cases) {
      const { result, events } = parseWithDiagnostics(testCase.reply, testCase.declared)
      expect(result.rejectedCalls, testCase.label).toBe(true)
      expect(events, testCase.label).toHaveLength(1)
      expect(events[0]!.reasonCodes, testCase.label).toEqual(testCase.codes)
      expect(events[0]!.rejectedCallCount, testCase.label).toBe(1)
    }
  })

  it('counts rejected attempts per item even when reasons deduplicate', () => {
    const reply = toolFence(
      { name: 'read_file', arguments: { path: 42 } },
      { name: 'read_file', arguments: { path: 43 } },
    )
    const { result, events } = parseWithDiagnostics(reply, tools)
    expect(result.rejectedCalls).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]!.rejectedCallCount).toBe(2)
    expect(events[0]!.reasonCodes).toEqual(['schema-type'])
  })

  it('keeps first-occurrence order and deduplicates reason codes', () => {
    const reply = toolFence(
      { name: 'missing_one', arguments: {} },
      { name: 'read_file', arguments: { path: 42 } },
      { name: 'missing_two', arguments: {} },
      { name: 'read_file', arguments: { path: 'ok.txt' } },
    )
    const { result, events } = parseWithDiagnostics(reply, tools)
    expect(result.rejectedCalls).toBe(true)
    expect(result.calls.map((call) => call.name)).toEqual(['read_file'])
    expect(events).toHaveLength(1)
    expect(events[0]!.rejectedCallCount).toBe(3)
    expect(events[0]!.reasonCodes).toEqual(['unknown-tool', 'schema-type'])
  })

  it('reports ptc-multiple-programs for two different run_code programs', () => {
    const programs = [1, 2].map((n) => ({ name: 'run_code', arguments: { description: 'test', code: `inspect(${n})` } }))
    for (const reply of [toolFence(...programs), programs.map((program) => toolFence(program)).join('\n')]) {
      const { result, events } = parseWithDiagnostics(reply, ptcTools)
      expect(result).toMatchObject({ calls: [], rejectedCalls: true })
      expect(events).toHaveLength(1)
      expect(events[0]).toEqual({ declaredToolCount: 1, rejectedCallCount: 1, reasonCodes: ['ptc-multiple-programs'] })
      expect(JSON.stringify(events)).not.toContain('inspect(')
    }
  })

  it('never leaks rejected payload or original reason text through the callback', () => {
    const secretPath = 'SECRET_PATH_/tmp/private.txt'
    const reply = toolFence(
      { name: 'write_file', arguments: { path: secretPath, content: 'SECRET_CONTENT' } },
      { name: 'unknown_tool', arguments: {} },
    )
    const { events } = parseWithDiagnostics(reply, tools)
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain(secretPath)
    expect(serialized).not.toContain('SECRET_CONTENT')
    expect(serialized).not.toContain('未知工具')
    expect(events[0]!.reasonCodes).toEqual(['unknown-tool'])
    expect(Object.keys(events[0]!).sort()).toEqual(['declaredToolCount', 'reasonCodes', 'rejectedCallCount'])
    expect(typeof events[0]!.declaredToolCount).toBe('number')
    expect(typeof events[0]!.rejectedCallCount).toBe('number')
    expect(events[0]!.reasonCodes.every((code) => typeof code === 'string')).toBe(true)
  })

  it('counts only usable function declarations, matching the tool contract', () => {
    const messy: InboundTool[] = [
      { type: 'function', function: { name: 'read_file' } },
      { type: 'function' },
      { type: 'function', function: { name: '' } },
      { type: 'custom', function: { name: 'ignored_tool' } },
    ]
    const { events } = parseWithDiagnostics('```doubao-tool\n{broken}\n```', messy)
    expect(events).toHaveLength(1)
    expect(events[0]!.declaredToolCount).toBe(1)
    expect(buildToolContract(messy)).toContain('read_file')
    expect(buildToolContract(messy)).not.toContain('ignored_tool')
  })

  it('keeps the options argument working alongside the diagnostics callback', () => {
    const readImage: InboundTool = {
      type: 'function',
      function: { name: 'read_image', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    }
    const events: ToolCallDiagnostics[] = []
    const reply = toolFence({ name: 'read_image', arguments: { path: '0123456789abcdef01234567.png' } })
    const result = parseToolCalls(reply, [readImage], makeId, [], { stagedImageDir: '/tmp/staged' }, (diagnostics) => events.push(diagnostics))
    expect(result.rejectedCalls).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ declaredToolCount: 1, rejectedCallCount: 1, reasonCodes: ['staged-image-loop'] })
  })
})