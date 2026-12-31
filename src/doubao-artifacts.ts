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
 * `$DSH_HOME/doubao-artifacts/<kind>/` with automatic 14-day TTL cleanup.
 *
 * @module dsh-connect-doubao/artifacts
 */
import { dshHomePath } from './dsh-home.ts'
import { cliMediaUrls } from './doubao-image-references.ts'
import { discardMedia, fetchMediaResponse, publishMedia, readMediaBody, stageMedia, sweepMedia, type MediaDraft } from './doubao-media-store.ts'

export type DoubaoArtifactKind = 'image' | 'video' | 'audio' | 'document' | 'web'

export interface DoubaoArtifact {
  kind: DoubaoArtifactKind
  ext: string
  localPath: string
  sourceUrl?: string
  bytes: number
  sha256: string
}

const MAX_ARTIFACT_BYTES = 120 * 1024 * 1024 // 30s HD Seedance videos
const MAX_TOTAL_BYTES = 2 * MAX_ARTIFACT_BYTES
const MAX_ATTEMPTS = 24

/** Root directory for harvested multi-modal artifacts. */
export function artifactRootDir(): string {
  const override = process.env.DSH_DOUBAO_ARTIFACT_DIR?.trim()
  if (override !== undefined && override !== '') return override
  return dshHomePath('doubao-artifacts')
}

interface SniffedType {
  kind: DoubaoArtifactKind
  ext: string
}

/** Trust signatures, not an extension or a CDN's often stale Content-Type. */
export function sniffArtifactType(
  buf: Buffer,
  contentType = '',
  urlHint = '',
): SniffedType | undefined {
  const head = buf.toString('latin1', 0, 16)
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return { kind: 'image', ext: 'png' }
  if (head.startsWith('\xff\xd8\xff')) return { kind: 'image', ext: 'jpg' }
  if (/^GIF8[79]a/.test(head)) return { kind: 'image', ext: 'gif' }
  if (head.startsWith('RIFF')) {
    if (head.startsWith('WEBP', 8)) return { kind: 'image', ext: 'webp' }
    if (head.startsWith('WAVE', 8)) return { kind: 'audio', ext: 'wav' }
  }
  if (head.startsWith('fLaC')) return { kind: 'audio', ext: 'flac' }
  if (head.startsWith('OggS\0')) return { kind: 'audio', ext: 'ogg' }
  // MPEG Layer III: reject reserved versions, bit rates and sample rates, e.g. FF FF.
  if ((head.startsWith('ID3') && buf.length >= 10 && buf[3]! <= 4) ||
    (buf.length >= 4 && buf[0] === 0xff && (buf[1]! & 0xe6) === 0xe2 && (buf[1]! & 0x18) !== 8 &&
      (buf[2]! & 0xf0) !== 0xf0 && (buf[2]! & 0x0c) !== 0x0c)) return { kind: 'audio', ext: 'mp3' }

  if (head.startsWith('ftyp', 4) && buf.length >= 12) {
    const brand = head.slice(8, 12).trim()
    if (brand === 'avif' || brand === 'avis') return { kind: 'image', ext: 'avif' }
    if (brand === 'qt') return { kind: 'video', ext: 'mov' }
    if (/^M4[ABP]$/.test(brand)) return { kind: 'audio', ext: 'm4a' }
    if (!/^(?:iso[m2-9]|mp4[12]|M4V|avc1|dash|MSNV|F4V)$/.test(brand)) return undefined
    // Only use hints to disambiguate a known shared ISO media container.
    const mime = contentType.split(';', 1)[0]!.trim().toLowerCase()
    if (/^audio\/(?:x-)?(?:mp4|m4a)$/.test(mime) || (!/^(?:audio|video)\//.test(mime) && /\.m4a(?:$|[?#])/i.test(urlHint))) {
      return { kind: 'audio', ext: 'm4a' }
    }
    return { kind: 'video', ext: 'mp4' }
  }
  if (head.startsWith('\x1a\x45\xdf\xa3') && !buf.toString('latin1', 4, 128).includes('matroska')) {
    return { kind: 'video', ext: 'webm' }
  }
  if (/^%PDF-\d\.\d/.test(head)) return { kind: 'document', ext: 'pdf' }
  if (head.startsWith('PK\x03\x04')) {
    // Require an Office member name, not just any ZIP named .docx. Names follow
    // a local or central header (30 / 46 bytes); compact CLI probes omit the fields.
    const names = buf.toString('latin1', 0, 128 * 1024)
    const member = /(?:PK\x03\x04(?:.{26})?|PK\x01\x02.{42})(ppt|word|xl)\//s.exec(names)?.[1]
    if (!member) return undefined
    return { kind: 'document', ext: member === 'ppt' ? 'pptx' : member === 'word' ? 'docx' : 'xlsx' }
  }

  // Only a document root counts. An error message that quotes a tag is not a document.
  const text = buf.toString('utf8', 0, 4096).trimStart()
    .replace(/^<\?xml\b[^>]*>\s*/i, '').replace(/^(?:<!--.*?-->\s*)+/s, '')
  if (/^(?:<!doctype\s+html\b|<html[\s>])/i.test(text)) return { kind: 'web', ext: 'html' }
  if (/^(?:<!doctype\s+svg\b[^>]*>\s*)?<svg[\s/>]/i.test(text)) return { kind: 'web', ext: 'svg' }
  return undefined
}

/** Extract candidate Doubao CDN / media / document URLs from reply text and event payloads. */
export function extractArtifactUrls(text: string, events: readonly unknown[] = []): string[] {
  const seen = new Set<string>()
  const shortLinks: string[] = []
  const directLinks: string[] = []

  const consider = (raw: string): void => {
    if (seen.size >= 40) return
    const u = raw.replace(/[，。；、,;!.]+$/, '')
    if (seen.has(u)) return
    if (/\/avatar[s]?[/_-]|user-avatar|profile_photo/i.test(u) && !/rc_gen/i.test(u)) return
    if (/^https?:\/\/aka\.doubaocdn\.com\/s\/[A-Za-z0-9]+/i.test(u)) {
      seen.add(u)
      shortLinks.push(u)
      return
    }
    const isDoubaoHost = /byteimg\.com|imagex|doubaocdn|bytecdn|volces\.com|tos-cn|bytedance|larkoffice|feishu/i.test(u)
    const hasArtifactHint = /\.(?:png|jpe?g|webp|gif|avif|mp4|webm|mov|mp3|wav|m4a|ogg|flac|pdf|pptx|docx|xlsx|html|svg)(?:$|[?#])/i.test(u)
      || /rc_gen|video|audio|music|seedance|seedmusic|mediakit|tplv|tos-cn|download/i.test(u)
    if (isDoubaoHost && hasArtifactHint) {
      seen.add(u)
      directLinks.push(u)
    }
  }

  for (const url of cliMediaUrls(text)) consider(url)

  const visit = (val: unknown, depth: number): void => {
    if (seen.size >= 40 || depth > 10 || val === null || val === undefined) return
    if (typeof val === 'string') {
      for (const url of cliMediaUrls(val)) consider(url)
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

export interface ArtifactStorageOptions {
  expectedKinds?: readonly DoubaoArtifactKind[]
  targetDir?: string
  rootDir?: string
  signal?: AbortSignal
  /** May lower the 120 MiB per-file ceiling. */
  maxFileBytes?: number
}

export interface ArtifactDownloadOptions extends ArtifactStorageOptions {
  maxFiles?: number
  fetchImpl?: typeof fetch
  excludeUrls?: ReadonlySet<string>
  excludeHashes?: ReadonlySet<string>
  /** Includes bytes rejected by type checks, aborted downloads and hash duplicates. */
  maxTotalBytes?: number
  /** Per URL and whole download phase respectively. Timeouts are recoverable, caller abort is not. */
  timeoutMs?: number
  totalTimeoutMs?: number
}

function limit(value: number | undefined, ceiling: number): number {
  return value === undefined ? ceiling : Math.max(0, Math.min(ceiling, Math.floor(value) || 0))
}

interface Candidate extends SniffedType {
  draft: MediaDraft
  sourceUrl?: string
}

async function commit(
  root: string, candidates: Candidate[], { signal, targetDir }: ArtifactStorageOptions,
): Promise<DoubaoArtifact[]> {
  const active = new Set(candidates.flatMap(({ draft }) => [draft.sha256, draft.sha256.slice(0, 24)]))
  signal?.throwIfAborted()
  await sweepMedia(root, active, targetDir)
  const saved: DoubaoArtifact[] = []
  for (const { draft, ...info } of candidates) {
    signal?.throwIfAborted()
    try {
      const localPath = await publishMedia(root, draft, info.kind, info.ext, targetDir, signal)
      saved.push({ ...info, localPath, bytes: draft.bytes, sha256: draft.sha256 })
    } catch {
      signal?.throwIfAborted() // One unavailable category should not break the rest.
    }
  }
  signal?.throwIfAborted()
  return saved
}

/** Persist already downloaded bytes, e.g. a CLI image's verifiedBytes, without a second GET.
 * Unlike remote candidates, inline images are allowed to be smaller than a thumbnail. */
export async function persistArtifactBytes(
  bytes: Buffer,
  options: ArtifactStorageOptions & { sourceUrl?: string; contentType?: string } = {},
): Promise<DoubaoArtifact | undefined> {
  const { signal, sourceUrl, expectedKinds } = options
  signal?.throwIfAborted()
  if (!bytes.length || bytes.length > limit(options.maxFileBytes, MAX_ARTIFACT_BYTES)) return undefined
  const root = options.rootDir ?? artifactRootDir()
  let draft: MediaDraft | undefined
  try {
    draft = await stageMedia(root, [bytes], signal)
    const type = sniffArtifactType(draft.sample, options.contentType, sourceUrl)
    if (!type || (expectedKinds && !expectedKinds.includes(type.kind))) return undefined
    const info = { draft, ...type, ...(sourceUrl !== undefined ? { sourceUrl } : {}) }
    return (await commit(root, [info], options))[0]
  } catch {
    signal?.throwIfAborted()
    return undefined
  } finally {
    if (draft) await discardMedia(draft)
    signal?.throwIfAborted()
  }
}

/** Download in candidate order, then publish only complete, unique, requested artifacts. */
export async function downloadAndPersistArtifacts(
  urls: readonly string[],
  options: ArtifactDownloadOptions = {},
): Promise<DoubaoArtifact[]> {
  const { signal, expectedKinds, fetchImpl = fetch } = options
  signal?.throwIfAborted()
  const root = options.rootDir ?? artifactRootDir()
  const fileLimit = limit(options.maxFileBytes, MAX_ARTIFACT_BYTES)
  const budget = { remaining: limit(options.maxTotalBytes, MAX_TOTAL_BYTES) }
  const maxFiles = limit(options.maxFiles ?? 6, MAX_ATTEMPTS)
  const totalTimeoutMs = limit(options.totalTimeoutMs, 120_000)
  if (!totalTimeoutMs) return []
  const deadline = AbortSignal.timeout(totalTimeoutMs)
  const timeoutMs = limit(options.timeoutMs, 45_000)
  const tried = new Set<string>()
  const hashes = new Set(options.excludeHashes)
  const ready: Candidate[] = []
  try {
    for (const url of urls) {
      signal?.throwIfAborted()
      if (deadline.aborted || !fileLimit || budget.remaining <= 0 || !timeoutMs ||
          ready.length >= maxFiles || tried.size >= MAX_ATTEMPTS) break
      if (options.excludeUrls?.has(url) || tried.has(url)) continue
      tried.add(url)
      const timeout = AbortSignal.timeout(timeoutMs)
      const combined = AbortSignal.any(signal ? [signal, timeout, deadline] : [timeout, deadline])
      let draft: MediaDraft | undefined
      try {
        const res = await fetchMediaResponse(fetchImpl, url, combined)
        draft = await readMediaBody(res, combined, fileLimit, chunks => stageMedia(root, chunks, combined), budget)
        combined.throwIfAborted()
        if (!draft || hashes.has(draft.sha256)) continue
        const type = sniffArtifactType(draft.sample, res.headers.get('content-type') ?? '', res.url || url)
        if (!type || (expectedKinds && !expectedKinds.includes(type.kind))) continue
        if ((type.kind === 'image' || type.kind === 'video') && draft.bytes < 4096) continue
        hashes.add(draft.sha256)
        ready.push({ draft, ...type, sourceUrl: url })
        draft = undefined // The batch now owns the temporary file.
      } catch {
        signal?.throwIfAborted()
      } finally {
        if (draft) await discardMedia(draft)
      }
    }
    return await commit(root, ready, options)
  } finally {
    await Promise.all(ready.map(({ draft }) => discardMedia(draft)))
    signal?.throwIfAborted()
  }
}
