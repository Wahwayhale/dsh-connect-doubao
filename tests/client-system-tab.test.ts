import { afterEach, expect, it, vi } from 'vitest'
import { isValidElement } from 'react'
import {
  DOUBAO_ACP_POOL_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_CLI_PATH,
  DOUBAO_CLOUD_SESSIONS_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_SYSTEM_PATH,
} from '../src/client/contract.ts'
import { observeCliLogin } from '../src/client/DoubaoCliAccount.ts'
import { DoubaoQuotaCard, type DoubaoCardProps } from '../src/client/DoubaoQuotaCard.tsx'
import { en, translator, zh } from '../src/client/locales.ts'

// The card and its tabs share a render pass. Keep stable setters and run only changed effects.
const slots: Array<{ deps: unknown[]; value: unknown }> = []
const effects: Array<() => unknown> = []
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
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useMemo: memo,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
  useRef: (current: unknown) => memo(() => ({ current }), []),
  useEffect: (effect: () => unknown, deps: unknown[]) => {
    const index = cursor
    memo(() => effects.push(() => {
      cleanups.get(index)?.()
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.set(index, cleanup as () => void)
      else cleanups.delete(index)
    }), deps)
  },
  useState: (initial: unknown) => {
    const state = memo(() => {
      const slot = {
        value: typeof initial === 'function' ? initial() : initial,
        set(next: unknown) {
          slot.value = typeof next === 'function' ? next(slot.value) : next
        },
      }
      return slot
    }, [])
    return [state.value, state.set]
  },
}))
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

interface ControlProps {
  children?: unknown
  type?: string
  name?: string
  checked?: boolean
  disabled?: boolean
  value?: string
  onClick?: () => void
  onChange?: (event: { currentTarget: { value: string } | { checked: boolean } }) => void
}

const t = translator(zh)
function render(props: DoubaoCardProps = {}) {
  cursor = 0
  const buttons = new Map<string, () => void>()
  const inputs: ControlProps[] = []
  function visit(node: unknown): string {
    if (Array.isArray(node)) return node.map(visit).join('')
    if (!isValidElement<ControlProps>(node)) {
      return typeof node === 'string' || typeof node === 'number' ? String(node) : ''
    }
    if (typeof node.type === 'function') return visit((node.type as (props: unknown) => unknown)(node.props))
    const text = visit(node.props.children)
    if (node.type === 'button' && !node.props.disabled && node.props.onClick) buttons.set(text, node.props.onClick)
    if (node.type === 'input') inputs.push(node.props)
    return text
  }
  const text = visit(DoubaoQuotaCard({ t, ...props }))
  slots.length = cursor
  return {
    text, buttons, rename: inputs.find(input => input.type === 'text'), click: (label: string) => buttons.get(label)!(),
    syncDelete: inputs.find(input => input.name === 'syncDeleteCloudSessions'),
    autoService: inputs.find(input => input.name === 'autoStartCliService'),
  }
}

async function settle(props: DoubaoCardProps = {}) {
  render(props)
  for (const effect of effects.splice(0)) effect()
  await new Promise<void>(resolve => setImmediate(resolve))
  return render(props)
}

afterEach(() => {
  for (const cleanup of cleanups.values()) cleanup()
  cleanups.clear()
  effects.length = slots.length = 0
  observeCliLogin(false)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps a signed-in header and the ops panel consistent while refreshing, even after a late GET', async () => {
  const refresh = Promise.withResolvers<Response>()
  let reads = 0
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === DOUBAO_SAVE_PATH) return Response.json({ ok: true, value: {} })
    if (url !== DOUBAO_CLI_PATH) return Response.json({}, { status: 503 })
    if (init?.method === 'POST') return Response.json({ loggedIn: false, loginPending: true, stage: 'preparing' })
    if (++reads === 1) return Response.json({ loggedIn: true, loginPending: false })
    return refresh.promise
  })
  const overview = await settle()
  expect(overview.text).toContain(t('cli.loggedIn'))
  overview.click(t('tabs.system'))
  const opening = await settle()
  expect(reads).toBe(2)
  expect(opening.text).not.toContain(t('cli.signedOut'))
  expect(opening.buttons.has(t('cli.login'))).toBe(false)
  opening.click(t('cli.relogin'))
  expect((await settle()).text).toContain(t('cli.stagePreparing'))
  refresh.resolve(Response.json({ loggedIn: true, loginPending: false }))
  const pending = await settle()
  expect(pending.text).toContain(t('cli.logging'))
  expect(pending.text).not.toContain(t('cli.loggedIn'))
  expect(pending.text).not.toContain(t('cli.signedOut'))
  expect(pending.buttons.has(t('cli.cancelLogin'))).toBe(true)
})

it.each([false, true])('waits for the new account catalog across tabs (late save conflict: %s)', async conflict => {
  const previousSave = Promise.withResolvers<Response>()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const refreshed = Promise.withResolvers<Response>()
  const catalog = (id: string) => Response.json({ ok: true, error: null, models: [
    { id, name: id, rate: null, badge: null, reasoningLevels: [] },
  ] })
  const saves: unknown[] = []
  let refreshes = 0
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const post = init?.method === 'POST'
    if (url === DOUBAO_SAVE_PATH) {
      if (post && conflict && !saves.length && String(init.body).includes('old-model')) return previousSave.promise
      if (post) saves.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true, value: post ? { enabledModelIds: ['new-model'] } : {} })
    }
    if (url === DOUBAO_CLI_PATH) return Response.json({ loggedIn: !post, loginPending: post })
    if (url === DOUBAO_CATALOG_PATH) {
      if (!post) return catalog('old-model')
      refreshes++
      return refreshed.promise
    }
    return Response.json({}, { status: 503 })
  })
  const overview = await settle()
  overview.click(t('tabs.models') + '1')
  const models = await settle()
  models.click(t('models.selectAll'))
  const edited = await settle()
  expect(edited.buttons.has(t('models.save'))).toBe(true)
  if (conflict) edited.click(t('models.save'))
  edited.click(t('tabs.system'))
  ;(await settle()).click(t('cli.relogin'))
  ;(await settle()).click(t('tabs.models') + '1')
  const scanning = await settle()
  expect(scanning.buttons.has(t('models.save'))).toBe(false)
  expect(refreshes).toBe(0)
  await vi.advanceTimersByTimeAsync(2_000)
  const waiting = await settle()
  expect(refreshes).toBe(1)
  expect(waiting.buttons.has(t('models.save'))).toBe(false)
  if (conflict) {
    previousSave.resolve(Response.json({ ok: false, error: 'catalog-changed' }, { status: 409 }))
    await settle()
    expect(refreshes).toBe(1)
  }
  refreshed.resolve(catalog('new-model'))
  const ready = await settle()
  expect(ready.text).toContain('new-model')
  expect(ready.text).not.toContain('old-model')
  expect(ready.buttons.has(t('models.save'))).toBe(false)
  ready.click(t('models.selectAll'))
  ;(await settle()).click(t('models.save'))
  expect(saves).toEqual([{ field: 'enabledModelIds', value: ['new-model'] }])
})

it('does not offer sign-in before CLI status is known and lets the user retry a failed read', async () => {
  const first = Promise.withResolvers<Response>()
  let reads = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === DOUBAO_SAVE_PATH) return Response.json({ ok: true, value: {} })
    if (url !== DOUBAO_CLI_PATH) return Response.json({}, { status: 503 })
    if (++reads === 1) return first.promise
    return Response.json({ loggedIn: false, loginPending: false })
  })
  const overview = await settle()
  overview.click(t('tabs.system'))
  const opening = await settle()
  expect(opening.text).toContain(t('cli.unknown'))
  expect(opening.text).not.toContain(t('cli.signedOut'))
  expect(opening.buttons.has(t('cli.login'))).toBe(false)
  expect(reads).toBe(1)
  first.resolve(Response.json({}, { status: 503 }))
  const failed = await settle()
  expect(failed.text).toContain('HTTP 503')
  expect(failed.text).not.toContain(t('cli.signedOut'))
  expect(failed.buttons.has(t('cli.login'))).toBe(false)
  failed.click(t('cli.refresh'))
  const signedOut = await settle()
  expect(signedOut.text).toContain(t('cli.signedOut'))
  expect(signedOut.buttons.has(t('cli.login'))).toBe(true)
})

it.each(['zh', 'en'])('saves cloud deletion only through settings and waits for confirmation (%s)', async language => {
  const tr = translator(language === 'zh' ? zh : en)
  const props = { t: tr }
  const first = Promise.withResolvers<Response>()
  const posts: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push([url, JSON.parse(String(init.body))])
      if (posts.length === 1) return first.promise
      return Response.json({ ok: true, value: { syncDeleteCloudSessions: false } })
    }
    if (url === DOUBAO_SAVE_PATH) return Response.json({ ok: true, value: {} })
    return Response.json({}, { status: 503 })
  })
  const overview = await settle(props)
  expect(overview.syncDelete).toBeUndefined()
  overview.click(tr('tabs.system'))
  const view = await settle(props)
  expect(view.text).toContain(tr('sessions.syncDelete'))
  expect(view.text).toContain(tr('sessions.syncDeleteNote'))
  expect(view.text).toContain(tr('sessions.syncDeleteWarning'))
  expect(view.syncDelete).toMatchObject({ type: 'checkbox', checked: false, disabled: false })
  view.syncDelete!.onChange!({ currentTarget: { checked: true } })
  expect(render(props).syncDelete).toMatchObject({ checked: false, disabled: true })
  first.resolve(Response.json({ ok: true, value: { syncDeleteCloudSessions: true } }))
  const enabled = await settle(props)
  expect(enabled.syncDelete).toMatchObject({ checked: true, disabled: false })
  enabled.syncDelete!.onChange!({ currentTarget: { checked: false } })
  expect((await settle(props)).syncDelete).toMatchObject({ checked: false, disabled: false })
  expect(posts).toEqual([true, false].map(value => [DOUBAO_SAVE_PATH, { field: 'syncDeleteCloudSessions', value }]))
})

it.each(['missing', 'malformed', 'denied'])('never shows an unconfirmed cloud deletion opt-out (%s)', async outcome => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url !== DOUBAO_SAVE_PATH) return Response.json({}, { status: 503 })
    if (init?.method !== 'POST') return Response.json({ ok: true, value: { syncDeleteCloudSessions: true } })
    if (outcome === 'denied') return Response.json({ ok: false }, { status: 403 })
    return Response.json({ ok: true, value: outcome === 'missing' ? {} : { syncDeleteCloudSessions: 'false' } })
  })
  const overview = await settle()
  overview.click(t('tabs.system'))
  const view = await settle()
  view.syncDelete!.onChange!({ currentTarget: { checked: false } })
  const failed = await settle()
  expect(failed.syncDelete).toMatchObject({ checked: true, disabled: false })
  expect(failed.text).toContain(t('sessions.syncDeleteFailed'))
})

it.each([undefined, false])('honors a read-only scope and only inherits an absent cloud setting (%s)', async stored => {
  const props = {
    settingsScope: {
      getSnapshot: () => ({ status: 'ready', value: { syncDeleteCloudSessions: true }, writable: false }),
      subscribe: () => () => {},
      set: vi.fn(),
    },
  }
  const request = vi.fn(async (url: string, _init?: RequestInit) => url === DOUBAO_SAVE_PATH
    ? Response.json({ ok: true, value: { syncDeleteCloudSessions: stored } })
    : Response.json({}, { status: 503 }))
  vi.stubGlobal('fetch', request)
  const overview = await settle(props)
  overview.click(t('tabs.system'))
  const view = await settle(props)
  expect(view.syncDelete).toMatchObject({ checked: stored ?? true, disabled: true })
  expect(view.text).toContain(t('sessions.syncDeleteReadOnly'))
  view.syncDelete!.onChange!({ currentTarget: { checked: stored === false } })
  expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  expect(props.settingsScope.set).not.toHaveBeenCalled()
})

it('loads ops only on first visit, retains rename drafts and shares CLI and pool updates with the header', async () => {
  const list = `${DOUBAO_CLOUD_SESSIONS_PATH}?limit=15`
  let loggedIn = false
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === DOUBAO_SAVE_PATH) return Response.json({ ok: true, value: {} })
    if (url === DOUBAO_CLI_PATH) return Response.json({ loggedIn, loginPending: false })
    if (url === DOUBAO_ACP_POOL_PATH) {
      return Response.json({ activeCount: init?.method === 'POST' ? 0 : 1, maxSessions: 3, sessions: [] })
    }
    if (url === list) return Response.json({ ok: true, sessions: [{ sessionId: 's1', title: 'Draft' }] })
    if (url === DOUBAO_SYSTEM_PATH) return Response.json({ running: true, summary: 'Service online' })
    return Response.json({}, { status: 503 })
  })
  vi.stubGlobal('fetch', request)
  const reads = (path: string) => request.mock.calls.filter(([url, init]) => url === path && init?.method === 'GET')
  const overview = await settle()
  expect(overview.text).toContain(t('cli.signedOut'))
  expect(overview.text).toContain(t('hero.acpPool', { active: 1, max: 3 }))
  expect(reads(list)).toHaveLength(0)
  expect(reads(DOUBAO_SYSTEM_PATH)).toHaveLength(0)
  expect(reads(DOUBAO_CLI_PATH)).toHaveLength(1)

  loggedIn = true
  overview.click(t('tabs.system'))
  const system = await settle()
  expect(system.text).toContain('Service online')
  expect(reads(DOUBAO_CLI_PATH)).toHaveLength(2)
  system.click(t('sessions.rename'))
  system.click(t('system.poolResetIdle'))
  const edited = await settle()
  expect(edited.rename?.value).toBe('Draft')
  edited.rename!.onChange!({ currentTarget: { value: 'Unsaved edit' } })
  expect(request).toHaveBeenCalledWith(DOUBAO_ACP_POOL_PATH, expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ 'x-dsh-doubao-write': '1' }),
    body: JSON.stringify({ action: 'reset', force: false }),
  }))

  edited.click(t('tabs.overview'))
  const back = await settle()
  expect(back.text).toContain(t('cli.loggedIn'))
  expect(back.text).toContain(t('hero.acpPool', { active: 0, max: 3 }))
  expect(back.text).not.toContain('Service online')
  back.click(t('tabs.system'))
  expect((await settle()).rename?.value).toBe('Unsaved edit')
  expect(reads(list)).toHaveLength(1)
  expect(reads(DOUBAO_SYSTEM_PATH)).toHaveLength(1)
  expect(reads(DOUBAO_ACP_POOL_PATH)).toHaveLength(1)
})

it('clears private rows, drafts, paging and a late export when relogin starts, then loads only the new account', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const exporting = Promise.withResolvers<Response>()
  let exportSignal: AbortSignal | null | undefined
  let generation = 10
  const listReads: number[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === DOUBAO_SAVE_PATH) return Response.json({ ok: true, value: {} })
    if (url === DOUBAO_CLI_PATH) {
      const starting = init?.method === 'POST'
      if (starting) generation++
      return Response.json({ loggedIn: !starting, loginPending: starting, loginGeneration: generation })
    }
    if (url === DOUBAO_CLOUD_SESSIONS_PATH && init?.method === 'POST') {
      exportSignal = init.signal
      return exporting.promise
    }
    if (url === DOUBAO_CLOUD_SESSIONS_PATH + '?limit=15') {
      listReads.push(generation)
      return Response.json({ ok: true, sessions: generation === 10 ? [
        { sessionId: 'same', title: 'Private A' }, { sessionId: 'other', title: 'Private export' },
      ] : [{ sessionId: 'other', title: 'Account B' }], hasMore: generation === 10, nextCursor: 'private' })
    }
    return new Response(null, { status: 503 })
  })
  const overview = await settle()
  overview.click(t('tabs.system'))
  const first = await settle()
  expect(first.text).toContain('Private A')
  expect(first.buttons.has(t('sessions.loadMore'))).toBe(true)
  first.click(t('sessions.rename'))
  ;(await settle()).rename!.onChange!({ currentTarget: { value: 'Draft A' } })
  const editing = await settle()
  editing.click(t('sessions.importDigest'))
  editing.click(t('cli.relogin'))
  expect(exportSignal?.aborted).toBe(true)
  const scanning = await settle()
  expect(scanning.text).not.toContain('Private A')
  expect(scanning.rename).toBeUndefined()
  expect(scanning.buttons.has(t('sessions.loadMore'))).toBe(false)
  expect(listReads).toEqual([10])
  await settle() // Commit the polling effect installed by the pending POST response.
  await vi.advanceTimersByTimeAsync(2000)
  const next = await settle()
  expect(next.text).toContain('Account B')
  expect(next.rename).toBeUndefined()
  expect(listReads).toEqual([10, 11])
  exporting.resolve(Response.json({ ok: true, markdown: 'Private digest' }))
  const final = await settle()
  expect(writeText).not.toHaveBeenCalled()
  expect(final.buttons.has(t('sessions.importDigest'))).toBe(true)
  expect(final.text).not.toContain(t('sessions.exportFailed'))
})

it('defaults autoStartCliService to checked on the system tab and starts stopped service when re-enabled', async () => {
  let savedAuto: boolean | undefined
  let running = false
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === DOUBAO_SAVE_PATH && init?.method === 'GET') {
      return Response.json({ ok: true, value: savedAuto === undefined ? {} : { autoStartCliService: savedAuto } })
    }
    if (url === DOUBAO_SAVE_PATH && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { field: string; value: boolean }
      if (body.field === 'autoStartCliService') savedAuto = body.value
      return Response.json({ ok: true, value: { autoStartCliService: savedAuto } })
    }
    if (url === DOUBAO_SYSTEM_PATH && init?.method === 'GET') {
      return Response.json({ ok: true, running, pid: running ? 9001 : null, summary: running ? '运行中' : '服务任务状态：未开启' })
    }
    if (url === DOUBAO_SYSTEM_PATH && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { action: string }
      if (body.action === 'service-start') running = true
      return Response.json({ ok: true, running, pid: running ? 9001 : null, summary: '服务任务状态：已开启（运行中）' })
    }
    if (url === DOUBAO_CLI_PATH) return Response.json({ loggedIn: true, loginPending: false })
    if (url === DOUBAO_ACP_POOL_PATH) return Response.json({ activeCount: 0, maxSessions: 3, sessions: [] })
    if (url.startsWith(DOUBAO_CLOUD_SESSIONS_PATH)) return Response.json({ ok: true, sessions: [] })
    return Response.json({}, { status: 503 })
  })
  vi.stubGlobal('fetch', request)

  const overview = await settle()
  overview.click(t('tabs.system'))
  const system = await settle()
  expect(system.autoService).toMatchObject({ checked: true, disabled: false })
  expect(system.text).toContain(t('ops.autoStartLabel'))

  // Disable auto-start -> persists false, does not call service-start.
  system.autoService!.onChange!({ currentTarget: { checked: false } })
  const disabled = await settle()
  expect(disabled.autoService).toMatchObject({ checked: false })
  expect(savedAuto).toBe(false)
  expect(request.mock.calls.some(([url, init]) => url === DOUBAO_SYSTEM_PATH && init?.method === 'POST')).toBe(false)

  // Re-enable while service is stopped -> persists true and triggers service-start.
  disabled.autoService!.onChange!({ currentTarget: { checked: true } })
  const reenabled = await settle()
  const final = await settle()
  expect(reenabled.autoService).toMatchObject({ checked: true })
  expect(savedAuto).toBe(true)
  expect(request).toHaveBeenCalledWith(DOUBAO_SYSTEM_PATH, expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ action: 'service-start' }),
  }))
  expect(final.text).toContain('PID 9001')
})
