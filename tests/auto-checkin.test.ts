import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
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

  it('persists a manual client-only refusal while disabled, then resets before the first tick of a new day', async () => {
    const stateFile = join(homedir(), 'test-client-only.json') // isolated by setup-env
    let now = BEIJING_10AM
    const signin = okSignin()
    const options = { stateFile, signin, now: () => now, initialDelayMs: 0 }
    const first = registerAutoCheckin({ ...options, enabled: () => false })
    first.markClientRequired()
    first.dispose()
    const next = registerAutoCheckin({ ...options, enabled: () => true })
    try {
      expect(await next.tick()).toMatchObject({ done: true, attempts: 0, lastAttemptAt: 0, outcome: 'failed', reason: 'client_required' })
      expect(signin).not.toHaveBeenCalled()
      now += 14 * HOUR // 00:00 in Beijing
      expect(next.state()).toMatchObject({ date: '2026-12-12', done: false, attempts: 0, outcome: null, reason: null })
      await next.tick()
      expect(signin).not.toHaveBeenCalled()
      now += 9 * HOUR
      expect(await next.tick()).toMatchObject({ outcome: 'signed', attempts: 1 })
      expect(signin).toHaveBeenCalledTimes(1)
    } finally {
      next.dispose()
    }
  })

  it('shares a client-only stop across live schedulers and does not let late failures undo it', async () => {
    const pending = Promise.withResolvers<never>()
    const signin = vi.fn(() => pending.promise)
    const options = {
      signin, enabled: () => true, now: () => BEIJING_10AM, initialDelayMs: 0,
      stateFile: join(homedir(), 'multi-mount.json'),
    }
    const first = registerAutoCheckin(options)
    const second = registerAutoCheckin(options)
    try {
      const running = first.tick()
      expect(await second.tick()).toMatchObject({ attempts: 1, done: false })
      second.markClientRequired()
      pending.reject(new Error('offline'))
      expect(await running).toMatchObject({ done: true, reason: 'client_required' })
      expect(await first.tick()).toMatchObject({ done: true, reason: 'client_required' })
      first.markSigned('already')
      expect(second.state()).toMatchObject({ done: true, outcome: 'already', reason: null })
      expect(signin).toHaveBeenCalledTimes(1)
    } finally { first.dispose(); second.dispose() }
  })

  it.each([true, false])('rechecks the real account after a startup DPAPI timeout (client-only: %s)', async (blocked) => {
    let now = BEIJING_10AM
    const stateFile = join(homedir(), `timed-out-${blocked}.json`)
    const options = { enabled: () => true, now: () => now, initialDelayMs: 0, stateFile }
    const expired = registerAutoCheckin({ ...options, signin: vi.fn().mockResolvedValue({ ok: false, reason: 'login_expired' }) })
    try { await expired.tick() } finally { expired.dispose() }
    if (blocked) {
      const previous = registerAutoCheckin({ ...options, accountId: () => 'web-user', signin: okSignin() })
      try { previous.markClientRequired() } finally { previous.dispose() }
    }
    const saved = readFileSync(stateFile, 'utf8')
    const accountId = vi.fn<() => string | null>().mockReturnValueOnce(null).mockReturnValue('web-user')
    const signin = okSignin()
    const handle = registerAutoCheckin({ ...options, accountId, signin })
    try {
      expect(await handle.tick()).toMatchObject({ done: false, reason: 'dpapi_timeout', attempts: 1 })
      now += HOUR / 2
      await handle.tick()
      expect(accountId).toHaveBeenCalledTimes(1)
      expect(signin).not.toHaveBeenCalled()
      expect(readFileSync(stateFile, 'utf8')).toBe(saved)
      now += HOUR / 2
      const result = await handle.tick()
      expect(result).toMatchObject(blocked ? { done: true, reason: 'client_required' } : { outcome: 'signed' })
      expect(signin).toHaveBeenCalledTimes(blocked ? 0 : 1)
      const { accounts } = JSON.parse(readFileSync(stateFile, 'utf8'))
      expect(accounts.default.reason).toBe('login_expired')
      expect(Object.keys(accounts)).toHaveLength(2)
    } finally { handle.dispose() }
  })

  it('migrates the current day’s flat record only once, before a web account switch', async () => {
    let user = 'first'
    const stateFile = join(homedir(), 'flat-day.json')
    writeFileSync(stateFile, JSON.stringify({
      date: '2026-12-11', attempts: 1, lastAttemptAt: BEIJING_10AM, done: true,
      outcome: 'failed', reason: 'client_required',
    }))
    const signin = okSignin()
    const handle = registerAutoCheckin({
      enabled: () => true, accountId: () => user, now: () => BEIJING_10AM, stateFile, signin,
    })
    try {
      expect((await handle.tick()).reason).toBe('client_required')
      user = 'second'
      handle.resetAccount()
      expect((await handle.tick()).outcome).toBe('signed')
      user = 'first'
      handle.resetAccount()
      expect(handle.state().reason).toBe('client_required')
      expect(signin).toHaveBeenCalledTimes(1)
    } finally { handle.dispose() }
  })

  it('keeps today’s refusal after the same web user signs in again without blocking another account', async () => {
    let user = 'private-user-A'
    let now = BEIJING_10AM
    const signin = okSignin()
    const accountId = vi.fn(() => user)
    const stateFile = join(homedir(), 'account-day.json')
    const options = { signin, accountId, stateFile, now: () => now, initialDelayMs: 0 }
    const disabled = registerAutoCheckin({ ...options, enabled: () => false })
    await disabled.tick()
    expect(accountId).not.toHaveBeenCalled()
    disabled.markClientRequired()
    disabled.dispose()
    const active = registerAutoCheckin({ ...options, enabled: () => true })
    try {
      active.resetAccount()
      expect(await active.tick()).toMatchObject({ reason: 'client_required', attempts: 0 })
      expect(signin).not.toHaveBeenCalled()
      user = 'private-user-B'
      active.resetAccount()
      expect(await active.tick()).toMatchObject({ outcome: 'signed', attempts: 1 })
      user = 'private-user-A'
      active.resetAccount()
      expect(await active.tick()).toMatchObject({ reason: 'client_required', attempts: 0 })
      expect(signin).toHaveBeenCalledTimes(1)
      const saved = readFileSync(stateFile, 'utf8')
      expect(saved).not.toContain('private-user')
      expect(Object.keys(JSON.parse(saved).accounts)).toHaveLength(2)
      expect(JSON.stringify(active.state())).not.toMatch(/private-user|[a-f0-9]{64}/)
      now += 24 * HOUR
      expect(await active.tick()).toMatchObject({ reason: null, attempts: 1, outcome: 'signed' })
      expect(signin).toHaveBeenCalledTimes(2)
      expect(Object.keys(JSON.parse(readFileSync(stateFile, 'utf8')).accounts)).toHaveLength(1)
    } finally { active.dispose() }
  })

  it('preserves a manual stop against a late error, and a confirmed sign-in against a late refusal', async () => {
    const pending = Promise.withResolvers<never>()
    const signin = vi.fn(() => pending.promise)
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => BEIJING_10AM })
    try {
      const running = handle.tick()
      handle.markClientRequired()
      pending.reject(new Error('offline'))
      expect(await running).toMatchObject({ attempts: 1, done: true, reason: 'client_required' })
      handle.markSigned('already')
      handle.markClientRequired()
      expect(await handle.tick()).toMatchObject({ outcome: 'already', reason: null, done: true })
      expect(signin).toHaveBeenCalledTimes(1)
    } finally { handle.dispose() }
  })

  it.each(['account', 'day'])('ignores an old automatic attempt after a %s change', async change => {
    let now = BEIJING_10AM
    const old = Promise.withResolvers<unknown>()
    const signin = okSignin().mockReturnValueOnce(old.promise)
    const onSettled = vi.fn()
    const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now, onSettled })
    try {
      const running = handle.tick()
      if (change === 'account') handle.resetAccount()
      else now += 24 * HOUR
      expect(handle.state()).toMatchObject({ attempts: 0, done: false, reason: null })
      const current = handle.tick()
      old.resolve({ ok: false, reason: 'client_required' })
      await Promise.all([running, current])
      expect(handle.state()).toMatchObject({ attempts: 1, outcome: 'signed', reason: null })
      expect(onSettled).toHaveBeenCalledTimes(1)
    } finally { handle.dispose() }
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

  it.each([
    { time: '08:59:59', clock: BEIJING_10AM - HOUR - 1000, calls: 0 },
    { time: '09:00:00', clock: BEIJING_10AM - HOUR, calls: 1 },
  ])('honours the Beijing start gate at $time on the initial catch-up tick', async ({ clock, calls }) => {
    vi.useFakeTimers({ now: clock })
    const signin = okSignin()
    const enabled = vi.fn(() => true)
    const handle = registerAutoCheckin({ enabled, signin, initialDelayMs: 15 })
    try {
      await vi.advanceTimersByTimeAsync(14)
      expect(enabled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(enabled).toHaveBeenCalledTimes(1)
      expect(signin).toHaveBeenCalledTimes(calls)
      expect(handle.state().attempts).toBe(calls)
    } finally {
      handle.dispose()
      vi.useRealTimers()
    }
  })
})
