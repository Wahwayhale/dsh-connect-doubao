import { isValidElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { DOUBAO_CLOUD_SESSIONS_PATH } from '../src/client/contract.ts'
import { DoubaoCloudSessions, useCloudSessions } from '../src/client/DoubaoCloudSessions.tsx'
import { en, translator, zh } from '../src/client/locales.ts'

// Re-render the settings section with persistent hook slots and the real composer fallback.
let cursor = 0
const slots: unknown[] = []
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useMemo: (create: () => unknown) => create(),
  useRef: (current: unknown) => slots[cursor++] ??= { current },
  useState(initial: unknown) {
    const index = cursor++
    if (index >= slots.length) slots[index] = initial
    return [slots[index], (next: unknown) => {
      slots[index] = typeof next === 'function' ? next(slots[index]) : next
    }]
  },
}))
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

const request = vi.fn<typeof fetch>()
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
const digest = '### A cloud digest'
const exported = () => Response.json({ ok: true, sessionId: 's1', markdown: digest })
const list = () => Response.json({ ok: true, sessions: [{ sessionId: 's1', title: 'Sample' }] })

const account = { signal: new AbortController().signal, pending: false }
function render(table = en) {
  cursor = 0
  const t = translator(table)
  const state = useCloudSessions(t, account)
  const messages: Record<string, string[]> = { alert: [], status: [] }
  const buttons = new Map<string, () => void>()
  function visit(node: unknown): string {
    if (Array.isArray(node)) return node.map(visit).join('')
    if (!isValidElement<{ children?: unknown; role?: string; onClick?: () => void; disabled?: boolean }>(node)) {
      return typeof node === 'string' ? node : ''
    }
    const text = visit(node.props.children)
    if (node.props.role) messages[node.props.role]?.push(text)
    if (node.type === 'button' && !node.props.disabled && node.props.onClick) buttons.set(text, node.props.onClick)
    return text
  }
  const text = visit(DoubaoCloudSessions({
    t, state, canWrite: true,
    syncDelete: { checked: false, writable: true, status: null, toggle: async () => {} },
  }))
  return { state, messages, text, buttons }
}

async function openList() {
  vi.stubGlobal('fetch', request.mockResolvedValueOnce(list()))
  await render().state.loadCloudSessions()
  return render()
}

afterEach(() => {
  slots.length = 0
  request.mockReset()
  vi.unstubAllGlobals()
})

it('never claims success when both destinations fail; distinguishes copy from insertion on retry', async () => {
  const card = await openList()
  const copy = Promise.withResolvers<void>()
  const writeText = vi.fn().mockReturnValueOnce(copy.promise).mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  request.mockImplementation(async () => exported())
  card.buttons.get(en['sessions.importDigest'])!()
  await flush()
  expect(writeText).toHaveBeenCalledWith(digest)
  const pending = render()
  expect(pending.buttons.has(en['sessions.importDigest'])).toBe(false)
  expect(pending.text).not.toContain(en['sessions.loading'])
  expect(pending.messages).toEqual({ alert: [], status: [] })
  card.buttons.get(en['sessions.importDigest'])!() // A handler from before the busy render.
  expect(request).toHaveBeenCalledTimes(2) // One list read and one export.
  copy.reject(new Error('denied'))
  await flush()
  expect(request).toHaveBeenLastCalledWith(DOUBAO_CLOUD_SESSIONS_PATH, expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ 'x-dsh-doubao-write': '1' }),
    body: JSON.stringify({ action: 'export', sessionId: 's1' }),
  }))
  const failed = render(zh)
  expect(failed.messages).toEqual({ alert: [zh['sessions.insertFailed']], status: [] })
  expect(failed.text).not.toContain(zh['sessions.imported'])
  expect(failed.buttons.has(zh['sessions.importDigest'])).toBe(true)
  await failed.state.onExportCloudSession('s1')
  expect(writeText).toHaveBeenLastCalledWith(digest)
  expect(render().messages).toEqual({ alert: [], status: [en['sessions.copied']] })

  const editor = { tagName: 'TEXTAREA', value: 'Draft', dispatchEvent: vi.fn() }
  vi.stubGlobal('document', { querySelectorAll: () => [editor] })
  await render().state.onExportCloudSession('s1')
  expect(editor.value).toBe(`Draft\n${digest}`)
  expect(writeText).toHaveBeenCalledTimes(2)
  expect(render(zh).messages).toEqual({ alert: [], status: [zh['sessions.imported']] })
})

it.each([
  ['offline', async () => { throw new Error('private detail') }],
  ['HTTP error with a valid digest', async () => Response.json({ ok: true, markdown: digest }, { status: 500 })],
  ['invalid JSON', async () => new Response('{')],
  ['refused', async () => Response.json({ ok: false, markdown: digest, error: 'private detail' })],
  ['empty digest', async () => Response.json({ ok: true, markdown: '   ' })],
  ['malformed digest', async () => Response.json({ ok: true, markdown: 42 })],
] as const)('reports an export failure (%s) instead of leaving a stale success', async (_, fail) => {
  const card = await openList()
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  request.mockResolvedValueOnce(exported()).mockImplementationOnce(fail)
  await card.state.onExportCloudSession('s1')
  expect(render().messages.status).toEqual([en['sessions.copied']])
  await render().state.onExportCloudSession('s1')
  const failed = render()
  expect(failed.messages).toEqual({ alert: [en['sessions.exportFailed']], status: [] })
  expect(failed.text).not.toContain('private detail')
  expect(failed.buttons.has(en['sessions.importDigest'])).toBe(true)
  expect(writeText).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(exported())
  failed.buttons.get(en['sessions.importDigest'])!()
  await flush()
  expect(render().messages).toEqual({ alert: [], status: [en['sessions.copied']] })
  expect(writeText).toHaveBeenCalledTimes(2)
})

it.each([
  ['HTTP error', async () => Response.json({ ok: true, sessions: [] }, { status: 503 })],
  ['business error', async () => Response.json({ ok: false, sessions: [] })],
  ['offline', async () => { throw new Error('offline') }],
] as const)('preserves rows and drafts and allows retry after a list or write failure (%s)', async (_, fail) => {
  vi.stubGlobal('fetch', request.mockImplementationOnce(fail))
  expect(render().text).not.toContain(en['sessions.empty'])
  await render().state.loadCloudSessions()
  expect(render().messages.alert).toEqual([en['sessions.loadFailed']])
  expect(render().text).not.toContain(en['sessions.empty'])
  request.mockResolvedValueOnce(list())
  await render().state.loadCloudSessions()
  expect(render().messages.alert).toEqual([])
  render().buttons.get(en['sessions.rename'])!()
  render().state.setRenameDraft('New title')
  request.mockImplementationOnce(fail)
  render().buttons.get(en['sessions.renameSave'])!()
  expect(render().buttons.has(en['sessions.renameCancel'])).toBe(false)
  await flush()
  expect(render().state.renameDraft).toBe('New title')
  expect(render().messages.alert).toEqual([en['sessions.renameFailed']])
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  render().buttons.get(en['sessions.renameSave'])!()
  await flush()
  expect(render().messages.alert).toEqual([])
  expect(render().text).toContain('New title')
  render().buttons.get(en['sessions.delete'])!()
  request.mockImplementationOnce(fail)
  render().buttons.get(en['sessions.confirmDelete'])!()
  await flush()
  expect(render().messages.alert).toEqual([en['sessions.deleteFailed']])
  expect(render().text).toContain('New title')
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  render().buttons.get(en['sessions.confirmDelete'])!()
  await flush()
  expect(render().messages.alert).toEqual([])
  expect(render().text).toContain(en['sessions.empty'])
})

it.each([
  ['  ' + 'x'.repeat(121), 'x'.repeat(120)],
  ['x'.repeat(119) + '🌱', 'x'.repeat(119)],
  ['x'.repeat(118) + '🌱!', 'x'.repeat(118) + '🌱'],
])('shows exactly the title accepted by the CLI without splitting a surrogate pair: %s', async (draft, expected) => {
  const card = await openList()
  card.state.setRenameDraft(draft)
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  await render().state.onCommitRenameSession('s1')
  expect(JSON.parse(String(request.mock.calls[1]![1]!.body))).toEqual({ action: 'rename', sessionId: 's1', title: expected })
  expect(render().state.filteredCloudSessions[0]?.title).toBe(expected)
})
