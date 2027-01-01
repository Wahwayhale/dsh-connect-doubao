import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractAttachedReadonlyImagePaths, formatImageNote, stageImageInputs } from '../src/doubao-image-input.ts'
import { buildPrompt, createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { isPtcToolSet, parseToolCalls, type InboundTool } from '../src/doubao-tools.ts'
import type { ChatRequestOptions } from '../src/doubao-types.ts'

// No account, quota service or persisted usage ledger is involved.
vi.mock('../src/doubao-quota.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/doubao-quota.ts')>(),
  fetchQuota: vi.fn(async () => ({ exhausted: false, windows: [] })),
}))
vi.mock('../src/doubao-points-ledger.ts', () => ({
  getPointsUsageLedger: () => ({ begin: () => ({ complete: async () => {}, discard: () => {} }) }),
}))

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
)
const PNG_B64 = PNG_BYTES.toString('base64')
const model = 'seed-lite-7b'
const modelsProvider = () => [{ id: model, name: 'Lite', reasoning: true }]

const readImageTool: InboundTool = {
  type: 'function',
  function: { name: 'read_image', description: '读取图片', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
}
const readFileTool: InboundTool = {
  type: 'function',
  function: { name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
}

let dir: string
let shim: DoubaoShim
let endpoint: string
let chatImpl: ReturnType<typeof vi.fn>

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-image-tool-'))
  vi.stubEnv('DSH_DOUBAO_IMAGE_DIR', dir)
  chatImpl = vi.fn(async (_prompt: string, _options: ChatRequestOptions) => ({
    text: 'ok', thinking: false, images: [],
  }))
  shim = createDoubaoShim({
    chatImpl, modelsProvider, toolEmulation: () => true,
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

function post(body: unknown) {
  return fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
    body: JSON.stringify(body),
  })
}

const viewImageTool: InboundTool = {
  type: 'function',
  function: { name: 'view_image', description: '外部视觉模型看图', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
}
const runCodeTool: InboundTool = {
  type: 'function',
  function: { name: 'run_code', description: 'Run code', parameters: { type: 'object', properties: { code: { type: 'string' } } } },
}

describe('image-returning DSH tools over the text-only shim', () => {
  it('keeps read_image and third-party vision tools declared and does not flip [run_code, read_image] into PTC', async () => {
    const response = await post({
      model, stream: false,
      tools: [runCodeTool, readImageTool, viewImageTool],
      messages: [{ role: 'user', content: '检查工具列表' }],
    })
    expect(response.status).toBe(200)
    const [prompt, options] = chatImpl.mock.calls[0]! as [string, ChatRequestOptions]
    expect(options.declaredTools).toEqual([runCodeTool, readImageTool, viewImageTool])
    expect(isPtcToolSet(options.declaredTools)).toBe(false)
    expect(prompt).not.toContain('【DSH PTC】')
    expect(prompt).toContain('- read_image')
    expect(prompt).toContain('- view_image')
  })

  it('a tool result carrying an image stages the file and tells the model to use the CLI Read tool', () => {
    const prompt = buildPrompt([{
      role: 'tool',
      name: 'read_image',
      content: [
        { type: 'text', text: 'image/png image, 1x1 px' },
        { type: 'image', data: PNG_B64, mimeType: 'image/png' },
      ],
    }])
    expect(prompt).toContain('[tool result]')
    expect(prompt).toContain('image/png image, 1x1 px')
    expect(prompt).not.toContain(PNG_B64)
    const files = readdirSync(dir)
    expect(files).toHaveLength(1)
    expect(prompt).toContain(join(dir, files[0]!))
    expect(prompt).toContain('自带的 Read 工具')
    expect(prompt).not.toContain('使用 Read 工具逐个')
  })

  it('stages an attached image before the note so the paths are real files', () => {
    const content = [{ type: 'text', text: '看图' }, { type: 'image', data: PNG_B64, mimeType: 'image/png' }]
    const paths = stageImageInputs(content, dir)
    expect(paths).toHaveLength(1)
    expect(formatImageNote(paths)).toContain(paths[0]!)
  })

  it('rejects read_image targeting a staged upload path or inline normalized attachment copy', async () => {
    const readonlyCopy = join(tmpdir(), 'dsh-attachments', 'normalized-shot.png')
    const inlineContent = [
      {
        type: 'text',
        text: `这张图里是什么？\nImage "shot.png" (sha256:abc); request preview 1x1px. Normalized copy (read-only; may be resized or re-encoded): ${JSON.stringify(readonlyCopy)} (1x1px, image/png).`,
      },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + PNG_B64 } },
    ]
    expect(extractAttachedReadonlyImagePaths(inlineContent)).toEqual([readonlyCopy])

    for (const targetPath of [join(dir, 'x.png'), readonlyCopy]) {
      chatImpl.mockImplementationOnce(async () => ({
        text: '```doubao-tool\n' + JSON.stringify({ name: 'read_image', arguments: { path: targetPath } }) + '\n```',
        thinking: false, images: [],
      }))
      const response = await post({
        model, stream: false,
        tools: [readImageTool, readFileTool],
        messages: [{ role: 'user', content: inlineContent }],
      })
      expect(response.status).toBe(200)
      const body = await response.json() as {
        choices: Array<{ message: { tool_calls?: unknown[]; content: string } }>
      }
      expect(body.choices[0]!.message.tool_calls).toBeUndefined()
      expect(body.choices[0]!.message.content).toContain('工具调用未执行')
      expect(body.choices[0]!.message.content).toContain('自带的 Read 工具')
    }
    const [prompt, options] = chatImpl.mock.calls[0]! as [string, ChatRequestOptions]
    expect(options.declaredTools).toEqual([readImageTool, readFileTool])
    expect(prompt).toContain('自带的 Read 工具')
    expect(prompt).not.toContain(PNG_B64)
  })

  it('allows read_image for workspace images and offloaded attachments, and keeps view_image working', async () => {
    const offloadedCopy = join(tmpdir(), 'dsh-attachments', 'offloaded.png')
    // Offloaded message has no inline image block, so extractAttachedReadonlyImagePaths must not block it.
    const offloadedContent = [{
      type: 'text',
      text: `[image omitted to fit request image limits; "old.png" (sha256:def). Normalized copy (read-only): ${JSON.stringify(offloadedCopy)} (10x10px, image/png).]`,
    }]
    expect(extractAttachedReadonlyImagePaths(offloadedContent)).toEqual([])

    for (const call of [
      { name: 'read_image', arguments: { path: 'assets/ui.png' } },
      { name: 'read_image', arguments: { path: offloadedCopy } },
      { name: 'view_image', arguments: { path: join(dir, 'x.png') } },
    ]) {
      chatImpl.mockImplementationOnce(async () => ({
        text: '```doubao-tool\n' + JSON.stringify(call) + '\n```',
        thinking: false, images: [],
      }))
      const response = await post({
        model, stream: false,
        tools: [readImageTool, viewImageTool, readFileTool],
        messages: [{ role: 'user', content: offloadedContent }],
      })
      expect(response.status).toBe(200)
      const body = await response.json() as {
        choices: Array<{ message: { tool_calls?: Array<{ function: { name: string; arguments: string } }> } }>
      }
      expect(body.choices[0]!.message.tool_calls?.[0]?.function.name).toBe(call.name)
      expect(JSON.parse(body.choices[0]!.message.tool_calls![0]!.function.arguments)).toEqual(call.arguments)
    }

    // Relative staged filename / bare 24-hex upload name is also blocked directly in parseToolCalls.
    const relBlocked = parseToolCalls(
      '```doubao-tool\n{"name":"read_image","arguments":{"path":"0123456789abcdef01234567.png"}}\n```',
      [readImageTool],
      undefined,
      [],
      { stagedImageDir: dir },
    )
    expect(relBlocked.calls).toEqual([])
    expect(relBlocked.rejectedCalls).toBe(true)
  })

  it('still accepts a declared text tool call over the shim', async () => {
    chatImpl.mockImplementation(async () => ({
      text: '```doubao-tool\n' + JSON.stringify({ name: 'read_file', arguments: { path: 'a.txt' } }) + '\n```',
      thinking: false, images: [],
    }))
    const response = await post({
      model, stream: false,
      tools: [readImageTool, readFileTool],
      messages: [{ role: 'user', content: '读 a.txt' }],
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }> }
    expect(body.choices[0]!.message.tool_calls?.[0]?.function.name).toBe('read_file')
  })
})
