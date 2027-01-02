/**
 * Cookie-authenticated HTTP helpers for ACCOUNT endpoints ONLY (quota card and
 * daily check-in campaign).
 *
 * This module intentionally has NO chat endpoint, no model request builder, no
 * task-local responder and no CDP relay. Model inference lives exclusively in
 * `doubao-cli-upstream.ts` (official Doubao CLI).
 *
 * Kept verbatim from the proven cookie header / msToken rotation implementation:
 * quota and check-in responses rotate `x-ms-token` and `Set-Cookie`; those values
 * must be overlaid on the Cookie header, the `msToken` query parameter, and sealed
 * back to DPAPI on a debounce so restarts do not reuse a stale token.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dshHomePath } from './dsh-home.ts'
import { readInstalledClientIdentity } from './doubao-client-identity.ts'
import {
  loadDoubaoCredentials,
  saveBrowserCredentials,
  saveBrowserCredentialsAsync,
  type DoubaoCredentials,
} from './doubao-auth.ts'

export const QUOTA_ENDPOINT =
  'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/'
export const ACCOUNT_ENDPOINT = 'https://www.doubao.com/passport/account/info/v2/'
export const CODE_RATE_LIMITED = 710022004

const installedClient = readInstalledClientIdentity()

export const DOUBAO_VERSION = installedClient.pcVersion || '2.31.4'
export const RUNTIME_VERSION = installedClient.runtimeVersion || '3.39.0'
const CHROMIUM_VERSION = installedClient.chromiumVersion || '147.0.7727.149'

/** Fallback for account requests without a browser profile. Never ship a shared device identity. */
export const CLIENT_PARAMS = {
  aid: '582478',
  real_aid: '582478',
  version_code: '20800',
  pc_version: DOUBAO_VERSION,
  ...(installedClient.deviceId ? {
    device_id: installedClient.deviceId,
    tea_uuid: installedClient.deviceId,
  } : {}),
  // Only the matching browser profile can supply web_id and fp.
  chromium_version: CHROMIUM_VERSION,
  runtime_version: RUNTIME_VERSION,
  channel: 'win',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
  tz_name: 'Asia/Shanghai',
  pkg_type: 'release_version',
  client_platform: 'pc_client',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  web_platform: 'desktop',
  samantha_web: '1',
  'use-olympus-account': '1',
} as const

/** Optional fingerprint captured from the SAME browser profile that produced the QR cookies. */
export interface DoubaoBrowserFingerprint {
  userAgent?: string
  referer?: string
  secChUa?: string
  query?: Record<string, string>
}

let cachedBrowserFingerprint: DoubaoBrowserFingerprint | null | undefined

export function browserFingerprint(): DoubaoBrowserFingerprint | null {
  if (cachedBrowserFingerprint !== undefined) return cachedBrowserFingerprint
  try {
    const path = dshHomePath('doubao-browser-fingerprint.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as DoubaoBrowserFingerprint
    cachedBrowserFingerprint = parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    cachedBrowserFingerprint = null
  }
  return cachedBrowserFingerprint
}

/** Drop cached web identity after a fresh QR login (new cookie jar may belong to another profile). */
export function invalidateBrowserFingerprint(): void {
  cachedBrowserFingerprint = undefined
}

/** Headers for account Cookie HTTP calls (quota / check-in campaign). */
export function buildHeaders(
  credentials: DoubaoCredentials,
  extra: Record<string, string> = {},
  fingerprint: DoubaoBrowserFingerprint | null = browserFingerprint(),
): Record<string, string> {
  return {
    'User-Agent': fingerprint?.userAgent ?? (
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      `Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`
    ),
    Referer: fingerprint?.referer ?? 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': fingerprint?.secChUa ?? '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    'x-flow-trace': `${randomUUID().replace(/-/g, '')}-${randomUUID().replace(/-/g, '')}-01`,
    cookie: applyRenewals(credentials.header),
    ...extra,
  }
}

export function buildQueryUrl(
  endpoint: string,
  msToken?: string,
  fingerprint: DoubaoBrowserFingerprint | null = browserFingerprint(),
): string {
  const base = fingerprint?.query ?? CLIENT_PARAMS
  const params = new URLSearchParams({ ...base, web_tab_id: randomUUID() })
  if (msToken) params.set('msToken', msToken)
  return `${endpoint}?${params.toString()}`
}

const renewals = new Map<string, string>()
const RENEWAL_PERSIST_DEBOUNCE_MS = 2_000
const RENEWAL_PERSIST_MIN_INTERVAL_MS = 60_000
let renewalPersistTimer: ReturnType<typeof setTimeout> | undefined
let lastRenewalPersistAt = 0
let pendingPersistBase: DoubaoCredentials | undefined

/** Drop all rotated cookies; call together with `invalidateCredentialCache()`. */
export function invalidateRenewals(): void {
  renewals.clear()
  if (renewalPersistTimer !== undefined) {
    clearTimeout(renewalPersistTimer)
    renewalPersistTimer = undefined
  }
  pendingPersistBase = undefined
  lastRenewalPersistAt = 0
}

export function currentCookiePairs(credentials: DoubaoCredentials): Map<string, string> {
  const pairs = new Map(credentials.pairs)
  for (const [name, value] of renewals) pairs.set(name, value)
  return pairs
}

export function currentCookieValue(credentials: DoubaoCredentials, name: string): string | undefined {
  return renewals.get(name) ?? credentials.pairs.get(name)
}

function setCookieValues(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof withGetter.getSetCookie === 'function') return withGetter.getSetCookie()
  const joined = headers.get('set-cookie')
  return joined === null ? [] : joined.split(/,\s*(?=[A-Za-z0-9_-]+=)/)
}

/** Record rotated cookies (`x-ms-token`, `Set-Cookie`) from an account HTTP response. */
export function absorbSetCookies(headers: Headers, credentials?: DoubaoCredentials): void {
  let changed = false
  const msToken = headers.get('x-ms-token')
  if (msToken !== null && msToken !== '' && renewals.get('msToken') !== msToken) {
    renewals.set('msToken', msToken)
    changed = true
  }
  for (const part of setCookieValues(headers)) {
    const [pair] = part.split(';')
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (name !== '' && value !== '' && renewals.get(name) !== value) {
      renewals.set(name, value)
      changed = true
    }
  }
  if (!changed) return
  if (credentials !== undefined) pendingPersistBase = credentials
  scheduleRenewalPersist()
}

export function persistRenewals(
  save: (pairs: Map<string, string>) => void = saveBrowserCredentials,
  base?: DoubaoCredentials,
): boolean {
  if (renewals.size === 0) return false
  const credentials = base ?? pendingPersistBase ?? loadDoubaoCredentials()
  if (!credentials.ok) return false
  let changed = false
  for (const [name, value] of renewals) {
    if (credentials.pairs.get(name) !== value) {
      changed = true
      break
    }
  }
  if (!changed) return false
  try {
    save(currentCookiePairs(credentials))
    lastRenewalPersistAt = Date.now()
    return true
  } catch {
    return false
  }
}

export async function persistRenewalsAsync(
  save: (pairs: Map<string, string>) => Promise<void> = saveBrowserCredentialsAsync,
  base?: DoubaoCredentials,
): Promise<boolean> {
  if (renewals.size === 0) return false
  const credentials = base ?? pendingPersistBase ?? loadDoubaoCredentials()
  if (!credentials.ok) return false
  let changed = false
  for (const [name, value] of renewals) {
    if (credentials.pairs.get(name) !== value) {
      changed = true
      break
    }
  }
  if (!changed) return false
  try {
    await save(currentCookiePairs(credentials))
    lastRenewalPersistAt = Date.now()
    return true
  } catch {
    return false
  }
}

function scheduleRenewalPersist(): void {
  if (process.env.DSH_DOUBAO_DISABLE_RENEWAL_PERSIST === '1') return
  if (renewalPersistTimer !== undefined) return
  const now = Date.now()
  const due = lastRenewalPersistAt === 0
    ? now + RENEWAL_PERSIST_DEBOUNCE_MS
    : Math.max(now + RENEWAL_PERSIST_DEBOUNCE_MS, lastRenewalPersistAt + RENEWAL_PERSIST_MIN_INTERVAL_MS)
  renewalPersistTimer = setTimeout(() => {
    renewalPersistTimer = undefined
    const base = pendingPersistBase
    pendingPersistBase = undefined
    void persistRenewalsAsync(saveBrowserCredentialsAsync, base)
  }, Math.max(0, due - now))
  renewalPersistTimer.unref?.()
}

export function applyRenewals(header: string): string {
  if (renewals.size === 0) return header
  const pairs = new Map<string, string>()
  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1))
  }
  for (const [name, value] of renewals) pairs.set(name, value)
  return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

export function doubaoBusinessCode(value: unknown): number | undefined {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value)
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* ignore */
  }
  return undefined
}

export type DoubaoVerifySubtype = 'slide' | 'semantic_reasoning'

const DOUBAO_VERIFY_SUBTYPES: ReadonlySet<string> = new Set<string>(['slide', 'semantic_reasoning'])

export function doubaoVerifyDecisionSubtype(extra: unknown): DoubaoVerifySubtype | undefined {
  const decision = parseJsonObject(parseJsonObject(extra)?.decision)
  if (decision?.from !== 'shark_admin' || decision.type !== 'verify') return undefined
  const subtype = typeof decision.subtype === 'string' ? decision.subtype.trim() : ''
  return DOUBAO_VERIFY_SUBTYPES.has(subtype) ? (subtype as DoubaoVerifySubtype) : undefined
}

/** Quick account reachability probe via cookie HTTP (never sends a chat prompt). */
export async function probeAccount(credentials: DoubaoCredentials): Promise<{ ok: boolean; detail: string }> {
  if (!credentials.ok) return { ok: false, detail: credentials.reason ?? 'no credentials' }
  const url = buildQueryUrl(ACCOUNT_ENDPOINT, currentCookieValue(credentials, 'msToken'))
  const headers = buildHeaders(credentials)
  delete headers['content-type']
  try {
    const response = await fetch(url, { method: 'GET', headers })
    absorbSetCookies(response.headers, credentials)
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` }
    const payload = (await response.json()) as { code?: unknown; data?: { name?: string } }
    const code = doubaoBusinessCode(payload.code)
    if (code !== undefined && code !== 0) return { ok: false, detail: `code ${String(code)}` }
    return { ok: true, detail: 'ok' }
  } catch (error: unknown) {
    return { ok: false, detail: ((error as Error)?.message ?? 'network error').slice(0, 120) }
  }
}
