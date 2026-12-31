import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isValidElement, useState } from 'react'
import { DOUBAO_CATALOG_PATH, DOUBAO_SAVE_PATH } from '../src/client/contract.ts'
import { useCardSettings, type DoubaoCardInjected } from '../src/client/DoubaoCardSettings.ts'
import { setDoubaoCatalogSnapshot } from '../src/client/DoubaoCatalogStore.ts'
import { DoubaoModelsTab, useModelSelection } from '../src/client/DoubaoModelsTab.tsx'
import { setDoubaoComposerPrefs } from '../src/client/DoubaoPointsControl.tsx'
import { en, translator, zh } from '../src/client/locales.ts'

// Same headless hook harness as the card tests. Exercise the real settings and catalog hooks.
const slots: Array<{ deps: unknown[]; value: unknown }> = []
const effects: Array<() => unknown> = []
const cleanups: Array<() => void> = []
let cursor = 0
function memo<T>(create: () => T, deps: unknown[]): T {
  const index = cursor++
  const prev = slots[index]
  if (prev && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]))) return prev.value as T
  const value = create()
  slots[index] = { deps, value }
  return value
}
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useMemo: memo,
  useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
  useRef: (current: unknown) => memo(() => ({ current }), []),
  useEffect: (effect: () => unknown, deps: unknown[]) => memo(() => effects.push(effect), deps),
  useState: (initial: unknown) => {
    const state = memo(() => {
      const slot = {
        value: initial,
        set(next: unknown) { slot.value = typeof next === 'function' ? next(slot.value) : next },
      }
      return slot
    }, [])
    return [state.value, state.set]
  },
}))
vi.mock('../src/client/DoubaoPointsControl.tsx', () => ({ setDoubaoComposerPrefs: vi.fn() }))

const request = vi.fn<typeof fetch>()
const saved = (value: unknown) => Response.json({ ok: true, value })
const catalog = (...ids: string[]) => Response.json({
  ok: true, error: null,
  models: ids.map(id => ({
    id, name: id === '0' ? 'Auto' : `Model ${id}`, supportsImage: true, rate: null, badge: null, reasoningLevels: [],
  })),
})
const conflict = () => Response.json({ ok: false, error: 'catalog-changed' }, { status: 409 })
function writes() {
  return request.mock.calls.filter(([url, init]) => url === DOUBAO_SAVE_PATH && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)))
}
let scope: DoubaoCardInjected['settingsScope']
function useLoader(value: unknown) {
  let notify = () => {}
  scope = {
    getSnapshot: () => ({ status: 'ready', value, writable: true }),
    subscribe(listener) { notify = listener; return () => { notify = () => {} } },
    set: vi.fn(),
  }
  return (next: unknown) => { value = next; notify() }
}
let t = translator(zh)
let login: 'unknown' | 'failed' | 'unavailable' | 'signed-out' | 'busy' | 'pending' | 'signed-in'
beforeEach(() => {
  scope = undefined
  vi.mocked(setDoubaoComposerPrefs).mockClear()
  login = 'signed-in'
  t = translator(zh)
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  effects.length = slots.length = 0
  setDoubaoCatalogSnapshot(undefined)
  vi.unstubAllGlobals()
})

interface Props {
  children?: unknown
  type?: string
  role?: string
  value?: string
  disabled?: boolean
  checked?: boolean
  onClick?: () => void
  onChange?: (event: { currentTarget: { value: string } }) => void
}
function render() {
  cursor = 0
  const [busy, setBusy] = useState(false)
  const settings = useCardSettings(scope)
  const selection = useModelSelection(settings, {
    busy: login === 'busy', error: login === 'failed' ? 'HTTP 503' : null, request: async () => {},
    view: login === 'unknown' ? undefined : {
      ok: login !== 'unavailable', loggedIn: login === 'signed-in' || login === 'failed', loginPending: login === 'pending',
      version: null, detail: null, qrDataUrl: null,
    },
  })
  const nodes: Array<{ tag: string; props: Props; text: string }> = []
  function visit(node: unknown): string {
    if (Array.isArray(node)) return node.map(visit).join('')
    if (!isValidElement<Props>(node)) return typeof node === 'string' ? node : ''
    if (typeof node.type === 'function') return visit((node.type as (props: Props) => unknown)(node.props))
    const text = visit(node.props.children)
    if (typeof node.type === 'string') nodes.push({ tag: node.type, props: node.props, text })
    return text
  }
  const text = visit(DoubaoModelsTab({ active: true, t, settings, selection, busy, setBusy }))
  const select = nodes.find(node => node.tag === 'select')!.props
  const options = nodes.filter(node => node.tag === 'option')
  const boxes = nodes.filter(node => node.props.type === 'checkbox').map(node => node.props)
  const button = (name: string) => nodes.find(node => node.tag === 'button' && node.text === name)!.props
  return {
    settings, text, nodes, select, options, boxes, button,
    choices: options.filter(node => !node.props.disabled).map(node => node.props.value),
    status: nodes.filter(node => node.props.role === 'status').map(node => node.text),
    choose: (value: string) => select.onChange!({ currentTarget: { value } }),
  }
}
async function settle() {
  render()
  for (const effect of effects.splice(0)) {
    const cleanup = effect()
    if (typeof cleanup === 'function') cleanups.push(cleanup as () => void)
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  return render()
}
function open(value: unknown = {}) {
  request.mockResolvedValueOnce(saved(value)).mockResolvedValueOnce(catalog('0', 'text', 'image-gen'))
  return settle()
}

it.each([['zh', zh], ['en', en]] as const)('offers an accessible, independent full catalog and explicit default (%s)', async (_, table) => {
  t = translator(table)
  const initial = await open({ enabledModelIds: ['image-gen'] })
  expect(initial.select).toMatchObject({ value: '', disabled: false, 'aria-description': t('models.imageTextNote') })
  expect(initial.nodes.some(n => n.tag === 'label' && n.text.includes(t('models.imageTextModel')))).toBe(true)
  expect(initial.options[0]?.text).toBe(t('models.imageTextDefault'))
  for (const term of ['image-gen', 'Auto', 'CLI', 'doubao_generate_image', 'design', 'Seedream']) {
    expect(t('models.imageTextNote')).toContain(term)
  }
  initial.button(t('models.selectNone')).onClick!()
  initial.button(t('models.vendorImage')).onClick!()
  const filtered = render()
  expect(filtered.boxes).toHaveLength(1)
  expect(filtered.choices).toEqual(['', '0', 'text'])
  for (const invalid of ['', 'image-gen', 'unknown']) filtered.choose(invalid)
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce(saved({ enabledModelIds: ['image-gen'], imageTextModelId: '0' }))
  filtered.choose('0')
  expect(writes()).toEqual([{ field: 'imageTextModelId', value: '0' }])
  const changed = await settle()
  expect(changed.select.value).toBe('0')
  expect(changed.status).toContain(t('models.saved'))
  expect(changed.status).toContain(t('models.selectionRequired'))
  expect(changed.boxes[0]?.checked).toBe(false)
  request.mockResolvedValueOnce(saved({ imageTextModelId: '' }))
  changed.choose('')
  expect((await settle()).select.value).toBe('')
  expect(writes().at(-1)).toEqual({ field: 'imageTextModelId', value: '' })
})

it.each([['zh', zh], ['en', en]] as const)('never treats a pending or failed GET as a Loader pin or default (%s)', async (_, table) => {
  t = translator(table)
  useLoader({ imageTextModelId: 'text', enabledModelIds: ['0'] })
  const read = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(read.promise).mockResolvedValueOnce(catalog('0', 'text'))
  const pending = await settle()
  expect(pending.select.disabled).toBe(true)
  expect(pending.select.value).not.toBe('')
  expect(pending.options.find(option => option.props.value === pending.select.value)?.text).toBe(t('models.imageTextUnknown'))
  expect(pending.text).not.toContain(t('models.imageTextDefault'))
  expect(pending.status).not.toContain(t('models.imageTextReadFailed'))
  read.resolve(Response.json({}, { status: 503 }))
  const failed = await settle()
  expect(failed.select).toMatchObject({ disabled: true, value: pending.select.value })
  expect(failed.status).toContain(t('models.imageTextReadFailed'))
  failed.choose('0')
  await expect(failed.settings.persistField('imageTextModelId', '0')).rejects.toThrow()
  expect(writes()).toEqual([])

  // The checklist still uses the Loader fallback and can save through the host.
  expect(failed.boxes.map(box => box.checked)).toEqual([true, false])
  expect(failed.boxes[1]?.disabled).toBe(false)
  failed.button(t('models.selectAll')).onClick!()
  request.mockResolvedValueOnce(saved({ enabledModelIds: ['0', 'text'], imageTextModelId: '0' }))
  render().button(t('models.save')).onClick!()
  const savedList = await settle()
  expect(writes()).toEqual([{ field: 'enabledModelIds', value: ['0', 'text'] }])
  expect(savedList.select).toMatchObject({ disabled: true, value: pending.select.value })

  // The host includes any effective Loader pin; an empty GET is authoritative.
  request.mockResolvedValueOnce(catalog('text')).mockResolvedValueOnce(saved({}))
  savedList.button(t('models.refresh')).onClick!()
  const recovered = await settle()
  expect(recovered.select).toMatchObject({ disabled: false, value: '' })
  expect(recovered.options[0]?.text).toBe(t('models.imageTextDefault'))
  expect(recovered.status).not.toContain(t('models.imageTextReadFailed'))
})

it('follows explicit cross-window pins in other saves without treating partial snapshots as resets', async () => {
  const initial = await open({})
  const saveOther = async (autoCheckin: boolean, snapshot: object) => {
    request.mockResolvedValueOnce(saved({ autoCheckin, ...snapshot }))
    await render().settings.persistField('autoCheckin', autoCheckin)
    return render().select
  }
  expect(initial.select.value).toBe('')
  expect(await saveOther(true, { imageTextModelId: 'text' })).toMatchObject({ value: 'text', disabled: false })
  expect(await saveOther(false, {})).toMatchObject({ value: 'text', disabled: false })
  expect(await saveOther(true, { imageTextModelId: null })).toMatchObject({ value: 'text', disabled: false })
  expect(await saveOther(false, { imageTextModelId: '' })).toMatchObject({ value: '', disabled: false })
})

it('keeps the last confirmed image write across a failed Loader-triggered GET until a new GET succeeds', async () => {
  const changeLoader = useLoader({})
  const initial = await open({ imageTextModelId: '0' })
  request.mockResolvedValueOnce(saved({ imageTextModelId: 'text' }))
  initial.choose('text')
  expect((await settle()).select.value).toBe('text')
  request.mockRejectedValueOnce(new Error('offline'))
  changeLoader({ imageTextModelId: '0', enabledModelIds: ['0'] })
  const failed = await settle()
  expect(failed.settings.canWrite).toBe(true)
  expect(failed.settings.configured).toEqual({ imageTextModelId: '0', enabledModelIds: ['0'] })
  expect(failed.select).toMatchObject({ disabled: true, value: 'text' })
  expect(failed.status).toContain(t('models.imageTextReadFailed'))
  expect(failed.status).not.toContain(t('models.saved'))
  failed.choose('')
  request.mockResolvedValueOnce(saved({ autoCheckin: true, imageTextModelId: '0' }))
  await failed.settings.persistField('autoCheckin', true)
  expect(render().select).toMatchObject({ disabled: true, value: '0' })
  const read = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(read.promise)
  changeLoader({})
  expect((await settle()).select).toMatchObject({ disabled: true, value: '0' })
  read.resolve(saved({ imageTextModelId: '0' }))
  const recovered = await settle()
  expect(recovered.select).toMatchObject({ disabled: false, value: '0' })
  expect(recovered.status).not.toContain(t('models.imageTextReadFailed'))
  expect(writes()).toEqual([{ field: 'imageTextModelId', value: 'text' }, { field: 'autoCheckin', value: true }])
})

it('does not display an invalid host pin as the default', async () => {
  const view = await open({ imageTextModelId: null })
  expect(view.select.disabled).toBe(true)
  expect(view.text).not.toContain(t('models.imageTextDefault'))
  expect(view.status).toContain(t('models.imageTextReadFailed'))
})

it('serializes saves and refreshes, but keeps the picker draft editable and separate', async () => {
  const initial = await open({ enabledModelIds: ['0'] })
  initial.boxes[1]!.onChange!({ currentTarget: { value: '' } })
  const dirty = render()
  const write = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(write.promise)
  dirty.choose('text')
  dirty.choose('0')
  dirty.button(t('models.save')).onClick!()
  dirty.button(t('models.refresh')).onClick!()
  const pending = render()
  expect(pending.select).toMatchObject({ disabled: true, value: 'text', 'aria-busy': true })
  expect(pending.button(t('models.save')).disabled).toBe(true)
  expect(pending.button(t('models.refresh')).disabled).toBe(true)
  expect(pending.boxes[0]?.disabled).toBe(false)
  pending.boxes[0]!.onChange!({ currentTarget: { value: '' } })
  write.resolve(saved({ enabledModelIds: ['0'], imageTextModelId: 'text' }))
  const done = await settle()
  expect(request).toHaveBeenCalledTimes(3)
  expect(done.boxes.map(box => box.checked)).toEqual([false, true, false])
  expect(done.button(t('models.save')).disabled).toBe(false)
  request.mockResolvedValueOnce(saved({ enabledModelIds: ['text'], imageTextModelId: 'text' }))
  done.button(t('models.save')).onClick!()
  expect(render().select.disabled).toBe(true)
  done.choose('0')
  expect((await settle()).select.value).toBe('text')
  expect(writes()).toEqual([{ field: 'imageTextModelId', value: 'text' }, { field: 'enabledModelIds', value: ['text'] }])
})

it.each(['retired', 'image-gen'])('shows the stored but unavailable ID %s until the user explicitly resets it', async id => {
  const view = await open({ imageTextModelId: id })
  const warning = t('models.imageTextMissing', { id })
  expect(view.select).toMatchObject({ value: id, 'aria-invalid': true, 'aria-description': warning })
  expect(view.status).toContain(warning)
  expect(view.choices).toEqual(['', '0', 'text'])
  request.mockResolvedValueOnce(catalog('image-gen')).mockResolvedValueOnce(saved({ imageTextModelId: id }))
  view.button(t('models.refresh')).onClick!()
  expect(render().select.disabled).toBe(true)
  const empty = await settle()
  expect(empty.choices).toEqual([''])
  expect(empty.status).toContain(warning)
  expect(writes()).toEqual([])
  request.mockResolvedValueOnce(saved({ imageTextModelId: '' }))
  empty.choose('')
  expect((await settle()).status).not.toContain(warning)
  expect(writes()).toEqual([{ field: 'imageTextModelId', value: '' }])
})

it.each(['mismatch', 'missing reset', 'rejected'])('does not claim success on %s', async outcome => {
  const previous = { imageTextModelId: '0', enabledModelIds: ['0'] }
  const view = await open(previous)
  request.mockResolvedValueOnce(outcome === 'rejected' ? Response.json({ error: 'denied' }, { status: 403 })
    : saved(outcome === 'mismatch' ? { imageTextModelId: 'wrong', enabledModelIds: ['text'] } : {}))
  view.choose(outcome === 'missing reset' ? '' : 'text')
  const failed = await settle()
  const reason = outcome === 'rejected' ? 'denied' : t('models.readbackMismatch')
  expect(failed.status).toContain(t('models.saveFailed', { reason }))
  expect(failed.status).not.toContain(t('models.saved'))
  expect(failed.select).toMatchObject({ disabled: false, value: '0' })
  expect(failed.settings.configured).toEqual(previous)
  expect(failed.boxes.map(box => box.checked)).toEqual([true, false, false])
  expect(setDoubaoComposerPrefs).toHaveBeenCalledTimes(1)
  expect(setDoubaoComposerPrefs).toHaveBeenLastCalledWith(previous)
  expect(request).toHaveBeenCalledTimes(3)
})

it('refreshes both snapshots on conflict, without replaying a write or losing surviving edits', async () => {
  const view = await open({ enabledModelIds: ['text'] })
  view.button(t('models.selectAll')).onClick!()
  const refresh = Promise.withResolvers<Response>()
  request.mockResolvedValueOnce(conflict()).mockReturnValueOnce(refresh.promise)
    .mockResolvedValueOnce(saved({ imageTextModelId: 'new', enabledModelIds: ['new'] }))
  view.choose('text')
  expect((await settle()).select.disabled).toBe(true)
  expect(request).toHaveBeenLastCalledWith(DOUBAO_CATALOG_PATH, expect.objectContaining({ method: 'POST' }))
  refresh.resolve(catalog('0', 'new', 'image-gen'))
  const fresh = await settle()
  expect(request).toHaveBeenLastCalledWith(DOUBAO_SAVE_PATH, { method: 'GET' })
  expect(fresh.status).toContain(t('models.imageTextConflict'))
  expect(fresh.select).toMatchObject({ value: 'new', disabled: false })
  expect(fresh.choices).toEqual(['', '0', 'new'])
  expect(fresh.boxes.map(box => box.checked)).toEqual([true, false, true])
  view.choose('text') // stale handler from before the refresh
  expect(writes()).toEqual([{ field: 'imageTextModelId', value: 'text' }])
})

it.each(['catalog', 'settings'])('reports the unsaved image model when a 409 is followed by a failed %s refresh', async resource => {
  const view = await open({ imageTextModelId: '0' })
  request.mockResolvedValueOnce(conflict())
  if (resource === 'settings') request.mockResolvedValueOnce(catalog('0', 'text'))
  request.mockResolvedValueOnce(Response.json({}, { status: 503 }))
  view.choose('text')
  const failed = await settle()
  expect(failed.select).toMatchObject({ value: '0', disabled: true })
  expect(failed.status).toContain(t('models.imageTextConflict'))
  expect(failed.status).toContain(t(resource === 'settings' ? 'models.settingsFailed' : 'models.stale'))
  expect(failed.status).not.toContain(t('models.saved'))
  failed.choose('')
  request.mockResolvedValueOnce(catalog('0', 'text')).mockResolvedValueOnce(saved({}))
  failed.button(t('models.refresh')).onClick!()
  const recovered = await settle()
  expect(recovered.select).toMatchObject({ value: '', disabled: false })
  expect(recovered.status).not.toContain(t('models.imageTextConflict'))
  expect(writes()).toEqual([{ field: 'imageTextModelId', value: 'text' }])
})

it.each(['catalog', 'settings'])('locks stale options after a failed %s refresh and recovers on retry', async resource => {
  const view = await open({ imageTextModelId: '0' })
  if (resource === 'settings') request.mockResolvedValueOnce(catalog('0', 'new'))
  request.mockResolvedValueOnce(Response.json({}, { status: 503 }))
  view.button(t('models.refresh')).onClick!()
  view.choose('text')
  const failed = await settle()
  expect(failed.status).toContain(t(resource === 'settings' ? 'models.settingsFailed' : 'models.stale'))
  expect(failed.select).toMatchObject({ disabled: true, value: '0' })
  failed.choose('')
  request.mockResolvedValueOnce(catalog('new')).mockResolvedValueOnce(saved({ imageTextModelId: 'new' }))
  failed.button(t('models.refresh')).onClick!()
  expect((await settle()).select).toMatchObject({ disabled: false, value: 'new' })
  expect(writes()).toEqual([])
})

it.each(['unknown', 'failed', 'unavailable', 'signed-out'] as const)('distinguishes %s CLI status before enabling model changes', async state => {
  login = state
  const view = await open({ imageTextModelId: 'text' })
  expect(view.select).toMatchObject({ disabled: true, value: 'text' })
  const key = state === 'unknown' ? 'cli.unknown' : state === 'signed-out' ? 'models.imageTextLogin' : 'models.imageTextLoginUnknown'
  expect(view.status).toContain(t(key, { tab: t('tabs.system') }))
  if (state !== 'signed-out') expect(view.text).not.toContain(t('models.imageTextLogin', { tab: t('tabs.system') }))
  view.choose('0')
  expect(writes()).toEqual([])
})

it('waits for writable settings and CLI login before accepting a choice', async () => {
  login = 'unknown'
  const read = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(read.promise).mockResolvedValueOnce(catalog('text'))
  expect((await settle()).select.disabled).toBe(true)
  read.resolve(Response.json({}, { status: 503 }))
  login = 'signed-in'
  const readOnly = await settle()
  expect(readOnly.select.disabled).toBe(true)
  expect(readOnly.text).toContain(t('models.readOnly'))
  login = 'signed-out'
  request.mockResolvedValueOnce(catalog('text')).mockResolvedValueOnce(saved({}))
  const signedOut = await settle()
  expect(signedOut.select.disabled).toBe(true)
  signedOut.choose('text')
  expect(writes()).toEqual([])
})

it.each(['success', 'conflict'])('ignores late %s from before login and uses the new disk baseline', async outcome => {
  const view = await open()
  const old = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(old.promise)
  view.choose('text')
  login = 'busy'
  expect((await settle()).select.disabled).toBe(true)
  login = 'pending'
  expect((await settle()).select.disabled).toBe(true)
  expect(request).toHaveBeenCalledTimes(3)
  login = 'signed-in'
  request.mockResolvedValueOnce(catalog('new')).mockResolvedValueOnce(saved({ imageTextModelId: 'new' }))
  expect((await settle()).select.disabled).toBe(true)
  old.resolve(outcome === 'success' ? saved({ imageTextModelId: 'text' }) : conflict())
  const fresh = await settle()
  expect(fresh.select).toMatchObject({ value: 'new', disabled: false })
  expect(fresh.status).not.toContain(t('models.imageTextConflict'))
  expect(fresh.status).not.toContain(t('models.saved'))
  expect(request).toHaveBeenCalledTimes(5)
  expect(writes()).toHaveLength(1)
})
