/**
 * Inbound image attachment bridge for the Doubao CLI upstream.
 *
 * WHY THIS EXISTS:
 * DSH checks `model.inputModalities` for `'image'`, and pi-ai's OpenAI
 * `openai-completions` transport then sends user/tool images to this shim as
 * `{ type: 'image_url', image_url: { url: 'data:image/...;base64,...' } }` parts.
 *
 * Official Doubao CLI (`2.42.x`) does NOT accept ACP `type: 'image'` prompt
 * blocks (`initialize` advertises `promptCapabilities: {}`, and `session/prompt`
 * rejects non-text/non-resource_link blocks; `resource_link` is restricted to
 * UTF-8 text ≤ 64 KiB). What Doubao CLI *does* support natively is its own `Read`
 * tool reading an on-disk image file and uploading it as a multimodal image
 * attachment for the model — verified live on `seed-lite-7b`, `9` and
 * `person-deepseek-v4-1-flash-261017`.
 *
 * So this module decodes base64 image blocks into files under the CLI session's
 * own working directory (`cliWorkdir()/uploads`), content-addressed by SHA-256
 * so history replays and warm/cold retries reuse the exact same path without
 * duplicating files or ever putting base64 bytes into the prompt text.
 *
 * @module dsh-connect-doubao/image-input
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cliWorkdir } from './doubao-cli-upstream.ts'
import {
  base64Bytes,
  MAX_IMAGE_INPUT_BYTES,
  MAX_NON_IMAGE_BODY_BYTES,
  REQUEST_IMAGE_BUDGETS,
} from './doubao-image-budget.ts'

export { MAX_IMAGE_INPUT_BYTES }
/** Maximum reference images accepted by upstream Seedream `image_edit`. */
export const MAX_REFERENCE_IMAGES = 10
const MAX_BASE64_CHARS = base64Bytes(MAX_IMAGE_INPUT_BYTES)
/** Keep staged attachments long enough for 7-day session resume / fallback replays. */
const IMAGE_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Only sweep our own `<sha256-24>.<ext>` filenames, never anything else. */
const STAGED_FILE_RE = /^[0-9a-f]{24}\.(?:png|jpg|webp|gif)$/i
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/x-png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Directory where inbound images are staged for Doubao CLI's `Read` tool. */
export function imageUploadDir(): string {
  const override = process.env.DSH_DOUBAO_IMAGE_DIR?.trim()
  if (override !== undefined && override !== '') return override
  return join(cliWorkdir(), 'uploads')
}

function sniffExt(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'webp'
  }
  return undefined
}

/** Inspect the same payloads for HTTP admission and staging, without decoding twice. */
interface ImagePayload {
  data: string
  encoding: 'base64' | 'utf8'
  mime: string | undefined
  bytes: number
}

type ImageInput = ImagePayload | 'oversized' | undefined

function base64Payload(raw: string, mime: string | undefined): ImageInput {
  // Avoid compacting an arbitrarily large whitespace-filled string. Even if
  // the payload fits, any excess whitespace must fit the separate JSON cap.
  if (raw.length > MAX_BASE64_CHARS + MAX_NON_IMAGE_BODY_BYTES) return 'oversized'
  const data = raw.replace(/\s+/g, '')
  // Only well-formed Base64 can trigger the single-image limit. Malformed
  // blocks stay in the JSON budget and must not discard a valid caption.
  if (data.length % 4 === 1 || (data.endsWith('=') && data.length % 4 !== 0)
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return undefined
  if (data.length > MAX_BASE64_CHARS) return 'oversized'
  const bytes = Buffer.byteLength(data, 'base64')
  if (bytes > MAX_IMAGE_INPUT_BYTES) return 'oversized'
  return { data, encoding: 'base64', mime, bytes }
}

function isImageBase64(image: ImagePayload): boolean {
  if (image.encoding !== 'base64') return false
  if (!image.mime) return true
  const mime = image.mime.trim()
  if (/^image\//i.test(mime)) return true
  // The longest signature sniffExt needs is 12 bytes (WebP), or 16 Base64 characters.
  return /^application\/octet-stream(?:\s*;|$)/i.test(mime)
    && sniffExt(Buffer.from(image.data.slice(0, 16), 'base64')) !== undefined
}

function parseDataUrl(url: string): ImageInput {
  const comma = url.indexOf(',')
  if (comma < 0) return undefined
  const header = url.slice(5, comma)
  const mime = header.split(';', 1)[0]
  const payload = url.slice(comma + 1)
  if (/(?:^|;)\s*base64\s*(?:;|$)/i.test(header)) return base64Payload(payload, mime)
  // Legacy percent-encoded data URLs: at most three characters per byte.
  if (payload.length > MAX_IMAGE_INPUT_BYTES * 3) return 'oversized'
  try {
    const data = decodeURIComponent(payload)
    if (data === '') return undefined
    const bytes = Buffer.byteLength(data)
    if (bytes > MAX_IMAGE_INPUT_BYTES) return 'oversized'
    return { data, encoding: 'utf8', mime, bytes }
  } catch {
    return undefined
  }
}

function* imageInputs(content: unknown): Generator<ImageInput> {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'image_url') {
      const raw = record.image_url
      const nested = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).url : undefined
      const url = typeof raw === 'string' ? raw : typeof nested === 'string' ? nested : record.url
      if (typeof url === 'string' && /^data:/i.test(url)) yield parseDataUrl(url)
    } else if (record.type === 'image') {
      // Anthropic source and pi-ai data blocks are also accepted directly.
      if (record.source !== null && typeof record.source === 'object') {
        const source = record.source as Record<string, unknown>
        if (typeof source.data === 'string') {
          yield base64Payload(source.data, typeof source.media_type === 'string' ? source.media_type : undefined)
        }
      }
      if (typeof record.data === 'string') {
        const mime = typeof record.mimeType === 'string' ? record.mimeType : record.mediaType
        yield base64Payload(record.data, typeof mime === 'string' ? mime : undefined)
      }
    }
  }
}

/** Check the entire transcript before deduplication, continuation or any file writes. */
export function imageRequestBudgetError(messages: unknown, bodyBytes: number): string | undefined {
  const { maxRequestImages, maxRequestImageBytes } = REQUEST_IMAGE_BUDGETS
  let count = 0
  let imageBytes = 0
  let nonImageBytes = bodyBytes
  if (Array.isArray(messages)) {
    for (const message of messages) {
      for (const image of imageInputs(message?.content)) {
        if (image === undefined) continue
        if (image === 'oversized') return `single image exceeds ${MAX_IMAGE_INPUT_BYTES} decoded bytes`
        count += 1
        if (count > maxRequestImages) return `request exceeds ${maxRequestImages} images`
        imageBytes += base64Bytes(image.bytes)
        if (imageBytes > maxRequestImageBytes) return `request images exceed ${maxRequestImageBytes} Base64 bytes`
        // Only subtract actual Base64 characters, never synthesized padding,
        // URL headers, JSON escapes, remote URLs or other block fields.
        if (isImageBase64(image)) nonImageBytes -= image.data.length
      }
    }
  }
  if (nonImageBytes > MAX_NON_IMAGE_BODY_BYTES) {
    return `request body excluding image data exceeds ${MAX_NON_IMAGE_BODY_BYTES} bytes`
  }
  return undefined
}

/** Fast predicate: does this message content carry an inline image block? (no disk I/O) */
export function hasImageBlocks(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const type = (block as Record<string, unknown>)['type']
    if (type === 'image' || type === 'image_url') return true
  }
  return false
}

let lastCleanupAt = 0

function sweepExpiredImages(dir: string, now: number, active: ReadonlySet<string>): void {
  if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return
  lastCleanupAt = now
  try {
    for (const name of readdirSync(dir)) {
      if (!STAGED_FILE_RE.test(name)) continue
      const full = join(dir, name)
      if (active.has(full)) continue
      try {
        if (now - statSync(full).mtimeMs > IMAGE_FILE_TTL_MS) unlinkSync(full)
      } catch { /* single unreadable/busy file never blocks the rest */ }
    }
  } catch { /* directory vanished or unwritable — staging still works next turn */ }
}

/**
 * Persist image blocks from a message `content` into the CLI workspace uploads
 * directory and return the local file paths (deduplicated, in order).
 *
 * Best-effort: malformed or oversized blocks are skipped rather than throwing,
 * so one bad attachment never takes down a text turn that also carried images.
 */
export function stageImageInputs(content: unknown, dir: string = imageUploadDir()): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const now = Date.now()
  for (const image of imageInputs(content)) {
    if (image === undefined || image === 'oversized') continue
    if (paths.length === 0) {
      try {
        mkdirSync(dir, { recursive: true })
      } catch {
        return []
      }
    }
    const bytes = Buffer.from(image.data, image.encoding)
    const mime = image.mime?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    const ext = sniffExt(bytes) ?? MIME_TO_EXT[mime] ?? 'png'
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 24)
    const file = join(dir, `${hash}.${ext}`)
    if (seen.has(file)) continue
    try {
      const existing = statSync(file, { throwIfNoEntry: false })
      if (!existing) {
        writeFileSync(file, bytes)
      } else if (now - existing.mtimeMs >= CLEANUP_INTERVAL_MS) {
        // Renew the TTL on replay, at most once per hour per file.
        try { utimesSync(file, existing.atime, new Date(now)) } catch { /* protected by seen during this sweep */ }
      }
      seen.add(file)
      paths.push(file)
    } catch { /* skip unwritable file */ }
  }
  if (paths.length > 0) sweepExpiredImages(dir, now, seen)
  return paths
}

/** Extract deduplicated remote http(s) image URLs from an OpenAI/Anthropic/pi-ai content field. */
export function extractRemoteImageUrls(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const urls: string[] = []
  const seen = new Set<string>()
  const push = (candidate: unknown): void => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (!/^https?:\/\/\S+$/i.test(trimmed)) return
    if (seen.has(trimmed)) return
    seen.add(trimmed)
    urls.push(trimmed)
  }
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    const type = typeof record['type'] === 'string' ? record['type'] : ''
    if (type === 'image_url') {
      const raw = record['image_url']
      if (typeof raw === 'string') push(raw)
      else if (raw !== null && typeof raw === 'object') push((raw as Record<string, unknown>)['url'])
      else push(record['url'])
      continue
    }
    if (type === 'image') {
      push(record['url'])
      const source = record['source']
      if (source !== null && typeof source === 'object') {
        push((source as Record<string, unknown>)['url'])
      }
    }
  }
  return urls
}

/**
 * Collect reference images from one message `content` for Seedream `image_edit`:
 * inline base64 images are staged to local files under `dir`, and remote
 * `http(s)` image URLs are kept verbatim. Deduplicated and capped at 10.
 */
export function collectImageReferences(content: unknown, dir: string = imageUploadDir()): string[] {
  const localPaths = stageImageInputs(content, dir)
  const remoteUrls = extractRemoteImageUrls(content)
  const combined: string[] = []
  const seen = new Set<string>()
  for (const item of [...localPaths, ...remoteUrls]) {
    if (combined.length >= MAX_REFERENCE_IMAGES) break
    if (seen.has(item)) continue
    seen.add(item)
    combined.push(item)
  }
  return combined
}

/**
 * Extract DSH `Normalized copy (read-only...): "..."` paths from a message that
 * already carries inline image blocks (and is therefore staged to `uploads/`).
 * Offloaded messages (no inline image blocks) are skipped so `read_image` can
 * still recover them on demand.
 */
export function extractAttachedReadonlyImagePaths(content: unknown): string[] {
  if (!hasImageBlocks(content) || !Array.isArray(content)) return []
  const paths: string[] = []
  const seen = new Set<string>()
  const re = /Normalized copy \(read-only[^)]*\):\s*("(?:\\.|[^"\\])+")/g
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const text = (block as { text?: unknown }).text
    if (typeof text !== 'string' || !text.includes('Normalized copy')) continue
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) {
      try {
        const parsed: unknown = JSON.parse(match[1]!)
        if (typeof parsed === 'string' && parsed.trim() !== '' && !seen.has(parsed)) {
          seen.add(parsed)
          paths.push(parsed)
        }
      } catch {
        /* ignore malformed quoted path */
      }
    }
  }
  return paths
}

/** Instruction appended to a message that carries images so Doubao CLI reads them. */
export function formatImageNote(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  const list = paths.map((p, i) => `${i + 1}. ${p}`).join('\n')
  return (
    `[本条消息附带了 ${paths.length} 张图片（已保存为本地暂存文件）。` +
    '查看画面请直接调用你（豆包 CLI）自带的 Read 工具逐个读取下列暂存文件，不要输出 doubao-tool 围栏，也不要把下列暂存路径或已附带图片传给 DSH 的 read_image。' +
    '读完后结合画面内容回答，不要在未读图的情况下猜测图片内容：\n' +
    `${list}]`
  )
}
