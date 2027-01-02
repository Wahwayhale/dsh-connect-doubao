/** Browser entry point: runtime imports stay in the dependency-free shared modules. */
import type * as Api from '../shared/api-types.ts'

export * from '../shared/api-paths.ts'
export type * from '../shared/api-types.ts'

export const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

// Explicit exports below widen only the fields that differ on older hosts.
// Keep the current server responses strict in the shared contract.
type WithOptional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>

export type DoubaoQuotaView = WithOptional<Api.DoubaoQuotaView, 'remainingPoints'>
export type AcpPoolSessionView = WithOptional<Api.AcpPoolSessionView, 'mode'>

// The current ledger and pool return `ok: true` on success; the card also accepts false.
export interface PointsUsageView extends Omit<Api.PointsUsageView, 'ok'> {
  ok: boolean
}

export interface AcpPoolStatusView extends Omit<Api.AcpPoolStatusView, 'ok' | 'sessions' | 'availableCommands'> {
  ok: boolean
  sessions: AcpPoolSessionView[]
  availableCommands?: Api.AcpPoolStatusView['availableCommands']
}

export interface DoubaoCliView extends Omit<Api.DoubaoCliView, 'stage' | 'loginGeneration'> {
  loginGeneration?: number
  /** Older hosts omit the phase; unknown phases use the generic login message. */
  stage?: Api.DoubaoCliView['stage'] | (string & {})
}

export type DoubaoLastTurnStatsView = WithOptional<Api.DoubaoLastTurnStatsView, 'queueMs' | 'upstreamMs' | 'deliveryMs'>

export interface DoubaoStatsView extends Omit<Api.DoubaoStatsView, 'totals' | 'lastTurn'> {
  /** Older snapshots lack timing data. Divide stage totals by timingSamples, not succeeded. */
  totals: WithOptional<Api.DoubaoStatsView['totals'],
    'avgDurationMs' | 'timingSamples' | 'totalQueueMs' | 'totalUpstreamMs' | 'totalDeliveryMs'>
  lastTurn: DoubaoLastTurnStatsView | null
}

/**
 * How the card should explain the current state.
 *
 * `signed_out` and `unreadable` are deliberately DIFFERENT: the first is a fix
 * the user performs in the Doubao app, the second is a local failure this plugin
 * cannot diagnose further — collapsing them into one "not signed in" message
 * sends the user to re-login when re-login cannot possibly help.
 */
export type DoubaoAccountState =
  /** Initial quota read is still in flight. */
  | 'loading'
  /** Quota read cleanly. */
  | 'ok'
  /** Doubao holds no usable session cookie. Re-login in the app fixes this. */
  | 'signed_out'
  /** Credentials exist but could not be read (DPAPI / profile missing). */
  | 'unreadable'
  | 'dpapi_timeout'
  /** Upstream refused the session as dead. Re-login fixes this. */
  | 'session_dead'
  /** Risk-control slider. Only the Doubao app can clear it. */
  | 'risk_challenge'
  | 'request_rejected'
  | 'quota_throttled'
  /** Quota fully consumed; the window must reset. */
  | 'exhausted'
  /** Network/timeout reaching Doubao. */
  | 'network'

export interface ClassifyQuotaOptions {
  loading?: boolean | undefined
  auth?: Api.DoubaoAuthView | undefined
  routeError?: string | null | undefined
}

/**
 * Classify the payload into one account state.
 *
 * Prefer the structured verdict. Older hosts send only error text, including
 * a generic risk label for code 710022004 even without a verification decision.
 */
export function classifyQuotaView(
  view: DoubaoQuotaView | undefined,
  options?: ClassifyQuotaOptions,
): DoubaoAccountState {
  if (view === undefined) {
    if (options?.loading === true) return 'loading'
    if (options?.auth?.signedIn === false) {
      if (options.auth.errorKind === 'dpapi_timeout') return 'dpapi_timeout'
      const detail = options.auth.detail ?? ''
      if (/dpapi|decrypt|无法解密|无法读取|格式损坏/i.test(detail)) return 'unreadable'
      return 'signed_out'
    }
    if (options?.routeError !== undefined && options.routeError !== null && options.routeError !== '') {
      return 'network'
    }
    return 'unreadable'
  }
  if (view.ok) return view.exhausted ? 'exhausted' : 'ok'
  if (view.errorKind === 'dpapi_timeout') return 'dpapi_timeout'
  if (view.errorKind === 'risk_challenge' || view.errorKind === 'request_rejected') return view.errorKind
  const text = (view.error ?? '').toLowerCase()
  if (/710022004/.test(text)) return 'request_rejected'
  // A missing profile or a failed decrypt is a LOCAL read failure, not a
  // sign-out: re-logging into the app changes nothing.
  if (/dpapi|decrypt|unprotect|password data|encrypted_key|local state|无法解密|无法读取|格式损坏/i.test(text)) return 'unreadable'
  if (/710012001|session_dead|session rejected|http 401|http 403/i.test(text)) return 'session_dead'
  // The host's own "no browser session yet" text is Chinese, and so are the
  // upstream hints, so both languages are matched: a session problem misread as
  // a network problem sends the user to check their Wi-Fi instead of scanning.
  if (/rate.?limit|http 429/i.test(text)) return 'quota_throttled'
  if (/session cookie|sign in|login|还没有浏览器登录态|credentials unavailable|登录态|重新登录/i.test(text)) return 'signed_out'
  if (/slider|captcha|滑块/i.test(text)) return 'risk_challenge'
  return 'network'
}

/** Milliseconds → a compact 「3 小时 12 分」 style countdown. */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return '<1m'
}

// Keep the card's public names without importing the host schema or its dependencies.
export {
  ACP_DEFAULT_MODE_FIELD as DOUBAO_ACP_DEFAULT_MODE_FIELD,
  AUTO_CHECKIN_FIELD as DOUBAO_AUTO_CHECKIN_FIELD,
  AUTO_START_CLI_SERVICE_FIELD as DOUBAO_AUTO_START_CLI_SERVICE_FIELD,
  ENABLED_MODEL_IDS_FIELD as DOUBAO_ENABLED_MODELS_FIELD,
  ENABLED_SKILL_GROUPS_FIELD as DOUBAO_ENABLED_SKILL_GROUPS_FIELD,
  EXTRA_SKILL_DIRS_FIELD as DOUBAO_EXTRA_SKILL_DIRS_FIELD,
  IMAGE_TEXT_MODEL_ID_FIELD as DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD,
  LOW_POINTS_THRESHOLD_FIELD as DOUBAO_LOW_POINTS_THRESHOLD_FIELD,
  SHOW_NON_DOUBAO_TRIGGER_FIELD as DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD,
  SYNC_DELETE_CLOUD_SESSIONS_FIELD as DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD,
  TOOL_EMULATION_FIELD as DOUBAO_TOOL_EMULATION_FIELD,
  ALL_SKILL_GROUPS,
  DEFAULT_ENABLED_SKILL_GROUPS,
  acpDefaultModeOf,
  autoCheckinOf,
  autoStartCliServiceOf,
  cardToolEmulationOf as toolEmulationOf,
  enabledModelIdsOf,
  enabledSkillGroupsOf,
  extraSkillDirsOf,
  imageTextModelIdOf,
  isImageTextModelId,
  lowPointsThresholdOf,
  showNonDoubaoTriggerOf,
  syncDeleteCloudSessionsOf,
  type DoubaoSkillGroupId,
} from '../shared/settings.ts'

/** Format context window size cleanly (e.g. 256000 -> "256K", 300000 -> "300K"). */
export function formatContextWindow(tokens: number | undefined): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  return `${Math.round(tokens / 1000)}K`
}

/** Clamp a percentage into the 0-100 range the bars render. */
export function clampPercent(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/** Format large token totals compactly for the card UI. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}
