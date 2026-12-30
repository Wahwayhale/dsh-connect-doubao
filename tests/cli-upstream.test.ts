import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  __setCliProcessImplForTests,
  buildCliImagePrompt,
  clampCliEffort,
  cliChat,
  rateFromTagList,
  resolveCliModelId,
  toCliModelInfoList,
} from '../src/doubao-cli-upstream.ts'
import {
  classifyDoubaoFailure,
  isRetryableFailure,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from '../src/doubao-types.ts'
import { createDoubaoShim, requestOptions, type DoubaoShim } from '../src/doubao-shim.ts'

interface FakeCall {
  bin: string
  args: string[]
  input: string
  kill: ReturnType<typeof vi.fn>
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
      bin,
      args: [...args],
      input: '',
      kill,
      emitLines(lines, stderrText = '', exitCode = 0) {
        for (const line of lines) {
          stdout.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
        }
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
  __setCliProcessImplForTests(undefined)
  delete process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const s of shims.splice(0)) await s.close()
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
  it('generates via Seedream wrapper, verifies image bytes and returns clean caption + image URLs', async () => {
    const shortUrl = 'https://aka.doubaocdn.com/s/UnitTestCat123'
    const calls = useFakeCli(() => ({ lines: successLines(`图片已生成：窗台上的橘猫。\n\n\n\n图片链接：${shortUrl}`) }))
    const png = fakePngBuffer()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })))

    const r = await cliChat('一只橘猫坐在窗台上', { skill: 'imageGen', modelKey: '0' })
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
    const execCalls: string[][] = []
    const fakeExecFile = ((_bin: string, args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
      execCalls.push(args)
      cb(null, JSON.stringify([{ query: 'q', response: `已生成：\n[Image](${exportUrl})` }]), '')
      return {} as never
    }) as unknown as typeof import('node:child_process').execFile
    __setCliProcessImplForTests({ execFile: fakeExecFile })
    const png = fakePngBuffer()
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => String(input) === exportUrl
      ? new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })
      : new Response('nf', { status: 404 })))

    const r = await cliChat('画小熊猫', { skill: 'imageGen' })
    expect(execCalls.some((a) => a[0] === '--export' && a[1] === sid)).toBe(true)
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
    const r2 = await send([{ role: 'user', content: '暗号是 42' }, { role: 'assistant', content: '好的' }, { role: 'user', content: '暗号是多少' }])
    expect(r2.status).toBe(200)
    expect(seen).toHaveLength(2)
    expect(seen[0]!.conversationId).toBeUndefined()
    expect(seen[1]!.conversationId).toBe('cli-conv-42')
    expect(seen[1]!.fallbackPrompt).toBeDefined()
    expect(seen[1]!.fallbackPrompt).toContain('暗号是 42')
    // Never touched cookie-authenticated fetch endpoints.
  })
})
