/**
 * Universal multi-modal artifact harvester for Doubao CLI upstream turns.
 *
 * Generalizes the Seedream image extractor to handle ALL upstream rich outputs:
 *   - Image: PNG / JPG / WebP / GIF (Seedream, Creative Design, MediaKit Image)
 *   - Video: MP4 / WebM / MOV (Seedance 2.5, Creative Video, MediaKit Video)
 *   - Audio: MP3 / WAV / M4A / OGG (SeedMusic 1.0)
 *   - Document: PPTX / DOCX / PDF / XLSX (Office skills)
 *   - Web: HTML / SVG (doubao-visualization, HTML skill)
 *
 * Extracts `<uri>` short links from local `trajectory.jsonl` + stream-json
 * events + reply text, downloads via GET (aka.doubaocdn.com rejects HEAD),
 * sniffs binary magic headers, deduplicates by SHA-256, and stores into
 * `~/.dsh/doubao-artifacts/<kind>/` with automatic 14-day TTL cleanup.
 *
 * @module dsh-connect-doubao/artifacts
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'

export type DoubaoArtifactKind = 'image' | 'video' | 'audio' | 'document' | 'web'

export interface DoubaoArtifact {
  kind: DoubaoArtifactKind
  ext: string
  localPath: string
  sourceUrl?: string
  bytes: number
  sha256: string
}

const ARTIFACT_TTL_MS = 14 * 24 * 60 * 60 * 1000
const CLEANUP_GAP_MS = 60 * 60 * 1000
const MAX_ARTIFACT_BYTES = 120 * 1024 * 1024 // 120 MiB ceiling (covers 30s HD Seedance videos)
const MANAGED_ARTIFACT_RE = /^[0-9a-f]{24}\.[a-z0-9]{2,5}$/i

let lastSweepAt = 0

/** Root directory for harvested multi-modal artifacts. */
export function artifactRootDir(): string {
  const override = process.env.DSH_DOUBAO_ARTIFACT_DIR?.trim()
  if (override !== undefined && override !== '') return override
  return join(homedir(), '.dsh', 'doubao-artifacts')
}

interface SniffedType {
  kind: DoubaoArtifactKind
  ext: string
}

const CONTENT_TYPE_MAP: Readonly<Record<string, SniffedType>> = {
  'image/png': { kind: 'image', ext: 'png' },
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'image/gif': { kind: 'image', ext: 'gif' },
  'image/svg+xml': { kind: 'web', ext: 'svg' },
  'video/mp4': { kind: 'video', ext: 'mp4' },
  'video/webm': { kind: 'video', ext: 'webm' },
  'video/quicktime': { kind: 'video', ext: 'mov' },
  'audio/mpeg': { kind: 'audio', ext: 'mp3' },
  'audio/mp3': { kind: 'audio', ext: 'mp3' },
  'audio/wav': { kind: 'audio', ext: 'wav' },
  'audio/x-wav': { kind: 'audio', ext: 'wav' },
  'audio/mp4': { kind: 'audio', ext: 'm4a' },
  'audio/ogg': { kind: 'audio', ext: 'ogg' },
  'application/pdf': { kind: 'document', ext: 'pdf' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { kind: 'document', ext: 'pptx' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { kind: 'document', ext: 'docx' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { kind: 'document', ext: 'xlsx' },
  'text/html': { kind: 'web', ext: 'html' },
}

const EXT_KIND_MAP: Readonly<Record<string, DoubaoArtifactKind>> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
  mp4: 'video', webm: 'video', mov: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio',
  pdf: 'document', pptx: 'document', docx: 'document', xlsx: 'document',
  html: 'web', htm: 'web', svg: 'web',
}

/** Sniff binary magic headers / Content-Type / URL extension to classify a downloaded buffer. */
export function sniffArtifactType(
  buf: Buffer,
  contentType = '',
  urlHint = '',
): SniffedType | undefined {
  if (buf.length < 32) return undefined
  // Images
  if (buf.length >= 8 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { kind: 'image', ext: 'png' }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: 'image', ext: 'jpg' }
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return { kind: 'image', ext: 'gif' }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { kind: 'image', ext: 'webp' }
  // Audio WAV
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') return { kind: 'audio', ext: 'wav' }
  // Audio MP3 (ID3 or MPEG frame sync)
  if (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) return { kind: 'audio', ext: 'mp3' }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return { kind: 'audio', ext: 'ogg' }
  // Video MP4 / M4A (`ftyp`)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').trim()
    if (brand.startsWith('M4A') || contentType.toLowerCase().startsWith('audio/')) return { kind: 'audio', ext: 'm4a' }
    return { kind: 'video', ext: 'mp4' }
  }
  // Video WebM (EBML)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { kind: 'video', ext: 'webm' }
  // PDF
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') return { kind: 'document', ext: 'pdf' }

  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (CONTENT_TYPE_MAP[mime] !== undefined) return CONTENT_TYPE_MAP[mime]

  // ZIP-based Office OpenXML (PPTX / DOCX / XLSX)
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const ext = extname(urlHint.split('?', 1)[0] ?? '').replace(/^\./, '').toLowerCase()
    if (ext === 'pptx' || ext === 'docx' || ext === 'xlsx') return { kind: 'document', ext }
    const probe = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1')
    if (probe.includes('ppt/')) return { kind: 'document', ext: 'pptx' }
    if (probe.includes('word/')) return { kind: 'document', ext: 'docx' }
    if (probe.includes('xl/')) return { kind: 'document', ext: 'xlsx' }
  }

  // HTML / SVG text detection
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart().toLowerCase()
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return { kind: 'web', ext: 'html' }
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return { kind: 'web', ext: 'svg' }

  const urlExt = extname(urlHint.split('?', 1)[0] ?? '').replace(/^\./, '').toLowerCase()
  if (EXT_KIND_MAP[urlExt] !== undefined) {
    return { kind: EXT_KIND_MAP[urlExt]!, ext: urlExt === 'jpeg' ? 'jpg' : urlExt }
  }
  return undefined
}

/** Extract candidate Doubao CDN / media / document URLs from reply text and event payloads. */
export function extractArtifactUrls(text: string, events: readonly unknown[] = []): string[] {
  const seen = new Set<string>()
  const shortLinks: string[] = []
  const directLinks: string[] = []

  const consider = (raw: string): void => {
    if (seen.size >= 40) return
    const u = raw.replace(/\\\//g, '/').replace(/[，。；、,;!.]+$/, '')
    if (seen.has(u)) return
    if (/\/avatar[s]?[/_-]|user-avatar|profile_photo/i.test(u) && !/rc_gen/i.test(u)) return
    if (/^https?:\/\/aka\.doubaocdn\.com\/s\/[A-Za-z0-9]+/i.test(u)) {
      seen.add(u)
      shortLinks.push(u)
      return
    }
    const isDoubaoHost = /byteimg\.com|imagex|doubaocdn|bytecdn|volces\.com|tos-cn|bytedance|larkoffice|feishu/i.test(u)
    const hasArtifactHint = /\.(?:png|jpe?g|webp|gif|mp4|webm|mov|mp3|wav|m4a|ogg|pdf|pptx|docx|xlsx|html|svg)(?:$|[?#])/i.test(u)
      || /rc_gen|video|audio|music|seedance|seedmusic|mediakit|tplv|tos-cn|download/i.test(u)
    if (isDoubaoHost && hasArtifactHint) {
      seen.add(u)
      directLinks.push(u)
    }
  }

  for (const m of text.match(/https?:\/\/[^\s"'<>\\)\]）】]+/g) ?? []) consider(m)

  const visit = (val: unknown, depth: number): void => {
    if (seen.size >= 40 || depth > 10 || val === null || val === undefined) return
    if (typeof val === 'string') {
      for (const m of val.replace(/\\\//g, '/').match(/https?:\/\/[^\s"'<>\\)\]）】]+/g) ?? []) consider(m)
      return
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item, depth + 1)
      return
    }
    if (typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) visit(v, depth + 1)
    }
  }
  for (const ev of events) visit(ev, 0)

  return [...shortLinks, ...directLinks]
}

function sweepExpiredArtifacts(root: string, now: number): void {
  if (now - lastSweepAt < CLEANUP_GAP_MS) return
  lastSweepAt = now
  const subdirs: DoubaoArtifactKind[] = ['image', 'video', 'audio', 'document', 'web']
  for (const sub of subdirs) {
    const dir = join(root, sub)
    if (!existsSync(dir)) continue
    try {
      for (const name of readdirSync(dir)) {
        if (!MANAGED_ARTIFACT_RE.test(name)) continue
        const full = join(dir, name)
        try {
          if (now - statSync(full).mtimeMs > ARTIFACT_TTL_MS) unlinkSync(full)
        } catch { /* single file failure never stops sweep */ }
      }
    } catch { /* ignore unreadable dir */ }
  }
}

/**
 * Download, verify, deduplicate, and persist upstream artifact URLs to disk.
 * Optionally copies harvested files into `targetDir` (e.g. user workspace).
 */
export async function downloadAndPersistArtifacts(
  urls: readonly string[],
  options: {
    expectedKinds?: readonly DoubaoArtifactKind[]
    maxFiles?: number
    targetDir?: string
    rootDir?: string
    signal?: AbortSignal
    fetchImpl?: typeof fetch
    excludeUrls?: ReadonlySet<string>
    excludeHashes?: ReadonlySet<string>
  } = {},
): Promise<DoubaoArtifact[]> {
  const root = options.rootDir ?? artifactRootDir()
  const maxFiles = Math.max(1, options.maxFiles ?? 6)
  const allowed = options.expectedKinds !== undefined ? new Set(options.expectedKinds) : undefined
  const doFetch = options.fetchImpl ?? fetch

  const out: DoubaoArtifact[] = []
  const seenHashes = new Set<string>(options.excludeHashes ?? [])
  const tried = new Set<string>(options.excludeUrls ?? [])

  for (const url of urls) {
    if (out.length >= maxFiles || tried.size >= 24) break
    if (tried.has(url)) continue
    tried.add(url)
    try {
      const timeoutSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(45_000) : undefined
      const combined = options.signal !== undefined && timeoutSignal !== undefined
        ? AbortSignal.any([options.signal, timeoutSignal])
        : (options.signal ?? timeoutSignal)
      const res = await doFetch(url, {
        method: 'GET',
        redirect: 'follow',
        ...(combined !== undefined ? { signal: combined } : {}),
      })
      if (!res.ok) continue
      const lenHeader = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(lenHeader) && lenHeader > MAX_ARTIFACT_BYTES) continue
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length === 0 || buf.length > MAX_ARTIFACT_BYTES) continue

      const sniffed = sniffArtifactType(buf, res.headers.get('content-type') ?? '', res.url || url)
      if (sniffed === undefined) continue
      if (allowed !== undefined && !allowed.has(sniffed.kind)) continue
      // Skip tiny tracking pixels / icon thumbnails for images/video.
      if ((sniffed.kind === 'image' || sniffed.kind === 'video') && buf.length < 4096) continue

      const sha256 = createHash('sha256').update(buf).digest('hex')
      if (seenHashes.has(sha256)) continue
      seenHashes.add(sha256)

      const kindDir = join(root, sniffed.kind)
      mkdirSync(kindDir, { recursive: true })
      const storedPath = join(kindDir, `${sha256.slice(0, 24)}.${sniffed.ext}`)
      if (!existsSync(storedPath)) writeFileSync(storedPath, buf)

      let finalPath = storedPath
      if (options.targetDir !== undefined && options.targetDir.trim() !== '') {
        try {
          mkdirSync(options.targetDir, { recursive: true })
          const dest = join(options.targetDir, `doubao-${sniffed.kind}-${basename(storedPath)}`)
          if (!existsSync(dest)) copyFileSync(storedPath, dest)
          finalPath = dest
        } catch {
          /* Fall back to managed store path when targetDir is unwritable. */
        }
      }

      out.push({
        kind: sniffed.kind,
        ext: sniffed.ext,
        localPath: finalPath,
        sourceUrl: url,
        bytes: buf.length,
        sha256,
      })
    } catch {
      /* Individual download failure never aborts remaining candidates. */
    }
  }

  sweepExpiredArtifacts(root, Date.now())
  return out
}
