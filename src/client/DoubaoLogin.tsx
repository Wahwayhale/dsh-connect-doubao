import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { DOUBAO_AUTH_PATH, DOUBAO_CLI_PATH, type DoubaoAuthView, type DoubaoCliView } from './contract.ts'
import { getCliAccount, observeCliLogin } from './DoubaoCliAccount.ts'
import { WRITE_HEADERS } from './DoubaoCardSettings.ts'
import { TerminalCliIcon } from './icons.tsx'
import type { Translate } from './locales.ts'

type CliAction = 'login' | 'relogin' | 'cancel-login'

/** A single status snapshot for the header and the lazily mounted login panel. */
export function useCliLogin(active: boolean) {
  const [view, setView] = useState<DoubaoCliView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pending = useRef<{ controller: AbortController; writing: boolean } | null>(null)

  const request = useCallback(async (action?: CliAction): Promise<void> => {
    // Coalesce reads. A login/cancel supersedes a slow status poll, never another write.
    if (pending.current) {
      if (!action || pending.current.writing) return
      pending.current.controller.abort()
    }
    const controller = new AbortController()
    pending.current = { controller, writing: !!action }
    if (action) {
      setBusy(true)
      observeCliLogin(true)
    }
    const account = getCliAccount()
    setError(null)
    try {
      const response = await fetch(DOUBAO_CLI_PATH, {
        signal: controller.signal,
        ...(action ? {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
          body: JSON.stringify({ action }),
        } : { method: 'GET', headers: { accept: 'application/json' } }),
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const data = await response.json() as DoubaoCliView
      if (typeof data?.loginPending !== 'boolean' || typeof data.loggedIn !== 'boolean') {
        throw new Error('Invalid CLI status')
      }
      // A different view may have started a scan while this GET was in flight.
      if (!controller.signal.aborted && (action || !account.signal.aborted)) {
        observeCliLogin(data.loginPending, data.loginGeneration)
        setView(data)
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        if (action && action !== 'cancel-login') observeCliLogin(false)
        setError((err as Error)?.message ?? 'unknown')
      }
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null
        if (action) setBusy(false)
      }
    }
  }, [])

  useEffect(() => {
    void request()
    return () => {
      pending.current?.controller.abort()
      pending.current = null
    }
  }, [request])

  useEffect(() => { if (active) void request() }, [active, request])
  useEffect(() => {
    // A scan can finish after switching tabs. The model editor must learn when
    // the account lock is released, even while this panel is hidden.
    if (!view?.loginPending) return
    const timer = setInterval(() => { void request() }, 2000)
    return () => clearInterval(timer)
  }, [view?.loginPending, request])

  return { view, busy, error, request }
}

export function cliStatusText(t: Translate, view: DoubaoCliView): string {
  if (view.loginPending) return t('cli.logging')
  return view.loggedIn ? t('cli.loggedIn') : t('cli.signedOut')
}

/** Standalone entry for consumers that do not have the card's shared summary. */
export function DoubaoCliSection({ t, canWrite, onStatusChange }: {
  t: Translate
  canWrite: boolean
  onStatusChange?: (view: DoubaoCliView) => void
}): ReactElement {
  const session = useCliLogin(true)
  const { view } = session
  useEffect(() => { if (view) onStatusChange?.(view) }, [view, onStatusChange])
  return <DoubaoCliPanel t={t} canWrite={canWrite} session={session} />
}

export function DoubaoCliPanel({ t, canWrite, session }: {
  t: Translate
  canWrite: boolean
  session: ReturnType<typeof useCliLogin>
}): ReactElement {
  const { view, busy, error, request } = session
  const loginPending = view?.loginPending === true
  const status = view ? cliStatusText(t, view) : t(error === null ? 'cli.unknown' : 'account.unknown')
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
          {status}
        </span>
      </div>
      <div className="dbq-state">
        <span className={`dbq-dot${view === undefined ? '' : view.loggedIn ? ' dbq-ok' : ' dbq-warn'}`} />
        <span className="dbq-state-text">
          {loginPending ? stageText ?? status : status}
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
        {view === undefined && error !== null && (
          <button type="button" className="dbq-btn" onClick={() => void request()}>{t('cli.refresh')}</button>
        )}
        {!loginPending && view?.loggedIn === false && (
          <button
            type="button"
            className="dbq-btn dbq-primary"
            onClick={() => void request('login')}
            disabled={!canWrite || busy}
          >
            {t('cli.login')}
          </button>
        )}
        {!loginPending && view?.loggedIn && (
          <button
            type="button"
            className="dbq-btn"
            onClick={() => void request('relogin')}
            disabled={!canWrite || busy}
          >
            {t('cli.relogin')}
          </button>
        )}
        {loginPending ? (
          <button type="button" className="dbq-btn" onClick={() => void request('cancel-login')} disabled={!canWrite || busy}>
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

/** The cookie session is shared by the summary, overview and system tabs. */
export function useDoubaoAuth(t: Translate, onRefresh: () => Promise<void>) {
  const [auth, setAuth] = useState<DoubaoAuthView | undefined>(undefined)
  const [authLoading, setAuthLoading] = useState(true)
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const loadAuth = useCallback(async (): Promise<void> => {
    setAuthLoading(true)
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
      if (view.errorKind === 'dpapi_timeout') return // Shown inline, not a rejected sign-in.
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

  return { auth, authLoading, authBusy, authError, loadAuth, relogin }
}

export type AuthSession = ReturnType<typeof useDoubaoAuth>

export function DoubaoAuthSection({ t, canWrite, session, overview }: {
  t: Translate
  canWrite: boolean
  session: AuthSession
  overview?: {
    stateText: string
    stateTone: string
    profile: string | undefined
    error: string | null
  }
}): ReactElement {
  const { auth, authLoading, authBusy, authError, relogin } = session
  const timedOut = auth?.errorKind === 'dpapi_timeout'
  const detail = timedOut ? t('account.dpapi_timeout') : auth?.detail
  const note = t('auth.note', { tab: t('tabs.system') })
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t(overview ? 'account.title' : 'auth.title')}</span>
        <span className="dbq-count">
          {auth === undefined
            ? '—'
            : timedOut ? t('account.unknown') : auth.signedIn ? t('auth.signedIn') : t('auth.signedOut')}
        </span>
      </div>
      {overview && (
        <div className="dbq-state">
          <span className={`dbq-dot${overview.stateTone}`} />
          <span className="dbq-state-text">{overview.stateText}</span>
        </div>
      )}
      {auth?.signedIn === true && (
        <div className="dbq-note">
          {auth.expiresAt === null
            ? t('auth.expiryUnknown')
            : t('auth.expires', { days: auth.daysLeft ?? 0 })}
        </div>
      )}
      {auth?.signedIn === false && detail && detail !== overview?.stateText && (
        <div className="dbq-note dbq-warn">{detail}</div>
      )}
      {overview?.profile !== undefined && (
        <div className="dbq-profile">{t('account.profile')}: {overview.profile}</div>
      )}
      {overview && overview.error !== null && (
        <div className="dbq-profile">{overview.error}</div>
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
        {overview && <span className="dbq-note">{note}</span>}
      </div>
      {!overview && <div className="dbq-note">{note}</div>}
      {authError !== null && <span className="dbq-error">{authError}</span>}
    </div>
  )
}
