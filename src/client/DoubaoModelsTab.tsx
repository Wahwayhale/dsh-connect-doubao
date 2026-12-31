import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  DOUBAO_CATALOG_PATH,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD,
  enabledModelIdsOf,
  formatContextWindow,
  isImageTextModelId,
  type DoubaoCatalogView,
  type DoubaoModelEntry,
} from './contract.ts'
import { WRITE_HEADERS, type CardSettings } from './DoubaoCardSettings.ts'
import { getCatalogSnapshot, readCatalogResponse, setDoubaoCatalogSnapshot } from './DoubaoCatalogStore.ts'
import type { useCliLogin } from './DoubaoLogin.tsx'
import { EyeVisionIcon, SearchIcon } from './icons.tsx'
import type { DoubaoCardKey, Translate } from './locales.ts'

type VendorFilter = 'all' | 'doubao' | 'deepseek' | 'kimi' | 'qwen' | 'glm' | 'image' | 'other'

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

async function fetchCatalog(force: boolean): Promise<DoubaoCatalogView> {
  const response = await fetch(DOUBAO_CATALOG_PATH, {
    method: force ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(force ? WRITE_HEADERS : {}) },
  })
  return readCatalogResponse(response)
}

/** The tab badge follows the draft even while the model editor is hidden. */
export function useModelSelection({ configured, scopedValue, refreshSettings }: CardSettings, cli: ReturnType<typeof useCliLogin>) {
  const [snapshot, setSnapshot] = useState<{ catalog: DoubaoCatalogView; generation: number }>()
  const catalog = snapshot?.catalog
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'failed' | 'settings-failed'>('loading')
  const [editedSelection, setEditedSelection] = useState<Set<string> | undefined>(undefined)
  const requestId = useRef(0)
  const pendingWrite = useRef<Promise<unknown> | null>(null)

  const loadCatalog = useCallback(async (force = false): Promise<void> => {
    const request = ++requestId.current
    setCatalogState('loading')
    try {
      const before = getCatalogSnapshot()
      const fetched = await fetchCatalog(force)
      if (request !== requestId.current) return
      // A composer read can finish while our initial GET is in flight. A
      // manual refresh, in contrast, asks the host to rediscover the models.
      const current = getCatalogSnapshot()
      const nextCatalog = !force && current && current !== before ? current : fetched
      // Keep explicit edits (including an empty draft) but never save retired ids.
      // An untouched, implicit all selection still follows additions to the catalog.
      const available = new Set(nextCatalog.models.map(model => model.id))
      setEditedSelection(current => current && new Set([...current].filter(id => available.has(id))))
      setSnapshot({ catalog: nextCatalog, generation: request })
      if (nextCatalog === fetched) setDoubaoCatalogSnapshot(nextCatalog)
      // A second settings window can change both the catalog and the saved
      // filter. Retry both reads together before allowing another save.
      // A login can supersede a save. persistField applies its response to the
      // shared settings, so read the new baseline *after* that write settles.
      if (force && pendingWrite.current) {
        await pendingWrite.current.catch(() => {})
        if (request !== requestId.current) return
      }
      const ready = !force || await refreshSettings()
      if (request === requestId.current) setCatalogState(ready ? 'ready' : 'settings-failed')
    } catch {
      if (request === requestId.current) setCatalogState('failed')
    }
  }, [refreshSettings])

  useEffect(() => {
    void loadCatalog()
    return () => { requestId.current++ }
  }, [loadCatalog])

  // The host invalidates the previous account before its new model list is
  // ready. Do not use the GET fallback or compete with a scan for the CLI lock.
  const account = cli.busy || cli.view?.loginPending ? 'pending' : cli.view?.loggedIn
  const revision = cli.view?.loginGeneration
  const previousAccount = useRef({ account, revision })
  useEffect(() => {
    const previous = previousAccount.current
    previousAccount.current = { account, revision }
    if (account === 'pending') {
      requestId.current++
      setCatalogState('loading')
    } else if (previous.account !== undefined && (previous.account !== account || previous.revision !== revision)) {
      void loadCatalog(true)
    }
  }, [account, revision, loadCatalog])

  const savedIds = useMemo(() => enabledModelIdsOf(configured, scopedValue), [configured, scopedValue])
  const savedSelection = useMemo(() => {
    const models = catalog?.models
    if (models === undefined || models.length === 0) return undefined
    const allowed = savedIds === undefined ? undefined : new Set(savedIds)
    // Intersect with the complete catalog, not the current search results.
    // Disappeared ids must not count as a selection or enable an empty save.
    return new Set(models.filter(model => allowed === undefined || allowed.has(model.id)).map(model => model.id))
  }, [catalog, savedIds])

  // Settings snapshots change the baseline, never the user's draft. Only a
  // confirmed model save can clear an edit.
  const draft = editedSelection ?? savedSelection

  const dirty = useMemo(() => {
    if (editedSelection === undefined || savedSelection === undefined) return false
    if (savedIds === undefined || savedSelection.size !== editedSelection.size) return true
    for (const id of savedSelection) if (!editedSelection.has(id)) return true
    return false
  }, [editedSelection, savedSelection, savedIds])

  const toggleModel = useCallback((id: string): void => {
    setEditedSelection(current => {
      const next = new Set(current ?? savedSelection)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [savedSelection])

  return {
    catalog, generation: snapshot?.generation ?? 0, requestId, pendingWrite,
    // A failed poll can leave an older signed-in snapshot in the login hook.
    account: account !== 'pending' && (cli.error || cli.view?.ok === false) ? 'unverified' as const : account,
    catalogState: account === 'pending' ? 'loading' : catalogState,
    loadCatalog, draft, dirty, toggleModel, setEditedSelection,
  }
}

function ModelOption({ t, model, checked, disabled, onToggle }: {
  t: Translate
  model: DoubaoModelEntry
  checked: boolean
  disabled: boolean
  onToggle: (id: string) => void
}): ReactElement {
  const ctxLabel = formatContextWindow(model.contextWindow)
  return (
    <label className={`dbq-model${checked ? ' dbq-model-checked' : ''}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={() => onToggle(model.id)}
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
}

const UNKNOWN_IMAGE_MODEL = '-unknown' // Not a valid CLI model ID.

type ImageTextFeedback = { generation: number } & (
  | { status: 'saving' | 'saved'; value: string }
  | { status: 'error'; message: string }
  | { status: 'conflict' }
)

export function DoubaoModelsTab({ active, t, settings, selection, busy, setBusy }: {
  active: boolean
  t: Translate
  settings: CardSettings
  selection: ReturnType<typeof useModelSelection>
  busy: boolean
  setBusy: (busy: boolean) => void
}): ReactElement | null {
  const { canWrite, imageModel, persistField } = settings
  const { catalog, generation, requestId, pendingWrite, account, catalogState, loadCatalog,
    draft, dirty, toggleModel, setEditedSelection } = selection
  const catalogBusy = catalogState === 'loading'
  const canEditModels = canWrite && !busy && !catalogBusy && draft !== undefined
  const [modelSearch, setModelSearch] = useState('')
  const [vendorFilter, setVendorFilter] = useState<VendorFilter>('all')
  const [feedback, setFeedback] = useState<'saved' | 'conflict' | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [imageFeedback, setImageFeedback] = useState<ImageTextFeedback>()

  const models: readonly DoubaoModelEntry[] = catalog?.models ?? []
  const enabledCount = draft === undefined ? 0 : draft.size

  // The image preference uses the full CLI catalog, never the picker draft or search results.
  const textModels = models.filter(model => isImageTextModelId(model.id))
  const savedImageId = imageModel?.id
  // A failed catalog refresh does not advance the displayed snapshot generation.
  const imageConflict = imageFeedback?.status === 'conflict' && imageFeedback.generation === requestId.current
  const imageStatus = catalogState === 'ready' && imageFeedback?.generation === generation ? imageFeedback : undefined
  const imageSaving = imageStatus?.status === 'saving'
  const imageId = imageSaving ? imageStatus.value : savedImageId
  const missing = imageId !== undefined && imageId !== '' && !textModels.some(model => model.id === imageId)
  const imageWarning = imageModel?.ready && missing && catalogState === 'ready' && account === true
    ? t('models.imageTextMissing', { id: imageId }) : null
  const canSetImageModel = canWrite && imageModel?.ready === true && !busy && !imageSaving && catalogState === 'ready' && account === true &&
    (textModels.length > 0 || missing)

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    return models.filter((model) => {
      if (vendorFilter !== 'all' && classifyModelVendor(model) !== vendorFilter) return false
      if (q !== '' && !model.name.toLowerCase().includes(q) && !model.id.toLowerCase().includes(q)) return false
      return true
    })
  }, [models, modelSearch, vendorFilter])

  // Clearing is useful for switching models, but a persisted [] means ALL.
  const canSaveModels = canEditModels && !imageSaving && catalogState === 'ready' && dirty && enabledCount > 0

  async function saveImageModel(value: string): Promise<void> {
    if (!canSetImageModel || pendingWrite.current || generation !== requestId.current || value === savedImageId) return
    if (value !== '' && !textModels.some(model => model.id === value)) return
    setImageFeedback({ generation, status: 'saving', value })
    try {
      pendingWrite.current = persistField(DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD, value)
      const result = await pendingWrite.current as Record<string, unknown> | undefined
      if (generation !== requestId.current) return
      // Even a reset must explicitly round-trip ''; a missing field isn't confirmation.
      if (result?.[DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD] !== value) {
        setImageFeedback({ generation, status: 'error', message: t('models.saveFailed', { reason: t('models.readbackMismatch') }) })
        return
      }
      setImageFeedback({ generation, status: 'saved', value })
    } catch (error: unknown) {
      if (generation !== requestId.current) return
      const reason = error instanceof Error ? error.message : String(error)
      if (reason === 'catalog-changed') {
        void loadCatalog(true)
        setImageFeedback({ generation: requestId.current, status: 'conflict' })
      } else {
        setImageFeedback({ generation, status: 'error', message: t('models.saveFailed', { reason }) })
      }
    } finally {
      pendingWrite.current = null
    }
  }

  function clearFeedback(): void {
    setFeedback(null)
    setSaveError(null)
  }

  function toggle(id: string): void {
    toggleModel(id)
    clearFeedback()
  }

  function selectAll(): void {
    setEditedSelection(new Set(models.map(model => model.id)))
    clearFeedback()
  }

  function selectNone(): void {
    setEditedSelection(new Set())
    clearFeedback()
  }

  const onSave = useCallback(async (): Promise<void> => {
    if (!canSaveModels || draft === undefined || pendingWrite.current || generation !== requestId.current) return
    setBusy(true)
    setSaveError(null)
    const ids = [...draft]
    try {
      // A matching Loader fallback is not proof that the write landed.
      pendingWrite.current = persistField(DOUBAO_ENABLED_MODELS_FIELD, ids)
      const result = await pendingWrite.current as { enabledModelIds?: unknown } | undefined
      if (generation !== requestId.current) return
      const committed = result?.enabledModelIds
      const landed = Array.isArray(committed) && committed.length === ids.length &&
        ids.every(id => committed.includes(id))
      if (!landed) {
        setSaveError(t('models.saveFailed', { reason: t('models.readbackMismatch') }))
        return
      }
      setEditedSelection(current => current === draft ? undefined : current)
      setFeedback('saved')
    } catch (error: unknown) {
      // A late conflict must not override a new account's forced refresh.
      if (generation !== requestId.current) return
      const reason = (error as Error)?.message ?? 'unknown error'
      if (reason === 'catalog-changed') {
        setFeedback('conflict')
        void loadCatalog(true)
      } else {
        setSaveError(t('models.saveFailed', { reason }))
      }
    } finally {
      pendingWrite.current = null
      setBusy(false)
    }
  }, [canSaveModels, persistField, draft, setBusy, t, loadCatalog, requestId, generation, pendingWrite, setEditedSelection])

  if (!active) return null
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('models.title')}</span>
        <span className="dbq-count">{t('models.enabledCount', { count: enabledCount })}</span>
      </div>
      <div className="dbq-note">{t('models.routingNote')}</div>
      {catalogState === 'settings-failed' ? (
        <div className="dbq-note" role="status">{t('models.settingsFailed')}</div>
      ) : !canWrite && <div className="dbq-note">{t('models.readOnly')}</div>}
      {catalogState === 'failed' && (
        <div className="dbq-note" role="status">{t(catalog ? 'models.stale' : 'models.loadFailed')}</div>
      )}
      {catalog?.ok === true && models.length === 0 && <div className="dbq-note">{t('models.empty')}</div>}

      <div className="dbq-row dbq-image-text-model">
        <div className="dbq-actions">
          <label className="dbq-actions dbq-label">
            {t('models.imageTextModel')}
            <select
              className="dbq-btn"
              aria-description={imageWarning ?? t('models.imageTextNote')}
              aria-invalid={imageWarning !== null}
              aria-busy={imageSaving}
              disabled={!canSetImageModel}
              value={imageId ?? UNKNOWN_IMAGE_MODEL}
              onChange={event => void saveImageModel(event.currentTarget.value)}
            >
              {imageId === undefined
                ? <option disabled value={UNKNOWN_IMAGE_MODEL}>{t('models.imageTextUnknown')}</option>
                : <option value="">{t('models.imageTextDefault')}</option>}
              {missing && <option disabled hidden value={imageId}>{imageId}</option>}
              {textModels.map(model => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
            </select>
          </label>
          <span role="status" className="dbq-note">
            {account === 'pending' && t('cli.logging')}
            {catalogState === 'ready' && account === undefined && t('cli.unknown')}
            {catalogState === 'ready' && account === 'unverified' && t('models.imageTextLoginUnknown', { tab: t('tabs.system') })}
            {catalogState === 'ready' && account === false && t('models.imageTextLogin', { tab: t('tabs.system') })}
            {imageSaving && t('models.saving')}
            {imageModel?.ready && imageStatus?.status === 'saved' && savedImageId === imageStatus.value && <span className="dbq-saved">{t('models.saved')}</span>}
            {imageStatus?.status === 'error' && <span className="dbq-error">{imageStatus.message}</span>}
          </span>
        </div>
        {imageConflict && <span role="status" className="dbq-error">{t('models.imageTextConflict')}</span>}
        {imageModel?.ready === false && <span role="status" className="dbq-error">{t('models.imageTextReadFailed')}</span>}
        <div className="dbq-note">{t('models.imageTextNote')}</div>
        {imageWarning && <span role="status" className="dbq-error">{imageWarning}</span>}
      </div>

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
          {filteredModels.map(model => (
            <ModelOption
              key={model.id}
              t={t}
              model={model}
              checked={draft?.has(model.id) ?? false}
              disabled={!canEditModels}
              onToggle={toggle}
            />
          ))}
        </div>
      )}

      <div className={`dbq-save-bar${dirty ? ' dbq-save-bar-dirty' : ''}`}>
        <div className="dbq-actions">
          <button type="button" className="dbq-btn" onClick={() => {
            if (pendingWrite.current || generation !== requestId.current && catalogState === 'ready') return
            clearFeedback()
            void loadCatalog(true)
          }} disabled={busy || catalogBusy || imageSaving}>
            {catalogBusy ? t('models.refreshing') : t('models.refresh')}
          </button>
          <button type="button" className="dbq-btn" onClick={selectAll} disabled={!canEditModels}>{t('models.selectAll')}</button>
          <button type="button" className="dbq-btn" onClick={selectNone} disabled={!canEditModels}>{t('models.selectNone')}</button>
        </div>
        <div className="dbq-actions">
          {draft?.size === 0 && <span role="status" className="dbq-error">{t('models.selectionRequired')}</span>}
          {dirty && enabledCount > 0 && <span className="dbq-dirty-flag">{t('models.dirty')}</span>}
          {catalogState === 'ready' && enabledCount > 0 && feedback === 'conflict' && (
            <span role="status" className={dirty ? 'dbq-error' : 'dbq-note'}>
              {t(dirty ? 'models.catalogChanged' : 'models.selectionCurrent')}
            </span>
          )}
          {!dirty && feedback === 'saved' && enabledCount > 0 && <span className="dbq-saved">{t('models.saved')}</span>}
          {saveError !== null && <span className="dbq-error">{saveError}</span>}
          <button
            type="button"
            className={`dbq-btn dbq-primary${dirty ? ' dbq-dirty' : ''}`}
            onClick={() => void onSave()}
            disabled={!canSaveModels}
          >
            {busy ? t('models.saving') : t('models.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
