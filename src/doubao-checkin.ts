/**
 * 豆包「做任务领额度」——每日签到，for the plugin card.
 *
 * Reached at `/plugins/dsh-connect-doubao/checkin` on the Harness web server.
 *
 * SECURITY: like every other route here this is a NUMBER view. The response
 * carries a day count, a reward amount and a coarse status word — never a
 * cookie, a token, an account id or a phone number. The request is made with
 * the SAME credential the chat path uses, so there is no second login.
 *
 * The campaign endpoints are the web container's (aid 497858), not the desktop
 * client's (aid 582478): signing in from the desktop identity returns
 * "campaign not found". Both identities share one cookie jar, so the switch is
 * a query-parameter change only — see {@link CAMPAIGN_PARAMS}.
 *
 * @module dsh-connect-doubao/checkin
 */
import { randomUUID } from 'node:crypto'
import { absorbSetCookies, browserFingerprint, buildHeaders, currentCookieValue } from './doubao-account-http.ts'
import { loadDoubaoCredentials } from './doubao-auth.ts'

export { DOUBAO_CHECKIN_PATH } from './shared/api-paths.ts'

/** The campaign group. Changes when Doubao rotates the promotion. */
export const CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3'

/**
 * Query shape for the campaign endpoints.
 *
 * aid 497858 is the WEB container. The activity page 404s under the desktop
 * aid, so these four fields cannot come from {@link CLIENT_PARAMS}; the device
 * ids still do, and they are appended per request.
 */
const CAMPAIGN_PARAMS: Record<string, string> = {
  aid: '497858',
  real_aid: '497858',
  device_platform: 'web',
  doubao_device_platform: 'web',
  version_code: '20800',
  pkg_type: 'release_version',
  language: 'zh',
}

const DETAIL_ENDPOINT = 'https://www.doubao.com/alice/ug/campaign/v3/detail/'
const CHECKIN_ENDPOINT = 'https://www.doubao.com/alice/ug/campaign/landing/checkin'

/** Reopening settings within a minute can reuse the same reading. */
const DETAIL_TTL_MS = 60 * 1000

/** Hard ceiling for one campaign HTTP call (prevents multi-minute undici hangs). */
export const CAMPAIGN_TIMEOUT_MS = 15_000

/**
 * Sign-in state as the card renders it.
 *
 * `unknown` is a real state, not an error: the detail read can fail while the
 * session is fine, and showing "not signed in" there would push the user to
 * press a button that cannot help.
 */
export type DoubaoCheckinState = 'signed' | 'unsigned' | 'unknown'

export interface DoubaoCheckinView {
  ok: boolean
  /** Today's sign-in state. */
  state: DoubaoCheckinState
  /** Beijing-time date the state refers to, `YYYY-MM-DD`. */
  date: string | null
  /** Consecutive days including today, when the server reports it. */
  continuousDays: number | null
  /** Total days ever signed, when reported. */
  totalDays: number | null
  /** Reward points granted by TODAY's sign-in, when reported. */
  rewardAmount: number | null
  /** Pending rewards the card may offer to claim. */
  claimableCount: number
  /** Total points already earned in this campaign. */
  totalEarned: number | null
  /** Coarse failure class; null on success. Never a raw upstream string. */
  reason: string | null
  /** Short human-readable detail. Truncated, secret-free. */
  detail: string | null
  /** Attached by the `/checkin` route: live auto-checkin scheduler status. */
  auto?: DoubaoAutoCheckinStatus
}

/** Public view of the auto-checkin scheduler's state for today. */
export interface DoubaoAutoCheckinStatus {
  enabled: boolean
  date: string
  attempts: number
  lastAttemptAt: number
  done: boolean
  outcome: 'signed' | 'already' | 'failed' | null
  reason: string | null
}

interface CampaignTask {
  task_kind?: string
  task_status?: number
  task_id?: string | number
  campaign_code?: string
  title?: string
  subtitle?: string
  daily_checkin?: {
    checked_in_today?: boolean
    continuous_days?: number
    total_days?: number
    last_checkin_date?: string
    reward?: { reward_amount?: number }
  }
  reward_summaries?: { reward_amount?: number }[]
}

interface CampaignDetail {
  progress?: { total_amount?: number }
  tasks?: CampaignTask[]
  milestones?: CampaignTask[]
}

let cachedDetail: { at: number; value: CampaignDetail } | undefined
let pendingDetail: { date: string; force: boolean; promise: Promise<CampaignDetail> } | undefined

/** Drop the detail cache (after a sign-in, or on an explicit refresh). */
export function invalidateCheckinCache(): void {
  cachedDetail = undefined
  pendingDetail = undefined
}

/** Today's date in Beijing, which is the day the campaign counts. */
export function beijingDate(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

type CampaignFailureReason = 'dpapi_timeout' | 'login_expired' | 'risk_control' | 'client_required' | 'campaign_changed' | 'upstream_error'

class CampaignError extends Error {
  constructor(readonly reason: CampaignFailureReason) {
    super(reason)
  }
}

// Only expose our own reason codes, never raw fetch errors (which may quote URLs or cookies).
function failureReason(error: unknown): string {
  return error instanceof CampaignError ? error.reason : 'network_error'
}

/**
 * Coarse failure class from an upstream payload.
 *
 * The raw message is never forwarded: it can quote the request and would then
 * put a fragment of the session into the browser. The card only needs to know
 * which ACTION to suggest.
 */
function classify(payload: { code?: unknown; message?: unknown; msg?: unknown }, httpStatus: number): CampaignFailureReason {
  const text = String(payload.message ?? payload.msg ?? '')
  const code = String(payload.code ?? '').trim()
  // 710012001 is Doubao's session-rejected code (same as doubao-quota.ts).
  if (httpStatus === 401 || ['10001', '10002', '10003', '710012001'].includes(code)) return 'login_expired'
  // 710010702 is returned by landing/checkin when called outside the official
  // Doubao client/page runtime context; retrying over plain HTTP cannot fix it.
  if (code === '710010702') return 'client_required'
  if (text.includes('重新登录') || (text.includes('会话') && text.includes('过期'))) return 'login_expired'
  if (text.includes('campaign') || text.includes('活动')) return 'campaign_changed'
  if (/captcha|verify|验证|风控|滑块/i.test(text)) return 'risk_control'
  return 'upstream_error'
}

async function postCampaign(
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const credentials = loadDoubaoCredentials()
  if (!credentials.ok) {
    // A local decryption timeout says nothing about session validity. Keep today's retries open.
    throw new CampaignError(credentials.errorKind === 'dpapi_timeout' ? 'dpapi_timeout' : 'login_expired')
  }
  // The campaign identity replaces the desktop one wholesale. A browser
  // fingerprint (written by the login flow) supplies the WEB UA and the web
  // device id; without one we send the hard-coded web query and the default
  // headers, which is still a coherent web identity — what must NEVER happen is
  // a web query paired with the desktop `SamanthaDoubao/` UA, which is the
  // mismatch that trips risk control.
  const fingerprint = browserFingerprint()
  const query: Record<string, string> = { ...CAMPAIGN_PARAMS }
  const fingerprintQuery = fingerprint?.query
  if (fingerprintQuery !== undefined) {
    // The fingerprint owns the device id / version pair; taking it wholesale
    // keeps one identity instead of merging two.
    Object.assign(query, fingerprintQuery, CAMPAIGN_PARAMS)
  }
  const msToken = credentials.pairs instanceof Map ? currentCookieValue(credentials, 'msToken') : undefined
  if (msToken) query.msToken = msToken
  query.web_tab_id = randomUUID()
  const endpoint = `${path}?${new URLSearchParams(query).toString()}`
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: buildHeaders(credentials, {
      'content-type': 'application/json',
      Referer: 'https://www.doubao.com/pc/agent-explore?enter_method=fixed_entry',
    }, fingerprint),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CAMPAIGN_TIMEOUT_MS),
  })
  // Keep the msToken chain rolling even when the only traffic this minute is a
  // sign-in / reward read; ignoring its rotation would age the next chat token.
  absorbSetCookies(response.headers, credentials)
  let payload: Record<string, unknown>
  try {
    payload = (await response.json()) as Record<string, unknown>
  } catch {
    payload = { message: 'upstream returned non-JSON' }
  }
  return { status: response.status, payload }
}

/** Read the campaign detail, honouring the short cache. */
async function readDetail(force: boolean): Promise<CampaignDetail> {
  const date = beijingDate()
  // A manual refresh after using the official client cannot reuse an older
  // background read. Concurrent refreshes still share a single forced request.
  if (pendingDetail?.date === date && (!force || pendingDetail.force)) return pendingDetail.promise
  if (!force && cachedDetail !== undefined && Date.now() - cachedDetail.at < DETAIL_TTL_MS
      && beijingDate(cachedDetail.at) === date) {
    return cachedDetail.value
  }
  const pending = { date, force, promise: fetchDetail() }
  pendingDetail = pending
  try {
    const value = await pending.promise
    if (pendingDetail === pending && date === beijingDate()) cachedDetail = { at: Date.now(), value }
    return value
  } finally {
    if (pendingDetail === pending) pendingDetail = undefined
  }
}

async function fetchDetail(): Promise<CampaignDetail> {
  const { status, payload } = await postCampaign(DETAIL_ENDPOINT, { campaign_group_code: CAMPAIGN_GROUP })
  if (status === 401) throw new CampaignError('login_expired')
  if (payload.code !== 0) {
    throw new CampaignError(classify(payload, status))
  }
  return (payload.data ?? {}) as CampaignDetail
}

/** Map a detail payload onto the card view. Pure, so it is testable offline. */
export function checkinViewOf(detail: CampaignDetail, now = Date.now()): DoubaoCheckinView {
  const signin = (detail.tasks ?? []).find((task) => task.task_kind === 'daily_signin')
  const checkin = signin?.daily_checkin
  const claimable = [...(detail.tasks ?? []), ...(detail.milestones ?? [])]
    .filter((task) => task.task_status === 2 && task.task_id !== undefined)
  return {
    ok: true,
    state: checkin?.checked_in_today === true ? 'signed' : checkin === undefined ? 'unknown' : 'unsigned',
    date: checkin?.checked_in_today ? checkin.last_checkin_date ?? beijingDate(now) : beijingDate(now),
    continuousDays: checkin?.continuous_days ?? null,
    totalDays: checkin?.total_days ?? null,
    rewardAmount: checkin?.reward?.reward_amount ?? null,
    claimableCount: claimable.length,
    totalEarned: detail.progress?.total_amount ?? null,
    reason: null,
    detail: null,
  }
}

/** A view carrying only a failure, with every number unknown. */
function failureView(reason: string, detail: string | null): DoubaoCheckinView {
  return {
    ok: false, state: 'unknown', date: beijingDate(),
    continuousDays: null, totalDays: null, rewardAmount: null,
    claimableCount: 0, totalEarned: null,
    reason, detail,
  }
}

/** Read today's sign-in state without changing it. */
export async function doubaoCheckinView(options: { force?: boolean } = {}): Promise<DoubaoCheckinView> {
  try {
    const detail = await readDetail(options.force === true)
    return checkinViewOf(detail)
  } catch (error: unknown) {
    return failureView(failureReason(error), null)
  }
}

/** Outcome of a sign-in attempt. */
export interface DoubaoSigninResult {
  ok: boolean
  /** True when today's sign-in had already been recorded — no new reward. */
  alreadySigned: boolean
  /** Points granted by THIS call; 0 when idempotent. */
  rewardAmount: number
  continuousDays: number | null
  date: string | null
  reason: string | null
  detail: string | null
}

/**
 * Sign in for today.
 *
 * Idempotent upstream: a repeat call returns `idempotent: true` rather than an
 * error, and the view reports that as `alreadySigned`. A client-only rejection
 * is different: the scheduler and card suppress further attempts for the day.
 */
export async function doubaoSignin(): Promise<DoubaoSigninResult> {
  let res: { status: number; payload: Record<string, unknown> }
  try {
    res = await postCampaign(CHECKIN_ENDPOINT, { scene: CAMPAIGN_GROUP })
  } catch (error: unknown) {
    return {
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: failureReason(error), detail: null,
    }
  }
  const { status, payload } = res
  if (status === 401) {
    return { ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null, date: null, reason: 'login_expired', detail: null }
  }
  if (payload.code !== 0) {
    const reason = classify(payload, status)
    const rawCode = String(payload.code ?? '').trim()
    const detail = /^[0-9]+$/.test(rawCode) ? `code ${rawCode}` : null
    return {
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null, date: null,
      reason, detail,
    }
  }
  const data = (payload.data ?? {}) as {
    idempotent?: boolean
    reward_amount?: number
    continuous_days?: number
    checkin_date?: string
  }
  // The detail cache is now stale by definition.
  invalidateCheckinCache()
  const already = data.idempotent === true
  return {
    ok: true,
    alreadySigned: already,
    rewardAmount: already ? 0 : Number(data.reward_amount ?? 0),
    continuousDays: data.continuous_days ?? null,
    date: data.checkin_date ?? beijingDate(),
    reason: null,
    detail: null,
  }
}
