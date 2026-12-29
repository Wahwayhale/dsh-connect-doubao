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
import { absorbSetCookies, buildHeaders, buildQueryUrl, CODE_RATE_LIMITED, currentCookieValue, doubaoBusinessCode, doubaoVerifyDecisionSubtype, QUOTA_ENDPOINT } from './doubao-account-http.ts'

/** Quota results are cached briefly so a chatty session does not hammer the API. */
export const QUOTA_TTL_MS = 5 * 60 * 1000

export type QuotaWindowType = 'package' | 'five_hour' | 'weekly' | 'incentive'

export interface QuotaWindow {
  type: QuotaWindowType
  /** Raw window_type from the server. */
  windowType: number
  /** Percent of this window already consumed, 0-100. */
  usedPercent: number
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
  errorKind?: 'request_rejected' | 'risk_challenge'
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
  const used = typeof raw.used_percent === 'number' ? raw.used_percent : (fromAmounts ?? 0)
  const base = {
    type,
    windowType: raw.window_type as number,
    usedPercent: used,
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
interface QuotaCache {
  result?: DoubaoQuota
  completedAt?: number
  pending?: Promise<DoubaoQuota>
}
let cache: QuotaCache = {}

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

function combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  return typeof anyFn === 'function' ? anyFn([a, b]) : a
}

export async function fetchQuota(
  options: { force?: boolean; credentials?: DoubaoCredentials; signal?: AbortSignal } = {},
): Promise<DoubaoQuota> {
  // Independent callers with their own account or cancellation scope must never
  // overwrite or cancel the active profile's reading.
  if (options.credentials || options.signal) return readQuota(options)
  const current = cache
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
  current.pending = readQuota({})
  try {
    current.result = await current.pending
    current.completedAt = Date.now()
    return current.result
  } finally {
    delete current.pending
  }
}

async function readQuota(options: { credentials?: DoubaoCredentials; signal?: AbortSignal }): Promise<DoubaoQuota> {
  const now = Date.now()
  const credentials = options.credentials ?? loadDoubaoCredentials()
  if (!credentials.ok) {
    return {
      exhausted: false,
      windows: [],
      fetchedAt: now,
      error: credentials.reason ?? '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
    }
  }

  try {
    const timeoutSignal = typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS)
      : undefined
    const signal = combineSignals(options.signal, timeoutSignal)
    const response = await fetch(buildQueryUrl(QUOTA_ENDPOINT, currentCookieValue(credentials, 'msToken')), {
      method: 'POST',
      headers: buildHeaders(credentials, { 'content-type': 'application/json' }),
      body: JSON.stringify({ product_line: 'membership' }),
      ...(signal === undefined ? {} : { signal }),
    })
    // A quota read is also an upstream turn: keep any msToken rotation it
    // returns, or the next chat request would replay the previous token.
    absorbSetCookies(response.headers, credentials)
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
  cache = {}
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
