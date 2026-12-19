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
 *
 * The attempt counter is per Beijing date and resets with the date, so the
 * schedule self-heals at midnight without any cleanup.
 *
 * @module dsh-connect-doubao/auto-checkin
 */
import { doubaoSignin } from './doubao-checkin.ts'

/** First hour of the day a sign-in is attempted, Beijing time. */
export const START_HOUR = 9

/** Minimum gap between attempts. */
export const RETRY_INTERVAL_MS = 60 * 60 * 1000

/** Attempts allowed per Beijing date before the day is given up. */
export const MAX_ATTEMPTS = 3

/**
 * Failure classes that a later retry cannot fix.
 *
 * `login_expired` needs a human to scan a QR code; `risk_control` needs a
 * human to solve a slider. Retrying either is noise that also looks like
 * automation to the risk layer, so the day stops on the first one.
 */
const FATAL_REASONS = new Set(['login_expired', 'risk_control'])

/** What the scheduler remembers between ticks. */
interface DayState {
  /** Beijing date this state belongs to, `YYYY-MM-DD`. */
  date: string
  attempts: number
  /** Epoch ms of the last attempt. */
  lastAttemptAt: number
  /** Set once the day is settled, so later ticks do nothing. */
  done: boolean
  /** Last outcome, for the card to show. */
  outcome: 'signed' | 'already' | 'failed' | null
}

function beijingDate(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Fresh state for a date that has not been attempted yet. */
function freshState(date: string): DayState {
  return { date, attempts: 0, lastAttemptAt: 0, done: false, outcome: null }
}

export interface AutoCheckinHandle {
  /** Stop the timer. Safe to call more than once. */
  dispose: () => void
  /** Current day state, for diagnostics. */
  state: () => DayState
  /** Run one tick now, bypassing the interval. Used by tests and the card. */
  tick: () => Promise<DayState>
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
  /** Clock, injectable for tests. */
  now?: () => number
  /** Timer period. One minute is enough: the gate is hourly, not to the second. */
  intervalMs?: number
  /** Where to report a settled day. Never throws. */
  onSettled?: (state: DayState) => void
}

/**
 * Start the automatic sign-in scheduler.
 *
 * The returned handle must be disposed with the plugin fiber; the timer is
 * `unref`'d so it can never hold the host process open on shutdown.
 */
export function registerAutoCheckin(options: AutoCheckinOptions): AutoCheckinHandle {
  const now = options.now ?? Date.now
  const signin = options.signin ?? doubaoSignin
  let state = freshState(beijingDate(now()))
  let running = false

  const tick = async (): Promise<DayState> => {
    const current = now()
    const date = beijingDate(current)
    // A new Beijing day resets the budget; nothing else has to run at midnight.
    if (state.date !== date) state = freshState(date)

    if (!options.enabled()) return state
    if (state.done) return state
    if (running) return state
    if (options.paused?.() === true) return state

    const hour = new Date(current + 8 * 3600 * 1000).getUTCHours()
    if (hour < START_HOUR) return state
    if (state.attempts >= MAX_ATTEMPTS) {
      state.done = true
      options.onSettled?.(state)
      return state
    }
    if (state.attempts > 0 && current - state.lastAttemptAt < RETRY_INTERVAL_MS) return state

    running = true
    state.attempts += 1
    state.lastAttemptAt = current
    try {
      const result = await signin()
      if (result.ok) {
        state.outcome = result.alreadySigned ? 'already' : 'signed'
        state.done = true
        options.onSettled?.(state)
      } else if (result.reason !== null && FATAL_REASONS.has(result.reason)) {
        // A human is needed; stop rather than hammer the endpoint.
        state.outcome = 'failed'
        state.done = true
        options.onSettled?.(state)
      }
      // Any other failure stays open and is retried next hour.
    } catch {
      // A thrown call is transient by definition here (fetch/DNS/TLS); the
      // attempt was already counted, so the next tick waits an hour.
    } finally {
      running = false
    }
    return state
  }

  const timer = setInterval(() => { void tick() }, options.intervalMs ?? 60 * 1000)
  // Never keep the host process alive for a sign-in.
  timer.unref?.()

  return {
    dispose: () => { clearInterval(timer) },
    state: () => state,
    tick,
  }
}
