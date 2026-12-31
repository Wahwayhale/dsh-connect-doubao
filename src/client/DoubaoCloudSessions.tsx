import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { CLOUD_TITLE_LIMIT, cloudSessionTitle } from '../shared/cloud-session.ts'
import { DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD, type CloudSessionEntry } from './contract.ts'
import type { useSyncDeleteCloudSessions } from './DoubaoCardSettings.ts'
import { importCloudSession, postSession, readCloudSessions, type ImportNotice } from './DoubaoCloudApi.ts'
import type { useCliAccount } from './DoubaoCliAccount.ts'
import type { Translate } from './locales.ts'

type CloudAction = 'load' | 'export' | 'rename' | 'delete'
type CloudNotice =
  | { failed: true; key: `sessions.${CloudAction}Failed` | 'sessions.insertFailed' }
  | ImportNotice

/** Keep the list, search and in-progress edits when the system tab is hidden. */
export function useCloudSessions(t: Translate, account: ReturnType<typeof useCliAccount>) {
  const { signal: accountSignal } = account
  const [cloudSessions, setCloudSessions] = useState<CloudSessionEntry[]>([])
  const [cloudNextCursor, setCloudNextCursor] = useState<string | null>(null)
  const [cloudHasMore, setCloudHasMore] = useState(false)
  const [cloudLoaded, setCloudLoaded] = useState(false)
  const [cloudPending, setCloudPending] = useState<CloudAction | null>(null)
  const [cloudQuery, setCloudQuery] = useState('')
  const [notice, setNotice] = useState<CloudNotice | null>(null)
  const cloudNotice = notice && { failed: notice.failed, text: t(notice.key) }
  const inFlight = useRef<AbortController | null>(null)
  useEffect(() => () => {
    inFlight.current?.abort()
    inFlight.current = null
  }, [accountSignal])
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  // A scan invalidates the list, pagination and any half-written operation.
  // Tab changes alone preserve all three. Never show a previous account's rows.
  const [owner, setOwner] = useState(accountSignal)
  const current = owner === accountSignal
  useEffect(() => {
    if (current) return
    setOwner(accountSignal)
    setCloudLoaded(false)
    setCloudSessions([])
    setCloudNextCursor(null)
    setCloudHasMore(false)
    setCloudPending(null)
    setCloudQuery('')
    setNotice(null)
    setRenamingId(null)
    setRenameDraft('')
    setConfirmDeleteId(null)
  }, [current, accountSignal])

  // The system tab can ask for the list again before its first read settles.
  // Keep one operation in flight, including keyboard submissions and clipboard writes.
  const run = useCallback(async (action: CloudAction, task: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (account.pending || accountSignal.aborted || inFlight.current) return
    const controller = new AbortController()
    inFlight.current = controller
    const signal = AbortSignal.any([controller.signal, accountSignal])
    setCloudPending(action)
    setNotice(null)
    try {
      await task(signal)
    } catch {
      if (!signal.aborted) setNotice({ failed: true, key: `sessions.${action}Failed` })
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null
        if (action === 'load' && !signal.aborted) setCloudLoaded(true)
        setCloudPending(null)
      }
    }
  }, [account.pending, accountSignal])

  const loadCloudSessions = useCallback((append = false, cursor?: string | null) => run('load', async signal => {
    const data = await readCloudSessions(15, signal, append ? cursor : null)
    signal.throwIfAborted()
    setCloudSessions(prev => append ? [...prev, ...data.sessions] : data.sessions)
    setCloudNextCursor(typeof data.nextCursor === 'string' && data.nextCursor !== '' ? data.nextCursor : null)
    setCloudHasMore(data.hasMore === true)
  }), [run])

  const onExportCloudSession = useCallback((sessionId: string) => run('export', async signal => {
    const outcome = await importCloudSession(sessionId, signal)
    if (!signal.aborted) setNotice(outcome)
  }), [run])

  const onCommitRenameSession = useCallback(async (sessionId: string): Promise<void> => {
    const clean = cloudSessionTitle(renameDraft)
    if (clean === '') return
    await run('rename', async signal => {
      await postSession({ action: 'rename', sessionId, title: clean }, signal)
      signal.throwIfAborted()
      setCloudSessions(prev => prev.map(s => s.sessionId === sessionId ? { ...s, title: clean } : s))
      setRenamingId(null)
      setRenameDraft('')
    })
  }, [renameDraft, run])

  const onDeleteCloudSession = useCallback((sessionId: string) => run('delete', async signal => {
    await postSession({ action: 'delete', sessionId }, signal)
    signal.throwIfAborted()
    setCloudSessions(prev => prev.filter(s => s.sessionId !== sessionId))
    setConfirmDeleteId(null)
  }), [run])

  const filteredCloudSessions = useMemo(() => {
    const q = cloudQuery.trim().toLowerCase()
    if (q === '') return cloudSessions
    return cloudSessions.filter((s) => s.title.toLowerCase().includes(q) || s.sessionId.toLowerCase().includes(q))
  }, [cloudSessions, cloudQuery])

  return {
    cloudLoaded: current && cloudLoaded, loadCloudSessions, cloudPending: current ? cloudPending : null,
    cloudBusy: account.pending || cloudPending !== null, cloudNotice: current ? cloudNotice : null,
    cloudNextCursor: current ? cloudNextCursor : null, cloudHasMore: current && cloudHasMore,
    count: current ? cloudSessions.length : 0, filteredCloudSessions: current ? filteredCloudSessions : [],
    cloudQuery: current ? cloudQuery : '', setCloudQuery,
    renamingId: current ? renamingId : null, setRenamingId, renameDraft: current ? renameDraft : '', setRenameDraft,
    confirmDeleteId: current ? confirmDeleteId : null, setConfirmDeleteId,
    onExportCloudSession, onCommitRenameSession, onDeleteCloudSession,
  }
}

export function DoubaoCloudSessions({ t, canWrite, state, syncDelete }: {
  t: Translate
  canWrite: boolean
  state: ReturnType<typeof useCloudSessions>
  syncDelete: ReturnType<typeof useSyncDeleteCloudSessions>
}): ReactElement {
  const {
    cloudLoaded, loadCloudSessions, cloudPending, cloudBusy, cloudNotice, cloudNextCursor, cloudHasMore,
    count, filteredCloudSessions, cloudQuery, setCloudQuery,
    renamingId, setRenamingId, renameDraft, setRenameDraft, confirmDeleteId, setConfirmDeleteId,
    onExportCloudSession, onCommitRenameSession, onDeleteCloudSession,
  } = state
  const loadingList = !cloudLoaded || cloudPending === 'load'
  const savingTitle = cloudPending === 'rename'

  return (
    <div className="dbq-section" aria-busy={cloudBusy}>
      <div className="dbq-section-title">
        <span>{t('sessions.title')}</span>
        <span className="dbq-count">{String(count)}</span>
      </div>
      <div className="dbq-note">{t('sessions.subtitle')}</div>
      <label className={syncDelete.checked ? 'dbq-model dbq-model-checked' : 'dbq-model'}>
        <input
          type="checkbox"
          name={DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD}
          checked={syncDelete.checked}
          disabled={!syncDelete.writable || syncDelete.status === 'saving'}
          onChange={event => void syncDelete.toggle(event.currentTarget.checked)}
        />
        <span className="dbq-model-main">
          <span className="dbq-model-name">
            {t('sessions.syncDelete')}
            <span className="dbq-badge dbq-badge-optin">{t('sessions.syncDeleteWarning')}</span>
          </span>
          <span className="dbq-model-desc">{t('sessions.syncDeleteNote')}</span>
          {!syncDelete.writable && <span className="dbq-note">{t('sessions.syncDeleteReadOnly')}</span>}
          {syncDelete.status === 'saving' && <span role="status" className="dbq-note">{t('models.saving')}</span>}
        </span>
      </label>
      {syncDelete.status === 'failed' && <div role="alert" className="dbq-error">{t('sessions.syncDeleteFailed')}</div>}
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
          disabled={cloudBusy || !cloudLoaded}
          onClick={() => void loadCloudSessions(false)}
        >
          {loadingList ? t('sessions.loading') : t('sessions.refresh')}
        </button>
      </div>
      {cloudNotice && (
        <div role={cloudNotice.failed ? 'alert' : 'status'} className={cloudNotice.failed ? 'dbq-error' : 'dbq-saved'}>
          {cloudNotice.text}
        </div>
      )}
      {filteredCloudSessions.length === 0 ? (
        !cloudNotice?.failed && <div className="dbq-note">{loadingList ? t('sessions.loading') : t('sessions.empty')}</div>
      ) : (
        <div className="dbq-session-list">
          {filteredCloudSessions.map((cs) => (
            <div key={cs.sessionId} className="dbq-session-row">
              {renamingId === cs.sessionId ? (
                <div className="dbq-banner-revise" style={{ width: '100%' }}>
                  <input
                    type="text"
                    className="dbq-banner-input"
                    maxLength={CLOUD_TITLE_LIMIT}
                    value={renameDraft}
                    disabled={savingTitle}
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
                    disabled={savingTitle}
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
  )
}
