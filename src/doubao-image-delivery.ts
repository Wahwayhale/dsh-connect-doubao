import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import { sniffArtifactType, type DoubaoArtifact } from './doubao-artifacts.ts'
import { ensureDirectory, fetchMediaResponse, readMediaBody } from './doubao-media-store.ts'
import type { DoubaoImage } from './doubao-types.ts'

const MAX_IMAGE_BYTES = 20 * 1024 * 1024

function imageExtension(buf: Buffer, contentType?: string): string | undefined {
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) return undefined
  // Preserve the CLI's four-byte PNG probe. A binary payload or image MIME alone
  // is not proof of an image (e.g. an audio or PDF response from a mixed turn).
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x89504e47) return 'png'
  const type = sniffArtifactType(buf, contentType)
  if (type?.kind === 'image') return type.ext
  if (type?.ext === 'svg' && (contentType === undefined || /^image\//i.test(contentType))) return 'svg'
  return undefined
}

/** A bad link or a per-link timeout is recoverable; cancelling the turn is not. */
export async function downloadImageBytes(url: string, signal?: AbortSignal): Promise<Buffer | undefined> {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(30_000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const res = await fetchMediaResponse(fetch, url, combined)
    const buf = await readMediaBody(res, combined, MAX_IMAGE_BYTES, async chunks => {
      const parts: Uint8Array[] = []
      for await (const chunk of chunks) parts.push(chunk)
      return Buffer.concat(parts)
    })
    combined.throwIfAborted()
    // Keep small inline images from URL-only chat implementations, not CDN thumbnails.
    const minBytes = /^data:image\//i.test(url) ? 1 : 10_240
    if (!buf || buf.length < minBytes || !imageExtension(buf, res.headers.get('content-type') ?? '')) return undefined
    return buf
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
}

/** Escape Markdown delimiters without changing signed query separators or existing escapes. */
function markdownSafeUrl(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return ''
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const query = q === -1 ? '' : raw.slice(q)
  return (path.replace(/~/g, '%7E') + query).replace(/\(/g, '%28').replace(/\)/g, '%29')
}

function imageLink(index: number, target: string): string {
  return `![豆包生图 ${index + 1}](${target})`
}

export function imageMarkdown(images: readonly DoubaoImage[]): string {
  return images.map((image, i) => imageLink(i, markdownSafeUrl(image.url))).join('\n\n')
}

interface SavedImage {
  path: string
  dev: bigint
  ino: bigint
}

async function removeImage({ path, dev, ino }: SavedImage): Promise<void> {
  try {
    // A later download may have stalled long enough for the user to replace this file.
    const current = await lstat(path, { bigint: true })
    if (current.isFile() && current.dev === dev && current.ino === ino) await unlink(path)
  } catch { /* Already removed or busy. */ }
}

async function saveImage(path: string, bytes: Buffer, signal?: AbortSignal): Promise<SavedImage> {
  signal?.throwIfAborted()
  // Only clean up a partial file if this call created it exclusively.
  const file = await open(path, 'wx', 0o600)
  let saved: SavedImage | undefined
  try {
    try {
      const { dev, ino } = await file.stat({ bigint: true })
      saved = { path, dev, ino }
      await file.writeFile(bytes, { signal })
    } finally {
      await file.close()
    }
    signal?.throwIfAborted()
    return saved
  } catch (error) {
    if (saved) await removeImage(saved)
    throw error
  }
}

interface ImageDeliveryOptions { signal?: AbortSignal; dir?: string }

export async function imageMarkdownLocal(images: readonly DoubaoImage[], options?: ImageDeliveryOptions): Promise<string> {
  return (await imageMarkdownLocalWithArtifacts(images, options)).markdown
}

/** Return the actual body files, once per digest, without parsing Markdown or fetching again. */
export async function imageMarkdownLocalWithArtifacts(
  images: readonly DoubaoImage[],
  { signal, dir = dshHomePath('doubao-images') }: ImageDeliveryOptions = {},
): Promise<{ markdown: string; artifacts: DoubaoArtifact[] }> {
  signal?.throwIfAborted()
  const artifacts: DoubaoArtifact[] = []
  if (images.length === 0) return { markdown: '', artifacts }
  try {
    await ensureDirectory(dir)
  } catch {
    signal?.throwIfAborted()
    return { markdown: imageMarkdown(images), artifacts }
  }

  // A URL-only entry may precede its verified copy. Null means supplied but
  // invalid: use the link rather than downloading the same candidate again.
  const verified = new Map<string, Buffer | null>()
  for (const { url, verifiedBytes } of images) {
    if (verifiedBytes !== undefined && !verified.get(url)) {
      verified.set(url, imageExtension(verifiedBytes) ? verifiedBytes : null)
    }
  }

  const batch = randomUUID()
  const saved = new Map<string, SavedImage>()
  const targets = new Map<string, string>()
  for (const [i, { url }] of images.entries()) {
    if (targets.has(url)) continue
    let target = markdownSafeUrl(url)
    try {
      signal?.throwIfAborted()
      const bytes = verified.has(url) ? verified.get(url) : await downloadImageBytes(url, signal)
      if (bytes) {
        const hash = createHash('sha256').update(bytes).digest('hex')
        let file = saved.get(hash)
        if (!file) {
          const path = join(dir, `doubao-${batch}-${i + 1}.${imageExtension(bytes)}`)
          file = await saveImage(path, bytes, signal)
          saved.set(hash, file)
          // Keep the legacy four-byte PNG probe out of the stricter artifact inventory.
          const type = sniffArtifactType(bytes)
          if (type) artifacts.push({ ...type, localPath: path, sourceUrl: url, bytes: bytes.length, sha256: hash })
        }
        target = file.path.replace(/\\/g, '/')
      }
      signal?.throwIfAborted()
    } catch {
      if (signal?.aborted) {
        await Promise.all(Array.from(saved.values(), removeImage))
        throw signal.reason
      }
      // Preserve this image's remote link and continue saving the others.
    }
    targets.set(url, target)
  }
  const markdown = images.map(({ url }, i) => imageLink(i, targets.get(url)!)).join('\n\n')
  return { markdown, artifacts }
}
