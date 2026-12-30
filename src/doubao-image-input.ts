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
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cliWorkdir } from './doubao-cli-upstream.ts'

/** Per-image decoded byte ceiling (matches adapter's maxRequestImageBytes budget). */
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024
/** Maximum reference images accepted by upstream Seedream `image_edit`. */
export const MAX_REFERENCE_IMAGES = 10
/** Rough base64 length guard before allocating a Buffer (~4/3 expansion + slack). */
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_INPUT_BYTES / 3) * 4 + 4096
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

interface DecodedImage {
  bytes: Buffer
  ext: string
}

function decodeBase64Payload(rawData: string, mimeType: string | undefined): DecodedImage | undefined {
  const clean = rawData.replace(/\s+/g, '')
  if (clean === '' || clean.length > MAX_BASE64_CHARS) return undefined
  // Reject strings that are obviously not base64 (avoids Buffer.from silently dropping everything).
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return undefined
  const bytes = Buffer.from(clean, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_INPUT_BYTES) return undefined
  const mime = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const ext = sniffExt(bytes) ?? MIME_TO_EXT[mime] ?? 'png'
  return { bytes, ext }
}

function parseDataUrl(url: string): DecodedImage | undefined {
  const match = /^data:([^,]*),([\s\S]*)$/i.exec(url)
  if (match === null) return undefined
  const header = match[1] ?? ''
  const payload = match[2] ?? ''
  const params = header.split(';').map((p) => p.trim().toLowerCase())
  const mime = params[0] ?? ''
  if (params.includes('base64')) return decodeBase64Payload(payload, mime)
  try {
    return decodeBase64Payload(Buffer.from(decodeURIComponent(payload), 'utf8').toString('base64'), mime)
  } catch {
    return undefined
  }
}

/** Pull all decodable image payloads out of one OpenAI/Anthropic/pi-ai content field. */
function decodeImagesFromContent(content: unknown): DecodedImage[] {
  if (!Array.isArray(content)) return []
  const out: DecodedImage[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    const type = typeof record['type'] === 'string' ? record['type'] : ''
    if (type === 'image_url') {
      const raw = record['image_url']
      const url = typeof raw === 'string'
        ? raw
        : (raw !== null && typeof raw === 'object' && typeof (raw as Record<string, unknown>)['url'] === 'string')
          ? (raw as Record<string, unknown>)['url'] as string
          : typeof record['url'] === 'string' ? record['url'] : ''
      if (url.startsWith('data:')) {
        const decoded = parseDataUrl(url)
        if (decoded !== undefined) out.push(decoded)
      }
      continue
    }
    if (type === 'image') {
      // Anthropic shape: { type: 'image', source: { type: 'base64', media_type, data } }
      const source = record['source']
      if (source !== null && typeof source === 'object') {
        const src = source as Record<string, unknown>
        if (typeof src['data'] === 'string') {
          const mime = typeof src['media_type'] === 'string' ? src['media_type'] : undefined
          const decoded = decodeBase64Payload(src['data'], mime)
          if (decoded !== undefined) out.push(decoded)
        }
      }
      // pi-ai shape: { type: 'image', data, mimeType }
      if (typeof record['data'] === 'string') {
        const mime = typeof record['mimeType'] === 'string'
          ? record['mimeType']
          : typeof record['mediaType'] === 'string' ? record['mediaType'] : undefined
        const decoded = decodeBase64Payload(record['data'], mime)
        if (decoded !== undefined) out.push(decoded)
      }
    }
  }
  return out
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

function sweepExpiredImages(dir: string, now: number): void {
  if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return
  lastCleanupAt = now
  try {
    for (const name of readdirSync(dir)) {
      if (!STAGED_FILE_RE.test(name)) continue
      const full = join(dir, name)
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
  const decoded = decodeImagesFromContent(content)
  if (decoded.length === 0) return []
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return []
  }
  const paths: string[] = []
  const seen = new Set<string>()
  for (const item of decoded) {
    const hash = createHash('sha256').update(item.bytes).digest('hex').slice(0, 24)
    const file = join(dir, `${hash}.${item.ext}`)
    try {
      if (!existsSync(file)) writeFileSync(file, item.bytes)
      if (!seen.has(file)) {
        seen.add(file)
        paths.push(file)
      }
    } catch { /* skip unwritable file */ }
  }
  sweepExpiredImages(dir, Date.now())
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

/** Instruction appended to a message that carries images so Doubao CLI reads them. */
export function formatImageNote(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  const list = paths.map((p, i) => `${i + 1}. ${p}`).join('\n')
  return (
    `[用户附带了 ${paths.length} 张图片附件（已保存为本地图片文件）。` +
    '请务必先使用 Read 工具逐个读取下列图片文件查看画面内容，再结合图片内容回答；不要在未读图的情况下猜测图片内容：\n' +
    `${list}]`
  )
}
