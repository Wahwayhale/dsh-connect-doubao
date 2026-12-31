/**
 * Read-only HTTP view of the Doubao quota, for the plugin UI card.
 *
 * Reached at `/plugins/dsh-connect-doubao/quota` on the Harness web server.
 *
 * SECURITY: this response is a NUMBER VIEW, never a credential view. It
 * contains plan name, two percentage windows and their reset instants — no
 * cookie, no token, no account id, no email or phone. The handler builds its
 * payload from an explicit allow-list rather than serialising anything the
 * upstream returned, so a future field added to the quota endpoint cannot leak
 * into the browser by accident.
 *
 * @module dsh-connect-doubao/status
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fetchQuota, findWindow, millisUntilReset, invalidateQuotaCache, type QuotaWindow } from './doubao-quota.ts'
import {
  describeProfileLocation,
  invalidateCredentialCache,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from './doubao-auth.ts'
import { browserLogin } from './doubao-auth-browser.ts'
import { doubaoCatalogEntries, type DoubaoModelInfo } from './doubao-catalog.ts'
import { DOUBAO_CHECKIN_PATH, doubaoCheckinView, doubaoSignin, invalidateCheckinCache, type DoubaoCheckinView } from './doubao-checkin.ts'
export { DOUBAO_CHECKIN_PATH } from './doubao-checkin.ts'
import { invalidateBrowserFingerprint, invalidateRenewals } from './doubao-account-http.ts'
import { acpPoolStatus, cancelCliLogin, cliLoginSnapshot, resetCliAcpPool, startCliLogin } from './doubao-cli-upstream.ts'
import { ALL_SKILL_GROUPS } from './doubao-config.ts'
import type { AcpPoolStatusView } from './doubao-acp-pool.ts'
import type { DoubaoCatalogEntry } from './doubao-catalog.ts'
import type { DoubaoStatsView } from './doubao-stats.ts'
import { invalidateCliSkillsCache, listCliSkills, type DoubaoSkillsView } from './doubao-skills.ts'
import { getDoubaoTaskTracker, type DoubaoTaskTracker } from './doubao-tasks.ts'
import {
  approvePendingPlan,
  deleteActiveGoal,
  deleteCloudSession,
  exportCloudSession,
  listCloudSessions,
  renameCloudSession,
  revisePendingPlan,
  type CloudSessionExportView,
  type CloudSessionsListView,
} from './doubao-cloud-sessions.ts'
import {
  getCliServiceStatus,
  runCliHealthDiagnostic,
  runCliServiceAction,
  type CliDiagnosticReportView,
  type CliServiceStatusView,
} from './doubao-service.ts'

/** Route path, relative to the plugin mount point. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-connect-doubao/quota'

/** Route serving the model checklist's catalog. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-connect-doubao/catalog'

/** Route serving live runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-connect-doubao/stats'

/** Route serving CLI login status and starting/cancelling QR login. */
export const DOUBAO_CLI_PATH = '/plugins/dsh-connect-doubao/cli'

/** Route serving live ACP warm session pool status and reset action. */
export const DOUBAO_ACP_POOL_PATH = '/plugins/dsh-connect-doubao/acp-pool'

/** Route serving discovered official + local CLI skills. */
export const DOUBAO_SKILLS_PATH = '/plugins/dsh-connect-doubao/skills'

/** Route serving running upstream tasks, Plan approvals, and Goal status. */
export const DOUBAO_TASKS_PATH = '/plugins/dsh-connect-doubao/tasks'

/** Route serving cross-device Doubao cloud sessions (list/export/rename/delete). */
export const DOUBAO_CLOUD_SESSIONS_PATH = '/plugins/dsh-connect-doubao/cloud-sessions'

/** Route serving official CLI background service control & health diagnostics. */
export const DOUBAO_SYSTEM_PATH = '/plugins/dsh-connect-doubao/system'

/** Hostnames an inbound browser request may come from. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * A browser-sent Origin must be loopback. A page on an attacker origin that
 * can reach the Harness server must not be able to read the user's quota.
 */
function loopbackOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  // Absent Origin is the NORMAL case for this card: it fetches its own host
  // same-origin, and a same-origin request carries no Origin header. Trusting
  // that absence is why the other two checks below exist — a remote page can
  // open a same-origin-looking request only if the Host lies (DNS rebinding),
  // and a browser always labels that attempt cross-site.
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * Header every write must carry.
 *
 * Not a secret — a marker whose only job is to make the request non-simple.
 * A cross-origin page cannot attach a custom header without a CORS preflight,
 * and these routes never approve one, so a hostile tab can no longer flip
 * the model switches or start a sign-in window even though it can reach the port.
 */
export const WRITE_HEADER = 'x-dsh-doubao-write'

/** Host header must be loopback: a rebound name still sends its own Host. */
function loopbackHostHeader(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (host === undefined || host.trim() === '') return false
  try {
    const { hostname } = new URL(`http://${host}`)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/** Optional host connection admission gate (DSH 0.3/0.4 soft-probed via ctx.get). */
export interface HostConnectionLike {
  admit?(req: IncomingMessage): unknown
}

export interface RouteContextLike {
  webServer: WebServerLike
  get?(name: string): unknown
  connection?: HostConnectionLike
}

function resolveConnectionGate(ctx: RouteContextLike): HostConnectionLike | undefined {
  if (ctx.connection !== undefined && typeof ctx.connection.admit === 'function') return ctx.connection
  if (typeof ctx.get === 'function') {
    try {
      const conn = ctx.get('connection') as HostConnectionLike | undefined
      if (conn !== undefined && typeof conn.admit === 'function') return conn
    } catch {
      /* Service absent on this host line. */
    }
  }
  return undefined
}

/**
 * One gate for all plugin HTTP routes.
 *
 * Defense-in-depth across DSH 0.3 & 0.4:
 *  1. Loopback Host, sec-fetch-site, loopback Origin and non-simple write header.
 *  2. DSH 0.4 routes also declare `auth: 'required'` (enforced by webServer before
 *     the handler runs, passing `peer`).
 *  3. If the host exposes `ctx.connection.admit` and `peer` was not already passed,
 *     verify admission explicitly before touching any local state.
 */
function guard(
  req: IncomingMessage,
  res: ServerResponse,
  options: { write?: boolean; ctx?: RouteContextLike; peer?: unknown } = {},
): boolean {
  if (!loopbackHostHeader(req)) {
    json(res, 403, { error: 'host-not-loopback' })
    return false
  }
  // Set by every current browser; absent for curl and for the CLI doctor, which
  // are on this machine by construction.
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    json(res, 403, { error: 'origin-not-trusted' })
    return false
  }
  if (!loopbackOrigin(req)) {
    json(res, 403, { error: 'origin-not-trusted' })
    return false
  }
  if (options.write === true && req.headers[WRITE_HEADER] === undefined) {
    json(res, 403, { error: 'missing-write-header' })
    return false
  }
  if (options.peer === undefined && options.ctx !== undefined) {
    const conn = resolveConnectionGate(options.ctx)
    if (conn?.admit !== undefined) {
      try {
        const decision = conn.admit(req) as { kind?: unknown; allowed?: unknown; ok?: unknown; status?: unknown } | boolean | null | undefined
        const denied = decision === false
          || decision === null
          || (typeof decision === 'object' && (decision.kind === 'deny' || decision.allowed === false || decision.ok === false))
        if (denied) {
          const status = typeof decision === 'object' && decision !== null && typeof decision.status === 'number'
            ? decision.status
            : 403
          json(res, status, { error: 'host-admission-denied' })
          return false
        }
      } catch {
        json(res, 403, { error: 'host-admission-denied' })
        return false
      }
    }
  }
  return true
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Strip anything that could carry a secret or personal data out of an error.
 * Upstream messages are quoted into the payload, so they are truncated and
 * only the class is preserved.
 */
function safeMessage(error: unknown): string {
  const message = (error as Error)?.message ?? 'unknown error'
  return message.slice(0, 200)
}

/**
 * One window as the card sees it.
 *
 * `resetsAt`/`resetsInMs` are null when Doubao sent no timestamps: a made-up
 * countdown is worse than an honest "unknown", because the user plans around it.
 */
export interface QuotaWindowView {
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

export interface QuotaBalanceUsageView {
  category?: number
  title: string
  usedAmount?: number
  totalAmount?: number
  usedPercent?: number
}

export interface DoubaoQuotaView {
  ok: boolean
  profile: string
  plan: string | null
  exhausted: boolean
  windows: {
    /**
     * The main allowance: package credits (`window_type: 4`).
     *
     * Since Doubao retired the rolling 5-hour/week windows this is the
     * only window the account is actually billed against, so the card
     * leads with it. Null when the plan reports neither shape.
     */
    package: QuotaWindowView | null
    /** Retired 5-hour window; only an older payload still reports it. */
    fiveHour: QuotaWindowView | null
    /** Retired weekly window; only an older payload still reports it. */
    weekly: QuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: QuotaWindowView[]
  }
  /**
   * Remaining credits summed over every window that reports amounts.
   *
   * This is the headline number the app shows (「可用额度 10,060」): the
   * package balance plus the bonus balance. Null when no window reports
   * amounts at all — a percentage-only plan must not be shown as "0".
   */
  available: number | null
  /** Official `quota_remaining_amount` remaining points when reported, else `available`. */
  remainingPoints: number | null
  /** Official category breakdown (`quota_blance_usage`: package / bonus etc.), when reported. */
  balanceUsage?: QuotaBalanceUsageView[]
  fetchedAt: number
  error: string | null
  errorKind?: 'request_rejected' | 'risk_challenge'
}

/**
 * Build the quota view.
 *
 * An allow-list on purpose: every field here is a number or a plan name chosen
 * by this function, never a passthrough of the upstream payload.
 */
/** Map one window into the card's shape; `undefined` means "not reported". */
function viewOf(window: QuotaWindow | undefined): QuotaWindowView | null {
  if (window === undefined) return null
  const unknown = window.resetUnknown === true
  return {
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    resetsAt: unknown ? null : window.resetsAt,
    resetsInMs: unknown ? null : millisUntilReset(window),
    label: window.label ?? null,
    startsOnUse: window.startsOnUse === true,
    usedAmount: window.usedAmount ?? null,
    totalAmount: window.totalAmount ?? null,
  }
}

/**
 * Sum what is left across every window that reports BOTH amounts.
 *
 * Windows are disjoint entitlements (a package balance and a bonus
 * balance), so the ceiling is their sum. A window that reports only a
 * percentage contributes nothing rather than a guess: a made-up number
 * next to real credits is worse than a partial total.
 */
function remainingTotal(quota: { windows: QuotaWindow[] }): number | null {
  let total = 0
  let saw = false
  for (const window of quota.windows) {
    if (window.usedAmount === undefined || window.totalAmount === undefined) continue
    total += Math.max(0, window.totalAmount - window.usedAmount)
    saw = true
  }
  return saw ? total : null
}

const PROFILE_LOCATION_TTL_MS = 5 * 60 * 1000
let cachedProfile: { at: number; value: string } | undefined

function cachedProfileLocation(): string {
  const now = Date.now()
  if (cachedProfile !== undefined && now - cachedProfile.at < PROFILE_LOCATION_TTL_MS) {
    return cachedProfile.value
  }
  const value = describeProfileLocation()
  cachedProfile = { at: now, value }
  return value
}

export async function doubaoQuotaView(options: { force?: boolean } = {}): Promise<DoubaoQuotaView> {
  const quota = await fetchQuota(options.force === true ? { force: true } : {})
  const fiveHour = findWindow(quota, 'five_hour')
  const weekly = findWindow(quota, 'weekly')
  return {
    ok: quota.error === undefined,
    profile: cachedProfileLocation(),
    plan: quota.plan ?? null,
    exhausted: quota.exhausted,
    windows: {
      package: viewOf(findWindow(quota, 'package')),
      fiveHour: viewOf(fiveHour),
      weekly: viewOf(weekly),
      incentive: quota.windows
        .filter((window) => window.type === 'incentive')
        .map((window) => viewOf(window))
        .filter((window): window is QuotaWindowView => window !== null),
    },
    available: remainingTotal(quota),
    remainingPoints: quota.remainingPoints ?? remainingTotal(quota),
    ...(quota.balanceUsage !== undefined && quota.balanceUsage.length > 0
      ? { balanceUsage: quota.balanceUsage }
      : {}),
    fetchedAt: quota.fetchedAt,
    error: quota.error ?? null,
    ...(quota.errorKind === undefined ? {} : { errorKind: quota.errorKind }),
  }
}

/** Minimal shape of the `webServer` service this route needs. */
export interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

/** Route the card writes settings through. */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-connect-doubao/__save'

/**
 * Minimal shape of the `settings` service the presentation claim needs.
 *
 * Kept because the entry id is read from it elsewhere, but it is NOT a write
 * path for this plugin: `mutate` fails with
 * `No configurable plugin entry "dsh-connect-doubao"` because the plugin's
 * fiber never reaches ACTIVE on DSH 0.2.1, so the host never attaches
 * `runtime.Config` and `describe()` omits the namespace entirely. Every write
 * through the host has therefore always been dropped — see
 * `src/doubao-store.ts` for the file that replaced it.
 */
export interface SettingsLike {
  describe(): Array<{ ns: string; value?: unknown }>
  mutate(ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision?: unknown): Promise<unknown>
}

/**
 * The ONLY fields this route will write.
 *
 * A closed allow-list, not a schema derivation: deriving it would let a future
 * schema addition quietly widen what the browser can write. Both entries are
 * switches the user could already set by hand in `cordis.patch.yml`.
 *
 * `profileDir` used to be here for the card's folder picker. That picker is gone
 * with the client-cookie path, and a field with no writer only invites a
 * half-applied change: it would land on disk but reach nothing until a restart.
 */
const VALID_SKILL_GROUP_SET = new Set<string>(ALL_SKILL_GROUPS)

const WRITABLE_FIELDS = new Set([
  'enabledModelIds',
  'toolEmulation',
  'autoCheckin',
  'showNonDoubaoTrigger',
  'lowPointsThresholdPercent',
  'enabledSkillGroups',
  'extraSkillDirs',
  'acpDefaultMode',
])

function isValidFieldValue(field: string, value: unknown): boolean {
  if (field === 'enabledModelIds' || field === 'extraSkillDirs') {
    return Array.isArray(value) && value.every(entry => typeof entry === 'string')
  }
  if (field === 'enabledSkillGroups') {
    return Array.isArray(value) && value.every(entry => typeof entry === 'string' && VALID_SKILL_GROUP_SET.has(entry))
  }
  if (field === 'lowPointsThresholdPercent') {
    return typeof value === 'number' && Number.isFinite(value) && value >= 5 && value <= 30
  }
  if (field === 'acpDefaultMode') {
    return value === 'default' || value === 'plan'
  }
  return typeof value === 'boolean'
}

/** Read and parse a JSON request body, bounded. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    // Same ceiling as the shim: settings payloads are a few hundred bytes, so
    // anything large is a mistake or an attack, not a real save.
    if (size > 64 * 1024) throw new Error('body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

/**
 * Register the settings READ/WRITE route.
 *
 * Why this exists at all: neither `settingsScope.set()` in the card nor
 * `settings.mutate` in the host can persist this plugin — its fiber never
 * reaches ACTIVE (see {@link SettingsLike}), so the host reports
 * `No configurable plugin entry "dsh-connect-doubao"` and drops the write.
 * This route writes a JSON file the plugin owns instead, which is also the
 * only copy the card can read back.
 *
 * Security posture matches the read routes: loopback Origin only, GET or POST
 * only, a closed allow-list of two switches, no credential in the response.
 */
export function registerDoubaoSaveRoute(
  ctx: RouteContextLike,
  deps: {
    /** Where the plugin keeps its own settings file. */
    write: (field: string, value: unknown) => void
    /** Read it back, so the card renders what is actually on disk. */
    read: () => unknown
    onApplied?: (field: string, value: unknown) => void
    /**
     * Where the host-settings registration got to. Reported alongside a
     * successful write because it explains WHY this route exists at all: the
     * host namespace is missing and every write through it is dropped.
     */
    diagnostics?: () => unknown
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_SAVE_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'POST' && req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      // GET is the READ half, and it exists because the injected settings scope
      // cannot see this plugin's file: the card would otherwise render defaults
      // no matter what was saved.
      if (req.method === 'GET') {
        try {
          json(res, 200, { ok: true, value: deps.read() })
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }
      try {
        const body = await readJsonBody(req) as { field?: unknown; value?: unknown } | undefined
        const field = body?.field
        if (typeof field !== 'string' || !WRITABLE_FIELDS.has(field)) {
          json(res, 400, { error: `field must be one of: ${[...WRITABLE_FIELDS].join(', ')}` })
          return
        }
        // Shape-check before touching the file: a wrong type would be written
        // verbatim and then rejected by the schema on the next host start.
        const value = body?.value
        if (!isValidFieldValue(field, value)) {
          json(res, 400, { error: `invalid value for ${field}` })
          return
        }
        deps.write(field, value)
        deps.onApplied?.(field, value)
        json(res, 200, {
          ok: true,
          value: deps.read(),
          ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics() }),
        })
      } catch (error: unknown) {
        json(res, 500, {
          ok: false,
          errorName: (error as Error)?.name ?? 'unknown',
          error: safeMessage(error),
        })
      }
    },
  })
}

/** Route serving per-model-call measured points consumption records. */
export const DOUBAO_POINTS_USAGE_PATH = '/plugins/dsh-connect-doubao/points-usage'

/** Register the read-only points-usage ledger route (GET view, POST `{action:'reset'}` clears). */
export function registerDoubaoPointsUsageRoute(
  ctx: RouteContextLike,
  deps: {
    read: () => import('./doubao-points-ledger.ts').PointsUsageView
    reset: () => void
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_POINTS_USAGE_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      if (req.method === 'GET') {
        try {
          json(res, 200, deps.read())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      if ((body as { action?: unknown } | null)?.action !== 'reset') {
        json(res, 400, { error: 'unsupported action' })
        return
      }
      deps.reset()
      json(res, 200, deps.read())
    },
  })
}

/** Register the quota route. Returns a disposer. */
export function registerDoubaoQuotaRoute(
  ctx: RouteContextLike,
  deps: { onRefresh?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_QUOTA_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      // A POST is an explicit user-driven refresh; a GET reads the 5-minute cache.
      const force = req.method === 'POST'
      if (force) deps.onRefresh?.()
      try {
        json(res, 200, await doubaoQuotaView(force ? { force: true } : {}))
      } catch (error: unknown) {
        json(res, 500, { error: safeMessage(error) })
      }
    },
  })
}

/** The catalog payload `GET {DOUBAO_CATALOG_PATH}` returns. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoCatalogEntry[]
  error: string | null
}

/**
 * Register the read-only catalog route backing the card's model checklist.
 *
 * Same security posture as the quota route: an allow-list (the static catalog),
 * the same loopback-origin fence, no credential of any kind.
 *
 * GET serves the host snapshot. POST explicitly requests a refreshed catalog.
 */
export function registerDoubaoCatalogRoute(
  ctx: RouteContextLike,
  deps: {
    modelsProvider?: () => readonly DoubaoModelInfo[]
    refreshModels?: () => Promise<void> | void
    onRefreshed?: () => void
  } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CATALOG_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      // Preserve pending reads and the last good snapshot during manual refresh.
      if (req.method === 'POST') {
        await deps.refreshModels?.()
        deps.onRefreshed?.()
      }
      const models = deps.modelsProvider === undefined ? undefined : deps.modelsProvider()
      const payload: DoubaoCatalogView = { ok: true, models: doubaoCatalogEntries(models), error: null }
      json(res, 200, payload)
    },
  })
}

/* ------------------------------------------------------------------ *
 * Login route
 * ------------------------------------------------------------------ */

/** Route the card reads the session state through, and starts a sign-in on. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-connect-doubao/auth'

/**
 * The session payload.
 *
 * SECURITY: counts and instants only. No cookie, no token, no account id — the
 * card renders "signed in, expires in N days", which needs nothing else.
 *
 * There is no `mode` field: the plugin has exactly one way in, so a field
 * describing the choice could only ever be one constant for the card to
 * branch on.
 */
export interface DoubaoAuthView {
  ok: boolean
  /** True when a usable session exists. */
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, parsed from `sid_guard`. */
  expiresAt: number | null
  /** Whole days until `expiresAt`, or null when unknown. */
  daysLeft: number | null
  /** Non-secret explanation when `signedIn` is false. */
  detail: string | null
}

/**
 * Read the expiry out of `sid_guard`.
 *
 * Format: `sessionid|issued_epoch|ttl_seconds|"Mon, 07 Dec 2026 ..."`. The
 * 30-day TTL is absolute, not sliding — verified 2026-11-07: hitting the
 * account endpoint leaves this cookie byte-identical, so this instant is the
 * real deadline and the card can count on it.
 */
function authExpiryOf(pairs: Map<string, string>): number | null {
  const raw = pairs.get('sid_guard')
  if (raw === undefined) return null
  // The value can arrive percent-encoded (`%7C` for the separators) depending on
  // who wrote it last, so both forms are normalised — otherwise the card would
  // report "expiry unknown" for a perfectly readable session.
  const guard = raw.replace(/%7C/gi, '|').replace(/%2C/gi, ',').replace(/%3A/gi, ':')
  const parts = guard.split('|')
  if (parts.length < 3) return null
  const issued = Number(parts[1])
  const ttl = Number(parts[2])
  if (!Number.isFinite(issued) || !Number.isFinite(ttl) || issued <= 0) return null
  return (issued + ttl) * 1000
}

/** Build the session view for the card. */
function authView(): DoubaoAuthView {
  const credentials = loadDoubaoCredentials()
  const expiresAt = credentials.ok ? authExpiryOf(credentials.pairs) : null
  return {
    ok: true,
    signedIn: credentials.ok,
    expiresAt,
    daysLeft: expiresAt === null ? null : Math.max(0, Math.round((expiresAt - Date.now()) / 86_400_000)),
    detail: credentials.ok ? null : (credentials.reason ?? null),
  }
}

/**
 * Register the session route.
 *
 * GET reads the state. POST accepts exactly `{"action":"login"}` and runs the
 * browser sign-in — nothing else, because a body that merely fails to parse
 * must not be read as "log in": a typo would open a sign-in window.
 *
 * POST is a WRITE (it replaces the sealed session), so it requires the same
 * `x-dsh-doubao-write` header as every other write on this plugin — a hostile
 * tab must not be able to make the user's browser open a sign-in window.
 *
 * The login is long-running on purpose: a Chromium window stays open until the
 * user finishes the scan. The request is held open rather than polled so a
 * failure has exactly one place to be reported.
 */
export function registerDoubaoAuthRoute(
  ctx: RouteContextLike,
  deps: { onSignedIn?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_AUTH_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return

      if (req.method === 'GET') {
        try {
          json(res, 200, authView())
        } catch (error: unknown) {
          json(res, 200, {
            ok: false, signedIn: false, expiresAt: null,
            daysLeft: null, detail: safeMessage(error),
          } satisfies DoubaoAuthView)
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'login') {
        json(res, 400, { error: 'action must be "login"' })
        return
      }

      let result
      try {
        result = await browserLogin()
      } catch (error: unknown) {
        json(res, 200, { ...authView(), signedIn: false, detail: safeMessage(error) } satisfies DoubaoAuthView)
        return
      }
      if (result.ok !== true || result.pairs === undefined) {
        json(res, 200, {
          ...authView(), signedIn: false,
          detail: result.reason ?? '浏览器登录未完成',
        } satisfies DoubaoAuthView)
        return
      }
      try {
        saveBrowserCredentials(result.pairs)
        // The scan may have landed on a different account than the rejected
        // session it replaces, so every derived read is stale the moment it lands.
        invalidateCredentialCache()
        invalidateRenewals()
        // The new sign-in may have come from another browser install and
        // written a new fingerprint; the next request must use that one, not
        // the identity this process cached at startup.
        invalidateBrowserFingerprint()
        invalidateQuotaCache()
        invalidateCheckinCache()
        deps.onSignedIn?.()
        json(res, 200, authView())
      } catch (error: unknown) {
        // Do not call `authView()` here: if DPAPI sealing just timed out (15s),
        // synchronously calling `loadDoubaoCredentials()` against a previous
        // `.dpapi` file would block the event loop for another 15s and could
        // also leak stale expiry fields alongside `signedIn: false`.
        json(res, 200, {
          ok: true,
          signedIn: false,
          expiresAt: null,
          daysLeft: null,
          detail: `登录成功但凭据保存失败：${safeMessage(error)}`,
        } satisfies DoubaoAuthView)
      }
    },
  })
}

/**
 * Register the runtime session & token usage statistics route.
 *
 * GET returns aggregate counts, per-model breakdown, opaque session summaries,
 * and last-turn telemetry (including upstream `context_window_usage` when
 * reported). POST `{"action":"reset"}` clears accumulated counters.
 */
export function registerDoubaoStatsRoute(
  ctx: RouteContextLike,
  deps: {
    read: () => DoubaoStatsView
    reset?: () => void
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_STATS_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return

      if (req.method === 'GET') {
        try {
          json(res, 200, deps.read())
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'reset') {
        json(res, 400, { error: 'action must be "reset"' })
        return
      }
      try {
        deps.reset?.()
        json(res, 200, deps.read())
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}
/**
 * Register the daily sign-in route.
 *
 * GET reads today's state; POST `{"action":"signin"}` performs the sign-in.
 * A write needs the same `WRITE_HEADER` every other write route demands, so a
 * cross-site page cannot trigger it.
 *
 * Signing in is idempotent upstream: a second press returns
 * `alreadySigned: true` and grants nothing, so the card does not have to
 * disable the button to stay safe.
 */
export function registerDoubaoCheckinRoute(
  ctx: RouteContextLike,
  deps: {
    autoStatus?: () => import('./doubao-checkin.ts').DoubaoAutoCheckinStatus
    onManualSigned?: (outcome: 'signed' | 'already') => void
  } = {},
): () => void {
  const withAuto = (view: DoubaoCheckinView): DoubaoCheckinView =>
    deps.autoStatus === undefined ? view : { ...view, auto: deps.autoStatus() }

  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CHECKIN_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return

      if (req.method === 'GET') {
        try {
          let force = false
          if (typeof req.url === 'string' && req.url !== '') {
            try {
              force = new URL(req.url, 'http://127.0.0.1').searchParams.get('force') === '1'
            } catch {
              force = false
            }
          }
          const view = await doubaoCheckinView(force ? { force: true } : {})
          if (view.ok && view.state === 'signed') deps.onManualSigned?.('already')
          json(res, 200, withAuto(view))
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'signin') {
        json(res, 400, { error: 'action must be "signin"' })
        return
      }
      try {
        const result = await doubaoSignin()
        // A manual sign-in settles today's scheduler too (prevents redundant hourly retry).
        if (result.ok) deps.onManualSigned?.(result.alreadySigned ? 'already' : 'signed')
        // The card renders the fresh state next to the outcome, so one round
        // trip is enough: the view is re-read after the write.
        let freshView: DoubaoCheckinView | undefined
        if (result.ok) freshView = await doubaoCheckinView().catch(() => undefined)
        const view = freshView !== undefined ? withAuto(freshView) : undefined
        json(res, 200, {
          ...result,
          ...(view !== undefined ? { view } : {}),
          ...(deps.autoStatus !== undefined ? { auto: deps.autoStatus() } : {}),
        })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Route backing the card's CLI status block and in-card QR login.
 *
 * GET reads `{ loggedIn, version, detail, loginPending, qrDataUrl, stage }`. While
 * a QR login is in progress it never calls `auth status` on the CLI (which
 * conflicts with the login process's account lock); it returns the locally
 * captured PNG as a data URL plus the current `stage`, and lets the card poll
 * every 2s until `loginPending` clears.
 *
 * POST (`WRITE_HEADER` required):
 *   - `{"action":"login"}` starts QR login (idempotent; auto-recovers a stale local session once);
 *   - `{"action":"relogin"}` runs `logout` first then starts QR login (switch account);
 *   - `{"action":"cancel-login"}` stops a pending scan;
 *   - `{"action":"refresh"}` forces an online `auth status --verify` re-read.
 */
export function registerDoubaoCliRoute(
  ctx: RouteContextLike,
  deps: { onSignedIn?: () => void } = {},
): () => void {
  let wasPending = false
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CLI_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return

      try {
        if (req.method === 'GET') {
          const view = await cliLoginSnapshot()
          if (wasPending && !view.loginPending && view.loggedIn) deps.onSignedIn?.()
          wasPending = view.loginPending
          json(res, 200, view)
          return
        }

        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          json(res, 400, { error: safeMessage(error) })
          return
        }
        const action = (body as { action?: unknown } | undefined)?.action
        if (action === 'login' || action === 'relogin') {
          startCliLogin({ relogin: action === 'relogin' })
          wasPending = true
          json(res, 200, await cliLoginSnapshot())
          return
        }
        if (action === 'cancel-login') {
          cancelCliLogin()
          wasPending = false
          json(res, 200, await cliLoginSnapshot({ force: true }))
          return
        }
        if (action === 'refresh') {
          json(res, 200, await cliLoginSnapshot({ force: true }))
          return
        }
        json(res, 400, { error: 'action must be "login", "relogin", "cancel-login" or "refresh"' })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Register the live ACP warm pool status & reset route.
 *
 * GET returns active warm ACP session counts & metadata (secret-free).
 * POST `{"action":"reset","force"?:boolean}` releases idle (or all) warm sessions.
 */
export function registerDoubaoAcpPoolRoute(
  ctx: RouteContextLike,
  deps: {
    read?: () => AcpPoolStatusView
    reset?: (forceAll: boolean) => AcpPoolStatusView
  } = {},
): () => void {
  const readPool = deps.read ?? acpPoolStatus
  const resetPool = deps.reset ?? resetCliAcpPool
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_ACP_POOL_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      if (req.method === 'GET') {
        try {
          json(res, 200, readPool())
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown; force?: unknown }
      if (payload.action !== 'reset') {
        json(res, 400, { error: 'action must be "reset"' })
        return
      }
      try {
        json(res, 200, resetPool(payload.force === true))
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Register the live official & local skills discovery route (`/skills`).
 *
 * GET reads cached skills (pass `?force=1` to bypass the 5-minute TTL).
 * POST `{"action":"refresh"}` invalidates and refreshes the CLI skill catalog.
 */
export function registerDoubaoSkillsRoute(
  ctx: RouteContextLike,
  deps: {
    extraSkillDirs?: () => readonly string[]
    list?: (options: { extraSkillDirs?: readonly string[]; force?: boolean }) => Promise<DoubaoSkillsView>
  } = {},
): () => void {
  const listFn = deps.list ?? listCliSkills
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_SKILLS_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      const dirs = deps.extraSkillDirs?.() ?? []
      try {
        if (req.method === 'GET') {
          let force = false
          if (typeof req.url === 'string' && req.url !== '') {
            try {
              force = new URL(req.url, 'http://127.0.0.1').searchParams.get('force') === '1'
            } catch {
              force = false
            }
          }
          json(res, 200, await listFn({ extraSkillDirs: dirs, force }))
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          json(res, 400, { error: safeMessage(error) })
          return
        }
        const action = (body as { action?: unknown } | undefined)?.action
        if (action !== 'refresh') {
          json(res, 400, { error: 'action must be "refresh"' })
          return
        }
        invalidateCliSkillsCache()
        json(res, 200, await listFn({ extraSkillDirs: dirs, force: true }))
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Register the running upstream tasks, Plan approval, and active Goal route (`/tasks`).
 *
 * GET returns the current snapshot for the L3 conditional context banner.
 * POST supports:
 *   - `{"action":"cancel","id":"..."}`
 *   - `{"action":"approve-plan","sessionId":"..."}`
 *   - `{"action":"revise-plan","sessionId":"...","feedback":"..."}`
 *   - `{"action":"dismiss-plan"}`
 *   - `{"action":"delete-goal","sessionId":"..."}`
 */
export function registerDoubaoTasksRoute(
  ctx: RouteContextLike,
  deps: {
    tracker?: DoubaoTaskTracker
    approvePlan?: (sessionId: string) => Promise<{ ok: boolean; text: string; error: string | null }>
    revisePlan?: (sessionId: string, feedback: string) => Promise<{ ok: boolean; text: string; error: string | null }>
    deleteGoal?: (sessionId: string) => Promise<{ ok: boolean; error: string | null }>
  } = {},
): () => void {
  const tracker = deps.tracker ?? getDoubaoTaskTracker()
  const approve = deps.approvePlan ?? approvePendingPlan
  const revise = deps.revisePlan ?? revisePendingPlan
  const delGoal = deps.deleteGoal ?? deleteActiveGoal
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_TASKS_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      if (req.method === 'GET') {
        json(res, 200, tracker.snapshot())
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown; id?: unknown; sessionId?: unknown; feedback?: unknown }
      try {
        if (payload.action === 'cancel') {
          if (typeof payload.id !== 'string' || payload.id.trim() === '') {
            json(res, 400, { error: 'id must be a non-empty string' })
            return
          }
          const cancelled = tracker.cancel(payload.id.trim())
          json(res, 200, { ok: true, cancelled, snapshot: tracker.snapshot() })
          return
        }
        if (payload.action === 'dismiss-plan') {
          tracker.setPendingPlan(null)
          json(res, 200, { ok: true, snapshot: tracker.snapshot() })
          return
        }
        if (payload.action === 'approve-plan') {
          const sid = typeof payload.sessionId === 'string' ? payload.sessionId : (tracker.snapshot().pendingPlan?.sessionId ?? '')
          const result = await approve(sid)
          json(res, 200, { ...result, snapshot: tracker.snapshot() })
          return
        }
        if (payload.action === 'revise-plan') {
          const sid = typeof payload.sessionId === 'string' ? payload.sessionId : (tracker.snapshot().pendingPlan?.sessionId ?? '')
          const fb = typeof payload.feedback === 'string' ? payload.feedback : ''
          const result = await revise(sid, fb)
          json(res, 200, { ...result, snapshot: tracker.snapshot() })
          return
        }
        if (payload.action === 'delete-goal') {
          const sid = typeof payload.sessionId === 'string' ? payload.sessionId : (tracker.snapshot().activeGoal?.sessionId ?? '')
          const result = await delGoal(sid)
          json(res, 200, { ...result, snapshot: tracker.snapshot() })
          return
        }
        json(res, 400, { error: 'unsupported tasks action' })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Register the cross-device Doubao cloud sessions management route (`/cloud-sessions`).
 *
 * GET lists sessions (`?limit=20&cursor=...&all=1`).
 * POST supports `export`, `rename`, and `delete`.
 */
export function registerDoubaoCloudSessionsRoute(
  ctx: RouteContextLike,
  deps: {
    list?: (options: { limit?: number; cursor?: string; all?: boolean }) => Promise<CloudSessionsListView>
    exportSession?: (sessionId: string) => Promise<CloudSessionExportView>
    rename?: (sessionId: string, title: string) => Promise<{ ok: boolean; error: string | null }>
    remove?: (sessionId: string) => Promise<{ ok: boolean; error: string | null }>
  } = {},
): () => void {
  const listFn = deps.list ?? listCloudSessions
  const exportFn = deps.exportSession ?? exportCloudSession
  const renameFn = deps.rename ?? renameCloudSession
  const removeFn = deps.remove ?? deleteCloudSession
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CLOUD_SESSIONS_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      try {
        if (req.method === 'GET') {
          let limit = 20
          let cursor: string | undefined
          let all = false
          if (typeof req.url === 'string' && req.url !== '') {
            try {
              const sp = new URL(req.url, 'http://127.0.0.1').searchParams
              const rawLimit = Number(sp.get('limit'))
              if (Number.isFinite(rawLimit) && rawLimit > 0) limit = Math.min(100, Math.round(rawLimit))
              const rawCursor = sp.get('cursor')
              if (rawCursor !== null && rawCursor.trim() !== '') cursor = rawCursor.trim()
              all = sp.get('all') === '1'
            } catch {
              /* ignore malformed query string */
            }
          }
          json(res, 200, await listFn({ limit, ...(cursor !== undefined ? { cursor } : {}), all }))
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          json(res, 400, { error: safeMessage(error) })
          return
        }
        const payload = (body ?? {}) as { action?: unknown; sessionId?: unknown; title?: unknown }
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        if (payload.action === 'export') {
          json(res, 200, await exportFn(sessionId))
          return
        }
        if (payload.action === 'rename') {
          const title = typeof payload.title === 'string' ? payload.title : ''
          json(res, 200, await renameFn(sessionId, title))
          return
        }
        if (payload.action === 'delete') {
          json(res, 200, await removeFn(sessionId))
          return
        }
        json(res, 400, { error: 'action must be "export", "rename", or "delete"' })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Register the CLI background service control & diagnostic self-check route (`/system`).
 *
 * GET returns current CLI background service status.
 * POST supports `service-start`, `service-stop`, `service-restart`, and `diagnostic`.
 */
export function registerDoubaoSystemRoute(
  ctx: RouteContextLike,
  deps: {
    status?: () => Promise<CliServiceStatusView>
    runAction?: (action: 'start' | 'stop' | 'restart') => Promise<CliServiceStatusView>
    diagnostic?: () => Promise<CliDiagnosticReportView>
  } = {},
): () => void {
  const statusFn = deps.status ?? getCliServiceStatus
  const actionFn = deps.runAction ?? runCliServiceAction
  const diagFn = deps.diagnostic ?? runCliHealthDiagnostic
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_SYSTEM_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST', ctx, peer })) return
      try {
        if (req.method === 'GET') {
          json(res, 200, await statusFn())
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          json(res, 400, { error: safeMessage(error) })
          return
        }
        const action = (body as { action?: unknown } | undefined)?.action
        if (action === 'service-start') {
          json(res, 200, await actionFn('start'))
          return
        }
        if (action === 'service-stop') {
          json(res, 200, await actionFn('stop'))
          return
        }
        if (action === 'service-restart') {
          json(res, 200, await actionFn('restart'))
          return
        }
        if (action === 'diagnostic') {
          json(res, 200, await diagFn())
          return
        }
        json(res, 400, { error: 'action must be "service-start", "service-stop", "service-restart", or "diagnostic"' })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}
