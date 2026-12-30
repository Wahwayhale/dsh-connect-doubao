/**
 * The Doubao connection & control center card, rendered into DSH Settings
 * (`settings.section` & `plugins.*.config`).
 *
 * Architecture: Top Bento Overview Header + 4 Segmented Tabs:
 *   1. Overview & Quota (quota bars, balance split, daily/auto check-in, session stats, account status)
 *   2. Models & Multipliers (search, vendor filters, 2-col capability grid, save bar)
 *   3. Upstream Capabilities & Preferences (official skill groups, tool emulation, mini-card prefs)
 *   4. Auth & Ops (official Doubao CLI QR login, cookie session, live ACP warm pool monitor)
 *
 * SECURITY: renders only allow-listed numeric/status fields; never reads or displays cookies/tokens.
 * ZERO POLLING ON MOUNT: reads each endpoint once on open and stays idle until user action.
 *
 * @module dsh-connect-doubao/client-card
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import {
  ALL_SKILL_GROUPS,
  DEFAULT_ENABLED_SKILL_GROUPS,
  DOUBAO_ACP_DEFAULT_MODE_FIELD,
  DOUBAO_ACP_POOL_PATH,
  DOUBAO_AUTH_PATH,
  DOUBAO_AUTO_CHECKIN_FIELD,
  DOUBAO_CATALOG_PATH,
  DOUBAO_CHECKIN_PATH,
  DOUBAO_CLI_PATH,
  DOUBAO_CLOUD_SESSIONS_PATH,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_ENABLED_SKILL_GROUPS_FIELD,
  DOUBAO_EXTRA_SKILL_DIRS_FIELD,
  DOUBAO_LOW_POINTS_THRESHOLD_FIELD,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD,
  DOUBAO_SKILLS_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_SYSTEM_PATH,
  DOUBAO_TOOL_EMULATION_FIELD,
  acpDefaultModeOf,
  autoCheckinOf,
  clampPercent,
  classifyQuotaView,
  enabledModelIdsOf,
  enabledSkillGroupsOf,
  extraSkillDirsOf,
  formatCompactTokens,
  formatContextWindow,
  formatCountdown,
  lowPointsThresholdOf,
  showNonDoubaoTriggerOf,
  toolEmulationOf,
} from './contract.ts'
import type {
  AcpPoolStatusView,
  CliDiagnosticReportView,
  CliServiceStatusView,
  CloudSessionEntry,
  CloudSessionExportView,
  CloudSessionsListView,
  DoubaoAccountState,
  DoubaoAuthView,
  DoubaoCatalogView,
  DoubaoCheckinView,
  DoubaoCliView,
  DoubaoModelEntry,
  DoubaoQuotaView,
  DoubaoSignedInView,
  DoubaoSkillGroupId,
  DoubaoSkillsView,
  DoubaoStatsView,
} from './contract.ts'
import type { DoubaoCardKey, Translate } from './locales.ts'
import { DOUBAO_CARD_CSS } from './styles.ts'
import { setDoubaoCatalogSnapshot } from './DoubaoCatalogStore.ts'
import { computePointsBalance, formatPointsNumber, setDoubaoComposerPrefs } from './DoubaoPointsControl.tsx'
import { insertPromptIntoComposer } from './composer-insert.ts'
import {
  CheckCircleIcon,
  DoubaoBrandIcon,
  EyeVisionIcon,
  GiftCheckinIcon,
  SearchIcon,
  ShieldCheckIcon,
  SlidersIcon,
  SparkPointsIcon,
  TerminalCliIcon,
  ZapBoltIcon,
} from './icons.tsx'

/** How often the local clock ticks, so countdowns move without any request. */
const TICK_MS = 1000

const LOW_THRESHOLD_OPTIONS = [5, 10, 15, 20, 30] as const

type SettingsTab = 'overview' | 'models' | 'capabilities' | 'system'
type VendorFilter = 'all' | 'doubao' | 'deepseek' | 'kimi' | 'qwen' | 'glm' | 'image' | 'other'

export interface DoubaoCardInjected {
  t: Translate
  settingsScope?: {
    getSnapshot(): { status: string; value?: unknown; writable: boolean }
    subscribe(listener: () => void): () => void
    set(field: string, value: unknown): Promise<boolean | void>
  }
}

export type DoubaoCardProps = Partial<DoubaoCardInjected> & { view?: string }

type T = (key: DoubaoCardKey, vars?: Record<string, string | number>) => string

const fallbackT: T = key => key

/** Inject the stylesheet once per document. */
function useCardStyles(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const id = 'dbq-card-styles'
    let el = document.getElementById(id) as HTMLStyleElement | null
    if (el === null) {
      el = document.createElement('style')
      el.id = id
      document.head?.appendChild(el)
    }
    if (el.textContent !== DOUBAO_CARD_CSS) {
      el.textContent = DOUBAO_CARD_CSS
    }
  }, [])
}

const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

async function readQuotaResponse(response: Response): Promise<DoubaoQuotaView> {
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: unknown } | null
    const message = typeof detail?.error === 'string' && detail.error !== ''
      ? detail.error
      : `HTTP ${String(response.status)}`
    throw new Error(message)
  }
  return (await response.json()) as DoubaoQuotaView
}

async function fetchQuota(signal: AbortSignal): Promise<DoubaoQuotaView> {
  const response = await fetch(DOUBAO_QUOTA_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    signal,
    headers: { accept: 'application/json' },
  })
  return readQuotaResponse(response)
}

async function refreshQuota(signal?: AbortSignal): Promise<DoubaoQuotaView> {
  const response = await fetch(DOUBAO_QUOTA_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
    headers: { accept: 'application/json', ...WRITE_HEADERS },
  })
  return readQuotaResponse(response)
}

async function fetchCheckin(signal?: AbortSignal, force = false): Promise<DoubaoCheckinView | undefined> {
  try {
    const url = force ? `${DOUBAO_CHECKIN_PATH}?force=1` : DOUBAO_CHECKIN_PATH
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      ...(signal === undefined ? {} : { signal }),
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return undefined
    return (await response.json()) as DoubaoCheckinView
  } catch {
    return undefined
  }
}

async function postSignin(): Promise<DoubaoSignedInView> {
  const response = await fetch(DOUBAO_CHECKIN_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
    body: JSON.stringify({ action: 'signin' }),
  })
  if (!response.ok) {
    return {
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: 'network_error', detail: null,
    }
  }
  return (await response.json()) as DoubaoSignedInView
}

async function fetchCatalog(force: boolean): Promise<DoubaoCatalogView | undefined> {
  const response = await fetch(DOUBAO_CATALOG_PATH, {
    method: force ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(force ? WRITE_HEADERS : {}) },
  })
  if (!response.ok) return undefined
  return (await response.json()) as DoubaoCatalogView
}

async function fetchStats(signal?: AbortSignal): Promise<DoubaoStatsView | undefined> {
  const response = await fetch(DOUBAO_STATS_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
    headers: { accept: 'application/json' },
  })
  if (!response.ok) return undefined
  return (await response.json()) as DoubaoStatsView
}

async function resetStatsRequest(): Promise<DoubaoStatsView | undefined> {
  const response = await fetch(DOUBAO_STATS_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
    body: JSON.stringify({ action: 'reset' }),
  })
  if (!response.ok) return undefined
  return (await response.json()) as DoubaoStatsView
}

async function fetchAcpPool(signal?: AbortSignal): Promise<AcpPoolStatusView | undefined> {
  try {
    const response = await fetch(DOUBAO_ACP_POOL_PATH, {
      method: 'GET',
      credentials: 'same-origin',
      ...(signal === undefined ? {} : { signal }),
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return undefined
    const data = (await response.json()) as AcpPoolStatusView
    return typeof data.activeCount === 'number' ? data : undefined
  } catch {
    return undefined
  }
}

async function postResetAcpPool(force: boolean): Promise<AcpPoolStatusView | undefined> {
  try {
    const response = await fetch(DOUBAO_ACP_POOL_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
      body: JSON.stringify({ action: 'reset', force }),
    })
    if (!response.ok) return undefined
    const data = (await response.json()) as AcpPoolStatusView
    return typeof data.activeCount === 'number' ? data : undefined
  } catch {
    return undefined
  }
}

function formatLatencyMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '--'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

function formatRatePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '--'
  return `${Math.round(rate * 100)}%`
}

function formatIdleShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m`
}

/** Classify a catalog model into a vendor filter bucket. */
export function classifyModelVendor(model: Pick<DoubaoModelEntry, 'id' | 'name'>): Exclude<VendorFilter, 'all'> {
  const id = model.id.toLowerCase()
  const name = model.name.toLowerCase()
  if (id === 'image-gen' || id.includes('image-gen') || name.includes('生图') || name.includes('seedream')) return 'image'
  if (id.includes('deepseek') || name.includes('deepseek')) return 'deepseek'
  if (id.includes('kimi') || name.includes('kimi')) return 'kimi'
  if (id.includes('qwen') || name.includes('qwen')) return 'qwen'
  if (id.includes('glm') || name.includes('glm')) return 'glm'
  if (id === '9' || id === '4' || id === '0' || id === '3' || id === '5' || id.startsWith('seed-') || name.includes('豆包') || name.includes('doubao') || name === 'auto') {
    return 'doubao'
  }
  return 'other'
}

/** Human-readable auto-checkin status line under the toggle (pure & testable). */
export function autoCheckinStatusText(
  view: DoubaoCheckinView | undefined,
  t: Translate,
): { text: string; error: boolean } | null {
  const auto = view?.auto
  if (auto === undefined || !auto.enabled) return null
  if (auto.outcome === 'failed') {
    const reasonKey = `checkin.reason.${auto.reason ?? 'upstream_error'}` as DoubaoCardKey
    const reasonText = auto.reason !== null && auto.reason !== undefined && t(reasonKey) !== reasonKey
      ? t(reasonKey)
      : t('checkin.reason.upstream_error')
    return { text: t('checkin.auto.lastFailed', { reason: reasonText }), error: true }
  }
  if (auto.outcome === 'signed') return { text: t('checkin.auto.lastSigned'), error: false }
  if (view?.state === 'signed' || auto.outcome === 'already') return { text: t('checkin.signed'), error: false }
  if (auto.attempts > 0) return { text: t('checkin.auto.retrying', { attempts: auto.attempts }), error: false }
  return { text: t('checkin.auto.pending'), error: false }
}

function instantLabel(t: T, resetsInMs: number | null | undefined, kind: 'reset' | 'expire'): string {
  if (resetsInMs !== null && resetsInMs !== undefined) {
    return kind === 'expire'
      ? t('quota.expiresIn', { time: formatCountdown(resetsInMs) })
      : t('quota.resetsIn', { time: formatCountdown(resetsInMs) })
  }
  return t('quota.resetUnknown')
}

function QuotaBar(props: {
  label: string
  usedPercent: number | undefined
  resetsAt: number | null | undefined
  resetsInMs: number | null | undefined
  startsOnUse?: boolean | undefined
  usedAmount?: number | null | undefined
  totalAmount?: number | null | undefined
  instantKind?: 'reset' | 'expire'
  t: T
  now: number
}): ReactElement {
  const { label, usedPercent, resetsAt, resetsInMs, startsOnUse, usedAmount, totalAmount, instantKind, t, now } = props
  if (usedPercent === undefined) {
    return (
      <div className="dbq-row">
        <div className="dbq-row-head">
          <span className="dbq-label">{label}</span>
          <span className="dbq-meta">{t('quota.windowMissing')}</span>
        </div>
      </div>
    )
  }
  const used = clampPercent(usedPercent)
  const percent = clampPercent(100 - used)
  const instantMs =
    resetsAt !== null && resetsAt !== undefined && resetsAt > 0 ? Math.max(0, resetsAt - now) : null
  const liveMs = instantMs ?? resetsInMs
  const remainingAmount =
    totalAmount !== null && totalAmount !== undefined && totalAmount > 0
      ? Math.max(0, totalAmount - (usedAmount ?? 0))
      : null
  const tone = percent <= 0 ? ' dbq-full' : percent <= 20 ? ' dbq-warn' : ''
  return (
    <div className="dbq-row">
      <div className="dbq-row-head">
        <span className="dbq-label">{label}</span>
        <span className="dbq-figure">
          {remainingAmount !== null
            ? t('quota.remainingAmount', {
                remaining: remainingAmount,
                total: totalAmount ?? 0,
              })
            : t('quota.remainingPercent', { percent })}
        </span>
      </div>
      <div
        className="dbq-bar"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuetext={t('quota.remainingPercent', { percent })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
      >
        <div className={`dbq-fill${tone}`} style={{ width: `${percent}%` }} />
      </div>
      <div className="dbq-row-foot">
        <span className="dbq-meta">
          {startsOnUse === true && (liveMs === null || liveMs === undefined)
            ? t('quota.startsOnUse')
            : instantLabel(t, liveMs, instantKind === 'expire' ? 'expire' : 'reset')}
        </span>
        {remainingAmount !== null && (
          <span className="dbq-figure-sub">{t('quota.usedAmounts', { used: usedAmount ?? used, total: totalAmount ?? 0 })}</span>
        )}
      </div>
      <span className="dbq-meta" hidden>{`now=${now}`}</span>
    </div>
  )
}

/**
 * Official Doubao CLI model-backend status + QR login block.
 *
 * Kept as its own exported component so standalone tests (`tests/cli-login.test.ts`)
 * and hook order remain completely isolated; polls ONLY while `loginPending === true`.
 */
export function DoubaoCliSection(props: {
  t: T
  canWrite: boolean
  onStatusChange?: (view: DoubaoCliView) => void
}): ReactElement {
  const { t, canWrite, onStatusChange } = props
  const [view, setView] = useState<DoubaoCliView | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(DOUBAO_CLI_PATH, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const data = await response.json() as DoubaoCliView
      if (typeof data.loginPending !== 'boolean') return
      setView(data)
      onStatusChange?.(data)
      setError(null)
    } catch (err: unknown) {
      setError((err as Error)?.message ?? 'unknown')
    }
  }, [onStatusChange])

  useEffect(() => { void load() }, [load])

  const loginPending = view?.loginPending === true
  useEffect(() => {
    if (!loginPending) return
    const timer = setInterval(() => { void load() }, 2000)
    return () => clearInterval(timer)
  }, [loginPending, load])

  const post = useCallback(async (action: 'login' | 'relogin' | 'cancel-login'): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(DOUBAO_CLI_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action }),
      })
      const data = await response.json() as DoubaoCliView
      if (!response.ok || typeof data.loginPending !== 'boolean') {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      setView(data)
      onStatusChange?.(data)
    } catch (err: unknown) {
      setError((err as Error)?.message ?? 'unknown')
    } finally {
      setBusy(false)
    }
  }, [onStatusChange])

  const stageText = (() => {
    switch (view?.stage) {
      case 'preparing': return t('cli.stagePreparing')
      case 'fetching_qr': return t('cli.stageFetchingQr')
      case 'qr_ready': return t('cli.stageQrReady')
      case 'scanned': return t('cli.stageScanned')
      case 'finalizing': return t('cli.stageFinalizing')
      default: return null
    }
  })()

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span className="dbq-section-title-left">
          <TerminalCliIcon size={14} />
          <span>{t('cli.title')}</span>
        </span>
        <span className="dbq-count">
          {view === undefined ? t('cli.unknown') : view.loggedIn ? t('cli.loggedIn') : t('cli.signedOut')}
        </span>
      </div>
      <div className="dbq-state">
        <span className={`dbq-dot${view?.loggedIn ? ' dbq-ok' : ' dbq-warn'}`} />
        <span className="dbq-state-text">
          {view?.loggedIn ? t('cli.loggedIn') : loginPending ? (stageText ?? t('cli.logging')) : t('cli.signedOut')}
        </span>
      </div>
      {view?.version != null && view.version !== '' && (
        <div className="dbq-profile">{t('cli.version', { version: view.version })}</div>
      )}
      <div className="dbq-note">{t('cli.note')}</div>
      {loginPending && (
        <div className="dbq-qr-panel">
          {view?.qrDataUrl != null && view.qrDataUrl !== '' ? (
            <img
              src={view.qrDataUrl}
              alt={t('cli.title')}
              className="dbq-qr-img"
            />
          ) : (
            <div className="dbq-note">{stageText ?? t('cli.stagePreparing')}</div>
          )}
          {stageText !== null && view?.qrDataUrl != null && view.qrDataUrl !== '' && (
            <div className="dbq-label">{stageText}</div>
          )}
          <div className="dbq-note">{t('cli.qrHint')}</div>
        </div>
      )}
      {!canWrite && <div className="dbq-note">{t('cli.noWriteHint')}</div>}
      <div className="dbq-actions">
        {!loginPending && !view?.loggedIn && (
          <button
            type="button"
            className="dbq-btn dbq-primary"
            onClick={() => void post('login')}
            disabled={!canWrite || busy}
          >
            {t('cli.login')}
          </button>
        )}
        {!loginPending && view?.loggedIn && (
          <button
            type="button"
            className="dbq-btn"
            onClick={() => void post('relogin')}
            disabled={!canWrite || busy}
          >
            {t('cli.relogin')}
          </button>
        )}
        {loginPending ? (
          <button type="button" className="dbq-btn" onClick={() => void post('cancel-login')} disabled={busy}>
            {t('cli.cancelLogin')}
          </button>
        ) : null}
      </div>
      {view?.detail != null && view.detail !== '' && (
        <div className="dbq-error">{view.detail}</div>
      )}
      {error !== null && <div className="dbq-error">{error}</div>}
    </div>
  )
}

const SAFE_SKILL_SET = new Set<DoubaoSkillGroupId>(DEFAULT_ENABLED_SKILL_GROUPS)

const VENDOR_FILTERS: ReadonlyArray<{ id: VendorFilter; labelKey: DoubaoCardKey }> = [
  { id: 'all', labelKey: 'models.vendorAll' },
  { id: 'doubao', labelKey: 'models.vendorDoubao' },
  { id: 'deepseek', labelKey: 'models.vendorDeepSeek' },
  { id: 'kimi', labelKey: 'models.vendorKimi' },
  { id: 'qwen', labelKey: 'models.vendorQwen' },
  { id: 'glm', labelKey: 'models.vendorGlm' },
  { id: 'image', labelKey: 'models.vendorImage' },
  { id: 'other', labelKey: 'models.vendorOther' },
]

export function DoubaoQuotaCard(props: DoubaoCardProps): ReactElement {
  const t = (props.t ?? fallbackT) as T
  const scope = props.settingsScope
  useCardStyles()

  const [activeTab, setActiveTab] = useState<SettingsTab>('overview')
  const [modelSearch, setModelSearch] = useState('')
  const [vendorFilter, setVendorFilter] = useState<VendorFilter>('all')

  const [quota, setQuota] = useState<DoubaoQuotaView | undefined>(undefined)
  const [quotaLoading, setQuotaLoading] = useState(true)
  const [quotaFetchError, setQuotaFetchError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [stats, setStats] = useState<DoubaoStatsView | undefined>(undefined)
  const [statsBusy, setStatsBusy] = useState(false)
  const [catalog, setCatalog] = useState<DoubaoCatalogView | undefined>(undefined)
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [checkin, setCheckin] = useState<DoubaoCheckinView | undefined>(undefined)
  const [checkinBusy, setCheckinBusy] = useState(false)
  const [checkinNotice, setCheckinNotice] = useState<string | null>(null)
  const [cliSummary, setCliSummary] = useState<DoubaoCliView | undefined>(undefined)
  const [acpPool, setAcpPool] = useState<AcpPoolStatusView | undefined>(undefined)
  const [poolBusy, setPoolBusy] = useState(false)
  const [prefError, setPrefError] = useState<string | null>(null)

  const scopedValue = useMemo(() => {
    if (scope === undefined) return undefined
    try {
      return scope.getSnapshot().value
    } catch {
      return undefined
    }
  }, [scope, settingsRevision])

  const [stored, setStored] = useState<unknown>(undefined)
  const [storeError, setStoreError] = useState<string | null>(null)

  const loadSettings = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(DOUBAO_SAVE_PATH, { method: 'GET' })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const body = await response.json() as { value?: unknown }
      setStored(body.value)
      setDoubaoComposerPrefs(body.value)
      setStoreError(null)
    } catch (error: unknown) {
      setStoreError((error as Error)?.message ?? 'unknown error')
      setStored(scope === undefined ? undefined : scopedValue)
    }
  }, [scope, scopedValue])

  useEffect(() => { void loadSettings() }, [loadSettings])

  const configured = stored ?? scopedValue
  const canWrite = stored !== undefined || storeError === null

  useEffect(() => {
    if (scope === undefined) return
    return scope.subscribe(() => setSettingsRevision(value => value + 1))
  }, [scope])

  const [now, setNow] = useState<number>(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])

  // Read once on open (strictly zero background polling in the settings card).
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const loadQuota = async (): Promise<void> => {
      try {
        const quotaView = await fetchQuota(controller.signal)
        if (!alive) return
        setQuota(quotaView)
        setQuotaFetchError(null)
      } catch (error: unknown) {
        if (!alive || controller.signal.aborted) return
        setQuotaFetchError((error as Error)?.message ?? 'unknown error')
      } finally {
        if (alive && !controller.signal.aborted) setQuotaLoading(false)
      }
    }
    const loadStats = async (): Promise<void> => {
      const statsView = await fetchStats(controller.signal).catch(() => undefined)
      if (alive && statsView !== undefined) setStats(statsView)
    }
    const loadCliSummary = async (): Promise<void> => {
      try {
        const res = await fetch(DOUBAO_CLI_PATH, { method: 'GET', signal: controller.signal, headers: { accept: 'application/json' } })
        if (!res.ok) return
        const data = (await res.json()) as DoubaoCliView
        if (alive && typeof data.loginPending === 'boolean') setCliSummary(data)
      } catch {
        /* Safe when route absent or mocked strictly. */
      }
    }
    const loadPool = async (): Promise<void> => {
      const poolView = await fetchAcpPool(controller.signal)
      if (alive && poolView !== undefined) setAcpPool(poolView)
    }
    void loadQuota()
    void loadStats()
    void loadCliSummary()
    void loadPool()
    return () => {
      alive = false
      controller.abort()
    }
  }, [])

  const onRefresh = useCallback(async (): Promise<void> => {
    setBusy(true)
    setQuotaLoading(true)
    setQuotaFetchError(null)
    try {
      const [quotaResult, statsResult] = await Promise.allSettled([
        refreshQuota(),
        fetchStats(),
      ])
      if (quotaResult.status === 'fulfilled') {
        setQuota(quotaResult.value)
        setQuotaFetchError(null)
      } else {
        setQuotaFetchError((quotaResult.reason as Error)?.message ?? 'unknown error')
      }
      if (statsResult.status === 'fulfilled' && statsResult.value !== undefined) {
        setStats(statsResult.value)
      }
    } finally {
      setQuotaLoading(false)
      setBusy(false)
    }
  }, [])

  const onRefreshStats = useCallback(async (): Promise<void> => {
    setStatsBusy(true)
    try {
      const next = await fetchStats()
      if (next !== undefined) setStats(next)
    } catch {
      /* ignore transient read failures */
    } finally {
      setStatsBusy(false)
    }
  }, [])

  const loadCheckin = useCallback(async (force = false): Promise<void> => {
    const next = await fetchCheckin(undefined, force)
    if (next !== undefined) {
      setCheckin(next)
      if (next.state === 'signed') setCheckinNotice(null)
    }
  }, [])

  const onSignin = useCallback(async (): Promise<void> => {
    setCheckinBusy(true)
    setCheckinNotice(null)
    try {
      const outcome = await postSignin()
      if (!outcome.ok) {
        const reasonKey = `checkin.reason.${outcome.reason ?? 'upstream_error'}` as DoubaoCardKey
        const baseReason = outcome.reason !== null && outcome.reason !== undefined && t(reasonKey) !== reasonKey
          ? t(reasonKey)
          : t('checkin.reason.upstream_error')
        const codeSuffix = outcome.reason === 'upstream_error' && outcome.detail !== null && /^code \d+$/.test(outcome.detail)
          ? ` (${outcome.detail})`
          : ''
        setCheckinNotice(t('checkin.failed', {
          reason: `${baseReason}${codeSuffix}`,
        }))
      } else if (outcome.alreadySigned) {
        setCheckinNotice(t('checkin.already'))
      } else {
        setCheckinNotice(t('checkin.success', { amount: outcome.rewardAmount }))
      }
      if (outcome.view !== undefined) setCheckin(outcome.view)
      else await loadCheckin()
    } catch {
      setCheckinNotice(t('checkin.reason.network_error'))
    } finally {
      setCheckinBusy(false)
    }
  }, [loadCheckin, t])

  useEffect(() => { void loadCheckin() }, [loadCheckin])

  const onResetStats = useCallback(async (): Promise<void> => {
    setStatsBusy(true)
    try {
      const next = await resetStatsRequest()
      if (next !== undefined) setStats(next)
    } catch {
      /* ignore transient write failures */
    } finally {
      setStatsBusy(false)
    }
  }, [])

  const onResetAcpPool = useCallback(async (force: boolean): Promise<void> => {
    setPoolBusy(true)
    try {
      const next = await postResetAcpPool(force)
      if (next !== undefined) setAcpPool(next)
    } finally {
      setPoolBusy(false)
    }
  }, [])

  const loadCatalog = useCallback(async (force = false): Promise<void> => {
    setCatalogBusy(true)
    try {
      const nextCatalog = await fetchCatalog(force)
      setCatalog(nextCatalog)
      setDoubaoCatalogSnapshot(nextCatalog)
    } catch {
      setCatalog(undefined)
    } finally {
      setCatalogBusy(false)
    }
  }, [])

  useEffect(() => { void loadCatalog() }, [loadCatalog])

  const [draft, setDraft] = useState<Set<string> | undefined>(undefined)

  useEffect(() => {
    const models = catalog?.models
    if (models === undefined || models.length === 0) {
      setDraft(undefined)
      return
    }
    const savedIds = enabledModelIdsOf(configured)
    setDraft(new Set(savedIds ?? models.map(model => model.id)))
  }, [catalog, configured])

  const models: readonly DoubaoModelEntry[] = catalog?.models ?? []
  const enabledCount = draft === undefined ? 0 : draft.size

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    return models.filter((model) => {
      if (vendorFilter !== 'all' && classifyModelVendor(model) !== vendorFilter) return false
      if (q !== '' && !model.name.toLowerCase().includes(q) && !model.id.toLowerCase().includes(q)) return false
      return true
    })
  }, [models, modelSearch, vendorFilter])

  const dirty = useMemo(() => {
    if (draft === undefined) return false
    const savedIds = enabledModelIdsOf(configured)
    const base = new Set(savedIds ?? models.map(model => model.id))
    if (base.size !== draft.size) return true
    for (const id of base) if (!draft.has(id)) return true
    return false
  }, [draft, configured, models])

  const toggle = useCallback((id: string): void => {
    setDraft(current => {
      const next = new Set(current ?? [])
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setSaved(false)
    setSaveError(null)
  }, [])

  const selectAll = useCallback((): void => {
    setDraft(new Set(models.map(model => model.id)))
    setSaved(false)
    setSaveError(null)
  }, [models])

  const selectNone = useCallback((): void => {
    setDraft(new Set())
    setSaved(false)
    setSaveError(null)
  }, [])

  const persistField = useCallback(async (field: string, value: unknown): Promise<unknown> => {
    let response: Response
    try {
      response = await fetch(DOUBAO_SAVE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ field, value }),
      })
    } catch (error: unknown) {
      throw new Error(`host save endpoint unreachable: ${(error as Error)?.message ?? String(error)}`)
    }
    const detail = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as {
      ok?: unknown
      value?: unknown
      errorName?: unknown
      error?: unknown
    }
    if (!response.ok || detail.ok !== true) {
      const reason = `${String(detail.errorName ?? '')} ${String(detail.error ?? '')}`.trim()
      throw new Error(reason === '' ? `HTTP ${String(response.status)}` : reason)
    }
    setStored(detail.value)
    setDoubaoComposerPrefs(detail.value)
    setStoreError(null)
    return detail.value
  }, [])

  const onSave = useCallback(async (): Promise<void> => {
    if (draft === undefined) return
    setBusy(true)
    setSaveError(null)
    const ids = [...draft]
    try {
      const committed = enabledModelIdsOf(await persistField(DOUBAO_ENABLED_MODELS_FIELD, ids))
      const landed = committed !== undefined && committed.length === ids.length &&
        ids.every(id => committed?.includes(id))
      if (!landed) {
        setSaveError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
        return
      }
      setSaved(true)
    } catch (error: unknown) {
      setSaveError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    } finally {
      setBusy(false)
    }
  }, [persistField, draft, t])

  const autoOn = autoCheckinOf(configured)
  const [autoError, setAutoError] = useState<string | null>(null)
  const onToggleAuto = useCallback(async (next: boolean): Promise<void> => {
    setAutoError(null)
    try {
      const committed = autoCheckinOf(await persistField(DOUBAO_AUTO_CHECKIN_FIELD, next))
      if (committed !== next) {
        setAutoError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
      }
    } catch (error: unknown) {
      setAutoError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [persistField, t])

  const toolsOn = toolEmulationOf(configured)
  const [toolsError, setToolsError] = useState<string | null>(null)
  const onToggleTools = useCallback(async (next: boolean): Promise<void> => {
    setToolsError(null)
    try {
      const committed = toolEmulationOf(await persistField(DOUBAO_TOOL_EMULATION_FIELD, next))
      if (committed !== next) {
        setToolsError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
      }
    } catch (error: unknown) {
      setToolsError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [persistField, t])

  const enabledSkillGroups = enabledSkillGroupsOf(configured)
  const extraSkillDirs = extraSkillDirsOf(configured)
  const showNonDoubaoTrigger = showNonDoubaoTriggerOf(configured)
  const lowPointsThreshold = lowPointsThresholdOf(configured)
  const acpDefaultMode = acpDefaultModeOf(configured)

  // ---- Lazy Phase 2-4 states (NEVER fetched on Overview mount!) ----
  const [newSkillDir, setNewSkillDir] = useState('')
  const [liveSkills, setLiveSkills] = useState<DoubaoSkillsView | undefined>(undefined)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [skillsBusy, setSkillsBusy] = useState(false)

  const [cloudSessions, setCloudSessions] = useState<CloudSessionEntry[]>([])
  const [cloudNextCursor, setCloudNextCursor] = useState<string | null>(null)
  const [cloudHasMore, setCloudHasMore] = useState(false)
  const [cloudLoaded, setCloudLoaded] = useState(false)
  const [cloudBusy, setCloudBusy] = useState(false)
  const [cloudQuery, setCloudQuery] = useState('')
  const [cloudNotice, setCloudNotice] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const [serviceStatus, setServiceStatus] = useState<CliServiceStatusView | undefined>(undefined)
  const [serviceBusy, setServiceBusy] = useState(false)
  const [diagReport, setDiagReport] = useState<CliDiagnosticReportView | undefined>(undefined)
  const [diagBusy, setDiagBusy] = useState(false)

  const loadLiveSkills = useCallback(async (force = false): Promise<void> => {
    setSkillsBusy(true)
    try {
      const response = await fetch(force ? `${DOUBAO_SKILLS_PATH}?force=1` : DOUBAO_SKILLS_PATH, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (response.ok) {
        const data = (await response.json()) as DoubaoSkillsView
        if (typeof data.count === 'number') setLiveSkills(data)
      }
    } catch {
      /* Older host without /skills route. */
    } finally {
      setSkillsBusy(false)
    }
  }, [])

  const loadCloudSessions = useCallback(async (append = false, cursor?: string | null): Promise<void> => {
    setCloudBusy(true)
    try {
      const params = new URLSearchParams({ limit: '15' })
      if (append && cursor) params.set('cursor', cursor)
      const response = await fetch(`${DOUBAO_CLOUD_SESSIONS_PATH}?${params.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (response.ok) {
        const data = (await response.json()) as CloudSessionsListView
        if (data.ok && Array.isArray(data.sessions)) {
          setCloudSessions((prev) => (append ? [...prev, ...data.sessions] : data.sessions))
          setCloudNextCursor(data.nextCursor)
          setCloudHasMore(data.hasMore)
        }
      }
      setCloudLoaded(true)
    } catch {
      /* Older host without /cloud-sessions route. */
    } finally {
      setCloudBusy(false)
    }
  }, [])

  const loadServiceStatus = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(DOUBAO_SYSTEM_PATH, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (response.ok) {
        const data = (await response.json()) as CliServiceStatusView
        if (typeof data.running === 'boolean') setServiceStatus(data)
      }
    } catch {
      /* Older host without /system route. */
    }
  }, [])

  // Load Tab 4 ops panels lazily ONLY after the user switches to Auth & Ops.
  useEffect(() => {
    if (activeTab !== 'system') return
    if (!cloudLoaded) void loadCloudSessions(false)
    if (serviceStatus === undefined) void loadServiceStatus()
  }, [activeTab, cloudLoaded, loadCloudSessions, serviceStatus, loadServiceStatus])

  const onAddExtraSkillDir = useCallback(async (): Promise<void> => {
    const clean = newSkillDir.trim()
    if (clean === '') return
    setPrefError(null)
    const next = [...new Set([...extraSkillDirs, clean])]
    try {
      await persistField(DOUBAO_EXTRA_SKILL_DIRS_FIELD, next)
      setNewSkillDir('')
      if (skillsOpen) void loadLiveSkills(true)
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [newSkillDir, extraSkillDirs, persistField, skillsOpen, loadLiveSkills, t])

  const onRemoveExtraSkillDir = useCallback(async (dir: string): Promise<void> => {
    setPrefError(null)
    const next = extraSkillDirs.filter((d) => d !== dir)
    try {
      await persistField(DOUBAO_EXTRA_SKILL_DIRS_FIELD, next)
      if (skillsOpen) void loadLiveSkills(true)
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [extraSkillDirs, persistField, skillsOpen, loadLiveSkills, t])

  const onExportCloudSession = useCallback(async (sessionId: string): Promise<void> => {
    setCloudNotice(null)
    setCloudBusy(true)
    try {
      const res = await fetch(DOUBAO_CLOUD_SESSIONS_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'export', sessionId }),
      })
      if (!res.ok) return
      const data = (await res.json()) as CloudSessionExportView
      if (data.ok && data.markdown) {
        await insertPromptIntoComposer(data.markdown)
        setCloudNotice(t('sessions.imported'))
      }
    } finally {
      setCloudBusy(false)
    }
  }, [t])

  const onCommitRenameSession = useCallback(async (sessionId: string): Promise<void> => {
    const clean = renameDraft.trim()
    if (clean === '') return
    setCloudBusy(true)
    try {
      const res = await fetch(DOUBAO_CLOUD_SESSIONS_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'rename', sessionId, title: clean }),
      })
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean }
        if (data.ok) {
          setCloudSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? { ...s, title: clean } : s)))
          setRenamingId(null)
          setRenameDraft('')
        }
      }
    } finally {
      setCloudBusy(false)
    }
  }, [renameDraft])

  const onDeleteCloudSession = useCallback(async (sessionId: string): Promise<void> => {
    setCloudBusy(true)
    try {
      const res = await fetch(DOUBAO_CLOUD_SESSIONS_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'delete', sessionId }),
      })
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean }
        if (data.ok) {
          setCloudSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
          setConfirmDeleteId(null)
        }
      }
    } finally {
      setCloudBusy(false)
    }
  }, [])

  const onRunServiceAction = useCallback(async (action: 'service-start' | 'service-stop' | 'service-restart'): Promise<void> => {
    setServiceBusy(true)
    try {
      const res = await fetch(DOUBAO_SYSTEM_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action }),
      })
      if (res.ok) {
        const data = (await res.json()) as CliServiceStatusView
        if (typeof data.running === 'boolean') setServiceStatus(data)
      }
    } finally {
      setServiceBusy(false)
    }
  }, [])

  const onRunDiagnostic = useCallback(async (): Promise<void> => {
    setDiagBusy(true)
    try {
      const res = await fetch(DOUBAO_SYSTEM_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'diagnostic' }),
      })
      if (res.ok) {
        const data = (await res.json()) as CliDiagnosticReportView
        if (Array.isArray(data.notes)) {
          setDiagReport(data)
          if (data.service) setServiceStatus(data.service)
        }
      }
    } finally {
      setDiagBusy(false)
    }
  }, [])

  const filteredCloudSessions = useMemo(() => {
    const q = cloudQuery.trim().toLowerCase()
    if (q === '') return cloudSessions
    return cloudSessions.filter((s) => s.title.toLowerCase().includes(q) || s.sessionId.toLowerCase().includes(q))
  }, [cloudSessions, cloudQuery])

  const onToggleSkillGroup = useCallback(async (groupId: DoubaoSkillGroupId, enabled: boolean): Promise<void> => {
    setPrefError(null)
    const set = new Set<DoubaoSkillGroupId>(enabledSkillGroups)
    if (enabled) set.add(groupId)
    else set.delete(groupId)
    try {
      await persistField(DOUBAO_ENABLED_SKILL_GROUPS_FIELD, [...set])
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [enabledSkillGroups, persistField, t])

  const onToggleNonDoubao = useCallback(async (next: boolean): Promise<void> => {
    setPrefError(null)
    try {
      await persistField(DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD, next)
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [persistField, t])

  const onChangeThreshold = useCallback(async (pct: number): Promise<void> => {
    setPrefError(null)
    try {
      await persistField(DOUBAO_LOW_POINTS_THRESHOLD_FIELD, pct)
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [persistField, t])

  const onChangeAcpMode = useCallback(async (mode: 'default' | 'plan'): Promise<void> => {
    setPrefError(null)
    try {
      await persistField(DOUBAO_ACP_DEFAULT_MODE_FIELD, mode)
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [persistField, t])

  // ---- session (cookie auth) ----
  const [auth, setAuth] = useState<DoubaoAuthView | undefined>(undefined)
  const [authLoading, setAuthLoading] = useState(true)
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const loadAuth = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(DOUBAO_AUTH_PATH, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      setAuth(await response.json() as DoubaoAuthView)
      setAuthError(null)
    } catch (error: unknown) {
      setAuthError((error as Error)?.message ?? 'unknown error')
    } finally {
      setAuthLoading(false)
    }
  }, [])

  useEffect(() => { void loadAuth() }, [loadAuth])

  const postAuth = useCallback(async (): Promise<DoubaoAuthView> => {
    const response = await fetch(DOUBAO_AUTH_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
      body: JSON.stringify({ action: 'login' }),
    })
    const detail = await response.json().catch(
      () => ({ error: `HTTP ${String(response.status)}` }),
    ) as DoubaoAuthView & { error?: unknown }
    if (!response.ok || detail.ok !== true) {
      throw new Error(String(detail.error ?? `HTTP ${String(response.status)}`))
    }
    setAuth(detail)
    return detail
  }, [])

  const relogin = useCallback(async (): Promise<void> => {
    setAuthError(null)
    setAuthBusy(true)
    try {
      const view = await postAuth()
      if (!view.signedIn) {
        setAuthError(t('auth.loginFailed', { reason: view.detail ?? 'unknown error' }))
      } else {
        void onRefresh()
      }
    } catch (error: unknown) {
      setAuthError(t('auth.loginFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    } finally {
      setAuthBusy(false)
    }
  }, [postAuth, onRefresh, t])

  // ---- derived presentation state ----
  const state: DoubaoAccountState = classifyQuotaView(quota, {
    loading: quotaLoading && quota === undefined,
    auth,
    routeError: quotaFetchError,
  })
  const stateText = t(`account.${state}`)
  const stateTone = state === 'ok'
    ? ' dbq-ok'
    : state === 'loading'
      ? ''
      : state === 'exhausted' || state === 'network' ? ' dbq-bad' : ' dbq-warn'
  const hasQuotaGuidance = state === 'request_rejected' || state === 'risk_challenge' || state === 'quota_throttled'
  const quotaFailure = quotaFetchError ?? quota?.error ?? null
  const heroBalance = computePointsBalance(quota)
  const mainWindow = quota?.windows?.package ?? quota?.windows?.incentive?.[0] ?? quota?.windows?.fiveHour ?? quota?.windows?.weekly ?? null
  const isHeroLow = heroBalance !== null && (heroBalance <= 0 || (mainWindow !== null && mainWindow.remainingPercent <= lowPointsThreshold) || quota?.exhausted === true)

  return (
    <div className="dbq-card">
      {/* ---- Top Bento Overview Header ---- */}
      <div className="dbq-bento">
        <div className="dbq-bento-left">
          <div className="dbq-head">
            <span className="dbq-brand-badge"><DoubaoBrandIcon size={16} /></span>
            <span className="dbq-title">{t('card.title')}</span>
            {quota?.plan != null && quota.plan !== '' && (
              <span className="dbq-count">{quota.plan}</span>
            )}
          </div>
          <span className="dbq-sub">{t('card.subtitle')}</span>
          <div className="dbq-bento-chips">
            {cliSummary !== undefined && (
              <span className={`dbq-status-chip${cliSummary.loggedIn ? ' dbq-status-chip-ok' : ' dbq-status-chip-warn'}`}>
                <TerminalCliIcon size={11} />
                <span>{cliSummary.loggedIn ? t('cli.loggedIn') : t('cli.signedOut')}</span>
                {cliSummary.version ? <span>{cliSummary.version}</span> : null}
              </span>
            )}
            {acpPool !== undefined && (
              <span className={`dbq-status-chip${acpPool.activeCount > 0 ? ' dbq-status-chip-ok' : ''}`}>
                <ZapBoltIcon size={11} />
                <span>{t('hero.acpPool', { active: acpPool.activeCount, max: acpPool.maxSessions })}</span>
              </span>
            )}
            {auth?.signedIn === true && auth.daysLeft !== null && (
              <span className="dbq-status-chip">
                <span>{t('hero.cookieDays', { days: auth.daysLeft })}</span>
              </span>
            )}
          </div>
        </div>

        <div className="dbq-bento-right">
          {heroBalance !== null && (
            <div className="dbq-hero-points-box">
              <span className="dbq-hero-points-label">{t('hero.pointsUnit')}</span>
              <span className={`dbq-hero-points-val${isHeroLow ? ' dbq-hero-points-val-low' : ''}`}>
                <SparkPointsIcon size={16} className="dbq-spark-gold" />
                <span>{formatPointsNumber(heroBalance)}</span>
              </span>
            </div>
          )}
          {checkin?.state === 'unsigned' ? (
            <button
              type="button"
              className="dbq-btn dbq-btn-gold dbq-btn-sm"
              onClick={() => void onSignin()}
              disabled={checkinBusy}
            >
              <GiftCheckinIcon size={12} />
              <span>{checkinBusy ? t('checkin.signing') : t('hero.quickCheckin')}</span>
            </button>
          ) : checkin?.state === 'signed' && checkin.continuousDays !== null ? (
            <span className="dbq-status-chip dbq-status-chip-ok">
              <CheckCircleIcon size={11} />
              <span>{t('hero.checkedIn', { days: checkin.continuousDays })}</span>
            </span>
          ) : null}
        </div>
      </div>

      {/* ---- 4-Tab Segmented Navigation ---- */}
      <div className="dbq-tabs" role="tablist" aria-label={t('card.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={`dbq-tab${activeTab === 'overview' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          <span>{t('tabs.overview')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'models'}
          className={`dbq-tab${activeTab === 'models' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('models')}
        >
          <span>{t('tabs.models')}</span>
          {models.length > 0 && <span className="dbq-tab-badge">{enabledCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'capabilities'}
          className={`dbq-tab${activeTab === 'capabilities' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('capabilities')}
        >
          <span>{t('tabs.capabilities')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'system'}
          className={`dbq-tab${activeTab === 'system' ? ' dbq-tab-active' : ''}`}
          onClick={() => setActiveTab('system')}
        >
          <span>{t('tabs.system')}</span>
        </button>
      </div>

      {/* ================================================================
       * TAB 1: Overview & Quota (default active tab)
       * ================================================================ */}
      {activeTab === 'overview' && (
        <>
          {/* ---- quota ---- */}
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('quota.plan')}</span>
              <span className="dbq-count">{quota?.plan ?? '—'}</span>
            </div>
            {quota?.available !== null && quota?.available !== undefined && (
              <div className="dbq-row">
                <div className="dbq-row-head">
                  <span className="dbq-label">{t('quota.available')}</span>
                  <span className="dbq-figure">{quota.available.toLocaleString('en-US')}</span>
                </div>
                {(quota.balanceUsage?.length ?? 0) > 0 && (
                  <div className="dbq-balance-split">
                    {(quota.balanceUsage ?? []).map((b, i) => (
                      <span key={`${b.title}-${i}`} className="dbq-balance-pill">
                        <span>{b.title}</span>
                        {b.usedAmount !== undefined && b.totalAmount !== undefined && (
                          <span>{`${formatPointsNumber(Math.max(0, b.totalAmount - b.usedAmount))} / ${formatPointsNumber(b.totalAmount)}`}</span>
                        )}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {quota?.windows.package !== null && quota?.windows.package !== undefined && (
              <QuotaBar
                label={t('quota.package')}
                usedPercent={quota.windows.package.usedPercent}
                resetsInMs={quota.windows.package.resetsInMs}
                resetsAt={quota.windows.package.resetsAt}
                startsOnUse={quota.windows.package.startsOnUse}
                usedAmount={quota.windows.package.usedAmount}
                totalAmount={quota.windows.package.totalAmount}
                t={t}
                now={now}
              />
            )}
            {(quota?.windows.incentive ?? []).map((window, index) => (
              <QuotaBar
                key={`incentive-${index}`}
                label={window.label ?? t('quota.incentive')}
                usedPercent={window.usedPercent}
                resetsInMs={window.resetsInMs}
                resetsAt={window.resetsAt}
                usedAmount={window.usedAmount}
                totalAmount={window.totalAmount}
                instantKind="expire"
                t={t}
                now={now}
              />
            ))}
            {quota?.windows.fiveHour !== null && quota?.windows.fiveHour !== undefined && (
              <QuotaBar
                label={t('quota.fiveHour')}
                usedPercent={quota.windows.fiveHour.usedPercent}
                resetsInMs={quota.windows.fiveHour.resetsInMs}
                resetsAt={quota.windows.fiveHour.resetsAt}
                startsOnUse={quota.windows.fiveHour.startsOnUse}
                usedAmount={quota.windows.fiveHour.usedAmount}
                totalAmount={quota.windows.fiveHour.totalAmount}
                t={t}
                now={now}
              />
            )}
            {quota?.windows.weekly !== null && quota?.windows.weekly !== undefined && (
              <QuotaBar
                label={t('quota.weekly')}
                usedPercent={quota.windows.weekly.usedPercent}
                resetsInMs={quota.windows.weekly.resetsInMs}
                resetsAt={quota.windows.weekly.resetsAt}
                startsOnUse={quota.windows.weekly.startsOnUse}
                usedAmount={quota.windows.weekly.usedAmount}
                totalAmount={quota.windows.weekly.totalAmount}
                t={t}
                now={now}
              />
            )}
            {quotaFailure && (
              <div className="dbq-note dbq-error">
                {hasQuotaGuidance && !quotaFetchError ? stateText : t('quota.fetchFailed', { reason: quotaFailure })}
              </div>
            )}
            <div className="dbq-actions">
              <button type="button" className="dbq-btn" onClick={() => void onRefresh()} disabled={busy || quotaLoading}>
                {busy ? t('quota.refreshing') : t('quota.refresh')}
              </button>
              <span className="dbq-note">{t('quota.autoNote')}</span>
            </div>
          </div>

          {/* ---- daily sign-in ---- */}
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span className="dbq-section-title-left">
                <GiftCheckinIcon size={13} />
                <span>{t('checkin.title')}</span>
              </span>
              <span className="dbq-count">
                {checkin === undefined
                  ? '—'
                  : checkin.state === 'signed'
                    ? t('checkin.signed')
                    : checkin.state === 'unsigned'
                      ? t('checkin.unsigned')
                      : t('checkin.unknown')}
              </span>
            </div>
            {checkin !== undefined && (
              <div className="dbq-row">
                <div className="dbq-row-head">
                  <span className="dbq-label">
                    {checkin.continuousDays !== null
                      ? t('checkin.continuous', { days: checkin.continuousDays })
                      : t('checkin.unknown')}
                  </span>
                  <span className="dbq-figure">
                    {checkin.totalEarned !== null ? t('checkin.earned', { amount: checkin.totalEarned }) : ''}
                  </span>
                </div>
                {checkin.claimableCount > 0 && (
                  <div className="dbq-row-foot">
                    <span className="dbq-note">
                      {t('checkin.claimable', { count: checkin.claimableCount })}
                    </span>
                  </div>
                )}
              </div>
            )}
            {checkinNotice !== null && <div className="dbq-note">{checkinNotice}</div>}
            <div className="dbq-actions">
              <button
                type="button"
                className={checkin?.state === 'unsigned' ? 'dbq-btn dbq-btn-gold' : 'dbq-btn'}
                onClick={() => void onSignin()}
                disabled={checkinBusy || checkin?.state === 'signed'}
              >
                {checkinBusy ? t('checkin.signing') : t('checkin.button')}
              </button>
              <button
                type="button"
                className="dbq-btn"
                onClick={() => void loadCheckin(true)}
                disabled={checkinBusy}
              >
                {t('checkin.refresh')}
              </button>
            </div>
            <label className="dbq-model">
              <input
                type="checkbox"
                checked={autoOn}
                disabled={!canWrite}
                onChange={event => void onToggleAuto(event.currentTarget.checked)}
              />
              <span className="dbq-model-main">
                <span className="dbq-model-name"><span>{t('checkin.auto.toggle')}</span></span>
                <span className="dbq-model-desc">{autoOn ? t('checkin.auto.note') : t('checkin.auto.offNote')}</span>
              </span>
            </label>
            {(() => {
              const status = autoCheckinStatusText(checkin, t)
              if (status === null) return null
              return <div className={status.error ? 'dbq-error' : 'dbq-note'}>{status.text}</div>
            })()}
            {autoError !== null && <span className="dbq-error">{autoError}</span>}
          </div>

          {/* ---- session stats & token usage ---- */}
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('stats.title')}</span>
              <span className="dbq-count">
                {stats === undefined
                  ? '—'
                  : t('stats.sessionsActive', { count: stats.activeConversations })}
              </span>
            </div>
            {stats === undefined || stats.totals.requests === 0 ? (
              <div className="dbq-note">{stats === undefined ? t('stats.loadFailed') : t('stats.empty')}</div>
            ) : (
              <>
                <div className="dbq-kpi-grid">
                  <div className="dbq-kpi">
                    <span className="dbq-kpi-label">{t('stats.requestsLabel')}</span>
                    <span className="dbq-kpi-val">
                      {t('stats.requestsValue', {
                        succeeded: stats.totals.succeeded,
                        continuations: stats.totals.continuations,
                        failed: stats.totals.failed,
                      })}
                    </span>
                  </div>
                  <div className="dbq-kpi">
                    <span className="dbq-kpi-label">{t('stats.totalTokensLabel')}</span>
                    <span className="dbq-kpi-val">
                      {t('stats.totalTokensValue', {
                        total: formatCompactTokens(stats.totals.totalTokens),
                        input: formatCompactTokens(stats.totals.promptTokens),
                        output: formatCompactTokens(stats.totals.completionTokens),
                      })}
                    </span>
                    <span className="dbq-kpi-sub">
                      {t('stats.cacheHitRate', { rate: formatRatePercent(stats.totals.cacheHitRate) })}
                    </span>
                  </div>
                  <div className="dbq-kpi">
                    <span className="dbq-kpi-label">{t('stats.latencyLabel')}</span>
                    <span className="dbq-kpi-val">
                      {t('stats.latencyValue', {
                        ttft: formatLatencyMs(stats.totals.avgTtftMs),
                        duration: formatLatencyMs(
                          stats.totals.succeeded > 0
                            ? Math.round(stats.totals.totalDurationMs / stats.totals.succeeded)
                            : null,
                        ),
                      })}
                    </span>
                  </div>
                </div>
                <div className="dbq-note">
                  {t('stats.tokenBreakdown', {
                    uncached: formatCompactTokens(stats.totals.uncachedInputTokens),
                    cached: formatCompactTokens(stats.totals.cachedInputTokens),
                    reasoning: formatCompactTokens(stats.totals.reasoningTokens),
                  })}
                </div>
                {stats.lastTurn?.upstreamContextWindow != null && (
                  <div className="dbq-row">
                    <div className="dbq-row-head">
                      <span className="dbq-label">{t('stats.upstreamWindowLabel')}</span>
                      <span className="dbq-meta">
                        {t('stats.upstreamWindowValue', {
                          used: formatCompactTokens(stats.lastTurn.upstreamContextWindow.totalUsed),
                          window: formatCompactTokens(stats.lastTurn.upstreamContextWindow.totalWindowSize),
                          system: formatCompactTokens(stats.lastTurn.upstreamContextWindow.systemPrompt),
                          messages: formatCompactTokens(stats.lastTurn.upstreamContextWindow.messages),
                          tools: formatCompactTokens(stats.lastTurn.upstreamContextWindow.tools),
                        })}
                      </span>
                    </div>
                  </div>
                )}
              </>
            )}
            <div className="dbq-actions">
              <button type="button" className="dbq-btn" onClick={() => void onRefreshStats()} disabled={statsBusy}>
                {statsBusy ? t('stats.refreshing') : t('stats.refresh')}
              </button>
              <button
                type="button"
                className="dbq-btn"
                onClick={() => void onResetStats()}
                disabled={statsBusy || (stats?.totals.requests ?? 0) === 0}
              >
                {t('stats.reset')}
              </button>
              <span className="dbq-note">{t('stats.note')}</span>
            </div>
          </div>

          {/* ---- compact account & cookie status ---- */}
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('account.title')}</span>
              <span className="dbq-count">
                {auth === undefined
                  ? '—'
                  : auth.signedIn ? t('auth.signedIn') : t('auth.signedOut')}
              </span>
            </div>
            <div className="dbq-state">
              <span className={`dbq-dot${stateTone}`} />
              <span className="dbq-state-text">{stateText}</span>
            </div>
            {auth?.signedIn === true && (
              <div className="dbq-note">
                {auth.expiresAt === null
                  ? t('auth.expiryUnknown')
                  : t('auth.expires', { days: auth.daysLeft ?? 0 })}
              </div>
            )}
            {auth?.signedIn === false && auth.detail !== null && (
              <div className="dbq-note dbq-warn">{auth.detail}</div>
            )}
            {quota?.profile !== undefined && (
              <div className="dbq-profile">{t('account.profile')}: {quota.profile}</div>
            )}
            {quota === undefined && quotaFetchError !== null && (
              <div className="dbq-profile">{quotaFetchError}</div>
            )}
            <div className="dbq-actions">
              <button
                type="button"
                className="dbq-btn dbq-primary"
                onClick={() => void relogin()}
                disabled={!canWrite || authBusy || authLoading}
              >
                {authBusy ? t('auth.relogining') : t('auth.relogin')}
              </button>
              <span className="dbq-note">{t('auth.note')}</span>
            </div>
            {authError !== null && <span className="dbq-error">{authError}</span>}
          </div>
        </>
      )}

      {/* ================================================================
       * TAB 2: Models & Multipliers (search + vendor filters + 2-col grid)
       * ================================================================ */}
      {activeTab === 'models' && (
        <div className="dbq-section">
          <div className="dbq-section-title">
            <span>{t('models.title')}</span>
            <span className="dbq-count">{t('models.enabledCount', { count: enabledCount })}</span>
          </div>
          <div className="dbq-note">{t('models.routingNote')}</div>
          {!canWrite && <div className="dbq-note">{t('models.readOnly')}</div>}
          {catalog === undefined && <div className="dbq-note">{t('models.loadFailed')}</div>}
          {catalog?.ok === true && models.length === 0 && <div className="dbq-note">{t('models.empty')}</div>}
          {models.some(model => model.rate !== null) && (
            <div className="dbq-note">{t('models.rateNote')}</div>
          )}

          {models.length > 0 && (
            <>
              <div className="dbq-search-wrap">
                <span className="dbq-search-icon"><SearchIcon size={13} /></span>
                <input
                  type="search"
                  className="dbq-search-input"
                  value={modelSearch}
                  placeholder={t('models.searchPlaceholder')}
                  aria-label={t('models.searchPlaceholder')}
                  onChange={(e) => setModelSearch(e.currentTarget.value)}
                />
              </div>

              <div className="dbq-filter-row" role="group">
                {VENDOR_FILTERS.map((vf) => (
                  <button
                    key={vf.id}
                    type="button"
                    className={`dbq-filter-chip${vendorFilter === vf.id ? ' dbq-filter-chip-active' : ''}`}
                    onClick={() => setVendorFilter(vf.id)}
                  >
                    {t(vf.labelKey)}
                  </button>
                ))}
              </div>
            </>
          )}

          {filteredModels.length === 0 && models.length > 0 ? (
            <div className="dbq-note">{t('models.noMatches')}</div>
          ) : (
            <div className="dbq-models">
              {filteredModels.map(model => {
                const checked = draft?.has(model.id) ?? false
                const ctxLabel = formatContextWindow(model.contextWindow)
                return (
                  <label key={model.id} className={`dbq-model${checked ? ' dbq-model-checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!canWrite || draft === undefined}
                      onChange={() => toggle(model.id)}
                    />
                    <span className="dbq-model-main">
                      <span className="dbq-model-name">
                        <span>{model.name}</span>
                        {model.isDefault === true && (
                          <span className="dbq-badge dbq-badge-default">{t('models.defaultTag')}</span>
                        )}
                        {model.badge !== null && <span className="dbq-badge">{model.badge}</span>}
                        {model.rate !== null && (
                          <span className={model.rate.kind === 'promo' ? 'dbq-rate dbq-rate-promo' : 'dbq-rate'}>
                            {model.rate.text}
                          </span>
                        )}
                      </span>
                      <span className="dbq-model-meta-row">
                        {ctxLabel !== null && <span className="dbq-ctx-pill">{ctxLabel}</span>}
                        {model.supportsImage === true && (
                          <span className="dbq-ctx-pill" title={t('models.visionTag')}>
                            <EyeVisionIcon size={11} />
                          </span>
                        )}
                        {model.reasoningLevels.length > 0 && (
                          <span className="dbq-levels">
                            {model.reasoningLevels.map(level => (
                              <span
                                key={level.id}
                                className={level.verified ? 'dbq-level' : 'dbq-level dbq-level-unverified'}
                                title={level.verified ? t('models.levelVerified') : t('models.levelUnverified')}
                              >
                                {level.name}
                              </span>
                            ))}
                          </span>
                        )}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          )}

          <div className={`dbq-save-bar${dirty ? ' dbq-save-bar-dirty' : ''}`}>
            <div className="dbq-actions">
              <button type="button" className="dbq-btn" onClick={() => void loadCatalog(true)} disabled={catalogBusy}>
                {catalogBusy ? t('models.refreshing') : t('models.refresh')}
              </button>
              <button type="button" className="dbq-btn" onClick={selectAll} disabled={!canWrite}>{t('models.selectAll')}</button>
              <button type="button" className="dbq-btn" onClick={selectNone} disabled={!canWrite}>{t('models.selectNone')}</button>
            </div>
            <div className="dbq-actions">
              {dirty && <span className="dbq-dirty-flag">{t('models.dirty')}</span>}
              {!dirty && saved && <span className="dbq-saved">{t('models.saved')}</span>}
              {saveError !== null && <span className="dbq-error">{saveError}</span>}
              <button
                type="button"
                className={`dbq-btn dbq-primary${dirty ? ' dbq-dirty' : ''}`}
                onClick={() => void onSave()}
                disabled={!canWrite || !dirty || busy}
              >
                {busy ? t('models.saving') : t('models.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================
       * TAB 3: Upstream Capabilities & Composer Preferences
       * ================================================================ */}
      {activeTab === 'capabilities' && (
        <>
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span className="dbq-section-title-left">
                <ShieldCheckIcon size={14} />
                <span>{t('cap.skillsTitle')}</span>
              </span>
              <span className="dbq-count">
                {t('cap.enabledSummary', { count: enabledSkillGroups.length, total: ALL_SKILL_GROUPS.length })}
              </span>
            </div>
            <div className="dbq-note">{t('cap.skillsSubtitle')}</div>
            <div className="dbq-models">
              {ALL_SKILL_GROUPS.map((groupId) => {
                const checked = enabledSkillGroups.includes(groupId)
                const isSafe = SAFE_SKILL_SET.has(groupId)
                return (
                  <label key={groupId} className={`dbq-model${checked ? ' dbq-model-checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!canWrite}
                      onChange={(e) => void onToggleSkillGroup(groupId, e.currentTarget.checked)}
                    />
                    <span className="dbq-model-main">
                      <span className="dbq-model-name">
                        <span>{t(`cap.group.${groupId}.name` as DoubaoCardKey)}</span>
                        <span className={isSafe ? 'dbq-badge dbq-badge-safe' : 'dbq-badge dbq-badge-optin'}>
                          {isSafe ? t('cap.safeBadge') : t('cap.optInBadge')}
                        </span>
                      </span>
                      <span className="dbq-model-desc">{t(`cap.group.${groupId}.desc` as DoubaoCardKey)}</span>
                    </span>
                  </label>
                )
              })}
            </div>

            <div className="dbq-actions">
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                onClick={() => {
                  const next = !skillsOpen
                  setSkillsOpen(next)
                  if (next && liveSkills === undefined) void loadLiveSkills(false)
                }}
              >
                {skillsOpen ? t('skills.hideList') : t('skills.showList')}
              </button>
              {skillsOpen && (
                <button
                  type="button"
                  className="dbq-btn dbq-btn-sm"
                  disabled={skillsBusy}
                  onClick={() => void loadLiveSkills(true)}
                >
                  {skillsBusy ? t('skills.loading') : t('skills.refresh')}
                </button>
              )}
              {liveSkills !== undefined && (
                <span className="dbq-note">
                  {t('skills.liveCount', { official: liveSkills.officialCount, local: liveSkills.localCount })}
                </span>
              )}
            </div>

            {skillsOpen && liveSkills !== undefined && liveSkills.skills.length > 0 && (
              <div className="dbq-live-skill-grid">
                {liveSkills.skills.map((sk) => (
                  <div key={sk.id} className="dbq-live-skill-item">
                    <div className="dbq-live-skill-head">
                      <span className="dbq-live-skill-name" title={sk.id}>{sk.name}</span>
                      <span className="dbq-badge">{sk.group}</span>
                    </div>
                    {sk.description && (
                      <span className="dbq-live-skill-desc" title={sk.description}>{sk.description}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('skills.extraDirsTitle')}</span>
              <span className="dbq-count">{String(extraSkillDirs.length)}</span>
            </div>
            <div className="dbq-note">{t('skills.extraDirsNote')}</div>
            <div className="dbq-dir-input-row">
              <input
                type="text"
                className="dbq-banner-input"
                value={newSkillDir}
                disabled={!canWrite}
                placeholder={t('skills.extraDirsPlaceholder')}
                onChange={(e) => setNewSkillDir(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void onAddExtraSkillDir()
                }}
              />
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                disabled={!canWrite || newSkillDir.trim() === ''}
                onClick={() => void onAddExtraSkillDir()}
              >
                {t('skills.addDir')}
              </button>
            </div>
            {extraSkillDirs.length === 0 ? (
              <div className="dbq-note">{t('skills.emptyDirs')}</div>
            ) : (
              <div className="dbq-dir-list">
                {extraSkillDirs.map((dir) => (
                  <div key={dir} className="dbq-dir-chip">
                    <span>{dir}</span>
                    <button
                      type="button"
                      className="dbq-btn dbq-btn-sm"
                      disabled={!canWrite}
                      onClick={() => void onRemoveExtraSkillDir(dir)}
                    >
                      {t('skills.removeDir')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="dbq-section">
            <div className="dbq-section-title">
              <span className="dbq-section-title-left">
                <SlidersIcon size={14} />
                <span>{t('cap.composerTitle')}</span>
              </span>
            </div>

            <label className="dbq-model">
              <input
                type="checkbox"
                checked={showNonDoubaoTrigger}
                disabled={!canWrite}
                onChange={(e) => void onToggleNonDoubao(e.currentTarget.checked)}
              />
              <span className="dbq-model-main">
                <span className="dbq-model-name"><span>{t('cap.showNonDoubao')}</span></span>
                <span className="dbq-model-desc">{t('cap.showNonDoubaoNote')}</span>
              </span>
            </label>

            <div className="dbq-pref-row">
              <div className="dbq-pref-info">
                <span className="dbq-label">{t('cap.lowThreshold')}</span>
                <span className="dbq-model-desc">{t('cap.lowThresholdNote')}</span>
              </div>
              <div className="dbq-seg-group" role="group" aria-label={t('cap.lowThreshold')}>
                {LOW_THRESHOLD_OPTIONS.map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    className={`dbq-seg-btn${lowPointsThreshold === pct ? ' dbq-seg-btn-active' : ''}`}
                    disabled={!canWrite}
                    onClick={() => void onChangeThreshold(pct)}
                  >
                    {`${pct}%`}
                  </button>
                ))}
              </div>
            </div>

            <div className="dbq-pref-row">
              <div className="dbq-pref-info">
                <span className="dbq-label">{t('cap.acpMode')}</span>
                <span className="dbq-model-desc">{t('cap.acpModeNote')}</span>
              </div>
              <div className="dbq-seg-group" role="group" aria-label={t('cap.acpMode')}>
                <button
                  type="button"
                  className={`dbq-seg-btn${acpDefaultMode === 'default' ? ' dbq-seg-btn-active' : ''}`}
                  disabled={!canWrite}
                  onClick={() => void onChangeAcpMode('default')}
                >
                  {t('cap.acpModeDefault')}
                </button>
                <button
                  type="button"
                  className={`dbq-seg-btn${acpDefaultMode === 'plan' ? ' dbq-seg-btn-active' : ''}`}
                  disabled={!canWrite}
                  onClick={() => void onChangeAcpMode('plan')}
                >
                  {t('cap.acpModePlan')}
                </button>
              </div>
            </div>
            {prefError !== null && <span className="dbq-error">{prefError}</span>}
          </div>

          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('tools.title')}</span>
              <span className="dbq-count">{toolsOn ? t('tools.enabled') : t('tools.disabled')}</span>
            </div>
            <div className="dbq-note">{t('tools.note')}</div>
            <label className="dbq-model">
              <input
                type="checkbox"
                checked={toolsOn}
                disabled={!canWrite}
                onChange={event => void onToggleTools(event.currentTarget.checked)}
              />
              <span className="dbq-model-main">
                <span className="dbq-model-name"><span>{t('tools.toggle')}</span></span>
              </span>
            </label>
            {toolsOn && <div className="dbq-note dbq-warn">{t('tools.warning')}</div>}
            {toolsError !== null && <span className="dbq-error">{toolsError}</span>}
          </div>
        </>
      )}

      {/* ================================================================
       * TAB 4: Auth & System Ops (CLI QR login + Cookie + ACP warm pool)
       * ================================================================ */}
      {activeTab === 'system' && (
        <>
          <DoubaoCliSection t={t} canWrite={canWrite} onStatusChange={setCliSummary} />

          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('auth.title')}</span>
              <span className="dbq-count">
                {auth === undefined
                  ? '—'
                  : auth.signedIn ? t('auth.signedIn') : t('auth.signedOut')}
              </span>
            </div>
            {auth?.signedIn === true && (
              <div className="dbq-note">
                {auth.expiresAt === null
                  ? t('auth.expiryUnknown')
                  : t('auth.expires', { days: auth.daysLeft ?? 0 })}
              </div>
            )}
            {auth?.signedIn === false && auth.detail !== null && (
              <div className="dbq-note dbq-warn">{auth.detail}</div>
            )}
            <div className="dbq-actions">
              <button
                type="button"
                className="dbq-btn dbq-primary"
                onClick={() => void relogin()}
                disabled={!canWrite || authBusy || authLoading}
              >
                {authBusy ? t('auth.relogining') : t('auth.relogin')}
              </button>
            </div>
            <div className="dbq-note">{t('auth.note')}</div>
            {authError !== null && <span className="dbq-error">{authError}</span>}
          </div>

          <div className="dbq-section">
            <div className="dbq-section-title">
              <span className="dbq-section-title-left">
                <ZapBoltIcon size={14} />
                <span>{t('system.poolTitle')}</span>
              </span>
              <span className="dbq-count">
                {acpPool !== undefined
                  ? t('hero.acpPool', { active: acpPool.activeCount, max: acpPool.maxSessions })
                  : '—'}
              </span>
            </div>
            {acpPool === undefined || acpPool.sessions.length === 0 ? (
              <div className="dbq-note">{t('system.poolEmpty')}</div>
            ) : (
              <div className="dbq-models">
                {acpPool.sessions.map((s) => (
                  <div key={s.key} className="dbq-row">
                    <div className="dbq-row-head">
                      <span className="dbq-label">{s.modelId ?? 'Auto'}</span>
                      <span className="dbq-count">
                        {s.busy ? t('system.poolBusy') : t('system.poolIdle', { time: formatIdleShort(s.idleMs) })}
                      </span>
                    </div>
                    <div className="dbq-row-foot">
                      <span className="dbq-meta">{s.effort ?? 'default'}</span>
                      {s.hasCloudId && <span className="dbq-meta">{t('system.poolCloudLinked')}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="dbq-actions">
              <button
                type="button"
                className="dbq-btn"
                onClick={() => void onResetAcpPool(false)}
                disabled={!canWrite || poolBusy || (acpPool?.activeCount ?? 0) === 0}
              >
                {poolBusy ? t('system.poolResetting') : t('system.poolResetIdle')}
              </button>
              <button
                type="button"
                className="dbq-btn"
                onClick={() => void onResetAcpPool(true)}
                disabled={!canWrite || poolBusy || (acpPool?.activeCount ?? 0) === 0}
              >
                {t('system.poolResetAll')}
              </button>
            </div>
          </div>

          {/* ---- Cross-device cloud sessions ---- */}
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('sessions.title')}</span>
              <span className="dbq-count">{String(cloudSessions.length)}</span>
            </div>
            <div className="dbq-note">{t('sessions.subtitle')}</div>
            <div className="dbq-dir-input-row">
              <input
                type="search"
                className="dbq-banner-input"
                value={cloudQuery}
                placeholder={t('sessions.searchPlaceholder')}
                onChange={(e) => setCloudQuery(e.currentTarget.value)}
              />
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                disabled={cloudBusy}
                onClick={() => void loadCloudSessions(false)}
              >
                {cloudBusy ? t('sessions.loading') : t('sessions.refresh')}
              </button>
            </div>
            {cloudNotice !== null && <div className="dbq-saved">{cloudNotice}</div>}
            {filteredCloudSessions.length === 0 ? (
              <div className="dbq-note">{cloudBusy ? t('sessions.loading') : t('sessions.empty')}</div>
            ) : (
              <div className="dbq-session-list">
                {filteredCloudSessions.map((cs) => (
                  <div key={cs.sessionId} className="dbq-session-row">
                    {renamingId === cs.sessionId ? (
                      <div className="dbq-banner-revise" style={{ width: '100%' }}>
                        <input
                          type="text"
                          className="dbq-banner-input"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void onCommitRenameSession(cs.sessionId)
                          }}
                        />
                        <button
                          type="button"
                          className="dbq-btn dbq-btn-sm dbq-primary"
                          disabled={cloudBusy || renameDraft.trim() === ''}
                          onClick={() => void onCommitRenameSession(cs.sessionId)}
                        >
                          {t('sessions.renameSave')}
                        </button>
                        <button
                          type="button"
                          className="dbq-btn dbq-btn-sm"
                          onClick={() => { setRenamingId(null); setRenameDraft('') }}
                        >
                          {t('sessions.renameCancel')}
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="dbq-session-info">
                          <span className="dbq-session-title" title={cs.title}>{cs.title}</span>
                          <span className="dbq-session-meta">
                            {`${cs.sessionId}${cs.updatedAt ? ` · ${cs.updatedAt}` : ''}`}
                          </span>
                        </div>
                        <div className="dbq-session-actions">
                          <button
                            type="button"
                            className="dbq-btn dbq-btn-sm"
                            disabled={cloudBusy}
                            onClick={() => void onExportCloudSession(cs.sessionId)}
                          >
                            {t('sessions.importDigest')}
                          </button>
                          <button
                            type="button"
                            className="dbq-btn dbq-btn-sm"
                            disabled={!canWrite || cloudBusy}
                            onClick={() => { setRenamingId(cs.sessionId); setRenameDraft(cs.title) }}
                          >
                            {t('sessions.rename')}
                          </button>
                          {confirmDeleteId === cs.sessionId ? (
                            <button
                              type="button"
                              className="dbq-btn dbq-btn-sm dbq-primary"
                              disabled={!canWrite || cloudBusy}
                              onClick={() => void onDeleteCloudSession(cs.sessionId)}
                            >
                              {t('sessions.confirmDelete')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="dbq-btn dbq-btn-sm"
                              disabled={!canWrite || cloudBusy}
                              onClick={() => setConfirmDeleteId(cs.sessionId)}
                            >
                              {t('sessions.delete')}
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
            {cloudHasMore && cloudNextCursor !== null && (
              <div className="dbq-actions">
                <button
                  type="button"
                  className="dbq-btn dbq-btn-sm"
                  disabled={cloudBusy}
                  onClick={() => void loadCloudSessions(true, cloudNextCursor)}
                >
                  {t('sessions.loadMore')}
                </button>
              </div>
            )}
          </div>

          {/* ---- CLI background service & one-click diagnostic ---- */}
          <div className="dbq-section">
            <div className="dbq-section-title">
              <span>{t('ops.serviceTitle')}</span>
              <span className="dbq-count">
                {serviceStatus === undefined
                  ? '—'
                  : serviceStatus.running
                    ? `${t('ops.serviceRunning')}${serviceStatus.pid ? ` · PID ${serviceStatus.pid}` : ''}`
                    : t('ops.serviceStopped')}
              </span>
            </div>
            {serviceStatus !== undefined && (
              <div className="dbq-note">{serviceStatus.summary}</div>
            )}
            <div className="dbq-actions">
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                disabled={!canWrite || serviceBusy}
                onClick={() => void onRunServiceAction('service-start')}
              >
                {t('ops.start')}
              </button>
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                disabled={!canWrite || serviceBusy}
                onClick={() => void onRunServiceAction('service-stop')}
              >
                {t('ops.stop')}
              </button>
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                disabled={!canWrite || serviceBusy}
                onClick={() => void onRunServiceAction('service-restart')}
              >
                {t('ops.restart')}
              </button>
              <button
                type="button"
                className="dbq-btn dbq-btn-sm dbq-primary"
                disabled={diagBusy}
                onClick={() => void onRunDiagnostic()}
              >
                {diagBusy ? t('ops.runningDiag') : t('ops.runDiag')}
              </button>
            </div>
            {diagReport !== undefined && (
              <div className="dbq-diag-box" role="status">
                <div className="dbq-row-head">
                  <span className="dbq-label">{t('ops.diagTitle')}</span>
                  <span className={diagReport.ok ? 'dbq-saved' : 'dbq-error'}>
                    {diagReport.ok ? t('ops.diagPass') : t('ops.diagWarn')}
                  </span>
                </div>
                {diagReport.notes.map((line, i) => (
                  <div key={i} className="dbq-diag-note">{line}</div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export default DoubaoQuotaCard
