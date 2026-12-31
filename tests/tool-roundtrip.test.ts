import { BlockAssembler, createToolResultMessage, type RequestMessage, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import { DOUBAO_PROVIDER } from '../src/doubao-catalog.ts'
import { __setPointsUsageLedgerForTests, PointsUsageLedger } from '../src/doubao-points-ledger.ts'
import { createDoubaoShim, type DoubaoShimOptions } from '../src/doubao-shim.ts'

it.each(['read_file', 'run_code'])('resumes a split tool-only stream with the exact %s call assembled by DSH', async name => {
  const route = { provider: DOUBAO_PROVIDER, model: 'fixture-chat' }
  const modelsProvider = () => [{ id: route.model, name: 'Fixture', reasoning: false }]
  const ptc = name === 'run_code'
  const tool: ToolSchema = ptc ? {
    name, description: 'Run the scoped TypeScript program',
    parameters: {
      type: 'object', required: ['description', 'code'],
      properties: { description: { type: 'string' }, code: { type: 'string' } },
    },
  } : {
    name, description: 'Read one virtual fixture',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }
  const question = 'Read the sample status.'
  const opening: RequestMessage = { role: 'user', content: [{ type: 'text', text: question }] }
  const path = '样例 01.txt'
  const args = ptc
    ? { description: '读取样例状态', code: `const value = await tools.read({ file_path: "${path}" })\ninspect(value)` }
    : { path }
  const result = 'status=READY-42'
  const answer = 'The sample is ready.'
  const chatImpl = vi.fn<NonNullable<DoubaoShimOptions['chatImpl']>>()
    .mockImplementationOnce(async (_, { callbacks }) => {
      // No final text copy: the only source of the call is the fragmented live stream.
      const fence = ['```doubao-tool', JSON.stringify({ name: tool.name, arguments: args }), '```'].join('\r\n')
      for (const ch of fence) callbacks?.onText?.(ch)
      return { text: '', conversationId: 'fixture-thread', thinking: false, images: [] }
    })
    .mockImplementationOnce(async (_, { callbacks }) => {
      callbacks?.onText?.(answer)
      return { text: answer, conversationId: 'fixture-thread', thinking: false, images: [] }
    })
  const shim = createDoubaoShim({
    modelsProvider, chatImpl, toolEmulation: () => true,
    resolveCredentials: () => ({ ok: false, header: '', pairs: new Map() }),
  })
  try {
    __setPointsUsageLedgerForTests(new PointsUsageLedger(async () => undefined))
    const base = await shim.baseUrl()
    expect(new URL(base).hostname).toBe('127.0.0.1')
    // The flattened prompt no longer carries call IDs. Check the pairing on the real HTTP hop.
    const wire: unknown[][] = []
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (request.url !== `${base}/v1/chat/completions`) throw new Error('Unexpected request outside the shim')
      wire.push((await request.clone().json() as { messages: unknown[] }).messages)
      return realFetch(request, { redirect: 'error' })
    })
    const { adapter } = createDoubaoAdapter({ shim, modelsProvider })
    const turn = async (messages: RequestMessage[]) => {
      const assembler = new BlockAssembler()
      let text = ''
      const finishes = []
      for await (const chunk of adapter.stream({ ...route, tools: [tool], messages })) {
        assembler.push(chunk)
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
      }
      return { text, finishes, message: assembler.message({ ...route, replayState: assembler.replayState }) }
    }

    const first = await turn([opening])
    expect(chatImpl.mock.calls[0]![0]).toContain(tool.description)
    expect(first.finishes).toEqual(['tool-calls'])
    expect(first.text.trim()).toBe('')
    const calls = first.message.content.filter(block => block.type === 'tool-call')
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.id).toMatch(/\S/)
    expect(call.name).toBe(tool.name)
    expect(JSON.parse(call.arguments)).toEqual(args)

    const toolResult = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: result }], isError: false })
    const second = await turn([opening, first.message, toolResult])
    expect(wire).toHaveLength(2)
    expect(wire[1]).toMatchObject([
      { role: 'user' },
      { role: 'assistant', tool_calls: [{ id: call.id, function: { name: tool.name } }] },
      { role: 'tool', tool_call_id: call.id, content: result },
    ])
    expect(chatImpl).toHaveBeenCalledTimes(2)
    const [prompt, options] = chatImpl.mock.calls[1]!
    expect(options).toMatchObject({ conversationId: 'fixture-thread', continueConversation: true })
    expect(prompt.match(/^\[tool result\].*$/gm)).toEqual([expect.stringContaining(result)])
    expect(prompt).not.toContain(question)
    expect(prompt).not.toContain(path)
    expect(prompt).not.toContain(tool.description)
    expect(options.fallbackPrompt).toContain(question)
    expect(options.fallbackPrompt).toContain(path)
    expect(options.fallbackPrompt).toContain(result)
    for (const body of [chatImpl.mock.calls[0]![0], prompt, options.fallbackPrompt!]) {
      if (ptc) {
        expect(body.match(/【DSH PTC】/g)).toHaveLength(1)
        expect(body).toContain('```doubao-tool\n{"name":"run_code","arguments":')
        expect(body).toContain('await tools.name(args)')
        expect(body).toContain('inspect(')
      } else {
        expect(body).not.toContain('DSH PTC')
      }
    }
    expect(options.fallbackPrompt).toContain(tool.description)
    if (ptc) {
      expect(options.declaredTools).toMatchObject([{ type: 'function', function: { name, parameters: tool.parameters } }])
      expect(options.fallbackPrompt!.indexOf(path)).toBeLessThan(options.fallbackPrompt!.indexOf(result))
      // An ordinary user follow-up still needs the PTC protocol, not the full SDK or past code.
      chatImpl.mockResolvedValueOnce({ text: '', thinking: false, images: [], conversationId: 'fixture-thread' })
      await turn([opening, first.message, toolResult, second.message, { role: 'user', content: [{ type: 'text', text: 'Next step?' }] }])
      const [warm, opts] = chatImpl.mock.calls[2]!
      expect(opts.continueConversation).toBe(true)
      expect(warm).toContain('Next step?')
      expect(warm.match(/【DSH PTC】/g)).toHaveLength(1)
      for (const prior of [path, result, tool.description]) expect(warm).not.toContain(prior)
    }
    expect(second.finishes).toEqual(['stop'])
    expect(second.text).toBe(answer)
    expect(second.message.content).toEqual([{ type: 'text', text: answer }])
  } finally {
    vi.restoreAllMocks()
    __setPointsUsageLedgerForTests(undefined)
    await shim.close()
  }
})
