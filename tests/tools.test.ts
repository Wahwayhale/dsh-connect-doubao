/**
 * The prompt-level tool contract and its parser.
 *
 * These are the two halves that have to agree exactly: whatever the contract
 * tells the model to emit, the parser must accept, and the fence must vanish
 * from the text the user sees. A drift between them is invisible in a unit test
 * that only checks one side, so both are exercised against the same shape here.
 */
import { describe, expect, it } from 'vitest'
import {
  buildToolContract,
  dedupeCalls,
  parseToolCalls,
  toolResultAsText,
  taskWorkspaceOperationsToDshCalls,
  TOOL_FENCE_LANGUAGE,
} from '../src/doubao-tools.ts'

const tools = [
  { type: 'function', function: { name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'write_file', description: '写入文件' } },
]
const bashTool = [{
  type: 'function',
  function: { name: 'bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } },
}]

describe('buildToolContract', () => {
  it('makes the sole run_code an external PTC call, with a parseable example and the host schema', () => {
    const parameters = {
      type: 'object', required: ['description', 'code'],
      properties: { description: { type: 'string' }, code: { type: 'string' }, timeoutMs: { type: 'number' } },
    }
    const ptc = [{ type: 'function', function: { name: 'run_code', description: 'Use the scoped SDK', parameters } }]
    const contract = buildToolContract(ptc)
    expect(contract).toContain('DSH PTC')
    expect(contract).toContain('Use the scoped SDK')
    expect(contract).toContain(JSON.stringify(parameters))
    expect(contract).toMatch(/不是.*CLI.*原生/)
    expect(contract).toContain('await tools.name(args)')
    expect(contract).toContain('inspect(')
    expect(contract).toContain('[tool result]')
    const parsed = parseToolCalls(contract, ptc)
    expect(parsed.rejectedCalls).toBe(false)
    expect(parsed.calls).toHaveLength(1)
    expect(parsed.calls[0]!.name).toBe('run_code')
    expect(JSON.parse(parsed.calls[0]!.arguments)).toEqual({ description: expect.stringMatching(/\S/), code: expect.stringMatching(/\S/) })
    // PTC is not inferred from a substring or the first entry in a mixed declaration.
    for (const ordinary of [[...ptc, ...tools], [...tools, ...ptc], [{ type: 'function', function: { name: 'cua_run_code' } }]]) {
      expect(buildToolContract(ordinary)).not.toContain('DSH PTC')
      expect(buildToolContract(ordinary)).toContain('可用工具')
    }
  })

  it('names every tool and the fence language', () => {
    const contract = buildToolContract(tools)
    expect(contract).toContain('read_file')
    expect(contract).toContain('write_file')
    expect(contract).toContain(TOOL_FENCE_LANGUAGE)
    expect(contract).toContain('读取文件')
  })

  it('carries the parameter schema when there is one', () => {
    expect(buildToolContract(tools)).toContain('"path"')
  })

  it('is empty when nothing usable was declared', () => {
    expect(buildToolContract([])).toBe('')
    expect(buildToolContract([{ type: 'function' }])).toBe('')
  })

  it('tells the model not to repeat itself', () => {
    // The measured failure mode (2026-11-02) was a duplicate call, not bad JSON.
    expect(buildToolContract(tools)).toContain('不要重复')
  })

  it('forbids the hallucinated completion that soft wording produced', () => {
    // MEASURED: with polite wording the model answered 「已完成修改：…」 while
    // making 0/2 tool calls and touching nothing. The user would believe the
    // file changed. These two lines are what stopped it (2/2 calls).
    const contract = buildToolContract(tools)
    expect(contract).toContain('严禁')
    expect(contract).toContain('[tool result]')
    expect(contract).toContain('一句话告诉用户当前要做的步骤')
    expect(contract).toContain('不输出隐藏的逐步思维链')
    expect(contract).toContain('必须引用工具结果中的 diff 或统计')
    expect(contract).toContain('工具未提供')
    expect(contract).toContain('不能估算')
  })

  it('requires a re-read after each edit', () => {
    // MEASURED: chaining blind edits corrupted the file — edit N invalidates the
    // text edit N+1 was computed against (observed: 「出现 75 次」/「出现 0 次」).
    expect(buildToolContract(tools)).toContain('重新读取')
  })
})

describe('parseToolCalls', () => {
  it('requires explicit authorization and a non-empty program, not prose or a near match', () => {
    const declared = [{ type: 'function', function: { name: 'run_code' } }]
    const args = { description: 'check', code: 'inspect(42)' }
    const fence = (name: string, input: unknown = args) => ['```doubao-tool', JSON.stringify({ name, arguments: input }), '```'].join('\n')
    for (const name of ['run_cod', 'run_code2', 'RUN_CODE', 'read']) {
      expect(parseToolCalls(fence(name), declared).calls).toEqual([])
    }
    for (const code of [null, 1, ' ', undefined]) {
      expect(parseToolCalls(fence('run_code', { code }), declared).calls).toEqual([])
    }
    expect(parseToolCalls(fence('run_code'), [{ type: 'function', function: { name: 'run_cod' } }]).calls).toEqual([])
    expect(parseToolCalls('Function(run_code) not found\n' + JSON.stringify(args), declared).calls).toEqual([])
    expect(parseToolCalls(fence('run_code', args), declared).calls).toHaveLength(1)
  })

  it('does not redirect near matches for run_code to another declared tool', () => {
    const declared = ['run_code', 'run_node'].map(name => ({ type: 'function', function: { name } }))
    const parse = (name: string) => parseToolCalls('```doubao-tool\n' + JSON.stringify({ name, arguments: { code: 'inspect(1)' } }) + '\n```', declared)
    for (const name of ['RUN_CODE', 'run_mode']) expect(parse(name)).toMatchObject({ rejectedCalls: true, calls: [] })
    expect(parse('run_code').calls[0]?.name).toBe('run_code')
    expect(parse('run_nod').calls[0]?.name).toBe('run_node')
  })

  it('rejects distinct PTC programs across fences or in a batch without exposing the code', () => {
    const declared = [{ type: 'function', function: { name: 'run_code' } }]
    const calls = [1, 2].map(n => ({ name: 'run_code', arguments: { description: 'test', code: `inspect(${n})` } }))
    const fence = (value: unknown) => '```doubao-tool\n' + JSON.stringify(value) + '\n```'
    for (const text of [calls.map(fence).join('\n'), fence(calls)]) {
      const result = parseToolCalls(text, declared)
      expect(result).toMatchObject({ calls: [], rejectedCalls: true })
      expect(result.text).toContain('PTC 每轮只允许一个 run_code')
      expect(result.text).not.toContain('inspect(')
    }
    expect(parseToolCalls(fence([calls[0], calls[0]]), declared).calls).toHaveLength(1)
  })

  it('extracts one call and removes the fence from the text', () => {
    const reply = '我先读一下文件。\n\n```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```\n'
    const out = parseToolCalls(reply, tools)
    expect(out.calls).toHaveLength(1)
    expect(out.calls[0].name).toBe('read_file')
    expect(out.calls[0].arguments).toBe('{"path":"a.txt"}')
    expect(out.text).toBe('我先读一下文件。')
    expect(out.text).not.toContain('doubao-tool')
  })

  it('recovers a bare doubao-tool marker written without the opening backticks', () => {
    const prose = '我先读一下文件。'
    for (const tail of ['\n```\n', '\n```', '\n', '']) {
      const reply = prose + '\n\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}' + tail
      const out = parseToolCalls(reply, tools)
      expect(out.rejectedCalls).toBe(false)
      expect(out.calls).toHaveLength(1)
      expect(out.calls[0].name).toBe('read_file')
      expect(out.calls[0].arguments).toBe('{"path":"a.txt"}')
      expect(out.text).toBe(prose)
    }
  })

  it('recovers a bare marker with an array or OpenAI function wrapper', () => {
    const reply = 'doing\n\ndoubao-tool\n[{"name":"read_file","arguments":{"path":"a"}},{"type":"function","function":{"name":"write_file","arguments":{"path":"b"}}}]\n```\n'
    const out = parseToolCalls(reply, tools)
    expect(out.calls.map(c => c.name)).toEqual(['read_file', 'write_file'])
    expect(out.text).toBe('doing')
  })

  it('still rejects a malformed payload after a bare marker with a clear reason', () => {
    const out = parseToolCalls('结论如下\n\ndoubao-tool\n{name: 缺引号}\n```', tools)
    expect(out.calls).toEqual([])
    expect(out.rejectedCalls).toBe(true)
    expect(out.text).toContain('结论如下')
    expect(out.text).toContain('工具调用未执行')
    expect(out.text).not.toContain('doubao-tool')
  })

  it('does not treat inline mentions or fenced Markdown examples as bare calls', () => {
    const inline = '请按 doubao-tool\n{"name":"read_file","arguments":{"path":"a"}} 的说明检查。'
    expect(parseToolCalls(inline, tools).calls).toEqual([])
    const indented = '  doubao-tool\n{"name":"read_file","arguments":{"path":"a"}}\n```'
    expect(parseToolCalls(indented, tools).calls).toHaveLength(1)
    const fourTicks = '````doubao-tool\n{"name":"read_file","arguments":{"path":"a"}}\n````'
    expect(parseToolCalls(fourTicks, tools).calls).toEqual([])
    for (const example of [
      '````markdown\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a"}}\n````',
      '```text\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a"}}\n```',
      '~~~\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a"}}\n~~~',
    ]) {
      const out = parseToolCalls(example, tools)
      expect(out.calls, example).toEqual([])
      expect(out.text, example).toBe(example)
    }
  })

  it('does not eat the opening fence of a following Markdown code block after a bare call', () => {
    const withTs = '前文\n\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n\n```ts\nconsole.log(1)\n```'
    const outTs = parseToolCalls(withTs, tools)
    expect(outTs.calls).toHaveLength(1)
    expect(outTs.text).toBe('前文\n\n\n```ts\nconsole.log(1)\n```')

    const withJson = '前文\n\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```json\n{"hello":"world"}\n```'
    const outJson = parseToolCalls(withJson, tools)
    expect(outJson.calls).toHaveLength(1)
    expect(outJson.text).toBe('前文\n\n```json\n{"hello":"world"}\n```')

    const withNextParagraphFence = '前文\n\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n\n```\nplain block\n```'
    const outPlain = parseToolCalls(withNextParagraphFence, tools)
    expect(outPlain.calls).toHaveLength(1)
    expect(outPlain.text).toBe('前文\n\n\n```\nplain block\n```')
  })

  it('recovers a bare call after an inline-glued code block and with relaxed JSON comments', () => {
    const afterGlued = '示例。```json\n{"a":1}\n```\ndoubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```'
    const outGlued = parseToolCalls(afterGlued, tools)
    expect(outGlued.calls).toHaveLength(1)
    expect(outGlued.text).toBe('示例。```json\n{"a":1}\n```')

    const commented = 'doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt", // it\'s }\n}}'
    const outComment = parseToolCalls(commented, tools)
    expect(outComment.rejectedCalls).toBe(false)
    expect(outComment.calls).toHaveLength(1)
    expect(outComment.calls[0]!.arguments).toBe('{"path":"a.txt"}')
  })

  it('tolerates a stray closing fence at the tail of an explicit fence body', () => {
    const reply = 'done\n\n```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n````\n```'
    const out = parseToolCalls(reply, tools)
    expect(out.rejectedCalls).toBe(false)
    expect(out.calls).toHaveLength(1)
    expect(out.text).toBe('done')
  })

  it('keeps normal prose untouched', () => {
    const out = parseToolCalls('这就是答案，没有工具调用。', tools)
    expect(out.calls).toEqual([])
    expect(out.text).toBe('这就是答案，没有工具调用。')
  })

  it('drops a malformed fence but keeps the text', () => {
    const out = parseToolCalls('结论如下\n```doubao-tool\n{name: 缺引号}\n```', tools)
    expect(out.calls).toEqual([])
    expect(out.text).toContain('结论如下')
    expect(out.text).toContain('工具调用未执行')
  })

  it('accepts the alternate field spellings models drift to', () => {
    expect(parseToolCalls('```doubao-tool\n{"tool":"bash","params":{"cmd":"ls"}}\n```', bashTool).calls[0].name).toBe('bash')
    expect(parseToolCalls('```doubao-tool\n{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}\n```', bashTool).calls[0].arguments).toBe('{"cmd":"ls"}')
  })

  it('rejects a call whose arguments are not an object', () => {
    expect(parseToolCalls('```doubao-tool\n{"name":"bash","arguments":"ls -la"}\n```', bashTool).calls).toEqual([])
  })

  it('reads several fences and dedupes identical calls', () => {
    const one = '{"name":"write_file","arguments":{"path":"a","content":"1"}}'
    const out = parseToolCalls(
      '```doubao-tool\n' + one + '\n```\n中间\n```doubao-tool\n' + one + '\n```\n结尾\n```\n```doubao-tool\n{"name":"read_file","arguments":{"path":"b"}}\n```',
      tools,
    )
    expect(out.calls.map((c) => c.name)).toEqual(['write_file', 'read_file'])
    expect(out.text).toContain('中间')
    expect(out.text).toContain('结尾')
  })

  it('extracts array of tool calls, OpenAI function wrapper, and json fence fallback', () => {
    const arrReply = '```doubao-tool\n[{"name":"read_file","arguments":{"path":"a.ts"}},{"type":"function","function":{"name":"write_file","arguments":{"path":"b.ts"}}}]\n```'
    const arrOut = parseToolCalls(arrReply, tools)
    expect(arrOut.calls.map((c) => c.name)).toEqual(['read_file', 'write_file'])

    const jsonReply = '??\n```json\n{"name":"read_file","arguments":{"path":"c.ts"}}\n```'
    const jsonOut = parseToolCalls(jsonReply, tools)
    expect(jsonOut.calls).toHaveLength(1)
    expect(jsonOut.calls[0].name).toBe('read_file')
    expect(jsonOut.text).toBe('??')
  })

  it('filters undeclared names and arguments with the wrong JSON type', () => {
    const reply = '```doubao-tool\n' + JSON.stringify([
      { name: 'bash', arguments: { cmd: 'echo hi' } },
      { name: 'read_file', arguments: { path: 42 } },
      { name: 'read_file', arguments: { path: 'src/index.ts' } },
    ]) + '\n```'
    const out = parseToolCalls(reply, tools)
    expect(out.calls.map((call) => call.name)).toEqual(['read_file'])
    expect(out.calls[0].arguments).toBe('{"path":"src/index.ts"}')
    expect(out.rejectedCalls).toBe(true)
    expect(out.text).toContain('工具调用未执行')
  })

  it("rejects a function absent from this request's tools", () => {
    const reply = '```doubao-tool\n' + JSON.stringify({ name: 'bash', arguments: { cmd: 'echo no' } }) + '\n```'
    const out = parseToolCalls(reply, tools)
    expect(out.calls).toEqual([])
    expect(out.rejectedCalls).toBe(true)
  })

  it('gives each call a distinct id', () => {
    const body = (n: string) => '```doubao-tool\n' + JSON.stringify({ name: n, arguments: {} }) + '\n```'
    const out = parseToolCalls(`${body('a')}\n${body('b')}`, [
      { type: 'function', function: { name: 'a' } },
      { type: 'function', function: { name: 'b' } },
    ])
    expect(new Set(out.calls.map((c) => c.id)).size).toBe(2)
  })

  it('extracts an inline doubao-tool fence glued directly after prose (issue #55)', () => {
    const declared = [{
      type: 'function',
      function: { name: 'blackpig_query', parameters: { type: 'object', properties: {} } },
    }]
    const reply = '…然后按照工作区的备份流程来备份这个会话。```doubao-tool\n{"name":"blackpig_query","arguments":{}}\n```'
    const out = parseToolCalls(reply, declared)
    expect(out.calls).toHaveLength(1)
    expect(out.calls[0]?.name).toBe('blackpig_query')
    expect(out.calls[0]?.arguments).toBe('{}')
    expect(out.rejectedCalls).toBe(false)
    expect(out.text).toBe('…然后按照工作区的备份流程来备份这个会话。')
  })

  it('separates surrounding prose cleanly when removing an inline doubao-tool fence', () => {
    const withNewlineAfter = parseToolCalls(
      '前文。   ```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```\n后文。',
      tools,
    )
    expect(withNewlineAfter.calls).toHaveLength(1)
    expect(withNewlineAfter.text).toBe('前文。\n后文。')

    const gluedAfter = parseToolCalls(
      '前文。```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```后文。',
      tools,
    )
    expect(gluedAfter.calls).toHaveLength(1)
    expect(gluedAfter.text).toBe('前文。\n后文。')
  })

  it('parses single-line inline fences and fences without a newline before closing backticks', () => {
    const singleLine = parseToolCalls(
      '前文。```doubao-tool {"name":"read_file","arguments":{"path":"a.txt"}}```',
      tools,
    )
    expect(singleLine.calls).toHaveLength(1)
    expect(singleLine.calls[0]?.arguments).toBe('{"path":"a.txt"}')
    expect(singleLine.text).toBe('前文。')

    const noClosingNewline = parseToolCalls(
      '前文。```doubao-tool\n{"name":"read_file","arguments":{"path":"b.txt"}}```',
      tools,
    )
    expect(noClosingNewline.calls).toHaveLength(1)
    expect(noClosingNewline.calls[0]?.arguments).toBe('{"path":"b.txt"}')
    expect(noClosingNewline.text).toBe('前文。')
  })

  it('does not truncate on triple backticks inside JSON string arguments', () => {
    const content = '示例：\n```ts\nconsole.log(1)\n```'
    const payload = JSON.stringify({ name: 'write_file', arguments: { path: 'doc.md', content } })

    const blockOut = parseToolCalls('```doubao-tool\n' + payload + '\n```', tools)
    expect(blockOut.rejectedCalls).toBe(false)
    expect(blockOut.calls).toHaveLength(1)
    expect(JSON.parse(blockOut.calls[0]!.arguments)).toEqual({ path: 'doc.md', content })

    const inlineOut = parseToolCalls('写入说明。```doubao-tool\n' + payload + '\n```完成。', tools)
    expect(inlineOut.rejectedCalls).toBe(false)
    expect(inlineOut.calls).toHaveLength(1)
    expect(JSON.parse(inlineOut.calls[0]!.arguments)).toEqual({ path: 'doc.md', content })
    expect(inlineOut.text).toBe('写入说明。\n完成。')
  })

  it('supports inline json fallback while preserving ordinary inline json fences', () => {
    const gluedJson = parseToolCalls(
      '查询一下。```json\n{"name":"read_file","arguments":{"path":"c.ts"}}\n```',
      tools,
    )
    expect(gluedJson.calls).toHaveLength(1)
    expect(gluedJson.calls[0]?.name).toBe('read_file')
    expect(gluedJson.calls[0]?.arguments).toBe('{"path":"c.ts"}')
    expect(gluedJson.text).toBe('查询一下。')

    const mixed = parseToolCalls(
      '示例```json\n{"hello":"world"}\n```然后调用```json\n{"name":"read_file","arguments":{"path":"d.ts"}}\n```',
      tools,
    )
    expect(mixed.calls).toHaveLength(1)
    expect(mixed.calls[0]?.arguments).toBe('{"path":"d.ts"}')
    expect(mixed.text).toBe('示例```json\n{"hello":"world"}\n```然后调用')
  })

  it('ignores prose mentions, 4-backtick openers, and unclosed fences', () => {
    const mention = '请不要直接输出 ```doubao-tool 围栏，先说明你的计划。'
    expect(parseToolCalls(mention, tools)).toEqual({ calls: [], text: mention, rejectedCalls: false })

    const fourTicks = '````doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n````'
    expect(parseToolCalls(fourTicks, tools)).toEqual({ calls: [], text: fourTicks, rejectedCalls: false })

    const unclosed = '前文。```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}'
    expect(parseToolCalls(unclosed, tools)).toEqual({ calls: [], text: unclosed, rejectedCalls: false })
  })

  it('recovers relaxed JSON (trailing comma, comments, single quotes, raw newlines) and tolerates casing / 1-edit typos (issue #70)', () => {
    const out1 = parseToolCalls("```doubao-tool\n{'name':'Read_File','arguments':{'path':'a.txt', // note\n}}\n```", tools)
    expect(out1.calls).toHaveLength(1)
    expect(out1.calls[0]?.name).toBe('read_file')
    expect(JSON.parse(out1.calls[0]!.arguments)).toEqual({ path: 'a.txt' })
    expect(out1.rejectedCalls).toBe(false)

    const out2 = parseToolCalls('```doubao-tool\n{"name":"read_fil","arguments":{"path":"b.ts"}}\n```', tools)
    expect(out2.calls.map((c) => c.name)).toEqual(['read_file'])

    const out3 = parseToolCalls('```doubao-tool\n{"name":"write_file","arguments":{"path":"test.js","content":"const a = 1;\n// ```js sample\nconst b = 2;"}}\n```', tools)
    expect(out3.calls).toHaveLength(1)
    expect(out3.calls[0]?.name).toBe('write_file')
    expect(JSON.parse(out3.calls[0]!.arguments).content).toContain('const b = 2;')
    expect(out3.rejectedCalls).toBe(false)
  })

  it('passes through extra/missing schema fields for DSH self-correction and emits specific rejection reasons', () => {
    const strictTool = [{
      type: 'function',
      function: {
        name: 'write_file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    }]
    // Extra field & missing required are passed through so DSH can report the concrete error.
    const pass = parseToolCalls('```doubao-tool\n{"name":"write_file","arguments":{"path":"t.ts","extra":true}}\n```', strictTool)
    expect(pass.calls).toHaveLength(1)
    expect(pass.rejectedCalls).toBe(false)

    // Unknown tool reports the exact name and available list.
    const unknown = parseToolCalls('```doubao-tool\n{"name":"totally_missing","arguments":{}}\n```', tools)
    expect(unknown.calls).toEqual([])
    expect(unknown.rejectedCalls).toBe(true)
    expect(unknown.text).toContain('未知工具 "totally_missing"')
    expect(unknown.text).toContain('read_file')
    expect((unknown.rejectionReasons ?? []).length).toBeGreaterThan(0)
  })
})

describe('taskWorkspaceOperationsToDshCalls', () => {
  it('maps a native write only to a declared compatible DSH write function', () => {
    const allowed = [{ type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'], additionalProperties: false } } }]
    const result = taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'write_file', path: 'src/example.ts', mode: 'replace', content: 'export {}' }] }, allowed)
    expect(result.reason).toBeUndefined()
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]?.name).toBe('write')
    expect(JSON.parse(result.calls[0]!.arguments)).toEqual({ file_path: 'src/example.ts', content: 'export {}' })
  })
  it('routes task operations into run_code when that is the only declared tool', () => {
    // PTC turns declare exactly one tool; without this the whole turn is refused.
    const allowed = [{ type: 'function', function: { name: 'run_code', parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' } } } } }]
    const mixed = taskWorkspaceOperationsToDshCalls({
      operations: [{ type: 'write_file', path: 'example.ts', mode: 'replace', content: 'export {}' }],
    }, [...allowed, ...tools])
    expect(mixed.calls.map(call => call.name)).toEqual(['write_file'])
    const init = taskWorkspaceOperationsToDshCalls({
      operations: [
        { type: 'ensure_dir', path: '.sessions/s1/memory' },
        { type: 'ensure_file', path: '.sessions/s1/board.md' },
      ],
    }, allowed)
    expect(init.reason).toBeUndefined()
    expect(init.calls).toHaveLength(1)
    expect(init.calls[0]?.name).toBe('run_code')
    const initArgs = JSON.parse(init.calls[0]!.arguments)
    expect(initArgs.code).toContain('mkdir')
    expect(initArgs.code).toContain('.sessions/s1/memory')

    // mode:"append" is how a task turn appends to its own trajectory file; it
    // must become appendFile, never writeFile, or the log is truncated.
    const append = taskWorkspaceOperationsToDshCalls({
      operations: [{ type: 'write_file', path: '.sessions/s1/trajectory.jsonl', mode: 'append', content: '{"role":"assistant"}' }],
    }, allowed)
    expect(append.calls).toHaveLength(1)
    const appendCode = JSON.parse(append.calls[0]!.arguments).code
    expect(appendCode).toContain('appendFile')
    expect(appendCode).not.toContain('writeFile(')

    // The same path guard still applies inside the generated program.
    expect(taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'write_file', path: '../escape', mode: 'replace', content: 'x' }] }, allowed).calls).toEqual([])
  })

  it('rejects traversal paths, undeclared tools, and unknown operations', () => {
    expect(taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'write_file', path: '../outside', mode: 'replace', content: 'x' }] }, []).calls).toEqual([])
    expect(taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'run_shell', command: 'x' }] }, []).calls).toEqual([])
  })
})
describe('dedupeCalls', () => {
  it('keeps first occurrence per name+arguments', () => {
    const calls = [
      { id: '1', name: 'a', arguments: '{}' },
      { id: '2', name: 'a', arguments: '{}' },
      { id: '3', name: 'a', arguments: '{"x":1}' },
    ]
    expect(dedupeCalls(calls).map((c) => c.id)).toEqual(['1', '3'])
  })
})

describe('toolResultAsText', () => {
  it('preserves tool-reported file diff counts in the recorded result', () => {
    const result = { status: 'success', diff: { addedLines: 2, deletedLines: 1 } }
    expect(toolResultAsText('edit_file', result)).toBe('[tool result] edit_file: ' + JSON.stringify(result))
  })

  it('uses the prefix the contract promises', () => {
    expect(toolResultAsText('read_file', '内容').startsWith('[tool result] read_file:')).toBe(true)
    expect(toolResultAsText(undefined, 'ok')).toBe('[tool result] ok')
  })

  it('serialises non-string content', () => {
    expect(toolResultAsText('t', { a: 1 })).toContain('{"a":1}')
  })
})
