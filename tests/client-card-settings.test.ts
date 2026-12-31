import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DOUBAO_SAVE_PATH } from '../src/client/contract.ts'
import { useCardSettings, type DoubaoCardInjected } from '../src/client/DoubaoCardSettings.ts'
import { setDoubaoComposerPrefs } from '../src/client/DoubaoPointsControl.tsx'

// As in client-system-tab: preserve hook slots and run only changed effects.
const slots: Array<{ deps: unknown[]; value: unknown }> = []
const effects: Array<() => void> = []
const cleanups = new Map<number, () => void>()
let cursor = 0
function memo<T>(create: () => T, deps: unknown[]): T {
  const index = cursor++
  const prev = slots[index]
  if (prev && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]))) {
    return prev.value as T
  }
  const value = create()
  slots[index] = { deps, value }
  return value
}
vi.mock('react', () => ({
  useMemo: memo,
  useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
  useRef: (current: unknown) => memo(() => ({ current }), []),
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
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = cursor
    memo(() => effects.push(() => {
      cleanups.get(index)?.()
      const cleanup = effect()
      if (cleanup) cleanups.set(index, cleanup)
      else cleanups.delete(index)
    }), deps)
  },
}))
vi.mock('../src/client/DoubaoPointsControl.tsx', () => ({ setDoubaoComposerPrefs: vi.fn() }))

function render(scope?: DoubaoCardInjected['settingsScope']) {
  cursor = 0
  const settings = useCardSettings(scope)
  for (const run of effects.splice(0)) run()
  return settings
}

function loader(value: unknown) {
  let notify = () => {}
  return {
    getSnapshot: () => ({ status: 'ready', value, writable: true }),
    subscribe(fn: () => void) { notify = fn; return () => { notify = () => {} } },
    set: vi.fn(),
    change(next: unknown) { value = next; notify() },
  }
}

const request = vi.fn<typeof fetch>()
const reply = (value: unknown) => Response.json({ ok: true, value })
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
const saved = { enabledModelIds: ['saved'] }
beforeEach(() => { vi.stubGlobal('fetch', request.mockReset()) })
afterEach(() => {
  for (const cleanup of cleanups.values()) cleanup()
  cleanups.clear()
  slots.length = effects.length = 0
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('blocks writes until the host GET settles, even with a Loader snapshot', async () => {
  const first = Promise.withResolvers<Response>()
  const scope = loader({ enabledModelIds: ['loader'] })
  request.mockReturnValueOnce(first.promise)
  const pending = render(scope)
  expect(pending.canWrite).toBe(false)
  await expect(pending.persistField('enabledModelIds', ['early'])).rejects.toThrow()
  expect(request.mock.calls).toEqual([[DOUBAO_SAVE_PATH, { method: 'GET' }]])
  first.resolve(reply(saved))
  await flush()
  expect(render(scope)).toMatchObject({ canWrite: true, configured: saved })
})

it('does not let a superseded GET unlock writes while the current read is pending', async () => {
  const scope = loader({})
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  render(scope)
  scope.change({ enabledModelIds: ['loader'] })
  render(scope)
  first.resolve(reply({ enabledModelIds: ['old'] }))
  await flush()
  expect(render(scope).canWrite).toBe(false)
  expect(setDoubaoComposerPrefs).not.toHaveBeenCalled()
  second.resolve(reply(saved))
  await flush()
  expect(render(scope)).toMatchObject({ configured: saved, canWrite: true })
})

it('does not unlock writes for malformed host or Loader snapshots', async () => {
  const scope = loader('invalid')
  request.mockResolvedValueOnce(reply([]))
  render(scope)
  await flush()
  expect(render(scope).canWrite).toBe(false)
  expect(setDoubaoComposerPrefs).not.toHaveBeenCalled()
})

it('requires a fallback after GET failure and still POSTs through the host, not the Loader', async () => {
  const fallback = { enabledModelIds: [] }
  const scope = loader(fallback)
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(reply(saved))
  expect(render().canWrite).toBe(false)
  await flush()
  expect(render().canWrite).toBe(false)
  render(scope)
  await flush()
  const settings = render(scope)
  expect(settings).toMatchObject({ configured: fallback, canWrite: true })
  await expect(settings.persistField('enabledModelIds', ['saved'])).resolves.toEqual(saved)
  expect(request).toHaveBeenLastCalledWith(DOUBAO_SAVE_PATH, expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ 'x-dsh-doubao-write': '1' }),
    body: JSON.stringify({ field: 'enabledModelIds', value: ['saved'] }),
  }))
  expect(scope.set).not.toHaveBeenCalled()
})

it.each(['success', 'failure'])('ignores a late GET %s after a successful save, but accepts a fresh read', async outcome => {
  const scope = loader({})
  const stale = Promise.withResolvers<Response>()
  request.mockResolvedValueOnce(reply({})).mockReturnValueOnce(stale.promise).mockResolvedValueOnce(reply(saved))
  render(scope)
  await flush()
  scope.change({ enabledModelIds: ['loader'] })
  await render(scope).persistField('enabledModelIds', ['saved'])
  stale.resolve(outcome === 'success' ? reply({ enabledModelIds: ['old'] }) : Response.json({}, { status: 503 }))
  await flush()
  expect(render(scope)).toMatchObject({ configured: saved, canWrite: true })
  expect(setDoubaoComposerPrefs).toHaveBeenLastCalledWith(saved)
  request.mockResolvedValueOnce(reply({ autoCheckin: true }))
  scope.change({})
  render(scope)
  await flush()
  expect(render(scope).configured).toEqual({ autoCheckin: true })
})

it('reconciles the file when the first request commits after a concurrent preference change', async () => {
  const first = Promise.withResolvers<Response>()
  const disk = { ...saved, autoCheckin: true }
  request.mockResolvedValueOnce(reply({})).mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(reply({ autoCheckin: true })).mockResolvedValueOnce(reply(disk))
  render()
  await flush()
  const { persistField } = render()
  const pending = persistField('enabledModelIds', ['saved'])
  await persistField('autoCheckin', true)
  first.resolve(reply(disk))
  await pending
  render()
  await flush()
  expect(render().configured).toEqual(disk)
  expect(request).toHaveBeenLastCalledWith(DOUBAO_SAVE_PATH, { method: 'GET' })
})

it.each([true, false])('applies the latest successful write, not the last response (second succeeds: %s)', async success => {
  const first = Promise.withResolvers<Response>()
  const newer = { ...saved, autoCheckin: true }
  request.mockResolvedValueOnce(reply({})).mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(success ? reply(newer) : Response.json({ ok: false, error: 'denied' }, { status: 403 }))
  render()
  await flush()
  const { persistField } = render()
  const older = persistField('enabledModelIds', ['saved'])
  const later = persistField('autoCheckin', true)
  if (success) await expect(later).resolves.toEqual(newer)
  else await expect(later).rejects.toThrow('denied')
  first.resolve(reply(saved))
  await expect(older).resolves.toEqual(saved)
  expect(render().configured).toEqual(success ? newer : saved)
  expect(setDoubaoComposerPrefs).toHaveBeenLastCalledWith(success ? newer : saved)
})
