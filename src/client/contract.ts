/**
 * Shared contract between the host routes and the browser card.
 *
 * The types here are a MIRROR of what `src/doubao-status.ts` actually sends.
 * They are duplicated rather than imported so the browser bundle never pulls in
 * a Node module (`node:http`, the cookie jar) — importing the real route file
 * from client code would drag DPAPI and the filesystem into the renderer.
 *
 * SECURITY: this is a NUMBER view. No cookie, no token, no account id, no email
 * or phone ever crosses this boundary, and the card renders nothing else.
 *
 * @module dsh-connect-doubao/client-contract
 */

/** Route the card reads, relative to the Harness web server origin. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-connect-doubao/quota'

/** Per-model-call points consumption ledger route. */
export const DOUBAO_POINTS_USAGE_PATH = '/plugins/dsh-connect-doubao/points-usage'

/** Live ACP warm session pool status & reset route. */
export const DOUBAO_ACP_POOL_PATH = '/plugins/dsh-connect-doubao/acp-pool'

/** Official + local CLI skills discovery route. */
export const DOUBAO_SKILLS_PATH = '/plugins/dsh-connect-doubao/skills'

/** Running upstream tasks, Plan approvals & active Goal route. */
export const DOUBAO_TASKS_PATH = '/plugins/dsh-connect-doubao/tasks'

/** Cross-device Doubao cloud sessions route. */
export const DOUBAO_CLOUD_SESSIONS_PATH = '/plugins/dsh-connect-doubao/cloud-sessions'

/** Official CLI background service control & diagnostics route. */
export const DOUBAO_SYSTEM_PATH = '/plugins/dsh-connect-doubao/system'

export interface AcpPoolSessionView {
  key: string
  modelId: string | null
  effort: string | null
  mode?: string | null
  busy: boolean
  idleMs: number
  hasCloudId: boolean
}

export interface AcpAvailableCommandView {
  name: string
  description: string
}

export interface AcpPoolStatusView {
  ok: boolean
  activeCount: number
  busyCount: number
  maxSessions: number
  idleTtlMs: number
  sessions: AcpPoolSessionView[]
  availableCommands?: AcpAvailableCommandView[]
}

export interface DoubaoCliSkillEntry {
  id: string
  name: string
  source: string
  category: string
  group: DoubaoSkillGroupId | 'local' | 'other'
  available: boolean
  description: string
  localPath?: string
}

export interface DoubaoSkillsView {
  ok: boolean
  count: number
  officialCount: number
  localCount: number
  skills: DoubaoCliSkillEntry[]
  fetchedAt: number
  error: string | null
}

export interface DoubaoTaskView {
  id: string
  kind: string
  label: string
  startedAt: number
  endedAt: number | null
  elapsedMs: number
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  detail: string | null
}

export interface DoubaoPendingPlanView {
  sessionId: string
  summary: string
  updatedAt: number
}

export interface DoubaoActiveGoalView {
  sessionId: string
  objective: string
  startedAt: number
}

export interface DoubaoTasksSnapshotView {
  ok: boolean
  activeTasks: DoubaoTaskView[]
  recentTasks: DoubaoTaskView[]
  pendingPlan: DoubaoPendingPlanView | null
  activeGoal: DoubaoActiveGoalView | null
  updatedAt: number
}

export interface CloudSessionEntry {
  sessionId: string
  title: string
  updatedAt: string
  cwd: string | null
}

export interface CloudSessionsListView {
  ok: boolean
  count: number
  sessions: CloudSessionEntry[]
  nextCursor: string | null
  hasMore: boolean
  error: string | null
}

export interface CloudSessionExportView {
  ok: boolean
  sessionId: string
  turns: Array<{ query: string; response: string }>
  markdown: string
  error: string | null
}

export interface CliServiceStatusView {
  ok: boolean
  running: boolean
  pid: number | null
  uptimeText: string | null
  summary: string
  checkedAt: number
}

export interface CliDiagnosticReportView {
  ok: boolean
  generatedAt: number
  cliInstalled: boolean
  cliLoggedIn: boolean
  cliVersion: string | null
  authProbeMs: number
  service: CliServiceStatusView
  acpPoolActive: number
  acpPoolMax: number
  notes: string[]
}

export interface QuotaBalanceUsageView {
  category?: number
  title: string
  usedAmount?: number
  totalAmount?: number
  usedPercent?: number
}

export interface PointsUsageEntryView {
  id: string
  at: number
  model: string
  modelName: string
  points: number | null
  inputTokens: number
  outputTokens: number
  durationMs: number
}

export interface PointsUsageModelSummaryView {
  model: string
  modelName: string
  calls: number
  points: number
}

export interface PointsUsageView {
  ok: boolean
  updatedAt: number
  totalCalls: number
  measuredCount: number
  totalMeasuredPoints: number
  todayCalls?: number
  todayMeasuredPoints?: number
  byModel: PointsUsageModelSummaryView[]
  entries: PointsUsageEntryView[]
}

/** One consumption window as the card consumes it. */
export interface DoubaoQuotaWindowView {
  /** Percent of this window already consumed, 0-100. */
  usedPercent: number
  /** Percent still available, 0-100. */
  remainingPercent: number
  /** Epoch ms when this window resets. Null when the server sent no instant. */
  resetsAt: number | null
  /** Epoch ms until reset, as computed host-side. Null when unknown. */
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

/** The quota payload `GET|POST {DOUBAO_QUOTA_PATH}` returns. */
export interface DoubaoQuotaView {
  ok: boolean
  /** Where the Doubao profile was found. A path, never a credential. */
  profile: string
  /** Subscription name, e.g. 「标准套餐」. */
  plan: string | null
  /** True when Doubao reports all entitlements consumed. */
  exhausted: boolean
  windows: {
    /** The main allowance: package credits (`window_type: 4`). */
    package: DoubaoQuotaWindowView | null
    /** Retired 5-hour window; only an older payload still reports it. */
    fiveHour: DoubaoQuotaWindowView | null
    /** Retired weekly window; only an older payload still reports it. */
    weekly: DoubaoQuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: DoubaoQuotaWindowView[]
  }
  /**
   * Remaining credits across every window that reports amounts —
   * the app's own 「可用额度」 headline. Null when nothing reports amounts.
   */
  available: number | null
  /** Official `quota_remaining_amount` remaining points when reported, else `available`. */
  remainingPoints?: number | null
  /** Official category breakdown (`quota_blance_usage`: package / bonus etc.), when reported. */
  balanceUsage?: QuotaBalanceUsageView[]
  /** Epoch ms when this reading was taken. */
  fetchedAt: number
  /** Host-side failure text, or null. */
  error: string | null
  errorKind?: 'request_rejected' | 'risk_challenge'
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
  auth?: DoubaoAuthView | undefined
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

/**
 * One catalog entry for the checklist.
 *
 * `id` IS the `model_item_key` the host puts on the wire, so ticking an entry
 * genuinely selects that model — unlike earlier revisions of this contract,
 * which claimed Doubao routed on content and exposed an `upstreamRouted` flag.
 * That claim was wrong and the flag is gone.
 *
 * `reasoningLevels[].verified` is carried through from the host so a future
 * level the server adds can be surfaced as provisional; all three levels this
 * plugin currently ships are verified against the live client.
 */
export interface DoubaoReasoningLevelEntry {
  id: string
  name: string
  /** Doubao's ordinal; sent as `reasoning_effort` and `need_deep_think - 10000`. */
  level: number
  /** True when the value was observed on a real request. */
  verified: boolean
}

/**
 * A billing-multiplier or campaign tag, verbatim from the client menu.
 *
 * DISPLAY ONLY: the plugin has no billing relationship and cannot verify what
 * the server charges. Showing the client's own claim, attributed, is honest;
 * computing or rounding it would not be.
 */
export interface DoubaoRateTag {
  text: string
  kind: 'ratio' | 'promo'
}

export interface DoubaoModelEntry {
  /** The real `model_item_key`, verbatim. */
  id: string
  name: string
  /** Status badge from the desktop app ("0921 新版", "即将下线"), else null. */
  badge: string | null
  /** Billing-multiplier / campaign tag from the client menu, else null. */
  rate: DoubaoRateTag | null
  /** Context window size in tokens, when reported (e.g. 256000 / 300000). */
  contextWindow?: number
  /** True when the model accepts inbound images. */
  supportsImage?: boolean
  /** True when CLI reports this model as default. */
  isDefault?: boolean
  reasoningLevels: DoubaoReasoningLevelEntry[]
}

/** The catalog payload the checklist reads. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoModelEntry[]
  error: string | null
}

/** Host-side route serving the catalog for the checklist. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-connect-doubao/catalog'

/**
 * The Host-side settings WRITE route.
 *
 * The card cannot persist through its injected `settingsScope`: on this host
 * line `set()` resolves successfully and stores nothing (see
 * `DoubaoQuotaCard.persistField`). This endpoint does the write in the Host
 * process with `settings.mutate` — the path `dsh-connect-workbuddy` and
 * `dsh-connect-trae` also use.
 */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-connect-doubao/__save'

/** Settings field holding the automatic sign-in switch. */
export const DOUBAO_AUTO_CHECKIN_FIELD = 'autoCheckin'

/** Read the automatic sign-in switch out of a settings snapshot; default false. */
export function autoCheckinOf(config: unknown): boolean {
  return (config as { autoCheckin?: unknown } | undefined)?.autoCheckin === true
}

/** Settings field holding the ticked entry ids. */
export const DOUBAO_ENABLED_MODELS_FIELD = 'enabledModelIds'

/**
 * Read the ticked ids out of a settings snapshot.
 *
 * A snapshot that has never been saved carries `undefined`, which means "never
 * configured" — NOT "nothing ticked". The caller seeds the draft from the
 * catalog in that case so a first-time user sees a usable, fully-ticked list
 * rather than an empty one they might mistake for a bug.
 */
export function enabledModelIdsOf(configured: unknown): string[] | undefined {
  const value = (configured as { enabledModelIds?: unknown } | undefined)?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** Settings field holding the tool-emulation switch. */
export const DOUBAO_TOOL_EMULATION_FIELD = 'toolEmulation'

/** Settings field: whether to show a compact Doubao skill trigger on non-Doubao models (default false). */
export const DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD = 'showNonDoubaoTrigger'

/** Settings field: low balance alert threshold percentage (5..30, default 10). */
export const DOUBAO_LOW_POINTS_THRESHOLD_FIELD = 'lowPointsThresholdPercent'

/** Settings field: enabled upstream skill group ids. */
export const DOUBAO_ENABLED_SKILL_GROUPS_FIELD = 'enabledSkillGroups'

/** Settings field: extra local `--skill-dir` paths. */
export const DOUBAO_EXTRA_SKILL_DIRS_FIELD = 'extraSkillDirs'

/** Settings field: default ACP execution mode (`default` | `plan`). */
export const DOUBAO_ACP_DEFAULT_MODE_FIELD = 'acpDefaultMode'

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

export const DEFAULT_ENABLED_SKILL_GROUPS: readonly DoubaoSkillGroupId[] = [
  'creative',
  'mediakit',
  'office',
]

export function showNonDoubaoTriggerOf(configured: unknown): boolean {
  return (configured as { showNonDoubaoTrigger?: unknown } | undefined)?.showNonDoubaoTrigger === true
}

export function lowPointsThresholdOf(configured: unknown): number {
  const raw = (configured as { lowPointsThresholdPercent?: unknown } | undefined)?.lowPointsThresholdPercent
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 10
  return Math.min(30, Math.max(5, Math.round(raw)))
}

export function enabledSkillGroupsOf(configured: unknown): DoubaoSkillGroupId[] {
  const raw = (configured as { enabledSkillGroups?: unknown } | undefined)?.enabledSkillGroups
  if (!Array.isArray(raw)) return [...DEFAULT_ENABLED_SKILL_GROUPS]
  const allowed = new Set<string>(ALL_SKILL_GROUPS)
  return [...new Set(raw.filter((x): x is DoubaoSkillGroupId => typeof x === 'string' && allowed.has(x)))]
}

export function extraSkillDirsOf(configured: unknown): string[] {
  const raw = (configured as { extraSkillDirs?: unknown } | undefined)?.extraSkillDirs
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))]
}

export function acpDefaultModeOf(configured: unknown): 'default' | 'plan' {
  const raw = (configured as { acpDefaultMode?: unknown } | undefined)?.acpDefaultMode
  return raw === 'plan' ? 'plan' : 'default'
}

/** Format context window size cleanly (e.g. 256000 -> "256K", 300000 -> "300K"). */
export function formatContextWindow(tokens: number | undefined): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  return `${Math.round(tokens / 1000)}K`
}

/**
 * Read the tool-emulation switch out of a settings snapshot.
 *
 * `undefined` (never saved) means OFF — the emulation is opt-in, so an
 * unconfigured install must not silently start letting the model touch files.
 */
export function toolEmulationOf(configured: unknown): boolean {
  const value = (configured as { toolEmulation?: unknown } | undefined)?.toolEmulation
  return value === true
}

/** Clamp a percentage into the 0-100 range the bars render. */
export function clampPercent(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/* ------------------------------------------------------------------ *
 * Session
 * ------------------------------------------------------------------ */

/** Host route that reports the session and runs a browser sign-in on POST. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-connect-doubao/auth'

/** Host route that reports official Doubao CLI login state and runs QR login. */
export const DOUBAO_CLI_PATH = '/plugins/dsh-connect-doubao/cli'

/** Payload `GET|POST {DOUBAO_CLI_PATH}` returns. Never carries cookies. */
export interface DoubaoCliView {
  ok: boolean
  loggedIn: boolean
  version: string | null
  /** Human-readable login error / notice (null on normal signed-out state). */
  detail: string | null
  loginPending: boolean
  /** `data:image/png;base64,...` of the live QR code while scanning. */
  qrDataUrl: string | null
  /** Current login phase while `loginPending` is true (preparing / fetching_qr / qr_ready / scanned / finalizing). */
  stage?: string | null
}

/**
 * Payload `GET|POST {DOUBAO_AUTH_PATH}` returns. Counts and instants only.
 *
 * No `mode`: the plugin has exactly one way in (a browser QR scan), so the card
 * has nothing to choose between and no field to branch on.
 */
export interface DoubaoAuthView {
  ok: boolean
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, or null when unknown. */
  expiresAt: number | null
  daysLeft: number | null
  detail: string | null
}

/* ------------------------------------------------------------------ *
 * Session & token stats
 * ------------------------------------------------------------------ */

/** Host route serving runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-connect-doubao/stats'

export interface DoubaoContextWindowUsageView {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  totalUsed: number
}

export interface DoubaoModelStatsView {
  model: string
  requests: number
  succeeded: number
  failed: number
  promptTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface DoubaoSessionStatsEntryView {
  sessionKey: string
  lastModel: string
  turns: number
  continuations: number
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  lastTtftMs: number | null
  lastTps: number | null
  lastActiveAt: number
}

export interface DoubaoLastTurnStatsView {
  at: number
  model: string
  stream: boolean
  continuation: boolean
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  ttftMs: number | null
  durationMs: number
  decodeMs: number
  tps: number | null
  upstreamContextWindow: DoubaoContextWindowUsageView | null
  upstreamFirstPacketMs: number | null
  upstreamAckMs: number | null
}

export interface DoubaoStatsView {
  ok: boolean
  startedAt: number
  updatedAt: number
  activeConversations: number
  totals: {
    requests: number
    succeeded: number
    failed: number
    continuations: number
    promptTokens: number
    uncachedInputTokens: number
    cachedInputTokens: number
    completionTokens: number
    reasoningTokens: number
    totalTokens: number
    cacheHitRate: number | null
    avgTtftMs: number | null
    avgTps: number | null
    totalDurationMs: number
    decodeMs: number
    decodeTokens: number
  }
  byModel: DoubaoModelStatsView[]
  sessions: DoubaoSessionStatsEntryView[]
  lastTurn: DoubaoLastTurnStatsView | null
}

/* ------------------------------------------------------------------ *
 * Daily sign-in
 * ------------------------------------------------------------------ */

/** Host route serving the daily sign-in state and performing the sign-in. */
export const DOUBAO_CHECKIN_PATH = '/plugins/dsh-connect-doubao/checkin'

/**
 * Today's sign-in state.
 *
 * `unknown` is distinct from `unsigned` on purpose: the detail read can fail
 * while the session is healthy, and telling the user "not signed in" there
 * would send them to press a button that cannot fix it.
 */
export type DoubaoCheckinState = 'signed' | 'unsigned' | 'unknown'

export interface DoubaoCheckinView {
  ok: boolean
  state: DoubaoCheckinState
  /** Beijing-time date the state refers to, `YYYY-MM-DD`. */
  date: string | null
  continuousDays: number | null
  totalDays: number | null
  /** Points granted by today's sign-in, when the server reports it. */
  rewardAmount: number | null
  /** Rewards waiting to be claimed (not claimed by this card). */
  claimableCount: number
  /** Total points earned in the campaign so far. */
  totalEarned: number | null
  /** Coarse failure class; null on success. Never a raw upstream string. */
  reason: string | null
  detail: string | null
  /** Live host auto-checkin scheduler status, attached by the `/checkin` route. */
  auto?: DoubaoAutoCheckinStatusView
}

export interface DoubaoAutoCheckinStatusView {
  enabled: boolean
  date: string
  attempts: number
  lastAttemptAt: number
  done: boolean
  outcome: 'signed' | 'already' | 'failed' | null
  reason: string | null
}

/** What `POST {"action":"signin"}` answers. */
export interface DoubaoSignedInView {
  ok: boolean
  /** True when today's sign-in was already recorded — nothing new was granted. */
  alreadySigned: boolean
  rewardAmount: number
  continuousDays: number | null
  date: string | null
  reason: string | null
  detail: string | null
  /** Fresh state after the write; absent when the re-read failed. */
  view?: DoubaoCheckinView
  auto?: DoubaoAutoCheckinStatusView
}

/** Format large token totals compactly for the card UI. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}
