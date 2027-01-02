/**
 * Doubao quota.
 *
 * Doubao does NOT expose rate-limit headers on the chat endpoint — there is no
 * `x-ratelimit-*` and no `x-event-states-limit`. The authoritative source is a
 * separate summary endpoint that the desktop app calls on launch.
 *
 * It reports `window_limit_groups[].window_limits[]`, where each entry is one
 * rolling consumption window:
 *
 *   window_type 4 -> package points   (the ONE main allowance since the 2026-11
 *                                     repricing: 「标准套餐 已用 449/9,000」, i.e.
 *                                     package credits. Reported in
 *                                     `window_limit_section` with `item_type: 1`
 *                                     and formatted amounts.)
 *   window_type 3 -> bonus quota      (a promotional grant from
 *                                     `incentive_quota_section`, with an expiry
 *                                     but no start: 「活动赠送额度」)
 *
 * LEGACY — no longer returned by the live endpoint as of 2026-11, kept so an
 * older reading (or a rollback) still maps instead of vanishing:
 *
 *   window_type 1 -> 5-hour limit   (verified: end_time - start_time = 18e6 ms)
 *   window_type 2 -> weekly quota    (verified: end_time - start_time = 604.8e6 ms)
 *
 * Doubao replaced the rolling 5-hour/week windows with a single package-credit
 * allowance; an account that still reports the old types maps them as before,
 * and one that reports neither simply has no such row.
 */
import { loadDoubaoCredentials, type DoubaoCredentials } from './doubao-auth.ts'
import { absorbSetCookies, buildHeaders, buildQueryUrl, CODE_RATE_LIMITED, currentCookieValue, doubaoBusinessCode, doubaoVerifyDecisionSubtype, invalidateBrowserFingerprint, invalidateRenewals, QUOTA_ENDPOINT } from './doubao-account-http.ts'

/** Quota results are cached briefly so a chatty session does not hammer the API. */
export const QUOTA_TTL_MS = 5 * 60 * 1000

export type QuotaWindowType = 'package' | 'five_hour' | 'weekly' | 'incentive'

export interface QuotaWindow {
  type: QuotaWindowType
  /** Raw window_type from the server. */
  windowType: number
  /** Do not compare balances across different entitlement kinds. */
  itemType?: number
  /** Display percentage, derived from amounts or defaulted to zero if absent. */
  usedPercent: number
  /** Only an upstream percentage is an independent check on the amounts. */
  reportedUsedPercent?: number
  /** Percent still available, 0-100. */
  remainingPercent: number
  /** Epoch ms when this window resets. Drives the countdown. */
  resetsAt: number
  /** Epoch ms when the window opened. */
  startedAt: number
  /** Window length in ms, derived from the server's own timestamps. */
  windowMs: number
  /**
   * True when the server sent NO window timestamps at all.
   *
   * Doubao zeroes `start_time`/`end_time` for some plans, and silently
   * inventing "opened when you looked, resets one period from now" produced a
   * countdown that was wrong by up to a week — the user reads "resets in 6 days"
   * for a window that may reset in twenty minutes. When the instant is unknown
   * the UI says so instead.
   */
  resetUnknown?: boolean
  /** Raw consumed amount, when the server reports it (a "2,100"-style string). */
  usedAmount?: number
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label?: string
  /**
   * True when the window has no start instant because it begins counting on
   * first use. Doubao renders this as 「开始使用后计时」.
   */
  startsOnUse?: boolean
  /** Raw entitlement total, same shape as {@link usedAmount}. */
  totalAmount?: number
}

export interface DoubaoQuota {
  /** True when Doubao reports all entitlements exhausted. */
  exhausted: boolean
  windows: QuotaWindow[]
  /** Subscription identity, when the account has one. */
  plan?: string
  planActive?: boolean
  /** Epoch ms when this reading was taken. */
  fetchedAt: number
  /** Official remaining points (`quota_remaining_amount`), when reported. */
  remainingPoints?: number
  /** Official category breakdown (`quota_blance_usage`: 赠送 / 套餐 etc.). */
  balanceUsage?: Array<{
    category?: number
    title: string
    usedAmount?: number
    totalAmount?: number
    usedPercent?: number
  }>
  /** Populated when the quota could not be read. */
  error?: string
  errorKind?: 'request_rejected' | 'risk_challenge' | 'dpapi_timeout'
}

interface RawWindowLimit {
  window_type?: number
  item_type?: number
  used_percent?: number
  less_than_one_percent?: boolean
  start_time?: number
  end_time?: number
  /** Formatted strings, e.g. "2,100". Present even when used_percent is not. */
  total_amount?: string | number
  used_amount?: string | number
}

/**
 * Parse one of the server's amount fields.
 *
 * They arrive as formatted strings ("2,100"), and they are the only source of a
 * percentage for the plans that omit `used_percent`. Returns undefined rather
 * than NaN so callers can tell "no data" from "zero".
 */
function parseAmount(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const digits = value.replace(/[^0-9.]/g, '')
  if (digits === '') return undefined
  const parsed = Number(digits)
  return Number.isFinite(parsed) ? parsed : undefined
}

function mapWindowType(value: number): QuotaWindowType | undefined {
  // 4 is the current main allowance (package credits); 1 and 2 are the retired
  // 5-hour/week windows, kept so an older payload still parses.
  if (value === 4) return 'package'
  if (value === 1) return 'five_hour'
  if (value === 2) return 'weekly'
  if (value === 3) return 'incentive'
  return undefined
}

/**
 * Convert one server window into the shape the UI consumes.
 *
 * Three shapes are observed:
 *
 * - both timestamps present: a rolling window with a real reset instant;
 * - both zero: the window has not started yet (Doubao renders
 *   「开始使用后计时」); the reset instant is unknown and MUST NOT be invented;
 * - only `end_time`: a promotional grant with an expiry but no start.
 *
 * Reconstructing a missing start from the nominal window length used to make
 * the card count down to a moment the server never sent — off by up to a week.
 */
export function normalizeWindow(raw: RawWindowLimit, label?: string): QuotaWindow | undefined {
  const type = raw.window_type === undefined ? undefined : mapWindowType(raw.window_type)
  if (!type) return undefined
  const start = raw.start_time ?? 0
  const end = raw.end_time ?? 0
  const usedAmount = parseAmount(raw.used_amount)
  const totalAmount = parseAmount(raw.total_amount)
  // used_percent wins when the server sends it; amounts are the fallback for the
  // plans that only report them.
  const fromAmounts =
    usedAmount !== undefined && totalAmount !== undefined && totalAmount > 0
      ? Math.min(100, Math.max(0, (usedAmount / totalAmount) * 100))
      : undefined
  const reportedUsedPercent = typeof raw.used_percent === 'number' ? raw.used_percent : undefined
  const used = reportedUsedPercent ?? fromAmounts ?? 0
  const base = {
    type,
    windowType: raw.window_type as number,
    ...(raw.item_type === undefined ? {} : { itemType: raw.item_type }),
    usedPercent: used,
    ...(reportedUsedPercent === undefined ? {} : { reportedUsedPercent }),
    remainingPercent: Math.max(0, 100 - used),
    ...(label === undefined || label === '' ? {} : { label }),
    ...(usedAmount === undefined ? {} : { usedAmount }),
    ...(totalAmount === undefined ? {} : { totalAmount }),
  }
  if (end <= 0) {
    // Nothing has started: say so instead of counting down to a made-up moment.
    return { ...base, resetsAt: 0, startedAt: 0, windowMs: 0, resetUnknown: true, startsOnUse: true }
  }
  return {
    ...base,
    // start 0 with an end means "counts from first use": the expiry is real,
    // the opening instant simply does not exist yet.
    ...(start <= 0 ? { startsOnUse: true } : {}),
    resetsAt: end,
    startedAt: start > 0 ? start : 0,
    windowMs: start > 0 && end > start ? end - start : 0,
  }
}

const MIN_REFRESH_MS = 30_000
const QUOTA_FAILURE_TTL_MS = 60_000
// A one-turn handoff, not another result cache. Count from request start, not
// completion: even a very slow preflight may already be too old for billing.
const MAX_PREFLIGHT_AGE_MS = 5_000
// A resolver scopes one profile. Treat overlapping model calls as unmeasurable:
// the account endpoint reports a balance, not a breakdown by model request.
interface BalanceMeter {
  owner: string
  active: number
  started: number
  settled?: { balance: DoubaoQuota | undefined }
}
interface QuotaPreflight {
  credentials: DoubaoCredentials
  resolveCredentials: () => DoubaoCredentials
  sessionError: (fetchedAt?: number) => DoubaoQuota | undefined
  meter: BalanceMeter
  previous: BalanceMeter['settled']
}
interface QuotaCache {
  owner?: string
  result?: DoubaoQuota
  completedAt?: number
  pending?: Promise<DoubaoQuota>
  preflights: WeakMap<DoubaoQuota, QuotaPreflight>
  meters: WeakMap<() => DoubaoCredentials, BalanceMeter>
}
function newQuotaCache(): QuotaCache {
  return { preflights: new WeakMap(), meters: new WeakMap() }
}
let cache = newQuotaCache()

/**
 * Read the account's current quota.
 *
 * Never throws: an unreachable endpoint yields a `DoubaoQuota` carrying an
 * `error`, because a quota panel failure must not take down a chat request.
 */
export interface RawQuotaSection {
  usage_exhausted?: boolean
  window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
}

export interface RawQuotaData {
  window_limit_section?: RawQuotaSection
  enterprise_window_limit_section?: RawQuotaSection
  incentive_quota_section?: RawQuotaSection
  current_subscription?: { display?: { short_name?: string; product_name?: string } }
  member_info?: { hasActiveSubscription?: boolean }
  quota_remaining_amount?: string | number
  quota_blance_usage?: Array<{
    category?: number
    title?: string
    total_amount?: string | number
    used_amount?: string | number
    used_percent?: number
  }>
}

/**
 * Whether one raw window reports itself as fully consumed.
 *
 * The section-level `usage_exhausted` flag is NOT enough: the main section can
 * carry several windows at once (the monthly package and the 7-day rolling
 * cap). Hitting EITHER cap blocks further turns, while the section flag can
 * still be false because the other window has headroom. A user who has spent
 * ~20M tokens in a burst typically lands exactly here — the weekly cap is
 * spent, the monthly balance is not — and the next request is answered with
 * the umbrella code 710022004 ("rate limit") instead of a quota message.
 */
function rawWindowFull(raw: RawWindowLimit): boolean {
  if (typeof raw.used_percent === 'number' && Number.isFinite(raw.used_percent) && raw.used_percent >= 100) {
    return true
  }
  const used = parseAmount(raw.used_amount)
  const total = parseAmount(raw.total_amount)
  return used !== undefined && total !== undefined && total > 0 && used >= total
}

function anyWindowFull(section: RawQuotaSection | undefined): boolean {
  for (const group of section?.window_limit_groups ?? []) {
    for (const raw of group.window_limits ?? []) {
      if (rawWindowFull(raw)) return true
    }
  }
  return false
}

/**
 * Only report the account as exhausted when ALL active entitlements are
 * blocked: an exhausted promotional bonus must not block turns while the main
 * allowance still has headroom (and a remaining bonus can keep serving turns
 * after the main allowance runs out).
 *
 * Inside the main allowance, however, the windows are STACKED caps — the
 * monthly package AND the rolling windows must both have headroom — so any
 * single full window blocks that entitlement.
 */
export function evaluateQuotaExhausted(data: RawQuotaData | undefined): boolean {
  const hasActiveGroups = (section?: {
    window_limit_groups?: Array<{ window_limits?: RawWindowLimit[] }>
  }): boolean => Boolean(section?.window_limit_groups?.some((g) => (g.window_limits?.length ?? 0) > 0))

  const windowExhausted = data?.window_limit_section?.usage_exhausted
  const enterpriseExhausted = data?.enterprise_window_limit_section?.usage_exhausted
  const incentiveExhausted = data?.incentive_quota_section?.usage_exhausted

  const windowBlocked = windowExhausted === true || anyWindowFull(data?.window_limit_section)
  const enterpriseBlocked = enterpriseExhausted === true || anyWindowFull(data?.enterprise_window_limit_section)
  const incentiveBlocked = incentiveExhausted === true || anyWindowFull(data?.incentive_quota_section)

  const activeFlags: boolean[] = []
  if (typeof windowExhausted === 'boolean' || hasActiveGroups(data?.window_limit_section)) {
    activeFlags.push(windowBlocked)
  }
  if (typeof enterpriseExhausted === 'boolean' && hasActiveGroups(data?.enterprise_window_limit_section)) {
    activeFlags.push(enterpriseBlocked)
  }
  if (typeof incentiveExhausted === 'boolean' && hasActiveGroups(data?.incentive_quota_section)) {
    activeFlags.push(incentiveBlocked)
  }
  const fallbackFlags: boolean[] = []
  if (typeof windowExhausted === 'boolean') fallbackFlags.push(windowBlocked)
  if (typeof enterpriseExhausted === 'boolean') fallbackFlags.push(enterpriseBlocked)
  if (typeof incentiveExhausted === 'boolean') fallbackFlags.push(incentiveBlocked)
  const flags = activeFlags.length > 0 ? activeFlags : fallbackFlags
  return flags.length > 0 && flags.every(Boolean)
}

/** Human names for the quota windows, used when explaining a rejection. */
const QUOTA_WINDOW_LABELS: Readonly<Record<QuotaWindowType, string>> = {
  package: '套餐额度',
  five_hour: '5 小时额度',
  weekly: '近 7 天额度',
  incentive: '活动赠送额度',
}

/** Windows that cap the whole account on their own. */
const MAIN_QUOTA_WINDOWS: ReadonlySet<QuotaWindowType> = new Set(['package', 'five_hour', 'weekly'])

function isWindowFull(window: QuotaWindow): boolean {
  if (window.usedPercent >= 100) return true
  return window.usedAmount !== undefined
    && window.totalAmount !== undefined
    && window.totalAmount > 0
    && window.usedAmount >= window.totalAmount
}

/**
 * The busiest main quota window, as a 0-100 percentage. Falls back to every
 * window when the plan reports only promotional grants.
 */
export function quotaPressure(quota: DoubaoQuota): number {
  const main = quota.windows.filter((window) => MAIN_QUOTA_WINDOWS.has(window.type))
  const considered = main.length > 0 ? main : quota.windows
  return considered.reduce((max, window) => Math.max(max, window.usedPercent), 0)
}

/**
 * Whether a bare 710022004 is most likely the quota wall rather than an
 * ordinary throttle. Field reports (and the sibling fork's changelog) put the
 * wall at "quota nearly spent": upstream starts answering 710022004 while the
 * windows are almost full. Only consulted AFTER upstream already refused — the
 * preflight must not block usable quota.
 */
export const QUOTA_PRESSURE_THRESHOLD = 90
export function quotaNearlyExhausted(quota: DoubaoQuota, threshold: number = QUOTA_PRESSURE_THRESHOLD): boolean {
  return quotaPressure(quota) >= threshold
}

function quotaWindowName(window: QuotaWindow): string {
  // `label` is the server's feature_group_name ("general" for the main
  // windows), which means nothing to a user; only the promotional grants
  // carry a human label (「活动赠送额度」).
  return window.type === 'incentive'
    ? (window.label ?? QUOTA_WINDOW_LABELS.incentive)
    : QUOTA_WINDOW_LABELS[window.type]
}

/**
 * An actionable sentence for an exhausted quota, naming the spent window(s)
 * and when they come back. Used both by the preflight and to explain a bare
 * 710022004 that turned out to be the quota wall.
 */
export function describeQuotaExhaustion(quota: DoubaoQuota, now: number = Date.now()): string {
  const full = quota.windows.filter(isWindowFull)
  const names = [...new Set(full.map(quotaWindowName))]
  const deadlines = full.map((window) => window.resetsAt).filter((at) => at > now)
  const latest = deadlines.length > 0 ? Math.max(...deadlines) : undefined
  const head = names.length > 0 ? `豆包额度已用尽（${names.join('、')}）` : '豆包额度已用尽'
  return latest !== undefined
    ? `${head}，约 ${formatDuration(latest - now)} 后恢复。请等待额度重置后再试，或在豆包客户端查看「订阅与额度管理」。`
    : `${head}。请等待额度重置后再试，或在豆包客户端「订阅与额度管理」查看恢复时间。`
}

/**
 * An actionable sentence for the quota wall BEFORE it is fully spent — the
 * state in which upstream already answers 710022004.
 */
export function describeQuotaPressure(quota: DoubaoQuota, now: number = Date.now()): string {
  const main = quota.windows.filter((window) => MAIN_QUOTA_WINDOWS.has(window.type))
  const considered = main.length > 0 ? main : quota.windows
  const busiest = considered.reduce<QuotaWindow | undefined>(
    (best, window) => (best === undefined || window.usedPercent > best.usedPercent ? window : best),
    undefined,
  )
  if (busiest === undefined) return describeQuotaExhaustion(quota, now)
  if (busiest.usedPercent >= 100) return describeQuotaExhaustion(quota, now)
  const percent = Math.round(busiest.usedPercent)
  const reset = busiest.resetUnknown === true || busiest.resetsAt <= now
    ? ''
    : `，约 ${formatDuration(busiest.resetsAt - now)} 后恢复`
  return `豆包额度即将用尽（${quotaWindowName(busiest)}已用 ${percent}%${reset}），豆包已暂时限制请求。请等待额度恢复后再试，或在豆包客户端查看「订阅与额度管理」。`
}

const QUOTA_REQUEST_TIMEOUT_MS = 15_000
/** Tighter budget for pre-turn preflight so a stalled quota endpoint never delays chat dispatch by 15s. */
export const PREFLIGHT_QUOTA_TIMEOUT_MS = 3_500

function combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  return typeof anyFn === 'function' ? anyFn([a, b]) : a
}

interface QuotaOptions {
  force?: boolean
  credentials?: DoubaoCredentials | undefined
  /** Pass the shim's resolver alongside its credentials to retain profile renewals. */
  resolveCredentials?: () => DoubaoCredentials
  signal?: AbortSignal
  /** Optional per-call timeout override (ms); defaults to `QUOTA_REQUEST_TIMEOUT_MS`. */
  timeoutMs?: number
}

function staleQuota(fetchedAt = Date.now()): DoubaoQuota {
  return { exhausted: false, windows: [], fetchedAt, error: '额度查询期间账号已切换' }
}

function credentialFailure(credentials: DoubaoCredentials | undefined, fetchedAt = Date.now()): DoubaoQuota {
  return {
    exhausted: false, windows: [], fetchedAt,
    ...(credentials?.errorKind && { errorKind: credentials.errorKind }),
    error: credentials?.reason ?? '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
  }
}

export async function fetchQuota(options: QuotaOptions = {}): Promise<DoubaoQuota> {
  // Explicitly missing credentials must never fall back to the machine account.
  const explicit = 'credentials' in options
  const resolve = options.resolveCredentials ?? (explicit ? undefined : loadDoubaoCredentials)
  const credentials = explicit ? options.credentials : resolve?.()
  if (!credentials?.ok) return credentialFailure(credentials)

  // Only the active profile receives token renewals from readQuota. A known
  // msToken rotation must not invalidate a long turn; never ignore login cookies.
  const activeProfile = resolve === loadDoubaoCredentials
  const header = credentials.header
  const renewable = activeProfile && /(?:^|;\s*)sessionid(?:_ss)?=[^;]+/.test(header)
  const ownerOf = (value: string) => renewable
    ? value.split(';').map(part => part.trim()).filter(part => !part.startsWith('msToken=')).join('; ')
    : value
  const owner = ownerOf(header)
  const checkOwner = (fetchedAt?: number): DoubaoQuota | undefined => {
    if (!credentials.ok) return staleQuota(fetchedAt)
    if (!resolve) return
    try {
      const live = resolve()
      if (!live.ok && live.errorKind === 'dpapi_timeout') return credentialFailure(live, fetchedAt)
      // The renewed token can live in the in-memory overlay until the next
      // persistence pass. Either way, the login cookies must still match.
      if (live.ok && ownerOf(live.header) === owner) return
    } catch { /* An unverifiable session must not supply a balance. */ }
    return staleQuota(fetchedAt)
  }
  if (explicit) {
    const error = checkOwner()
    if (error) return error
  }
  if (activeProfile && cache.owner !== undefined && cache.owner !== owner) {
    // A credential reload can reveal a switch even without a login event.
    invalidateQuotaCache()
    invalidateRenewals()
    invalidateBrowserFingerprint()
  }
  const current = cache
  if (activeProfile) current.owner = owner
  const sessionError = (fetchedAt?: number) => current === cache ? checkOwner(fetchedAt) : staleQuota(fetchedAt)

  // A turn always starts a new request, even during a panel refresh. Only the
  // shim's explicit, account-bound read can be handed to the ledger once.
  if (explicit && resolve) {
    let meter = current.meters.get(resolve)
    if (!meter || meter.owner !== owner) {
      meter = { owner, active: 0, started: 0 }
      current.meters.set(resolve, meter)
    }
    const previous = meter.settled
    const quota = await readQuota(credentials, activeProfile, sessionError, options.signal, options.timeoutMs)
    // The resolver can return the very same credentials object for many turns.
    // An abandoned read must not evict another request's unclaimed baseline.
    current.preflights.set(quota, { credentials, resolveCredentials: resolve, sessionError, meter, previous })
    return quota
  }
  if (explicit || options.signal || !activeProfile) return readQuota(credentials, activeProfile, sessionError, options.signal, options.timeoutMs)
  if (current.pending) return current.pending
  if (current.result && current.completedAt !== undefined) {
    // An exhausted reading is re-read after a minute, not five: a reset, a
    // top-up or an upgrade must become visible quickly instead of pinning the
    // account behind a stale "used up" verdict.
    const ttl = current.result.error !== undefined || current.result.exhausted
      ? QUOTA_FAILURE_TTL_MS
      : options.force ? MIN_REFRESH_MS : QUOTA_TTL_MS
    if (Date.now() - current.completedAt < ttl) return current.result
  }
  // Capture the cache object so a late response cannot populate a new profile.
  current.pending = readQuota(credentials, true, sessionError)
  try {
    const result = await current.pending
    // Auth owns the DPAPI cooldown. Do not extend it with the quota failure TTL.
    if (result.errorKind === 'dpapi_timeout') return result
    current.result = result
    current.completedAt = Date.now()
    return result
  } finally {
    delete current.pending
  }
}

// A package and a rolling cap may both count the same debit. Promotional
// grants, in contrast, are separate balances.
function hasStackedCaps(windows: QuotaWindow[]): boolean {
  return windows.filter(w => w.type !== 'incentive').length > 1
}

/** Prefer the official total. Never substitute an incomplete or overlapping sum. */
export function remainingPointsOfQuota(quota: DoubaoQuota): number | undefined {
  if (quota.error !== undefined) return undefined
  if (quota.remainingPoints !== undefined) return Number.isFinite(quota.remainingPoints) ? quota.remainingPoints : undefined
  if (!quota.windows.length || hasStackedCaps(quota.windows)) return undefined
  let total = 0
  for (const w of quota.windows) {
    if (w.usedAmount === undefined || w.totalAmount === undefined || w.usedAmount > w.totalAmount) return undefined
    total += w.totalAmount - w.usedAmount
  }
  return total
}

type UsageCounter = QuotaWindow | NonNullable<DoubaoQuota['balanceUsage']>[number]

function reportedPercent(row: UsageCounter): number | undefined {
  // Unlike windows, balance categories never synthesize a display percentage.
  return 'windowType' in row ? row.reportedUsedPercent : row.usedPercent
}

/** Match by identity, not display order. Duplicates cannot be paired safely.
 * Complete, independent counters must agree with the balance delta; partial
 * counters can disprove a measurement but cannot supply the missing amount. */
function countersAgree<T extends UsageCounter>(
  before: T[], after: T[], key: (row: T) => string, debit: number,
): boolean {
  if (before.length !== after.length) return false
  if (!before.length) return true
  const remaining = new Map(after.map(row => [key(row), row]))
  if (remaining.size !== after.length) return false
  let complete = true
  let independent = 0
  let largestCap = 0
  let summed = 0
  for (const row of before) {
    const id = key(row)
    const next = remaining.get(id)
    if (!next || row.totalAmount !== next.totalAmount) return false
    remaining.delete(id)
    const a = reportedPercent(row), b = reportedPercent(next)
    if (row.usedAmount === undefined || next.usedAmount === undefined) {
      if (row.usedAmount !== next.usedAmount) return false
      if (a !== b && (a === undefined || b === undefined || b < a || debit === 0)) return false
      complete = false
      continue
    }
    const change = next.usedAmount - row.usedAmount
    if (change < 0 || change > debit) return false
    if (a !== undefined && b !== undefined) {
      if (b < a || (change === 0 && b !== a)) return false
      // Truncating or rounding both readings can shift their delta by up to
      // one percentage point, including a flat reading for a small debit.
      if (row.totalAmount !== undefined && row.totalAmount > 0
        && Math.abs((b - a) - change * 100 / row.totalAmount) > 1) return false
    }
    if (row.totalAmount === undefined) complete = false
    if ('windowType' in row && row.type !== 'incentive') largestCap = Math.max(largestCap, change)
    else independent += change
    summed += change
  }
  // Main caps can overlap. Grants are always additive. With no overlap the
  // lower and upper bounds coincide; missing counters only give a lower bound.
  return independent + largestCap <= debit && (!complete || debit <= summed)
}

// A credit or expiry can coincide with a debit and mask its size. Categories
// and windows describe the same balance, so check them separately, never add them.
function comparableBalances(before: DoubaoQuota, after: DoubaoQuota): boolean {
  if (before.plan !== after.plan || before.planActive !== after.planActive
    || (before.remainingPoints === undefined) !== (after.remainingPoints === undefined)) return false
  const start = remainingPointsOfQuota(before), end = remainingPointsOfQuota(after)
  if (start === undefined || end === undefined || end > start) return false
  const debit = start - end
  return countersAgree(before.balanceUsage ?? [], after.balanceUsage ?? [],
    c => JSON.stringify([c.category, c.title]), debit)
    && countersAgree(before.windows, after.windows,
      w => JSON.stringify([w.windowType, w.itemType, w.label, w.startedAt, w.resetsAt]), debit)
}

/** @internal Consume a fresh baseline and return its account-bound after-read.
 * The after-read bypasses both the panel cache and other turns' preflights. */
export function claimQuotaPreflight(
  quota: DoubaoQuota,
  credentials: DoubaoCredentials,
  resolveCredentials: () => DoubaoCredentials,
) {
  const probe = cache.preflights.get(quota)
  if (!probe || probe.credentials !== credentials || probe.resolveCredentials !== resolveCredentials) return undefined
  cache.preflights.delete(quota)
  const { meter } = probe
  const fresh = (reading: DoubaoQuota) => {
    const age = Date.now() - reading.fetchedAt
    return reading.error === undefined && age >= 0 && age < MAX_PREFLIGHT_AGE_MS
  }
  if (probe.sessionError()) return undefined

  // Even a turn with a failed or stale reading may spend points. Keep it
  // registered until completion so its cost cannot be assigned to a peer.
  let before = fresh(quota) ? quota : undefined
  if (before && meter.settled !== probe.previous) {
    // Another turn settled while this preflight was in flight or queued.
    // Only rebase comparable, fresh balances to avoid counting its spend twice.
    const last = meter.settled?.balance
    if (!last || !fresh(last) || last.remainingPoints === undefined || before.remainingPoints === undefined
      || !comparableBalances(before, last)) {
      before = undefined
    } else {
      before = last
    }
  }
  const exclusive = ++meter.active === 1
  const turn = ++meter.started
  let closed = false
  const valid = () => !closed && exclusive && turn === meter.started && !probe.sessionError()
    && before !== undefined && !before.windows.some(w => w.resetsAt > 0 && w.resetsAt <= Date.now())
  const close = (balance?: DoubaoQuota) => {
    if (closed) return
    closed = true
    meter.active--
    meter.settled = { balance }
  }
  return {
    before,
    discard: () => close(),
    async readAfter() {
      try {
        if (!valid() || !before) return undefined
        const after = await readQuota(credentials, resolveCredentials === loadDoubaoCredentials, probe.sessionError)
        if (!valid() || !comparableBalances(before, after)) return undefined
        close(after)
        return after
      } finally { close() }
    },
  }
}

async function readQuota(
  credentials: DoubaoCredentials,
  activeProfile: boolean,
  sessionError: QuotaPreflight['sessionError'],
  signal?: AbortSignal,
  timeoutMs: number = QUOTA_REQUEST_TIMEOUT_MS,
): Promise<DoubaoQuota> {
  const now = Date.now()
  try {
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : QUOTA_REQUEST_TIMEOUT_MS
    const timeoutSignal = typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(effectiveTimeout)
      : undefined
    signal = combineSignals(signal, timeoutSignal)
    // Independent credentials must neither inherit the active profile's cookie
    // overlay/fingerprint nor write response cookies back to that profile.
    const fingerprint = activeProfile ? undefined : null
    const token = activeProfile ? currentCookieValue(credentials, 'msToken') : credentials.pairs.get('msToken')
    const headers = buildHeaders(credentials, { 'content-type': 'application/json' }, fingerprint)
    if (!activeProfile) headers.cookie = credentials.header
    const response = await fetch(buildQueryUrl(QUOTA_ENDPOINT, token, fingerprint), {
      method: 'POST',
      headers,
      body: JSON.stringify({ product_line: 'membership' }),
      ...(signal === undefined ? {} : { signal }),
    })
    // A quota read is also an upstream turn: keep any msToken rotation it
    // returns, or the next chat request would replay the previous token.
    signal?.throwIfAborted()
    const headerError = sessionError(now)
    if (headerError) return headerError
    if (activeProfile) absorbSetCookies(response.headers, credentials)
    if (!response.ok) {
      const error = response.status === 401 || response.status === 403
        ? `HTTP ${response.status} (session rejected)`
        : `HTTP ${response.status}`
      return { exhausted: false, windows: [], fetchedAt: now, error }
    }
    const payload = (await response.json()) as {
      code?: unknown
      msg?: unknown
      message?: unknown
      extra?: unknown
      data?: RawQuotaData | null
    }
    signal?.throwIfAborted()
    const bodyError = sessionError(now)
    if (bodyError) return bodyError
    const code = doubaoBusinessCode(payload.code)
    if (code !== undefined && code !== 0) {
      const msg = typeof payload.msg === 'string' && payload.msg !== ''
        ? payload.msg
        : typeof payload.message === 'string'
          ? payload.message
          : ''
      if (code === CODE_RATE_LIMITED) {
        // The quota endpoint also has an explicit legacy slide-verification message.
        const verifySubtype = doubaoVerifyDecisionSubtype(payload.extra)
        const verified = verifySubtype !== undefined
          || (payload.extra == null && msg.trim().toLowerCase() === 'slide verify')
        return {
          exhausted: false, windows: [], fetchedAt: now,
          errorKind: verified ? 'risk_challenge' : 'request_rejected',
          error: verified
            ? (verifySubtype === 'semantic_reasoning'
                ? 'Doubao human verification required (semantic_reasoning, 710022004)'
                : 'Doubao slider verification required (710022004)')
            : 'Doubao quota request rejected (710022004)',
        }
      }
      const error = code === 710012001
        ? `Doubao session rejected (710012001)${msg ? `: ${msg}` : ''}`
        : `Doubao quota error ${code}${msg ? `: ${msg}` : ''}`
      return { exhausted: false, windows: [], fetchedAt: now, error }
    }
    if (payload.data === undefined || payload.data === null || typeof payload.data !== 'object') {
      return { exhausted: false, windows: [], fetchedAt: now, error: 'Doubao quota response missing data' }
    }

    // Two sections, one list: the regular windows and the promotional grants
    // that Doubao shows above them ("活动赠送额度"). Reading only the first
    // section hid the grant that was actually being consumed.
    const sections = [
      payload.data.window_limit_section,
      payload.data.incentive_quota_section,
    ]
    const windows: QuotaWindow[] = []
    for (const section of sections) {
      for (const group of section?.window_limit_groups ?? []) {
        for (const limit of group.window_limits ?? []) {
          const normalized = normalizeWindow(limit, group.feature_group_name)
          if (normalized) windows.push(normalized)
        }
      }
    }

    const quota: DoubaoQuota = {
      exhausted: evaluateQuotaExhausted(payload.data),
      windows,
      fetchedAt: now,
    }
    const plan = payload.data.current_subscription?.display?.short_name
    if (plan) quota.plan = plan
    if (payload.data.member_info?.hasActiveSubscription !== undefined) {
      quota.planActive = payload.data.member_info.hasActiveSubscription
    }
    const remPts = parseAmount(payload.data.quota_remaining_amount)
    if (remPts !== undefined) quota.remainingPoints = remPts
    if (Array.isArray(payload.data.quota_blance_usage)) {
      quota.balanceUsage = payload.data.quota_blance_usage.map((b) => {
        const usedAmount = parseAmount(b.used_amount)
        const totalAmount = parseAmount(b.total_amount)
        return {
          ...(typeof b.category === 'number' ? { category: b.category } : {}),
          title: typeof b.title === 'string' && b.title !== '' ? b.title : '额度',
          ...(usedAmount === undefined ? {} : { usedAmount }),
          ...(totalAmount === undefined ? {} : { totalAmount }),
          ...(typeof b.used_percent === 'number' ? { usedPercent: b.used_percent } : {}),
        }
      })
    }

    return quota
  } catch (error) {
    return { exhausted: false, windows: [], fetchedAt: now, error: (error as Error).message }
  }
}

/** Detach the previous account's cache and any pending read. */
export function invalidateQuotaCache(): void {
  cache = newQuotaCache()
}

/** Convenience lookup for a specific window. */
export function findWindow(quota: DoubaoQuota, type: QuotaWindowType): QuotaWindow | undefined {
  return quota.windows.find((window) => window.type === type)
}

/**
 * Milliseconds until a window resets, clamped at zero.
 * Drives the countdown the user asked for.
 */
export function millisUntilReset(window: QuotaWindow, now = Date.now()): number {
  if (window.resetUnknown === true) return 0
  return Math.max(0, window.resetsAt - now)
}

/** Human-readable duration, e.g. `4h 12m`. */
export function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const parts: string[] = []
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  if (!days && !hours && seconds) parts.push(`${seconds}s`)
  return parts.join(' ') || '0s'
}
