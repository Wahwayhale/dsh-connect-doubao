/** One daily snapshot for Settings, its header shortcut and the composer. */
import { DOUBAO_CHECKIN_PATH, type DoubaoCheckinView, type DoubaoSignedInView } from './contract.ts'

export function checkinState(view: DoubaoCheckinView | undefined) {
  const auto = view?.auto
  // A confirmed sign-in wins over a stale detail read or late rejection.
  if (view?.state === 'signed' || auto?.outcome === 'signed' || auto?.outcome === 'already') return 'signed'
  if (view?.reason === 'client_required' || auto?.reason === 'client_required') return 'client_required'
  return view?.state
}

const listeners = new Set<() => void>()
let snapshot: DoubaoCheckinView | undefined
let fetchedAt = 0
let reading: { force: boolean; promise: Promise<void> } | undefined
let writing = false
let revision = 0
let rollover: ReturnType<typeof setTimeout> | undefined

const DAY = 86_400_000
const beijingDay = (time: number) => Math.floor((time + 8 * 3_600_000) / DAY)

export function getCheckinSnapshot(): DoubaoCheckinView | undefined {
  return beijingDay(fetchedAt) === beijingDay(Date.now()) ? snapshot : undefined
}

// No polling. A mounted card only needs a new reading when its Beijing day ends.
function scheduleRollover(): void {
  clearTimeout(rollover)
  if (!snapshot || listeners.size === 0) return
  const midnight = (beijingDay(fetchedAt) + 1) * DAY - 8 * 3_600_000
  rollover = setTimeout(() => {
    // If the timer wins the race, this is already the pending request's recovery.
    void resetAndRead(reading || writing ? 'recovery' : 'normal')
  }, Math.max(0, midnight - Date.now()))
}

export function subscribeCheckin(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) scheduleRollover()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) clearTimeout(rollover)
  }
}

export function isCheckinBusy(): boolean {
  return writing
}

function notify(): void {
  for (const listener of listeners) listener()
}

function publish(view: DoubaoCheckinView | undefined): void {
  snapshot = view
  fetchedAt = Date.now()
  scheduleRollover()
  notify()
}

/** Invalidate outstanding reads AND writes before loading a different web account. */
export function resetCheckin(): void {
  ++revision
  reading = undefined
  writing = false
  publish(undefined)
}

export function refreshCheckin(force = false, maxAgeMs = 0): Promise<void> {
  return readCheckin(force ? 'forced' : 'normal', maxAgeMs)
}

function resetAndRead(mode: 'normal' | 'recovery'): Promise<void> {
  resetCheckin()
  return readCheckin(mode)
}

function readCheckin(mode: 'normal' | 'forced' | 'recovery', maxAgeMs = 0): Promise<void> {
  if (typeof fetch !== 'function' || writing) return Promise.resolve()
  const force = mode !== 'normal'
  // Only a forced read can supersede a normal one. Advancing revision drops its late result.
  if (reading && (!force || reading.force)) return reading.promise
  if (!force && getCheckinSnapshot() && Date.now() - fetchedAt < maxAgeMs) return Promise.resolve()
  const id = ++revision
  const day = beijingDay(Date.now())
  const promise = (async () => {
    try {
      const url = force ? `${DOUBAO_CHECKIN_PATH}?force=1` : DOUBAO_CHECKIN_PATH
      const response = await fetch(url, {
        method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' },
      })
      if (id !== revision) return
      const data = response.ok ? await response.json() as DoubaoCheckinView : undefined
      if (id !== revision) return
      if (response.status === 409 || day !== beijingDay(Date.now())) {
        // An explicit force still gets one recovery; a recovery never retries itself.
        if (mode !== 'recovery') await resetAndRead('recovery')
        return
      }
      if (typeof data?.state === 'string') publish(data)
    } catch {
      // A transient read failure must not re-enable a rejected sign-in.
    } finally {
      if (id === revision) reading = undefined
    }
  })()
  reading = { force, promise }
  return promise
}

export async function postCheckin(): Promise<DoubaoSignedInView | undefined> {
  const previous = getCheckinSnapshot()
  const state = checkinState(previous)
  if (writing || state === 'client_required' || state === 'signed') return undefined
  // A GET started before this click must not restore the old button afterwards.
  const id = ++revision
  reading = undefined
  const day = beijingDay(Date.now())
  writing = true
  notify()
  try {
    const response = await fetch(DOUBAO_CHECKIN_PATH, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-dsh-doubao-write': '1' },
      body: JSON.stringify({ action: 'signin' }),
    })
    if (id !== revision) return undefined
    const outcome = response.ok ? await response.json() as DoubaoSignedInView : undefined
    if (id !== revision) return undefined
    if (response.status === 409 || day !== beijingDay(Date.now())) {
      void resetAndRead('recovery')
      return undefined
    }
    if (!outcome) throw new Error('Sign-in unavailable')
    // Tell the caller as well as the store so the card skips its normal failure refresh.
    const result = !outcome.ok && outcome.auto?.reason === 'client_required'
      ? { ...outcome, reason: 'client_required' } : outcome
    // A rejected POST has no detail view. Keep the numbers and use the live
    // top-level scheduler status immediately, even when automation is off.
    if (result.ok || result.reason === 'client_required') {
      const view = result.view ?? previous ?? {
        ok: false, state: 'unknown', date: null, continuousDays: null, totalDays: null,
        rewardAmount: null, claimableCount: 0, totalEarned: null, reason: null, detail: null,
      }
      publish({
        ...view,
        ...(result.auto ? { auto: result.auto } : {}),
        ...(result.ok
          ? { state: 'signed', reason: null, continuousDays: result.continuousDays ?? view.continuousDays }
          : { reason: 'client_required' }),
      })
    }
    return result
  } catch (error) {
    if (id !== revision || day !== beijingDay(Date.now())) return undefined
    throw error
  } finally {
    if (id === revision) {
      writing = false
      notify()
    }
  }
}

export function setDoubaoCheckinSnapshotForTests(view: DoubaoCheckinView | undefined): void {
  resetCheckin()
  if (view) publish(view)
}
