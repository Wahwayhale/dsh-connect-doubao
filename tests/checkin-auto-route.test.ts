import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'

vi.mock('react-dom', () => ({ createPortal: (children: unknown) => children }))

const signinMock = vi.fn()
const checkinViewMock = vi.fn()
vi.mock('../src/doubao-checkin.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-checkin.ts')>()
  return {
    ...actual,
    doubaoSignin: (...args: unknown[]) => signinMock(...args),
    doubaoCheckinView: (...args: unknown[]) => checkinViewMock(...args),
  }
})

import { registerAutoCheckin } from '../src/doubao-auto-checkin.ts'
import { registerDoubaoCheckinRoute } from '../src/doubao-status.ts'
import { autoCheckinStatusText } from '../src/client/DoubaoQuotaCard.tsx'
import { translator, zh } from '../src/client/locales.ts'

const t = translator(zh)

afterEach(() => {
  vi.useRealTimers()
  signinMock.mockReset()
  checkinViewMock.mockReset()
})

describe('/checkin route auto status & manual-sync hook', () => {
  function captureRoute(deps?: Parameters<typeof registerDoubaoCheckinRoute>[1]) {
    let route: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> } | undefined
    const webServer = { register: (r: typeof route) => { route = r; return () => {} } }
    registerDoubaoCheckinRoute({ webServer: webServer as never }, deps)
    const call = async (method: string, body?: unknown, url = '/plugins/dsh-connect-doubao/checkin') => {
      const headers: Record<string, string> = { host: '127.0.0.1:39517', 'x-dsh-doubao-write': '1' }
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
      const req = Object.assign({ method, url, headers }, { async *[Symbol.asyncIterator]() { for (const c of chunks) yield c } }) as unknown as IncomingMessage
      const state = { status: 0, body: '' }
      const res = { writeHead(c: number) { state.status = c }, end(b?: string) { state.body = b ?? '' } } as unknown as ServerResponse
      await route!.handler(req, res)
      return { status: state.status, json: JSON.parse(state.body) }
    }
    return { call }
  }

  it('attaches auto status on GET and calls onManualSigned on manual signin success', async () => {
    checkinViewMock.mockResolvedValue({
      ok: true, state: 'signed', date: '2026-12-29', continuousDays: 3, totalDays: 39,
      rewardAmount: 200, claimableCount: 0, totalEarned: 11600, reason: null, detail: null,
    })
    signinMock.mockResolvedValue({
      ok: true, alreadySigned: false, rewardAmount: 200, continuousDays: 3, date: '2026-12-29', reason: null, detail: null,
    })
    const onManualSigned = vi.fn()
    const { call } = captureRoute({
      autoStatus: () => ({ enabled: true, date: '2026-12-29', attempts: 1, lastAttemptAt: 123, done: true, outcome: 'signed', reason: null }),
      onManualSigned,
    })

    const g = await call('GET')
    expect(g.status).toBe(200)
    expect(g.json.auto.outcome).toBe('signed')
    expect(g.json.state).toBe('signed')

    const p = await call('POST', { action: 'signin' })
    expect(p.status).toBe(200)
    expect(onManualSigned).toHaveBeenCalledWith('signed')
    expect(p.json.view.auto.enabled).toBe(true)
  })

  it.each(['GET', 'POST'])('stops on %s client_required, blocks stale buttons, and accepts a confirmed client sign-in', async method => {
    vi.useFakeTimers({ now: Date.parse('2026-12-11T02:00:00Z') })
    const scheduler = registerAutoCheckin({ enabled: () => true, signin: signinMock, now: Date.now })
    const { call } = captureRoute({
      autoStatus: () => ({ enabled: true, ...scheduler.state() }),
      onManualSigned: scheduler.markSigned,
      onManualClientRequired: scheduler.markClientRequired,
    })
    try {
      const rejected = { ok: false, reason: 'client_required', detail: 'code 710010702' }
      signinMock.mockResolvedValue(rejected)
      checkinViewMock.mockResolvedValue({ ...rejected, state: 'unknown' })
      const response = await call(method, method === 'POST' ? { action: 'signin' } : undefined)
      expect(response.json).toMatchObject({ reason: 'client_required', auto: {
        attempts: 0, done: true, outcome: 'failed', reason: 'client_required',
      } })
      if (method === 'POST') expect(checkinViewMock).not.toHaveBeenCalled()
      await scheduler.tick()
      expect((await call('POST', { action: 'signin' })).json.reason).toBe('client_required')
      expect(signinMock).toHaveBeenCalledTimes(method === 'POST' ? 1 : 0)
      checkinViewMock.mockResolvedValue({ ok: true, state: 'unsigned', reason: null })
      expect((await call('GET')).json.auto.reason).toBe('client_required')
      checkinViewMock.mockResolvedValue({ ok: true, state: 'signed', reason: null })
      expect((await call('GET', undefined, '/checkin?force=1')).json.auto).toMatchObject({ outcome: 'already', reason: null })
    } finally { scheduler.dispose() }
  })

  it('does not settle on an ordinary manual failure or a rejection crossing Beijing midnight', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-11T15:59:59Z') })
    const onManualSigned = vi.fn()
    const onManualClientRequired = vi.fn()
    const { call } = captureRoute({ onManualSigned, onManualClientRequired })
    signinMock.mockResolvedValueOnce({ ok: false, reason: 'network_error' }).mockImplementationOnce(() => {
      vi.setSystemTime(Date.parse('2026-12-11T16:00:00Z'))
      return { ok: false, reason: 'client_required' }
    })
    expect((await call('POST', { action: 'signin' })).json.reason).toBe('network_error')
    expect(await call('POST', { action: 'signin' })).toMatchObject({ status: 409, json: { error: 'day_changed' } })
    expect(onManualSigned).not.toHaveBeenCalled()
    expect(onManualClientRequired).not.toHaveBeenCalled()
  })

  it.each(['GET', 'POST'])('rejects stale %s responses across a web account switch', async method => {
    let account = 1
    const onManualSigned = vi.fn()
    const { call } = captureRoute({ accountVersion: () => account, onManualSigned })
    const started = Promise.withResolvers<void>()
    const old = Promise.withResolvers<unknown>()
    const mock = method === 'GET' ? checkinViewMock : signinMock
    mock.mockImplementationOnce(() => { started.resolve(); return old.promise })
    const request = call(method, method === 'GET' ? undefined : { action: 'signin' })
    await started.promise
    ++account
    old.resolve({ ok: true, state: 'signed', alreadySigned: false })
    expect(await request).toMatchObject({ status: 409, json: { error: 'account_changed' } })
    expect(onManualSigned).not.toHaveBeenCalled()
    if (method === 'POST') expect(checkinViewMock).not.toHaveBeenCalled()
  })

  it('forces fresh detail read on GET ?force=1 and settles auto scheduler when upstream reports signed', async () => {
    checkinViewMock.mockResolvedValue({
      ok: true, state: 'signed', date: '2026-12-30', continuousDays: 3, totalDays: 39,
      rewardAmount: 200, claimableCount: 0, totalEarned: 11600, reason: null, detail: null,
    })
    const onManualSigned = vi.fn()
    const { call } = captureRoute({ onManualSigned })
    const g = await call('GET', undefined, '/plugins/dsh-connect-doubao/checkin?force=1')
    expect(g.status).toBe(200)
    expect(checkinViewMock).toHaveBeenCalledWith({ force: true })
    expect(onManualSigned).toHaveBeenCalledWith('already')
  })
})

describe('autoCheckinStatusText (card auto-checkin status line)', () => {
  const baseView = {
    ok: true, state: 'unsigned' as const, date: '2026-12-29', continuousDays: 0, totalDays: 38,
    rewardAmount: null, claimableCount: 0, totalEarned: 11400, reason: null, detail: null,
  }

  it('renders pending, retrying, failed (with localized reason) and manual-signed states', () => {
    const pending = autoCheckinStatusText({ ...baseView, auto: { enabled: true, date: '2026-12-29', attempts: 0, lastAttemptAt: 0, done: false, outcome: null, reason: null } }, t)
    expect(pending?.error).toBe(false)
    expect(pending?.text).toContain('09:00')

    const retrying = autoCheckinStatusText({ ...baseView, auto: { enabled: true, date: '2026-12-29', attempts: 2, lastAttemptAt: 1, done: false, outcome: null, reason: 'network_error' } }, t)
    expect(retrying?.text).toContain('2 次')

    const failed = autoCheckinStatusText({ ...baseView, auto: { enabled: true, date: '2026-12-29', attempts: 3, lastAttemptAt: 1, done: true, outcome: 'failed', reason: 'login_expired' } }, t)
    expect(failed?.error).toBe(true)
    expect(failed?.text).toContain('登录态失效')

    const clientReq = autoCheckinStatusText({ ...baseView, auto: { enabled: true, date: '2026-12-30', attempts: 1, lastAttemptAt: 1, done: true, outcome: 'failed', reason: 'client_required' } }, t)
    expect(clientReq?.error).toBe(true)
    expect(clientReq?.text).toContain('710010702')

    const manualDone = autoCheckinStatusText({ ...baseView, state: 'signed', auto: { enabled: true, date: '2026-12-29', attempts: 0, lastAttemptAt: 0, done: true, outcome: 'already', reason: null } }, t)
    expect(manualDone?.text).toBe('今日已签到')

    expect(autoCheckinStatusText({ ...baseView, auto: { enabled: false, date: '2026-12-29', attempts: 0, lastAttemptAt: 0, done: false, outcome: null, reason: null } }, t)).toBeNull()
  })
})
