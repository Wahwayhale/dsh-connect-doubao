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

import { registerDoubaoCheckinRoute } from '../src/doubao-status.ts'
import { autoCheckinStatusText } from '../src/client/DoubaoQuotaCard.tsx'
import { translator, zh } from '../src/client/locales.ts'

const t = translator(zh)

afterEach(() => {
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
