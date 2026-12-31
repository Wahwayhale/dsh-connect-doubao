import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_KILL_WAIT_MS, CLI_STDIO_DRAIN_MS } from '../src/doubao-cli-process.ts'
import { CLI_MAX_FRAME_BYTES } from '../src/doubao-cli-transport.ts'
import {
  __setCliProcessImplForTests,
  buildCliImagePrompt,
  cancelCliLogin,
  startCliLogin,
  clampCliEffort,
  cliAuthStatus,
  configureCliRuntimeOptions,
  createCliRuntime,
  enqueueCliTurn,
  invalidateCliModels,
  liveCliModels,
  refreshCliModels,
  resolveCliEffort,
  cliChat,
  rateFromTagList,
  readUpstreamRateMap,
  readUpstreamWindowMap,
  resolveCliModelId,
  runCliStreamTurn,
  toCliModelInfoList,
} from '../src/doubao-cli-upstream.ts'
import {
  classifyDoubaoFailure,
  isRetryableFailure,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from '../src/doubao-types.ts'
import { CLI_MODEL_TTL_MS, refreshCliCatalogForSettings, settledCliModels } from '../src/doubao-cli-models.ts'
import { createDoubaoShim, requestOptions, type DoubaoShim } from '../src/doubao-shim.ts'
import { SESSION_HEADER, hostSessionKey } from '../src/doubao-session.ts'

interface FakeCall {
  child: ChildProcess
  bin: string
  args: string[]
  input: string
  kill: ReturnType<typeof vi.fn>
  writeLine: (line: unknown) => void
  emitLines: (lines: unknown[], stderrText?: string, exitCode?: number) => void
}

/** Install a scripted `spawn` replacement and record every invocation. */
function useFakeCli(handler: (callIndex: number, args: string[]) => {
  lines?: unknown[]
  stderr?: string
  exitCode?: number
  hang?: boolean
}): FakeCall[] {
  const calls: FakeCall[] = []
  const fakeSpawn = ((bin: string, args: string[]) => {
    if (bin === 'taskkill' || args[0] === '/pid') {
      const noop = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: { on: () => {}, end: () => {} },
        kill: () => true,
        unref: () => {},
      })
      return noop as unknown as ChildProcess
    }
    const index = calls.length
    const stdout = new PassThrough()
    const stderrStream = new PassThrough()
    let input = ''
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        input += chunk.toString('utf8')
        calls[index]!.input = input
        cb()
      },
    })
    const kill = vi.fn(() => true)
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr: stderrStream,
      stdin,
      pid: 430000 + index,
      kill,
      unref: () => {},
    }) as unknown as ChildProcess

    const call: FakeCall = {
      child,
      bin,
      args: [...args],
      input: '',
      kill,
      writeLine(line) {
        if (Buffer.isBuffer(line)) { stdout.write(line); return }
        stdout.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
      },
      emitLines(lines, stderrText = '', exitCode = 0) {
        for (const line of lines) call.writeLine(line)
        if (stderrText !== '') stderrStream.write(stderrText)
        stdout.end()
        stderrStream.end()
        setTimeout(() => child.emit('close', exitCode), 0)
      },
    }
    calls.push(call)

    setTimeout(() => {
      const plan = handler(index, [...args])
      if (plan.hang) {
        stdin.on('finish', () => {
          // Keep stream open until killed; if killed emit close.
        })
        kill.mockImplementation(() => {
          setTimeout(() => child.emit('close', null), 0)
          return true
        })
        return
      }
      call.emitLines(plan.lines ?? [], plan.stderr ?? '', plan.exitCode ?? 0)
    }, 5)

    return child
  }) as unknown as typeof import('node:child_process').spawn

  __setCliProcessImplForTests({ spawn: fakeSpawn })
  return calls
}

function successLines(text: string, sessionId = '3840001') {
  return [
    { type: 'system', subtype: 'init', session_id: sessionId },
    {
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    },
    { type: 'assistant', session_id: sessionId, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: { type: 'text', content: text }, log_id: 'log-1' },
  ]
}

function fakePngBuffer(): Buffer {
  const buf = Buffer.alloc(12_000, 0x41)
  buf[0] = 0x89; buf[1] = 0x50; buf[2] = 0x4e; buf[3] = 0x47
  return buf
}

const shims: DoubaoShim[] = []

afterEach(async () => {
  vi.useRealTimers()
  __setCliProcessImplForTests(undefined)
  delete process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const s of shims.splice(0)) await s.close()
})

describe('runtime catalog and plan mode', () => {
  it('preserves the same default and effort limits through CLI refresh and disk reload', async () => {
    invalidateCliModels()
    const execFile = vi.fn((_bin, _args, _opts, done) => done(null, JSON.stringify({ result: { models: [
      { id: 'first', name: 'First', efforts: ['low'] },
      { id: 'other', name: 'Other', efforts: ['high'], is_default: true },
    ] } }), ''))
    __setCliProcessImplForTests({ execFile: execFile as unknown as typeof import('node:child_process').execFile })
    try {
      liveCliModels() // static fallback must not delay discovery
      const live = await refreshCliModels()
      expect(execFile).toHaveBeenCalledOnce()
      expect(live.find(m => m.isDefault)?.id).toBe('other')
      expect(resolveCliEffort('first', 'max')).toBe('low')
      invalidateCliModels()
      expect(liveCliModels()).toEqual(live)
      expect(resolveCliEffort('other', 'low')).toBe('high')
      expect(resolveCliModelId('constructor')).toBe('constructor')
    } finally { invalidateCliModels() }
  })

  it('prioritizes a newly assigned CLI id over legacy aliases and ignores unsuccessful directory updates', async () => {
    invalidateCliModels()
    const good = { ok: true, result: { models: [{ id: '3', name: 'Current', is_default: true, efforts: ['high'] }] } }
    const bad = { ok: false, result: { models: [{ id: 'broken' }] } }
    let reply: unknown = good
    const execFile = vi.fn((_bin, _args, _opts, done) => done(null, JSON.stringify(reply), ''))
    __setCliProcessImplForTests({ execFile: execFile as unknown as typeof import('node:child_process').execFile })
    try {
      const live = await refreshCliModels({ force: true })
      expect(resolveCliModelId('3')).toBe('3')
      expect(resolveCliEffort(undefined, 'low')).toBe('high')
      reply = bad
      // Discovery may keep the snapshot, but the same failed read must not look fresh to Settings.
      const manual = refreshCliCatalogForSettings()
      const discovery = refreshCliModels()
      expect(await manual).toBe(false)
      expect(await discovery).toEqual(live)
      expect(execFile).toHaveBeenCalledTimes(2)
      invalidateCliModels({ accountChanged: true })
      expect(liveCliModels().some(m => m.id === '3')).toBe(false)
      expect(resolveCliModelId('3')).toBe('4')
    } finally { invalidateCliModels({ accountChanged: true }) }
  })

  it('does not reuse the previous account’s menu rates or context windows', () => {
    const dir = join(process.env.LOCALAPPDATA!, 'DoubaoWork', 'User Data', 'Default')
    mkdirSync(dir, { recursive: true })
    const update = (price: string, size: number) => {
      const item = { model_item_key: 'fixture', tag_list: [{ text: price }], model_extra_params: { total_window_size: size } }
      const menuConfV2 = { model_list: { item_list: [item] } }
      const cache = { BriefListRequestCache: { data: { modeSelectData: { menuConfV2 } } } }
      writeFileSync(join(dir, 'Preferences'), JSON.stringify({ saman: { local_storage_for_web: {
        'frontend-request-cache': JSON.stringify(cache),
      } } }))
    }
    try {
      update('0.5x', 128_000)
      invalidateCliModels({ accountChanged: true })
      expect(readUpstreamRateMap().fixture?.text).toBe('0.5x')
      update('1.0x', 256_000)
      invalidateCliModels({ accountChanged: true })
      expect(readUpstreamRateMap().fixture?.text).toBe('1.0x')
      expect(readUpstreamWindowMap().fixture).toBe(256_000)
    } finally {
      rmSync(join(dir, 'Preferences'), { force: true })
      invalidateCliModels({ accountChanged: true })
    }
  })

  it('shows disk and expired snapshots without trusting them for settings writes', async () => {
    const execFile = vi.fn((_bin, _args, _opts, done) => done(null, JSON.stringify({ result: { models: [{ id: 'live' }] } }), ''))
    __setCliProcessImplForTests({ execFile: execFile as unknown as typeof import('node:child_process').execFile })
    vi.useFakeTimers()
    try {
      const catalog = await refreshCliModels({ force: true })
      expect(settledCliModels()).toEqual(catalog)
      invalidateCliModels()
      expect(liveCliModels()).toEqual(catalog)
      expect(settledCliModels()).toEqual([])
      await refreshCliModels()
      expect(execFile).toHaveBeenCalledTimes(2)
      expect(settledCliModels()).toEqual(catalog)
      vi.advanceTimersByTime(CLI_MODEL_TTL_MS)
      expect(liveCliModels()).toEqual(catalog)
      expect(settledCliModels()).toEqual([])
    } finally { invalidateCliModels({ accountChanged: true }) }
  })

  it('releases a pending catalog process before login and resumes discovery after cancellation', async () => {
    invalidateCliModels({ accountChanged: true })
    const calls: string[] = []
    const execFile = vi.fn((_bin, args, opts, done) => {
      calls.push(args[0])
      if (args[0] === 'model' && calls.length > 1) {
        done(null, JSON.stringify({ result: { models: [{ id: 'resumed' }] } }), '')
        return
      }
      opts.signal?.addEventListener('abort', () => {
        calls.push('aborted ' + args[0])
        done(new Error('cancelled'), '', '')
      }, { once: true })
    })
    __setCliProcessImplForTests({ execFile: execFile as unknown as typeof import('node:child_process').execFile })
    try {
      const pending = refreshCliCatalogForSettings()
      startCliLogin({ relogin: true })
      expect(calls).toEqual(['model', 'aborted model', 'logout'])
      expect(await pending).toBe(false)
      await refreshCliModels({ force: true })
      expect(execFile).toHaveBeenCalledTimes(2)
      cancelCliLogin()
      expect((await refreshCliModels())[0]?.id).toBe('resumed')
    } finally {
      cancelCliLogin()
      invalidateCliModels({ accountChanged: true })
    }
  })

  it('clears cached auth and ignores an old account’s late model list after invalidation', async () => {
    const replies: Array<(id: string) => void> = []
    let signedIn = true
    const execFile = vi.fn((_bin, args, _opts, done) => {
      if (args[0] === 'model') {
        replies.push(id => done(null, JSON.stringify({ result: { models: [{ id, efforts: ['high'] }] } }), ''))
      } else if (args[0] === 'auth' && !signedIn) {
        done(new Error('signed out'), '', '')
      } else {
        done(null, 'fake CLI', '')
      }
    })
    __setCliProcessImplForTests({ execFile: execFile as unknown as typeof import('node:child_process').execFile })
    try {
      expect((await cliAuthStatus({ force: true })).loggedIn).toBe(true)
      const old = refreshCliModels({ force: true })
      const manual = refreshCliCatalogForSettings()
      expect(refreshCliModels()).toBe(old)
      signedIn = false
      invalidateCliModels({ accountChanged: true })
      expect((await cliAuthStatus()).loggedIn).toBe(false)

      signedIn = true
      const current = refreshCliModels()
      expect(replies).toHaveLength(2)
      replies[1]!('current')
      const models = await current
      expect(models[0]?.id).toBe('current')
      replies[0]!('previous')
      expect(await manual).toBe(false)
      expect(await old).toEqual(models)
      expect(resolveCliEffort('current', 'low')).toBe('high')
      invalidateCliModels()
      expect(liveCliModels()).toEqual(models)
    } finally { invalidateCliModels({ accountChanged: true }) }
  })

  it('keeps live settings and the standalone fallback separate across plugin instances', async () => {
    const calls = useFakeCli(() => ({ lines: successLines('ok') }))
    let plan = true
    const first = createCliRuntime({ acpDefaultMode: () => plan ? 'plan' : 'default', extraSkillDirs: () => ['.'] })
    const second = createCliRuntime()
    try {
      await first.chat('first')
      await second.chat('second')
      second.dispose()
      await first.chat('unchanged')
      plan = false
      await first.chat('updated')
      await cliChat('standalone')
      expect(calls.map(c => c.args.includes('--plan'))).toEqual([true, false, true, false, false])
      expect(calls.map(c => c.args.includes('--skill-dir'))).toEqual([true, false, true, true, false])
    } finally { first.dispose(); second.dispose() }
  })

  it('does not downgrade a configured Plan request to an ordinary -p turn', async () => {
    const calls = useFakeCli(() => ({ lines: successLines('plan') }))
    configureCliRuntimeOptions({ acpDefaultMode: () => 'plan', extraSkillDirs: () => ['.', process.cwd(), 'package.json'] })
    try {
      await cliChat('plan only')
      expect(calls[0]!.args).toContain('--plan')
      expect(calls[0]!.args.filter(arg => arg === '--skill-dir')).toHaveLength(1)
      expect(calls[0]!.args[calls[0]!.args.indexOf('--skill-dir') + 1]).toBe(process.cwd())
      expect(calls[0]!.args.indexOf('--plan')).toBeLessThan(calls[0]!.args.indexOf('-p'))
    } finally { configureCliRuntimeOptions({}) }
  })
})

describe('upstream context window mapping', () => {
  it('uses supplied upstream total_window_size and falls back to family defaults (300k person-*, 256k others)', () => {
    const built = toCliModelInfoList(
      [
        { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: ['low', 'high'] },
        { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'high'] },
        { id: 'custom-other', name: 'Other', efforts: [] },
      ],
      { 'seed-2-2-preview': 256_000, 'person-deepseek-v4-1-flash-261017': 300_000 },
    )
    const byId = new Map(built.models.map((m) => [m.id, m.contextWindow]))
    expect(byId.get('seed-2-2-preview')).toBe(256_000)
    expect(byId.get('person-deepseek-v4-1-flash-261017')).toBe(300_000)
    expect(byId.get('custom-other')).toBe(256_000)

    const fallback = toCliModelInfoList([{ id: 'person-x', efforts: [] }], {})
    expect(fallback.models.find((m) => m.id === 'person-x')?.contextWindow).toBe(300_000)
    expect(fallback.models.find((m) => m.id === 'image-gen')?.contextWindow).toBe(256_000)
  })

  it('parses multiplier tags from tag_list (ratio, uppercase X, promo prefix, non-rate skipped)', () => {
    expect(rateFromTagList([{ text: '0.65x' }])).toEqual({ text: '0.65x', kind: 'ratio' })
    expect(rateFromTagList([{ text: '0.76X' }])).toEqual({ text: '0.76x', kind: 'ratio' })
    expect(rateFromTagList([{ text: '0.80 x' }])).toEqual({ text: '0.80x', kind: 'ratio' })
    expect(rateFromTagList([{ text: '限时优惠 0.05x' }])).toEqual({ text: '限时优惠 0.05x', kind: 'promo' })
    expect(rateFromTagList([{ text: '1214 更新 0.01x' }])).toEqual({ text: '1214 更新 0.01x', kind: 'promo' })
    expect(rateFromTagList([{ text: '即将下线 0.65x' }])).toEqual({ text: '即将下线 0.65x', kind: 'promo' })
    expect(rateFromTagList([{ text: '工作任务' }, { text: '0.38x' }])).toEqual({ text: '0.38x', kind: 'ratio' })
    expect(rateFromTagList([{ text: '小额免费' }])).toBeUndefined()
    expect(rateFromTagList(undefined)).toBeUndefined()
    expect(rateFromTagList('0.5x')).toBeUndefined()
  })

  it('attaches supplied rate tags to DoubaoModelInfo and forwards them to /catalog entries', () => {
    const built = toCliModelInfoList(
      [
        { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: ['low'] },
        { id: 'person-x', name: 'Model X', efforts: [] },
      ],
      { 'seed-2-2-preview': 256_000, 'person-x': 300_000 },
      {
        'seed-2-2-preview': { text: '限时优惠 0.05x', kind: 'promo' },
        'person-x': { text: '0.47x', kind: 'ratio' },
      },
    )
    expect(built.models.find((m) => m.id === 'seed-2-2-preview')?.rate).toEqual({ text: '限时优惠 0.05x', kind: 'promo' })
    expect(built.models.find((m) => m.id === 'person-x')?.rate).toEqual({ text: '0.47x', kind: 'ratio' })
    expect(built.models.find((m) => m.id === 'image-gen')?.rate).toBeUndefined()
  })
})

describe('Doubao CLI model mapping & catalog', () => {
  it('maps CLI models and efforts into DoubaoModelInfo with verified ordinals and appends image-gen', () => {
    const built = toCliModelInfoList([
      { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
      { id: 'person-qwen4-max', name: 'Qwen 4 Max', efforts: ['low', 'high', 'xhigh'] },
    ])
    const ids = built.models.map((m) => m.id)
    expect(ids).toEqual(['seed-2-2-preview', 'person-qwen4-max', 'image-gen'])
    expect(built.models[0]!.reasoningOptions?.map((o) => o.level)).toEqual([3, 4, 5])
    expect(built.effortsMap['person-qwen4-max']).toEqual(['low', 'high', 'xhigh'])
    expect(built.models[2]!.reasoning).toBe(false)
  })

  it('clamps unsupported effort rungs to model-declared efforts instead of failing invalid_arguments', () => {
    expect(clampCliEffort('medium', ['low', 'high', 'xhigh'])).not.toBe('medium')
    expect(clampCliEffort('medium', ['low', 'high', 'xhigh'])).toBe('high') // tie prefers higher thinking
    expect(clampCliEffort('max', ['low', 'medium', 'high'])).toBe('high')
    expect(clampCliEffort('low', ['low', 'medium', 'high'])).toBe('low')
    expect(clampCliEffort('max', undefined)).toBe('max')
  })

  it('maps legacy model_item_keys to CLI model ids and forwards CLI ids verbatim', () => {
    expect(resolveCliModelId('0')).toBe('seed-lite-7b')
    expect(resolveCliModelId('3')).toBe('4')
    expect(resolveCliModelId('5')).toBe('seed-2-2-preview')
    expect(resolveCliModelId('person-deepseek-v4-1-flash-261017')).toBe('person-deepseek-v4-1-flash-261017')
    expect(resolveCliModelId('seed-2-2-preview')).toBe('seed-2-2-preview')
    expect(resolveCliModelId(undefined)).toBeUndefined()
  })

  it('accepts mid reasoning_effort spelling as mid level in requestOptions', () => {
    expect(requestOptions({ model: 'seed-2-2-preview', reasoning_effort: 'mid' }, []).reasoningLevel).toBe('mid')
    expect(requestOptions({ model: 'seed-2-2-preview', reasoning_effort: 'medium' }, []).reasoningLevel).toBe('mid')
  })
})

describe('Doubao CLI stream-json execution', () => {
  it('cancels text and image turns waiting behind the same CLI queue without spawning', async () => {
    const calls = useFakeCli(() => ({ hang: true }))
    const controller = new AbortController()
    const onQueueWait = vi.fn()
    const options = { signal: controller.signal, callbacks: { onQueueWait } }
    const head = enqueueCliTurn(async () => {
      // A separate queue would have dispatched its first turn by the next microtask.
      await Promise.resolve()
      controller.abort()
    })
    await Promise.all([
      head,
      expect(cliChat('text', options)).rejects.toMatchObject({ name: 'AbortError' }),
      expect(cliChat('draw', { ...options, skill: 'imageGen' })).rejects.toMatchObject({ name: 'AbortError' }),
    ])
    expect(calls).toHaveLength(0)
    expect(onQueueWait).toHaveBeenCalledTimes(2)
  })

  it('passes native flags before -p, sends prompt over stdin, streams text deltas and returns session_id', async () => {
    const calls = useFakeCli(() => ({ lines: successLines('你好世界', '777') }))
    const deltas: string[] = []
    const result = await cliChat('打个招呼', {
      modelKey: 'seed-2-2-preview',
      reasoningLevel: 'mid',
      callbacks: { onText: (d) => deltas.push(d) },
    })
    expect(result.text).toBe('你好世界')
    expect(result.conversationId).toBe('777')
    expect(deltas.join('')).toBe('你好世界')
    expect(calls).toHaveLength(1)
    const args = calls[0]!.args
    const pIndex = args.indexOf('-p')
    expect(args[pIndex + 1]).toBe('-')
    for (const flag of ['--model', '--effort', '--permission-mode', '--output-format']) {
      expect(args.indexOf(flag)).toBeLessThan(pIndex)
    }
    expect(args[args.indexOf('--model') + 1]).toBe('seed-2-2-preview')
    expect(args[args.indexOf('--effort') + 1]).toBe('medium')
    expect(calls[0]!.input).toBe('打个招呼')
  })

  it('decodes UTF-8 across pipe writes and forwards reasoning separately from answer text', async () => {
    const text = '你好😀'
    const thoughts: string[] = []
    const answers: string[] = []
    const line = Buffer.from(JSON.stringify(successLines(text)[1]) + '\n')
    useFakeCli(() => ({ lines: [
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '考虑' } } },
      ...Array.from(line, byte => Buffer.from([byte])), ...successLines(text).slice(2),
    ] }))
    const result = await cliChat('hi', { callbacks: {
      onText: piece => answers.push(piece), onThinking: piece => thoughts.push(piece),
    } })
    expect(answers.join('')).toBe(text)
    expect(thoughts).toEqual(['考虑'])
    expect(result).toMatchObject({ text, thinking: true, reasoningText: '考虑' })
  })

  it('appends missing tail text when CLI stream events do not cover the final result', async () => {
    const deltas: string[] = []
    useFakeCli(() => ({
      lines: [
        { type: 'system', subtype: 'init', session_id: 's1' },
        { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: { type: 'text', content: '你好，世界！' } },
      ],
    }))
    const r = await cliChat('hi', { callbacks: { onText: (d) => deltas.push(d) } })
    expect(r.text).toBe('你好，世界！')
    expect(deltas.join('')).toBe('你好，世界！')
  })

  it('does not restart a resumed -p turn that emitted a partial answer before a dead-thread error', async () => {
    const calls = useFakeCli(() => ({
      lines: [successLines('partial')[1], { type: 'result', is_error: true, errors: ['712017001'] }], exitCode: 1,
    }))
    await expect(cliChat('delta', { conversationId: '1111', fallbackPrompt: 'full' })).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('matches concurrent -p tools by id, ignores duplicates and resumes idle after the final result', async () => {
    vi.useFakeTimers()
    try {
      const calls = useFakeCli(() => ({ hang: true }))
      const pending = runCliStreamTurn({ prompt: 'verify', timeoutMs: 20 })
      const { writeLine, kill } = calls[0]!
      const use = (id: string) => writeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', id }] } })
      const done = (id: string) => writeLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
      use('a')
      use('b')
      done('a')
      done('a')
      await vi.advanceTimersByTimeAsync(100)
      expect(kill).not.toHaveBeenCalled()
      use('b')
      done('b')
      await vi.advanceTimersByTimeAsync(21)
      await expect(pending).resolves.toMatchObject({ ok: false, errorText: expect.stringMatching(/^timeout:/) })
      expect(kill).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])('releases queued -p turns after a stuck tool without replay (keyed=%s)', async keyed => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '0')
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '50')
    const calls = useFakeCli(i => i ? { lines: successLines('second') } : { hang: true })
    const stalled = cliChat('stuck', { conversationId: '1111', fallbackPrompt: 'never replay' }).catch(error => error)
    const next = cliChat('next')
    await vi.advanceTimersByTimeAsync(5)
    const first = calls[0]!
    const start = { type: 'assistant', message: { content: [{ type: 'tool_use', ...(keyed && { id: 'x' }) }] } }
    first.writeLine(start)
    await vi.advanceTimersByTimeAsync(45)
    if (keyed) first.writeLine(start)
    first.writeLine({ type: 'system', subtype: 'progress' })
    expect(first.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6)
    const error = await stalled
    expect(error).toMatchObject({ local: true, message: expect.stringMatching(/工具执行超时/) })
    expect(isRetryableFailure(error)).toBe(false)
    expect(first.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10)
    await expect(next).resolves.toMatchObject({ text: 'second' })
    expect(calls.map(c => c.input)).toEqual(['stuck', 'next'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])('bounds a stream block without a summary and releases the FIFO (keyed=%s)', async keyed => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '0')
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '50')
    const calls = useFakeCli(i => i ? { lines: successLines('ok') } : { hang: true })
    const failed = expect(cliChat('partial', { conversationId: '1111', fallbackPrompt: 'never replay' }))
      .rejects.toMatchObject({ local: true, message: expect.stringMatching(/工具执行超时/) })
    const next = cliChat('next')
    await vi.advanceTimersByTimeAsync(5)
    const block = { type: 'tool_use', name: 'Read', ...(keyed && { id: 'partial' }) }
    calls[0]!.writeLine({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: block } })
    await vi.advanceTimersByTimeAsync(49)
    expect(calls[0]!.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(calls[0]!.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10)
    await failed
    await expect(next).resolves.toMatchObject({ text: 'ok' })
    expect(calls.map(c => c.input)).toEqual(['partial', 'next'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    { startId: 'upload', summaryId: 'upload', namedAtStart: false },
    { startId: 'upload', summaryId: undefined, namedAtStart: false },
    { startId: 'upload', summaryId: undefined, namedAtStart: true, anonymousResult: true },
    { startId: undefined, summaryId: undefined, namedAtStart: false },
    { startId: undefined, summaryId: 'upload', namedAtStart: true },
  ])('merges a streamed upload with its summary, retaining one deadline and receipt: %o', async ({ startId, summaryId, namedAtStart, anonymousResult }) => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '50')
    const calls = useFakeCli(() => ({ hang: true }))
    const turn = runCliStreamTurn({ prompt: 'upload', timeoutMs: 20 })
    const { writeLine, child, kill } = calls[0]!
    const block = { type: 'tool_use', id: startId, name: namedAtStart ? 'FileBatchUpload' : undefined }
    writeLine({ type: 'stream_event', event: { type: 'content_block_start', content_block: block } })
    await vi.advanceTimersByTimeAsync(30)
    expect(kill).not.toHaveBeenCalled()
    const summary = { type: 'tool_use', id: summaryId, name: namedAtStart ? undefined : 'FileBatchUpload' }
    const content = anonymousResult ? [{ type: 'text', text: 'uploading' }, summary] : [summary]
    writeLine({ type: 'assistant', message: { content } })
    expect(vi.getTimerCount()).toBe(1)
    const url = 'https://example.com/input.png'
    const resultId = anonymousResult ? undefined : summaryId ?? startId
    writeLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: resultId, content: [{ uri: url }] }] } })
    // Keep the turn alive past both possible deadlines: a second timer would kill it.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15)
      writeLine({ type: 'system', subtype: 'progress' })
    }
    expect(kill).not.toHaveBeenCalled()
    writeLine(successLines('done').at(-1))
    child.emit('close', 0, null)
    await expect(turn).resolves.toMatchObject({ ok: true, uploadedUrls: [url] })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('promotes an anonymous start without restarting its clock or consuming a different tool', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '50')
    const calls = useFakeCli(() => ({ hang: true }))
    const failed = expect(runCliStreamTurn({ prompt: 'two', timeoutMs: 0 })).rejects.toMatchObject({ local: true })
    const { writeLine, kill } = calls[0]!
    const known = { type: 'tool_use', id: 'known' }
    for (const content_block of [known, { type: 'tool_use' }]) {
      writeLine({ type: 'stream_event', event: { type: 'content_block_start', content_block } })
    }
    await vi.advanceTimersByTimeAsync(35)
    writeLine({ type: 'assistant', message: { content: [known, { type: 'tool_use', id: 'late' }] } })
    writeLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'known' }] } })
    await vi.advanceTimersByTimeAsync(14)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    await failed
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pairs concurrent anonymous blocks in order and only marks the upload receipt', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '50')
    const calls = useFakeCli(() => ({ hang: true }))
    const turn = runCliStreamTurn({ prompt: 'two', timeoutMs: 0 })
    const { writeLine, child, kill } = calls[0]!
    const blocks = [{ type: 'tool_use' }, { type: 'tool_use', name: 'FileBatchUpload' }]
    for (const [index, content_block] of blocks.entries()) {
      writeLine({ type: 'stream_event', event: { type: 'content_block_start', index, content_block } })
    }
    await vi.advanceTimersByTimeAsync(5)
    writeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read' }, { type: 'tool_use' }] } })
    expect(vi.getTimerCount()).toBe(2)
    const url = 'https://example.com/input.png'
    writeLine({ type: 'user', message: { content: [
      { type: 'tool_result', content: [{ uri: url }] },
      { type: 'tool_result', tool_use_id: 'read', content: [{ uri: 'https://example.com/output.png' }] },
    ] } })
    await vi.advanceTimersByTimeAsync(60)
    expect(kill).not.toHaveBeenCalled()
    writeLine(successLines('done').at(-1))
    child.emit('close', 0, null)
    await expect(turn).resolves.toMatchObject({ ok: true, uploadedUrls: [url] })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('limits each stream-json record, not the whole read, and rejects an oversized tail without replay', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '0')
    const calls = useFakeCli(() => ({ hang: true }))
    const failed = cliChat('oversized', { conversationId: '1111', fallbackPrompt: 'never replay' }).catch(error => error)
    await vi.advanceTimersByTimeAsync(5)
    const { writeLine, kill } = calls[0]!
    const chunk = Buffer.alloc(CLI_MAX_FRAME_BYTES + 2, ' ')
    chunk[CLI_MAX_FRAME_BYTES] = 10
    writeLine(chunk) // One full-size line, then one byte of the next frame.
    expect(kill).not.toHaveBeenCalled()
    writeLine(chunk.subarray(0, CLI_MAX_FRAME_BYTES))
    expect(kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5)
    const error = await failed
    expect(error).toMatchObject({ local: true, message: expect.stringMatching(/stream-json.*单帧.*不会自动重放/) })
    expect(isRetryableFailure(error)).toBe(false)
    expect(calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disarms a tool deadline on exit while retaining late upload receipts during stdio drain', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_TOOL_TIMEOUT_MS', '20')
    const calls = useFakeCli(() => ({ hang: true }))
    const turn = runCliStreamTurn({ prompt: 'image' })
    const call = calls[0]!
    call.writeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'FileBatchUpload' }] } })
    call.child.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(50)
    const url = 'https://example.com/upload.png'
    call.writeLine({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ uri: url }] }] } })
    call.writeLine(successLines('done').at(-1))
    call.child.emit('close', 0, null)
    await expect(turn).resolves.toMatchObject({ ok: true, text: 'done', uploadedUrls: [url] })
    expect(call.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])('accepts a valid last line after exit, without delaying close (close=%s)', async closes => {
    vi.useFakeTimers()
    const calls = useFakeCli(() => ({ hang: true }))
    const onText = vi.fn()
    const result = runCliStreamTurn({ prompt: 'q', timeoutMs: 20, onText })
    const call = calls[0]!
    call.child.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(40)
    call.writeLine(Buffer.from(JSON.stringify(successLines('late').at(-1)))) // No trailing newline.
    if (closes) call.child.emit('close', 0, null)
    else await vi.advanceTimersByTimeAsync(CLI_STDIO_DRAIN_MS - 40)
    await expect(result).resolves.toMatchObject({ ok: true, text: 'late', exitCode: 0 })
    expect(onText).toHaveBeenCalledExactlyOnceWith('late')
    expect(call.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers after a tool exits by signal with pipes held, without replay or polling', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DSH_DOUBAO_IDLE_TIMEOUT_MS', '20')
    const calls = useFakeCli(i => i ? { lines: successLines('ok') } : { hang: true })
    const failed = expect(cliChat('work', { conversationId: '1111', fallbackPrompt: 'full' })).rejects.toThrow(/管道/)
    const next = cliChat('next')
    await vi.advanceTimersByTimeAsync(5)
    const old = calls[0]!
    old.writeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a' }] } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(1)
    expect(old.kill).not.toHaveBeenCalled()
    old.child.emit('exit', null, 'SIGKILL')
    await vi.advanceTimersByTimeAsync(CLI_STDIO_DRAIN_MS + 10)
    await failed
    await expect(next).resolves.toMatchObject({ text: 'ok' })
    expect(old.child.stdout!.destroyed).toBe(true)
    expect(old.kill).not.toHaveBeenCalled()
    expect(calls.map(c => c.input)).toEqual(['work', 'next'])
  })

  it('drops inherited pipes if the user cancels during the exit drain', async () => {
    vi.useFakeTimers()
    const calls = useFakeCli(() => ({ hang: true }))
    const controller = new AbortController()
    const result = runCliStreamTurn({ prompt: 'cancel', signal: controller.signal })
    const { child, kill } = calls[0]!
    child.emit('exit', 0, null)
    expect(child.stdout!.destroyed).toBe(false)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(kill).not.toHaveBeenCalled()
    expect(child.stdout!.destroyed).toBe(true)
    expect(child.stderr!.destroyed).toBe(true)
  })

  it.each(['exit', 'deadline', 'no-pid'])('keeps cancellation authoritative while releasing the FIFO on %s', async end => {
    vi.useFakeTimers()
    const calls = useFakeCli(i => i ? { lines: successLines('ok') } : { hang: true })
    const ac = new AbortController()
    const cancelled = expect(cliChat('work', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(5)
    const old = calls[0]!
    old.kill.mockReturnValue(true)
    if (end === 'no-pid') Object.assign(old.child, { pid: undefined })
    ac.abort()
    const next = cliChat('next')
    expect(old.kill).toHaveBeenCalledOnce()
    old.writeLine(successLines('too late').at(-1))
    if (end !== 'no-pid') {
      await vi.advanceTimersByTimeAsync(CLI_KILL_WAIT_MS - 1)
      expect(calls).toHaveLength(1)
      if (end === 'exit') old.child.emit('exit', null, 'SIGKILL')
      else await vi.advanceTimersByTimeAsync(1)
    }
    await cancelled
    await vi.advanceTimersByTimeAsync(10)
    await expect(next).resolves.toMatchObject({ text: 'ok' })
    expect(old.child.listenerCount('exit') + old.child.listenerCount('close')).toBe(0)
    expect(old.child.stdout!.destroyed).toBe(true)
    expect(old.child.stderr!.destroyed).toBe(true)
    expect(calls.map(c => c.input)).toEqual(['work', 'next'])
  })

  it('does not repeat a turn if only the tool start frame preceded a missing-thread error', async () => {
    const calls = useFakeCli(() => ({ lines: [
      { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'a' } } },
      { type: 'result', is_error: true, errors: ['712017001'] },
    ], exitCode: 1 }))
    await expect(cliChat('run', { conversationId: '1111', fallbackPrompt: 'full' })).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('does not restart a dead -p thread after tool execution or a timeout', async () => {
    const calls = useFakeCli((index) => ({
      lines: index === 0 ? [
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a' }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } },
        { type: 'result', is_error: true, errors: ['712017001'] },
      ] : [{ type: 'result', is_error: true, errors: ['timeout: session not found'] }],
      exitCode: 1,
    }))
    const options = { conversationId: '1111', fallbackPrompt: 'full' }
    await expect(cliChat('run tool', options)).rejects.toThrow()
    expect(calls).toHaveLength(1)
    await expect(cliChat('timed out', options)).rejects.toThrow(/超时/)
    expect(calls).toHaveLength(2)
  })

  it('passes --resume on continuation and restarts once with fallbackPrompt when the thread is gone upstream', async () => {
    const calls = useFakeCli((index) => index === 0
      ? {
          lines: [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['数据不存在（错误码 712017001）'], error: { code: 'internal_error' } }],
          exitCode: 1,
        }
      : { lines: successLines('新线程答案', '9999') })

    const r = await cliChat('增量消息', {
      modelKey: 'seed-2-2-preview',
      conversationId: '1111',
      fallbackPrompt: '完整历史：此前说过的内容\n\n增量消息',
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.args).toContain('--resume')
    expect(calls[0]!.input).toBe('增量消息')
    expect(calls[1]!.args).not.toContain('--resume')
    expect(calls[1]!.input).toContain('完整历史：此前说过的内容')
    expect(r.text).toBe('新线程答案')
    expect(r.conversationId).toBe('9999')
    expect(r.replayedHistory).toBe(true)
  })

  it('forbids CLI built-in local tools when tool emulation fence is present in prompt', async () => {
    const calls = useFakeCli(() => ({ lines: successLines('```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```') }))
    await cliChat('任务说明\n\n需要调用工具时，输出 doubao-tool 围栏\n工具列表 doubao-tool', {
      declaredTools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    })
    expect(calls[0]!.input).toContain('严禁调用你自带的 Bash/PowerShell')
  })

  it('classifies login_required as session_dead and 710022002 as non-retryable quota_exhausted', async () => {
    useFakeCli((i) => i === 0
      ? { lines: [], stderr: 'login_required: 当前未登录，请运行 `doubao login` 登录', exitCode: 4 }
      : { lines: [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['710022002 当前服务访问频繁'], error: { code: 'upstream' } }], exitCode: 1 })

    const e1 = await cliChat('hi').catch((e: unknown) => e as import('../src/doubao-types.ts').DoubaoUpstreamError)
    expect(classifyDoubaoFailure(e1)).toBe('session_dead')
    expect(e1.message).toContain('豆包 CLI 尚未登录')

    const e2 = await cliChat('hi').catch((e: unknown) => e as import('../src/doubao-types.ts').DoubaoUpstreamError)
    expect(classifyDoubaoFailure(e2)).toBe('quota_exhausted')
    expect(isRetryableFailure(e2)).toBe(false)
  })

  it('honours AbortSignal by killing the child process', async () => {
    const calls = useFakeCli(() => ({ hang: true }))
    const controller = new AbortController()
    const pending = cliChat('长任务', { signal: controller.signal })
    setTimeout(() => controller.abort(), 30)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls[0]!.kill).toHaveBeenCalled()
  })
})

describe('Doubao CLI image generation through chat interface', () => {
  const flash = 'person-deepseek-v4-1-flash-261017'
  function imageCatalog(...ids: string[]) {
    invalidateCliModels()
    const list = vi.fn((_bin, _args, _opts, done) => done(null, JSON.stringify({
      result: { models: ids.map(id => ({ id })) },
    }), ''))
    __setCliProcessImplForTests({ execFile: list as unknown as typeof import('node:child_process').execFile })
    return list
  }
  afterEach(() => invalidateCliModels())

  it('pins the current mount’s exact text model for generation and edits, independently of chat and other mounts', async () => {
    const list = imageCatalog('9', '4', flash)
    const url = 'https://aka.doubaocdn.com/s/ImagePinTest'
    const calls = useFakeCli(() => ({ lines: successLines(`图片已生成\n${url}`) }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(fakePngBuffer()))))
    let pin = flash
    const runtime = createCliRuntime({ imageTextModelId: () => pin })
    const other = createCliRuntime()
    await runtime.chat('绘图', requestOptions({ model: 'doubao/IMAGE-GEN' }))
    await runtime.chat('改图', { modelKey: 'image-gen', referenceImages: ['https://example.test/ref.png'] })
    await other.chat('绘图', { modelKey: 'image-gen' })
    await runtime.chat('聊天', { modelKey: '4' })
    pin = '4'
    await runtime.chat('绘图', { skill: 'imageGen', modelKey: '9' })
    pin = ''
    await runtime.chat('绘图', { skill: 'imageGen' })
    expect(calls.map(({ args }) => {
      expect(args.filter(arg => arg === '--model')).toHaveLength(1)
      return args[args.indexOf('--model') + 1]
    })).toEqual([flash, flash, '9', '4', '4', '9'])
    expect(calls[0]?.input).toContain('文生图 Seedream')
    expect(calls[1]?.input).toContain('image_edit')
    expect(list.mock.calls.map(call => call[1])).toEqual([['model', 'list', '--json']])
  })

  it('rejects an unverified catalog, a retired id and a recursive alias before dispatch, without Auto fallback', async () => {
    const calls = useFakeCli(() => ({ lines: [] }))
    const list = imageCatalog('9', flash)
    await refreshCliModels()
    expect(await refreshCliCatalogForSettings()).toBe(true)
    list.mockImplementationOnce((_bin, _args, _opts, done) => done(new Error('offline'), '', ''))
    expect(await refreshCliCatalogForSettings()).toBe(false)
    expect(liveCliModels().some(m => m.id === flash)).toBe(true)
    const runtime = createCliRuntime({ imageTextModelId: () => flash })
    const draw = () => runtime.chat('绘图', { modelKey: 'image-gen' })
    await expect(draw()).rejects.toMatchObject({ local: true })
    imageCatalog('9', '4')
    await expect(draw()).rejects.toMatchObject({ local: true })
    for (const id of ['image-gen', '--plan', '  ']) {
      const invalid = createCliRuntime({ imageTextModelId: () => id })
      await expect(invalid.chat('绘图', { skill: 'imageGen' })).rejects.toMatchObject({ local: true })
    }
    expect(calls).toHaveLength(0)
  })

  it('rechecks a queued pin at actual dispatch instead of falling back after invalidation', async () => {
    imageCatalog(flash)
    const calls = useFakeCli(() => ({ lines: [] }))
    await refreshCliModels()
    const lock = Promise.withResolvers<void>()
    const held = enqueueCliTurn(() => lock.promise)
    const pending = cliChat('改图', { skill: 'imageGen', modelKey: flash })
    await new Promise(resolve => setImmediate(resolve))
    invalidateCliModels({ accountChanged: true })
    lock.resolve()
    await held
    await expect(pending).rejects.toMatchObject({ local: true })
    expect(calls).toHaveLength(0)
  })

  it('allows a cancelled image to stop waiting without cancelling shared discovery', async () => {
    const list = imageCatalog(flash)
    const calls = useFakeCli(() => ({ lines: [] }))
    const finish = Promise.withResolvers<void>()
    list.mockImplementationOnce((_bin, _args, _opts, done) => {
      void finish.promise.then(() => done(null, JSON.stringify({ result: { models: [{ id: flash }] } }), ''))
    })
    const discovery = refreshCliModels()
    const controller = new AbortController()
    const pending = cliChat('绘图', { skill: 'imageGen', modelKey: flash, signal: controller.signal })
    controller.abort()
    try {
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      finish.resolve()
      await discovery
    }
    expect(list).toHaveBeenCalledOnce()
    expect(settledCliModels()[0]?.id).toBe(flash)
    expect(calls).toHaveLength(0)
  })

  it('generates via Seedream wrapper, verifies image bytes and returns clean caption + image URLs', async () => {
    imageCatalog('0')
    const shortUrl = 'https://aka.doubaocdn.com/s/UnitTestCat123'
    const calls = useFakeCli(() => ({ lines: successLines(`图片已生成：窗台上的橘猫。\n\n\n\n图片链接：${shortUrl}`) }))
    const png = fakePngBuffer()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })))

    const r = await cliChat('一只橘猫坐在窗台上', { skill: 'imageGen', modelKey: '0' })
    expect(calls[0]!.args[calls[0]!.args.indexOf('--model') + 1]).toBe('0')
    expect(r.images).toHaveLength(1)
    expect(r.images[0]!.url).toBe(shortUrl)
    expect(r.text).toBe('图片已生成：窗台上的橘猫。')
    expect(r.text).not.toContain('http')
    expect(calls[0]!.input).toContain('文生图 Seedream')
    expect(calls[0]!.input).not.toContain('doubao-tool')
  })

  it('fails explicitly instead of returning empty images when CLI replies in prose only', async () => {
    useFakeCli(() => ({ lines: successLines('为您构思了两幅画面描述……') }))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('should not fetch non-image urls') }))
    const r = await cliChat('画一只猫', { skill: 'imageGen' }).catch((e: unknown) => e as Error)
    expect(r).toBeInstanceOf(Error)
    expect(r.message).toContain('没有返回可下载的图片')
  })

  it('links an image cloud thread even if the successful CLI turn has no downloadable media', async () => {
    const calls = useFakeCli(() => ({ lines: successLines('没有生成图片', 'image-thread') }))
    const link = Object.assign(vi.fn(async (_id: string) => {}), { release: vi.fn() })
    const beginCloudSession = vi.fn(() => link)
    const shim = createDoubaoShim({
      beginCloudSession, modelsProvider: () => [],
      resolveCredentials: () => ({ ok: false, header: '', pairs: new Map() }),
    })
    shims.push(shim)
    const host = hostSessionKey('dsh-image')
    const response = await fetch(`${await shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json', [SESSION_HEADER]: host },
      body: JSON.stringify({ model: 'image-gen', messages: [{ role: 'user', content: '画猫' }], stream: false }),
    })
    expect(response.ok).toBe(false)
    expect(await response.text()).toContain('没有返回可下载的图片')
    expect(calls).toHaveLength(1)
    expect(beginCloudSession).toHaveBeenCalledWith(host, expect.any(AbortSignal))
    expect(link).toHaveBeenCalledExactlyOnceWith('image-thread')
    expect(link.release).toHaveBeenCalledOnce()
  })

  it('does not echo a signed reference URL in the failure message when no image was generated', async () => {
    const reference = 'https://example.test/ref.png?signature=fixture'
    useFakeCli(() => ({ lines: successLines('重绘失败。\n[参考图](' + reference + ')') }))
    const download = vi.fn().mockRejectedValue(new Error('unexpected download'))
    vi.stubGlobal('fetch', download)
    await expect(cliChat('重绘', { skill: 'imageGen', referenceImages: [reference] })).rejects.toMatchObject({
      message: '豆包 CLI 没有返回可下载的图片。模型回复：重绘失败。',
    })
    expect(download).not.toHaveBeenCalled()
  })

  it('filters upload results and editing inputs across events without dropping a sibling output or leaking links', async () => {
    const cdn = 'https://aka.doubaocdn.com/s/'
    const upload = cdn + 'upload?signature=one', ref = cdn + 'ref?signature=two', generated = cdn + 'new?signature=three'
    useFakeCli(() => ({ lines: [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'up', name: 'FileBatchUpload' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'up', content: [{ uri: upload }] }] } },
      { type: 'assistant', message: { content: [
        { type: 'tool_use', name: 'image_edit', input: { image_reference_url_list: [ref] } },
        { type: 'image', url: generated },
      ] } },
      { type: 'result', subtype: 'success', is_error: false, result: ['完成', upload, ref,
        '![旧图](file:///C:/mock/source.png)', '//aka.doubaocdn.com/s/ref?signature=two'].join('\n') },
    ] }))
    const download = vi.fn(async (_url: unknown) => new Response(new Uint8Array(fakePngBuffer())))
    vi.stubGlobal('fetch', download)
    const result = await cliChat('改图', { skill: 'imageGen' })
    expect(download.mock.calls.map(([url]) => String(url))).toEqual([generated])
    expect(result.images.map(img => img.url)).toEqual([generated])
    expect(result.text).toBe('完成')
  })

  it.each(['anonymous', 'receipt only', 'escaped arguments'])(
    'excludes re-encoded upload echoes even without a tool ID or trajectory: %s', async kind => {
      const ref = 'https://aka.doubaocdn.com/s/ref?signature=input&expires=1'
      const generated = 'https://aka.doubaocdn.com/s/output?signature=result&expires=2'
      const args = JSON.stringify({ image_reference_url_list: [ref] }).replace('&', '\\u0026')
      const events = kind === 'escaped arguments'
        ? [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'image_edit', input: args }] } }]
        : [
            ...(kind === 'anonymous' ? [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'FileBatchUpload' }] } }] : []),
            { type: 'user', message: { content: [{ type: 'tool_result', content: kind === 'anonymous'
              ? [{ uri: ref }] : `1 file(s) uploaded successfully\n${ref}` }] } },
          ]
      useFakeCli(() => ({ lines: [...events,
        { type: 'result', subtype: 'success', is_error: false, result: `完成\n${ref}\n${generated}` },
      ] }))
      const download = vi.fn(async (_url: unknown) => new Response(new Uint8Array(fakePngBuffer())))
      vi.stubGlobal('fetch', download)
      const result = await cliChat('改图', { skill: 'imageGen' })
      expect(download.mock.calls.map(([url]) => String(url))).toEqual([generated])
      expect(result.images.map(img => img.url)).toEqual([generated])
    },
  )

  it('captures image URLs from assistant messages that contain NO text block (pure image block)', async () => {
    const imageUrl = 'https://p26-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/pure-block.png'
    useFakeCli(() => ({
      lines: [
        { type: 'system', subtype: 'init', session_id: 'img-pure' },
        {
          type: 'assistant',
          session_id: 'img-pure',
          message: { id: 'm-img', role: 'assistant', content: [{ type: 'image', url: imageUrl }] },
        },
        { type: 'result', subtype: 'success', is_error: false, session_id: 'img-pure', result: { type: 'text', content: '图片已生成完成：' } },
      ],
    }))
    const png = fakePngBuffer()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })))
    const streamed: string[] = []
    const r = await cliChat('画一只橘猫', { skill: 'imageGen', callbacks: { onText: (t) => streamed.push(t) } })
    expect(r.images.map((i) => i.url)).toEqual([imageUrl])
    expect(r.text).toContain('图片已生成完成')
    expect(r.text).not.toContain('http')
    expect(streamed.join('')).toBe(r.text)
  })

  it('recovers unwatermarked <uri> short link from local session trajectory when stream-json omits image block', async () => {
    const sid = '888001'
    const agentRoot = mkdtempSync(join(tmpdir(), 'doubao-cli-agent-'))
    const trajDir = join(agentRoot, '3713', 'workspace', '.sessions', sid, 'agents', 'm_1', 'system')
    mkdirSync(trajDir, { recursive: true })
    const shortUrl = 'https://aka.doubaocdn.com/s/UnitCleanUri999'
    writeFileSync(join(trajDir, 'trajectory.jsonl'),
      JSON.stringify({ role: 'tool', content: `<image_generation_result><uri>${shortUrl}</uri></image_generation_result>` }) + '\n',
      'utf8',
    )
    process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR = agentRoot
    useFakeCli(() => ({ lines: successLines('已为你生成小熊猫图：\n\n\n\n这张图画了竹子。', sid) }))
    const png = fakePngBuffer()
    const fetched: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      fetched.push(String(input))
      if (String(input) === shortUrl) {
        return new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('not found', { status: 404 })
    }))
    const r = await cliChat('画小熊猫', { skill: 'imageGen' })
    expect(r.images.map((i) => i.url)).toEqual([shortUrl])
    expect(r.text).toBe('已为你生成小熊猫图：\n\n这张图画了竹子。')
    expect(fetched).toEqual([shortUrl])
    rmSync(agentRoot, { recursive: true, force: true })
  })

  it('falls back to official doubao --export when neither stream-json nor local trajectory has a downloadable URL', async () => {
    const sid = '888002'
    const emptyAgentRoot = mkdtempSync(join(tmpdir(), 'doubao-cli-empty-'))
    process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR = emptyAgentRoot
    useFakeCli(() => ({ lines: successLines('图片已生成。', sid) }))
    const exportUrl = 'https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/exported.png~tplv-a9rns2rl98-image.image?x-expires=1'
    const exportedRef = 'https://aka.doubaocdn.com/s/export-ref?signature=input'
    const execCalls: string[][] = []
    const fakeExecFile = ((_bin: string, args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
      execCalls.push(args)
      cb(null, JSON.stringify([
        { query: 'q', response: `已生成：\n${exportedRef}\n[Image](${exportUrl})` },
        { response: JSON.stringify({ image_reference_url_list: [exportedRef] }) },
      ]), '')
      return {} as never
    }) as unknown as typeof import('node:child_process').execFile
    __setCliProcessImplForTests({ execFile: fakeExecFile })
    const png = fakePngBuffer()
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => String(input) === exportUrl
      ? new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })
      : new Response('nf', { status: 404 })))

    const r = await cliChat('画小熊猫', { skill: 'imageGen' })
    expect(execCalls.some((a) => a[0] === '--export' && a[1] === sid)).toBe(true)
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([exportUrl])
    expect(r.images.map((i) => i.url)).toEqual([exportUrl])
    rmSync(emptyAgentRoot, { recursive: true, force: true })
  })

  it('guides FileBatchUpload + image_edit for reference images and excludes uploaded reference URLs from outputs', async () => {
    const sid = '888003'
    const agentRoot = mkdtempSync(join(tmpdir(), 'doubao-cli-ref-'))
    const trajDir = join(agentRoot, '3713', 'workspace', '.sessions', sid, 'agents', 'm_ref', 'system')
    mkdirSync(trajDir, { recursive: true })

    const localRefPath = join(agentRoot, 'input-ref.png')
    const refPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(12_000, 0x11)])
    const genPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(12_000, 0x22)])
    writeFileSync(localRefPath, refPng)

    const uploadedRefUrl = 'https://aka.doubaocdn.com/s/RefUpload111'
    const generatedUrl = 'https://aka.doubaocdn.com/s/GenResult222'
    const trajectoryLines = [
      JSON.stringify({
        role: 'tool',
        content: `All 1 file(s) uploaded successfully. See the attachments in the content that follows.{"uri":"${uploadedRefUrl}","path":"${localRefPath}"}`,
      }),
      JSON.stringify({
        role: 'assistant',
        tool_calls: [{
          id: 'tc-edit',
          type: 'function',
          function: {
            name: 'image_edit',
            arguments: { request_list: [{ image_reference_url_list: [uploadedRefUrl], prompt: '赛博朋克风', width: 1024, height: 1024, image_name: '霓虹' }] },
          },
        }],
      }),
      JSON.stringify({
        role: 'tool',
        content: `<image_generation_result index="1" status="success"><uri>${generatedUrl}</uri></image_generation_result>`,
      }),
    ]
    writeFileSync(join(trajDir, 'trajectory.jsonl'), trajectoryLines.join('\n') + '\n', 'utf8')
    process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR = agentRoot

    const calls = useFakeCli(() => ({ lines: successLines(`图生图已完成。\n\n生成图链接：${generatedUrl}`, sid) }))
    const fetched: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const u = String(input)
      fetched.push(u)
      if (u === uploadedRefUrl) return new Response(new Uint8Array(refPng), { status: 200, headers: { 'content-type': 'image/png' } })
      if (u === generatedUrl) return new Response(new Uint8Array(genPng), { status: 200, headers: { 'content-type': 'image/png' } })
      return new Response('not found', { status: 404 })
    }))

    const r = await cliChat('改成赛博朋克风格', { skill: 'imageGen', referenceImages: [localRefPath] })
    expect(calls[0]!.input).toContain('FileBatchUpload')
    expect(calls[0]!.input).toContain('image_edit')
    expect(calls[0]!.input).toContain(localRefPath)
    expect(r.images.map((i) => i.url)).toEqual([generatedUrl])
    expect(fetched).toEqual([generatedUrl])

    // Verify prompt helper also handles remote-only URLs and explicit modelVersion
    const remotePrompt = buildCliImagePrompt('把背景换成雪山', {
      referenceImages: ['https://example.com/photo.jpg'],
      modelVersion: 'seedream_5.5',
    })
    expect(remotePrompt).toContain('image_edit')
    expect(remotePrompt).toContain('https://example.com/photo.jpg')
    expect(remotePrompt).toContain('seedream_5.5')
    expect(remotePrompt).not.toContain('FileBatchUpload')

    rmSync(agentRoot, { recursive: true, force: true })
  })
})

describe('Shim wiring for full CLI replacement', () => {
  it('serves chat without cookie credentials via injected chatImpl and forwards continuation id', async () => {
    const seen: Array<{ prompt: string; modelKey?: string; conversationId?: string; fallbackPrompt?: string }> = []
    const chatImpl = async (prompt: string, options: ChatRequestOptions & { fallbackPrompt?: string } = {}): Promise<DoubaoChatResult> => {
      seen.push({
        prompt,
        ...(options.modelKey !== undefined ? { modelKey: options.modelKey } : {}),
        ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
        ...(options.fallbackPrompt !== undefined ? { fallbackPrompt: options.fallbackPrompt } : {}),
      })
      return { text: `答:${prompt.slice(0, 10)}`, conversationId: 'cli-conv-42', thinking: false, images: [] }
    }
    const shim = createDoubaoShim({
      resolveCredentials: () => ({ ok: false, header: '', pairs: new Map(), reason: 'no cookie session' }),
      chatImpl,
      toolEmulation: () => false,
    })
    shims.push(shim)
    const base = await shim.baseUrl()
    const send = async (messages: Array<{ role: string; content: string }>) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
        body: JSON.stringify({ model: 'seed-2-2-preview', messages, stream: false }),
      })
      return { status: res.status, body: await res.json() as { choices?: Array<{ message: { content: string } }> } }
    }

    const r1 = await send([{ role: 'user', content: '暗号是 42' }])
    expect(r1.status).toBe(200)
    const r2 = await send([{ role: 'user', content: '暗号是 42' }, { role: 'assistant', content: r1.body.choices![0]!.message.content }, { role: 'user', content: '暗号是多少' }])
    expect(r2.status).toBe(200)
    expect(seen).toHaveLength(2)
    expect(seen[0]!.conversationId).toBeUndefined()
    expect(seen[1]!.conversationId).toBe('cli-conv-42')
    expect(seen[1]!.fallbackPrompt).toBeDefined()
    expect(seen[1]!.fallbackPrompt).toContain('暗号是 42')
    // Never touched cookie-authenticated fetch endpoints.
  })
})
