/** Exact Harness routes. This is the only runtime part of the API contract. */
const ROOT = '/plugins/dsh-connect-doubao'

export const DOUBAO_QUOTA_PATH = `${ROOT}/quota` as const
export const DOUBAO_POINTS_USAGE_PATH = `${ROOT}/points-usage` as const
export const DOUBAO_CATALOG_PATH = `${ROOT}/catalog` as const
export const DOUBAO_SAVE_PATH = `${ROOT}/__save` as const
export const DOUBAO_AUTH_PATH = `${ROOT}/auth` as const
export const DOUBAO_CLI_PATH = `${ROOT}/cli` as const
export const DOUBAO_STATS_PATH = `${ROOT}/stats` as const
export const DOUBAO_CHECKIN_PATH = `${ROOT}/checkin` as const
export const DOUBAO_ACP_POOL_PATH = `${ROOT}/acp-pool` as const
export const DOUBAO_SKILLS_PATH = `${ROOT}/skills` as const
export const DOUBAO_TASKS_PATH = `${ROOT}/tasks` as const
export const DOUBAO_CLOUD_SESSIONS_PATH = `${ROOT}/cloud-sessions` as const
export const DOUBAO_SYSTEM_PATH = `${ROOT}/system` as const
