/**
 * Automatic daily sign-in, driven from the HOST process.
 *
 * The timer lives here rather than in the browser card for one reason: the card
 * is a settings page. A user who closes the tab, or never opens it, still
 * expects an automatic sign-in to have run — a scheduler that only ticks while
 * a panel is on screen would be a promise the plugin cannot keep.
 *
 * SCHEDULE (Beijing time, UTC+8 — the day the campaign counts):
 *
 *   - Nothing happens before 09:00. Doubao publishes the day's task after the
 *     date rolls over, and a 00:00 attempt races that publication.
 *   - After 09:00, one attempt per hour, at most {@link MAX_ATTEMPTS} per day.
 *   - A successful or already-signed result stops the day.
 *   - A failure the clock cannot fix (expired session, risk challenge) also
 *     stops the day: retrying an expired session six times just burns requests.
 *   - Once the attempt cap is exhausted, the day settles IMMEDIATELY on the
 *     failing attempt with `outcome = 'failed'` (not one hour later with null).
 *
 * Day state is persisted to a tiny local JSON file so plugin hot-reloads and DSH
 * restarts do not reset the daily attempt budget or erase the outcome shown on
 * the card. State is also synced when the user signs in manually via the card.
 *
 * @module dsh-connect-doubao/auto-checkin
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import { beijingDate, doubaoSignin, type DoubaoAutoCheckinStatus } from './doubao-checkin.ts'

/** First hour of the day a sign-in is attempted, Beijing time. */
export const START_HOUR = 9

/** Minimum gap between attempts. */
export const RETRY_INTERVAL_MS = 60 * 60 * 1000

/** Attempts allowed per Beijing date before the day is given up. */
export const MAX_ATTEMPTS = 3

/** Default delay after scheduler start before the first catch-up tick. */
export const INITIAL_TICK_DELAY_MS = 3_000

/**
 * Failure classes that a later retry cannot fix.
 *
 * `login_expired` needs a human to scan a QR code; `risk_control` needs a
 * human to solve a slider. Retrying either is noise that also looks like
 * automation to the risk layer, so the day stops on the first one.
 */
const FATAL_REASONS = new Set(['login_expired', 'risk_control', 'client_required'])

/** What the scheduler remembers between ticks. */
export interface DayState {
  /** Beijing date this state belongs to, `YYYY-MM-DD`. */
  date: string
  attempts: number
  /** Epoch ms of the last attempt. */
  lastAttemptAt: number
  /** Set once the day is settled, so later ticks do nothing. */
  done: boolean
  /** Last outcome, for the card to show. */
  outcome: 'signed' | 'already' | 'failed' | null
  /** Last failure reason code (`login_expired` / `network_error` / ...), for UI & diagnostics. */
  reason: string | null
}

/** Fresh state for a date that has not been attempted yet. */
function freshState(date: string): DayState {
  return { date, attempts: 0, lastAttemptAt: 0, done: false, outcome: null, reason: null }
}

export function defaultAutoCheckinStateFile(): string {
  return dshHomePath('dsh-connect-doubao-autocheckin.json')
}

function dayStateOf(value: unknown, today: string): DayState | undefined {
  if (!value || typeof value !== 'object') return undefined
  const r = value as Record<string, unknown>
  if (r.date !== today) return undefined
  const attempts = typeof r['attempts'] === 'number' && Number.isFinite(r['attempts'])
    ? Math.max(0, Math.floor(r['attempts']))
    : 0
  const lastAttemptAt = typeof r['lastAttemptAt'] === 'number' && Number.isFinite(r['lastAttemptAt'])
    ? Math.max(0, r['lastAttemptAt'])
    : 0
  const done = r['done'] === true
  const outcome = r['outcome'] === 'signed' || r['outcome'] === 'already' || r['outcome'] === 'failed' ? r['outcome'] : null
  const reason = typeof r['reason'] === 'string' && r['reason'] !== '' ? r['reason'] : null
  return { date: today, attempts, lastAttemptAt, done, outcome, reason }
}

// Only retain the current Beijing day's records. The account key never enters
// DayState: the route spreads that object into a browser-visible response.
function readDay(file: string, date: string): Map<string, DayState> {
  const records = new Map<string, DayState>()
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.date !== date) return records
    if (data.accounts === undefined) {
      // Older versions saved a single flat record for the active account.
      const legacy = dayStateOf(data, date)
      if (legacy) records.set('legacy', legacy)
    } else {
      for (const [id, value] of Object.entries(data.accounts)) {
        if (id !== 'default' && !/^[a-f0-9]{64}$/.test(id)) continue
        const saved = dayStateOf(value, date)
        if (saved) records.set(id, saved)
      }
    }
  } catch { /* No readable state for today. */ }
  return records
}

function savePersistedState(file: string, key: string, state: DayState): void {
  const temp = `${file}.${process.pid.toString()}.tmp`
  try {
    const records = readDay(file, state.date)
    records.delete('legacy')
    records.set(key, state)
    const payload = { date: state.date, accounts: Object.fromEntries(records) }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    try { unlinkSync(temp) } catch { /* ignore */ }
  }
}

export interface AutoCheckinHandle {
  /** Stop the timer. Safe to call more than once. */
  dispose: () => void
  /** A different account needs its own daily retry budget. */
  resetAccount: () => void
  /** Current day state, for diagnostics. */
  state: () => DayState
  /** Run one tick now, bypassing the interval. Used by tests and the card. */
  tick: () => Promise<DayState>
  /** Record a manual sign-in from the card so the scheduler won't re-ping today. */
  markSigned: (outcome: 'signed' | 'already') => void
  /** A manual 710010702 stops the day without spending an automatic attempt. */
  markClientRequired: () => void
}

export interface AutoCheckinOptions {
  /**
   * Whether the feature is currently enabled. Read on every tick rather than
   * captured, so flipping the switch takes effect without a restart.
   */
  enabled: () => boolean
  /** Stable web user ID. Undefined means signed out; null means a temporary DPAPI timeout. */
  accountId?: () => string | undefined | null
  /** Sign-in implementation; injectable for tests. */
  signin?: typeof doubaoSignin
  /**
   * True while a local risk cooldown / request pause is active. A scheduled
   * sign-in must not poke upstream during it; the tick is skipped without
   * spending one of the day's attempts.
   */
  paused?: () => boolean
  /** Clock, injectable for tests (fake clocks disable file persistence by default). */
  now?: () => number
  /** Timer period. One minute is enough: the gate is hourly, not to the second. */
  intervalMs?: number
  /**
   * Delay after startup for the first catch-up tick (default 3s; <= 0 disables).
   * Cleared on dispose.
   */
  initialDelayMs?: number
  /** State persistence path; defaults to `$DSH_HOME/...` with real clock, `false` otherwise. */
  stateFile?: string | false
  /** Where to report a settled day. Never throws. */
  onSettled?: (state: DayState) => void
}

/**
 * Start the automatic sign-in scheduler.
 *
 * The returned handle must be disposed with the plugin fiber; timers are
 * `unref`'d so they can never hold the host process open on shutdown.
 */
export function registerAutoCheckin(options: AutoCheckinOptions): AutoCheckinHandle {
  const now = options.now ?? Date.now
  const signin = options.signin ?? doubaoSignin
  // Persist by default ONLY in real production wiring (no injected signin/clock).
  // Any test seam (`signin` or `now` override) defaults to pure in-memory state
  // so unit tests can never read or overwrite the user's real $DSH_HOME state file.
  const isRealRuntime = options.signin === undefined && options.now === undefined
  const stateFile = options.stateFile !== undefined
    ? options.stateFile
    : isRealRuntime ? defaultAutoCheckinStateFile() : false

  let state = freshState(beijingDate(now()))
  let account: string | undefined
  let reauthenticated = false
  let running: DayState | undefined
  let disposed = false

  const persist = (): void => {
    if (typeof stateFile === 'string' && account) savePersistedState(stateFile, account, state)
  }

  const due = (current: number) => !state.done
    && new Date(current + 8 * 3600 * 1000).getUTCHours() >= START_HOUR
    && (state.attempts === 0 || current - state.lastAttemptAt >= RETRY_INTERVAL_MS)

  // Resolve the web user lazily: mounting a disabled scheduler must not read
  // credentials. Re-read the small day file before dispatch and settlement so
  // a second mount cannot retry or overwrite a sibling's client-only refusal.
  const today = (current = now(), scheduled = false): DayState => {
    if (disposed) return state
    const date = beijingDate(current)
    if (state.date !== date) {
      state = freshState(date)
      account = undefined
    }
    if (typeof stateFile !== 'string') return state
    if (!account) {
      // Don't block on a new helper every minute while waiting for the next retry.
      if (scheduled && !due(current)) return state
      const id = options.accountId?.()
      // A timeout is not a sign-out. Never consume or overwrite the default
      // record while the real user's client-only restriction is still unknown.
      if (id === null) return state
      account = id ? createHash('sha256').update(`checkin\0${date}\0${id}`).digest('hex') : 'default'
    }
    const records = readDay(stateFile, date)
    const saved = records.get(account) ?? records.get('legacy')
    if (reauthenticated && (account === 'default' || saved?.reason === 'login_expired')) {
      // A fresh login can repair expired credentials, not client_required.
      persist()
    } else if (saved && (saved.done || (!state.done && saved.lastAttemptAt >= state.lastAttemptAt))) {
      Object.assign(state, saved)
      // Bind an old flat record once; it must not follow the next user who logs in.
      if (records.has('legacy')) persist()
    } else if (saved && state.reason === 'dpapi_timeout' && !state.done) {
      // A more recent local timeout must not reset an older per-user attempt budget.
      state.attempts = Math.max(state.attempts, saved.attempts)
    }
    reauthenticated = false
    return state
  }

  const record = (outcome: 'signed' | 'already' | 'failed', reason: string | null): void => {
    state.outcome = outcome
    state.done = true
    state.reason = reason
    persist()
  }

  const settle = (outcome: 'signed' | 'already' | 'failed', reason: string | null): void => {
    record(outcome, reason)
    try { options.onSettled?.(state) } catch { /* listener must not break scheduler */ }
  }

  const tick = async (): Promise<DayState> => {
    if (disposed || !options.enabled()) return state
    const current = now()
    today(current, true)
    if (!due(current) || running === state || options.paused?.() === true) return state
    if (state.attempts >= MAX_ATTEMPTS) {
      settle('failed', state.reason ?? 'upstream_error')
      return state
    }

    state.attempts += 1
    state.lastAttemptAt = current
    if (typeof stateFile === 'string' && !account) {
      // Keep only the local retry schedule until we can check the account's day file.
      state.reason = 'dpapi_timeout'
      if (state.attempts >= MAX_ATTEMPTS) settle('failed', state.reason)
      return state
    }

    // Identity, not just date, separates a same-day account switch. An old
    // attempt cannot settle or unlock its successor, even if it rejects late.
    const attempt = state
    running = attempt
    const stale = () => disposed || today() !== attempt
    persist() // Reserve the attempt before another live scheduler can dispatch.
    try {
      const result = await signin()
      // Only a confirmed success can supersede a concurrent manual rejection.
      if (stale() || (state.done && !(result.ok && state.reason === 'client_required'))) return state
      if (result.ok) {
        settle(result.alreadySigned ? 'already' : 'signed', null)
      } else if (result.reason !== null && FATAL_REASONS.has(result.reason)) {
        // A human is needed; stop rather than hammer the endpoint.
        settle('failed', result.reason)
      } else {
        state.reason = result.reason ?? 'upstream_error'
        if (state.attempts >= MAX_ATTEMPTS) {
          // Settle on the final failing attempt — never leave outcome=null an hour later.
          settle('failed', state.reason)
        } else {
          persist()
        }
      }
    } catch {
      if (stale() || state.done) return state
      // Network/DNS/TLS throw — transient, retry next hour unless cap reached.
      state.reason = 'network_error'
      if (state.attempts >= MAX_ATTEMPTS) {
        settle('failed', 'network_error')
      } else {
        persist()
      }
    } finally {
      if (running === attempt) running = undefined
    }
    return state
  }

  const timer = setInterval(() => { void tick() }, options.intervalMs ?? 60 * 1000)
  timer.unref?.()

  const initialDelay = options.initialDelayMs ?? INITIAL_TICK_DELAY_MS
  const initialTimer = initialDelay > 0
    ? setTimeout(() => { void tick() }, initialDelay)
    : undefined
  initialTimer?.unref?.()

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      clearInterval(timer)
      if (initialTimer !== undefined) clearTimeout(initialTimer)
    },
    resetAccount: () => {
      if (disposed) return
      state = freshState(beijingDate(now()))
      account = undefined
      reauthenticated = true
    },
    state: () => today(),
    tick,
    markSigned: (outcome) => {
      if (disposed) return
      today()
      if (state.outcome === 'signed' || state.outcome === outcome) return
      record(outcome, null)
    },
    markClientRequired: () => {
      if (disposed) return
      today()
      if (state.outcome === 'signed' || state.outcome === 'already' || state.reason === 'client_required') return
      record('failed', 'client_required')
    },
  }
}

export type { DoubaoAutoCheckinStatus }
