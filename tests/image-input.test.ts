import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectImageReferences,
  extractRemoteImageUrls,
  formatImageNote,
  hasImageBlocks,
  stageImageInputs,
} from '../src/doubao-image-input.ts'
import {
  buildImageTurnInput,
  buildPrompt,
  createDoubaoShim,
  type DoubaoShim,
} from '../src/doubao-shim.ts'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import {
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_PROVIDER,
  discoverDoubaoModels,
  type DoubaoModelInfo,
} from '../src/doubao-catalog.ts'
import {
  __setAcpChatImplForTests,
  __setCliProcessImplForTests,
  cliChat,
} from '../src/doubao-cli-upstream.ts'
import type { ChatRequestOptions, DoubaoChatResult } from '../src/doubao-types.ts'

// Real 1x1 transparent PNG header + IHDR bytes (enough for magic sniff + file write).
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
)
const PNG_B64 = PNG_BYTES.toString('base64')
const PNG_DATA_URL = `data:image/png;base64,${PNG_B64}`

const fetchQuotaMock = vi.fn(async () => ({ exhausted: false, windows: [], plan: '测试套餐', fetchedAt: Date.now() }))
vi.mock('../src/doubao-quota.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-quota.ts')>()
  return { ...actual, fetchQuota: (...args: unknown[]) => fetchQuotaMock(...args) }
})

const tempDirs: string[] = []
const shims: DoubaoShim[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dsh-doubao-img-unit-'))
  tempDirs.push(d)
  return d
}

afterEach(async () => {
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  for (const s of shims.splice(0)) await s.close()
  for (const d of tempDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  vi.restoreAllMocks()
})

describe('image input staging & prompt bridge', () => {
  it('decodes image_url data URLs to content-addressed files idempotently without putting base64 in prompt', () => {
    const dir = makeTempDir()
    const content = [
      { type: 'text', text: '图里是什么？' },
      { type: 'image_url', image_url: { url: PNG_DATA_URL } },
    ]
    expect(hasImageBlocks(content)).toBe(true)
    expect(hasImageBlocks('plain text')).toBe(false)

    const prevDir = process.env.DSH_DOUBAO_IMAGE_DIR
    process.env.DSH_DOUBAO_IMAGE_DIR = dir
    let prompt: string
    let paths1: string[]
    try {
      paths1 = stageImageInputs(content)
      const paths2 = stageImageInputs(content)
      expect(paths1).toEqual(paths2)
      prompt = buildPrompt([
        { role: 'user', content: [
          { type: 'text', text: '图里是什么？' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ] },
      ])
    } finally {
      process.env.DSH_DOUBAO_IMAGE_DIR = prevDir
    }
    expect(paths1).toHaveLength(1)
    expect(readdirSync(dir)).toHaveLength(1)
    expect(readFileSync(paths1[0]!)).toEqual(PNG_BYTES)
    expect(prompt).toContain('图里是什么？')
    expect(prompt).toContain(paths1[0]!)
    expect(prompt).toContain('Read')
    expect(prompt).not.toContain(PNG_B64)
  })

  it('keeps a reused expired reference through cleanup without touching it on every replay', () => {
    const dir = makeTempDir()
    const image = { type: 'image_url', image_url: { url: PNG_DATA_URL } }
    const [reused, unused] = stageImageInputs([image, { type: 'image', data: '/9j/', mimeType: 'image/jpeg' }], dir)
    const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    for (const file of [reused!, unused!]) utimesSync(file, expired, expired)

    // Advance past the hourly sweep throttle, including any earlier test's sweep.
    const now = Date.now() + 2 * 60 * 60 * 1000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    expect(collectImageReferences([image], dir)).toEqual([reused])
    expect(readFileSync(reused!)).toEqual(PNG_BYTES)
    expect(existsSync(unused!)).toBe(false)
    const renewed = statSync(reused!).mtimeMs
    expect(renewed).toBeGreaterThan(expired.getTime())

    clock.mockReturnValue(now + 60_000)
    expect(collectImageReferences([image], dir)).toEqual([reused])
    expect(statSync(reused!).mtimeMs).toBe(renewed)
  })

  it('supports pi-ai {type:"image",data,mimeType} and Anthropic source shapes, and keeps image-only prompts non-empty', () => {
    const dir = makeTempDir()
    const p1 = stageImageInputs([{ type: 'image', data: PNG_B64, mimeType: 'image/png' }], dir)
    const p2 = stageImageInputs([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }], dir)
    expect(p1).toEqual(p2)
    expect(p1).toHaveLength(1)

    // A user message with ONLY an image (no text) must still produce a prompt.
    const onlyImage = buildPrompt([{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] }])
    expect(onlyImage.trim()).not.toBe('')
    expect(onlyImage).toContain('Read')
    expect(formatImageNote([])).toBe('')

    // Malformed / non-image payloads never throw and stage nothing.
    expect(stageImageInputs([{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }], dir)).toEqual([])
    expect(stageImageInputs([{ type: 'image_url', image_url: { url: 'data:image/png;base64,!!!not-base64!!!' } }], dir)).toEqual([])
  })

  it('declares image input on all models including image-gen for reference-image generation', () => {
    const models: DoubaoModelInfo[] = [
      { id: 'seed-lite-7b', name: '豆包 2.1 Lite', reasoning: true },
      { id: DOUBAO_IMAGE_MODEL_ID, name: '豆包 生图', reasoning: false },
    ]
    const discovered = discoverDoubaoModels(models)
    expect(discovered[0]!.inputModalities).toEqual(['text', 'image'])
    expect(discovered[1]!.inputModalities).toEqual(['text', 'image'])
  })

  it('collects staged local paths and remote http(s) URLs for reference-image turns (capped at 10)', () => {
    const dir = makeTempDir()
    const content: unknown[] = [
      { type: 'text', text: '改成水彩画风' },
      { type: 'image_url', image_url: { url: PNG_DATA_URL } },
      ...Array.from({ length: 12 }, (_, idx) => ({
        type: 'image_url',
        image_url: { url: `https://example.com/ref-${idx}.png` },
      })),
    ]
    expect(extractRemoteImageUrls(content)).toHaveLength(12)
    const refs = collectImageReferences(content, dir)
    expect(refs).toHaveLength(10)
    expect(refs[0]!.startsWith(dir)).toBe(true)
    expect(refs[1]).toBe('https://example.com/ref-0.png')

    const prevDir = process.env.DSH_DOUBAO_IMAGE_DIR
    process.env.DSH_DOUBAO_IMAGE_DIR = dir
    try {
      const pureImgTurn = buildImageTurnInput([
        { role: 'user', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] },
      ], [])
      expect(pureImgTurn.prompt).toContain('参考图')
      expect(pureImgTurn.referenceImages).toHaveLength(1)
      expect(pureImgTurn.referenceImages[0]!.startsWith(dir)).toBe(true)
    } finally {
      process.env.DSH_DOUBAO_IMAGE_DIR = prevDir
    }
  })

  it('forwards staged reference images on image-gen model from PiAiAdapter to chatImpl', async () => {
    const seen: Array<{ prompt: string; options: ChatRequestOptions }> = []
    const chatImpl = async (prompt: string, options: ChatRequestOptions = {}): Promise<DoubaoChatResult> => {
      seen.push({ prompt, options })
      return { text: '参考图重绘完成', thinking: false, images: [], conversationId: 'conv-ref-img-1' }
    }
    const catalog: DoubaoModelInfo[] = [{ id: DOUBAO_IMAGE_MODEL_ID, name: '豆包 生图', reasoning: false }]
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => false })
    shims.push(shim)
    await shim.baseUrl()

    const imageRef = {
      attachmentId: 'att-ref-1',
      mediaType: 'image/png' as const,
      bytes: PNG_BYTES.length,
      width: 1,
      height: 1,
      name: 'ref.png',
    }
    const mockAttachments = {
      async readImageRequest(ref: unknown) {
        return {
          variantId: 'variant-ref-1',
          attachment: ref,
          data: PNG_BYTES,
          mediaType: 'image/png' as const,
          bytes: PNG_BYTES.length,
          width: 1,
          height: 1,
          depth: 'uchar' as const,
          space: 'srgb' as const,
          hasAlpha: true,
        }
      },
      imageHostPath() { return undefined },
    }
    const { adapter } = createDoubaoAdapter({
      shim,
      modelsProvider: () => catalog,
      resolveAttachments: () => mockAttachments,
    })
    for await (const _c of adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: DOUBAO_IMAGE_MODEL_ID,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '改成赛博朋克霓虹风格' },
          { type: 'image', attachment: imageRef },
        ],
      }],
    } as never)) { /* drain */ }

    expect(seen).toHaveLength(1)
    expect(seen[0]!.options.skill).toBe('imageGen')
    expect(seen[0]!.options.hasImages).toBe(true)
    expect(seen[0]!.options.referenceImages).toHaveLength(1)
    expect(seen[0]!.prompt).toBe('改成赛博朋克霓虹风格')
    expect(readFileSync(seen[0]!.options.referenceImages![0]!)).toEqual(PNG_BYTES)
  })

  it('passes image from real PiAiAdapter stream through HTTP shim to chatImpl as staged Read path', async () => {
    const seen: Array<{ prompt: string; options: ChatRequestOptions }> = []
    const chatImpl = async (prompt: string, options: ChatRequestOptions = {}): Promise<DoubaoChatResult> => {
      seen.push({ prompt, options })
      return { text: '看到了蓝色图标', thinking: false, images: [], conversationId: 'conv-img-1' }
    }
    const catalog: DoubaoModelInfo[] = [{ id: 'seed-lite-7b', name: '豆包 2.1 Lite', reasoning: true }]
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => false })
    shims.push(shim)
    await shim.baseUrl()

    // Minimal durable AttachmentStore stub matching AttachmentStore.readImageRequest.
    const imageRef = {
      attachmentId: 'att-test-1',
      mediaType: 'image/png' as const,
      bytes: PNG_BYTES.length,
      width: 1,
      height: 1,
      name: 'icon.png',
    }
    const mockAttachments = {
      async readImageRequest(ref: unknown) {
        return {
          variantId: 'variant-1',
          attachment: ref,
          data: PNG_BYTES,
          mediaType: 'image/png' as const,
          bytes: PNG_BYTES.length,
          width: 1,
          height: 1,
          depth: 'uchar' as const,
          space: 'srgb' as const,
          hasAlpha: true,
        }
      },
      imageHostPath() { return undefined },
    }
    const { adapter } = createDoubaoAdapter({
      shim,
      modelsProvider: () => catalog,
      resolveAttachments: () => mockAttachments,
    })
    const chunks: Array<{ type: string }> = []
    for await (const c of adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: 'seed-lite-7b',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '请看这张图' },
          { type: 'image', attachment: imageRef },
        ],
      }],
    } as never)) {
      chunks.push(c as { type: string })
    }

    expect(seen).toHaveLength(1)
    expect(seen[0]!.options.hasImages).toBe(true)
    expect(seen[0]!.prompt).toContain('请看这张图')
    expect(seen[0]!.prompt).not.toContain(PNG_B64)
    const stagedMatch = /[\r\n]\d+\.\s+(.+\.png)/.exec(seen[0]!.prompt)
    expect(stagedMatch).not.toBeNull()
    const stagedPath = stagedMatch![1]!.trim()
    expect(stagedPath.startsWith(process.env.DSH_DOUBAO_IMAGE_DIR!)).toBe(true)
    expect(readFileSync(stagedPath)).toEqual(PNG_BYTES)

    // A subsequent text-only turn must NOT mark hasImages.
    for await (const _c of adapter.stream({
      provider: DOUBAO_PROVIDER,
      model: 'seed-lite-7b',
      messages: [{ role: 'user', content: [{ type: 'text', text: '纯文字追问' }] }],
    } as never)) { /* drain */ }
    expect(seen).toHaveLength(2)
    expect(seen[1]!.options.hasImages).toBeUndefined()
  })

  it('uses ask_risky for -p fallback on image turns and keeps ask_always for text-only turns', async () => {
    const seenArgs: string[][] = []
    const fakeSpawn = ((_bin: string, args: readonly string[]) => {
      seenArgs.push([...args])
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = new Writable({ write(_c, _e, cb) { cb() } })
      const child = Object.assign(new EventEmitter(), {
        stdout, stderr, stdin, pid: 999999,
        exitCode: null as number | null,
        kill: () => true,
      }) as unknown as ChildProcess
      stdin.on('finish', () => {
        const lines = [
          { type: 'system', subtype: 'init', session_id: 's-img-fallback' },
          { type: 'result', subtype: 'success', is_error: false, session_id: 's-img-fallback', result: { type: 'text', content: 'fallback ok' } },
        ]
        for (const l of lines) stdout.write(`${JSON.stringify(l)}\n`)
        stdout.end()
        stderr.end()
        child.exitCode = 0
        setTimeout(() => child.emit('close', 0), 0)
      })
      return child
    }) as unknown as typeof import('node:child_process').spawn
    __setCliProcessImplForTests({ spawn: fakeSpawn })
    __setAcpChatImplForTests(async () => { throw new Error('ACP unavailable in unit test') })

    await cliChat('看图回答', { modelKey: 'seed-lite-7b', hasImages: true })
    await cliChat('纯文字回答', { modelKey: 'seed-lite-7b' })

    expect(seenArgs).toHaveLength(2)
    const modeOf = (args: string[]): string => args[args.indexOf('--permission-mode') + 1] ?? ''
    expect(modeOf(seenArgs[0]!)).toBe('ask_risky')
    expect(modeOf(seenArgs[1]!)).toBe('ask_always')
  })
})
