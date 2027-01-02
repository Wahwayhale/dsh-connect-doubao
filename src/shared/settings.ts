/** Plain snapshot settings shared by the host and the card. No schema, CLI or filesystem dependencies. */
export const ENABLED_MODEL_IDS_FIELD = 'enabledModelIds'
export const IMAGE_TEXT_MODEL_ID_FIELD = 'imageTextModelId'
export const TOOL_EMULATION_FIELD = 'toolEmulation'
export const PROFILE_DIR_FIELD = 'profileDir'
export const AUTO_CHECKIN_FIELD = 'autoCheckin'
export const SYNC_DELETE_CLOUD_SESSIONS_FIELD = 'syncDeleteCloudSessions'
export const SHOW_NON_DOUBAO_TRIGGER_FIELD = 'showNonDoubaoTrigger'
export const LOW_POINTS_THRESHOLD_FIELD = 'lowPointsThresholdPercent'
export const ENABLED_SKILL_GROUPS_FIELD = 'enabledSkillGroups'
export const EXTRA_SKILL_DIRS_FIELD = 'extraSkillDirs'
export const ACP_DEFAULT_MODE_FIELD = 'acpDefaultMode'
export const AUTO_START_CLI_SERVICE_FIELD = 'autoStartCliService'

/** Only plain data crosses the Loader boundary or goes into the settings file. */
export interface DoubaoSettings {
  /** An empty selection follows the full live catalog. */
  enabledModelIds: string[]
  /** Exact CLI text model for image turns. Empty restores the route's original default. */
  imageTextModelId?: string
  toolEmulation: boolean
  profileDir: string
  autoCheckin: boolean
  syncDeleteCloudSessions: boolean
  showNonDoubaoTrigger?: boolean
  lowPointsThresholdPercent?: number
  enabledSkillGroups?: string[]
  extraSkillDirs?: string[]
  acpDefaultMode?: 'default' | 'plan'
  autoStartCliService?: boolean
}

/** Closed browser allow-list. Adding a Loader or storage field never grants write access. */
export const CARD_FIELDS = [
  ENABLED_MODEL_IDS_FIELD, IMAGE_TEXT_MODEL_ID_FIELD, TOOL_EMULATION_FIELD, AUTO_CHECKIN_FIELD,
  SYNC_DELETE_CLOUD_SESSIONS_FIELD, SHOW_NON_DOUBAO_TRIGGER_FIELD, LOW_POINTS_THRESHOLD_FIELD,
  ENABLED_SKILL_GROUPS_FIELD, EXTRA_SKILL_DIRS_FIELD, ACP_DEFAULT_MODE_FIELD,
  AUTO_START_CLI_SERVICE_FIELD,
] as const satisfies readonly (keyof DoubaoSettings)[]

/** Defaults for the Loader's volatile schema. */
export const LOADER_DEFAULTS = {
  [ENABLED_MODEL_IDS_FIELD]: [],
  [TOOL_EMULATION_FIELD]: true,
  [AUTO_CHECKIN_FIELD]: false,
  [SYNC_DELETE_CLOUD_SESSIONS_FIELD]: false,
  [PROFILE_DIR_FIELD]: '',
} as const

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
export const DEFAULT_AUTO_START_CLI_SERVICE = true

const validSkillGroups = new Set<string>(ALL_SKILL_GROUPS)

/** A CLI identifier, not a display name, flag or the plugin's image alias. */
export function isImageTextModelId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !/^-|[\s\x00-\x1f\x7f]/.test(value)
    && !/(?:^|\/)image-gen$/i.test(value)
}

/** Strict for writes, unlike the tolerant reader of existing settings files. */
export function validSetting(field: string, value: unknown): boolean {
  switch (field) {
    case IMAGE_TEXT_MODEL_ID_FIELD:
      return value === '' || isImageTextModelId(value)
    case ENABLED_MODEL_IDS_FIELD:
    case EXTRA_SKILL_DIRS_FIELD:
      return Array.isArray(value) && value.every(entry => typeof entry === 'string')
    case ENABLED_SKILL_GROUPS_FIELD:
      return Array.isArray(value) && value.every(entry => typeof entry === 'string' && validSkillGroups.has(entry))
    case LOW_POINTS_THRESHOLD_FIELD:
      return typeof value === 'number' && Number.isFinite(value) && value >= 5 && value <= 30
    case ACP_DEFAULT_MODE_FIELD:
      return value === 'default' || value === 'plan'
    case PROFILE_DIR_FIELD:
      return typeof value === 'string'
    case TOOL_EMULATION_FIELD:
    case AUTO_CHECKIN_FIELD:
    case SYNC_DELETE_CLOUD_SESSIONS_FIELD:
    case SHOW_NON_DOUBAO_TRIGGER_FIELD:
    case AUTO_START_CLI_SERVICE_FIELD:
      return typeof value === 'boolean'
    default:
      return false
  }
}

/** Preserve absence so a partial file never overwrites unrelated Loader values. */
export function normalizeSettings(raw: unknown): Partial<DoubaoSettings> {
  const out: Partial<DoubaoSettings> = {}
  const rec = raw as Record<string, unknown> | undefined
  const ids = enabledIdsOf(raw)
  if (ids !== undefined) out.enabledModelIds = ids
  // Never turn a retired or malformed string into an implicit Auto request.
  if (typeof rec?.imageTextModelId === 'string') out.imageTextModelId = rec.imageTextModelId
  if (typeof rec?.toolEmulation === 'boolean') out.toolEmulation = rec.toolEmulation
  if (typeof rec?.profileDir === 'string') out.profileDir = rec.profileDir
  if (typeof rec?.autoCheckin === 'boolean') out.autoCheckin = rec.autoCheckin
  // A malformed opt-in on disk must override even an enabled Loader default.
  if (rec && Object.hasOwn(rec, SYNC_DELETE_CLOUD_SESSIONS_FIELD)) {
    out.syncDeleteCloudSessions = syncDeleteCloudSessionsOf(rec)
  }
  if (typeof rec?.showNonDoubaoTrigger === 'boolean') out.showNonDoubaoTrigger = rec.showNonDoubaoTrigger
  if (typeof rec?.lowPointsThresholdPercent === 'number' && Number.isFinite(rec.lowPointsThresholdPercent)) {
    out.lowPointsThresholdPercent = lowPointsThresholdOf(raw)
  }
  if (Array.isArray(rec?.enabledSkillGroups)) out.enabledSkillGroups = enabledSkillGroupsOf(raw)
  if (Array.isArray(rec?.extraSkillDirs)) out.extraSkillDirs = extraSkillDirsOf(raw)
  if (rec?.acpDefaultMode === 'default' || rec?.acpDefaultMode === 'plan') out.acpDefaultMode = rec.acpDefaultMode
  if (typeof rec?.autoStartCliService === 'boolean') out.autoStartCliService = rec.autoStartCliService
  return out
}

function fieldOf(config: unknown, key: string): unknown {
  return (config as Record<string, unknown> | undefined)?.[key]
}

function booleanOf(config: unknown, key: string, fallback: boolean): boolean {
  const value = fieldOf(config, key)
  return typeof value === 'boolean' ? value : fallback
}

export function autoCheckinOf(config: unknown): boolean {
  return booleanOf(config, AUTO_CHECKIN_FIELD, LOADER_DEFAULTS.autoCheckin)
}

export function syncDeleteCloudSessionsOf(config: unknown): boolean {
  return booleanOf(config, SYNC_DELETE_CLOUD_SESSIONS_FIELD, LOADER_DEFAULTS.syncDeleteCloudSessions)
}

export function showNonDoubaoTriggerOf(config: unknown): boolean {
  return booleanOf(config, SHOW_NON_DOUBAO_TRIGGER_FIELD, false)
}

/** The host applies the Loader default; the card only shows an explicitly enabled switch. */
export function toolEmulationOf(config: unknown): boolean {
  return booleanOf(config, TOOL_EMULATION_FIELD, LOADER_DEFAULTS.toolEmulation)
}

export function cardToolEmulationOf(config: unknown): boolean {
  return booleanOf(config, TOOL_EMULATION_FIELD, false)
}

export function lowPointsThresholdOf(config: unknown): number {
  const raw = fieldOf(config, LOW_POINTS_THRESHOLD_FIELD)
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_LOW_POINTS_THRESHOLD
  return Math.min(30, Math.max(5, Math.round(raw)))
}

/** An explicit empty list disables all groups, even when filtering made it empty. */
export function enabledSkillGroupsOf(config: unknown): DoubaoSkillGroupId[] {
  const raw = fieldOf(config, ENABLED_SKILL_GROUPS_FIELD)
  if (!Array.isArray(raw)) return [...DEFAULT_ENABLED_SKILL_GROUPS]
  return [...new Set(raw.filter((id): id is DoubaoSkillGroupId => typeof id === 'string' && validSkillGroups.has(id)))]
}

/** Normalize configured strings only. Resolving aliases and checking paths is host-only. */
export function extraSkillDirsOf(config: unknown): string[] {
  const raw = fieldOf(config, EXTRA_SKILL_DIRS_FIELD)
  if (!Array.isArray(raw)) return []
  const dirs = raw.filter((dir): dir is string => typeof dir === 'string').map(dir => dir.trim())
  return [...new Set(dirs.filter(Boolean))]
}

export function acpDefaultModeOf(config: unknown): 'default' | 'plan' {
  return fieldOf(config, ACP_DEFAULT_MODE_FIELD) === 'plan' ? 'plan' : 'default'
}

/** Auto-start the shared Doubao CLI background service by default to eliminate cold starts. */
export function autoStartCliServiceOf(config: unknown): boolean {
  return booleanOf(config, AUTO_START_CLI_SERVICE_FIELD, DEFAULT_AUTO_START_CLI_SERVICE)
}

export function imageTextModelIdOf(config: unknown): string {
  const value = fieldOf(config, IMAGE_TEXT_MODEL_ID_FIELD)
  return typeof value === 'string' ? value : ''
}

export function profileDirOf(config: unknown): string | undefined {
  const value = fieldOf(config, PROFILE_DIR_FIELD)
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Preserve a stored `[]` until after merging, so it can override the Loader. */
export function enabledIdsOf(config: unknown): string[] | undefined {
  const value = fieldOf(config, ENABLED_MODEL_IDS_FIELD)
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** Missing and legacy empty lists both mean 'serve the whole catalog'. */
export function effectiveIds(config: unknown): string[] | undefined {
  const ids = enabledIdsOf(config)
  return ids?.length ? ids : undefined
}

export function isConfigured(config: unknown): boolean {
  return effectiveIds(config) !== undefined
}

/** The card prefers the host's effective selection over the legacy settings scope. */
export function enabledModelIdsOf(configured: unknown, loader?: unknown): string[] | undefined {
  const value = fieldOf(configured, ENABLED_MODEL_IDS_FIELD) ?? fieldOf(configured, 'effectiveEnabledModelIds')
    ?? fieldOf(loader, ENABLED_MODEL_IDS_FIELD)
  return effectiveIds({ [ENABLED_MODEL_IDS_FIELD]: value })
}
