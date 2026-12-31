import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Resolve the Harness data root, not a profile or the Doubao CLI installation. */
export function resolveDshHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const path = env.DSH_HOME?.trim()
  if (!path) return resolve(homedir(), '.dsh')
  // Expand only a standalone tilde or leading separator, never a named user.
  if (/^~(?:[\\/]|$)/.test(path)) return resolve(join(homedir(), path.slice(2)))
  return resolve(path)
}

// Credentials, pending renewals, the ledger and cloud links live for the module's
// lifetime. Never retarget just the files when the host mutates its environment.
const root = resolveDshHome()

export function dshHomePath(...segments: string[]): string {
  return join(root, ...segments)
}
