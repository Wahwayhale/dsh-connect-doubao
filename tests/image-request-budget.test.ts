import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import { DOUBAO_PROVIDER } from '../src/doubao-catalog.ts'
import { MAX_IMAGE_INPUT_BYTES, imageRequestBudgetError, stageImageInputs } from '../src/doubao-image-input.ts'
import { fetchQuota } from '../src/doubao-quota.ts'
import { CLI_PROMPT_MAX_CODEPOINTS, createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import type { ChatRequestOptions } from '../src/doubao-types.ts'

// Keep the real pi-ai transport, HTTP reader and staging. No account, quota
// service, persisted usage ledger or CLI process is involved.
vi.mock('../src/doubao-quota.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/doubao-quota.ts')>(),
  fetchQuota: vi.fn(async () => ({ exhausted: false, windows: [] })),
}))
vi.mock('../src/doubao-points-ledger.ts', () => ({
  getPointsUsageLedger: () => ({ begin: () => ({ complete: async () => {}, discard: () => {} }) }),
}))

const MiB = 1024 * 1024
const SINGLE = 768 * 1024
const model = 'seed-lite-7b'
const modelsProvider = () => [{ id: model, name: 'Lite', reasoning: true }]
const chatImpl = vi.fn(async (_prompt: string, _options: ChatRequestOptions) => ({
  text: 'ok', thinking: false, images: [],
}))
let shim: DoubaoShim
let dir: string
let endpoint: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-budget-'))
  vi.stubEnv('DSH_DOUBAO_IMAGE_DIR', dir)
  shim = createDoubaoShim({
    chatImpl, modelsProvider, toolEmulation: () => false,
    resolveCredentials: () => ({ ok: false, header: '', pairs: new Map() }),
  })
  endpoint = (await shim.baseUrl()) + '/v1/chat/completions'
})

afterEach(async () => {
  await shim.close()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

function post(body: string | ReadableStream<Uint8Array>) {
  const init = {
    method: 'POST', body, duplex: 'half' as const,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
  }
  return fetch(endpoint, init)
}

function request(content: unknown, history: unknown[] = []): string {
  return JSON.stringify({ model, stream: false, messages: [...history, { role: 'user', content }] })
}

function image(data: string, mime = 'image/png') {
  return { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + data } }
}

async function expectAccepted(body: string) {
  const response = await post(body)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ choices: [{ message: { content: 'ok' } }] })
}

async function expectRejected(response: Response, message: RegExp) {
  expect(response.status).toBe(413)
  expect(response.headers.get('x-should-retry')).toBe('false')
  expect(await response.json()).toMatchObject({
    error: { type: 'payload_too_large', code: 'payload_too_large', message: expect.stringMatching(message) },
  })
  expect(fetchQuota).not.toHaveBeenCalled()
  expect(chatImpl).not.toHaveBeenCalled()
  expect(readdirSync(dir)).toEqual([])
}

describe('DSH image request budget over the loopback shim', () => {
  it('passes five 768 KiB images (5 MiB Base64) and text from the real adapter to staged files', async () => {
    expect(MAX_IMAGE_INPUT_BYTES).toBe(SINGLE)
    const refs = Array.from({ length: 5 }, (_, i) => ({
      attachmentId: ('image-' + i) as ImageBlock['attachment']['attachmentId'],
      mediaType: 'image/png' as const, name: i + '.png',
      width: 512, height: 512, bytes: SINGLE,
    }))
    const readImageRequest = vi.fn(async (ref: typeof refs[number], _target: unknown) => {
      const data = Buffer.alloc(SINGLE, Number(ref.name[0]))
      data.write('89504e470d0a1a0a', 'hex')
      return { ...ref, data, attachment: ref, variantId: ref.name, depth: 'uchar', space: 'srgb', hasAlpha: true }
    })
    const { adapter } = createDoubaoAdapter({
      shim, modelsProvider, resolveAttachments: () => ({ readImageRequest, imageHostPath: () => undefined }),
    })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: DOUBAO_PROVIDER, model,
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'compare images' },
        ...refs.map(attachment => ({ type: 'image' as const, attachment })),
      ] }],
    })) chunks.push(chunk)
    expect(chunks.some(c => c.type === 'finish' && c.reason.kind === 'stop')).toBe(true)
    expect(readImageRequest).toHaveBeenCalledTimes(5)
    expect(readImageRequest.mock.calls[0]![1]).toMatchObject({ maxImageBytes: SINGLE, imageTargetBytes: SINGLE })
    expect(chatImpl).toHaveBeenCalledTimes(1)
    const [prompt, options] = chatImpl.mock.calls[0]!
    expect(options.hasImages).toBe(true)
    expect(prompt).toContain('compare images')
    expect(prompt).not.toContain('iVBORw0KGgo')
    const files = readdirSync(dir)
    expect(files).toHaveLength(5)
    for (const file of files) {
      expect(prompt).toContain(join(dir, file))
      expect(statSync(join(dir, file)).size).toBe(SINGLE)
    }
  })

  it('keeps the latest reference and caption when the image prompt needs clipping', async () => {
    const old = { type: 'image_url', image_url: { url: 'https://example.com/old.png' } }
    const latest = { type: 'image_url', image_url: { url: 'https://example.com/latest.png' } }
    const caption = 'new description '.repeat(180)
    await expectAccepted(JSON.stringify({ model: 'image-gen', stream: false, messages: [
      { role: 'user', content: [{ type: 'text', text: 'previous image' }, old] },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: [{ type: 'text', text: caption }, latest] },
      { role: 'user', content: '<system-reminder>runtime</system-reminder>' },
    ] }))
    const [prompt, options] = chatImpl.mock.calls[0]!
    expect(prompt).toBe(caption.slice(0, 2000))
    expect(options.referenceImages).toEqual([latest.image_url.url])
  })

  it('clips the caption, not the staged Read path, without leaking Base64 into a long turn', async () => {
    const text = 'x'.repeat(CLI_PROMPT_MAX_CODEPOINTS) + 'caption-tail'
    const data = Buffer.alloc(300 * 1024, 42).toString('base64')
    await expectAccepted(request([{ type: 'text', text }, image(data)]))
    const [prompt, options] = chatImpl.mock.calls[0]!
    expect(options.hasImages).toBe(true)
    expect(prompt.length).toBeLessThanOrEqual(CLI_PROMPT_MAX_CODEPOINTS)
    expect(prompt.slice(-1000)).toContain('caption-tail')
    expect(prompt).not.toContain(data.slice(-64))
    expect(readdirSync(dir)).toHaveLength(1)
    expect(prompt).toContain(join(dir, readdirSync(dir)[0]!))
  })

  it('rejects one extra decoded byte even on a small text turn, but direct staging stays best effort', async () => {
    const data = Buffer.alloc(SINGLE + 1).toString('base64')
    for (const block of [image(data), { type: 'image', data }, { type: 'image', source: { data } }]) {
      const content = [{ type: 'text', text: 'caption' }, block]
      await expectRejected(await post(request(content)), /single image.*786432/)
      expect(stageImageInputs(content, dir)).toEqual([])
    }
  })

  it('charges padding per occurrence across history, before file deduplication', async () => {
    // Twenty unpadded copies look 40 bytes under budget but cost exactly 20 MiB.
    const data = Buffer.alloc(SINGLE - 2).toString('base64').slice(0, -2)
    const history = [{ role: 'tool', content: Array(20).fill(image(data)) }]
    expect(imageRequestBudgetError(history, 20 * data.length + 4 * MiB)).toBeUndefined()
    const body = request([{ type: 'image', source: { media_type: 'image/png', data: 'AQ' } }], history)
    await expectRejected(await post(body), /20971520 Base64/)
  })

  it('allows 50 small occurrences, not 51, even when the image bytes are identical', async () => {
    const same = { type: 'image', data: 'AQ==', mimeType: 'image/png' }
    const history = [{ role: 'tool', content: Array(50).fill(same) }]
    await expectRejected(await post(request([same], history)), /50 images/)
    await expectAccepted(request(history[0]!.content))
    expect(readdirSync(dir)).toHaveLength(1)
  })

  it('retains the UTF-8 JSON cap, discounting only actual Base64 characters', async () => {
    await expectRejected(await post(request('\u56fe'.repeat(Math.ceil(4 * MiB / 3)))), /4194304/)
    // Two unpadded characters: whitespace, JSON escaping and all metadata still count.
    const exact = request([image('A\nQ'), { type: 'text', text: 'caption' }]).padEnd(4 * MiB + 2)
    await expectRejected(await post(exact + ' '), /4194304/)
    await expectAccepted(exact)
    expect(chatImpl.mock.calls[0]![0]).toContain('caption')
  })

  it('discounts octet-stream Base64 only when staging recognizes the image signature', () => {
    const png = 'iVBORw0KGgo='
    const messages = (data: string) => [{ role: 'user', content: [image(data, 'application/octet-stream')] }]
    const exact = 4 * MiB + png.length
    expect(imageRequestBudgetError(messages(png), exact)).toBeUndefined()
    expect(imageRequestBudgetError(messages(png), exact + 1)).toMatch(/4194304/)
    expect(imageRequestBudgetError(messages('AQ=='), 4 * MiB + 1)).toMatch(/4194304/)
  })

  it('keeps a caption with malformed or remote images but grants neither extra JSON space', async () => {
    const body = request([
      { type: 'text', text: 'keep this caption' }, image('!bad!'),
      // Both exceed the encoded limit, but neither is valid Base64.
      image('A'.repeat(MiB + 3) + '!'), image('A'.repeat(MiB + 1)),
      { type: 'image_url', image_url: 'https://example.invalid/image.png' },
    ])
    await expectRejected(await post(body.padEnd(4 * MiB + 1)), /4194304/)
    await expectAccepted(body)
    expect(chatImpl.mock.calls[0]![0]).toContain('keep this caption')
    expect(readdirSync(dir)).toEqual([])
  })

  it.each([false, true])('answers an oversize upload before the sender ends it (chunked=%s)', async (chunked) => {
    const upload = httpRequest(endpoint, {
      method: 'POST', signal: AbortSignal.timeout(3000), headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + shim.token(),
        ...(!chunked ? { 'content-length': 24 * MiB + 1 } : {}),
      },
    })
    try {
      const response = new Promise<Response>((resolve, reject) => {
        upload.on('error', reject)
        upload.on('response', res => {
          let body = ''
          res.setEncoding('utf8')
          res.on('error', reject)
          res.on('data', chunk => { body += chunk })
          res.on('end', () => resolve(new Response(body, { status: res.statusCode, headers: res.headers as HeadersInit })))
        })
      })
      // Intentionally do not end the request. The server already has enough to reject it.
      if (chunked) {
        const block = Buffer.alloc(MiB)
        for (let i = 0; i < 24; i++) upload.write(block)
      }
      upload.write('x')
      await expectRejected(await response, /25165824/)
    } finally {
      upload.destroy()
    }
  })

  it('returns a complete 413, not a reset, for declared and chunked uploads over 24 MiB', async () => {
    await expectRejected(await post(' '.repeat(24 * MiB + 1)), /25165824/)
    const block = new Uint8Array(MiB)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 24; i++) controller.enqueue(block)
        controller.enqueue(new Uint8Array(1))
        controller.close()
      },
    })
    await expectRejected(await post(stream), /25165824/)
    await expectAccepted(request('still available'))
  })
})
