/** Bounded transfers and storage for Doubao outputs. Never sweep or replace a workspace file. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, open, opendir, unlink } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { DoubaoArtifactKind } from './doubao-artifacts.ts'

const TTL_MS = 14 * 24 * 60 * 60 * 1000
const SWEEP_INTERVAL_MS = 60 * 60 * 1000
const SAMPLE_BYTES = 64 * 1024
const extensions: Record<DoubaoArtifactKind, readonly string[]> = {
  image: ['png', 'jpg', 'webp', 'gif', 'avif'],
  video: ['mp4', 'mov', 'webm'],
  audio: ['mp3', 'wav', 'm4a', 'ogg', 'flac'],
  document: ['pdf', 'docx', 'pptx', 'xlsx'],
  web: ['html', 'svg'],
}

export interface MediaDraft {
  path: string
  bytes: number
  sha256: string
  sample: Buffer
}

/** Some fetch implementations ignore AbortSignal until after headers arrive. */
export async function fetchMediaResponse(doFetch: typeof fetch, url: string, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted()
  // The CLI short links redirect and reject HEAD. A late response still needs closing.
  const request = doFetch(url, { method: 'GET', redirect: 'follow', signal }).then(res => {
    if (signal.aborted) void res.body?.cancel().catch(() => {})
    return res
  })
  const interrupted = Promise.withResolvers<never>()
  const abort = () => interrupted.reject(signal.reason)
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([request, interrupted.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Apply the same transfer checks whether the sink is a staged file or a CLI image buffer. */
export async function readMediaBody<T>(
  response: Response, signal: AbortSignal, maxBytes: number,
  consume: (chunks: AsyncIterable<Uint8Array>) => Promise<T>, budget?: { remaining: number },
): Promise<T | undefined> {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  let finished = false
  const cancel = () => {
    // A stalled source may never resolve cancel(). Do not hold up the next candidate.
    if (!finished) void reader.cancel().catch(() => {})
    finished = true
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const declared = response.headers.get('content-length')
    const limit = Math.min(maxBytes, budget?.remaining ?? maxBytes)
    if (!response.ok || response.status === 206 || response.headers.has('content-range') ||
        (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit))) return undefined

    async function* chunks() {
      let size = 0
      while (true) {
        signal.throwIfAborted()
        const { value, done } = await reader!.read()
        signal.throwIfAborted()
        if (done) break
        size += value.byteLength
        if (budget) budget.remaining -= value.byteLength
        if (size > limit) throw new Error('Media byte limit exceeded')
        if (value.byteLength) yield value
      }
      finished = true
      // Fetch decodes compressed bodies, but Content-Length describes the wire bytes.
      const encoding = response.headers.get('content-encoding')?.toLowerCase()
      if (!size || (declared !== null && (!encoding || encoding === 'identity') && size !== Number(declared))) {
        throw new Error('Incomplete media response')
      }
    }
    return await consume(chunks())
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function ensureDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // lstat rejects symlinks and Windows junctions, including a redirected kind directory.
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a media directory')
}

function tempPath(dir: string): string {
  return join(dir, `.doubao-${randomUUID()}.part`)
}

export async function discardMedia(draft: Pick<MediaDraft, 'path'>): Promise<void> {
  await unlink(draft.path).catch(() => {})
}

/** Backpressure the source. Only a small signature sample stays in memory, even for video. */
export async function stageMedia(
  root: string,
  chunks: AsyncIterable<Uint8Array> | readonly Uint8Array[],
  signal?: AbortSignal,
): Promise<MediaDraft> {
  signal?.throwIfAborted()
  await ensureDirectory(root)
  const path = tempPath(root)
  const file = await open(path, 'wx+', 0o600)
  try {
    try {
      const hash = createHash('sha256')
      let bytes = 0
      for await (const chunk of chunks) {
        signal?.throwIfAborted()
        await file.writeFile(chunk, { signal })
        hash.update(chunk)
        bytes += chunk.byteLength
      }
      signal?.throwIfAborted()
      const head = Buffer.alloc(Math.min(bytes, SAMPLE_BYTES))
      await file.read(head, 0, head.length, 0)
      // In large Office archives the first ZIP member can be a picture. Also inspect
      // the central directory at the end, without inflating any untrusted entries.
      if (bytes > head.length && head.readUInt32LE(0) === 0x04034b50) {
        const tail = Buffer.alloc(Math.min(bytes - head.length, SAMPLE_BYTES))
        await file.read(tail, 0, tail.length, bytes - tail.length)
        return { path, bytes, sha256: hash.digest('hex'), sample: Buffer.concat([head, tail]) }
      }
      return { path, bytes, sha256: hash.digest('hex'), sample: head }
    } finally {
      await file.close()
    }
  } catch (error) {
    await discardMedia({ path })
    throw error
  }
}

/** A name (even a hash prefix) is not proof of identity. Never follow a file link. */
async function matches(path: string, draft: MediaDraft, renew: boolean, signal?: AbortSignal): Promise<boolean> {
  const info = await lstat(path)
  if (!info.isFile() || info.size !== draft.bytes) return false
  const stale = renew && info.nlink === 1 && Date.now() - info.mtimeMs >= SWEEP_INTERVAL_MS
  const noFollow = constants.O_NOFOLLOW ?? 0
  // Windows requires write access for FileHandle.utimes. Request it only for
  // stale cache entries, never workspace files. Read-only hits are still usable.
  const readOnly = () => open(path, constants.O_RDONLY | noFollow)
  const file = stale && process.platform === 'win32'
    ? await open(path, constants.O_RDWR | noFollow).catch(readOnly)
    : await readOnly()
  try {
    const current = await file.stat()
    if (current.ino !== info.ino || current.dev !== info.dev || current.size !== draft.bytes) return false
    const hash = createHash('sha256')
    const stream = file.createReadStream({ autoClose: false, end: draft.bytes - 1, signal })
    for await (const chunk of stream) hash.update(chunk)
    if (hash.digest('hex') !== draft.sha256) return false
    signal?.throwIfAborted()
    if (stale && current.nlink === 1 && Date.now() - current.mtimeMs >= SWEEP_INTERVAL_MS) {
      // Renewal is best-effort; failing to touch a verified file is not a cache miss.
      await file.utimes(current.atime, new Date()).catch(() => {})
    }
    return true
  } finally {
    await file.close()
  }
}

/** A hard link publishes the complete, closed temporary file atomically, without overwrite. */
async function publish(
  dir: string, source: string, draft: MediaDraft, prefix: string, ext: string, signal?: AbortSignal,
): Promise<string> {
  for (const hash of [draft.sha256.slice(0, 24), draft.sha256]) {
    const path = join(dir, `${prefix}${hash}.${ext}`)
    signal?.throwIfAborted()
    try {
      await link(source, path)
      return path
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      if (await matches(path, draft, prefix === '', signal)) return path
    }
  }
  throw new Error('Media destination conflict')
}

export async function publishMedia(
  root: string, draft: MediaDraft, kind: DoubaoArtifactKind, ext: string, targetDir?: string, signal?: AbortSignal,
): Promise<string> {
  if (!extensions[kind].includes(ext)) throw new Error('Invalid media extension')
  const dir = join(root, kind)
  await ensureDirectory(dir)
  const stored = await publish(dir, draft.path, draft, '', ext, signal)
  if (!targetDir?.trim()) return stored
  try {
    signal?.throwIfAborted()
    await ensureDirectory(targetDir)
    // Copy, not a link to the cache: editing a delivered file must not mutate the cache.
    const copy = tempPath(targetDir)
    await copyFile(draft.path, copy, constants.COPYFILE_EXCL)
    try {
      return await publish(targetDir, copy, draft, `doubao-${kind}-`, ext, signal)
    } finally {
      await discardMedia({ path: copy })
    }
  } catch {
    signal?.throwIfAborted()
    return stored
  }
}

async function sweep(root: string, now: number, active: ReadonlySet<string>, targetDir?: string): Promise<void> {
  if (!(await lstat(root)).isDirectory()) return
  for (const kind of ['', ...Object.keys(extensions)] as ('' | DoubaoArtifactKind)[]) {
    const dir = join(root, kind)
    if (targetDir && relative(dir, targetDir) === '') continue
    try {
      if (!(await lstat(dir)).isDirectory()) continue
      for await (const entry of await opendir(dir)) {
        if (!entry.isFile()) continue
        if (kind === '') {
          if (!/^\.doubao-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/.test(entry.name)) continue
        } else {
          const match = /^([0-9a-f]{24}|[0-9a-f]{64})\.([a-z0-9]+)$/.exec(entry.name)
          if (!match || !extensions[kind].includes(match[2]!) || active.has(match[1]!)) continue
        }
        try {
          const path = join(dir, entry.name)
          const info = await lstat(path)
          // A crash between link() and discardMedia() leaves two names for one inode.
          // Drop the expired draft name first; keep multiply-linked published files.
          if (info.isFile() && (kind === '' || info.nlink === 1) && now - info.mtimeMs > TTL_MS) await unlink(path)
        } catch { /* Busy or concurrently removed. */ }
      }
    } catch { /* Missing or unreadable category. */ }
  }
}

// Join concurrent sweeps before publishing; an unrelated root must never suppress cleanup.
const sweeps = new Map<string, { at: number; done: Promise<void> }>()
export async function sweepMedia(root: string, active: ReadonlySet<string>, targetDir?: string): Promise<void> {
  const key = resolve(root)
  const now = Date.now()
  const last = sweeps.get(key)
  if (last && now - last.at >= 0 && now - last.at < SWEEP_INTERVAL_MS) return last.done
  const done = sweep(root, now, active, targetDir).catch(() => {})
  if (sweeps.size >= 64) sweeps.delete(sweeps.keys().next().value!)
  sweeps.set(key, { at: now, done })
  await done
}
