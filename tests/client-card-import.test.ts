import { isValidElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DOUBAO_ACP_POOL_PATH, DOUBAO_CLI_PATH, DOUBAO_CLOUD_SESSIONS_PATH } from '../src/client/contract.ts'
import { observeCliLogin } from '../src/client/DoubaoCliAccount.ts'
import { DoubaoComposerPointsControl, refreshMiniAcpPool, resetMiniAcpPool } from '../src/client/DoubaoPointsControl.tsx'
import { CheckCircleIcon } from '../src/client/icons.tsx'
import { en, translator, zh } from '../src/client/locales.ts'

// Keep the card's refs across renders and run effect cleanups on conversation changes.
const slots: Array<{ deps: unknown[]; value: unknown }> = []
const effects: Array<() => void> = []
const cleanups = new Map<number, () => void>()
let cursor = 0
function memo<T>(create: () => T, deps: unknown[]): T {
  const index = cursor++
  const prev = slots[index]
  if (prev && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]))) return prev.value as T
  const value = create()
  slots[index] = { deps, value }
  return value
}
function effect(run: () => void | (() => void), deps: unknown[]) {
  const index = cursor
  memo(() => effects.push(() => {
    cleanups.get(index)?.()
    const cleanup = run()
    if (cleanup) cleanups.set(index, cleanup)
    else cleanups.delete(index)
  }), deps)
}
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useRef: (current: unknown) => memo(() => ({ current }), []),
  useState: (initial: unknown) => {
    const slot = memo(() => ({ value: typeof initial === 'function' ? initial() : initial }), [])
    return [slot.value, (next: unknown) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
  },
  useEffect: effect, useLayoutEffect: effect,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}))
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

const request = vi.fn<typeof fetch>()
const writeText = vi.fn<(text: string) => Promise<void>>()
const digest = '### Cloud digest'
const exported = () => Response.json({ ok: true, markdown: digest })
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
let sessionId = 'chat-1'

interface Props {
  children?: unknown; role?: string; disabled?: boolean; onClick?: () => void
  'aria-haspopup'?: string; 'aria-label'?: string
}
function render(table: typeof en = zh) {
  cursor = 0
  const buttons: Array<Props & { text: string }> = []
  const messages: Array<{ role: string; text: string; check: boolean }> = []
  function visit(node: unknown): string {
    if (Array.isArray(node)) return node.map(visit).join('')
    if (!isValidElement<Props>(node)) return typeof node === 'string' ? node : ''
    const { children, role } = node.props
    const text = visit(children)
    if (node.type === 'button') buttons.push({ ...node.props, text })
    if (role === 'alert' || role === 'status') {
      const check = Array.isArray(children) && children.some(child => isValidElement(child) && child.type === CheckCircleIcon)
      messages.push({ role, text, check })
    }
    return text
  }
  const text = visit(DoubaoComposerPointsControl({ sessionId, t: translator(table),
    useProjection: () => ({ next: { provider: 'doubao', model: 'm' } }),
  }))
  for (const run of effects.splice(0)) run()
  return {
    text, imports: buttons.filter(b => b.text === table['mini.cloudImport']), messages,
    toggle: buttons.find(b => b['aria-haspopup'] === 'dialog')!.onClick!,
    click: (label: string) => buttons.find(b => !b.disabled && (b.text === label || b['aria-label'] === label))!.onClick!(),
  }
}

function unmount() {
  for (const cleanup of cleanups.values()) cleanup()
  cleanups.clear()
  slots.length = effects.length = 0
}

beforeEach(async () => {
  sessionId = 'chat-1'
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] })
  vi.stubGlobal('navigator', { clipboard: { writeText: writeText.mockReset().mockResolvedValue(undefined) } })
  request.mockReset().mockImplementation(async () => exported())
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === DOUBAO_CLOUD_SESSIONS_PATH && init?.method === 'POST') return request(url, init)
    if (url.startsWith(`${DOUBAO_CLOUD_SESSIONS_PATH}?`)) {
      return Response.json({ ok: true, sessions: ['s1', 's2'].map(id => ({ sessionId: id, title: id })) })
    }
    return new Response(null, { status: 503 })
  })
  render().toggle()
  render().click(zh['mini.tabStatus'])
  render()
  await flush()
  expect(render().imports).toHaveLength(2)
})
afterEach(() => {
  unmount()
  observeCliLogin(false)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('locks all rows through export and clipboard settlement, even for handlers captured before render', async () => {
  const download = Promise.withResolvers<Response>()
  const copy = Promise.withResolvers<void>()
  request.mockReturnValueOnce(download.promise)
  writeText.mockReturnValueOnce(copy.promise)
  const rows = render().imports
  rows[0]!.onClick!()
  rows[1]!.onClick!()
  rows[0]!.onClick!()
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(DOUBAO_CLOUD_SESSIONS_PATH, expect.objectContaining({
    method: 'POST', credentials: 'same-origin', headers: expect.objectContaining({ 'x-dsh-doubao-write': '1' }),
    body: JSON.stringify({ action: 'export', sessionId: 's1' }),
  }))
  expect(render().imports.map(row => row.disabled)).toEqual([true, true])
  download.resolve(exported())
  await flush()
  expect(writeText).toHaveBeenCalledWith(digest)
  rows[1]!.onClick!()
  expect(request).toHaveBeenCalledTimes(1)
  expect(render().messages).toEqual([])
  expect(render().imports.map(row => row.disabled)).toEqual([true, true])
  copy.resolve()
  await flush()
  expect(render(en).messages).toEqual([{ role: 'status', text: en['sessions.copied'], check: true }])
  vi.advanceTimersByTime(300)
  expect(render().imports.map(row => row.disabled)).toEqual([false, false])
  expect(writeText).toHaveBeenCalledTimes(1)
})

it.each([
  ['offline', async () => { throw new Error('private detail') }],
  ['HTTP failure', async () => Response.json({ ok: true, markdown: digest }, { status: 500 })],
  ['invalid JSON', async () => new Response('{')],
  ['refused', async () => Response.json({ ok: false, markdown: digest, error: 'private detail' })],
  ['missing digest', async () => Response.json({ ok: true })],
  ['blank digest', async () => Response.json({ ok: true, markdown: '  ' })],
  ['invalid digest', async () => Response.json({ ok: true, markdown: 42 })],
] as const)('replaces stale success with an export alert and allows retry: %s', async (_, fail) => {
  render().imports[0]!.onClick!()
  await flush()
  expect(render().messages[0]?.text).toBe(zh['sessions.copied'])
  request.mockImplementationOnce(fail)
  render().imports[1]!.onClick!()
  expect(render().messages).toEqual([])
  await flush()
  expect(render().messages).toEqual([{ role: 'alert', text: zh['sessions.exportFailed'], check: false }])
  expect(writeText).toHaveBeenCalledTimes(1)
  render().click(zh['mini.cloudImport'])
  await flush()
  expect(render().messages[0]?.text).toBe(zh['sessions.copied'])
})

it('reports delivery failure without a checkmark, and auto-closes only on an unpinned insertion', async () => {
  writeText.mockRejectedValueOnce(new Error('denied'))
  render().imports[0]!.onClick!()
  await flush()
  expect(render(en).messages).toEqual([{ role: 'alert', text: en['sessions.insertFailed'], check: false }])
  vi.advanceTimersByTime(300)
  const editor = { tagName: 'TEXTAREA', value: 'Draft', dispatchEvent: vi.fn() }
  vi.stubGlobal('document', { ...document, querySelectorAll: () => [editor] })
  render().click(zh['mini.cloudImport'])
  await flush()
  expect(editor.value).toBe(`Draft\n${digest}`)
  expect(render().messages).toEqual([{ role: 'status', text: zh['sessions.imported'], check: true }])
  vi.advanceTimersByTime(300)
  expect(render().imports).toHaveLength(0)
  expect(writeText).toHaveBeenCalledTimes(1)
})

it.each(['account', 'conversation', 'close', 'unmount'])('ignores a late JSON body after %s cancellation', async reason => {
  const body = Promise.withResolvers<unknown>()
  const response = exported()
  const json = vi.spyOn(response, 'json').mockReturnValue(body.promise)
  request.mockResolvedValueOnce(response)
  render().imports[0]!.onClick!()
  await flush()
  expect(json).toHaveBeenCalledOnce()
  if (reason === 'account') {
    observeCliLogin(true)
    expect(render().imports).toHaveLength(0)
    observeCliLogin(false)
    render()
    await flush()
  }
  if (reason === 'conversation') { sessionId = 'chat-2'; render() }
  if (reason === 'close') { render().toggle(); render() }
  if (reason === 'unmount') unmount()
  expect(request.mock.calls[0]![1]!.signal?.aborted).toBe(true)
  const retry = Promise.withResolvers<Response>()
  const canRetry = reason === 'account' || reason === 'conversation'
  if (canRetry) {
    request.mockReturnValueOnce(retry.promise)
    render().click(zh['mini.cloudImport'])
  }
  body.resolve({ ok: true, markdown: 'stale' })
  await flush()
  expect(writeText).not.toHaveBeenCalled()
  if (canRetry) {
    expect(render().imports.map(row => row.disabled)).toEqual([true, true])
    expect(render().messages).toEqual([])
    retry.resolve(exported())
    await flush()
    expect(writeText).toHaveBeenCalledWith(digest)
  }
})

it('keeps a pinned card open and retires a pending auto-close when another import starts', async () => {
  const editor = { tagName: 'TEXTAREA', value: '', dispatchEvent: vi.fn() }
  vi.stubGlobal('document', { ...document, querySelectorAll: () => [editor] })
  render().click(zh['mini.cloudImport'])
  await flush()
  expect(render().messages[0]?.text).toBe(zh['sessions.imported'])
  const next = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(next.promise)
  render().imports[1]!.onClick!()
  expect(render().messages).toEqual([])
  vi.advanceTimersByTime(300)
  render().click(zh['mini.pin'])
  render()
  next.resolve(exported())
  await flush()
  expect(render().messages[0]?.text).toBe(zh['sessions.imported'])
  vi.advanceTimersByTime(300)
  expect(render().imports).toHaveLength(2)
})

it('ignores completion of an already-started clipboard write after account invalidation', async () => {
  const copy = Promise.withResolvers<void>()
  writeText.mockReturnValueOnce(copy.promise)
  render().imports[0]!.onClick!()
  await flush()
  expect(writeText).toHaveBeenCalledOnce()
  observeCliLogin(true)
  render()
  observeCliLogin(false)
  render()
  await flush()
  request.mockRejectedValueOnce(new Error('offline'))
  render().click(zh['mini.cloudImport'])
  await flush()
  expect(render().messages[0]?.text).toBe(zh['sessions.exportFailed'])
  copy.resolve()
  await flush()
  expect(render().messages).toEqual([{ role: 'alert', text: zh['sessions.exportFailed'], check: false }])
})

it('revokes captured imports immediately, even when signed-in status stays true across a whole scan', async () => {
  observeCliLogin(false, 1)
  const rows = render().imports
  const download = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(download.promise)
  rows[0]!.onClick!()
  observeCliLogin(false, 2)
  expect(request.mock.calls[0]![1]!.signal?.aborted).toBe(true)
  const list = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', async (url: string) => url.startsWith(DOUBAO_CLOUD_SESSIONS_PATH + '?')
    ? list.promise : new Response(null, { status: 503 }))
  expect(render().imports).toHaveLength(0)
  rows[1]!.onClick!()
  download.resolve(exported())
  await flush()
  expect(writeText).not.toHaveBeenCalled()
  expect(render().messages).toEqual([])
  list.resolve(Response.json({ ok: true, sessions: [{ sessionId: 's3', title: 'New account' }] }))
  await flush()
  expect(render().imports).toHaveLength(1)
  expect(render().text).toContain('New account')
  expect(render().text).not.toContain('s1')
})

it('does not try a second clipboard mechanism if the first fails after an account switch', async () => {
  const copy = Promise.withResolvers<void>()
  const createElement = vi.fn()
  vi.stubGlobal('document', { ...document, body: {}, createElement, execCommand: vi.fn() })
  writeText.mockReturnValueOnce(copy.promise)
  render().imports[0]!.onClick!()
  await flush()
  expect(writeText).toHaveBeenCalledOnce()
  observeCliLogin(true)
  copy.reject(new Error('denied'))
  await flush()
  expect(createElement).not.toHaveBeenCalled()
  expect(render().messages).toEqual([])
})

it('shares pool resets with polling and ignores both a late read and an old-account reply', async () => {
  const old = Promise.withResolvers<Response>()
  const reset = Promise.withResolvers<Response>()
  const next = Promise.withResolvers<Response>()
  const pool = (activeCount: number) => Response.json({ activeCount, maxSessions: 8, sessions: [] })
  const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(reset.promise).mockReturnValueOnce(next.promise)
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url === DOUBAO_ACP_POOL_PATH
    ? read(init) : Promise.resolve(new Response(null, { status: 503 })))
  const stale = refreshMiniAcpPool()
  const clearing = resetMiniAcpPool(true)
  expect(refreshMiniAcpPool()).toBe(clearing)
  expect(resetMiniAcpPool(true)).toBe(clearing)
  expect(read).toHaveBeenCalledTimes(2)
  reset.resolve(pool(0))
  await clearing
  old.resolve(pool(3))
  await stale
  const t = translator(zh)
  expect(render().text).toContain(t('hero.acpPool', { active: 0, max: 8 }))
  const late = refreshMiniAcpPool()
  observeCliLogin(true)
  expect(read.mock.calls[2]![0].signal.aborted).toBe(true)
  expect(render().text).not.toContain(t('hero.acpPool', { active: 0, max: 8 }))
  next.resolve(pool(4))
  await late
  expect(render().text).not.toContain(t('hero.acpPool', { active: 4, max: 8 }))
})

it('resumes a pinned card after the login panel closes and ignores the old list even if fetch ignores abort', async () => {
  const oldList = Promise.withResolvers<Response>()
  const status = Promise.withResolvers<Response>()
  const readStatus = vi.fn().mockReturnValueOnce(status.promise).mockImplementation(async () =>
    Response.json({ loggedIn: true, loginPending: false, loginGeneration: 5 }))
  const list = vi.fn().mockReturnValueOnce(oldList.promise).mockImplementation(async () =>
    Response.json({ ok: true, sessions: [{ sessionId: 's-new', title: 'Only new' }] }))
  vi.stubGlobal('fetch', (url: string) => {
    if (url === DOUBAO_CLI_PATH) return readStatus()
    if (url.startsWith(DOUBAO_CLOUD_SESSIONS_PATH + '?')) return list()
    return Promise.resolve(new Response(null, { status: 503 }))
  })
  observeCliLogin(true)
  render()
  observeCliLogin(false, 4)
  render()
  expect(list).toHaveBeenCalledOnce()
  status.resolve(Response.json({ loggedIn: false, loginPending: true, loginGeneration: 5 }))
  await flush()
  expect(render().text).toContain(zh['cli.logging'])
  expect(render().imports).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(2000)
  render()
  await flush()
  expect(render().text).toContain('Only new')
  oldList.resolve(Response.json({ ok: true, sessions: [{ sessionId: 's-old', title: 'Private old' }] }))
  await flush()
  expect(render().text).not.toContain('Private old')
  expect(render().text).toContain('Only new')
  const reads = readStatus.mock.calls.length
  await vi.advanceTimersByTimeAsync(6000)
  expect(readStatus).toHaveBeenCalledTimes(reads)
})
