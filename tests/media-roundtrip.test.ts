import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { collectSessionImageUris } from '../src/doubao-cli-images.ts'
import { runCliStreamTurn } from '../src/doubao-cli-transport.ts'
import { __setCliProcessImplForTests } from '../src/doubao-cli-upstream.ts'
import { buildDoubaoToolSpecs, runUpstreamSkillTurn } from '../src/doubao-dsh-tools.ts'
import { DoubaoTaskTracker } from '../src/doubao-tasks.ts'
import { createDoubaoShim } from '../src/doubao-shim.ts'

vi.mock('../src/doubao-cli-process.ts', async original => ({
  ...await original<typeof import('../src/doubao-cli-process.ts')>(), execCliJson: vi.fn(),
}))
vi.mock('../src/doubao-cli-transport.ts', async original => ({
  ...await original<typeof import('../src/doubao-cli-transport.ts')>(), runCliStreamTurn: vi.fn(),
}))
vi.mock('../src/doubao-quota.ts', async original => ({
  ...await original<typeof import('../src/doubao-quota.ts')>(), fetchQuota: async () => ({ exhausted: false, windows: [] }),
}))
vi.mock('../src/doubao-points-ledger.ts', () => ({
  getPointsUsageLedger: () => ({ begin: () => ({ complete: async () => {}, discard: () => {} }) }),
}))

afterEach(() => {
  vi.mocked(runCliStreamTurn).mockReset()
  __setCliProcessImplForTests(undefined)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// setup-env.ts provides an isolated home. Never search the user's CLI sessions.
async function trajectory(sessionId: string, records: unknown[]) {
  const base = join(homedir(), 'mock-agent-mode')
  vi.stubEnv('DSH_DOUBAO_CLI_AGENT_MODE_DIR', base)
  const dir = join(base, sessionId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'trajectory.jsonl'), records.map(record => JSON.stringify(record)).join('\n'))
}

it('keeps the full signed short link in a plain trajectory without inventing an unsigned reference', async () => {
  const path = 'https://aka.doubaocdn.com/s/photo-A_2'
  const ref = path + '?signature=ref&expires=1'
  const output = path + '?signature=new%2F+%3D&expires=2'
  await trajectory('plain', [{ image_reference_url_list: [ref] }, { text: `${ref}\n${output}` }])
  expect(collectSessionImageUris('plain')).toEqual([output])
})

// Solid 64x64 RGB, uncompressed so even the reference copy clears the CDN thumbnail cutoff.
function png(shade: number) {
  const chunk = (type: string, data: Buffer) => {
    const buf = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)])
    buf.writeUInt32BE(data.length)
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4)
    return buf
  }
  const row = Buffer.alloc(1 + 64 * 3, shade)
  row[0] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.from('00000040000000400802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.concat(Array(64).fill(row)), { level: 0 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

it.each(['edit', 'design', 'reference only', 'download failed'] as const)(
  'publishes only verified local images to the native tool result: %s', async mode => {
    const ref = join(homedir(), 'source.png')
    const input = png(70), output = png(175)
    await writeFile(ref, input)
    const uploaded = 'https://aka.doubaocdn.com/s/upload?signature=upload'
    const mirror = 'https://aka.doubaocdn.com/s/copy?signature=mirror'
    const link = 'https://aka.doubaocdn.com/s/result?signature=new%2F&expires=2'
    const external = 'https://example.test/source.png?signature=external'
    const sessionId = 'native-' + mode.replace(' ', '-')
    await trajectory(sessionId, [{ image_reference_url_list: [uploaded] }])
    const text = ['已重绘', uploaded, mirror, `[参考图](${external})`, '![原图](file:///C:/mock/source.png)',
      '原图：`C:\\mock\\source.png`', `参考文件：${ref}`,
      '![镜像](//aka.doubaocdn.com/s/copy?signature=private)', ...(mode === 'reference only' ? [] : [link, link])].join('\n')
    const upstream = vi.mocked(runCliStreamTurn).mockResolvedValueOnce({
      ok: true, text, events: [], exitCode: 0, errorText: '', durationMs: 1, sessionId,
    })
    const download = vi.fn<typeof fetch>(async url => {
      if (url === mirror) return new Response(new Uint8Array(input))
      if (url === link && mode === 'download failed') return new Response(null, { status: 503 })
      return new Response(new Uint8Array(output))
    })
    vi.stubGlobal('fetch', download)
    const tracker = new DoubaoTaskTracker()
    const image = buildDoubaoToolSpecs({ getExtraSkillDirs: () => [], runSkill: input => runUpstreamSkillTurn(input, tracker) })
      .find(s => s.tool.name === 'doubao_generate_image')!.tool
    const result = await image.execute({ prompt: '改变颜色', mode: mode === 'design' ? 'design' : 'seedream',
      referenceImages: JSON.stringify([ref, external]) })
    expect(upstream).toHaveBeenCalledOnce()
    expect(download.mock.calls.map(([url]) => url)).toEqual(mode === 'reference only' ? [mirror] : [mirror, link])
    expect(result).not.toMatch(/https?:|signature=|expires=|参考图\]|file:|source\.png|doubaocdn/)
    if (mode === 'reference only' || mode === 'download failed') {
      expect(result).toContain('未获得可交付的图片文件')
      expect(result).not.toMatch(/已完成|产物文件|已重绘/)
      expect(tracker.snapshot().recentTasks).toMatchObject([{ status: 'failed', detail: 'image_not_delivered' }])
    } else {
      expect(tracker.snapshot().recentTasks).toMatchObject([{ status: 'completed', detail: '1 file(s)' }])
      expect(result).toContain('已重绘')
      const files = Array.from(result.matchAll(/`([^`]+\.png)`/g))
      expect(files).toHaveLength(1)
      expect(await readFile(files[0]![1]!)).toEqual(output)
    }
  },
)

it.each(['structured', 'serialized', 'escaped', 'upload', 'text only'])(
  'does not publish an event-only reference or claim success when no image was delivered: %s', async source => {
    const url = 'https://aka.doubaocdn.com/s/reencoded?signature=private&expires=1'
    const args = { request_list: [{ image_reference_url_list: [url] }] }
    const serialized = JSON.stringify(args).replace('&', source === 'escaped' ? '\\u0026' : '&')
    const block = source === 'upload' ? { name: 'FileBatchUpload', result: { uri: url } }
      : { name: 'image_edit', input: source === 'serialized' || source === 'escaped' ? serialized : args }
    const events = source === 'text only' ? [] : [{ type: 'assistant', message: { content: [block] } }]
    const upstream = vi.mocked(runCliStreamTurn).mockResolvedValueOnce({
      ok: true, text: '已重绘', events, exitCode: 0, errorText: '', durationMs: 1,
    })
    const ref = join(homedir(), 'before.png')
    await writeFile(ref, png(10))
    // An upload may have been re-encoded: a byte hash alone cannot reject it.
    const download = vi.fn(async () => new Response(new Uint8Array(png(11))))
    vi.stubGlobal('fetch', download)
    const image = buildDoubaoToolSpecs({ getExtraSkillDirs: () => [] }).find(s => s.tool.name === 'doubao_generate_image')!.tool
    const result = await image.execute({ prompt: '改图', referenceImages: JSON.stringify([ref]) })
    expect(upstream).toHaveBeenCalledOnce()
    expect(download).not.toHaveBeenCalled()
    expect(result).toContain('未获得可交付的图片文件')
    expect(result).not.toMatch(/已重绘|已完成|产物文件/)
  },
)

it('keeps the generated link following an upload receipt in the same reply', async () => {
  const ref = 'https://aka.doubaocdn.com/s/uploaded?signature=old'
  const generated = 'https://aka.doubaocdn.com/s/generated?signature=new'
  const text = `1 file(s) uploaded successfully\n${ref}\n1 file(s) uploaded successfully\n${ref}2\n生成结果：${generated}`
  vi.mocked(runCliStreamTurn).mockResolvedValueOnce({
    ok: true, text, events: [{ type: 'result', result: { content: text } }], exitCode: 0, errorText: '', durationMs: 1,
  })
  const download = vi.fn(async (_url: unknown) => new Response(new Uint8Array(png(11))))
  vi.stubGlobal('fetch', download)
  const image = buildDoubaoToolSpecs({ getExtraSkillDirs: () => [] }).find(s => s.tool.name === 'doubao_generate_image')!.tool
  const result = await image.execute({ prompt: '改图' })
  expect(download.mock.calls.map(([url]) => url)).toEqual([generated])
  expect(result).toContain('产物文件')
  expect(result).not.toMatch(/https?:|signature=|uploaded successfully/)
})

it('redacts the upstream image error without changing its classification', async () => {
  vi.mocked(runCliStreamTurn).mockResolvedValueOnce({ ok: false, text: '', events: [], exitCode: 1, durationMs: 1,
    errorText: 'invalid_arguments: https://aka.doubaocdn.com/s/copy?signature=private' })
  const image = buildDoubaoToolSpecs({ getExtraSkillDirs: () => [] }).find(s => s.tool.name === 'doubao_generate_image')!.tool
  await expect(image.execute({ prompt: '生图' })).rejects.toMatchObject({
    httpStatus: 400, message: expect.not.stringMatching(/doubaocdn|signature|private/),
  })
})

it('reuses the staged Read attachment for image editing and streams only the generated file, not echoed references', async () => {
  const input = png(0)
  const output = png(255)
  const inline = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + input.toString('base64') } }
  const cdn = 'https://aka.doubaocdn.com/s/'
  const copy = cdn + 'uploadedCopy'
  const remote = copy + '?signature=fixture&expires=1'
  const external = 'https://example.test/photo.png?signature=ref'
  const generated = cdn + 'generated-A_2?signature=new%2F+%3D&expires=2'
  await trajectory('edit', [
    { text: `<RichMediaCard><uri>${remote}</uri><uri>${generated}</uri></RichMediaCard>` },
  ])
  const loopback = globalThis.fetch
  const download = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected download'))
    .mockResolvedValueOnce(new Response(new Uint8Array(output)))
    .mockResolvedValueOnce(new Response(new Uint8Array(input)))
  vi.stubGlobal('fetch', download)
  __setCliProcessImplForTests({ useAcp: false })
  const ok = { ok: true, events: [], exitCode: 0, errorText: '', durationMs: 1 }
  const upstream = vi.mocked(runCliStreamTurn)
    .mockResolvedValueOnce({ ...ok, text: '黑色' })
    .mockResolvedValueOnce({
      ...ok, sessionId: 'edit', text: `已重绘\n${remote}\n[参考图](${external})\n${copy}\n<uri>${generated}</uri>`,
    })
  const shim = createDoubaoShim({
    modelsProvider: () => [], resolveCredentials: () => ({ ok: false, header: '', pairs: new Map() }),
  })
  try {
    const endpoint = await shim.baseUrl() + '/v1/chat/completions'
    const post = (model: string, stream: boolean, content: unknown[]) => loopback(endpoint, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream, messages: [{ role: 'user', content }] }),
    })
    const read = await post('9', false, [{ type: 'text', text: '什么颜色？' }, inline])
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ choices: [{ message: { content: '黑色' } }] })
    // setup-env.ts owns both directories and removes them with the isolated home.
    const uploads = join(homedir(), 'uploads')
    const staged = join(uploads, (await readdir(uploads))[0]!)
    expect(await readFile(staged)).toEqual(input)
    expect(upstream.mock.calls[0]![0].prompt).toContain('Read')
    expect(upstream.mock.calls[0]![0].prompt).toContain(staged)

    const edit = await post('image-gen', true, [
      { type: 'text', text: '改成白色' }, inline, { type: 'image_url', image_url: { url: remote } },
      { type: 'image_url', image_url: { url: external } },
    ])
    const wire = await edit.text()
    expect(edit.status).toBe(200)
    expect(wire).toContain('data: [DONE]')
    expect(wire).not.toContain('signature=')
    const prompt = upstream.mock.calls[1]![0].prompt
    expect(prompt).toContain('image_edit')
    expect(prompt).toContain(staged)
    expect(prompt).toContain(remote)
    expect(prompt).toContain(external)
    for (const [turn] of upstream.mock.calls) expect(turn.prompt).not.toContain('base64,')
    expect(download.mock.calls.map(([url]) => url)).toEqual([generated, copy])
    const dir = join(homedir(), '.dsh', 'doubao-images')
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    const file = join(dir, files[0]!)
    expect(await readFile(file)).toEqual(output)
    const content = wire.split('\n').filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6)).choices[0]?.delta.content).join('')
    expect(content).toBe(`已重绘\n\n![豆包生图 1](${file.replace(/\\/g, '/')})`)
  } finally {
    await shim.close()
  }
})
