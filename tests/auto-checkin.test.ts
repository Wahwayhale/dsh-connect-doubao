import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_ATTEMPTS, registerAutoCheckin } from '../src/doubao-auto-checkin.ts'

/** Beijing 2026-12-11 10:00 (UTC+8), i.e. past the 09:00 start gate. */
const BEIJING_10AM = Date.parse('2026-12-11T02:00:00Z')
/** Beijing 2026-12-11 03:00 — before the start gate. */
const BEIJING_3AM = Date.parse('2026-12-10T19:00:00Z')
const HOUR = 60 * 60 * 1000

function okSignin() {
  return vi.fn().mockResolvedValue({
    ok: true, alreadySigned: false, rewardAmount: 60,
    continuousDays: 1, date: '2026-12-11', reason: null, detail: null,
  })
}

describe('auto checkin scheduler', () => {
  it('does nothing before the 09:00 gate', async () => {
    const signin = okSignin()
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => BEIJING_3AM })
    await handle.tick()
    expect(signin).not.toHaveBeenCalled()
    expect(handle.state().attempts).toBe(0)
    handle.dispose()
  })

  it('signs in once after the gate and settles the day', async () => {
    const signin = okSignin()
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => BEIJING_10AM })
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    expect(handle.state().outcome).toBe('signed')
    expect(handle.state().done).toBe(true)

    // A second tick the same day must not sign again.
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    handle.dispose()
  })

  it('does nothing at all while the switch is off', async () => {
    const signin = okSignin()
    let enabled = false
    const handle = registerAutoCheckin({ enabled: () => enabled, signin, now: () => BEIJING_10AM })
    await handle.tick()
    expect(signin).not.toHaveBeenCalled()

    // Flipping the switch is picked up live, without recreating the handle.
    enabled = true
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    handle.dispose()
  })

  it('skips scheduled ticks during a risk cooldown without spending attempts', async () => {
    const signin = okSignin()
    let paused = true
    const handle = registerAutoCheckin({ enabled: () => true, signin, paused: () => paused, now: () => BEIJING_10AM })
    await handle.tick()
    expect(signin).not.toHaveBeenCalled()
    expect(handle.state().attempts).toBe(0)
    expect(handle.state().done).toBe(false)

    // Once the pause is over the same day's budget is still intact.
    paused = false
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    expect(handle.state().outcome).toBe('signed')
    handle.dispose()
  })

  it('waits an hour before retrying a transient failure', async () => {
    let now = BEIJING_10AM
    const signin = vi.fn().mockResolvedValue({
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: 'upstream_error', detail: null,
    })
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    expect(handle.state().done).toBe(false)

    // Ten minutes later: still inside the retry interval.
    now += 10 * 60 * 1000
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)

    now += HOUR
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(2)
    handle.dispose()
  })

  it('stops the day on a failure a retry cannot fix', async () => {
    const signin = vi.fn().mockResolvedValue({
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: 'login_expired', detail: null,
    })
    let now = BEIJING_10AM
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    await handle.tick()
    expect(handle.state().done).toBe(true)

    // An expired session stays expired; hammering it would only look like abuse.
    now += 2 * HOUR
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    handle.dispose()
  })

  it('stops the day on client_required (710010702) without hourly retries', async () => {
    const signin = vi.fn().mockResolvedValue({
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: 'client_required', detail: 'code 710010702',
    })
    let now = BEIJING_10AM
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    await handle.tick()
    expect(handle.state().done).toBe(true)
    expect(handle.state().outcome).toBe('failed')
    expect(handle.state().reason).toBe('client_required')

    now += 2 * HOUR
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(1)
    handle.dispose()
  })

  it('gives up after the attempt cap', async () => {
    let now = BEIJING_10AM
    const signin = vi.fn().mockResolvedValue({
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: 'upstream_error', detail: null,
    })
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      await handle.tick()
      now += HOUR
    }
    expect(signin).toHaveBeenCalledTimes(MAX_ATTEMPTS)
    expect(handle.state().done).toBe(true)
    handle.dispose()
  })

  it('resets its budget on a new Beijing day', async () => {
    const signin = okSignin()
    let now = BEIJING_10AM
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    await handle.tick()
    expect(handle.state().done).toBe(true)

    // Next day at 10:00 Beijing.
    now += 24 * HOUR
    await handle.tick()
    expect(signin).toHaveBeenCalledTimes(2)
    handle.dispose()
  })

  it('survives a thrown sign-in without wedging the scheduler', async () => {
    let now = BEIJING_10AM
    const signin = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        ok: true, alreadySigned: false, rewardAmount: 60,
        continuousDays: 1, date: '2026-12-11', reason: null, detail: null,
      })
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    await handle.tick()
    expect(handle.state().done).toBe(false)

    now += HOUR
    await handle.tick()
    expect(handle.state().outcome).toBe('signed')
    handle.dispose()
  })

  it('settles IMMEDIATELY with outcome=failed and reason when attempt cap is hit (no extra hour wait)', async () => {
    let now = BEIJING_10AM
    const onSettled = vi.fn()
    const signin = vi.fn().mockResolvedValue({
      ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
      date: null, reason: 'network_error', detail: null,
    })
    const handle = registerAutoCheckin({ enabled: () => true, signin, onSettled, now: () => now })
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await handle.tick()
      now += HOUR
    }
    // Settled right on the 3rd failing attempt (before advancing clock past it).
    const st = handle.state()
    expect(st.done).toBe(true)
    expect(st.outcome).toBe('failed')
    expect(st.reason).toBe('network_error')
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled.mock.calls[0]![0]).toMatchObject({ outcome: 'failed', reason: 'network_error', attempts: MAX_ATTEMPTS })
    handle.dispose()
  })

  it('syncs a manual sign-in via markSigned so scheduler never re-pings that hour', async () => {
    let now = BEIJING_10AM
    const signin = okSignin()
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
    // Manual click succeeded in the card before auto tick ran.
    handle.markSigned('signed')
    await handle.tick()
    now += 3 * HOUR
    await handle.tick()
    expect(signin).not.toHaveBeenCalled()
    expect(handle.state().done).toBe(true)
    expect(handle.state().outcome).toBe('signed')
    handle.dispose()
  })

  it('persists attempt count & settled state across scheduler restarts (HMR / DSH restart)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'doubao-autocheckin-'))
    const stateFile = join(dir, 'state.json')
    try {
      let now = BEIJING_10AM
      const failSignin = vi.fn().mockResolvedValue({
        ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null,
        date: null, reason: 'upstream_error', detail: null,
      })
      const h1 = registerAutoCheckin({ enabled: () => true, signin: failSignin, now: () => now, stateFile })
      await h1.tick()
      h1.dispose()
      expect(failSignin).toHaveBeenCalledTimes(1)

      // Restart 10 minutes later: attempt count and hourly cooldown must survive.
      now += 10 * 60 * 1000
      const h2 = registerAutoCheckin({ enabled: () => true, signin: failSignin, now: () => now, stateFile })
      expect(h2.state().attempts).toBe(1)
      await h2.tick()
      expect(failSignin).toHaveBeenCalledTimes(1) // still inside cooldown — did not reset attempts
      now += HOUR
      await h2.tick()
      expect(failSignin).toHaveBeenCalledTimes(2)
      h2.dispose()

      // Settled state also survives restart (no redundant call on next boot).
      const okSigninMock = okSignin()
      const h3 = registerAutoCheckin({ enabled: () => true, signin: okSigninMock, now: () => now, stateFile: join(dir, 'done.json') })
      h3.markSigned('signed')
      h3.dispose()
      const h4 = registerAutoCheckin({ enabled: () => true, signin: okSigninMock, now: () => now, stateFile: join(dir, 'done.json') })
      await h4.tick()
      expect(okSigninMock).not.toHaveBeenCalled()
      expect(h4.state().done).toBe(true)
      h4.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs an initial catch-up tick shortly after start without waiting a full minute', async () => {
    const signin = okSignin()
    const handle = registerAutoCheckin({ enabled: () => true, signin, initialDelayMs: 15 })
    expect(signin).not.toHaveBeenCalled()
    await new Promise((r) => setTimeout(r, 50))
    expect(signin).toHaveBeenCalledTimes(1)
    handle.dispose()
  })
})
