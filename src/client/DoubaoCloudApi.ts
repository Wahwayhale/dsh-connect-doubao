import { insertPromptIntoComposer } from './composer-insert.ts'
import {
  DOUBAO_CLOUD_SESSIONS_PATH,
  WRITE_HEADERS,
  type CloudSessionExportView,
  type CloudSessionsListView,
} from './contract.ts'

/** Settings and the pinned card must accept the same rows and report the same delivery outcome. */
export async function readCloudSessions(limit: number, signal: AbortSignal, cursor?: string | null): Promise<CloudSessionsListView> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  const response = await fetch(`${DOUBAO_CLOUD_SESSIONS_PATH}?${params.toString()}`, {
    method: 'GET', credentials: 'same-origin', signal, headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error('Cloud session list request failed')
  const data = await response.json() as CloudSessionsListView
  signal.throwIfAborted()
  if (data?.ok !== true || !Array.isArray(data.sessions) || !data.sessions.every(session =>
    typeof session?.sessionId === 'string' && session.sessionId.trim() !== '' && typeof session.title === 'string',
  )) throw new Error('Invalid cloud session list')
  return data
}

export async function postSession(body: { action: 'export' | 'delete'; sessionId: string } | {
  action: 'rename'; sessionId: string; title: string
}, signal: AbortSignal): Promise<Partial<CloudSessionExportView>> {
  const response = await fetch(DOUBAO_CLOUD_SESSIONS_PATH, {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('Cloud session request failed')
  const data = await response.json() as Partial<CloudSessionExportView>
  signal.throwIfAborted()
  if (data?.ok !== true) throw new Error('Cloud session action failed')
  return data
}

export type ImportNotice =
  | { key: 'sessions.imported' | 'sessions.copied'; failed: false }
  | { key: 'sessions.exportFailed' | 'sessions.insertFailed'; failed: true }

export async function importCloudSession(sessionId: string, signal: AbortSignal, anchorEl?: HTMLElement | null): Promise<ImportNotice> {
  const { markdown } = await postSession({ action: 'export', sessionId }, signal)
  signal.throwIfAborted()
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('Missing cloud session digest')
  const result = await insertPromptIntoComposer(markdown, { anchorEl, signal }).catch(() => 'failed')
  signal.throwIfAborted()
  if (result === 'inserted') return { key: 'sessions.imported', failed: false }
  if (result === 'copied') return { key: 'sessions.copied', failed: false }
  return { key: 'sessions.insertFailed', failed: true }
}
