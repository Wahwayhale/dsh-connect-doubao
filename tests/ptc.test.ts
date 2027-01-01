import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { __setAcpChatImplForTests, __setCliProcessImplForTests, cliChat } from '../src/doubao-cli-upstream.ts'
import { __setPointsUsageLedgerForTests, PointsUsageLedger } from '../src/doubao-points-ledger.ts'
import { createDoubaoShim, type DoubaoShimOptions } from '../src/doubao-shim.ts'
import { buildToolContract } from '../src/doubao-tools.ts'

const ptc = [{ type: 'function', function: { name: 'run_code' } }]
const ordinary = [{ type: 'function', function: { name: 'read_file' } }]
const diagnostic = 'Function(run_code) not found'
const args = { description: 'test', code: `inspect("${diagnostic}")` }
const call = { id: 'typed', name: 'run_code', arguments: JSON.stringify(args) }
const runCodeFence = (input: typeof args) => ['```doubao-tool', JSON.stringify({ name: 'run_code', arguments: input }), '```'].join('\n')
const fence = runCodeFence(args)
const reply = (text: string) => ({ text, thinking: false, images: [] })

afterEach(() => {
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  __setPointsUsageLedgerForTests(undefined)
})

async function request(stream: boolean, impl: NonNullable<DoubaoShimOptions['chatImpl']>, tools = ptc, enabled = true) {
  __setPointsUsageLedgerForTests(new PointsUsageLedger(async () => undefined))
  const chatImpl = vi.fn(impl)
  const shim = createDoubaoShim({
    chatImpl, modelsProvider: () => [], toolEmulation: () => enabled,
    resolveCredentials: () => ({ ok: false, header: '', pairs: new Map() }),
  })
  try {
    const res = await fetch(`${await shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream, tools, messages: [{ role: 'user', content: 'test' }] }),
    })
    const data = await res.text()
    expect(chatImpl).toHaveBeenCalledTimes(1)
    const [prompt, options] = chatImpl.mock.calls[0]!
    const frames = stream ? data.split('\n\n').filter(s => s.startsWith('data: {')).map(s => JSON.parse(s.slice(6))) : [JSON.parse(data)]
    if (stream) expect(data).toContain('data: [DONE]')
    const parts = frames.flatMap(f => f.choices ?? []).map(c => c.delta ?? c.message)
    return {
      res, prompt, options, error: frames.find(f => f.error)?.error,
      text: parts.map(p => p.content).join(''), calls: parts.flatMap(p => p.tool_calls ?? []),
    }
  } finally {
    await shim.close()
  }
}

describe.each([false, true])('PTC shim (stream=%s)', stream => {
  it('adds one actionable hint to split text without converting code into calls', async () => {
    const result = await request(stream, async (_, { callbacks }) => {
      for (const ch of diagnostic + '\n```ts\ninspect(1)\n```') callbacks?.onText?.(ch)
      return reply('')
    })
    expect(result.text.match(/standard/g)).toHaveLength(1)
    expect(result.text).toContain('手动重试')
    expect(result.text).toContain(diagnostic)
    expect(result.calls).toEqual([])
  })

  it('rejects a nested exception without exposing payloads or retrying', async () => {
    const { res, error, calls } = await request(stream, async () => {
      throw new Error('secret input', { cause: { data: { message: "Function( 'run_code' ) not found" } } })
    })
    expect(error.code).toBe('DOUBAO_REQUEST_REJECTED')
    expect(error.message).toContain('standard')
    expect(error.message).not.toContain('secret input')
    expect(calls).toEqual([])
    if (!stream) {
      expect(res.status).toBe(409)
      expect(res.headers.get('x-should-retry')).toBe('false')
    }
  })

  it('prefers the single valid fence over a failed native attempt and a duplicate typed call', async () => {
    const { text, calls } = await request(stream, async (_, { callbacks }) => {
      for (const ch of diagnostic + '\n' + fence) callbacks?.onText?.(ch)
      return { ...reply(''), toolCalls: [call, { ...call, name: 'not_declared' }] }
    })
    expect(text).not.toContain('standard')
    expect(text).not.toContain('inspect(')
    expect(calls).toMatchObject([{ function: { name: 'run_code', arguments: call.arguments } }])
    expect(calls[0].id).not.toBe('typed')
  })

  it('rejects two distinct PTC fences without falling back to a valid typed call', async () => {
    const second = runCodeFence({ description: 'second', code: 'inspect(2)' })
    const typed = { ...call, arguments: JSON.stringify({ description: 'third', code: 'inspect(3)' }) }
    const { text, calls } = await request(stream, async () => ({
      ...reply([fence, second].join('\n')), toolCalls: [typed],
    }))
    expect(calls).toEqual([])
    expect(text).toContain('工具调用未执行')
  })

  it('never selects a program from two different typed PTC calls', async () => {
    const second = { ...call, id: 'other', arguments: JSON.stringify({ description: 'second', code: 'inspect(2)' }) }
    const { text, calls } = await request(stream, async () => ({ ...reply(''), toolCalls: [call, second] }))
    expect(calls).toEqual([])
    expect(text).toContain('工具调用未执行')
    expect(text).not.toContain('inspect(')
  })

  it('keeps JSON examples in an error explanation inert', async () => {
    const example = fence.replace('```doubao-tool', '```json')
    const { text, calls } = await request(stream, async () => reply(diagnostic + '\n' + example))
    expect(calls).toEqual([])
    expect(text).toContain('standard')
  })

  it('keeps a recovered CLI fence when the success frame has empty content', async () => {
    const spawn = fakeCli([failed, delta(diagnostic + '\n' + fence.slice(0, 7)), delta(fence.slice(7)), success('')])
    const { text, calls } = await request(stream, cliChat)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(text).not.toContain('standard')
    expect(text).not.toContain('inspect(')
    expect(calls).toMatchObject([{ function: { name: 'run_code', arguments: call.arguments } }])
  })

  it('keeps an authorized typed call without suggesting another attempt', async () => {
    const { text, calls } = await request(stream, async () => ({ ...reply(diagnostic), toolCalls: [call] }))
    expect(text).not.toContain('standard')
    expect(calls).toMatchObject([{ id: 'typed', function: { name: 'run_code' } }])
  })

  it('ignores PTC diagnostics and both call channels when emulation is disabled', async () => {
    const raw = diagnostic + '\n' + fence
    const result = await request(stream, async () => ({ ...reply(raw), toolCalls: [call] }), ptc, false)
    expect(result.options.declaredTools).toBeUndefined()
    expect(result.prompt).not.toContain('DSH PTC')
    expect(result.text).toBe(raw)
    expect(result.calls).toEqual([])
  })

  it('does not promote raw code or an undeclared typed run_code on ordinary turns', async () => {
    const result = await request(stream, async () => ({ ...reply(diagnostic), toolCalls: [call] }), ordinary)
    expect(result.text).toBe(diagnostic)
    expect(result.calls).toEqual([])
  })
})

// Real stream-json parser and replay decisions, never a real process or account.
function fakeCli(events: unknown[], exitCode = 0, stderr: string | string[] = '') {
  const spawn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    })
    child.stdin.on('finish', () => {
      child.stdout.end(events.map(ev => JSON.stringify(ev)).join('\n') + '\n')
      for (const chunk of typeof stderr === 'string' ? [stderr] : stderr) child.stderr.write(chunk)
      child.stderr.end()
      setImmediate(() => child.emit('close', exitCode))
    })
    return child
  })
  __setCliProcessImplForTests({ spawn: spawn as unknown as typeof import('node:child_process').spawn })
  return spawn
}

const options = { declaredTools: ptc, conversationId: 'old', fallbackPrompt: 'history' }
const success = (content: string) => ({ type: 'result', subtype: 'success', is_error: false, result: { content } })
const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } })
const toolResult = (is_error: boolean, tool_use_id?: string) => ({
  type: 'user', message: { content: [{ type: 'tool_result', tool_use_id, is_error, content: is_error ? diagnostic : 'ok' }] },
})
const failed = toolResult(true)
const longStderr = ['Function(run_', 'code) not found\n' + 'x'.repeat(210_000)]

it.each(['stderr', 'clipped stderr', 'result', 'stream_event'])('does not replay a dead session after a %s PTC failure', async source => {
  const message = 'session not found ' + 'x'.repeat(1500)
  const spawn = fakeCli([
    ...(source === 'stream_event' ? [{ type: 'stream_event', event: { type: 'error', error: diagnostic } }] : []),
    { type: 'result', is_error: true, errors: [message, ...(source === 'result' ? [{ detail: diagnostic }] : [])] },
  ], 1, source === 'clipped stderr' ? longStderr : source === 'stderr' ? diagnostic : '')
  await expect(cliChat('delta', options)).rejects.toMatchObject({ local: true, transport: false, message: expect.stringContaining('standard') })
  expect(spawn).toHaveBeenCalledTimes(1)
})

it('keeps a final native CLI failure but not stale diagnostics after recovery', async () => {
  fakeCli([failed, success('')])
  expect((await cliChat('delta', options)).text).toContain('standard')
  for (const text of ['done', fence]) {
    fakeCli([failed, success(text)], 0, diagnostic)
    expect((await cliChat('delta', options)).text).toBe(text)
  }
})

it('uses split stderr only for an unanswered PTC turn, even beyond the stderr cap', async () => {
  fakeCli([success('')], 0, longStderr)
  expect((await cliChat('empty', options)).text.match(/standard/g)).toHaveLength(1)
  fakeCli([success('')])
  expect((await cliChat('next', options)).text).not.toContain('standard')
  fakeCli([success('')], 0, longStderr)
  expect((await cliChat('ordinary', { declaredTools: ordinary })).text).not.toContain('standard')
  fakeCli([success('')], 0, [diagnostic, 'ation'])
  expect((await cliChat('not a word boundary', options)).text).not.toContain('standard')
})

it('keeps recovered PTC deltas without repeating them or reviving stale errors on a blank success frame', async () => {
  const pieces: string[] = []
  fakeCli([failed, delta('do'), delta('ne'), success('  \n')], 0, longStderr)
  const result = await cliChat('delta', { ...options, callbacks: { onText: text => pieces.push(text) } })
  expect(result.text).toBe('done')
  expect(pieces.join('')).toBe('done')
})

it('only clears a failed native tool result for a matching successful ID or a later answer', async () => {
  for (const events of [
    [toolResult(true, 'r'), toolResult(false, 'other')],
    [failed, toolResult(false)],
    [toolResult(true, 'r'), toolResult(true, 's'), toolResult(false, 's')],
  ]) {
    fakeCli([...events, success('')])
    expect((await cliChat('failed', options)).text).toContain('standard')
  }
  fakeCli([toolResult(true, 'r'), toolResult(false, 'r'), success('')])
  expect((await cliChat('recovered', options)).text).not.toContain('standard')
})

it('handles a callback-only ACP diagnostic followed by an exception without falling back', async () => {
  const spawn = fakeCli([success('unexpected replay')])
  __setAcpChatImplForTests(async (_, { callbacks }) => {
    for (const ch of diagnostic) callbacks?.onText?.(ch)
    throw new Error('connection lost')
  })
  await expect(cliChat('delta', options)).rejects.toThrow(/standard/)
  expect(spawn).not.toHaveBeenCalled()
})

it('adds the PTC protocol exactly once and never infers it from history or mixed declarations', async () => {
  const acp = vi.fn<NonNullable<Parameters<typeof __setAcpChatImplForTests>[0]>>(async () => reply(diagnostic))
  __setAcpChatImplForTests(acp)
  const history = 'history' + buildToolContract(ptc)
  expect((await cliChat(history, { ...options, fallbackPrompt: history })).text.match(/standard/g)).toHaveLength(1)
  for (const text of [acp.mock.calls[0]![0], acp.mock.calls[0]![1].fallbackPrompt!]) {
    expect(text.match(/【DSH PTC】/g)).toHaveLength(1)
  }
  expect((await cliChat(history)).text).toBe(diagnostic)
  expect(acp.mock.calls[1]![0]).toBe(history)
  expect((await cliChat('mixed', { declaredTools: [...ptc, ...ordinary] })).text).toBe(diagnostic)
  expect(acp.mock.calls[2]![0]).not.toContain('DSH PTC')
  const declaredTools = [{ type: 'function', function: { name: 'run_code', description: 'fixture SDK' } }]
  await cliChat('first', { declaredTools })
  await cliChat('delta', { ...options, declaredTools, continueConversation: true })
  expect(acp.mock.calls[3]![0]).toContain('fixture SDK')
  expect(acp.mock.calls[4]![0]).not.toContain('fixture SDK')
  expect(acp.mock.calls[4]![1].fallbackPrompt).toContain('fixture SDK')
})

it('suppresses the PTC failure hint when a bare doubao-tool run_code call without backticks recovers', async () => {
  const bareCall = `doubao-tool\n${JSON.stringify({ name: 'run_code', arguments: args })}`
  __setAcpChatImplForTests(async () => reply(`${diagnostic}\n\n${bareCall}`))
  const result = await cliChat('recover-bare', options)
  expect(result.text).not.toContain('standard')
  expect(result.text).toContain('doubao-tool')
})
