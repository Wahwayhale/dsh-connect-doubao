import { useCallback, useEffect, useState, type ReactElement } from 'react'
import {
  DOUBAO_AUTO_START_CLI_SERVICE_FIELD,
  DOUBAO_SYSTEM_PATH,
  autoStartCliServiceOf,
  type CliDiagnosticReportView,
  type CliServiceStatusView,
} from './contract.ts'
import { useBooleanSetting, useSyncDeleteCloudSessions, WRITE_HEADERS, type CardSettings } from './DoubaoCardSettings.ts'
import { useAcpPool } from './DoubaoAcpPoolStore.ts'
import { DoubaoCloudSessions, useCloudSessions } from './DoubaoCloudSessions.tsx'
import { DoubaoAuthSection, DoubaoCliPanel, useCliLogin, type AuthSession } from './DoubaoLogin.tsx'
import { ZapBoltIcon } from './icons.tsx'
import type { Translate } from './locales.ts'

/** Only the CLI and pool summaries are needed by the header on first render. */
export function useSystemSummary(active: boolean) {
  const cli = useCliLogin(active)
  const pool = useAcpPool(true)
  return { cli, ...pool }
}

function formatIdleShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m`
}

function AcpPoolSection({ t, canWrite, summary }: {
  t: Translate
  canWrite: boolean
  summary: ReturnType<typeof useSystemSummary>
}): ReactElement {
  const { acpPool, poolBusy, onResetAcpPool } = summary
  return (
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
  )
}

export function DoubaoSystemTab({ active, t, settings, session, summary }: {
  active: boolean
  t: Translate
  settings: CardSettings
  session: AuthSession
  summary: ReturnType<typeof useSystemSummary>
}): ReactElement | null {
  const { canWrite } = settings
  const syncDelete = useSyncDeleteCloudSessions(settings)
  const autoService = useBooleanSetting(settings, DOUBAO_AUTO_START_CLI_SERVICE_FIELD, autoStartCliServiceOf, t)
  const cloud = useCloudSessions(t, summary.account)
  const { cloudLoaded, loadCloudSessions } = cloud
  const [serviceStatus, setServiceStatus] = useState<CliServiceStatusView | undefined>(undefined)
  const [serviceBusy, setServiceBusy] = useState(false)
  const [diagReport, setDiagReport] = useState<CliDiagnosticReportView | undefined>(undefined)
  const [diagBusy, setDiagBusy] = useState(false)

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

  // Delay ops reads until the first visit; keep loaded panels across tab changes.
  useEffect(() => {
    if (!active) return
    if (!cloudLoaded && !summary.account.pending) void loadCloudSessions(false)
    if (serviceStatus === undefined) void loadServiceStatus()
  }, [active, summary.account, cloudLoaded, loadCloudSessions, serviceStatus, loadServiceStatus])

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

  const onToggleAutoService = useCallback(async (next: boolean): Promise<void> => {
    const saved = await autoService.toggle(next)
    if (saved && next && serviceStatus !== undefined && !serviceStatus.running) {
      void onRunServiceAction('service-start')
    }
  }, [autoService, onRunServiceAction, serviceStatus])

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

  if (!active) return null
  return (
    <>
      <DoubaoCliPanel t={t} canWrite={canWrite} session={summary.cli} />
      <DoubaoAuthSection t={t} canWrite={canWrite} session={session} />
      <AcpPoolSection t={t} canWrite={canWrite} summary={summary} />
      <DoubaoCloudSessions t={t} canWrite={canWrite} state={cloud} syncDelete={syncDelete} />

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
        <label className={autoService.checked ? 'dbq-model dbq-model-checked' : 'dbq-model'}>
          <input
            type="checkbox"
            name={DOUBAO_AUTO_START_CLI_SERVICE_FIELD}
            checked={autoService.checked}
            disabled={!canWrite}
            onChange={(event) => void onToggleAutoService(event.currentTarget.checked)}
          />
          <span className="dbq-model-main">
            <span className="dbq-model-name"><span>{t('ops.autoStartLabel')}</span></span>
            <span className="dbq-model-desc">{t('ops.autoStartHint')}</span>
          </span>
        </label>
        {autoService.error !== null && <div role="alert" className="dbq-error">{autoService.error}</div>}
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
  )
}
