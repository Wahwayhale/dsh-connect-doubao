/**
 * Shared DeepSeek Harness home directory resolution.
 *
 * Matches `@deepseek-ai/dsh-home-paths`:
 *   - Non-blank `$DSH_HOME` wins over the default `~/.dsh` under the OS home.
 *   - Unset, empty, or whitespace-only `$DSH_HOME` falls back to `~/.dsh`, so
 *     a blank override never resolves to the current working directory.
 *   - Leading `~`, `~/`, and `~\` expand against the OS home; named-user forms
 *     such as `~alice/...` are left untouched.
 *   - The result is always normalized to an absolute path via `path.resolve()`.
 *
 * @module dsh-connect-doubao/dsh-home
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Directory name for the default DeepSeek Harness home under the OS home. */
export const DSH_HOME_DIR_NAME = '.dsh'

/** Environment variable that overrides the default DeepSeek Harness home. */
export const DSH_HOME_ENV = 'DSH_HOME'

/**
 * Expand bare `~`, `~/...`, and `~\...` prefixes against the OS home.
 * Named-user forms such as `~alice/...` pass through unchanged.
 */
export function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Resolve the DeepSeek Harness home directory (`$DSH_HOME`, or `~/.dsh`).
 *
 * An unset, empty, or whitespace-only `DSH_HOME` is treated as unset.
 */
export function resolveDshHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = env[DSH_HOME_ENV]
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  const selected = trimmed.length > 0 ? trimmed : join(homedir(), DSH_HOME_DIR_NAME)
  return resolve(expandHomePath(selected))
}

/** Join path segments under the resolved DeepSeek Harness home directory. */
export function dshHomePath(...segments: string[]): string {
  return join(resolveDshHome(), ...segments)
}
