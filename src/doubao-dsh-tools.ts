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
import type { DoubaoSkillGroupId } from './doubao-config.ts'
import {
  collectSessionImageUris,
  enqueueCliTurn,
  runCliStreamTurn,
  toCliUpstreamError,
} from './doubao-cli-upstream.ts'
import {
  downloadAndPersistArtifacts,
  extractArtifactUrls,
  type DoubaoArtifact,
  type DoubaoArtifactKind,
} from './doubao-artifacts.ts'
import { buildSkillDirArgs } from './doubao-skills.ts'
import { getDoubaoTaskTracker } from './doubao-tasks.ts'

export interface DshToolParameterSpec {
  type: 'string' | 'boolean' | 'number'
  required?: boolean
  description: string
}

export interface DshToolDescriptor {
  name: string
  description: string
  parameters: Record<string, DshToolParameterSpec>
  output: {
    schema: { type: 'string' }
    render: (_args: Record<string, unknown>, value: string) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: Record<string, unknown>, exec?: { signal?: AbortSignal }) => Promise<string>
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
  expectedArtifacts?: readonly DoubaoArtifactKind[]
  targetDir?: string
  extraSkillDirs?: readonly string[]
  permissionMode?: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface RunUpstreamSkillResult {
  text: string
  sessionId?: string
  artifacts: DoubaoArtifact[]
}

/** Execute one official Doubao CLI skill turn with live task tracking & artifact harvesting. */
export async function runUpstreamSkillTurn(input: RunUpstreamSkillInput): Promise<RunUpstreamSkillResult> {
  const tracker = getDoubaoTaskTracker()
  const handle = tracker.start(input.kind, input.label, input.signal)
  try {
    const extraArgs = buildSkillDirArgs(input.extraSkillDirs)
    const res = await enqueueCliTurn(() => runCliStreamTurn({
      prompt: input.prompt,
      modelId: '9',
      permissionMode: input.permissionMode ?? 'always_allow',
      timeoutMs: input.timeoutMs ?? 240_000,
      signal: handle.signal,
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
    }), handle.signal)

    if (!res.ok) {
      const err = toCliUpstreamError(res.errorText, { timeout: res.exitCode === null })
      handle.fail(err.message)
      throw err
    }

    let artifacts: DoubaoArtifact[] = []
    if (input.expectedArtifacts !== undefined && input.expectedArtifacts.length > 0) {
      const trajUrls = res.sessionId !== undefined ? collectSessionImageUris(res.sessionId) : []
      const textUrls = extractArtifactUrls(res.text, res.events)
      const candidates = [...new Set([...trajUrls, ...textUrls])]
      if (candidates.length > 0) {
        artifacts = await downloadAndPersistArtifacts(candidates, {
          expectedKinds: input.expectedArtifacts,
          ...(input.targetDir !== undefined ? { targetDir: input.targetDir } : {}),
          signal: handle.signal,
        })
      }
    }

    handle.complete(artifacts.length > 0 ? `${artifacts.length} file(s)` : 'done')
    return {
      text: res.text.trim(),
      ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
      artifacts,
    }
  } catch (error: unknown) {
    if ((error as Error)?.name === 'AbortError' || handle.signal.aborted) {
      handle.cancel()
    } else {
      handle.fail((error as Error)?.message ?? String(error))
    }
    throw error
  }
}

function formatSkillToolOutput(title: string, res: RunUpstreamSkillResult): string {
  const lines: string[] = []
  if (res.text !== '') lines.push(res.text)
  if (res.artifacts.length > 0) {
    lines.push('')
    lines.push(`### ${title} 产物文件`)
    for (const a of res.artifacts) {
      const kb = (a.bytes / 1024).toFixed(1)
      lines.push(`- [${a.kind.toUpperCase()} .${a.ext} · ${kb} KB] \`${a.localPath}\`${a.sourceUrl ? ` (${a.sourceUrl})` : ''}`)
    }
  }
  return lines.join('\n').trim() || `${title} 已完成`
}

/** Build the complete catalog of Doubao upstream DSH tool definitions. */
export function buildDoubaoToolSpecs(deps: {
  getExtraSkillDirs: () => readonly string[]
  runSkill?: (input: RunUpstreamSkillInput) => Promise<RunUpstreamSkillResult>
}): DoubaoSkillToolSpec[] {
  const execSkill = deps.runSkill ?? runUpstreamSkillTurn
  const makeTool = (
    group: DoubaoSkillGroupId,
    name: string,
    description: string,
    parameters: Record<string, DshToolParameterSpec>,
    execute: (args: Record<string, unknown>, exec?: { signal?: AbortSignal }) => Promise<string>,
  ): DoubaoSkillToolSpec => ({
    group,
    tool: {
      name,
      description,
      parameters,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute,
    },
  })

  return [
    // ---- Group: creative (default on) ----
    makeTool(
      'creative',
      'doubao_generate_image',
      'Generate a clean watermark-free high-resolution image via Doubao Seedream (or creative design poster). Saves PNG/JPG locally and returns the path.',
      {
        prompt: { type: 'string', required: true, description: 'Detailed image description (subject, style, lighting, aspect ratio).' },
        mode: { type: 'string', required: false, description: 'Optional: "seedream" (default) or "design" (poster/cover via doubao-creative-design).' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to copy the generated image into.' },
      },
      async (args, exec) => {
        const prompt = String(args.prompt ?? '').trim()
        const isDesign = String(args.mode ?? '').toLowerCase() === 'design'
        const wrapped = isDesign
          ? `请使用豆包官方在线技能「创意设计」(doubao-creative-design) 创作视觉设计图：${prompt}。生成完成后请给出图片链接。`
          : `请使用豆包自带的图像生成能力（文生图 Seedream）画一张图：${prompt}。不要使用任何本地脚本技能，直接生成图片并给出图片链接。`
        const res = await execSkill({
          kind: 'seedream',
          label: isDesign ? '豆包创意设计' : 'Seedream 生图',
          prompt: wrapped,
          expectedArtifacts: ['image'],
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('Seedream 图像', res)
      },
    ),
    makeTool(
      'creative',
      'doubao_generate_video',
      'Generate a native AI video via Doubao Seedance 2.5 (up to 30s flagship video) or Creative Video skill. Downloads MP4 locally when available.',
      {
        prompt: { type: 'string', required: true, description: 'Video prompt describing scene, camera motion, subjects, duration and mood.' },
        mode: { type: 'string', required: false, description: 'Optional: "seedance" (default, seedance-25) or "creative" (doubao-creative-video).' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to save the MP4 file.' },
      },
      async (args, exec) => {
        const prompt = String(args.prompt ?? '').trim()
        const isCreative = String(args.mode ?? '').toLowerCase() === 'creative'
        const skillId = isCreative ? 'doubao-creative-video' : 'seedance-25'
        const res = await execSkill({
          kind: 'seedance',
          label: isCreative ? '豆包创意视频' : 'Seedance 2.5 视频生成',
          prompt: `请使用豆包官方在线技能 ${skillId} 生成视频：${prompt}。完成后请给出视频下载链接与简要说明。`,
          expectedArtifacts: ['video', 'image'],
          timeoutMs: 360_000,
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('Seedance 2.5 视频', res)
      },
    ),
    makeTool(
      'creative',
      'doubao_generate_music',
      'Generate original songs or instrumental music via Doubao SeedMusic 1.0 (seed-music-doubao).',
      {
        prompt: { type: 'string', required: true, description: 'Music genre, mood, vocal style, tempo, and optional lyrics.' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to save the audio file.' },
      },
      async (args, exec) => {
        const prompt = String(args.prompt ?? '').trim()
        const res = await execSkill({
          kind: 'seedmusic',
          label: 'SeedMusic 1.0 音乐生成',
          prompt: `请使用豆包官方在线技能 SeedMusic 1.0 (seed-music-doubao) 创作音乐：${prompt}。完成后请提供音频链接。`,
          expectedArtifacts: ['audio'],
          timeoutMs: 300_000,
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('SeedMusic 音频', res)
      },
    ),
    makeTool(
      'creative',
      'doubao_visualize',
      'Create interactive ECharts, deterministic HTML or SVG diagrams (architecture, flowcharts, timelines, data charts) via doubao-visualization.',
      {
        prompt: { type: 'string', required: true, description: 'Data, workflow, architecture or timeline specification to visualize.' },
        outputDir: { type: 'string', required: false, description: 'Optional local directory for HTML/SVG output.' },
      },
      async (args, exec) => {
        const prompt = String(args.prompt ?? '').trim()
        const res = await execSkill({
          kind: 'visualize',
          label: '豆包可视化图表',
          prompt: `请使用豆包官方在线技能「可视化」(doubao-visualization) 将以下内容转化为 ECharts 或清晰 HTML/SVG 可视化：${prompt}`,
          expectedArtifacts: ['web', 'image'],
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('可视化图表', res)
      },
    ),

    // ---- Group: mediakit (default on) ----
    makeTool(
      'mediakit',
      'doubao_mediakit',
      'Process images, videos or audio via Doubao AI MediaKit (bg-removal, OCR, compress, face blur, subtitle gen/erase, enhance, matting, audio transcription).',
      {
        mediaType: { type: 'string', required: true, description: '"image" (byted-mediakit-image), "video" (byted-mediakit-video), or "audio" (doubao-record).' },
        instruction: { type: 'string', required: true, description: 'Operation to perform and input file path/URL.' },
        outputDir: { type: 'string', required: false, description: 'Optional local folder to copy processed outputs into.' },
      },
      async (args, exec) => {
        const mediaType = String(args.mediaType ?? 'image').toLowerCase()
        const skillId = mediaType === 'video'
          ? 'byted-mediakit-video'
          : mediaType === 'audio'
            ? 'doubao-record'
            : 'byted-mediakit-image'
        const expected: DoubaoArtifactKind[] = mediaType === 'video' ? ['video'] : mediaType === 'audio' ? ['audio'] : ['image']
        const res = await execSkill({
          kind: 'mediakit',
          label: `AI MediaKit (${mediaType})`,
          prompt: `请使用豆包官方在线技能 ${skillId} 完成以下媒体处理任务：${String(args.instruction ?? '').trim()}`,
          expectedArtifacts: expected,
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('AI MediaKit 处理', res)
      },
    ),

    // ---- Group: office (default on) ----
    makeTool(
      'office',
      'doubao_office_doc',
      'Create, edit or analyze Office deliverables via Doubao official skills: PPT, Word, PDF, Spreadsheet (sheet) or single-page HTML.',
      {
        format: { type: 'string', required: true, description: 'Target format: "ppt", "word", "pdf", "sheet", or "html".' },
        instruction: { type: 'string', required: true, description: 'Detailed content outline, requirements or input file instructions.' },
        outputDir: { type: 'string', required: false, description: 'Optional local directory to save generated files.' },
      },
      async (args, exec) => {
        const fmt = String(args.format ?? 'ppt').toLowerCase()
        const skillMap: Record<string, string> = { ppt: 'ppt', word: 'word', pdf: 'pdf', sheet: 'sheet', html: 'html' }
        const skillId = skillMap[fmt] ?? 'ppt'
        const res = await execSkill({
          kind: 'office',
          label: `豆包办公文档 (${fmt.toUpperCase()})`,
          prompt: `请使用豆包官方在线技能 ${skillId} 完成以下办公文档任务：${String(args.instruction ?? '').trim()}`,
          expectedArtifacts: ['document', 'web'],
          ...(typeof args.outputDir === 'string' && args.outputDir.trim() !== '' ? { targetDir: args.outputDir.trim() } : {}),
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput(`${fmt.toUpperCase()} 文档`, res)
      },
    ),

    // ---- Opt-in Group: lark ----
    makeTool(
      'lark',
      'doubao_lark_action',
      'Access Lark/Feishu workspace via Doubao official skills (doc, base, wiki, drive, whiteboard, meeting, task, markdown, enterprise-search).',
      {
        domain: { type: 'string', required: true, description: 'One of: doc, base, wiki, drive, whiteboard, meeting, meeting-realtime, task, markdown, enterprise-search.' },
        instruction: { type: 'string', required: true, description: 'Query or operation to perform in Lark/Feishu.' },
      },
      async (args, exec) => {
        const domain = String(args.domain ?? 'doc').toLowerCase()
        const skillId = domain === 'enterprise-search' ? 'doubao-enterprise-search' : `lark-${domain}`
        const res = await execSkill({
          kind: 'lark',
          label: `飞书协作 (${domain})`,
          prompt: `请使用豆包官方在线技能 ${skillId} 执行以下飞书/企业知识任务：${String(args.instruction ?? '').trim()}`,
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('飞书协作', res)
      },
    ),

    // ---- Opt-in Group: browser ----
    makeTool(
      'browser',
      'doubao_browser_agent',
      'Run browser automation tasks (navigate, read, click, fill forms, download) via Doubao browser-use-automation skill.',
      {
        instruction: { type: 'string', required: true, description: 'URL and concrete steps to perform in the browser.' },
      },
      async (args, exec) => {
        const res = await execSkill({
          kind: 'browser',
          label: '豆包浏览器自动化',
          prompt: `请使用豆包官方在线技能「操作浏览器」(browser-use-automation) 完成任务：${String(args.instruction ?? '').trim()}`,
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('浏览器自动化', res)
      },
    ),

    // ---- Opt-in Group: cron ----
    makeTool(
      'cron',
      'doubao_cron',
      'Create, list, update or delete Doubao cloud scheduled tasks via doubao-cron-scheduler.',
      {
        instruction: { type: 'string', required: true, description: 'Schedule action (list/create/update/delete) and details.' },
      },
      async (args, exec) => {
        const res = await execSkill({
          kind: 'cron',
          label: '豆包云端定时任务',
          prompt: `请使用豆包官方在线技能「定时任务」(doubao-cron-scheduler) 处理：${String(args.instruction ?? '').trim()}`,
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput('云端定时任务', res)
      },
    ),

    // ---- Opt-in Group: giftcard (strict two-step confirmation!) ----
    makeTool(
      'giftcard',
      'doubao_redeem_gift_card',
      'Check a Doubao subscription gift card code and optionally redeem it after explicit user confirmation (`confirm: true`).',
      {
        code: { type: 'string', required: true, description: 'Gift card redemption code or local QR image path.' },
        confirm: { type: 'boolean', required: false, description: 'Must be true ONLY after the user explicitly confirms redeeming the inspected plan. Defaults to false (query-only).' },
      },
      async (args, exec) => {
        const code = String(args.code ?? '').trim()
        const confirm = args.confirm === true
        const instruction = confirm
          ? `请使用豆包订阅礼品卡兑换技能 (gift-card-redemption) 为当前账号正式兑换礼品卡：${code}（用户已明确确认兑换）。`
          : `请使用豆包订阅礼品卡兑换技能 (gift-card-redemption) 仅查询以下礼品卡的可用状态与对应套餐，严禁直接执行兑换：${code}。`
        const res = await execSkill({
          kind: 'giftcard',
          label: confirm ? '礼品卡兑换' : '礼品卡查询',
          prompt: instruction,
          extraSkillDirs: deps.getExtraSkillDirs(),
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return formatSkillToolOutput(confirm ? '礼品卡兑换' : '礼品卡查询', res)
      },
    ),
  ]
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
  deps: {
    getEnabledGroups: () => readonly DoubaoSkillGroupId[]
    getExtraSkillDirs: () => readonly string[]
    runSkill?: (input: RunUpstreamSkillInput) => Promise<RunUpstreamSkillResult>
  },
): { sync: () => void; dispose: () => void } {
  let toolsService: DshToolsServiceLike | undefined
  let activeDisposers: Array<() => void> = []
  let disposed = false

  const clearRegistrations = (): void => {
    for (const d of activeDisposers.splice(0)) {
      try { d() } catch { /* already released */ }
    }
  }

  const sync = (): void => {
    clearRegistrations()
    if (disposed || toolsService === undefined) return
    const enabled = new Set<DoubaoSkillGroupId>(deps.getEnabledGroups())
    const specs = buildDoubaoToolSpecs({
      getExtraSkillDirs: deps.getExtraSkillDirs,
      ...(deps.runSkill !== undefined ? { runSkill: deps.runSkill } : {}),
    })
    for (const spec of specs) {
      if (!enabled.has(spec.group)) continue
      try {
        const release = toolsService.register(spec.tool)
        if (typeof release === 'function') activeDisposers.push(release)
      } catch (error: unknown) {
        ctx.logger?.warn?.(`dsh-connect-doubao: failed to register DSH tool "${spec.tool.name}"`, error)
      }
    }
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (toolsCtx: never) => {
        const child = toolsCtx as unknown as {
          tools?: DshToolsServiceLike
          effect?: (fn: () => () => void) => void
        }
        if (child.tools === undefined || typeof child.tools.register !== 'function') return
        toolsService = child.tools
        sync()
        if (typeof child.effect === 'function') {
          child.effect.call(toolsCtx, () => () => {
            clearRegistrations()
            if (toolsService === child.tools) toolsService = undefined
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
      clearRegistrations()
      toolsService = undefined
    },
  }
}
