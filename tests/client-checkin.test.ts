import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isValidElement, type ReactNode } from 'react'
import { DOUBAO_CHECKIN_PATH } from '../src/client/contract.ts'
import { DoubaoQuotaCard } from '../src/client/DoubaoQuotaCard.tsx'
import { DoubaoComposerPointsControl, runMiniCheckin } from '../src/client/DoubaoPointsControl.tsx'
import {
  checkinState, getCheckinSnapshot, isCheckinBusy, postCheckin, refreshCheckin, resetCheckin,
  setDoubaoCheckinSnapshotForTests, subscribeCheckin,
} from '../src/client/DoubaoCheckinStore.ts'
import { en, translator, zh } from '../src/client/locales.ts'

// Render the actual card and composer without mounting their unrelated network effects.
const slots: unknown[] = []
let cursor = 0
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => {
    const i = cursor++
    if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
    return [slots[i], (value: unknown) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }]
  },
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {}, useLayoutEffect: () => {},
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}))

const t = translator(zh)
const unsigned = {
  ok: true, state: 'unsigned' as const, date: '2026-12-11', continuousDays: 2, totalDays: 10,
  rewardAmount: null, claimableCount: 0, totalEarned: 2000, reason: null, detail: null,
}
const timeout = {
  ...unsigned, ok: false, state: 'unknown' as const, continuousDays: null, totalDays: null, totalEarned: null,
  reason: 'dpapi_timeout',
}
const blocked = {
  enabled: true, date: unsigned.date, attempts: 1, lastAttemptAt: 1,
  done: true, outcome: 'failed' as const, reason: 'client_required',
}
const request = vi.fn()
const state = () => checkinState(getCheckinSnapshot())

function inspect(node: ReactNode) {
  const text: string[] = []
  const buttons: { label: string; disabled?: boolean; onClick: () => void; className?: string }[] = []
  function visit(child: ReactNode): void {
    if (Array.isArray(child)) return child.forEach(visit)
    if (typeof child === 'string') { text.push(child); return }
    if (!isValidElement<{ children?: ReactNode; onClick: () => void }>(child)) return
    if (typeof child.type === 'function') return visit((child.type as (props: unknown) => ReactNode)(child.props))
    const start = text.length
    visit(child.props.children)
    if (child.type === 'button') buttons.push({ ...child.props, label: text.slice(start).join('') })
  }
  visit(node)
  return { text: text.join(' '), buttons }
}

function mini() {
  cursor = 0
  return inspect(DoubaoComposerPointsControl({ sessionId: 'test', t: translator(en),
    useProjection: () => ({ next: { provider: 'doubao', model: 'test' } }) }))
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-11T15:59:59Z') })
  vi.stubGlobal('fetch', request.mockReset())
  setDoubaoCheckinSnapshotForTests(unsigned)
  slots.length = cursor = 0
})
afterEach(() => {
  resetCheckin()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('shows a local timeout toast and keeps mini check-in retryable without a follow-up request', async () => {
  request.mockResolvedValueOnce(Response.json({ ok: false, reason: 'dpapi_timeout' }))
  mini().buttons.find(b => b.className?.includes('dbq-points-trigger'))!.onClick()
  mini().buttons.find(b => b.className === 'dbq-mini-cta')!.onClick()
  await vi.advanceTimersByTimeAsync(0)
  const panel = mini()
  expect(panel.text).toContain(en['checkin.reason.dpapi_timeout'])
  expect(panel.buttons.find(b => b.className === 'dbq-mini-cta')?.disabled).toBe(false)
  await vi.runOnlyPendingTimersAsync()
  expect(mini().text).not.toContain(en['checkin.reason.dpapi_timeout'])
  expect(request).toHaveBeenCalledExactlyOnceWith(DOUBAO_CHECKIN_PATH, expect.objectContaining({ method: 'POST' }))
})

it.each([true, false])('explains a detail timeout in settings with auto check-in enabled=%s', async enabled => {
  request.mockResolvedValueOnce(Response.json({
    ...timeout, auto: { ...blocked, enabled, done: false, outcome: null, reason: enabled ? 'dpapi_timeout' : null },
  }))
  await refreshCheckin()
  const card = inspect(DoubaoQuotaCard({ t }))
  expect(card.text).toContain(t('checkin.reason.dpapi_timeout'))
  if (enabled) expect(card.text).toContain(t('checkin.auto.retrying', { attempts: 1 }))
  expect(card.buttons.find(b => b.label === t('checkin.button'))?.disabled).toBe(false)
  expect(request).toHaveBeenCalledExactlyOnceWith(DOUBAO_CHECKIN_PATH, expect.objectContaining({ method: 'GET' }))
})

it.each(['signed', 'client_required'] as const)('prioritizes %s over a detail timeout', result => {
  const auto = result === 'signed' ? { ...blocked, outcome: result, reason: null } : blocked
  setDoubaoCheckinSnapshotForTests({ ...timeout, auto })
  const card = inspect(DoubaoQuotaCard({ t }))
  expect(card.text).not.toContain(t('checkin.reason.dpapi_timeout'))
  const label = t(result === 'signed' ? 'checkin.signed' : 'checkin.clientOnly')
  expect(card.buttons.find(b => b.label === label)?.disabled).toBe(true)
})

it.each(['manual', 'auto'])('shows one actionable client-only notice and no retry shortcuts after %s rejection', async source => {
  if (source === 'manual') {
    request.mockResolvedValueOnce(Response.json({ ok: false, reason: 'client_required', auto: { ...blocked, attempts: 0, enabled: false } }))
    await runMiniCheckin()
  } else {
    request.mockResolvedValueOnce(Response.json({ ...unsigned, auto: blocked }))
    await refreshCheckin()
  }
  expect(state()).toBe('client_required')
  expect(getCheckinSnapshot()?.totalEarned).toBe(2000)
  const card = inspect(DoubaoQuotaCard({ t }))
  expect(card.text).toContain('豆包官方客户端')
  expect(card.text.match(/710010702/g)).toHaveLength(1)
  expect(card.text).not.toMatch(/立即签到|手动补签|每小时重试/)
  if (source === 'auto') expect(card.text).toContain('今日不再自动重试')
  expect(card.buttons.find(b => b.label === t('checkin.clientOnly'))?.disabled).toBe(true)
  expect(card.buttons.find(b => b.label === t('checkin.refresh'))?.disabled).toBe(false)
  expect(card.buttons.some(b => b.label === t('hero.quickCheckin'))).toBe(false)

  slots.length = 0
  mini().buttons.find(b => b.className?.includes('dbq-points-trigger'))!.onClick()
  const panel = mini()
  expect(panel.text).toContain('official Doubao client')
  expect(panel.buttons.some(b => b.className === 'dbq-mini-cta')).toBe(false)
  await postCheckin()
  expect(request).toHaveBeenCalledTimes(1)
})

it('ignores a late unsigned read, keeps the refusal on read failure and accepts a confirmed sign-in', async () => {
  const old = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'client_required', auto: blocked }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ ...unsigned, state: 'signed', auto: blocked }))
  const read = refreshCheckin()
  const write = postCheckin()
  expect(isCheckinBusy()).toBe(true)
  expect(await postCheckin()).toBeUndefined()
  await write
  old.resolve(Response.json(unsigned))
  await read
  await refreshCheckin(true)
  expect(state()).toBe('client_required')
  await refreshCheckin(true)
  expect(state()).toBe('signed')
  expect(await postCheckin()).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(4)
})

it.each(['card', 'composer'])('honors a concurrent scheduler refusal when the %s POST fails normally', async source => {
  request.mockResolvedValueOnce(Response.json({ ok: false, reason: 'network_error', auto: blocked }))
  if (source === 'card') {
    const card = inspect(DoubaoQuotaCard({ t }))
    card.buttons.find(b => b.label === t('checkin.button'))!.onClick()
    await vi.advanceTimersByTimeAsync(0)
  } else {
    await runMiniCheckin()
  }
  expect(state()).toBe('client_required')
  expect(getCheckinSnapshot()).toMatchObject({ totalEarned: unsigned.totalEarned, auto: blocked })
  expect(isCheckinBusy()).toBe(false)
  expect(await postCheckin()).toBeUndefined()
  expect(request).toHaveBeenCalledExactlyOnceWith(DOUBAO_CHECKIN_PATH, expect.objectContaining({ method: 'POST' }))
})

it('supersedes a normal GET with one shared forced refresh and ignores the late refusal', async () => {
  setDoubaoCheckinSnapshotForTests({ ...unsigned, auto: blocked })
  const old = Promise.withResolvers<Response>()
  const fresh = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  const initial = refreshCheckin()
  const forced = refreshCheckin(true)
  expect(refreshCheckin(true)).toBe(forced)
  expect(refreshCheckin()).toBe(forced)
  expect(request.mock.calls.map(([url]) => url)).toEqual([DOUBAO_CHECKIN_PATH, `${DOUBAO_CHECKIN_PATH}?force=1`])
  expect(state()).toBe('client_required')
  fresh.resolve(Response.json({ ...unsigned, state: 'signed' }))
  await forced
  old.resolve(Response.json({ ...unsigned, auto: blocked }))
  await initial
  expect(state()).toBe('signed')
})

it('keeps ordinary failures retryable and trusts success over a stale unsigned detail', async () => {
  request.mockResolvedValueOnce(Response.json({ ok: false, reason: 'network_error' }))
    .mockResolvedValueOnce(Response.json({ ok: true, continuousDays: 3, view: unsigned }))
  expect((await postCheckin())?.reason).toBe('network_error')
  expect(state()).toBe('unsigned')
  expect(isCheckinBusy()).toBe(false)
  expect((await postCheckin())?.ok).toBe(true)
  expect(getCheckinSnapshot()).toMatchObject({ state: 'signed', continuousDays: 3, reason: null })
})

it('reloads a mounted card at Beijing midnight without sending a sign-in', async () => {
  setDoubaoCheckinSnapshotForTests({ ...unsigned, auto: blocked })
  const unsubscribe = subscribeCheckin(vi.fn())
  try {
    request.mockResolvedValueOnce(Response.json({ ...unsigned, date: '2026-12-12' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(state()).toBe('unsigned')
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ method: 'GET' }))
  } finally { unsubscribe() }
})

it('recovers a forced read across Beijing midnight even before the delayed rollover timer fires', async () => {
  setDoubaoCheckinSnapshotForTests({ ...unsigned, auto: blocked })
  const unsubscribe = subscribeCheckin(vi.fn())
  const old = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(Response.json({ ...unsigned, date: '2026-12-12' }))
  try {
    const pending = refreshCheckin(true)
    vi.setSystemTime(Date.parse('2026-12-11T16:00:00Z'))
    old.resolve(Response.json({ ...unsigned, auto: blocked }))
    await pending
    await vi.advanceTimersByTimeAsync(1500)
    expect(getCheckinSnapshot()).toMatchObject({ date: '2026-12-12', state: 'unsigned' })
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET'])
  } finally { unsubscribe() }
})

it('counts the midnight timer as the only recovery when it preempts a POST and the GET conflicts', async () => {
  const pending = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ error: 'day_changed' }, { status: 409 }))
  const unsubscribe = subscribeCheckin(vi.fn())
  try {
    const write = postCheckin()
    await vi.advanceTimersByTimeAsync(1000)
    pending.resolve(Response.json({ ok: true }))
    expect(await write).toBeUndefined()
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET'])
    expect(request.mock.calls[1]![0]).toBe(`${DOUBAO_CHECKIN_PATH}?force=1`)
    expect(getCheckinSnapshot()).toBeUndefined()
    expect(isCheckinBusy()).toBe(false)
  } finally { unsubscribe() }
})

it.each(['GET', 'forced GET', 'POST'])('allows just one recovery GET after repeated conflicts on %s', async method => {
  request.mockImplementation(() => Promise.resolve(Response.json({ error: 'day_changed' }, { status: 409 })))
  if (method === 'POST') await postCheckin()
  else await refreshCheckin(method === 'forced GET')
  await vi.advanceTimersByTimeAsync(0)
  expect(request.mock.calls.map(([, init]) => init.method)).toEqual([method === 'POST' ? 'POST' : 'GET', 'GET'])
  expect(request.mock.calls[1]![0]).toBe(`${DOUBAO_CHECKIN_PATH}?force=1`)
  expect(isCheckinBusy()).toBe(false)
  expect(getCheckinSnapshot()).toBeUndefined()
})

it.each(['late refusal', 'late error'])('drops a previous account’s %s without unlocking the new pending write', async error => {
  const old = Promise.withResolvers<Response>()
  const next = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
  const first = postCheckin()
  resetCheckin()
  expect(isCheckinBusy()).toBe(false)
  const second = postCheckin()
  if (error === 'late refusal') old.resolve(Response.json({ ok: false, reason: 'client_required' }))
  else old.reject(new Error('offline'))
  expect(await first).toBeUndefined()
  expect(isCheckinBusy()).toBe(true)
  expect(state()).toBeUndefined()
  next.resolve(Response.json({ ok: true, alreadySigned: true }))
  await second
  expect(state()).toBe('signed')
})

it.each(['read conflict', 'write conflict', 'midnight'])('recovers from a %s with a read, never a repeated sign-in', async conflict => {
  const pending = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({ ...unsigned, totalDays: 25 }))
  const first = conflict === 'read conflict' ? refreshCheckin() : postCheckin()
  if (conflict === 'midnight') {
    // A suspended/unmounted card may have no active rollover timer.
    vi.setSystemTime(Date.parse('2026-12-11T16:00:00Z'))
    pending.resolve(Response.json({ ok: false, reason: 'client_required', auto: blocked }))
  } else {
    pending.resolve(Response.json({ error: 'account_changed' }, { status: 409 }))
  }
  await first
  await vi.advanceTimersByTimeAsync(0)
  expect(request.mock.calls.map(([, init]) => init.method)).toEqual([conflict === 'read conflict' ? 'GET' : 'POST', 'GET'])
  expect(getCheckinSnapshot()).toMatchObject({ state: 'unsigned', totalDays: 25, reason: null })
})
