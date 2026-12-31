/**
 * Where the Doubao app keeps its Chromium profile.
 *
 * The app installs wherever the user wants (`E:\Doubao` is normal), but its
 * profile normally lands under `%LOCALAPPDATA%\Doubao\User Data`. Plenty of
 * people move it — the installer offers a "data directory" choice, and some
 * move it after the fact to keep C: small. A hardcoded `AppData` path then
 * fails with "profile not found" on an otherwise perfectly working install.
 *
 * Diagnostics prefer the effective host setting, then DSH_DOUBAO_PROFILE,
 * AppData, the running client's command line, and finally a bounded scan.
 * Single-result lookups stop at the first match. Full enumeration also
 * includes live process paths so a stale AppData copy cannot hide them.
 * The directory marker is not a login source: web sign-in is stored separately.
 *
 * @module dsh-connect-doubao/profile
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

/** Where a candidate path came from. Reported by `doctor` so failures are diagnosable. */
export type ProfileSource = 'manual' | 'env' | 'process' | 'appdata' | 'scan'

export interface DoubaoProfileLocation {
  /** Absolute path of the `User Data` directory (the one containing `Default`). */
  dir: string
  source: ProfileSource
}

export interface ProfileProbeDeps {
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Defaults to `process.platform`. */
  platform?: string
  /** Overrides the `powershell.exe` probe. Returns raw command lines. */
  processCommandLines?: () => string[]
  /** Directories to append `Doubao/User Data` to. Defaults to LOCALAPPDATA/APPDATA/C:\Users\*. */
  appDataBases?: string[]
  /** Drive roots for the fallback scan. Defaults to every existing `X:\`. */
  scanRoots?: string[]
  /** Wall-clock budget for the scan, in ms. Defaults to 1500. */
  scanBudgetMs?: number
  /** Injectable clock, for tests. */
  now?: () => number
  /** Overrides {@link setProfileOverride}, for tests. */
  manual?: string
}

/** Env var a user can set to point at their profile (the folder holding `Default`). */
export const PROFILE_ENV = 'DSH_DOUBAO_PROFILE'

/** Standalone setting, visible whenever no plugin owns the override. */
let manualOverride: string | undefined
const profileMounts: Array<{ dir: string | undefined; onAccountChange: () => void }> = []

/** Set the standalone profile, or restore automatic detection with an empty or invalid path. */
export function setProfileOverride(raw: string | undefined): void {
  manualOverride = resolveUserProvided(raw ?? '')
}

/** An explicit automatic selection on the top mount also masks older choices. */
export function currentProfileOverride(): string | undefined {
  const top = profileMounts.at(-1)
  return top ? top.dir : manualOverride
}

/** Compare validated Windows directories, not the spelling used in the picker. */
function profileKey(dir: string): string {
  return dir.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')
}

/** Newest live mount wins. Updating a covered mount never changes its priority. */
export function mountProfileOverride(
  raw: string | undefined,
  onAccountChange: () => void,
): { update(raw: string | undefined): void; dispose(): void } {
  const mount = { dir: resolveUserProvided(raw ?? ''), onAccountChange }
  function notifyIfChanged(previous: string | undefined): void {
    const next = currentProfileOverride()
    if (previous === next || (previous && next && profileKey(previous) === profileKey(next))) return
    // The callback broadcasts globally. Use the surviving owner, or the last one on final release.
    const notify = profileMounts.at(-1)?.onAccountChange ?? onAccountChange
    notify()
  }

  const previous = currentProfileOverride()
  profileMounts.push(mount)
  try {
    notifyIfChanged(previous)
  } catch (error) {
    // A failed mount never returns its disposer.
    profileMounts.splice(profileMounts.indexOf(mount), 1)
    throw error
  }
  return {
    update(raw) {
      if (!profileMounts.includes(mount)) return
      const before = currentProfileOverride()
      mount.dir = resolveUserProvided(raw ?? '')
      notifyIfChanged(before)
    },
    dispose() {
      const index = profileMounts.indexOf(mount)
      if (index < 0) return
      const before = currentProfileOverride()
      profileMounts.splice(index, 1)
      notifyIfChanged(before)
    },
  }
}

/** A directory is a profile only if the cookie jar is really there. */
export function looksLikeProfile(dir: string): boolean {
  return existsSync(join(dir, 'Default', 'Network', 'Cookies'))
}

/**
 * Resolve one user-supplied path.
 *
 * Accepts either the `User Data` directory itself or its parent (`E:\Doubao`),
 * because both are reasonable readings of "where my data is".
 */
export function resolveUserProvided(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^"|"$/g, '')
  if (trimmed === '') return undefined
  if (looksLikeProfile(trimmed)) return trimmed
  const nested = join(trimmed, 'User Data')
  if (looksLikeProfile(nested)) return nested
  return undefined
}

/**
 * Pull `--user-data-dir=` out of one command line.
 *
 * The argument arrives in two shapes and both occur in real Doubao output:
 *
 *   --user-data-dir=C:\path\to\User Data        (cut at whitespace)
 *   "--user-data-dir=C:\path with space"        (quoted as a whole)
 *
 * An empty value is treated as absent: `--user-data-dir=""` means "use the
 * Chromium default", not "the current directory".
 */
export function extractUserDataDir(commandLine: string): string | undefined {
  const key = '--user-data-dir='
  const at = commandLine.indexOf(key)
  if (at < 0) return undefined
  const start = at + key.length
  let value: string
  if (commandLine[start] === '"') {
    // `--user-data-dir="C:\..."` — the value itself is quoted.
    const end = commandLine.indexOf('"', start + 1)
    if (end < 0) return undefined
    value = commandLine.slice(start + 1, end)
  } else if (commandLine[at - 1] === '"') {
    // `"--user-data-dir=C:\..."` — the whole argument is quoted.
    const end = commandLine.indexOf('"', start)
    if (end < 0) return undefined
    value = commandLine.slice(start, end)
  } else {
    const end = commandLine.indexOf(' ', start)
    value = end < 0 ? commandLine.slice(start) : commandLine.slice(start, end)
  }
  const cleaned = value.trim()
  return cleaned === '' ? undefined : cleaned
}

/**
 * Read the live client's `--user-data-dir`, if the client is running.
 *
 * `Get-CimInstance` rather than `Get-Process`: the latter only exposes
 * `CommandLine` on PowerShell 7, and Windows still ships 5.1.
 */
function probeProcessCommandLines(): string[] {
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='Doubao.exe'\" | ForEach-Object { $_.CommandLine }"
  try {
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 8000, windowsHide: true },
    )
    if (result.status !== 0 || typeof result.stdout !== 'string') return []
    return result.stdout.split(/\r?\n/).filter((line) => line.trim() !== '')
  } catch {
    return []
  }
}

/** Default AppData candidates: the documented layout, plus every user profile. */
function defaultAppDataBases(env: NodeJS.ProcessEnv): string[] {
  const bases = [env.LOCALAPPDATA, env.APPDATA].filter(
    (entry): entry is string => typeof entry === 'string' && entry !== '',
  )
  const candidates = bases.map((base) => join(base, 'Doubao', 'User Data'))
  // Roaming first, then every other user's Local: a second account on the same
  // machine is a real setup, and `C:\Users` is cheap to list.
  const usersRoot = 'C:\\Users'
  if (existsSync(usersRoot)) {
    try {
      for (const user of readdirSync(usersRoot)) {
        candidates.push(join(usersRoot, user, 'AppData', 'Local', 'Doubao', 'User Data'))
      }
    } catch {
      /* unreadable C:\Users — nothing to add */
    }
  }
  return candidates
}

/** Directories that never contain a Doubao profile and are expensive to walk. */
const SCAN_SKIP = new Set([
  'windows',
  'windows.old',
  '$recycle.bin',
  'system volume information',
  'node_modules',
  '.git',
  'programdata',
  'recovery',
  'perflogs',
  'msocache',
])

/** Every existing fixed-drive root, `C:\` style. */
function defaultScanRoots(): string[] {
  const roots: string[] = []
  for (let code = 65 /* A */; code <= 90 /* Z */; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    if (existsSync(root)) roots.push(root)
  }
  return roots
}

/**
 * Bounded breadth-first search for a `User Data\Default\Network\Cookies`.
 *
 * Depth 4 covers `D:\Doubao\User Data` (2) and `D:\Apps\Doubao\User Data` (3)
 * with slack, and a directory-name check keeps it from examining every file.
 * The clock check runs per directory so a sprawling D: cannot stall startup.
 */
function scanForProfiles(
  roots: string[],
  budgetMs: number,
  now: () => number,
): DoubaoProfileLocation[] {
  const deadline = now() + budgetMs
  const found: DoubaoProfileLocation[] = []
  const seen = new Set<string>()
  const queue: Array<{ dir: string; depth: number }> = roots.map((root) => ({ dir: root, depth: 0 }))
  while (queue.length > 0) {
    if (now() > deadline) break
    const item = queue.shift()
    if (item === undefined) break
    let entries
    try {
      entries = readdirSync(item.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name.toLowerCase()
      if (SCAN_SKIP.has(name)) continue
      const child = join(item.dir, entry.name)
      const key = child.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (looksLikeProfile(child)) {
        found.push({ dir: child, source: 'scan' })
        continue
      }
      if (item.depth + 1 < 4) queue.push({ dir: child, depth: item.depth + 1 })
    }
  }
  return found
}

/** Ordered, case-insensitive discovery shared by the single and list APIs. */
function discoverProfiles(deps: ProfileProbeDeps, firstOnly: boolean): DoubaoProfileLocation[] {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return []
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now
  const out: DoubaoProfileLocation[] = []
  const seen = new Set<string>()
  const push = (dir: string | undefined, source: ProfileSource): void => {
    if (dir === undefined) return
    const key = profileKey(dir)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ dir, source })
  }

  // Revalidate stored choices: the directory may have moved since mounting.
  const manual = deps.manual ?? currentProfileOverride()
  if (manual !== undefined) push(resolveUserProvided(manual), 'manual')
  if (firstOnly && out.length) return out

  // 1. explicit environment variable
  const override = env[PROFILE_ENV]
  if (typeof override === 'string') push(resolveUserProvided(override), 'env')
  if (firstOnly && out.length) return out

  // 2. the documented layout
  for (const base of deps.appDataBases ?? defaultAppDataBases(env)) {
    if (looksLikeProfile(base)) push(base, 'appdata')
    if (firstOnly && out.length) return out
  }

  // 3. the running client tells us where it really lives
  const lines = deps.processCommandLines ? deps.processCommandLines() : probeProcessCommandLines()
  for (const line of lines) {
    const dir = extractUserDataDir(line)
    if (dir !== undefined && looksLikeProfile(dir)) push(dir, 'process')
    if (firstOnly && out.length) return out
  }

  // 4. last resort: walk the drives
  if (out.length === 0) {
    const roots = deps.scanRoots ?? defaultScanRoots()
    for (const hit of scanForProfiles(roots, deps.scanBudgetMs ?? 1500, now)) push(hit.dir, hit.source)
  }

  return out
}

/** All plausible profiles, best first, with a drive scan only as a last resort. */
export function listDoubaoProfiles(deps: ProfileProbeDeps = {}): DoubaoProfileLocation[] {
  return discoverProfiles(deps, false)
}

/** Best guess for the profile directory, or `undefined`. */
export function findDoubaoUserDataDir(deps: ProfileProbeDeps = {}): string | undefined {
  return discoverProfiles(deps, true)[0]?.dir
}

/** Where the profile was found and how — what `doctor` prints. */
export function describeProfileLocation(deps: ProfileProbeDeps = {}): string {
  const profile = discoverProfiles(deps, true)[0]
  return profile === undefined ? '<not found>' : `${profile.dir} (via ${profile.source})`
}
