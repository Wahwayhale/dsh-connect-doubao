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
import { useEffect, useState, type ReactElement } from 'react'
import { lowPointsThresholdOf } from './contract.ts'
import { DoubaoCapabilitiesTab } from './DoubaoCapabilitiesTab.tsx'
import { useCardSettings, type DoubaoCardProps } from './DoubaoCardSettings.ts'
import { useCheckin } from './DoubaoCheckinSection.tsx'
import { checkinState, resetCheckin } from './DoubaoCheckinStore.ts'
import { cliStatusText, useDoubaoAuth } from './DoubaoLogin.tsx'
import { DoubaoModelsTab, useModelSelection } from './DoubaoModelsTab.tsx'
import { DoubaoOverviewTab, useQuotaOverview } from './DoubaoOverviewTab.tsx'
import { computePointsBalance, formatPointsNumber } from './DoubaoPointsControl.tsx'
import { DoubaoSystemTab, useSystemSummary } from './DoubaoSystemTab.tsx'
import {
  CheckCircleIcon,
  DoubaoBrandIcon,
  GiftCheckinIcon,
  SparkPointsIcon,
  TerminalCliIcon,
  ZapBoltIcon,
} from './icons.tsx'
import type { Translate } from './locales.ts'
import { DOUBAO_CARD_CSS } from './styles.ts'

export type { DoubaoCardInjected, DoubaoCardProps } from './DoubaoCardSettings.ts'
export { autoCheckinStatusText } from './DoubaoCheckinSection.tsx'
export { DoubaoCliSection } from './DoubaoLogin.tsx'
export { classifyModelVendor } from './DoubaoModelsTab.tsx'

type SettingsTab = 'overview' | 'models' | 'capabilities' | 'system'

const fallbackT: Translate = key => key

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

export function DoubaoQuotaCard(props: DoubaoCardProps): ReactElement {
  const t = props.t ?? fallbackT
  useCardStyles()

  const [activeTab, setActiveTab] = useState<SettingsTab>('overview')
  const [busy, setBusy] = useState(false)
  const settings = useCardSettings(props.settingsScope)
  const overview = useQuotaOverview(setBusy)
  const system = useSystemSummary(activeTab === 'system')
  const daily = useCheckin(t, settings)
  const selection = useModelSelection(settings, system.cli)
  const session = useDoubaoAuth(t, async () => {
    resetCheckin()
    await Promise.all([overview.onRefresh(), daily.loadCheckin(true)])
  })

  const { canWrite, configured } = settings
  const { quota } = overview
  const { cli: { view: cliSummary }, acpPool } = system
  const { checkin, checkinBusy, onSignin } = daily
  const dailyState = checkinState(checkin)
  const { auth } = session
  const models = selection.catalog?.models ?? []
  const enabledCount = selection.draft?.size ?? 0
  const lowPointsThreshold = lowPointsThresholdOf(configured)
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
                <span>{cliStatusText(t, cliSummary)}</span>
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
          {dailyState === 'client_required' ? (
            <span className="dbq-status-chip dbq-status-chip-warn" title={t('checkin.reason.client_required')}>
              {t('checkin.clientOnly')}
            </span>
          ) : dailyState === 'unsigned' ? (
            <button
              type="button"
              className="dbq-btn dbq-btn-gold dbq-btn-sm"
              onClick={() => void onSignin()}
              disabled={checkinBusy}
            >
              <GiftCheckinIcon size={12} />
              <span>{checkinBusy ? t('checkin.signing') : t('hero.quickCheckin')}</span>
            </button>
          ) : dailyState === 'signed' && checkin?.continuousDays != null ? (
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

      {/* Keep tab-local drafts mounted; each tab renders only when active. */}
      <DoubaoOverviewTab
        active={activeTab === 'overview'}
        t={t}
        canWrite={canWrite}
        busy={busy}
        overview={overview}
        session={session}
        checkin={daily}
      />
      <DoubaoModelsTab
        active={activeTab === 'models'}
        t={t}
        settings={settings}
        selection={selection}
        busy={busy}
        setBusy={setBusy}
      />
      <DoubaoCapabilitiesTab active={activeTab === 'capabilities'} t={t} settings={settings} />
      <DoubaoSystemTab
        active={activeTab === 'system'}
        t={t}
        settings={settings}
        session={session}
        summary={system}
      />
    </div>
  )
}

export default DoubaoQuotaCard
