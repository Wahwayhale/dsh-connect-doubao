/** Seedream prompt construction, output discovery and verified image turns. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SKILL_CARRIER_MODEL_ID } from './doubao-catalog.ts'
import { execCliJson } from './doubao-cli-process.ts'
import { enqueueCliTurn } from './doubao-cli-queue.ts'
import { resolveTurnIdleTimeoutMs, runCliStreamTurn, toCliUpstreamError, type CliStreamTurnResult } from './doubao-cli-transport.ts'
import { cliMediaUrls, collectImageReferences, unescapeCliUrlText, UPLOAD_RESULT } from './doubao-image-references.ts'
import { downloadImageBytes } from './doubao-image-delivery.ts'
import {
  DoubaoUpstreamError,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from './doubao-types.ts'

/** Image turns include cloud rendering + link assembly (measured ~40–44s). */
export const CLI_IMAGE_TIMEOUT_MS = 240_000

/** Supported explicit Seedream model versions accepted by upstream `image_gen` / `image_edit`. */
export const SEEDREAM_MODEL_VERSIONS = [
  'seedream_5.5',
  'seedream_5.0_pro',
  'seedream_5.0_flash',
  'seedream_4.5',
] as const
export type SeedreamModelVersion = (typeof SEEDREAM_MODEL_VERSIONS)[number]

const SEEDREAM_MODEL_VERSION_SET: ReadonlySet<string> = new Set(SEEDREAM_MODEL_VERSIONS)
const MAX_CLI_REFERENCE_IMAGES = 10

export interface CliImagePromptOptions {
  /** Local file paths or http(s) URLs used as pixel-level reference images (max 10). */
  referenceImages?: readonly string[]
  /** Optional explicit Seedream model_version (`seedream_5.5`, `seedream_5.0_pro`, etc.). */
  modelVersion?: string
}

/**
 * Wrap user image description in the prompt shape verified to trigger Seedream
 * in CLI. When `referenceImages` are supplied, guides CLI through the verified
 * `FileBatchUpload` -> `image_edit` (`image_reference_url_list`) pipeline for
 * true pixel-level reference-image generation / editing / multi-image fusion.
 */
export function buildCliImagePrompt(rawPrompt: string, options: CliImagePromptOptions = {}): string {
  const clean = rawPrompt.trim()
  const rawRefs = options.referenceImages ?? []
  const refs: string[] = []
  const seen = new Set<string>()
  for (const item of rawRefs) {
    if (refs.length >= MAX_CLI_REFERENCE_IMAGES) break
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    refs.push(trimmed)
  }
  const versionRaw = options.modelVersion?.trim()
  const version = versionRaw !== undefined && SEEDREAM_MODEL_VERSION_SET.has(versionRaw)
    ? versionRaw
    : undefined
  const versionHint = version !== undefined
    ? `请将 model_version 指定为 "${version}"。`
    : ''

  if (refs.length === 0) {
    return `请使用豆包自带的图像生成能力（文生图 Seedream）画一张图：${clean}。` +
      versionHint +
      '注意：不要使用任何本地第三方脚本技能，直接生成图片并把图片链接发给我。'
  }

  const localPaths = refs.filter((r) => !/^https?:\/\//i.test(r))
  const remoteUrls = refs.filter((r) => /^https?:\/\//i.test(r))
  const lines: string[] = [
    '请使用豆包自带的参考图生图/修图能力（Seedream image_edit）完成以下生图需求：',
    clean || '基于参考图进行高清重绘与风格细节优化',
    '',
  ]
  if (localPaths.length > 0) {
    lines.push(`本地参考图绝对路径（共 ${localPaths.length} 张）：`)
    localPaths.forEach((p, idx) => { lines.push(`${idx + 1}. ${p}`) })
    lines.push('')
  }
  if (remoteUrls.length > 0) {
    lines.push(`网络参考图 URL（共 ${remoteUrls.length} 张）：`)
    remoteUrls.forEach((u, idx) => { lines.push(`${idx + 1}. ${u}`) })
    lines.push('')
  }
  lines.push('操作要求：')
  if (localPaths.length > 0) {
    lines.push('1. 必须先调用 FileBatchUpload 工具上传上述全部本地参考图以获取图片 URL；')
    lines.push(
      remoteUrls.length > 0
        ? '2. 再调用 image_edit 工具，将上传获得的 URL 与上述网络参考图 URL 一起填入 image_reference_url_list 完成图生图（不要退化为仅调用 image_gen 文生图）；'
        : '2. 再调用 image_edit 工具，将上传获得的 URL 填入 image_reference_url_list 完成图生图（不要退化为仅调用 image_gen 文生图）；',
    )
  } else {
    lines.push('1. 直接调用 image_edit 工具，将上述网络参考图 URL 填入 image_reference_url_list 完成图生图（不要退化为仅调用 image_gen 文生图）；')
  }
  if (versionHint !== '') {
    lines.push(`${localPaths.length > 0 ? '3' : '2'}. ${versionHint}`)
  }
  lines.push('注意：局部修改/换风格时请保持原图比例（除非用户明确要求新比例）；不要使用任何本地第三方脚本技能，直接生成图片并把生成图链接发给我。')
  return lines.join('\n')
}

/** Collect candidate image URLs from reply text and arbitrary event JSON fields. */
export function extractCliImageUrls(text: string, events: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const tryUrl = (candidate: string): void => {
    const u = candidate.replace(/[，。；、,;!.]+$/, '')
    if (out.length >= 24 || seen.has(u)) return
    // Skip obvious avatars/profile icons when walking arbitrary tool payloads.
    if (/\/avatar[s]?[/_-]|user-avatar|profile_photo/i.test(u) && !/rc_gen_image/i.test(u)) return
    const shortLink = /^https?:\/\/aka\.doubaocdn\.com\/s\//i.test(u)
    const cdnImage = /byteimg\.com|imagex|doubaocdn|bytecdn|volces\.com/i.test(u) &&
      (/image|tplv|tos-cn|flow-imagex/i.test(u) || /rc_gen_image\//i.test(u))
    if (shortLink || cdnImage) {
      seen.add(u)
      out.push(u)
    }
  }

  for (const url of cliMediaUrls(text)) tryUrl(url)

  const visit = (value: unknown, depth: number): void => {
    if (out.length >= 24 || depth > 12 || value === null || value === undefined) return
    if (typeof value === 'string') {
      for (const url of cliMediaUrls(value)) tryUrl(url)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'string' && /^(url|uri|image_url|src)$/i.test(key) && v.startsWith('http')) {
          tryUrl(unescapeCliUrlText(v))
        } else {
          visit(v, depth + 1)
        }
      }
    }
  }
  for (const ev of events) visit(ev, 0)
  return out
}

/**
 * Extract original `<uri>` short links and other clean short links from CLI's
 * local session trajectory files for a given sessionId.
 *
 * Why this exists: when `image_gen` runs on the server side, stream-json only
 * forwards plain `text` blocks and drops `<RichMediaCard>` / tool-result `<uri>`
 * payloads. The `<uri>` (`https://aka.doubaocdn.com/s/...`) resolves to the
 * UNWATERMARKED original (`~tplv-...-image.image`), whereas `--export` renders
 * the RichMediaCard as `cgen_lwm3` (logo watermark template). Reading local
 * trajectory files is instant, read-only and costs zero inference quota.
 */
function parseTrajectoryImageLinks(text: string): { generated: string[]; excludedRefs: Set<string> } {
  const excludedRefs = new Set<string>()

  // Pass 1: identify uploaded reference image URLs from `FileBatchUpload` tool
  // results and `image_edit` `image_reference_url_list` arguments so we never
  // return the user's own reference image back as a generated output.
  for (const line of text.split(/\r?\n/)) collectImageReferences(excludedRefs, line)

  const uriLinks: string[] = []
  const richCardLinks: string[] = []
  const otherShortLinks: string[] = []
  const seen = new Set<string>()
  const pushUnique = (list: string[], u: string): void => {
    const clean = u.replace(/[，。；、,;!.]+$/, '')
    if (excludedRefs.has(clean) || seen.has(clean) || list.length >= 16) return
    seen.add(clean)
    list.push(clean)
  }

  for (const m of text.matchAll(/<uri>\s*(https?:\/\/[^\s<]+?)\s*<\/uri>/g)) {
    if (m[1]) pushUnique(uriLinks, unescapeCliUrlText(m[1]))
  }
  // Match the same full URL as the reference list and <uri>, including its signature.
  const collectShortLinks = (source: string, links: string[]): void => {
    for (const url of cliMediaUrls(source)) {
      if (/^https?:\/\/aka\.doubaocdn\.com\/s\/.+/i.test(url)) pushUnique(links, url)
    }
  }
  for (const m of text.matchAll(/<RichMediaCard>([\s\S]*?)<\/RichMediaCard>/gi)) {
    collectShortLinks(m[1] ?? '', richCardLinks)
  }
  if (uriLinks.length === 0 && richCardLinks.length === 0) {
    collectShortLinks(text, otherShortLinks)
  }

  return {
    generated: [...uriLinks, ...richCardLinks, ...otherShortLinks],
    excludedRefs,
  }
}

function collectSessionImageLinksDetail(sessionId: string): { generated: string[]; excludedRefs: Set<string> } {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return { generated: [], excludedRefs: new Set() }
  const base = process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR ??
    (process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'doubao_cli', 'agent_mode')
      : join(homedir(), '.local', 'share', 'doubao_cli', 'agent_mode'))
  if (!existsSync(base)) return { generated: [], excludedRefs: new Set() }

  const sessionDirs: string[] = []
  const findSessionDirs = (dir: string, depth: number, budget: { n: number }): void => {
    if (depth > 6 || budget.n > 4000 || sessionDirs.length >= 8) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      budget.n++
      if (budget.n > 4000 || sessionDirs.length >= 8) return
      if (!ent.isDirectory()) continue
      const p = join(dir, ent.name)
      if (ent.name === sessionId) sessionDirs.push(p)
      else findSessionDirs(p, depth + 1, budget)
    }
  }
  findSessionDirs(base, 0, { n: 0 })

  const files: string[] = []
  const findTrajectories = (dir: string, depth: number): void => {
    if (depth > 6 || files.length >= 24) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (files.length >= 24) return
      const p = join(dir, ent.name)
      if (ent.isDirectory()) findTrajectories(p, depth + 1)
      else if (ent.name === 'trajectory.jsonl') files.push(p)
    }
  }
  for (const sd of sessionDirs) findTrajectories(sd, 0)

  const generated: string[] = []
  const seen = new Set<string>()
  const excludedRefs = new Set<string>()
  for (const file of files) {
    try {
      // Read tail of trajectory if very large — image_gen / image_edit results are near the end.
      const raw = readFileSync(file, 'utf8')
      const text = (raw.length > 4_000_000 ? raw.slice(-4_000_000) : raw).replace(/\\\//g, '/')
      const parsed = parseTrajectoryImageLinks(text)
      for (const ex of parsed.excludedRefs) excludedRefs.add(ex)
      for (const u of parsed.generated) {
        if (!seen.has(u) && generated.length < 16) { seen.add(u); generated.push(u) }
      }
    } catch {
      // Skip unreadable file; other candidates still tried.
    }
  }
  return {
    generated: generated.filter((u) => !excludedRefs.has(u)),
    excludedRefs,
  }
}

export function collectSessionImageUris(sessionId: string): string[] {
  return collectSessionImageLinksDetail(sessionId).generated
}

/** The same exclusions apply to the native tool, image-gen and export fallback. */
export function imageTurnLinks(result: CliStreamTurnResult) {
  const { generated, excludedRefs } = collectSessionImageLinksDetail(result.sessionId ?? '')
  for (const url of result.uploadedUrls ?? []) excludedRefs.add(url)
  collectImageReferences(excludedRefs, result.events)
  collectImageReferences(excludedRefs, result.text)
  return { generated, excludedRefs }
}

/** A caption is prose only. Never let model-supplied markup compete with the
 * verified files, even for links that were not recognized as CDN candidates. */
export function cleanImageCaption(text: string): string {
  return text
    .replace(/<RichMediaCard>[\s\S]*?<\/RichMediaCard>/gi, '')
    .replace(/<uri>[^<]*<\/uri>/gi, '')
    .replace(/!?\[[^\]\r\n]*\]\([^\r\n)]*\)/g, '')
    .replace(/https?:\/\/[^\s<>"']+/gi, '')
    .split(/\r?\n/)
    .filter(line => !UPLOAD_RESULT.test(line)
      && !/https?:|\/\/|file:|data:image|<img\b|<RichMediaCard|!\[|(?:signature|expires)=/i.test(line)
      && !/[a-z]:[\\/]/i.test(line)
      && !(/[\\/]/.test(line) && /\.(?:png|jpe?g|webp|bmp|avif|gif|heic)\b/i.test(line)))
    .join('\n')
    .replace(/^[ \t]*图片链接[：:][ \t]*$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function imageTurnError(result: CliStreamTurnResult): DoubaoUpstreamError {
  // Classify the original diagnostic first, then redact the user-facing message.
  const error = toCliUpstreamError(result.errorText, { timeout: result.exitCode === null })
  error.message = cleanImageCaption(error.message) || '豆包 CLI 图片任务失败。'
  return error
}

/** Official read-only fallback: `doubao --export <sessionId>` response strings. */
async function exportSessionResponses(
  sessionId: string, signal?: AbortSignal, onQueueWait?: StreamCallbacks['onQueueWait'],
): Promise<string[]> {
  try {
    const { stdout } = await enqueueCliTurn(
      () => execCliJson(['--export', sessionId], { timeoutMs: 20_000 }),
      signal,
      onQueueWait,
    )
    signal?.throwIfAborted()
    const text = stdout.trim()
    const start = text.indexOf('[')
    if (start < 0) return []
    const arr: unknown = JSON.parse(text.slice(start))
    if (!Array.isArray(arr)) return []
    const out: string[] = []
    for (const item of arr) {
      if (item && typeof item === 'object' && typeof (item as { response?: unknown }).response === 'string') {
        out.push((item as { response: string }).response)
      }
    }
    return out
  } catch {
    signal?.throwIfAborted()
    return []
  }
}

export async function runCliImageTurn(
  prompt: string,
  options: ChatRequestOptions & { signal?: AbortSignal; callbacks?: StreamCallbacks },
  selection?: { modelId: string; onDispatch: () => void },
): Promise<DoubaoChatResult> {
  const timeoutMs = resolveTurnIdleTimeoutMs(CLI_IMAGE_TIMEOUT_MS)
  const refImages = options.referenceImages ?? []
  const result = await enqueueCliTurn(() => {
    selection?.onDispatch()
    return runCliStreamTurn({
      prompt: buildCliImagePrompt(prompt, refImages.length > 0 ? { referenceImages: refImages } : {}),
      modelId: selection?.modelId ?? SKILL_CARRIER_MODEL_ID,
      permissionMode: 'always_allow',
      timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  }, options.signal, options.callbacks?.onQueueWait)

  options.signal?.throwIfAborted()
  if (!result.ok) throw imageTurnError(result)
  if (result.sessionId && options.callbacks?.onImageSession) {
    await options.callbacks.onImageSession(result.sessionId)
    options.signal?.throwIfAborted()
  }

  const shortLinksFirst = (urls: readonly string[]): string[] => [
    ...urls.filter((u) => /aka\.doubaocdn\.com\/s\//i.test(u)),
    ...urls.filter((u) => !/aka\.doubaocdn\.com\/s\//i.test(u)),
  ]

  // Priority 1: local trajectory `<uri>` clean original links (excluding
  // `FileBatchUpload` / `image_reference_url_list` input reference URLs).
  // Priority 2: stream-json text/event URLs (short links first).
  const { generated: uriLinks, excludedRefs: excludedUrls } = imageTurnLinks(result)
  for (const ref of refImages) if (/^https?:\/\//i.test(ref.trim())) excludedUrls.add(ref.trim())
  const streamUrls = extractCliImageUrls(result.text, result.events)
    .filter((u) => !excludedUrls.has(u))
  const primary = shortLinksFirst([...new Set([...uriLinks, ...streamUrls])])

  const images: DoubaoChatResult['images'] = []
  const tried = new Set<string>()
  const hashes = new Set<string>()
  // Pre-seed SHA-256 of local input reference images so the original reference
  // file is never mistakenly returned as a newly generated image.
  for (const ref of refImages) {
    if (/^https?:\/\//i.test(ref)) continue
    try {
      const refBuf = await readFile(ref, { signal: options.signal })
      if (refBuf.length > 0) hashes.add(createHash('sha256').update(refBuf).digest('hex'))
    } catch {
      options.signal?.throwIfAborted() // Missing/unreadable references are otherwise optional.
    }
  }

  const downloadRound = async (candidates: readonly string[]): Promise<void> => {
    for (const url of candidates) {
      if (images.length >= 4 || tried.size >= 32) return
      if (excludedUrls.has(url) || tried.has(url)) continue
      tried.add(url)
      const buf = await downloadImageBytes(url, options.signal)
      if (buf === undefined) continue
      const hash = createHash('sha256').update(buf).digest('hex')
      if (hashes.has(hash)) continue
      hashes.add(hash)
      // Pass the original buffer to the shim without putting megabytes in logs or JSON.
      const image = { url, verifiedBytes: buf }
      Object.defineProperty(image, 'verifiedBytes', { enumerable: false })
      images.push(image)
    }
  }

  await downloadRound(primary)
  options.signal?.throwIfAborted()
  // Priority 3 (fallback only when nothing downloadable above): official `doubao --export`.
  if (images.length === 0 && result.sessionId !== undefined) {
    const exportResponses = await exportSessionResponses(result.sessionId, options.signal, options.callbacks?.onQueueWait)
    // Input metadata may follow its echo in a different export record.
    collectImageReferences(excludedUrls, exportResponses)
    const exportUrls = shortLinksFirst(
      exportResponses.flatMap((t) => extractCliImageUrls(t, [])).filter((u) => !excludedUrls.has(u)),
    )
    await downloadRound(exportUrls)
    options.signal?.throwIfAborted()
  }

  const caption = cleanImageCaption(result.text)
  if (images.length === 0) {
    const detail = caption ? '模型回复：' + caption.slice(0, 200) : ''
    throw new DoubaoUpstreamError(
      '豆包 CLI 没有返回可下载的图片。' + detail,
      undefined, false, { kind: 'upstream' },
    )
  }

  const cleanText = caption || '图片已生成'
  // Emit clean caption once after images are verified (never stream raw short-link lines).
  options.callbacks?.onText?.(cleanText)

  return {
    text: cleanText,
    ...(result.sessionId !== undefined ? { conversationId: result.sessionId } : {}),
    ...(result.logId !== undefined ? { messageId: result.logId } : {}),
    thinking: false,
    images,
  }
}
