/**
 * Opt-in, privacy-bounded diagnostics.
 *
 * Enable with `DSH_DOUBAO_DIAGNOSTICS=1`. Events are JSON lines appended to
 * `<DSH_HOME>/doubao-diagnostics.log` (created with mode 0600). When the flag
 * is unset every entry point returns before doing any work, so runtime
 * behavior is unchanged.
 *
 * Only counts, reason codes and numeric limits belong in an event. Never pass
 * prompt text, tool arguments, credentials, cookies, file paths or raw
 * upstream messages: this log is meant to be safe to attach to a bug report.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from './dsh-home.ts'

export const DIAGNOSTICS_ENV = 'DSH_DOUBAO_DIAGNOSTICS'
export const DIAGNOSTICS_LOG_FILE = 'doubao-diagnostics.log'

/** Field values are limited to small scalars and flat arrays of scalars. */
export type DiagnosticValue = string | number | boolean | null | undefined | readonly string[] | readonly number[]
export type DiagnosticFields = Record<string, DiagnosticValue>

/** True when opt-in diagnostics are enabled. Read per call so tests can flip it. */
export function diagnosticsEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env[DIAGNOSTICS_ENV] === '1'
}

const MAX_STRING = 120
const MAX_ARRAY = 32

function clip(text: string): string {
  return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…` : text
}

function sanitize(fields: DiagnosticFields): Record<string, string | number | boolean | null | Array<string | number>> {
  const out: Record<string, string | number | boolean | null | Array<string | number>> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue
    if (typeof value === 'string') out[key] = clip(value)
    else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value
    } else if (typeof value === 'boolean' || value === null) out[key] = value
    else if (Array.isArray(value)) {
      out[key] = value.slice(0, MAX_ARRAY).map((item) => typeof item === 'number' ? item : clip(String(item)))
    }
    // Anything else (nested objects, functions) is dropped: diagnostics never
    // carry arbitrary payloads.
  }
  return out
}

/** Append one diagnostic event. A no-op unless enabled; never throws. */
export function emitDiagnostic(event: string, fields: DiagnosticFields = {}): void {
  if (!diagnosticsEnabled()) return
  try {
    // `at` and `event` come last so a field of the same name cannot override them.
    const record = { ...sanitize(fields), at: new Date().toISOString(), event }
    const file = dshHomePath(DIAGNOSTICS_LOG_FILE)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  } catch {
    /* diagnostics must never break a request */
  }
}