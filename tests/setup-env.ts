/**
 * Keep the suite independent of the machine's real Doubao account.
 *
 * The risk-control circuit and the request throttle are PERSISTED/global state
 * with production defaults: on a machine that recently hit `710022004` every
 * test that streams a turn is blocked before its mocked fetch is reached, and
 * the 8s default interval times tests out. Tests must opt out explicitly
 * instead of inheriting whatever the account happens to be doing.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_DOUBAO_RISK_STATE_PATH = join(tmpdir(), `dsh-doubao-test-circuit-${process.pid}.json`)
process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
// No random gap in tests: timing assertions stay exact. The jitter itself is
// covered by a dedicated test that opts in.
process.env.DSH_DOUBAO_INTERVAL_JITTER_MS = '0'
// A test must never drive (or spawn) a real browser.
process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
// A test must never re-seal the user's real session with fixture cookies.
process.env.DSH_DOUBAO_DISABLE_RENEWAL_PERSIST = '1'
// Isolate from any machine-level DSH_HOME so tests default to their own
// temp HOME/USERPROFILE unless a test sets DSH_HOME explicitly.
delete process.env.DSH_HOME
// Staged inbound images go to a per-process temp dir, never the real workspace.
process.env.DSH_DOUBAO_IMAGE_DIR = join(tmpdir(), `dsh-doubao-test-images-${process.pid}`)
