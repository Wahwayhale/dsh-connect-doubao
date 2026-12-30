/**
 * Persisted settings for the Doubao plugin.
 *
 * The Host presents these settings as volatile references. The adapter and
 * persisted settings file use plain snapshots.
 *
 * IMPORTANT: the schema lives in its own module so the browser half can mirror
 * the field name without importing anything Node-side. The Loader reads `Config`
 * from the plugin entry, which re-exports this.
 *
 * @module dsh-connect-doubao/config
 */
import z from '@deepseek-ai/schemastery'

/** Model selection field mirrored by the card. */
export const ENABLED_MODEL_IDS_FIELD = 'enabledModelIds'

/** Shape of this plugin's settings. */
export interface DoubaoSettings {
  /**
   * Catalog ids the user has ticked.
   *
   * Defaults to `[]` — which means "NOT YET CONFIGURED" rather than "ticked
   * nothing". The two are separated by {@link isConfigured}, which treats a
   * never-saved field the same as an empty one; schemastery 3.18.4 has no
   * `.optional()` and folds an `undefined` default into a NULLABLE field, which
   * would add a third state (`null`) for the card to disambiguate. The reference
   * connector uses the same default-plus-explicit-seeding approach.
   *
   * An empty list therefore serves the WHOLE catalog, so a first-run install
   * shows its models. Collapsing the two states would instead silently re-publish
   * every entry for a user who had deliberately ticked none — which is why
   * `enabledModelsOf` keys off {@link isConfigured} rather than off emptiness.
   */
  enabledModelIds: string[]
  /**
   * Simulate tool calling in the prompt so Doubao can drive the Harness tools.
   *
   * ON by default: Doubao ignores an OpenAI `tools` array, so the plugin carries
   * this request's DSH-declared tools in the prompt and converts a matching
   * response back to `tool_calls`. The DSH host still enforces its current-session
   * tool permissions and performs the actual workspace operation; this plugin
   * never writes files itself. The selected DSH tool list is the parser allow-list.
   *
   * Work-task models use a separate upstream local runtime and cannot safely
   * execute DSH tools through this path; requests combining them are rejected.
   * The switch can be disabled at any time.
   */
  toolEmulation: boolean
  /**
   * Absolute path to the Doubao profile, or `''` for "detect it yourself".
   *
   * Only needed when the app keeps `User Data` somewhere the four automatic
   * strategies cannot reach — an external drive that is not mounted at scan
   * time, a redirected folder, or a copy the user moved by hand. The card
   * offers a picker for it; the value is validated host-side (it must contain
   * `Default\Network\Cookies`) before it is stored.
   */
  profileDir: string
  /**
   * Run the daily sign-in automatically from the HOST process.
   *
   * Off by default: signing in spends the account's daily reward on a schedule
   * the user did not ask for, and a surprise grant is worse than a missed one.
   * The timer lives here rather than in the browser so a closed card does not
   * stop it — see `registerAutoCheckin`.
   */
  autoCheckin: boolean
  /** Show a compact Doubao quick-skill icon in the composer when another provider is selected (default false). */
  showNonDoubaoTrigger?: boolean
  /** Low-balance highlight threshold percentage (5..30, default 10). */
  lowPointsThresholdPercent?: number
  /** Enabled upstream official skill groups exposed as DSH tools / quick cards. */
  enabledSkillGroups?: string[]
  /** Extra local skill directories passed via `--skill-dir`. */
  extraSkillDirs?: string[]
  /** Default ACP execution mode (`default` isolated or `plan` plan-first). */
  acpDefaultMode?: 'default' | 'plan'
}

/** The settings field holding the tool-emulation switch. */
export const TOOL_EMULATION_FIELD = 'toolEmulation'

/** The settings field holding a manually chosen profile directory. */
export const PROFILE_DIR_FIELD = 'profileDir'

/** The settings field holding the automatic daily sign-in switch. */
export const AUTO_CHECKIN_FIELD = 'autoCheckin'

/** Settings field: whether to show a tiny Doubao skill icon on non-Doubao models. */
export const SHOW_NON_DOUBAO_TRIGGER_FIELD = 'showNonDoubaoTrigger'

/** Settings field: low points balance alert threshold percentage (5..30). */
export const LOW_POINTS_THRESHOLD_FIELD = 'lowPointsThresholdPercent'

/** Settings field: enabled upstream skill group ids. */
export const ENABLED_SKILL_GROUPS_FIELD = 'enabledSkillGroups'

/** Settings field: extra local `--skill-dir` paths. */
export const EXTRA_SKILL_DIRS_FIELD = 'extraSkillDirs'

/** Settings field: default ACP execution mode. */
export const ACP_DEFAULT_MODE_FIELD = 'acpDefaultMode'

/** All valid upstream official skill group ids. */
export const ALL_SKILL_GROUPS = [
  'creative',
  'mediakit',
  'office',
  'lark',
  'browser',
  'cron',
  'giftcard',
] as const

export type DoubaoSkillGroupId = (typeof ALL_SKILL_GROUPS)[number]

/** Safe skill groups enabled by default (opt-in required for Lark/browser/cron/giftcard). */
export const DEFAULT_ENABLED_SKILL_GROUPS: readonly DoubaoSkillGroupId[] = [
  'creative',
  'mediakit',
  'office',
]

export const DEFAULT_LOW_POINTS_THRESHOLD = 10

/** Read the non-Doubao mini skill trigger preference; default false (hidden). */
export function showNonDoubaoTriggerOf(config: unknown): boolean {
  return (config as { showNonDoubaoTrigger?: unknown } | undefined)?.showNonDoubaoTrigger === true
}

/** Read the low-balance highlight percentage threshold; default 10 (clamped 5..30). */
export function lowPointsThresholdOf(config: unknown): number {
  const raw = (config as { lowPointsThresholdPercent?: unknown } | undefined)?.lowPointsThresholdPercent
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_LOW_POINTS_THRESHOLD
  return Math.min(30, Math.max(5, Math.round(raw)))
}

/** Read enabled upstream skill groups; defaults to safe creative/mediakit/office groups. */
export function enabledSkillGroupsOf(config: unknown): DoubaoSkillGroupId[] {
  const raw = (config as { enabledSkillGroups?: unknown } | undefined)?.enabledSkillGroups
  if (!Array.isArray(raw)) return [...DEFAULT_ENABLED_SKILL_GROUPS]
  const allowed = new Set<string>(ALL_SKILL_GROUPS)
  return [...new Set(raw.filter((x): x is DoubaoSkillGroupId => typeof x === 'string' && allowed.has(x)))]
}

/** Read configured extra `--skill-dir` paths; default empty. */
export function extraSkillDirsOf(config: unknown): string[] {
  const raw = (config as { extraSkillDirs?: unknown } | undefined)?.extraSkillDirs
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))]
}

/** Read default ACP execution mode; default `'default'`. */
export function acpDefaultModeOf(config: unknown): 'default' | 'plan' {
  const raw = (config as { acpDefaultMode?: unknown } | undefined)?.acpDefaultMode
  return raw === 'plan' ? 'plan' : 'default'
}

/** Read the automatic sign-in switch out of a config snapshot; default false. */
export function autoCheckinOf(config: unknown): boolean {
  return (config as { autoCheckin?: unknown } | undefined)?.autoCheckin === true
}

/** Read the chosen profile directory, or `undefined` when it is not set. */
export function profileDirOf(config: unknown): string | undefined {
  const value = (config as { profileDir?: unknown } | undefined)?.profileDir
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Read the switch out of an arbitrary config snapshot; default true. */
export function toolEmulationOf(config: unknown): boolean {
  const value = (config as { toolEmulation?: unknown } | undefined)?.toolEmulation
  return value !== false
}

/** Whether the user has ever saved a selection (i.e. the field is not the default). */
export function isConfigured(config: unknown): boolean {
  return enabledIdsOf(config) !== undefined
}

/**
 * The settings SCHEMA the Loader reads.
 *
 * It MUST be a real schemastery schema: Cordis calls `.validate()` on it while
 * resolving the entry's config, so a plain object literal throws
 * `TypeError: Cannot read properties of undefined (reading 'validate')` and the
 * Loader reports `1 entry did not activate` — the plugin then contributes
 * nothing at all (no provider, no routes), with only that one warning to show
 * for it. Verified against a real DSH 0.2.0-rc.2 host (M5-B).
 *
 * schemastery is a peer dependency resolved from the Harness at runtime and is
 * never bundled (see tsdown.config.ts).
 */
export const Config = z.object({
  enabledModelIds: z.array(z.string()).default([]).volatile()
    .description('Catalog ids enabled in the DSH model picker. Doubao routes upstream by content, so this selects which entries are offered, never which model answers. Empty means "not yet configured" and serves the whole catalog.'),
  toolEmulation: z.boolean().default(true).volatile()
    .description('使用提示词模拟工具调用（OpenAI tools → doubao-tool 围栏 → tool_calls），让豆包及客户端接入的第三方模型能驱动 Harness 的本地工具。默认开启。'),
  autoCheckin: z.boolean().default(false).volatile()
    .description('每天自动签到并领取奖励（北京时间 09:00 后，每小时重试一次，最多 3 次）。签到本身是幂等的，重复调用不会重复发奖。默认关闭。'),
  profileDir: z.string().default('').volatile()
    .description('豆包客户端 User Data 目录。留空表示自动探测（%LOCALAPPDATA%、%APPDATA%、运行中客户端的 --user-data-dir、全盘扫描）。只有当豆包把数据放在自动探测找不到的位置时才需要填。'),
})

/** DSH 0.3 updates these references in place before notifying the plugin. */
export type DoubaoLoaderSettings = ReturnType<typeof Config>

/** Read a fresh snapshot while retaining plain settings for direct callers. */
export function loaderSettings(config: DoubaoLoaderSettings | Partial<DoubaoSettings>): DoubaoSettings {
  const { enabledModelIds, toolEmulation, autoCheckin, profileDir } = config
  return {
    enabledModelIds: Array.isArray(enabledModelIds) ? [...enabledModelIds] : [...(enabledModelIds?.get() ?? [])],
    toolEmulation: typeof toolEmulation === 'boolean' ? toolEmulation : toolEmulation?.get() ?? true,
    autoCheckin: typeof autoCheckin === 'boolean' ? autoCheckin : autoCheckin?.get() ?? false,
    profileDir: typeof profileDir === 'string' ? profileDir : profileDir?.get() ?? '',
  }
}

/**
 * The ticked ids, or `undefined` when the field is ABSENT.
 *
 * The absent case is what `enabledModelsOf` keys off to mean "never
 * configured"; a present-but-empty array is a real (empty) selection.
 */
export function enabledIdsOf(config: unknown): string[] | undefined {
  const value = (config as { enabledModelIds?: unknown } | undefined)?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * The ids the adapter should filter by, or `undefined` for "serve everything".
 *
 * Normalises the schemastery default (`[]`, meaning not-yet-configured) into
 * the `undefined` that `enabledModelsOf` reads as "serve the whole catalog".
 * Without this the default would read as a user who ticked nothing, and a
 * first-run install would show an empty model picker.
 */
export function effectiveIds(config: unknown): string[] | undefined {
  const ids = enabledIdsOf(config)
  if (ids === undefined || ids.length === 0) return undefined
  return ids
}
