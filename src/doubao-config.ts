/**
 * Persisted settings for the Doubao plugin.
 *
 * The Host presents these settings as volatile references. The adapter and
 * persisted settings file use plain snapshots.
 *
 * The Loader reads Config from the plugin entry. Keep the schema here and
 * share only plain settings with the browser card.
 *
 * @module dsh-connect-doubao/config
 */
import z from '@deepseek-ai/schemastery'
import {
  AUTO_CHECKIN_FIELD,
  ENABLED_MODEL_IDS_FIELD,
  LOADER_DEFAULTS,
  normalizeSettings,
  type DoubaoSettings,
  PROFILE_DIR_FIELD,
  SYNC_DELETE_CLOUD_SESSIONS_FIELD,
  TOOL_EMULATION_FIELD,
} from './shared/settings.ts'

export {
  ACP_DEFAULT_MODE_FIELD,
  ALL_SKILL_GROUPS,
  AUTO_CHECKIN_FIELD,
  AUTO_START_CLI_SERVICE_FIELD,
  DEFAULT_AUTO_START_CLI_SERVICE,
  DEFAULT_ENABLED_SKILL_GROUPS,
  DEFAULT_LOW_POINTS_THRESHOLD,
  ENABLED_MODEL_IDS_FIELD,
  ENABLED_SKILL_GROUPS_FIELD,
  EXTRA_SKILL_DIRS_FIELD,
  IMAGE_TEXT_MODEL_ID_FIELD,
  LOW_POINTS_THRESHOLD_FIELD,
  PROFILE_DIR_FIELD,
  SHOW_NON_DOUBAO_TRIGGER_FIELD,
  SYNC_DELETE_CLOUD_SESSIONS_FIELD,
  TOOL_EMULATION_FIELD,
  acpDefaultModeOf,
  autoCheckinOf,
  autoStartCliServiceOf,
  effectiveIds,
  enabledIdsOf,
  enabledSkillGroupsOf,
  extraSkillDirsOf,
  imageTextModelIdOf,
  isConfigured,
  lowPointsThresholdOf,
  profileDirOf,
  showNonDoubaoTriggerOf,
  syncDeleteCloudSessionsOf,
  toolEmulationOf,
  type DoubaoSkillGroupId,
  type DoubaoSettings,
} from './shared/settings.ts'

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
  [ENABLED_MODEL_IDS_FIELD]: z.array(z.string()).default([...LOADER_DEFAULTS.enabledModelIds]).volatile()
    .description('DSH 模型选择器只显示列表中的模型 ID。未配置或空数组表示显示全部模型，包括后续新增的模型。'),
  [TOOL_EMULATION_FIELD]: z.boolean().default(LOADER_DEFAULTS.toolEmulation).volatile()
    .description('使用提示词模拟工具调用（OpenAI tools → doubao-tool 围栏 → tool_calls），让豆包及客户端接入的第三方模型能驱动 Harness 的本地工具。默认开启。'),
  [AUTO_CHECKIN_FIELD]: z.boolean().default(LOADER_DEFAULTS.autoCheckin).volatile()
    .description('每天自动签到并领取奖励（北京时间 09:00 后，每小时重试一次，最多 3 次）。签到本身是幂等的，重复调用不会重复发奖。默认关闭。'),
  [SYNC_DELETE_CLOUD_SESSIONS_FIELD]: z.boolean().default(LOADER_DEFAULTS.syncDeleteCloudSessions).volatile()
    .description('默认关闭。仅在开启期间建立会话关联。只有永久删除 DSH 会话时，才会一并删除关联的豆包云端会话。云端删除不可撤销。'),
  [PROFILE_DIR_FIELD]: z.string().default(LOADER_DEFAULTS.profileDir).volatile()
    .description('豆包客户端 User Data 目录。留空表示自动探测（%LOCALAPPDATA%、%APPDATA%、运行中客户端的 --user-data-dir、全盘扫描）。只有当豆包把数据放在自动探测找不到的位置时才需要填。'),
})

/** DSH 0.3 updates these references in place before notifying the plugin. */
export type DoubaoLoaderSettings = ReturnType<typeof Config>

/** Read a fresh snapshot while retaining plain settings for direct callers. */
export function loaderSettings(config: DoubaoLoaderSettings | Partial<DoubaoSettings>): DoubaoSettings {
  const { enabledModelIds, toolEmulation, autoCheckin, syncDeleteCloudSessions, profileDir } = config
  const ids = Array.isArray(enabledModelIds) ? enabledModelIds : enabledModelIds?.get() ?? LOADER_DEFAULTS.enabledModelIds
  return {
    // Direct callers can also supply the card-only preferences. A volatile
    // Loader object has none of those; its references are unwrapped below.
    ...normalizeSettings(config),
    enabledModelIds: [...ids],
    toolEmulation: typeof toolEmulation === 'boolean' ? toolEmulation : toolEmulation?.get() ?? LOADER_DEFAULTS.toolEmulation,
    autoCheckin: typeof autoCheckin === 'boolean' ? autoCheckin : autoCheckin?.get() ?? LOADER_DEFAULTS.autoCheckin,
    syncDeleteCloudSessions: typeof syncDeleteCloudSessions === 'boolean'
      ? syncDeleteCloudSessions : syncDeleteCloudSessions?.get() ?? LOADER_DEFAULTS.syncDeleteCloudSessions,
    profileDir: typeof profileDir === 'string' ? profileDir : profileDir?.get() ?? LOADER_DEFAULTS.profileDir,
  }
}
