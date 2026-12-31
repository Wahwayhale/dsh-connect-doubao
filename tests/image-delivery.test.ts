import type { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setCliProcessImplForTests, cliChat } from '../src/doubao-cli-upstream.ts'
import { downloadImageBytes, imageMarkdown, imageMarkdownLocal } from '../src/doubao-image-delivery.ts'

const short = 'https://aka.doubaocdn.com/s/'
const png = Buffer.concat([Buffer.from('89504e47', 'hex'), Buffer.alloc(10_236, 0x41)])
const fetchImage = vi.fn<typeof fetch>()
let root: string
let dir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-image-delivery-'))
  dir = join(root, 'images')
  vi.stubEnv('DSH_DOUBAO_CLI_BIN', join(root, 'disabled.exe'))
  vi.stubEnv('DSH_DOUBAO_CLI_CWD', join(root, 'workspace'))
  vi.stubEnv('DSH_DOUBAO_CLI_AGENT_MODE_DIR', join(root, 'agent'))
  vi.stubGlobal('fetch', fetchImage.mockReset().mockRejectedValue(new Error('unexpected download')))
})

afterEach(async () => {
  __setCliProcessImplForTests(undefined)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function fakeCli(content: string, exportText = '') {
  const start = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    })
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false, session_id: 'fake-image', result: { content },
      }) + '\n')
      child.emit('close', 0)
    })
    return child
  }
  const runExport = vi.fn((_bin: string, _args: string[], _opts: unknown, done: Function) => {
    done(null, JSON.stringify([{ response: exportText }]), '')
  })
  __setCliProcessImplForTests({ spawn: start as unknown as typeof spawn, execFile: runExport as unknown as typeof execFile })
  return runExport
}

function response(bytes: Buffer, mime = 'application/octet-stream') {
  return new Response(new Uint8Array(bytes), { headers: { 'content-type': mime } })
}

function targets(markdown: string): string[] {
  return Array.from(markdown.matchAll(/!\[豆包生图 \d+\]\((.*)\)/g), m => m[1]!)
}

describe('CLI image delivery', () => {
  it('keeps one verified buffer per SHA-256, excluding reference bytes, and saves without another GET', async () => {
    const ref = join(root, 'ref.png')
    const original = Buffer.concat([png, Buffer.from('reference')])
    await writeFile(ref, original)
    const url = short + 'result'
    const runExport = fakeCli([short + 'remoteRef', short + 'localCopy', url, url + '。', short + 'mirror'].join('\n'))
    fetchImage.mockResolvedValueOnce(response(original, 'image/png'))
      .mockResolvedValueOnce(response(png)).mockResolvedValueOnce(response(png))
    const result = await cliChat('重绘', { skill: 'imageGen', referenceImages: [ref, short + 'remoteRef'] })
    expect(runExport).not.toHaveBeenCalled()
    expect(result.images).toHaveLength(1)
    expect(result.images[0]!.verifiedBytes).toEqual(png)
    expect(JSON.parse(JSON.stringify(result.images))).toEqual([{ url }])
    const markdown = await imageMarkdownLocal(result.images, { dir })
    expect(fetchImage.mock.calls.map(([u]) => u)).toEqual([short + 'localCopy', url, short + 'mirror'])
    expect(fetchImage.mock.calls[0]![1]).toMatchObject({ method: 'GET', redirect: 'follow' })
    expect(await readFile(targets(markdown)[0]!)).toEqual(png)
  })

  it('skips tiny, invalid, broken and timed-out candidates, then reuses the verified --export fallback', async () => {
    const urls = ['tiny', 'html', 'disguised', 'broken', 'timeout'].map(s => short + s)
    const fallback = short + 'export'
    const runExport = fakeCli(urls.join('\n'), `${urls[0]}\n${fallback}`)
    fetchImage.mockResolvedValueOnce(response(png.subarray(0, -1), 'image/png'))
      .mockResolvedValueOnce(response(Buffer.alloc(12_000), 'text/html'))
      .mockResolvedValueOnce(response(Buffer.from('<html>expired</html>'.repeat(600)), 'image/png'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new DOMException('expired', 'TimeoutError'))
      .mockResolvedValueOnce(response(png))
    const result = await cliChat('画图', { skill: 'imageGen' })
    expect(runExport.mock.calls.map(call => call[1])).toEqual([['--export', 'fake-image']])
    expect(result.images.map(i => i.url)).toEqual([fallback])
    const markdown = await imageMarkdownLocal(result.images, { dir })
    expect(await readFile(targets(markdown)[0]!)).toEqual(png)
    expect(fetchImage.mock.calls.map(([u]) => u)).toEqual([...urls, fallback])
  })

  it('does not try another URL, export or emit a caption after caller cancellation', async () => {
    const runExport = fakeCli(`${short}first\n${short}next`)
    const controller = new AbortController()
    const onText = vi.fn()
    const reason = new Error('turn cancelled')
    fetchImage.mockImplementationOnce(async () => {
      controller.abort(reason)
      return response(png)
    })
    await expect(cliChat('画图', { skill: 'imageGen', signal: controller.signal, callbacks: { onText } }))
      .rejects.toBe(reason)
    expect(fetchImage.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(runExport).not.toHaveBeenCalled()
    expect(onText).not.toHaveBeenCalled()
  })
})

describe('bounded image downloads', () => {
  it.each([true, false])('cancels oversized bodies early (declared: %s)', async declared => {
    const limit = 20 * 1024 * 1024
    const chunk = new Uint8Array(1024 * 1024)
    chunk.set(png)
    const cancel = vi.fn()
    let reads = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++reads > 21) controller.close()
        else controller.enqueue(chunk)
      },
      cancel,
    }, { highWaterMark: 0 })
    const res = new Response(body, { headers: { 'content-length': String(declared ? limit + 1 : 100) } })
    const bufferAll = vi.spyOn(res, 'arrayBuffer')
    fetchImage.mockResolvedValueOnce(res)
    await expect(downloadImageBytes(short + 'huge')).resolves.toBeUndefined()
    expect(bufferAll).not.toHaveBeenCalled()
    expect(reads).toBe(declared ? 0 : 21)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it.each(['caller', 'timeout'])('interrupts a stalled read on %s cancellation', async source => {
    const caller = new AbortController()
    const timeout = new AbortController()
    const reason = new Error(source)
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull() { (source === 'caller' ? caller : timeout).abort(reason) },
      cancel,
    }, { highWaterMark: 0 })
    fetchImage.mockResolvedValueOnce(new Response(body))
    const result = downloadImageBytes(short + 'stalled', caller.signal)
    if (source === 'caller') await expect(result).rejects.toBe(reason)
    else await expect(result).resolves.toBeUndefined()
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('does not lose cancellation while discarding the final non-OK body', async () => {
    const controller = new AbortController()
    const reason = new Error('gone')
    const body = new ReadableStream({ cancel() { controller.abort(reason) } })
    fetchImage.mockResolvedValueOnce(new Response(body, { status: 404 }))
    await expect(downloadImageBytes(short + 'gone', controller.signal)).rejects.toBe(reason)
  })
})

describe('local image Markdown', () => {
  it('handles URL-only producers, small inline images, repeated links and per-image failures in order', async () => {
    const tiny = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const inline = { url: 'data:image/png;base64,' + tiny.toString('base64') }
    const signed = { url: 'https://cdn.invalid/x~tplv-(a)?sig=(x)~%3D' }
    const remote = { url: short + 'only' }
    fetchImage.mockResolvedValueOnce(response(tiny, 'image/png'))
      .mockResolvedValueOnce(response(Buffer.alloc(12_000), 'text/plain'))
      .mockResolvedValueOnce(response(png))
    const md = await imageMarkdownLocal([inline, signed, remote, remote], { dir })
    const paths = targets(md)
    expect(paths).toHaveLength(4)
    expect(await readFile(paths[0]!)).toEqual(tiny)
    expect(paths[1]).toBe('https://cdn.invalid/x%7Etplv-%28a%29?sig=%28x%29~%3D')
    expect(await readFile(paths[2]!)).toEqual(png)
    expect(paths[3]).toBe(paths[2])
    expect(fetchImage).toHaveBeenCalledTimes(3)
    expect(await readdir(dir)).toHaveLength(2)
  })

  it('reuses a timed-out fallback but still downloads a different signature on the same path', async () => {
    const expired = { url: short + 'result?sig=old' }
    const fresh = { url: short + 'result?sig=new' }
    const timeout = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    fetchImage.mockImplementationOnce(async () => {
      timeout.abort()
      return response(png)
    }).mockResolvedValueOnce(response(png))

    const paths = targets(await imageMarkdownLocal([expired, fresh, expired, fresh], { dir }))
    expect(fetchImage.mock.calls.map(([url]) => url)).toEqual([expired.url, fresh.url])
    expect(paths).toEqual([expired.url, paths[1], expired.url, paths[1]])
    expect(await readFile(paths[1]!)).toEqual(png)
    expect(await readdir(dir)).toHaveLength(1)
  })

  it('uses later verified bytes for all occurrences despite invalid duplicates before and after', async () => {
    const url = short + 'cached'
    const invalid = { url, verifiedBytes: Buffer.from('oops') }
    const images = [{ url }, invalid, { url, verifiedBytes: png }, invalid]
    const paths = targets(await imageMarkdownLocal(images, { dir }))
    expect(paths).toEqual(images.map(() => paths[0]))
    expect(await readFile(paths[0]!)).toEqual(png)
    expect(fetchImage).not.toHaveBeenCalled()
    expect(await readdir(dir)).toHaveLength(1)
  })

  it('does not save or re-download an oversized supplied image for a repeated URL', async () => {
    const url = short + 'oversized'
    const verifiedBytes = Buffer.alloc(20 * 1024 * 1024 + 1)
    png.copy(verifiedBytes)
    const images = [{ url }, { url, verifiedBytes }]
    expect(await imageMarkdownLocal(images, { dir })).toBe(imageMarkdown(images))
    expect(fetchImage).not.toHaveBeenCalled()
    expect(await readdir(dir)).toEqual([])
  })

  it('keeps plain text off disk even with an image MIME type, data URL or supplied bytes', async () => {
    const text = Buffer.from('图片链接已失效。'.repeat(600))
    const images = [
      { url: short + 'error~(1)' }, { url: short + 'error~(1)' },
      { url: 'data:image/png;base64,b29wcw==' }, { url: short + 'bad', verifiedBytes: text },
    ]
    fetchImage.mockResolvedValueOnce(response(text, 'image/jpeg'))
      .mockResolvedValueOnce(response(Buffer.from('oops'), 'image/png'))
    expect(await imageMarkdownLocal(images, { dir })).toBe(imageMarkdown(images))
    expect(fetchImage).toHaveBeenCalledTimes(2)
    expect(await readdir(dir)).toEqual([])
  })

  it('falls back once on a failed write and still saves the next URL', async () => {
    const failed = { url: short + 'lost~(1)' }
    fetchImage.mockImplementationOnce(async () => { await rmdir(dir); return response(png) })
      .mockImplementationOnce(async () => { await mkdir(dir); return response(png) })
    const md = await imageMarkdownLocal([failed, failed, { url: short + 'next' }], { dir })
    expect(md.startsWith(imageMarkdown([failed, failed]))).toBe(true)
    expect(await readFile(targets(md)[2]!)).toEqual(png)
    expect(fetchImage).toHaveBeenCalledTimes(2)
  })

  it('removes only files created by the cancelled batch', async () => {
    const controller = new AbortController()
    await mkdir(dir)
    await writeFile(join(dir, 'other.png'), png)
    const reason = new Error('disconnected')
    let filesBeforeAbort: string[] = []
    fetchImage.mockImplementationOnce(async () => {
      filesBeforeAbort = await readdir(dir)
      controller.abort(reason)
      return new Response(null, { status: 404 })
    })
    const saved = { url: short + 'saved', verifiedBytes: png }
    const images = [saved, saved, { url: short + 'cancelled' }, { url: short + 'next' }]
    await expect(imageMarkdownLocal(images, { dir, signal: controller.signal })).rejects.toBe(reason)
    expect(filesBeforeAbort).toHaveLength(2)
    expect(fetchImage.mock.calls.map(([url]) => url)).toEqual([short + 'cancelled'])
    expect(await readdir(dir)).toEqual(['other.png'])
  })

  it('falls back to the escaped URL without retrying the download if the destination is unavailable', async () => {
    const images = [{ url: short + 'failed~(1)', verifiedBytes: png }]
    await writeFile(dir, 'not a directory')
    expect(await imageMarkdownLocal(images, { dir })).toBe(imageMarkdown(images))
    expect(await imageMarkdownLocal([], { dir })).toBe('')
    expect(fetchImage).not.toHaveBeenCalled()
  })

  it('never overwrites another turn that saves in the same second', async () => {
    const images = [{ url: short + 'same', verifiedBytes: png }]
    const results = await Promise.all([imageMarkdownLocal(images, { dir }), imageMarkdownLocal(images, { dir })])
    expect(results[0]).not.toBe(results[1])
    expect(await readdir(dir)).toHaveLength(2)
    expect(fetchImage).not.toHaveBeenCalled()
  })

  it('propagates cancellation before disk I/O and during a URL-only download instead of rendering a fallback', async () => {
    const controller = new AbortController()
    const images = [{ url: short + 'first' }, { url: short + 'next', verifiedBytes: png }]
    await expect(imageMarkdownLocal(images, { dir, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    expect(await readdir(root)).toEqual([])
    const reason = new Error('disconnected')
    fetchImage.mockImplementationOnce(async () => {
      controller.abort(reason)
      throw new Error('download failed')
    })
    await expect(imageMarkdownLocal(images, { dir, signal: controller.signal })).rejects.toBe(reason)
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(await readdir(dir)).toEqual([])
  })
})
