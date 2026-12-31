/**
 * Native DSH Tool Registration (`ctx.tools.register`) for Doubao upstream skills.
 *
 * Exposes Doubao's exclusive upstream capabilities (Seedream, Seedance 2.5,
 * SeedMusic 1.0, ECharts/HTML Visualization, AI MediaKit, Office Docs, plus
 * opt-in Lark/Browser/Cron/GiftCard) as native DSH agent tools — so ANY DSH
 * conversation (even when chatting on DeepSeek / Claude / GPT!) can invoke
 * Doubao's cloud skills on demand.
 *
 * Safety boundaries:
 *   - Softly probes `ctx.inject(['tools'], ...)` — never blocks plugin boot if
 *     a minimal host has no `tools` service.
 *   - Dynamically re-syncs registered tools whenever `enabledSkillGroups` changes.
 *   - High-privilege / write groups (`lark`, `browser`, `cron`, `giftcard`) stay
 *     UNREGISTERED by default until explicitly enabled in Settings.
 *   - `doubao_redeem_gift_card` enforces two-step confirmation (`confirm: true`).
 *
 * @module dsh-connect-doubao/dsh-tools
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { runMeteredCliTurn } from './doubao-turn-meter.ts'
import type { DoubaoSkillGroupId } from './doubao-config.ts'
import {
  buildCliImagePrompt,
  prepareImageTextModel,
  toCliUpstreamError,
} from './doubao-cli-upstream.ts'
import { cleanImageCaption, collectSessionImageUris, imageTurnError, imageTurnLinks } from './doubao-cli-images.ts'
import { MAX_REFERENCE_IMAGES } from './doubao-image-input.ts'
import {
  downloadAndPersistArtifacts,
  extractArtifactUrls,
  type DoubaoArtifact,
  type DoubaoArtifactKind,
} from './doubao-artifacts.ts'
import { allowedOfficialSkillIds, buildSkillDirArgs, normalizeSkillDirs, skillDirectoryKey, watchCliSkills } from './doubao-skills.ts'
import { NATIVE_SKILL_ROUTES, OFFICIAL_SKILL_GROUP_MAP, type NativeSkillRoute } from './doubao-skill-manifest.ts'
import { getDoubaoTaskTracker, SHARED_SKILL_SCOPE } from './doubao-tasks.ts'
import { hostSessionKey } from './doubao-session.ts'

/** Author-style parameter declaration (per-property `required` flag). */
export interface DshToolParameterSpec {
  type: 'string' | 'boolean' | 'number'
  required?: boolean
  description: string
}

/** One property of the JSON Schema sent to the model provider. */
export interface DshToolParameterProperty {
  enum?: string[]
  type: 'string' | 'boolean' | 'number'
  description: string
}

/** Standard JSON Schema for a tool's `parameters` field. */
export interface DshToolParameterSchema {
  type: 'object'
  properties: Record<string, DshToolParameterProperty>
  required?: string[]
}

/** Structural subset of DSH ToolExecution. Older hosts may omit the owning agent. */
export interface DshToolExecution {
  signal?: AbortSignal
  agent?: { session?: { id: string } } | null
}

export interface DshToolDescriptor {
  name: string
  description: string
  parameters: DshToolParameterSchema
  output: {
    schema: { type: 'string' }
    render: (_args: Record<string, unknown>, value: string) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: Record<string, unknown>, exec?: DshToolExecution) => Promise<string>
}

export interface DshToolsServiceLike {
  register(tool: unknown): () => void
}

export interface DoubaoSkillToolSpec {
  group: DoubaoSkillGroupId
  tool: DshToolDescriptor
}

export interface RunUpstreamSkillInput {
  kind: string
  label: string
  prompt: string
  /** Host setting only, never a model-supplied tool argument. */
  imageTextModelId?: string
  expectedArtifacts?: readonly DoubaoArtifactKind[]
  targetDir?: string
  extraSkillDirs?: readonly string[]
  /** Optional input reference images (local paths or URLs) to exclude from harvested outputs. */
  referenceImages?: readonly string[]
  permissionMode?: string
  timeoutMs?: number
  sessionId?: string
  signal?: AbortSignal
}

/** Parse a `referenceImages` tool argument (string list, JSON array string, or newline/comma/semicolon-separated string). */
export function parseReferenceImagesArg(raw: unknown): string[] {
  let items: string[] = []
  if (Array.isArray(raw)) {
    items = raw.map((x) => String(x ?? '').trim())
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return []
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) items = parsed.map((x) => String(x ?? '').trim())
      } catch { /* fall through to delimiter split */ }
    }
    if (items.length === 0) {
      items = trimmed.split(/[\r\n,;]+/).map((s) => s.trim())
    }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (out.length >= MAX_REFERENCE_IMAGES) break
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export interface RunUpstreamSkillResult {
  text: string
  sessionId?: string
  artifacts: DoubaoArtifact[]
}

/** Execute one official Doubao CLI skill turn with live task tracking & artifact harvesting. */
export async function runUpstreamSkillTurn(
  input: RunUpstreamSkillInput, tracker = getDoubaoTaskTracker(),
): Promise<RunUpstreamSkillResult> {
  const handle = tracker.start(input.kind, input.label, input.signal, input.sessionId ? hostSessionKey(input.sessionId) : SHARED_SKILL_SCOPE)
  try {
    const extraArgs = buildSkillDirArgs(input.extraSkillDirs)
    const selection = input.kind === 'seedream' && input.imageTextModelId
      ? await prepareImageTextModel(input.imageTextModelId, handle.signal)
      : undefined
    const res = await runMeteredCliTurn({
      prompt: input.prompt,
      ...(selection && { modelId: selection.modelId }),
      permissionMode: input.permissionMode ?? 'always_allow',
      timeoutMs: input.timeoutMs ?? 240_000,
      signal: handle.signal,
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
    }, { model: `skill:${input.kind}`, modelName: input.label }, selection?.onDispatch)

    if (!res.ok) {
      if (input.kind === 'seedream') throw imageTurnError(res)
      throw toCliUpstreamError(res.errorText, { timeout: res.exitCode === null })
    }

    let artifacts: DoubaoArtifact[] = []
    if (input.expectedArtifacts !== undefined && input.expectedArtifacts.length > 0) {
      const images = input.kind === 'seedream' ? imageTurnLinks(res) : undefined
      const excludeUrls = images?.excludedRefs ?? new Set<string>()
      const excludeHashes = new Set<string>()
      for (const ref of input.referenceImages ?? []) {
        if (/^https?:\/\//i.test(ref)) {
          excludeUrls.add(ref.trim())
        } else {
          try {
            const buf = await readFile(ref, { signal: handle.signal })
            if (buf.length > 0) excludeHashes.add(createHash('sha256').update(buf).digest('hex'))
          } catch { handle.signal.throwIfAborted() }
        }
      }
      const trajUrls = images?.generated ?? collectSessionImageUris(res.sessionId ?? '')
      const textUrls = extractArtifactUrls(res.text, res.events)
      const candidates = [...new Set([...trajUrls, ...textUrls])].filter((u) => !excludeUrls.has(u))
      if (candidates.length > 0) {
        artifacts = await downloadAndPersistArtifacts(candidates, {
          expectedKinds: input.expectedArtifacts,
          ...(input.targetDir !== undefined ? { targetDir: input.targetDir } : {}),
          ...(excludeUrls.size > 0 ? { excludeUrls } : {}),
          ...(excludeHashes.size > 0 ? { excludeHashes } : {}),
          signal: handle.signal,
        })
      }
    }

    handle.signal.throwIfAborted()
    // The CLI may have charged for a successful turn even if delivery failed.
    if (input.kind === 'seedream' && input.expectedArtifacts?.includes('image') && !artifacts.length) {
      handle.fail('image_not_delivered')
    } else {
      handle.complete(artifacts.length > 0 ? `${artifacts.length} file(s)` : 'done')
    }
    return {
      text: res.text.trim(),
      ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
      artifacts,
    }
  } catch (error: unknown) {
    if ((error as Error)?.name === 'AbortError' || handle.signal.aborted) {
      handle.cancel()
    } else {
      handle.fail('skill_failed')
    }
    throw error
  }
}

function formatSkillToolOutput(title: string, res: RunUpstreamSkillResult, localImages: boolean): string {
  const lines: string[] = []
  let text = res.text
  if (localImages) {
    // Only verified local files are deliverables. Raw CLI prose can include
    // signed downloads and mirrors rejected by the reference hash filter.
    if (!res.artifacts.length) {
      return `${title}：未获得可交付的图片文件。请先核对上游结果与积分消耗，不要自动重试。`
    }
    text = cleanImageCaption(text)
  }
  if (text !== '') lines.push(text)
  if (res.artifacts.length > 0) {
    lines.push('')
    lines.push(`### ${title} 产物文件`)
    for (const a of res.artifacts) {
      const kb = (a.bytes / 1024).toFixed(1)
      const source = !localImages && a.sourceUrl ? ` (${a.sourceUrl})` : ''
      lines.push(`- [${a.kind.toUpperCase()} .${a.ext} · ${kb} KB] \`${a.localPath}\`${source}`)
    }
  }
  return lines.join('\n').trim() || `${title} 已完成`
}

/**
 * Compile the author-style parameter map into a standard JSON Schema.
 *
 * DSH forwards `tool.parameters` to the model provider verbatim, so a bare
 * property map (or per-property `required` booleans) is rejected by strict
 * OpenAI-compatible gateways with 400 invalid_request_error.
 */
export function compileDshToolParameters(
  parameters: Record<string, DshToolParameterSpec>,
): DshToolParameterSchema {
  const properties: Record<string, DshToolParameterProperty> = {}
  const required: string[] = []
  for (const [key, spec] of Object.entries(parameters)) {
    const { required: isRequired, ...property } = spec
    properties[key] = property
    if (isRequired === true) required.push(key)
  }
  return required.length > 0
    ? { type: 'object', properties, required }
    : { type: 'object', properties }
}

interface ToolDependencies {
  getExtraSkillDirs: () => readonly string[]
  runSkill?: (input: RunUpstreamSkillInput) => Promise<RunUpstreamSkillResult>
  getEnabledGroups?: () => readonly DoubaoSkillGroupId[]
  /** Undefined means discovery has not run. An empty set means no official routes. */
  getAllowedSkillIds?: () => ReadonlySet<string> | undefined
}

/** Build only the static tools, intersecting variants with the observed directory. */
export function buildDoubaoToolSpecs(deps: ToolDependencies): DoubaoSkillToolSpec[] {
  const execSkill = deps.runSkill ?? runUpstreamSkillTurn
  const enabledGroups = deps.getEnabledGroups?.()
  const allowed = deps.getAllowedSkillIds?.()
  const makeTool = (
    name: keyof typeof NATIVE_SKILL_ROUTES,
    description: string,
    parameters: Record<string, DshToolParameterSpec>,
    prepare: (args: Record<string, unknown>, skillId: string, variant: string) => RunUpstreamSkillInput & { title: string },
  ): DoubaoSkillToolSpec | undefined => {
    const { group, parameter, defaultVariant, variants }: NativeSkillRoute = NATIVE_SKILL_ROUTES[name]
    if (enabledGroups && !enabledGroups.includes(group)) return
    const routes = new Map<string, string>()
    for (const [variant, candidates] of Object.entries(variants)) {
      const id = candidates.find(id => OFFICIAL_SKILL_GROUP_MAP[id] === group && (!allowed || allowed.has(id)))
      if (id) routes.set(variant, id)
    }
    if (!routes.size) return

    const schema = compileDshToolParameters(parameters)
    if (parameter) {
      const choices = [...routes.keys()]
      const hasDefault = defaultVariant !== undefined && routes.has(defaultVariant)
      const property = schema.properties[parameter]!
      property.enum = choices
      if (choices.length !== Object.keys(variants).length) {
        property.description = 'One of: ' + choices.join(', ') + (hasDefault ? ' (default: ' + defaultVariant + ').' : '.')
      }
      if (!hasDefault && !schema.required?.includes(parameter)) (schema.required ??= []).push(parameter)
    }

    return {
      group,
      tool: {
        name,
        description,
        parameters: schema,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          // A host may retain descriptors after unregister. Never trust its schema
          // validation, a stale grant, or a session ID supplied by the model.
          const raw = parameter ? args[parameter] : undefined
          const variant = raw === undefined ? defaultVariant : typeof raw === 'string' ? raw.trim().toLowerCase() : undefined
          const skillId = variant && routes.get(variant)
          const live = deps.getAllowedSkillIds?.()
          const enabled = !deps.getEnabledGroups || deps.getEnabledGroups().includes(group)
          if (!enabled || !variant || !skillId || (live && !live.has(skillId))) {
            throw new Error(name + ': skill disabled, unavailable or unsupported variant')
          }
          const extraSkillDirs = deps.getExtraSkillDirs()
          const { title, ...input } = prepare(args, skillId, variant)
          const sessionId = exec?.agent?.session?.id
          const result = await execSkill({
            ...input, extraSkillDirs,
            ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
            ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionId } : {}),
          })
          return formatSkillToolOutput(title, result, input.kind === 'seedream')
        },
      },
    }
  }

  return [
    // ---- Group: creative (default on) ----
    makeTool(
      'doubao_generate_image',
      'Generate a clean watermark-free high-resolution image via Doubao Seedream (text-to-image `image_gen` or pixel-level reference-image editing/fusion `image_edit` with up to 10 reference images) or creative design poster. Saves PNG/JPG locally and returns the path.',
      {
        prompt: { type: 'string', required: true, description: 'Detailed image description or editing instruction (subject, style, lighting, aspect ratio).' },
        referenceImages: { type: 'string', required: false, description: 'Optional: up to 10 reference image local file paths or http(s) URLs (comma/newline separated or JSON array) for Seedream image-to-image editing or multi-image fusion via FileBatchUpload + image_edit.' },
        modelVersion: { type: 'string', required: false, description: 'Optional explicit Seedream version: "seedream_5.5", "seedream_5.0_pro", "seedream_5.0_flash", or "seedream_4.5".' },
        mode: { type: 'string', required: false, description: 'Optional: "seedream" (default) or "design" (poster/cover via doubao-creative-design).' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to copy the generated image into.' },
      },
      (args, skillId, variant) => {
        const prompt = String(args.prompt ?? '').trim()
        const isDesign = variant === 'design'
        const referenceImages = parseReferenceImagesArg(args.referenceImages)
        const modelVersion = typeof args.modelVersion === 'string' && args.modelVersion.trim() !== ''
          ? args.modelVersion.trim()
          : undefined
        let wrapped: string
        if (isDesign) {
          const refBlock = referenceImages.length > 0
            ? `\n参考图（共 ${referenceImages.length} 张，如为本地路径请先调用 FileBatchUpload 上传获取 URL 后作为参考图）：\n${referenceImages.map((r, i) => `${i + 1}. ${r}`).join('\n')}`
            : ''
          wrapped = `请使用豆包官方在线技能「创意设计」(${skillId}) 创作视觉设计图：${prompt}${refBlock}\n生成完成后请给出图片链接。`
        } else {
          wrapped = `请使用豆包官方在线技能 ${skillId}。` + buildCliImagePrompt(prompt, {
            ...(referenceImages.length > 0 ? { referenceImages } : {}),
            ...(modelVersion !== undefined ? { modelVersion } : {}),
          })
        }
        return {
          title: referenceImages.length > 0 ? 'Seedream 参考图生图' : 'Seedream 图像',
          kind: 'seedream',
          label: isDesign
            ? '豆包创意设计'
            : referenceImages.length > 0 ? 'Seedream 参考图生图' : 'Seedream 生图',
          prompt: wrapped,
          expectedArtifacts: ['image'],
          ...(referenceImages.length > 0 ? { referenceImages } : {}),
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
        }
      },
    ),
    makeTool(
      'doubao_generate_video',
      'Generate a native AI video via Doubao Seedance 2.5 (up to 30s flagship video) or Creative Video skill. Downloads MP4 locally when available.',
      {
        prompt: { type: 'string', required: true, description: 'Video prompt describing scene, camera motion, subjects, duration and mood.' },
        mode: { type: 'string', required: false, description: 'Optional: "seedance" (default, seedance-25) or "creative" (doubao-creative-video).' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to save the MP4 file.' },
      },
      (args, skillId, variant) => {
        const prompt = String(args.prompt ?? '').trim()
        const isCreative = variant === 'creative'
        return {
          title: 'Seedance 2.5 视频',
          kind: 'seedance',
          label: isCreative ? '豆包创意视频' : 'Seedance 2.5 视频生成',
          prompt: `请使用豆包官方在线技能 ${skillId} 生成视频：${prompt}。完成后请给出视频下载链接与简要说明。`,
          expectedArtifacts: ['video', 'image'],
          timeoutMs: 360_000,
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
        }
      },
    ),
    makeTool(
      'doubao_generate_music',
      'Generate original songs or instrumental music via Doubao SeedMusic.',
      {
        prompt: { type: 'string', required: true, description: 'Music genre, mood, vocal style, tempo, and optional lyrics.' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to save the audio file.' },
      },
      (args, skillId) => {
        const prompt = String(args.prompt ?? '').trim()
        return {
          title: 'SeedMusic 音频',
          kind: 'seedmusic',
          label: 'SeedMusic 1.0 音乐生成',
          prompt: `请使用豆包官方在线技能 SeedMusic (${skillId}) 创作音乐：${prompt}。完成后请提供音频链接。`,
          expectedArtifacts: ['audio'],
          timeoutMs: 300_000,
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
        }
      },
    ),
    makeTool(
      'doubao_visualize',
      'Create interactive ECharts, deterministic HTML or SVG diagrams (architecture, flowcharts, timelines, data charts) via doubao-visualization.',
      {
        prompt: { type: 'string', required: true, description: 'Data, workflow, architecture or timeline specification to visualize.' },
        outputDir: { type: 'string', required: false, description: 'Optional local directory for HTML/SVG output.' },
      },
      (args, skillId) => {
        const prompt = String(args.prompt ?? '').trim()
        return {
          title: '可视化图表',
          kind: 'visualize',
          label: '豆包可视化图表',
          prompt: `请使用豆包官方在线技能「可视化」(${skillId}) 将以下内容转化为 ECharts 或清晰 HTML/SVG 可视化：${prompt}`,
          expectedArtifacts: ['web', 'image'],
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
        }
      },
    ),

    // ---- Group: mediakit (default on) ----
    makeTool(
      'doubao_mediakit',
      'Process images, videos or audio via Doubao AI MediaKit (bg-removal, OCR, compress, face blur, subtitle gen/erase, enhance, matting, audio transcription).',
      {
        mediaType: { type: 'string', required: true, description: '"image" (byted-mediakit-image), "video" (byted-mediakit-video), or "audio" (byted-mediakit-audio).' },
        instruction: { type: 'string', required: true, description: 'Operation to perform and input file path/URL.' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to copy processed outputs into.' },
      },
      (args, skillId, mediaType) => {
        const expected: DoubaoArtifactKind[] = mediaType === 'video' ? ['video'] : mediaType === 'audio' ? ['audio'] : ['image']
        return {
          title: 'AI MediaKit 处理',
          kind: 'mediakit',
          label: `AI MediaKit (${mediaType})`,
          prompt: `请使用豆包官方在线技能 ${skillId} 完成以下媒体处理任务：${String(args.instruction ?? '').trim()}`,
          expectedArtifacts: expected,
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
        }
      },
    ),

    // ---- Group: office (default on) ----
    makeTool(
      'doubao_office_doc',
      'Create, edit or analyze Office deliverables via Doubao official skills: PPT, Word, PDF, Spreadsheet (sheet) or single-page HTML.',
      {
        format: { type: 'string', required: true, description: 'Target format: "ppt", "word", "pdf", "sheet", or "html".' },
        instruction: { type: 'string', required: true, description: 'Detailed content outline, requirements or input file instructions.' },
        outputDir: { type: 'string', required: false, description: 'Optional local directory to save generated files.' },
      },
      (args, skillId, fmt) => {
        return {
          title: `${fmt.toUpperCase()} 文档`,
          kind: 'office',
          label: `豆包办公文档 (${fmt.toUpperCase()})`,
          prompt: `请使用豆包官方在线技能 ${skillId} 完成以下办公文档任务：${String(args.instruction ?? '').trim()}`,
          expectedArtifacts: ['document', 'web'],
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
        }
      },
    ),

    // ---- Opt-in Group: lark ----
    makeTool(
      'doubao_lark_action',
      'Access Lark/Feishu workspace via Doubao official skills (doc, base, wiki, drive, whiteboard, meeting, task, markdown, enterprise-search).',
      {
        domain: { type: 'string', required: true, description: 'One of: doc, base, wiki, drive, whiteboard, meeting, meeting-realtime, task, markdown, enterprise-search.' },
        instruction: { type: 'string', required: true, description: 'Query or operation to perform in Lark/Feishu.' },
      },
      (args, skillId, domain) => {
        return {
          title: '飞书协作',
          kind: 'lark',
          label: `飞书协作 (${domain})`,
          prompt: `请使用豆包官方在线技能 ${skillId} 执行以下飞书/企业知识任务：${String(args.instruction ?? '').trim()}`,
        }
      },
    ),

    // ---- Opt-in Group: browser ----
    makeTool(
      'doubao_browser_agent',
      'Run browser automation tasks (navigate, read, click, fill forms, download) via Doubao browser-use-automation skill.',
      {
        instruction: { type: 'string', required: true, description: 'URL and concrete steps to perform in the browser.' },
      },
      (args, skillId) => {
        return {
          title: '浏览器自动化',
          kind: 'browser',
          label: '豆包浏览器自动化',
          prompt: `请使用豆包官方在线技能「操作浏览器」(${skillId}) 完成任务：${String(args.instruction ?? '').trim()}`,
        }
      },
    ),

    // ---- Opt-in Group: cron ----
    makeTool(
      'doubao_cron',
      'Create, list, update or delete Doubao cloud scheduled tasks via doubao-cron-scheduler.',
      {
        instruction: { type: 'string', required: true, description: 'Schedule action (list/create/update/delete) and details.' },
      },
      (args, skillId) => {
        return {
          title: '云端定时任务',
          kind: 'cron',
          label: '豆包云端定时任务',
          prompt: `请使用豆包官方在线技能「定时任务」(${skillId}) 处理：${String(args.instruction ?? '').trim()}`,
        }
      },
    ),

    // ---- Opt-in Group: giftcard (strict two-step confirmation!) ----
    makeTool(
      'doubao_redeem_gift_card',
      'Check a Doubao subscription gift card code and optionally redeem it after explicit user confirmation (`confirm: true`).',
      {
        code: { type: 'string', required: true, description: 'Gift card redemption code or local QR image path.' },
        confirm: { type: 'boolean', required: false, description: 'Must be true ONLY after the user explicitly confirms redeeming the inspected plan. Defaults to false (query-only).' },
      },
      (args, skillId) => {
        const code = String(args.code ?? '').trim()
        const confirm = args.confirm === true
        const instruction = confirm
          ? `请使用豆包订阅礼品卡兑换技能 (${skillId}) 为当前账号正式兑换礼品卡：${code}（用户已明确确认兑换）。`
          : `请使用豆包订阅礼品卡兑换技能 (${skillId}) 仅查询以下礼品卡的可用状态与对应套餐，严禁直接执行兑换：${code}。`
        return {
          title: confirm ? '礼品卡兑换' : '礼品卡查询',
          kind: 'giftcard',
          label: confirm ? '礼品卡兑换' : '礼品卡查询',
          prompt: instruction,
        }
      },
    ),
  ].filter(spec => spec !== undefined)
}

/**
 * Mount a reactive DSH tools controller that registers/unregisters Doubao
 * upstream tools whenever `enabledSkillGroups` changes. Safe when `ctx.tools`
 * is absent on the host.
 */
export function attachDoubaoDshTools(
  ctx: {
    inject?(names: string[], apply: (childCtx: never) => void): void
    logger?: { warn?(msg: string, err?: unknown): void }
  },
  deps: Pick<ToolDependencies, 'getExtraSkillDirs' | 'runSkill'> & { getEnabledGroups: () => readonly DoubaoSkillGroupId[] },
): { sync: () => void; dispose: () => void } {
  let toolsService: DshToolsServiceLike | undefined
  let activeDisposers: Array<() => void> = []
  let disposed = false
  let directoryKey: string | undefined
  let allowed: ReadonlySet<string> | undefined
  let unwatch: (() => void) | undefined

  const clearRegistrations = (): void => {
    for (const d of activeDisposers.splice(0)) {
      try { d() } catch { /* already released */ }
    }
  }

  const sync = (): void => {
    if (disposed || !toolsService) return
    const key = skillDirectoryKey(normalizeSkillDirs(deps.getExtraSkillDirs()))
    if (key !== directoryKey) {
      unwatch?.()
      directoryKey = key
      allowed = undefined
      // watchCliSkills synchronously replays a cached view. Do not register twice.
      let subscribing = true
      unwatch = watchCliSkills(key, (view, replayAllowed) => {
        if (disposed || directoryKey !== key) return
        allowed = allowedOfficialSkillIds(view, allowed ?? replayAllowed)
        if (!subscribing) sync()
      })
      subscribing = false
    }
    clearRegistrations()
    const service = toolsService
    const specs = buildDoubaoToolSpecs({
      ...deps,
      getAllowedSkillIds: () => allowed,
      getExtraSkillDirs: () => {
        const dirs = normalizeSkillDirs(deps.getExtraSkillDirs())
        if (disposed || service !== toolsService || directoryKey !== key || skillDirectoryKey(dirs) !== key) {
          throw new Error('Doubao skill directory changed or tools detached')
        }
        return dirs
      },
    })
    for (const spec of specs) {
      try {
        const release = service.register(spec.tool)
        if (typeof release === 'function') activeDisposers.push(release)
      } catch (error: unknown) {
        ctx.logger?.warn?.(`dsh-connect-doubao: failed to register DSH tool "${spec.tool.name}"`, error)
      }
    }
  }

  const detach = (): void => {
    toolsService = undefined
    unwatch?.()
    unwatch = undefined
    directoryKey = undefined
    clearRegistrations()
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (toolsCtx: never) => {
        const child = toolsCtx as unknown as {
          tools?: DshToolsServiceLike
          effect?: (fn: () => () => void) => void
        }
        if (disposed || child.tools === undefined || typeof child.tools.register !== 'function') return
        const service = child.tools
        toolsService = service
        sync()
        if (typeof child.effect === 'function') {
          child.effect.call(toolsCtx, () => () => {
            if (toolsService === service) detach()
          })
        }
      })
    } catch (error: unknown) {
      ctx.logger?.warn?.('dsh-connect-doubao: tools service injection skipped', error)
    }
  }

  return {
    sync,
    dispose: () => {
      disposed = true
      detach()
    },
  }
}
