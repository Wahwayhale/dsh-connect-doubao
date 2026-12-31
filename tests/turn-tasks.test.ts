import type { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { ServerResponse } from 'node:http'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadDoubaoCredentials } from '../src/doubao-auth.ts'
import {
  __setCliProcessImplForTests, enqueueCliTurn, invalidateCliModels, liveCliModels, refreshCliModels,
} from '../src/doubao-cli-upstream.ts'
import { buildDoubaoToolSpecs, runUpstreamSkillTurn } from '../src/doubao-dsh-tools.ts'
import { PointsUsageLedger, __setPointsUsageLedgerForTests } from '../src/doubao-points-ledger.ts'
import { invalidateQuotaCache } from '../src/doubao-quota.ts'
import { hostSessionKey, SESSION_HEADER } from '../src/doubao-session.ts'
import { createDoubaoShim, type DoubaoShim, type DoubaoShimOptions } from '../src/doubao-shim.ts'
import { DoubaoTaskTracker, getDoubaoTaskTracker } from '../src/doubao-tasks.ts'

vi.mock('../src/doubao-auth.ts', async original => ({
  ...await original<typeof import('../src/doubao-auth.ts')>(), loadDoubaoCredentials: vi.fn(),
}))
// Each test owns an ephemeral server. Do not pool its client sockets across
// teardown, especially during the forced disconnect and cancellation cases.
const localFetch = globalThis.fetch
const tracker = getDoubaoTaskTracker()
let ledger: PointsUsageLedger
let shim: DoubaoShim | undefined
const http = vi.fn<typeof fetch>()
const balance = (n: number) => Response.json({ data: { quota_remaining_amount: n } })
const skill = { kind: 'office', label: 'Office', prompt: 'private test prompt' }
const reply = { text: 'done', images: [], thinking: false }

beforeEach(() => {
  vi.mocked(loadDoubaoCredentials).mockReturnValue({ ok: false, header: '', pairs: new Map() })
  vi.stubGlobal('fetch', http)
  ledger = new PointsUsageLedger('quota')
  __setPointsUsageLedgerForTests(ledger)
})
afterEach(async () => {
  await shim?.close()
  shim = undefined
  tracker.dispose()
  invalidateQuotaCache()
  invalidateCliModels()
  __setCliProcessImplForTests(undefined)
  __setPointsUsageLedgerForTests(undefined)
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})
function signedIn() {
  vi.mocked(loadDoubaoCredentials).mockReturnValue({ ok: true, header: 'sessionid=test', pairs: new Map([['sessionid', 'test']]) })
}
async function request(chatImpl: NonNullable<DoubaoShimOptions['chatImpl']>, stream = false, model = '9') {
  shim = createDoubaoShim({ chatImpl, modelsProvider: () => [] })
  return localFetch(await shim.baseUrl() + '/v1/chat/completions', {
    method: 'POST', headers: { connection: 'close', authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ stream, model, messages: [{ role: 'user', content: skill.prompt }] }),
  })
}

// Hold real socket writes, not the finish event: Node has accepted end(), but
// the final bytes are still buffered and can be lost on disconnect.
async function pendingDelivery(stream: boolean) {
  const paused = Promise.withResolvers<{ res: ServerResponse; flush: () => void }>()
  const end = ServerResponse.prototype.end
  const spy = vi.spyOn(ServerResponse.prototype, 'end').mockImplementationOnce(function (
    this: ServerResponse, ...args: Parameters<ServerResponse['end']>
  ) {
    const socket = this.socket!
    socket.cork()
    const uncork = vi.spyOn(socket, 'uncork').mockImplementation(() => {})
    const result = end.apply(this, args)
    paused.resolve({ res: this, flush: () => { uncork.mockRestore(); socket.uncork() } })
    return result
  })
  const chat = vi.fn<NonNullable<DoubaoShimOptions['chatImpl']>>(async (_, { callbacks }) => {
    callbacks?.onText?.(reply.text)
    return { ...reply, conversationId: 'remote-thread' }
  })
  try {
    const body = request(chat, stream).then(response => response.text()).catch(() => null)
    const pending = await paused.promise
    expect(pending.res.writableEnded).toBe(true)
    expect(pending.res.writableFinished).toBe(false)
    return { ...pending, body, chat }
  } finally { spy.mockRestore() }
}

function fakeCli(ok: boolean, error = 'failed') {
  const start = vi.fn((_bin: string, _args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    })
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({ type: 'result', subtype: ok ? 'success' : 'error', is_error: !ok,
        result: { content: 'created document' }, errors: ok ? [] : [error], session_id: 'fake-skill' }) + '\n')
      child.emit('close', ok ? 0 : 1)
    })
    return child
  })
  __setCliProcessImplForTests({ spawn: start as unknown as typeof spawn })
  return start
}

describe('one task lifecycle across native skills, JSON and SSE', () => {
  it('settles exactly once on reentrant cancel and removes parent listeners', () => {
    const t = new DoubaoTaskTracker()
    const parent = new AbortController()
    const remove = vi.spyOn(parent.signal, 'removeEventListener')
    const h = t.start('chat', 'Chat', parent.signal)
    h.signal.addEventListener('abort', () => h.complete('too late'))
    expect(t.cancel(h.id)).toBe(true)
    expect(t.cancel(h.id)).toBe(false)
    expect(remove).toHaveBeenCalledOnce()
    expect(t.snapshot().recentTasks.map(task => task.status)).toEqual(['cancelled'])
    const immediate = t.start('image', 'Image', AbortSignal.abort())
    expect(immediate.signal.aborted).toBe(true)
    expect(t.snapshot().activeTasks).toEqual([])
    expect(t.snapshot().recentTasks[0]?.status).toBe('cancelled')
  })
  it.each([[false, '9', 'chat'], [true, 'image-gen', 'image']] as const)('tracks %s / %s through delivery', async (stream, model, kind) => {
    const response = await request(async () => {
      expect(tracker.snapshot().activeTasks).toMatchObject([{ kind }])
      return reply
    }, stream, model)
    expect(await response.text()).toContain('done')
    const snap = tracker.snapshot()
    expect(snap.activeTasks).toEqual([])
    expect(snap.recentTasks[0]).toMatchObject({ kind, status: 'completed' })
    expect(JSON.stringify(snap)).not.toContain(skill.prompt)
    expect(ledger.view().entries).toHaveLength(1)
  })
  it('uses the live account default for the task, JSON metadata and billing without forcing a model', async () => {
    const host = hostSessionKey('test')
    const chatImpl: DoubaoShimOptions['chatImpl'] = async (_, options) => {
      expect(options.modelKey).toBeUndefined()
      expect(tracker.snapshot().activeTasks).toHaveLength(0)
      expect(tracker.snapshot(Date.now(), host).activeTasks[0]?.label).toBe('Dynamic')
      return reply
    }
    const modelsProvider = () => [{ id: 'dynamic', name: 'Dynamic', reasoning: false, isDefault: true }]
    shim = createDoubaoShim({ chatImpl, modelsProvider })
    const res = await localFetch(await shim.baseUrl() + '/v1/chat/completions', {
      method: 'POST', headers: { connection: 'close', authorization: 'Bearer ' + shim.token(), 'content-type': 'application/json', [SESSION_HEADER]: host },
      body: JSON.stringify({ stream: false, messages: [{ role: 'user', content: 'test' }] }),
    })
    expect(await res.json()).toMatchObject({ model: 'dynamic', requested_model: { item_key: 'dynamic', name: 'Dynamic' } })
    expect(ledger.view().entries[0]).toMatchObject({ model: 'dynamic', modelName: 'Dynamic' })
  })

  it('counts the verified images actually written to the reply, not URLs or duplicate bytes', async () => {
    const verifiedBytes = Buffer.from('89504e470d0a1a0a00000000', 'hex')
    const images = ['a', 'b'].map(url => ({ url, verifiedBytes }))
    const response = await request(async () => ({ ...reply, images }), false, 'image-gen')
    expect(await response.text()).toContain('doubao-images')
    expect(tracker.snapshot().recentTasks[0]?.detail).toBe('1 file(s)')
    expect(http).not.toHaveBeenCalled()
  })

  it.each([true, false])('cancels a stalled transport without replaying, stream=%s', async stream => {
    const called = Promise.withResolvers<AbortSignal>()
    const pending = request(async (_, { signal }) => {
      called.resolve(signal!)
      return new Promise(() => {})
    }, stream)
    const signal = await called.promise
    const task = tracker.snapshot().activeTasks[0]!
    expect(tracker.cancel(task.id)).toBe(true)
    const result = await pending
    if (!stream) expect(result.headers.get('x-should-retry')).toBe('false')
    expect(await result.text()).toContain('DOUBAO_CANCELLED')
    expect(signal.aborted).toBe(true)
    expect(tracker.snapshot().recentTasks[0]).toMatchObject({ id: task.id, status: 'cancelled' })
    expect(ledger.view().entries).toHaveLength(0)
  })
  it('discards a live SSE turn on client disconnect and bills only the next success', async () => {
    signedIn()
    http.mockResolvedValueOnce(balance(100)).mockResolvedValueOnce(balance(97)).mockResolvedValueOnce(balance(92))
    const late = Promise.withResolvers<typeof reply>()
    const chat = vi.fn<NonNullable<DoubaoShimOptions['chatImpl']>>()
      .mockImplementationOnce((_, { callbacks }) => {
        callbacks?.onText?.('partial')
        return late.promise
      })
      .mockResolvedValue(reply)
    const response = await request(chat, true)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    const { id } = tracker.snapshot().activeTasks[0]!
    try {
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      // Headers and the role frame alone do not prove that text reached the client.
      let data = ''
      while (!data.includes('partial')) {
        const { done, value } = await reader.read()
        if (done) throw new Error('SSE ended before the first text delta')
        data += value
      }
      expect(tracker.snapshot().activeTasks).toMatchObject([{ id, kind: 'chat', status: 'running' }])
      const signal = chat.mock.calls[0]![1].signal!
      expect(signal.aborted).toBe(false)
      await reader.cancel()
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ id, status: 'cancelled' }] })
      expect(ledger.view().entries).toEqual([])
      expect(http).toHaveBeenCalledOnce()
    } finally { late.resolve(reply) }

    // A late success must not claim the next turn's balance delta or leave its probe open.
    const next = await localFetch(response.url, {
      method: 'POST', headers: { connection: 'close', authorization: `Bearer ${shim!.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: false, model: 'next', messages: [{ role: 'user', content: 'next' }] }),
    })
    expect(await next.json()).toMatchObject({ choices: [{ message: { content: reply.text } }] })
    await vi.waitFor(() => expect(ledger.view()).toMatchObject({
      totalCalls: 1, totalMeasuredPoints: 5, entries: [{ model: 'next', points: 5 }],
    }))
    expect(tracker.snapshot()).toMatchObject({
      activeTasks: [], recentTasks: [{ status: 'completed' }, { id, status: 'cancelled' }],
    })
    expect(chat).toHaveBeenCalledTimes(2)
    expect(http).toHaveBeenCalledTimes(3)
  })
  it.each([false, true])('does not commit a lost final write, but bills the completed upstream once (stream=%s)', async stream => {
    signedIn()
    const after = Promise.withResolvers<Response>()
    http.mockResolvedValueOnce(balance(100)).mockReturnValueOnce(after.promise)
    const { res, body, chat, flush } = await pendingDelivery(stream)
    try {
      expect(tracker.snapshot().activeTasks).toMatchObject([{ status: 'running' }])
      expect(shim!.stats()).toMatchObject({ activeConversations: 0, totals: { succeeded: 0, failed: 0 } })
      // The socket can die before ServerResponse itself is marked destroyed.
      res.socket!.destroy()
      expect(await body).toBeNull()
      await vi.waitFor(() => expect(shim!.stats().totals.failed).toBe(1))
      expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ status: 'cancelled' }] })
      expect(chat.mock.calls[0]![1].signal!.aborted).toBe(true)
      expect(ledger.view().totalCalls).toBe(0)
    } finally {
      flush()
      after.resolve(balance(96))
    }
    await vi.waitFor(() => expect(ledger.view()).toMatchObject({ totalCalls: 1, totalMeasuredPoints: 4 }))
    expect(shim!.stats()).toMatchObject({ activeConversations: 0, totals: { succeeded: 0, failed: 1 } })
    expect(http).toHaveBeenCalledTimes(2)
    expect(chat).toHaveBeenCalledOnce()
  })

  it.each([
    { stream: false, action: 'cancel' }, { stream: true, action: 'cancel' },
    { stream: false, action: 'unload' }, { stream: true, action: 'unload' },
  ])('stops a buffered final write on $action without losing the upstream charge (stream=$stream)', async ({ stream, action }) => {
    const { res, body, chat, flush } = await pendingDelivery(stream)
    const server = shim!
    try {
      const { id } = tracker.snapshot().activeTasks[0]!
      if (action === 'cancel') {
        expect(tracker.cancel(id)).toBe(true)
      } else {
        await server.close()
        shim = undefined
      }
      expect(await body).toBeNull()
      expect(res.destroyed).toBe(true)
      expect(chat.mock.calls[0]![1].signal!.aborted).toBe(true)
      expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ id, status: 'cancelled' }] })
      // Unloading invalidates the account; the old turn cannot mutate its successor's stats.
      expect(server.stats()).toMatchObject({
        activeConversations: 0, totals: { succeeded: 0, failed: action === 'cancel' ? 1 : 0 },
      })
      expect(ledger.view().totalCalls).toBe(1)
      expect(chat).toHaveBeenCalledOnce()
    } finally { flush() }
  })

  it.each([false, true])('commits task, stats and session together only on finish (stream=%s)', async stream => {
    const { res, body, chat, flush } = await pendingDelivery(stream)
    try {
      expect(tracker.snapshot().activeTasks).toHaveLength(1)
      expect(shim!.stats()).toMatchObject({ activeConversations: 0, totals: { succeeded: 0 } })
    } finally { flush() }
    const wire = await body
    expect(wire).toContain('done')
    if (stream) expect(wire!.match(/data: \[DONE\]\n\n/g)).toHaveLength(1)
    else expect(JSON.parse(wire!)).toMatchObject({ choices: [{ message: { content: reply.text } }] })
    expect(res.writableFinished).toBe(true)
    expect(chat.mock.calls[0]![1].signal!.aborted).toBe(false)
    expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ status: 'completed' }] })
    expect(shim!.stats()).toMatchObject({ activeConversations: 1, totals: { succeeded: 1, failed: 0 } })
    expect(ledger.view().totalCalls).toBe(1)
  })

  it('cancels the quota preflight and still responds to a connected caller', async () => {
    signedIn()
    const called = Promise.withResolvers<AbortSignal>()
    http.mockImplementation(async (_, init) => {
      const s = init!.signal!
      called.resolve(s)
      return new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)))
    })
    const chat = vi.fn(async () => reply)
    const pending = request(chat)
    const signal = await called.promise
    tracker.cancel(tracker.snapshot().activeTasks[0]!.id)
    expect(await (await pending).text()).toContain('DOUBAO_CANCELLED')
    expect(signal.aborted).toBe(true)
    expect(chat).not.toHaveBeenCalled()
  })
  it('records failures, not prompts or server diagnostics, and frees the task', async () => {
    const response = await request(async () => { throw new Error(skill.prompt) })
    expect(response.ok).toBe(false)
    expect(tracker.snapshot().activeTasks).toEqual([])
    expect(tracker.snapshot().recentTasks[0]?.status).toBe('failed')
    expect(JSON.stringify(tracker.snapshot())).not.toContain(skill.prompt)
  })
})

describe('native skill image text model', () => {
  const flash = 'person-deepseek-v4-1-flash-261017'
  const seedream = { kind: 'seedream', label: 'Seedream', prompt: skill.prompt, imageTextModelId: flash }

  function fakeCatalog(...ids: string[]) {
    const models = ids.map(id => ({ id, name: `Display ${id}` }))
    const list = vi.fn((_bin, _args, _opts, done) => done(null, JSON.stringify({ result: { models } }), ''))
    __setCliProcessImplForTests({ execFile: list as unknown as typeof execFile })
    return list
  }

  function imageTool(getPin?: () => string) {
    const tools = buildDoubaoToolSpecs({
      getExtraSkillDirs: () => [],
      runSkill: input => runUpstreamSkillTurn(getPin ? { ...input, imageTextModelId: getPin() } : input),
    })
    return tools.find(s => s.tool.name === 'doubao_generate_image')!.tool
  }

  // One row per spawned turn, including every --model so duplicates cannot hide.
  function submittedModels(start: ReturnType<typeof fakeCli>) {
    return start.mock.calls.map(([, args]) => args.flatMap((arg, i) => {
      if (arg !== '--model') return []
      expect(i + 1).toBeLessThan(args.indexOf('-p'))
      return [args[i + 1]]
    }))
  }

  it('passes the exact live host ID once for generation, editing and design, independently of Seedream version', async () => {
    const list = fakeCatalog('9', flash, '0')
    const start = fakeCli(true)
    let pin = flash
    const image = imageTool(() => pin)
    expect(image.parameters.properties).not.toHaveProperty('imageTextModelId')
    await image.execute({ prompt: '绘图', imageTextModelId: '9', modelVersion: 'seedream_5.5' })
    const ref = 'https://example.test/ref.png'
    await image.execute({ prompt: '改图', referenceImages: ref })
    pin = '0' // A live CLI ID, not a legacy alias for seed-lite-7b.
    await image.execute({ prompt: '设计', mode: 'design' })
    pin = ''
    await image.execute({ prompt: '默认' })

    expect(list.mock.calls.map(call => call[1])).toEqual([['model', 'list', '--json']])
    expect(submittedModels(start)).toEqual([[flash], [flash], ['0'], []])
    const prompts = start.mock.results.map(({ value }) => value.stdin.read().toString('utf8'))
    expect(prompts[0]).toContain('seedream-50')
    expect(prompts[0]).toContain('seedream_5.5')
    expect(prompts[1]).toContain('image_edit')
    expect(prompts[1]).toContain(ref)
    expect(prompts[2]).toContain('doubao-creative-design')
    expect(prompts.join('\n')).not.toContain(flash)
    expect(ledger.view().entries.map(e => e.model)).toEqual(Array(4).fill('skill:seedream'))
    expect(tracker.snapshot().activeTasks).toEqual([])
    expect(http).not.toHaveBeenCalled()
  })

  it('ignores forged tool arguments and never looks up a model for defaults or non-Seedream skills', async () => {
    const list = fakeCatalog('9')
    const start = fakeCli(true)
    await imageTool().execute({ prompt: '设计', mode: 'design', imageTextModelId: '9' })
    await imageTool(() => '').execute({ prompt: '默认' })
    await runUpstreamSkillTurn({ ...skill, imageTextModelId: 'retired' })
    // A video turn can also return a still image; that does not make it a Seedream turn.
    await runUpstreamSkillTurn({
      kind: 'seedance', label: 'Video', prompt: skill.prompt, expectedArtifacts: ['video', 'image'], imageTextModelId: 'retired',
    })
    expect(list).not.toHaveBeenCalled()
    expect(submittedModels(start)).toEqual([[], [], [], []])
    expect(ledger.view().entries.map(e => e.model)).toEqual([
      'skill:seedance', 'skill:office', 'skill:seedream', 'skill:seedream',
    ])
  })

  it.each([['retired', 1], ['image-gen', 0], ['--plan', 0]] as const)(
    'rejects an unavailable or invalid design pin %s before quota or submission', async (pin, lookups) => {
      const list = fakeCatalog('9', flash)
      const start = fakeCli(true)
      const design = imageTool(() => pin).execute({ prompt: skill.prompt, mode: 'design' })
      await expect(design).rejects.toMatchObject({ local: true })
      expect(list).toHaveBeenCalledTimes(lookups)
      expect(loadDoubaoCredentials).not.toHaveBeenCalled()
      expect(start).not.toHaveBeenCalled()
      expect(ledger.view().entries).toEqual([])
      expect(tracker.snapshot()).toMatchObject({
        activeTasks: [], recentTasks: [{ kind: 'seedream', status: 'failed', detail: 'skill_failed' }],
      })
    },
  )

  it('does not authorize a direct Seedream turn from a cached ID when live verification fails', async () => {
    const list = fakeCatalog(flash)
    const start = fakeCli(true)
    await refreshCliModels()
    invalidateCliModels()
    list.mockImplementationOnce((_bin, _args, _opts, done) => done(new Error('offline'), '', ''))
    await expect(runUpstreamSkillTurn(seedream)).rejects.toMatchObject({ local: true })
    expect(liveCliModels().some(m => m.id === flash)).toBe(true)
    expect(list).toHaveBeenCalledTimes(2)
    expect(start).not.toHaveBeenCalled()
    expect(ledger.view().entries).toEqual([])
    expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ status: 'failed' }] })
  })

  it('cancels only the waiting design and never submits it when shared model discovery finishes', async () => {
    const list = fakeCatalog(flash)
    const respond = list.getMockImplementation()!
    const release = Promise.withResolvers<void>()
    list.mockImplementationOnce((...args) => release.promise.then(() => respond(...args)))
    const start = fakeCli(true)
    const parent = new AbortController()
    const design = imageTool(() => flash).execute({ prompt: '设计', mode: 'design' }, { signal: parent.signal })
    const other = runUpstreamSkillTurn(seedream)
    parent.abort()
    try {
      await expect(design).rejects.toMatchObject({ name: 'AbortError' })
      expect(start).not.toHaveBeenCalled()
      expect(tracker.snapshot()).toMatchObject({
        activeTasks: [{ label: seedream.label }], recentTasks: [{ status: 'cancelled' }],
      })
    } finally { release.resolve(); await other }
    expect(list).toHaveBeenCalledOnce()
    expect(submittedModels(start)).toEqual([[flash]])
    expect(ledger.view().entries).toMatchObject([{ model: 'skill:seedream', modelName: seedream.label }])
    expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ status: 'completed' }, { status: 'cancelled' }] })
  })

  it('rechecks a queued design at dispatch and releases its billing probe for the next turn', async () => {
    signedIn()
    http.mockResolvedValueOnce(balance(100)).mockResolvedValueOnce(balance(97)).mockResolvedValueOnce(balance(92))
    const list = fakeCatalog(flash)
    const start = fakeCli(true)
    const image = imageTool(() => flash)
    const held = enqueueCliTurn(async () => {
      // Let the mocked catalog and quota preflight settle while dispatch is blocked.
      await new Promise(resolve => setImmediate(resolve))
      invalidateCliModels({ accountChanged: true })
    })
    await expect(image.execute({ prompt: '旧设计', mode: 'design' })).rejects.toMatchObject({ local: true })
    await held
    expect(http).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    expect(ledger.view().entries).toEqual([])
    expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ status: 'failed' }] })

    await image.execute({ prompt: '新绘图' })
    await vi.waitFor(() => expect(ledger.view().entries).toMatchObject([{ model: 'skill:seedream', points: 5 }]))
    // A successfully billed CLI call is not proof a file reached the user.
    expect(tracker.snapshot().recentTasks[0]).toMatchObject({ status: 'failed', detail: 'image_not_delivered' })
    expect(list).toHaveBeenCalledTimes(2)
    expect(submittedModels(start)).toEqual([[flash]])
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('does not retry a submitted design with Auto or the CLI default when the upstream rejects the model', async () => {
    fakeCatalog('9', flash)
    const start = fakeCli(false, 'invalid_arguments: unsupported model')
    await expect(imageTool(() => flash).execute({ prompt: '设计', mode: 'design' })).rejects.toMatchObject({
      local: false, httpStatus: 400,
    })
    expect(submittedModels(start)).toEqual([[flash]])
    expect(ledger.view().entries).toEqual([])
    expect(tracker.snapshot()).toMatchObject({ activeTasks: [], recentTasks: [{ status: 'failed' }] })
  })
})

describe('native skill billing', () => {
  it('uses an account-bound preflight and completes in the background exactly once', async () => {
    signedIn()
    const after = Promise.withResolvers<Response>()
    http.mockResolvedValueOnce(balance(100)).mockReturnValueOnce(after.promise)
    const child = fakeCli(true)
    const result = await runUpstreamSkillTurn(skill)
    expect(result.text).toBe('created document')
    expect(child).toHaveBeenCalledTimes(1)
    expect(http).toHaveBeenCalledTimes(2)
    expect(ledger.view().entries).toHaveLength(0)
    after.resolve(balance(93))
    await vi.waitFor(() => expect(ledger.view().entries).toHaveLength(1))
    expect(ledger.view().entries[0]).toMatchObject({ model: 'skill:office', modelName: 'Office', points: 7 })
    expect(ledger.view().entries[0]!.inputTokens).toBeGreaterThan(0)
    expect(JSON.stringify(ledger.view())).not.toContain(skill.prompt)
  })
  it('keeps offline costs unknown and does not bill upstream failures', async () => {
    fakeCli(true)
    await runUpstreamSkillTurn(skill)
    fakeCli(false)
    await expect(runUpstreamSkillTurn(skill)).rejects.toThrow()
    expect(ledger.view().entries.map(e => e.points)).toEqual([null])
    expect(http).not.toHaveBeenCalled()
    expect(tracker.snapshot().recentTasks[0]?.status).toBe('failed')
  })
  it('cancels a queued skill without starting a process or recording a charge', async () => {
    const lock = Promise.withResolvers<void>()
    const held = enqueueCliTurn(() => lock.promise)
    try {
      const start = fakeCli(true)
      const next = runUpstreamSkillTurn(skill)
      await new Promise(resolve => setImmediate(resolve))
      tracker.cancel(tracker.snapshot().activeTasks[0]!.id)
      await expect(next).rejects.toMatchObject({ name: 'AbortError' })
      expect(start).not.toHaveBeenCalled()
      expect(ledger.view().entries).toHaveLength(0)
    } finally { lock.resolve(); await held }
  })
})
