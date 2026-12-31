import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadAndPersistArtifacts, persistArtifactBytes, sniffArtifactType } from '../src/doubao-artifacts.ts'
import { downloadImageBytes, imageMarkdownLocal, imageMarkdownLocalWithArtifacts } from '../src/doubao-image-delivery.ts'

const url = 'https://cdn.invalid/a'
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(5000, 1)])
const pdf = Buffer.from('%PDF-1.7\n' + 'fixture'.repeat(12))
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const key = `${hash(png).slice(0, 24)}.png`
const response = (data: Buffer, mime = 'application/octet-stream') =>
  new Response(new Uint8Array(data), { headers: { 'content-type': mime } })
const fetchImpl = vi.fn<typeof fetch>()
let home: string
let rootDir: string
let targetDir: string

beforeEach(async () => {
  home = await mkdtemp(join(resolve(tmpdir()), 'doubao-artifact-test-'))
  rootDir = join(home, 'managed')
  targetDir = join(home, 'workspace')
  vi.stubGlobal('fetch', fetchImpl.mockReset().mockRejectedValue(new Error('unexpected fetch')))
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (dirname(home) === resolve(tmpdir()) && basename(home).startsWith('doubao-artifact-test-')) {
    await rm(home, { recursive: true, force: true, maxRetries: 2 })
  }
})

describe('artifact signatures', () => {
  it('does not accept an extension, MIME, ambiguous ZIP or frame sync by itself', () => {
    for (const data of ['{"error":"expired"}', 'x'.repeat(5000), 'PK\x03\x04' + 'x'.repeat(100),
      '\xff\xff\xff\xff', 'GIF8oops', 'Please open <svg/>', '\0\0\0\x18ftypheic']) {
      expect(sniffArtifactType(Buffer.from(data, 'latin1'), 'image/png', url + '.docx')).toBeUndefined()
    }
    expect(sniffArtifactType(Buffer.alloc(5000), 'video/mp4', url + '.mp4')).toBeUndefined()
    expect(sniffArtifactType(Buffer.from('<html lang="en">expired</html>'), 'image/png', url + '.png'))
      .toEqual({ kind: 'web', ext: 'html' })
    expect(sniffArtifactType(Buffer.from('\uFEFF<?xml version="1.0"?>\n<!-- logo --> <svg/>'), 'text/html'))
      .toEqual({ kind: 'web', ext: 'svg' })
  })

  it('distinguishes shared containers and gives signatures precedence over contradictory hints', () => {
    for (const [header, kind, ext] of [
      ['RIFF0000WEBP', 'image', 'webp'], ['RIFF0000WAVE', 'audio', 'wav'],
      ['GIF89a', 'image', 'gif'], ['\xff\xfb\x90\x64', 'audio', 'mp3'], ['fLaC', 'audio', 'flac'],
      ['\0\0\0\x18ftypqt  ', 'video', 'mov'], ['\0\0\0\x18ftypM4A ', 'audio', 'm4a'],
      ['\0\0\0\x18ftypavif', 'image', 'avif'], ['PK\x03\x04' + '\0'.repeat(26) + 'word/document.xml', 'document', 'docx'],
    ] as const) {
      const data = Buffer.from(header + '\0'.repeat(64), 'latin1')
      expect(sniffArtifactType(data, 'application/pdf', url + '.jpg')).toEqual({ kind, ext })
    }
    expect(sniffArtifactType(Buffer.from('\0\0\0\x18ftypisom'), 'Audio/MP4; codecs=aac'))
      .toEqual({ kind: 'audio', ext: 'm4a' })
  })

  it('uses the ZIP central directory when an Office member lies beyond the prefix sample', async () => {
    const sheet = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(150_000),
      Buffer.from('PK\x01\x02'), Buffer.alloc(42), Buffer.from('xl/workbook.xml')])
    fetchImpl.mockResolvedValueOnce(response(sheet))
    const saved = await downloadAndPersistArtifacts([url], { rootDir, expectedKinds: ['document'] })
    expect(saved[0]).toMatchObject({ ext: 'xlsx', sha256: hash(sheet), bytes: sheet.length })
  })
})

describe('bounded candidate downloads', () => {
  it('does not buffer whole responses, counts real bytes and cancels rejected bodies without waiting', async () => {
    function makeStream(init: ResponseInit) {
      const pull = vi.fn((controller: ReadableStreamDefaultController) => controller.enqueue(png))
      const cancel = vi.fn(() => new Promise<void>(() => {}))
      const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
      const res = new Response(body, init)
      const arrayBuffer = vi.spyOn(res, 'arrayBuffer')
      fetchImpl.mockResolvedValueOnce(res)
      return { pull, cancel, arrayBuffer, body }
    }
    const error = makeStream({ status: 404 })
    const large = makeStream({ headers: { 'content-length': `${png.length + 1}` } })
    const lying = makeStream({ headers: { 'content-length': '1' } })
    const unknown = makeStream({})
    fetchImpl.mockResolvedValueOnce(response(png))
    const result = await downloadAndPersistArtifacts([url, url + 2, url + 3, url + 4, url + 5], {
      rootDir, fetchImpl, maxFileBytes: png.length,
    })
    expect(result.map(a => a.sourceUrl)).toEqual([url + 5])
    expect(error.pull).not.toHaveBeenCalled()
    expect(large.pull).not.toHaveBeenCalled()
    expect(lying.pull).toHaveBeenCalledTimes(2)
    expect(unknown.pull).toHaveBeenCalledTimes(2)
    for (const stream of [error, large, lying, unknown]) {
      expect(stream.cancel).toHaveBeenCalledOnce()
      expect(stream.arrayBuffer).not.toHaveBeenCalled()
      expect(stream.body.locked).toBe(false)
    }
    expect(await readdir(rootDir)).toEqual(['image'])
  })

  it('charges invalid, partial and duplicate bodies to the batch even when no file is delivered', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(png) },
      pull(c) { c.error(new Error('connection lost')) },
    }, { highWaterMark: 0 })
    fetchImpl.mockResolvedValueOnce(new Response(broken))
      .mockResolvedValueOnce(response(Buffer.alloc(png.length), 'image/jpeg'))
      .mockResolvedValueOnce(response(png)).mockResolvedValueOnce(response(png))
      .mockResolvedValueOnce(response(pdf))
    const saved = await downloadAndPersistArtifacts([url, url + 2, url + 3, url + 4, url + 5], {
      rootDir, maxTotalBytes: png.length * 4,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    expect(saved.map(a => a.sourceUrl)).toEqual([url + 3])
    expect(await readdir(rootDir)).toEqual(['image'])
  })

  it('enforces the remaining total mid-stream, skips over-declared candidates and stops at exhaustion', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({ pull(c) { c.enqueue(png) }, cancel }, { highWaterMark: 0 })
    fetchImpl.mockResolvedValueOnce(response(pdf))
      .mockResolvedValueOnce(new Response('over', { headers: { 'content-length': '16' } }))
      .mockResolvedValueOnce(new Response(body))
    const saved = await downloadAndPersistArtifacts([url, url + 2, url + 3, url + 4], {
      rootDir, maxTotalBytes: pdf.length + 15,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(cancel).toHaveBeenCalledOnce()
    expect(saved.map(a => a.ext)).toEqual(['pdf'])
  })

  it('preserves candidate order, excludes references, filters kinds and hashes the exact chunks written', async () => {
    const urls = Array.from({ length: 30 }, (_, i) => url + '/ref' + i)
    const chunks = new ReadableStream({ start(c) {
      c.enqueue(png.subarray(0, 3)); c.enqueue(png.subarray(3)); c.close()
    } })
    const ref = Buffer.concat([png, Buffer.from('ref')])
    fetchImpl.mockResolvedValueOnce(response(ref)).mockResolvedValueOnce(response(pdf, 'image/png'))
      .mockResolvedValueOnce(response(png.subarray(0, 4095))).mockResolvedValueOnce(new Response(chunks))
    const saved = await downloadAndPersistArtifacts([...urls, url, url, url + 2, url + 3, url + 4, url + 5], {
      rootDir, expectedKinds: ['image'], maxFiles: 1, excludeHashes: new Set([hash(ref)]), excludeUrls: new Set(urls),
    })
    expect(fetchImpl.mock.calls.map(([u]) => u)).toEqual([url, url + 2, url + 3, url + 4])
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ method: 'GET', redirect: 'follow' })
    expect(saved).toEqual([{ kind: 'image', ext: 'png', sha256: hash(png), bytes: png.length,
      sourceUrl: url + 4, localPath: join(rootDir, 'image', key) }])
    expect(await readFile(saved[0]!.localPath)).toEqual(png)
  })

  it('caps attempts separately from accepted files and refuses incomplete responses', async () => {
    fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(png), { status: 206 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(png), { headers: { 'content-length': '5555' } }))
    const urls = Array.from({ length: 40 }, (_, i) => url + i)
    expect(await downloadAndPersistArtifacts(urls, { rootDir })).toEqual([])
    expect(fetchImpl).toHaveBeenCalledTimes(24)
    expect(await readdir(rootDir)).toEqual([])
  })

  it('rejects partial bodies and inconsistent identity lengths but allows decoded bodies in both paths', async () => {
    const image = Buffer.concat([png, png, png])
    for (const init of [
      { status: 206 }, { headers: { 'content-range': 'bytes 0-15023/30000' } },
      { headers: { 'content-length': '1' } },
      { headers: { 'content-length': '20000', 'content-encoding': 'identity' } },
      { headers: { 'content-length': '1', 'content-encoding': 'gzip' } },
    ] satisfies ResponseInit[]) {
      fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(image), init))
        .mockResolvedValueOnce(new Response(new Uint8Array(image), init))
    }
    const urls = [1, 2, 3, 4, 5].map(i => url + i)
    for (const u of urls) {
      const saved = await downloadAndPersistArtifacts([u], { rootDir })
      const bytes = await downloadImageBytes(u)
      expect(saved.length, u).toBe(u === url + 5 ? 1 : 0)
      expect(bytes?.length, u).toBe(u === url + 5 ? image.length : undefined)
    }
  })

  it('does not start a request with a zero batch budget', async () => {
    fetchImpl.mockResolvedValueOnce(response(pdf))
    expect(await downloadAndPersistArtifacts([url], { rootDir, totalTimeoutMs: 0 })).toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await readdir(home)).toEqual([])
  })
})

describe('abort and timeout boundaries', () => {
  it('propagates the original cancellation without touching disk or requesting another URL', async () => {
    const reason = new Error('turn cancelled')
    await expect(downloadAndPersistArtifacts([url], { signal: AbortSignal.abort(reason), rootDir })).rejects.toBe(reason)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await readdir(home)).toEqual([])
    const caller = new AbortController()
    const cancel = vi.fn()
    const body = new ReadableStream({ start(c) { c.enqueue(pdf) }, pull() { caller.abort(reason) }, cancel }, { highWaterMark: 0 })
    fetchImpl.mockResolvedValueOnce(response(png)).mockResolvedValueOnce(new Response(body))
    await expect(downloadAndPersistArtifacts([url, url + 2, url + 3], { rootDir, targetDir, signal: caller.signal }))
      .rejects.toBe(reason)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(await readdir(home)).toEqual(['managed'])
    expect(await readdir(rootDir)).toEqual([])
  })

  it('recovers from a per-link timeout during a stalled read', async () => {
    const links: AbortController[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const timer = new AbortController()
      if (ms === 10_000) links.push(timer)
      return timer.signal
    })
    const reading = Promise.withResolvers<void>()
    const stalled = new Promise<void>(() => {})
    const cancel = vi.fn(() => stalled)
    const body = new ReadableStream({
      start(c) { c.enqueue(png) },
      pull() { reading.resolve(); return stalled },
      cancel,
    }, { highWaterMark: 0 })
    fetchImpl.mockResolvedValueOnce(new Response(body)).mockResolvedValueOnce(response(pdf))
    const pending = downloadAndPersistArtifacts([url, url + 2], {
      rootDir, timeoutMs: 10_000, maxTotalBytes: png.length + pdf.length,
    })
    await reading.promise // The first chunk is on disk and the second read is still pending.
    expect(body.locked).toBe(true)
    expect(fetchImpl).toHaveBeenCalledOnce()
    links[0]!.abort()
    const saved = await pending
    expect(links.map(link => link.signal.aborted)).toEqual([true, false])
    expect(fetchImpl.mock.calls.map(([u]) => u)).toEqual([url, url + 2])
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(saved.map(a => a.sourceUrl)).toEqual([url + 2])
    expect(await readFile(saved[0]!.localPath)).toEqual(pdf)
    expect(await readdir(rootDir)).toEqual(['document'])
  })

  it('stops a fetch that ignores the batch deadline and cancels its late response', async () => {
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const late = Promise.withResolvers<Response>()
    fetchImpl.mockReturnValueOnce(late.promise)
    const pending = downloadAndPersistArtifacts([url, url + 2], { rootDir })
    expect(fetchImpl).toHaveBeenCalledOnce()
    deadline.abort()
    expect(await pending).toEqual([])
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    const cancel = vi.fn()
    late.resolve(new Response(new ReadableStream({ cancel })))
    await late.promise
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('keeps already completed candidates on a batch timeout, not a partial file or subsequent URL', async () => {
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const cancel = vi.fn()
    const body = new ReadableStream({ start(c) { c.enqueue(png) }, pull() { deadline.abort() }, cancel }, { highWaterMark: 0 })
    fetchImpl.mockResolvedValueOnce(response(pdf)).mockResolvedValueOnce(new Response(body))
    const saved = await downloadAndPersistArtifacts([url, url + 2, url + 3], { rootDir })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(saved.map(a => a.sourceUrl)).toEqual([url])
    expect(await readFile(saved[0]!.localPath)).toEqual(pdf)
    expect(await readdir(rootDir)).toEqual(['document'])
  })
})

describe('reuse of verified images', () => {
  it('persists inline signatures without a GET, applying byte and kind limits even to supplied bytes', async () => {
    const tiny = png.subarray(0, 64)
    const options = { rootDir, sourceUrl: url, maxFileBytes: tiny.length }
    expect(await persistArtifactBytes(tiny, { ...options, expectedKinds: ['audio'] })).toBeUndefined()
    expect(await persistArtifactBytes(png, options)).toBeUndefined()
    expect(await persistArtifactBytes(tiny, options)).toMatchObject({
      kind: 'image', ext: 'png', sourceUrl: url, bytes: tiny.length, sha256: hash(tiny),
    })
    expect(await readdir(rootDir)).toEqual(['image'])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('keeps the image format, reuses mirrored bytes in a turn and rejects non-image binary data', async () => {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1])
    const images = [{ url, verifiedBytes: jpg }, { url: url + 2, verifiedBytes: Buffer.from(jpg) },
      { url: url + 3, verifiedBytes: Buffer.concat([pdf, Buffer.alloc(512)]) }]
    const markdown = await imageMarkdownLocal(images, { dir: targetDir })
    const files = await readdir(targetDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/\.jpg$/)
    expect(markdown.split(files[0]!)).toHaveLength(3)
    expect(markdown).toContain(`(${url}3)`)
    expect(await readFile(join(targetDir, files[0]!))).toEqual(jpg)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('managed storage and body file reuse', () => {
  it('sweeps expired drafts and managed files per root, renewing an active hit without touching user files', async () => {
    const old = new Date(Date.now() - 15 * 86400_000)
    for (const root of [rootDir, join(home, 'second')]) {
      const dir = join(root, 'image')
      await mkdir(dir, { recursive: true })
      const active = join(dir, key)
      const abandoned = join(root, '.doubao-87654321-abcd-4321-8abc-123456789abc.part')
      const orphan = join(dir, 'a'.repeat(64) + '.png')
      const unrelated = join(root, '.doubao-' + 'a'.repeat(36) + '.part')
      const user = join(dir, 'notes.png')
      const linked = join(dir, 'b'.repeat(24) + '.png')
      for (const path of [active, abandoned, unrelated, user]) {
        await writeFile(path, png)
        await utimes(path, old, old)
      }
      await link(abandoned, orphan)
      await link(user, linked)
      expect(await persistArtifactBytes(png, { rootDir: root })).toMatchObject({ localPath: active })
      expect((await stat(active)).mtimeMs).toBeGreaterThan(old.getTime())
      expect(await readdir(root)).toEqual([basename(unrelated), 'image'])
      expect((await readdir(dir)).sort()).toEqual([key, basename(linked), basename(user)].sort())
    }
  })

  it('reuses cache and workspace copies, but never overwrites a same-size edit or links it to the cache', async () => {
    const opts = { rootDir, targetDir }
    const first = await persistArtifactBytes(png, opts)
    const dest = first!.localPath
    expect(dirname(dest)).toBe(targetDir)
    expect(await persistArtifactBytes(png, opts)).toEqual(first)
    const edited = Buffer.alloc(png.length, 42)
    await writeFile(dest, edited)
    const second = await persistArtifactBytes(png, opts)
    expect(second!.localPath).toBe(join(targetDir, 'doubao-image-' + hash(png) + '.png'))
    expect(await persistArtifactBytes(png, opts)).toEqual(second)
    expect(await readFile(dest)).toEqual(edited)
    expect(await readFile(join(rootDir, 'image', key))).toEqual(png)
    expect(await readFile(second!.localPath)).toEqual(png)
    expect(await readdir(targetDir)).toHaveLength(2)
    expect(await readdir(rootDir)).toEqual(['image'])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns the deduplicated files already saved for Markdown, excluding failed links', async () => {
    const data = Buffer.concat([png, png, png])
    fetchImpl.mockResolvedValueOnce(response(data)).mockResolvedValueOnce(new Response(null, { status: 404 }))
    const { markdown, artifacts } = await imageMarkdownLocalWithArtifacts([
      { url }, { url: url + 2, verifiedBytes: data }, { url }, { url: url + 3 },
    ], { dir: targetDir })
    expect(artifacts).toHaveLength(1)
    const file = artifacts[0]!.localPath
    expect(artifacts[0]).toMatchObject({ kind: 'image', ext: 'png', sourceUrl: url, sha256: hash(data), bytes: data.length })
    expect(markdown.split(basename(file))).toHaveLength(4)
    expect(markdown).toContain('(' + url + '3)')
    expect(await readFile(file)).toEqual(data)
    expect(await readdir(targetDir)).toEqual([basename(file)])
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('does not unlink a replacement at the same path on caller cancellation', async () => {
    const caller = new AbortController()
    const reason = new Error('cancel')
    let replaced = ''
    fetchImpl.mockImplementationOnce(async () => {
      replaced = join(targetDir, (await readdir(targetDir))[0]!)
      await rename(replaced, join(home, 'moved.png'))
      await writeFile(replaced, 'replacement')
      caller.abort(reason)
      return new Response(null, { status: 404 })
    })
    await expect(imageMarkdownLocal([{ url, verifiedBytes: png }, { url: url + 2 }], {
      dir: targetDir, signal: caller.signal,
    })).rejects.toBe(reason)
    expect(await readFile(replaced, 'utf8')).toBe('replacement')
  })
})
