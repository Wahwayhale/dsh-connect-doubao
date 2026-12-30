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
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { doubaoSignin, type DoubaoAutoCheckinStatus } from './doubao-checkin.ts'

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

function beijingDate(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Fresh state for a date that has not been attempted yet. */
function freshState(date: string): DayState {
  return { date, attempts: 0, lastAttemptAt: 0, done: false, outcome: null, reason: null }
}

export function defaultAutoCheckinStateFile(): string {
  return join(homedir(), '.dsh', 'dsh-connect-doubao-autocheckin.json')
}

function loadPersistedState(file: string, today: string): DayState | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    const r = parsed as Record<string, unknown>
    if (r['date'] !== today || typeof r['date'] !== 'string') return undefined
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
  } catch {
    return undefined
  }
}

function savePersistedState(file: string, state: DayState): void {
  const temp = `${file}.${process.pid.toString()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temp, JSON.stringify(state), 'utf8')
    renameSync(temp, file)
  } catch {
    try { unlinkSync(temp) } catch { /* ignore */ }
  }
}

export interface AutoCheckinHandle {
  /** Stop the timer. Safe to call more than once. */
  dispose: () => void
  /** Current day state, for diagnostics. */
  state: () => DayState
  /** Run one tick now, bypassing the interval. Used by tests and the card. */
  tick: () => Promise<DayState>
  /** Record a manual sign-in from the card so the scheduler won't re-ping today. */
  markSigned: (outcome: 'signed' | 'already') => void
}

export interface AutoCheckinOptions {
  /**
   * Whether the feature is currently enabled. Read on every tick rather than
   * captured, so flipping the switch takes effect without a restart.
   */
  enabled: () => boolean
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
  /** State persistence path; defaults to `~/.dsh/...` with real clock, `false` otherwise. */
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
  // so unit tests can never read or overwrite the user's real ~/.dsh state file.
  const isRealRuntime = options.signin === undefined && options.now === undefined
  const stateFile = options.stateFile !== undefined
    ? options.stateFile
    : isRealRuntime ? defaultAutoCheckinStateFile() : false

  let state = freshState(beijingDate(now()))
  if (typeof stateFile === 'string') {
    state = loadPersistedState(stateFile, beijingDate(now())) ?? state
  }
  let running = false

  const persist = (): void => {
    if (typeof stateFile === 'string') savePersistedState(stateFile, state)
  }

  const settle = (outcome: 'signed' | 'already' | 'failed', reason: string | null): void => {
    state.outcome = outcome
    state.done = true
    state.reason = reason
    persist()
    try { options.onSettled?.(state) } catch { /* listener must not break scheduler */ }
  }

  const tick = async (): Promise<DayState> => {
    const current = now()
    const date = beijingDate(current)
    // A new Beijing day resets the budget; nothing else has to run at midnight.
    if (state.date !== date) {
      state = freshState(date)
      persist()
    }

    if (!options.enabled()) return state
    if (state.done) return state
    if (running) return state
    if (options.paused?.() === true) return state

    const hour = new Date(current + 8 * 3600 * 1000).getUTCHours()
    if (hour < START_HOUR) return state
    if (state.attempts >= MAX_ATTEMPTS) {
      settle('failed', state.reason ?? 'upstream_error')
      return state
    }
    if (state.attempts > 0 && current - state.lastAttemptAt < RETRY_INTERVAL_MS) return state

    running = true
    state.attempts += 1
    state.lastAttemptAt = current
    try {
      const result = await signin()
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
      // Network/DNS/TLS throw — transient, retry next hour unless cap reached.
      state.reason = 'network_error'
      if (state.attempts >= MAX_ATTEMPTS) {
        settle('failed', 'network_error')
      } else {
        persist()
      }
    } finally {
      running = false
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
      clearInterval(timer)
      if (initialTimer !== undefined) clearTimeout(initialTimer)
    },
    state: () => state,
    tick,
    markSigned: (outcome) => {
      // Only settles if the state still belongs to today (guard midnight crossover).
      const today = beijingDate(now())
      if (state.date !== today) state = freshState(today)
      state.outcome = outcome
      state.done = true
      state.reason = null
      persist()
    },
  }
}

export type { DoubaoAutoCheckinStatus }
