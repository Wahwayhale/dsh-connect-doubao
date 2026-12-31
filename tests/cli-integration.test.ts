import { afterEach, describe, expect, it, vi } from 'vitest'
import { DOUBAO_PROVIDER, type DoubaoModelInfo } from '../src/doubao-catalog.ts'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import { __setAcpChatImplForTests, toCliModelInfoList } from '../src/doubao-cli-upstream.ts'
import { createDoubaoShim, buildImagePrompt, type DoubaoShim } from '../src/doubao-shim.ts'
import { TOOL_FENCE_LANGUAGE } from '../src/doubao-tools.ts'
import type { ChatRequestOptions, DoubaoChatResult, StreamCallbacks } from '../src/doubao-types.ts'

const fetchQuotaMock = vi.fn()

vi.mock('../src/doubao-quota.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-quota.ts')>()
  return {
    ...actual,
    fetchQuota: (...args: unknown[]) => fetchQuotaMock(...args),
  }
})

const shims: DoubaoShim[] = []

afterEach(async () => {
  __setAcpChatImplForTests(undefined)
  vi.unstubAllEnvs()
  fetchQuotaMock.mockReset()
  vi.restoreAllMocks()
  for (const s of shims.splice(0)) await s.close()
})

const catalog: DoubaoModelInfo[] = [
  { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', reasoning: true },
  { id: 'image-gen', name: '豆包 生图', reasoning: false },
]

function quotaHealthy() {
  return { exhausted: false, windows: [], plan: '测试套餐', fetchedAt: Date.now() }
}

describe('CLI-only shim behavior (no cookie session required)', () => {
  it('serves chat when cookie session is missing and quota endpoint fails to read', async () => {
    fetchQuotaMock.mockResolvedValue({ exhausted: false, windows: [], error: 'cookie expired', fetchedAt: Date.now() })
    const chatImpl = vi.fn(async (prompt: string, options: ChatRequestOptions & { callbacks?: StreamCallbacks } = {}) => {
      options.callbacks?.onText?.('来自 ')
      options.callbacks?.onText?.('CLI')
      return { text: `来自 CLI（${options.modelKey ?? 'default'}）`, conversationId: 'conv-cli-1', thinking: false, images: [] } satisfies DoubaoChatResult
    })
    const shim = createDoubaoShim({
      chatImpl,
      modelsProvider: () => catalog,
      resolveCredentials: () => { throw new Error('DPAPI decrypt failed') },
      toolEmulation: () => true,
    })
    shims.push(shim)

    await shim.baseUrl()
    const { adapter } = createDoubaoAdapter({ shim, modelsProvider: () => catalog })
    const chunks = []
    for await (const c of adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: 'seed-2-2-preview',
      reasoningEffort: 'medium',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    })) {
      chunks.push(c)
    }
    expect(chatImpl).toHaveBeenCalledTimes(1)
    expect(chunks.some((c) => c.type === 'finish' && (c.reason.kind === 'stop'))).toBe(true)
    const stats = shim.stats()
    expect(stats.totals.requests).toBe(1)
    expect(stats.totals.succeeded).toBe(1)
  })

  it('isolates two real adapter sessions with the same opening and continues each independently', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const seen: ChatRequestOptions[] = []
    const shim = createDoubaoShim({ modelsProvider: () => catalog, chatImpl: async (_prompt, opts = {}) => {
      seen.push(opts)
      return { text: 'ok', conversationId: opts.conversationId ?? 'thread-' + seen.length, thinking: false, images: [] }
    } })
    shims.push(shim)
    await shim.baseUrl()
    const { adapter, setEnabledModelIds } = createDoubaoAdapter({ shim, modelsProvider: () => catalog })
    const send = async (sessionId: string, next: boolean) => {
      const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
      const answer = {
        role: 'assistant' as const, content: [{ type: 'text' as const, text: 'ok' }],
        source: { kind: 'model' as const, provider: DOUBAO_PROVIDER, model: catalog[0]!.id },
      }
      const messages = next ? [user('same opening'), answer, user('continue')] : [user('same opening')]
      const chunks = []
      for await (const c of adapter.stream({ provider: DOUBAO_PROVIDER, model: catalog[0]!.id, sessionId, messages })) chunks.push(c)
      expect(chunks.some(c => c.type === 'finish' && c.reason.kind === 'stop')).toBe(true)
    }
    await send('host-A', false)
    await send('host-B', false)
    // Hiding a picker entry should not break either existing session.
    setEnabledModelIds(['image-gen'])
    expect((await adapter.listModels(DOUBAO_PROVIDER)).map(m => m.id)).toEqual(['image-gen'])
    await send('host-A', true)
    await send('host-B', true)
    expect(seen[0]!.sessionKey).not.toBe(seen[1]!.sessionKey)
    expect(seen[0]!.sessionKey).not.toContain('host-A')
    expect(seen.map(s => s.conversationId)).toEqual([undefined, undefined, 'thread-1', 'thread-2'])
  })

  it('preserves each declared effort across pi-ai, HTTP and the CLI entry point', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const efforts: Array<string | undefined> = []
    __setAcpChatImplForTests(async (_prompt, opts) => {
      efforts.push(opts.effort)
      return { text: 'ok', thinking: false, images: [] }
    })
    const model = 'person-effort-test'
    const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const { models } = toCliModelInfoList([{ id: model, efforts: levels }], {}, {})
    const modelsProvider = () => models
    const shim = createDoubaoShim({ modelsProvider })
    shims.push(shim)
    await shim.baseUrl()
    const { adapter } = createDoubaoAdapter({ shim, modelsProvider })
    for (const reasoningEffort of ['off', ...levels.slice(1)]) {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: DOUBAO_PROVIDER, model, reasoningEffort,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'check level' }] }],
      })) chunks.push(chunk)
      expect(chunks.some(c => c.type === 'finish' && c.reason.kind === 'stop')).toBe(true)
    }
    expect(efforts).toEqual(levels)
  })

  it('replays the full history on assistant edits and after a failed continuation', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const seen: Array<{ prompt: string; thread?: string }> = []
    const shim = createDoubaoShim({ modelsProvider: () => catalog, chatImpl: async (prompt, opts = {}) => {
      seen.push({ prompt, thread: opts.conversationId })
      if (seen.length === 3) throw new Error('uncertain upstream state')
      return { text: 'ok', conversationId: 'thread-' + seen.length, thinking: false, images: [] }
    } })
    shims.push(shim)
    const base = await shim.baseUrl()
    const send = async (history: string[]) => {
      const messages = history.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }))
      const res = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
        body: JSON.stringify({ messages, stream: false }),
      })
      await res.text()
      return res.ok
    }
    expect(await send(['u'])).toBe(true)
    expect(await send(['u', 'edited', 'question'])).toBe(true)
    const full = ['u', 'edited', 'question', 'ok', 'follow-up']
    expect(await send(full)).toBe(false)
    expect(await send(full)).toBe(true)
    expect(seen.map(s => s.thread)).toEqual([undefined, undefined, 'thread-2', undefined])
    expect(seen[1]!.prompt).toContain('edited')
    expect(seen[3]!.prompt).toContain('question')
  })

  it('keeps arrival order even when a much older quota preflight returns last', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    fetchQuotaMock.mockImplementationOnce(async () => {
      started.resolve()
      await release.promise
      return quotaHealthy()
    }).mockResolvedValue(quotaHealthy())
    const threads: Array<string | undefined> = []
    const shim = createDoubaoShim({ modelsProvider: () => catalog, chatImpl: async (prompt, opts) => {
      threads.push(opts.conversationId)
      return { text: 'reply', conversationId: prompt.endsWith('old') ? 'old' : 'new', thinking: false, images: [] }
    } })
    shims.push(shim)
    const base = await shim.baseUrl()
    const post = async (history: string[]) => {
      const response = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
        body: JSON.stringify({ stream: false, messages: history.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) }),
      })
      await response.text()
      expect(response.status).toBe(200)
    }
    const early = post(['same', 'answer', 'old'])
    await started.promise
    try { await post(['same', 'answer', 'new']) } finally { release.resolve() }
    await early
    await post(['same', 'answer', 'new', 'reply', 'next'])
    expect(threads).toEqual([undefined, undefined, 'new'])
  })

  it('does not let a late response overwrite a newer branch of the same conversation', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const threads: Array<string | undefined> = []
    const shim = createDoubaoShim({ modelsProvider: () => catalog, chatImpl: async (_prompt, opts) => {
      const turn = threads.push(opts.conversationId)
      if (turn === 1) {
        started.resolve()
        await finish.promise
      }
      return { text: 'same', conversationId: 'thread-' + turn, thinking: false, images: [] }
    } })
    shims.push(shim)
    const base = await shim.baseUrl()
    const send = async (history: string[]) => {
      const res = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
        body: JSON.stringify({ stream: false, messages: history.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) }),
      })
      await res.text()
      expect(res.status).toBe(200)
    }
    const first = send(['question'])
    await started.promise
    try { await send(['question']) } finally { finish.resolve() }
    await first
    await send(['question', 'same', 'follow-up'])
    expect(threads).toEqual([undefined, undefined, 'thread-2'])
  })

  it.each([false, true])('does not impose a second idle timer on a busy CLI (stream=%s)', async (stream) => {
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '20')
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const acp = vi.fn(async (_prompt: string, opts: { signal?: AbortSignal }) => {
      // The real ACP pool suspends its own timer during a silent tool call.
      await new Promise(resolve => setTimeout(resolve, 80))
      opts.signal?.throwIfAborted()
      return { text: 'tool finished', conversationId: 'busy', thinking: false, images: [] }
    })
    __setAcpChatImplForTests(acp)
    const shim = createDoubaoShim({ modelsProvider: () => catalog })
    shims.push(shim)
    const res = await fetch(await shim.baseUrl() + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
      body: JSON.stringify({ stream, messages: [{ role: 'user', content: 'do work' }] }),
    })
    expect(await res.text()).toContain('tool finished')
    expect(acp).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('closes a stalled injected upstream even if it ignores abort (stream=%s)', async (stream) => {
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '20')
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const chat = vi.fn(() => new Promise<DoubaoChatResult>(() => {}))
    const shim = createDoubaoShim({ modelsProvider: () => catalog, chatImpl: chat })
    shims.push(shim)
    const res = await fetch(await shim.baseUrl() + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
      signal: AbortSignal.timeout(2_000),
      body: JSON.stringify({ stream, messages: [{ role: 'user', content: 'hello' }] }),
    })
    expect(await res.text()).toContain('没有返回任何数据')
    if (!stream) expect(res.headers.get('x-should-retry')).toBe('false')
    expect(chat).toHaveBeenCalledTimes(1)
    expect(shim.stats().totals.succeeded).toBe(0)
  })

  it('blocks request pre-emptively with 429 when cookie quota preflight confirms exhaustion', async () => {
    fetchQuotaMock.mockResolvedValue({
      exhausted: true,
      windows: [{ type: 'incentive', windowType: 3, usedPercent: 100, remainingPercent: 0, resetsAt: Date.now() + 3600_000, startedAt: Date.now(), windowMs: 3600_000 }],
      fetchedAt: Date.now(),
    })
    const chatImpl = vi.fn(async () => ({ text: 'should not run', thinking: false, images: [] }) as DoubaoChatResult)
    const shim = createDoubaoShim({
      chatImpl,
      modelsProvider: () => catalog,
      toolEmulation: () => false,
    })
    shims.push(shim)
    const base = await shim.baseUrl()
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'seed-2-2-preview', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('x-should-retry')).toBe('false')
    expect(chatImpl).not.toHaveBeenCalled()
  })

  it('round-trips prompt-emulated tool calls and passes continuation id + fallbackPrompt on follow-up', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const seen: Array<{ prompt: string; conversationId?: string; fallbackPrompt?: string }> = []
    const chatImpl = vi.fn(async (prompt: string, options: ChatRequestOptions & { callbacks?: StreamCallbacks; fallbackPrompt?: string } = {}) => {
      seen.push({
        prompt,
        ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
        ...(options.fallbackPrompt !== undefined ? { fallbackPrompt: options.fallbackPrompt } : {}),
      })
      const text = seen.length === 1
        ? `正在读取。\n\`\`\`${TOOL_FENCE_LANGUAGE}\n${JSON.stringify({ name: 'read_file', arguments: { path: 'a.txt' } })}\n\`\`\``
        : '文件内容已收到。'
      options.callbacks?.onText?.(text)
      return { text, conversationId: 'cli-thread-9', thinking: false, images: [] } satisfies DoubaoChatResult
    })
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    const base = await shim.baseUrl()
    const tools = [{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }]
    const post = async (messages: unknown[]) => {
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
        body: JSON.stringify({ model: 'seed-2-2-preview', messages, tools, stream: false }),
      })
      return r.json() as Promise<{ choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: Array<{ function: { name: string; arguments: string } }> } }> }>
    }
    const r1 = await post([{ role: 'user', content: '读一下 a.txt' }])
    expect(r1.choices[0]!.finish_reason).toBe('tool_calls')
    expect(r1.choices[0]!.message.tool_calls?.[0]?.function.name).toBe('read_file')
    expect(r1.choices[0]!.message.content).not.toContain(TOOL_FENCE_LANGUAGE)

    const r2 = await post([
      { role: 'user', content: '读一下 a.txt' },
      { role: 'assistant', content: '正在读取。', tool_calls: r1.choices[0]!.message.tool_calls },
      { role: 'tool', tool_call_id: 'call_1', content: '文件正文 OK' },
    ])
    expect(r2.choices[0]!.finish_reason).toBe('stop')
    expect(seen).toHaveLength(2)
    expect(seen[1]!.conversationId).toBe('cli-thread-9')
    expect(seen[1]!.fallbackPrompt).toContain('文件正文 OK')
    expect(seen[1]!.prompt).toContain('文件正文 OK')
  })

  it('routes image-gen model through chatImpl with imageGen skill and embeds local image file', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const dataUrl = 'data:image/png;base64,' + png.toString('base64')
    const chatImpl = vi.fn(async (_prompt: string, options: ChatRequestOptions = {}) => ({
      text: '已画好',
      thinking: false,
      images: options.skill === 'imageGen' ? [{ url: dataUrl }] : [],
    }) satisfies DoubaoChatResult)
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    const base = await shim.baseUrl()
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'image-gen', messages: [{ role: 'user', content: '画一只橘猫' }], stream: false }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { choices: Array<{ message: { content: string } }> }
    expect(chatImpl.mock.calls[0]?.[1]?.skill).toBe('imageGen')
    const content = body.choices[0]!.message.content
    const file = content.match(/!\[豆包生图 1\]\((.+)\)/)?.[1] ?? ''
    expect(file).toMatch(/\/\.dsh\/doubao-images\/[^/]+\.png$/)
    const { readFile, rm } = await import('node:fs/promises')
    try {
      expect(content).not.toContain(dataUrl)
      expect(await readFile(file)).toEqual(png)
    } finally {
      await rm(file, { force: true })
    }
  })

  it('buildImagePrompt picks plain user description and skips framework/system-reminder wrappers', () => {
    const picked = buildImagePrompt([
      { role: 'system', content: 'You are an AI agent...' },
      { role: 'user', content: '<system-reminder>Current working directory: E:\\x</system-reminder>' },
      { role: 'user', content: '一只橘猫坐在窗台上' },
    ], [])
    expect(picked).toBe('一只橘猫坐在窗台上')
  })

  it('sends full tool contract only on first turn or tool change, and still parses fences on continuation', async () => {
    fetchQuotaMock.mockResolvedValue(quotaHealthy())
    const sentPrompts: string[] = []
    let turn = 0
    const chatImpl = vi.fn(async (prompt: string, _options: ChatRequestOptions = {}) => {
      turn++
      sentPrompts.push(prompt)
      // Reply with a tool fence on turn 2 even though full contract was omitted
      const text = turn === 2
        ? `再读一次。\n\`\`\`${TOOL_FENCE_LANGUAGE}\n${JSON.stringify({ name: 'read_file', arguments: { path: 'b.txt' } })}\n\`\`\``
        : turn === 1
          ? `先看文件。\n\`\`\`${TOOL_FENCE_LANGUAGE}\n${JSON.stringify({ name: 'read_file', arguments: { path: 'a.txt' } })}\n\`\`\``
          : '全部完成。'
      return { text, conversationId: 'thread-tool-contract', thinking: false, images: [] } satisfies DoubaoChatResult
    })
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    const base = await shim.baseUrl()
    const toolsA = [{ type: 'function', function: { name: 'read_file', description: 'read file A', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }]
    const toolsB = [
      ...toolsA,
      { type: 'function', function: { name: 'write_file', description: 'write file B', parameters: { type: 'object', properties: { p: { type: 'string' } } } } },
    ]
    const post = async (messages: unknown[], tools: unknown[]) => {
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
        body: JSON.stringify({ model: 'seed-2-2-preview', messages, tools, stream: false }),
      })
      return r.json() as Promise<{ choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: Array<{ function: { name: string; arguments: string } }> } }> }>
    }

    const opening = [{ role: 'user', content: '先读 a.txt' }]
    const r1 = await post(opening, toolsA)
    expect(r1.choices[0]!.finish_reason).toBe('tool_calls')
    expect(sentPrompts[0]).toContain('你是执行型助手')

    // Continuation with same tool list: full contract NOT resent, fence still parsed
    const r2 = await post([
      ...opening,
      { role: 'assistant', content: '先看文件。', tool_calls: r1.choices[0]!.message.tool_calls },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'a 内容' },
      { role: 'user', content: '6666' },
    ], toolsA)
    expect(r2.choices[0]!.finish_reason).toBe('tool_calls')
    expect(r2.choices[0]!.message.tool_calls?.[0]?.function.name).toBe('read_file')
    expect(sentPrompts[1]).toContain('6666')
    expect(sentPrompts[1]).not.toContain('你是执行型助手')
    expect(sentPrompts[1]).not.toContain('read file A')
    expect(sentPrompts[1]!.length).toBeLessThan(400)

    // Tool list changed: new contract IS resent
    const r3 = await post([
      ...opening,
      { role: 'assistant', content: '先看文件。', tool_calls: r1.choices[0]!.message.tool_calls },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'a 内容' },
      { role: 'user', content: '6666' },
      { role: 'assistant', content: '再读一次。', tool_calls: r2.choices[0]!.message.tool_calls },
      { role: 'tool', tool_call_id: 'c2', name: 'read_file', content: 'b 内容' },
      { role: 'user', content: '换个工具写文件' },
    ], toolsB)
    expect(r3.choices[0]!.finish_reason).toBe('stop')
    expect(sentPrompts[2]).toContain('你是执行型助手')
    expect(sentPrompts[2]).toContain('write_file')
  })
})
