import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD,
  DOUBAO_SAVE_PATH,
  DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD,
  syncDeleteCloudSessionsOf,
  WRITE_HEADERS,
} from './contract.ts'
import { setDoubaoComposerPrefs } from './DoubaoPointsControl.tsx'
import type { Translate } from './locales.ts'

export interface DoubaoCardInjected {
  t: Translate
  settingsScope?: {
    getSnapshot(): { status: string; value?: unknown; writable: boolean }
    subscribe(listener: () => void): () => void
    set(field: string, value: unknown): Promise<boolean | void>
  }
}

export type DoubaoCardProps = Partial<DoubaoCardInjected> & { view?: string }

export { WRITE_HEADERS } from './contract.ts'

function isSettingsSnapshot(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Only a host GET establishes the effective pin. An absent field on that GET
// means default; a Loader fallback or an unrelated POST cannot establish it.
interface ImageModelSetting {
  id: string | undefined
  ready: boolean
}

function failedImageRead(previous?: ImageModelSetting): ImageModelSetting {
  return { id: previous?.id, ready: false }
}

/** The host snapshot takes precedence over the optional Loader scope. */
export function useCardSettings(scope: DoubaoCardInjected['settingsScope']) {
  const [settingsRevision, setSettingsRevision] = useState(0)
  const scopedSnapshot = useMemo(() => {
    if (scope === undefined) return undefined
    try {
      return scope.getSnapshot()
    } catch {
      return undefined
    }
  }, [scope, settingsRevision])
  const scopedValue = scopedSnapshot?.value

  const [stored, setStored] = useState<unknown>(undefined)
  const [imageModel, setImageModel] = useState<ImageModelSetting>()
  const writeId = useRef(0)
  const appliedWrite = useRef(0)

  // A newer read or a successful write supersedes both GET outcomes. A model
  // refresh needs a real disk baseline: don't replace it with Loader defaults.
  const readId = useRef(0)
  const refreshSettings = useCallback(async (fallback?: { value: unknown }): Promise<boolean> => {
    const id = ++readId.current
    const baseline = appliedWrite.current
    try {
      const response = await fetch(DOUBAO_SAVE_PATH, { method: 'GET' })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const body = await response.json() as { ok?: boolean; value?: unknown }
      if (body?.ok === false || !isSettingsSnapshot(body?.value)) throw new Error('Invalid settings response')
      if (baseline !== appliedWrite.current) return true
      if (id !== readId.current) return false
      const pin = body.value[DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD]
      if (pin === undefined || typeof pin === 'string') setImageModel({ id: pin ?? '', ready: true })
      else setImageModel(failedImageRead)
      setStored(body.value)
      setDoubaoComposerPrefs(body.value)
      return true
    } catch {
      if (baseline !== appliedWrite.current) return true
      if (id === readId.current) {
        setImageModel(failedImageRead)
        if (fallback) setStored(fallback.value)
      }
      return false
    }
  }, [])

  useEffect(() => {
    void refreshSettings({ value: scopedValue })
    return () => { readId.current++ }
  }, [scope, scopedValue, settingsRevision, refreshSettings])

  const configured = stored ?? scopedValue
  // A Loader snapshot may be displayed immediately, but only unlocks writes after GET fails.
  const canWrite = isSettingsSnapshot(stored)
  const canWriteSyncDelete = canWrite && scopedSnapshot?.writable !== false

  useEffect(() => {
    if (scope === undefined) return
    return scope.subscribe(() => setSettingsRevision(value => value + 1))
  }, [scope])

  const persistField = useCallback(async (field: string, value: unknown): Promise<unknown> => {
    const imageWrite = field === DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD
    const syncDeleteWrite = field === DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD
    if (syncDeleteWrite && !canWriteSyncDelete) throw new Error('Cloud deletion setting is read-only')
    if (!canWrite || (imageWrite && !imageModel?.ready)) throw new Error('Host settings are not ready')
    const id = ++writeId.current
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
    if (imageWrite && response.status === 409) throw new Error('catalog-changed')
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
    // A missing field is not confirmation of an opt-out: the Loader may still be enabled.
    if (syncDeleteWrite && (!isSettingsSnapshot(detail.value) || detail.value[field] !== value)) return undefined
    // Request order does not guarantee commit order. Do not roll back the
    // latest snapshot on an older reply; reconcile overlapping saves on disk.
    if (id > appliedWrite.current && isSettingsSnapshot(detail.value)) {
      const pin = detail.value[DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD]
      // Even a reset must explicitly round-trip '' before we publish the snapshot.
      if (imageWrite && (typeof pin !== 'string' || pin !== value)) return undefined
      // Other saves can reveal another window's change. Update only an existing
      // GET baseline, never inferring a reset from absence or unlocking edits.
      if (typeof pin === 'string') {
        setImageModel(previous => previous?.id === undefined || previous.id === pin
          ? previous : { ...previous, id: pin })
      }
      appliedWrite.current = id
      setStored(detail.value)
      setDoubaoComposerPrefs(detail.value)
    } else if (id < appliedWrite.current) {
      setSettingsRevision(n => n + 1)
    }
    return detail.value
  }, [canWrite, canWriteSyncDelete, imageModel?.ready])

  return { configured, scopedValue, canWrite, canWriteSyncDelete, imageModel, persistField, refreshSettings }
}

export type CardSettings = ReturnType<typeof useCardSettings>

/** Never optimistically show a destructive preference as enabled or disabled. */
export function useSyncDeleteCloudSessions({ configured, scopedValue, canWriteSyncDelete, persistField }: CardSettings) {
  const field = DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD
  const source = isSettingsSnapshot(configured) && Object.hasOwn(configured, field) ? configured : scopedValue
  const checked = syncDeleteCloudSessionsOf(source)
  const [status, setStatus] = useState<'saving' | 'failed' | null>(null)

  async function toggle(next: boolean): Promise<void> {
    if (!canWriteSyncDelete || status === 'saving' || next === checked) return
    setStatus('saving')
    try {
      const saved = await persistField(field, next)
      setStatus(saved === undefined ? 'failed' : null)
    } catch {
      setStatus('failed')
    }
  }

  return { checked, writable: canWriteSyncDelete, status, toggle }
}

/** Auto check-in and tool emulation must be confirmed by the host readback. */
export function useBooleanSetting(
  { configured, persistField }: CardSettings,
  field: string,
  read: (snapshot: unknown) => boolean,
  t: Translate,
) {
  const [error, setError] = useState<string | null>(null)
  const toggle = useCallback(async (next: boolean): Promise<boolean> => {
    setError(null)
    try {
      const committed = read(await persistField(field, next))
      if (committed !== next) {
        setError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
        return false
      }
      return true
    } catch (error: unknown) {
      setError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
      return false
    }
  }, [field, persistField, read, t])
  return { checked: read(configured), error, toggle }
}
