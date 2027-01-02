import { readFileSync } from 'node:fs'
/**
 * Shared Doubao model metadata. The CLI supplies ids, names, the account
 * default and per-model efforts. Desktop menu data can enrich those records
 * but must never add or remove a CLI model. Keep ids as opaque strings.
 *
 * @module dsh-connect-doubao/catalog
 */

/** Provider route id this bundle owns. */
export const DOUBAO_PROVIDER = 'doubao'

/** Shown in the DSH model picker. */
export const DOUBAO_PROVIDER_DISPLAY_NAME = '豆包（Doubao）'

/**
 * How much context a Doubao conversation holds, in tokens.
 *
 * NOT 256k. Doubao's real ceiling is on the request BODY: 262,144 UTF-8 bytes,
 * measured 2026-11-22 (262,144 ASCII characters pass, 262,145 fail). The
 * server answers an oversized body with 710020202 "common invalid param", not
 * with a context-length error, so a window that merely *looks* like 256k
 * silently breaks the host's compaction: it would let history grow to a
 * threshold of ~158k tokens — roughly 475 KB of Chinese — and every request
 * past the byte wall fails with no way back.
 *
 * The estimator prices whitespace at 0.25 tokens/char, i.e. the worst case is
 * 4 UTF-8 bytes per token. The host's default compaction trigger for this
 * window is `min(W × 0.8, W − O − 65536)` = 54,272 tokens, i.e. 217,088 bytes
 * in the worst case — under the 262,144-byte wall with room for the tool
 * contract. A smaller window is NOT safe: at 64k the default headroom alone
 * (65,536) exceeds `W − O`, the compaction policy fails to resolve, and no
 * automatic compaction runs at all.
 *
 * The shim's own byte-budget fitter is the backstop when this still overflows.
 */
export const DOUBAO_CONTEXT_WINDOW = 256_000

/** Upstream `total_window_size` for `person-*` third-party models on Doubao (measured 2026-12-29). */
export const DOUBAO_PERSON_MODEL_WINDOW = 300_000

/**
 * Default ratio of `total_window_size` where Doubao's server-side auto-compaction
 * (`MemoryEventTool`) fires when `memory_profile` has no explicit trigger suffix.
 * Derived directly from upstream `memory_profile: "300k_230"` (`230 / 300 ≈ 0.7667`).
 */
export const DOUBAO_SERVER_COMPACT_RATIO = 230 / 300

/**
 * Estimated hidden token overhead inside Doubao CLI's own cloud session
 * (`system_prompt` + built-in `tools` + loaded `skills`) not visible in DSH's
 * inbound `messages`. Used when upstream does not emit `context_window_usage`.
 */
export const DEFAULT_CLI_HIDDEN_OVERHEAD_TOKENS = 24_000

/** Approximate per-continuation-turn prompt note overhead accumulated on the CLI thread. */
export const CONTINUATION_NOTE_OVERHEAD_TOKENS = 250

/** Upper bound on modeled continuation-note accumulation. */
export const MAX_CONTINUATION_OVERHEAD_TOKENS = 20_000

/**
 * Output ceiling, in tokens.
 *
 * Deliberately modest: the compaction trigger is `W − O − headroom`, so a
 * large reservation here would shrink the usable input window for no gain —
 * Doubao's subscription quota, not this number, is the real bound on replies.
 */
export const DOUBAO_MAX_TOKENS = 8_192

// Legacy HTTP protocol constants retained for consumers of the public API.
// The CLI/ACP transport does not send agent_mode or handle tool_local commands.
export const CHAT_AGENT_MODE = 2
export const TASK_AGENT_MODE = 1
export const TASK_RUNTIME_CLOUD_VM = 1
export const TASK_RUNTIME_LOCAL_PC = 2
export const TASK_SANDBOX_AUTH_ALLOW_ALL = 2

/**
 * A reasoning-effort level.
 *
 * `level` is Doubao's own ordinal and maps onto the wire as
 * `reasoning_effort` and `need_deep_think = 10000 + level`.
 *
 * `level` IS Doubao's `reasoning_effort` — the two are the same number, not two
 * parallel scales. It also feeds `need_deep_think = 10000 + level` and
 * `ext.use_deep_think`. So 高 is `reasoning_effort: 5` AND
 * `need_deep_think: 10005`; there is no separate "tier" numbering anywhere.
 *
 * All three values were read off the running desktop app by diffing the config
 * it re-serialises when the level is switched (M8 续二). They are not inferred
 * and not extrapolated from a pattern.
 */
export interface DoubaoReasoningLevel {
  /**
   * DSH-facing label. The named levels are `minimal|low|mid|high|xhigh|max`,
   * but the client menu is not limited to them (自动 publishes 中 at ordinal 8), so
   * an unnamed ordinal carries its own decimal spelling instead of being dropped.
   */
  id: 'minimal' | 'low' | 'mid' | 'high' | 'xhigh' | 'max' | (string & {})
  name: string
  /** The value sent as `reasoning_effort`; also `need_deep_think - 10000`. */
  level: number
  /** True when `level` was observed on the running client. */
  verified: boolean
}

export const DOUBAO_REASONING_LEVELS: readonly DoubaoReasoningLevel[] = [
  { id: 'minimal', name: '极低', level: 2, verified: false },
  { id: 'low',  name: '低', level: 3, verified: true },
  { id: 'mid',  name: '中', level: 4, verified: true },
  { id: 'high', name: '高', level: 5, verified: true },
  // 6 and 7 are declared by the client's own menu for the newer models
  // (DeepSeek / Kimi / 2.1 Max all publish 极高 / 最高). Not yet observed on a
  // completed request, so `verified` stays false and the probe reports it.
  { id: 'xhigh', name: '极高', level: 6, verified: false },
  { id: 'max',   name: '最高', level: 7, verified: false },
]

/** The level used when a request names none. Verified on the wire. */
export const DEFAULT_REASONING_LEVEL_ID = 'high'

/** Reasoning level for an id, falling back to the default. */
export function findReasoningLevel(id: string | undefined): DoubaoReasoningLevel {
  const known = DOUBAO_REASONING_LEVELS.find((level) => level.id === id)
  if (known !== undefined) return known
  // A bare ordinal. The client menu is not limited to the rungs this catalog
  // names: 自动 publishes 中 at 8, and collapsing that to the default would send
  // 高 instead of the level the user actually picked.
  if (id !== undefined && /^\d{1,3}$/.test(id)) {
    const ordinal = Number(id)
    const named = DOUBAO_REASONING_LEVELS.find((level) => level.level === ordinal)
    if (named !== undefined) return named
    return { id, name: String(ordinal), level: ordinal, verified: false }
  }
  return DOUBAO_REASONING_LEVELS.find((level) => level.id === DEFAULT_REASONING_LEVEL_ID)!
}

/** The catalog entry for a wire ordinal, or undefined for one it does not know. */
export function reasoningLevelOf(ordinal: number | undefined): DoubaoReasoningLevel | undefined {
  if (ordinal === undefined) return undefined
  return DOUBAO_REASONING_LEVELS.find((level) => level.level === ordinal)
}

/**
 * The wire spelling of an ordinal.
 *
 * `model_extra_params.reasoning_effort` for 2.1 Lite is a STRING in the captured
 * request, and that string is the level's name-id, not its number. An ordinal
 * with no catalog entry falls back to its own decimal form, so a level Doubao
 * adds later still travels instead of snapping back to 高.
 */
export function levelIdOf(ordinal: number): string {
  return reasoningLevelOf(ordinal)?.id ?? String(ordinal)
}

/**
 * `need_deep_think` / `ext.use_deep_think` — the 深度思考 switch.
 *
 * CDP-captured 2026-10-23, the same conversation sent with the switch OFF and ON:
 *
 *   off →  option.need_deep_think: 0   ext.use_deep_think: "0"
 *   on  →  option.need_deep_think: 3   ext.use_deep_think: "3"
 *
 * `3` is what the switch sends — NOT `10000 + reasoning_effort`. That shape
 * (10005 at 高) was this plugin's own invention, and sending it produced no
 * thinking at all: every frame still carried `block_type: 10000` and the reply
 * agent was `pc_general_nocot_agent` (no-CoT).
 *
 * The two axes are independent: effort still travels as `reasoning_effort`
 * 3/4/5, while this flag only says whether the model may think before answering.
 */
export const DEEP_THINK_OFF = 0
export const DEEP_THINK_ON = 3

/** `need_deep_think` value for the switch state. */
export function needDeepThinkValue(deepThink: boolean): number {
  return deepThink ? DEEP_THINK_ON : DEEP_THINK_OFF
}

/* ------------------------------------------------------------------ *
 * Skills — the capability axis, separate from the model axis
 * ------------------------------------------------------------------ */

/**
 * Doubao's skill table, transcribed verbatim from the client bundle
 * (`{FreeChat:0, SkillWrite:2, SkillImageGen:3, …}`), not inferred.
 *
 * `skill_id` is the decimal string of `skill_type`; the two are ALWAYS the same
 * number, which is why a plain turn carries `{"skill_id":"0","skill_type":0}`.
 * On the wire it is a JSON STRING inside `ext.input_skill`.
 *
 * There is no separate HTTP endpoint for text-to-image in the client — the only
 * generation URL is `/creativity/canvas/exec`, which is the image EDITOR
 * (cutout / outpaint / layer split). So a skill turn must go through
 * `/chat/completion`, and it does: verified 2026-11-02, `skill_type: 3` returns
 * real `rc_gen_image/*.jpeg` artefacts from Seedream 5.0.
 */
export const DOUBAO_SKILLS = {
  freeChat: 0,
  write: 2,
  imageGen: 3,
  search: 4,
  translate: 5,
  read: 6,
  webpage: 7,
  deepSearch: 8,
  musicGen: 9,
  edu: 11,
  codeInterpreter: 13,
  codeAssistant: 16,
  videoGeneration: 17,
  aiPPT: 18,
} as const

export type DoubaoSkillName = keyof typeof DOUBAO_SKILLS

/** The `ext.input_skill` JSON string for a skill; undefined means plain chat. */
export function inputSkillOf(skill: DoubaoSkillName | undefined): string | undefined {
  if (skill === undefined || skill === 'freeChat') return undefined
  const type = DOUBAO_SKILLS[skill]
  return JSON.stringify({ skill_id: String(type), skill_type: type, variables: {} })
}

/**
 * `block_type` of a creation (image-generation) block.
 *
 * Shape, from a captured stream:
 *   content.creation_block.creations[] = {
 *     type: 1,                       // 1 = image
 *     id: "<task id>",
 *     image: { key, status, image_ori{url,width,height}, image_preview{…}, image_thumb{…} }
 *   }
 */
export const CREATION_BLOCK_TYPE = 2074

/**
 * DSH-side alias for "generate an image".
 *
 * NOT a Doubao `model_item_key` — Doubao has no model by this name. Selecting it
 * makes the shim send an ordinary chat turn with `input_skill: imageGen`, and
 * Doubao answers with Seedream. Keeping it in the catalog is what puts 生图 in
 * DSH's model picker without inventing a second UI.
 */
export const DOUBAO_IMAGE_MODEL_ID = 'image-gen'
/**
 * IMAGEGEN_LABEL_OVERLAY: 生图版本名以插件根目录的 image-models.json 为准，
 * 该文件由 doubao_imagemodels.py --sync 从服务端 get_item_conf 生成。
 */
function imageModelLabelFromOverlay(): string | undefined {
  try {
    const url = new URL('../image-models.json', import.meta.url)
    const parsed = JSON.parse(readFileSync(url, 'utf8')) as { label?: unknown }
    return typeof parsed.label === 'string' && parsed.label !== '' ? parsed.label : undefined
  } catch {
    return undefined
  }
}

export const DOUBAO_IMAGE_MODEL_NAME =
  imageModelLabelFromOverlay() ?? '豆包 生图（Seedream 5.5）'

/** Auto is the display fallback, not an instruction to override the CLI default. */
export const DOUBAO_DEFAULT_MODEL_ID = '9'
export const SKILL_CARRIER_MODEL_ID = DOUBAO_DEFAULT_MODEL_ID

export interface DoubaoModelInfo {
  /** CLI model id, or the plugin's image capability alias. */
  id: string
  /** Upstream display name, falling back to the opaque id. */
  name: string
  /**
   * Status badge shown next to the name, exactly as the app renders it.
   * `undefined` when the app shows no badge.
   *
   * Note 「即将下线」 is NOT a property of the Turbo model: the app publishes
   * TWO Turbo entries and only the retiring one carries it.
   */
  badge?: string
  /** Whether to expose reasoning effort controls for this model. */
  reasoning: boolean
  /** True when the model runs in 「工作任务」 (`mode_id: "3"`, `agent_mode: 1`) mode. */
  taskMode?: boolean
  /** True when upstream CLI marks this model as account default (`is_default: true`). */
  isDefault?: boolean
  /**
   * Billing-multiplier tag exactly as the client menu renders it ("0.65x"), or
   * a campaign label ("限时优惠 0.01x").
   *
   * DISPLAY ONLY. The plugin bills nothing and cannot verify what the server will
   * charge, so this is the client's own claim, shown unchanged and attributed.
   */
  rate?: DoubaoModelRate
  /** CLI order. Only a missing menu (not []) permits the verified legacy fallback. */
  reasoningOptions?: readonly DoubaoReasoningOption[]
  /** CLI explicitly accepts the separate 'none' option for turning reasoning off. */
  supportsEffortNone?: boolean
  /** Upstream context window (`total_window_size`) for this model, when known. */
  contextWindow?: number
  /** Upstream memory profile (`model_extra_params.memory_profile`, e.g. `300k_230`, `256k`). */
  memoryProfile?: string
}

/** A menu tag that states a price multiplier or a campaign. */
export interface DoubaoModelRate {
  /** The tag text verbatim, e.g. "0.65x" or "限时优惠 0.01x". */
  text: string
  /** `ratio` is a plain multiplier; `promo` is a campaign label. */
  kind: 'ratio' | 'promo'
}

/** One selectable thinking level, as the client declares it for ONE model. */
export interface DoubaoReasoningOption {
  /** Doubao's ordinal, sent as `reasoning_effort`. */
  level: number
  /** The client's own label for it (低 / 中 / 高 / 极高 / 最高). */
  name: string
}

/**
 * @deprecated Desktop-era entries retained for consumers of the old export.
 * Never merge these into the CLI catalog or use them as an offline menu.
 */
export const DOUBAO_MODELS: readonly DoubaoModelInfo[] = [
  { id: '0', name: '豆包 快速', reasoning: false },
  { id: '3', name: '豆包 2.1 Turbo', badge: '专家', reasoning: true },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', badge: '工作任务', reasoning: true, taskMode: true },
  { id: '5', name: '豆包 2.1 Pro', badge: '工作任务', reasoning: true, taskMode: true },
  { id: '9', name: '自动', badge: '工作任务', reasoning: true, taskMode: true },
  { id: DOUBAO_IMAGE_MODEL_ID, name: DOUBAO_IMAGE_MODEL_NAME, reasoning: false },
]

/** @deprecated Historical desktop exclusions; the CLI can and does offer id 4. */
export const DOUBAO_UNAVAILABLE_MODELS: readonly { id: string; name: string; reason: string }[] = [
  { id: '4', name: '豆包 2.1 Turbo（即将下线）', reason: '客户端已用「即将下线」标注，不引导用户选择' },
]

export interface RawCliModel {
  id?: unknown
  name?: unknown
  efforts?: unknown
  default_effort?: unknown
  is_default?: unknown
}

/** Minimal static fallback used only before any CLI catalog fetch/cache exists. */
export const FALLBACK_CLI_MODELS: ReadonlyArray<{ id: string; name: string; efforts: string[] }> = [
  { id: DOUBAO_DEFAULT_MODEL_ID, name: 'Auto', efforts: ['low', 'medium', 'high'] },
  { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: ['low', 'medium', 'high'] },
  { id: '4', name: 'Doubao 2.1 Turbo', efforts: ['low', 'medium', 'high'] },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', efforts: ['low', 'medium', 'high'] },
  { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
]

function reasoningOptionsForEfforts(efforts: readonly string[]): DoubaoReasoningOption[] {
  const out: DoubaoReasoningOption[] = []
  const seenLevels = new Set<number>()
  for (const e of efforts) {
    const mapped = DOUBAO_REASONING_LEVELS.find(level => level.id === (e === 'medium' ? 'mid' : e))
    if (!mapped || seenLevels.has(mapped.level)) continue
    seenLevels.add(mapped.level)
    out.push({ level: mapped.level, name: mapped.name })
  }
  return out
}

/** Resolve per-model upstream context window (`total_window_size`) with rule fallback. */
export function contextWindowForCliModel(id: string, windowMap?: Record<string, number>): number {
  const fromMenu = windowMap?.[id]
  if (typeof fromMenu === 'number' && Number.isFinite(fromMenu) && fromMenu >= 32_000 && fromMenu <= 2_000_000) {
    return fromMenu
  }
  if (id.startsWith('person-')) return DOUBAO_PERSON_MODEL_WINDOW
  return DOUBAO_CONTEXT_WINDOW
}

/**
 * Resolve the server-side auto-compaction trigger (in total server tokens) from
 * Doubao's `model_extra_params.memory_profile` (e.g. `300k_230` → 230,000),
 * falling back to `DOUBAO_SERVER_COMPACT_RATIO` of `contextWindow`.
 */
export function parseMemoryProfileTrigger(
  memoryProfile: string | undefined,
  contextWindow: number,
): number {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : DOUBAO_CONTEXT_WINDOW
  if (typeof memoryProfile === 'string') {
    const match = /^\s*(\d+)\s*k[_\-:](\d+)\s*k?\s*$/i.exec(memoryProfile)
    if (match) {
      const triggerK = Number(match[2])
      const triggerTokens = triggerK * 1_000
      if (Number.isFinite(triggerTokens) && triggerTokens >= Math.floor(safeWindow * 0.4) && triggerTokens <= Math.floor(safeWindow * 0.95)) {
        return triggerTokens
      }
    }
  }
  return Math.floor(safeWindow * DOUBAO_SERVER_COMPACT_RATIO)
}

export interface CliCompactionThresholdInput {
  contextWindow: number
  memoryProfile?: string
  /** Measured `totalUsed - dshPromptTokens` when upstream reported `context_window_usage`. */
  upstreamOverheadTokens?: number
  /** Warm continuation turns accumulated on this CLI thread since creation/compaction. */
  continuationTurns?: number
  /** Optional DSH default threshold ceiling (defaults to `min(W * 0.9, W - 32768)`). */
  dshDefaultThreshold?: number
}

/**
 * Compute the DSH-side token threshold aligned with Doubao CLI's server auto-compaction.
 *
 * Subtracts Doubao CLI's hidden overhead (`system_prompt` + built-in `tools` + `skills`
 * plus accumulated continuation notes) from the upstream trigger so DSH triggers
 * compaction at the same point CLI would, avoiding double compaction and state drift.
 */
export function cliAlignedCompactionThreshold(input: CliCompactionThresholdInput): number {
  const safeWindow = Number.isFinite(input.contextWindow) && input.contextWindow > 0
    ? Math.floor(input.contextWindow)
    : DOUBAO_CONTEXT_WINDOW
  const serverTrigger = parseMemoryProfileTrigger(input.memoryProfile, safeWindow)
  const baseOverhead = typeof input.upstreamOverheadTokens === 'number'
    && Number.isFinite(input.upstreamOverheadTokens)
    && input.upstreamOverheadTokens >= 0
    ? Math.round(input.upstreamOverheadTokens)
    : DEFAULT_CLI_HIDDEN_OVERHEAD_TOKENS
  const noteOverhead = input.upstreamOverheadTokens !== undefined
    ? 0
    : Math.min(
        MAX_CONTINUATION_OVERHEAD_TOKENS,
        Math.max(0, Math.floor(input.continuationTurns ?? 0)) * CONTINUATION_NOTE_OVERHEAD_TOKENS,
      )
  const dshCeiling = typeof input.dshDefaultThreshold === 'number'
    && Number.isFinite(input.dshDefaultThreshold)
    && input.dshDefaultThreshold > 0
    ? Math.floor(input.dshDefaultThreshold)
    : Math.floor(Math.min(safeWindow * 0.9, Math.max(1, safeWindow - 32_768)))
  const floor = Math.min(dshCeiling, Math.max(48_000, Math.floor(safeWindow * 0.5)))
  const ceiling = Math.min(dshCeiling, serverTrigger)
  return Math.max(floor, Math.min(ceiling, serverTrigger - baseOverhead - noteOverhead))
}

/** Convert raw CLI model list records into plugin `DoubaoModelInfo` entries. */
export function cliCatalogFromRaw(
  rawModels: readonly RawCliModel[],
  windowMap: Record<string, number> = {},
  rateMap: Record<string, DoubaoModelRate> = {},
  memoryProfileMap: Record<string, string> = {},
): {
  models: DoubaoModelInfo[]
  effortsMap: Record<string, string[]>
} {
  const effortsMap: Record<string, string[]> = Object.create(null)
  const out: DoubaoModelInfo[] = []
  for (const raw of rawModels) {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : ''
    if (id === '' || id === DOUBAO_IMAGE_MODEL_ID || Object.hasOwn(effortsMap, id)) continue
    const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id
    const efforts = Array.isArray(raw.efforts)
      ? raw.efforts.filter((e): e is string => typeof e === 'string' && e.trim() !== '').map((e) => e.trim())
      : []
    effortsMap[id] = efforts
    const reasoningOptions = reasoningOptionsForEfforts(efforts)
    const memoryProfile = Object.hasOwn(memoryProfileMap, id) ? memoryProfileMap[id] : undefined
    out.push({
      id,
      name,
      reasoning: reasoningOptions.length > 0,
      ...(efforts.includes('none') ? { supportsEffortNone: true } : {}),
      ...(raw.is_default === true ? { isDefault: true } : {}),
      reasoningOptions,
      contextWindow: contextWindowForCliModel(id, windowMap),
      ...(memoryProfile !== undefined && memoryProfile !== '' ? { memoryProfile } : {}),
      ...(Object.hasOwn(rateMap, id) ? { rate: rateMap[id]! } : {}),
    })
  }
  // Explicit Seedream alias for users who want a dedicated image model entry.
  out.push({ id: DOUBAO_IMAGE_MODEL_ID, name: DOUBAO_IMAGE_MODEL_NAME, reasoning: false, contextWindow: contextWindowForCliModel(DOUBAO_IMAGE_MODEL_ID, windowMap) })
  return { models: out, effortsMap }
}

// Pure helpers have no profile or process dependency. Runtime callers supply
// liveCliModels(); without a snapshot use the same CLI rows as cold startup.
const offlineModels = cliCatalogFromRaw(FALLBACK_CLI_MODELS).models

/** Keep explicit/manual ids intact. Only an omitted model uses the CLI default. */
export function findDoubaoModel(
  id: string | undefined,
  models: readonly DoubaoModelInfo[] = offlineModels,
): DoubaoModelInfo {
  if (id !== undefined && id !== '') {
    return models.find(model => model.id === id) ?? { id, name: id, reasoning: false }
  }
  return models.find(model => model.isDefault && model.id !== DOUBAO_IMAGE_MODEL_ID)
    ?? models.find(model => model.id === DOUBAO_DEFAULT_MODEL_ID)
    ?? models.find(model => model.id !== DOUBAO_IMAGE_MODEL_ID)
    ?? offlineModels.find(model => model.id === DOUBAO_DEFAULT_MODEL_ID)!
}

export function isKnownModelId(id: string | undefined, models: readonly DoubaoModelInfo[] = offlineModels): boolean {
  return id !== undefined && models.some(model => model.id === id)
}

/** A CLI id can coincide with a desktop task id without being a task model. */
export function isTaskModel(id: string | undefined, models: readonly DoubaoModelInfo[] = offlineModels): boolean {
  return id !== undefined && models.some(model => model.id === id && model.taskMode === true)
}

/** Entries as pi-ai-shaped descriptors, for model discovery. */
export interface DiscoveredDoubaoModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  inputModalities: ('text' | 'image')[]
  reasoning: boolean
}

/** @deprecated Desktop exclusions cannot determine capabilities in a CLI snapshot. */
export const NO_THINKING_MODEL_IDS: ReadonlySet<string> = new Set(['0', DOUBAO_IMAGE_MODEL_ID])

export function supportsReasoning(id: string, models: readonly DoubaoModelInfo[] = offlineModels): boolean {
  const known = models.find(model => model.id === id)
  return known !== undefined && reasoningOptionsOf(known).length > 0
}

/** Share one fallback across discovery, the card and the adapter. An explicit [] has no rungs. */
export function reasoningOptionsOf(model: DoubaoModelInfo): readonly DoubaoReasoningOption[] {
  if (!model.reasoning) return []
  return model.reasoningOptions ?? DOUBAO_REASONING_LEVELS.filter(level => level.verified)
}

/** Publish a supplied CLI snapshot as pi-ai model descriptors. */
export function discoverDoubaoModels(
  models: readonly DoubaoModelInfo[] = offlineModels,
): DiscoveredDoubaoModel[] {
  return models.map((model) => ({
    id: model.id,
    name: model.badge === undefined ? model.name : `${model.name} · ${model.badge}`,
    contextWindow: model.contextWindow ?? contextWindowForCliModel(model.id),
    maxTokens: DOUBAO_MAX_TOKENS,
    // Image parts are staged to disk by the shim: chat models read them via
    // Doubao CLI's multimodal Read tool, and the Seedream image model uploads
    // them via FileBatchUpload -> image_edit for pixel-level reference generation.
    inputModalities: ['text', 'image'] as Array<'text' | 'image'>,
    reasoning: reasoningOptionsOf(model).length > 0,
  }))
}

/**
 * Narrow the catalog to the ids the user has ticked.
 *
 * Selecting an entry now genuinely selects a model, so this is a real
 * restriction — but it still only decides WHICH ENTRIES APPEAR IN DSH's MODEL
 * PICKER; the per-request choice is made by the DSH session, not here.
 *
 * Missing and legacy empty selections follow the whole catalog. A non-empty
 * selection is an exact allow-list, even if none of its ids are still present.
 * New models remain available to tick in the unfiltered settings catalog.
 */
export function enabledModelsOf(enabledIds: readonly string[] | undefined): DoubaoModelInfo[]
export function enabledModelsOf<T extends { id: string }>(enabledIds: readonly string[] | undefined, models: readonly T[]): T[]
export function enabledModelsOf(
  enabledIds: readonly string[] | undefined,
  models: readonly { id: string }[] = offlineModels,
) {
  if (enabledIds === undefined || enabledIds.length === 0) return [...models]
  const wanted = new Set(enabledIds)
  return models.filter((model) => wanted.has(model.id))
}

/** One catalog entry as the card's checklist consumes it. */
export interface DoubaoCatalogEntry {
  /** The real `model_item_key`. */
  id: string
  name: string
  /** Status badge, or null when the app shows none. */
  badge: string | null
  /** Billing-multiplier / campaign tag from the client, or null. Display only. */
  rate: DoubaoModelRate | null
  /** Upstream context window in tokens (e.g. 256000 or 300000). */
  contextWindow?: number
  /** True when this entry accepts image inputs. */
  supportsImage?: boolean
  /** True when upstream marks this model as default. */
  isDefault?: boolean
  /** Reasoning-effort levels this model offers. */
  reasoningLevels: Array<{ id: string; name: string; level: number; verified: boolean }>
}

export function doubaoCatalogEntries(
  models: readonly DoubaoModelInfo[] = offlineModels,
): DoubaoCatalogEntry[] {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    badge: model.badge ?? null,
    rate: model.rate ?? null,
    contextWindow: model.contextWindow ?? contextWindowForCliModel(model.id),
    supportsImage: true,
    ...(model.isDefault === true ? { isDefault: true } : {}),
    reasoningLevels: reasoningOptionsOf(model).map(({ level, name }) => ({
      id: levelIdOf(level),
      name,
      level,
      verified: reasoningLevelOf(level)?.verified ?? false,
    })),
  }))
}
