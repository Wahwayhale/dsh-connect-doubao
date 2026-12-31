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
  DpapiTimeoutError,
  invalidateCredentialCache,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from './doubao-auth.ts'
import { browserLogin } from './doubao-auth-browser.ts'
import { doubaoCatalogEntries, type DoubaoModelInfo } from './doubao-catalog.ts'
import { beijingDate, doubaoCheckinView, doubaoSignin, invalidateCheckinCache, type DoubaoCheckinView } from './doubao-checkin.ts'
import {
  DOUBAO_ACP_POOL_PATH, DOUBAO_AUTH_PATH, DOUBAO_CATALOG_PATH, DOUBAO_CHECKIN_PATH,
  DOUBAO_CLI_PATH, DOUBAO_CLOUD_SESSIONS_PATH, DOUBAO_POINTS_USAGE_PATH, DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH, DOUBAO_SKILLS_PATH, DOUBAO_STATS_PATH, DOUBAO_SYSTEM_PATH, DOUBAO_TASKS_PATH,
} from './shared/api-paths.ts'
import type { DoubaoSignedInView } from './shared/api-types.ts'
import { invalidateBrowserFingerprint, invalidateRenewals } from './doubao-account-http.ts'
import { acpPoolStatus, cancelCliLogin, cliLoginSnapshot, resetCliAcpPool, startCliLogin, type CliLoginOptions } from './doubao-cli-upstream.ts'
import { CARD_FIELDS, ENABLED_MODEL_IDS_FIELD, IMAGE_TEXT_MODEL_ID_FIELD, validSetting } from './shared/settings.ts'
import type { AcpPoolStatusView } from './doubao-acp-pool.ts'
import type { DoubaoCatalogEntry } from './doubao-catalog.ts'
import type { DoubaoStatsView } from './doubao-stats.ts'
import { listCliSkills, type DoubaoSkillsView } from './doubao-skills.ts'
import { getDoubaoTaskTracker, type DoubaoTaskTracker } from './doubao-tasks.ts'
import { hostSessionKey } from './doubao-session.ts'
import {
  executeWorkflow,
  type WorkflowOptions,
  deleteCloudSession,
  exportCloudSession,
  listCloudSessions,
  renameCloudSession,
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

export * from './shared/api-paths.ts'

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
  errorKind?: 'request_rejected' | 'risk_challenge' | 'dpapi_timeout'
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

// Deliberately separate from the full storage schema: profileDir is host-only.
const WRITABLE_FIELDS = new Set<string>(CARD_FIELDS)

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
 * Some host settings scopes cannot persist the plugin namespace. The card
 * verifies writes against the plugin's own file, never an optimistic snapshot.
 */
export function registerDoubaoSaveRoute(
  ctx: RouteContextLike,
  deps: {
    /** Recheck stale settings windows against the same catalog used by discovery. */
    modelsProvider?: () => readonly DoubaoModelInfo[]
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
        if (!validSetting(field, value)) {
          json(res, 400, { error: `invalid value for ${field}` })
          return
        }
        // The picker filter controls visibility, not which text model can run an image tool.
        if (field === IMAGE_TEXT_MODEL_ID_FIELD && value !== '' && !deps.modelsProvider?.().some(m => m.id === value)) {
          json(res, 409, { ok: false, error: 'catalog-changed' })
          return
        }
        if (field === ENABLED_MODEL_IDS_FIELD && Array.isArray(value) && value.length && deps.modelsProvider) {
          const available = new Set(deps.modelsProvider().map(model => model.id))
          // Reject the whole write: filtering to [] would accidentally enable every model.
          if (value.some(id => !available.has(id))) {
            json(res, 409, { ok: false, error: 'catalog-changed' })
            return
          }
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
 * GET serves the last usable host snapshot. POST requests a fresh catalog
 * and must not present a cached fallback as a successful CLI refresh.
 */
export function registerDoubaoCatalogRoute(
  ctx: RouteContextLike,
  deps: {
    modelsProvider?: () => readonly DoubaoModelInfo[]
    refreshModels?: () => Promise<boolean | void> | boolean | void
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
        let refreshed: boolean | void
        try {
          refreshed = await deps.refreshModels?.()
        } catch {
          refreshed = false
        }
        if (refreshed === false) {
          json(res, 503, { ok: false, models: [], error: 'catalog-refresh-failed' } satisfies DoubaoCatalogView)
          return
        }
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
  errorKind?: 'dpapi_timeout'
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

const webAccountObservers = new Set<() => void>()
export function watchWebAccount(observer: () => void): () => void {
  webAccountObservers.add(observer)
  return () => { webAccountObservers.delete(observer) }
}

/** The browser login and profile selector must invalidate the same reads. */
export function invalidateWebAccountCaches(): void {
  cachedProfile = undefined
  invalidateCredentialCache()
  invalidateRenewals()
  invalidateBrowserFingerprint()
  invalidateQuotaCache()
  invalidateCheckinCache()
  for (const observer of webAccountObservers) {
    try { observer() } catch { /* continue resetting other mounts */ }
  }
}

/** Build the session view for the card. */
function authView(): DoubaoAuthView {
  const credentials = loadDoubaoCredentials()
  const expiresAt = credentials.ok ? authExpiryOf(credentials.pairs) : null
  return {
    ok: true,
    signedIn: credentials.ok,
    ...(credentials.errorKind && { errorKind: credentials.errorKind }),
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
  deps: { onSignedIn?: () => void; signal?: AbortSignal } = {},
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

      if (deps.signal?.aborted) return json(res, 409, { error: 'plugin disposed' })
      let result
      try {
        result = await browserLogin()
      } catch (error: unknown) {
        json(res, 200, { ...authView(), signedIn: false, detail: safeMessage(error) } satisfies DoubaoAuthView)
        return
      }
      if (deps.signal?.aborted) return json(res, 409, { error: 'plugin disposed' })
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
        invalidateWebAccountCaches()
        deps.onSignedIn?.()
        json(res, 200, authView())
      } catch (error: unknown) {
        // Reading the old session via authView() could block for another 15s.
        json(res, 200, {
          ok: true, signedIn: false, expiresAt: null, daysLeft: null,
          ...(error instanceof DpapiTimeoutError
            ? { errorKind: 'dpapi_timeout', detail: '本机保存登录凭据超时（Windows DPAPI），请稍后重试。' }
            : { detail: `登录成功但凭据保存失败：${safeMessage(error)}` }),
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
    accountVersion?: () => number
    autoStatus?: () => import('./doubao-checkin.ts').DoubaoAutoCheckinStatus
    onManualSigned?: (outcome: 'signed' | 'already') => void
    onManualClientRequired?: () => void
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

      const version = deps.accountVersion?.()
      const date = beijingDate()
      const stale = () => {
        const changed = version !== deps.accountVersion?.()
        if (!changed && date === beijingDate()) return false
        json(res, 409, { ok: false, error: changed ? 'account_changed' : 'day_changed' })
        return true
      }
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
          if (stale()) return
          if (view.ok && view.state === 'signed') deps.onManualSigned?.('already')
          else if (view.reason === 'client_required') deps.onManualClientRequired?.()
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
        if (stale()) return
        // Another tab or the scheduler may have seen 710010702 since the
        // button was rendered. Only a detail refresh is useful in that case.
        const auto = deps.autoStatus?.()
        if (auto?.done && auto.reason === 'client_required' && auto.date === date) {
          json(res, 200, {
            ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
            date, reason: 'client_required', detail: 'code 710010702', auto,
          } satisfies DoubaoSignedInView)
          return
        }
        const result = await doubaoSignin()
        if (stale()) return
        // Only confirmed success or a client-only rejection settles the scheduler.
        if (result.ok) deps.onManualSigned?.(result.alreadySigned ? 'already' : 'signed')
        else if (result.reason === 'client_required') deps.onManualClientRequired?.()
        // The card renders the fresh state next to the outcome, so one round
        // trip is enough: the view is re-read after the write.
        let freshView: DoubaoCheckinView | undefined
        if (result.ok) freshView = await doubaoCheckinView().catch(() => undefined)
        if (stale()) return
        const view = freshView !== undefined ? withAuto(freshView) : undefined
        json(res, 200, {
          ...result,
          ...(view !== undefined ? { view } : {}),
          ...(deps.autoStatus !== undefined ? { auto: deps.autoStatus() } : {}),
        } satisfies DoubaoSignedInView)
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
  deps: Omit<CliLoginOptions, 'relogin'> = {},
): () => void {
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
          const view = await cliLoginSnapshot(deps)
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
        if (deps.signal?.aborted) return json(res, 409, { error: 'plugin disposed' })
        if (action === 'login' || action === 'relogin') {
          startCliLogin({ ...deps, relogin: action === 'relogin' })
          json(res, 200, await cliLoginSnapshot(deps))
          return
        }
        if (action === 'cancel-login') {
          cancelCliLogin()
          json(res, 200, await cliLoginSnapshot({ ...deps, force: true }))
          return
        }
        if (action === 'refresh') {
          json(res, 200, await cliLoginSnapshot({ ...deps, force: true }))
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
        // Force just this directory set. Preserve the last known good view if discovery fails.
        json(res, 200, await listFn({ extraSkillDirs: dirs, force: true }))
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/** Scoped to the same host session digest used by the chat adapter. Missing
 * headers select the legacy unscoped view, never an aggregate of all chats. */
export function registerDoubaoTasksRoute(
  ctx: RouteContextLike,
  deps: Omit<WorkflowOptions, 'scope' | 'signal'> = {},
): () => void {
  const tracker = deps.tracker ?? getDoubaoTaskTracker()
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
      let scope = ''
      const host = req.headers['x-dsh-doubao-host']
      if (host !== undefined) {
        try {
          if (typeof host !== 'string' || !host || host.length > 4096) throw new Error()
          scope = hostSessionKey(decodeURIComponent(host))
        } catch {
          json(res, 400, { ok: false, error: 'invalid host session' })
          return
        }
      }
      const snapshot = () => tracker.snapshot(Date.now(), scope)
      if (req.method === 'GET') {
        json(res, 200, snapshot())
        return
      }
      let body: unknown
      try { body = await readJsonBody(req) } catch {
        json(res, 400, { ok: false, error: 'invalid tasks request' })
        return
      }
      const payload = (body ?? {}) as { action?: unknown; id?: unknown }
      if (payload.action === 'cancel') {
        if (typeof payload.id !== 'string' || !payload.id.trim()) {
          json(res, 400, { ok: false, error: 'id must be a non-empty string' })
          return
        }
        const cancelled = tracker.cancel(payload.id.trim(), scope)
        json(res, 200, { ok: true, cancelled, snapshot: snapshot() })
        return
      }
      const { status, ...result } = await executeWorkflow(body, { ...deps, tracker, scope })
      json(res, status, { ...result, snapshot: snapshot() })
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
    tracker?: DoubaoTaskTracker
    remove?: (sessionId: string) => Promise<{ ok: boolean; error: string | null }>
  } = {},
): () => void {
  const listFn = deps.list ?? listCloudSessions
  const exportFn = deps.exportSession ?? exportCloudSession
  const renameFn = deps.rename ?? renameCloudSession
  const tracker = deps.tracker ?? getDoubaoTaskTracker()
  const removeFn = deps.remove ?? ((id: string) => deleteCloudSession(id, tracker))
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
          const removed = await removeFn(sessionId)
          if (deps.remove && removed.ok) tracker.forgetCloudSession(sessionId)
          json(res, 200, removed)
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
    readPool?: () => AcpPoolStatusView
    signal?: AbortSignal
  } = {},
): () => void {
  const { signal } = deps
  const statusFn = deps.status ?? (() => getCliServiceStatus(signal))
  const actionFn = deps.runAction ?? (action => runCliServiceAction(action, signal))
  const diagFn = deps.diagnostic ?? (() => runCliHealthDiagnostic(deps.readPool, signal))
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
        signal?.throwIfAborted()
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
        signal?.throwIfAborted()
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
        if (signal?.aborted) return json(res, 409, { error: 'service detached' })
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}
