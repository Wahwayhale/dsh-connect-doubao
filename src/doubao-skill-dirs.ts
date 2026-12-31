import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

/** Keep CLI precedence, resolve aliases and ignore files, broken links and missing directories. */
export function normalizeSkillDirs(extraSkillDirs: readonly string[] | undefined): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  if (!Array.isArray(extraSkillDirs)) return dirs
  for (const raw of extraSkillDirs) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const dir = raw.trim()
    try {
      const path = /^~(?:[\\/]|$)/.test(dir) ? homedir() + dir.slice(1) : dir
      const resolved = realpathSync.native(resolve(path))
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(key) || !statSync(resolved).isDirectory()) continue
      seen.add(key)
      dirs.push(resolved)
    } catch { /* inaccessible or removed since configuration */ }
  }
  return dirs
}

export function buildSkillDirArgs(extraSkillDirs: readonly string[] | undefined): string[] {
  return normalizeSkillDirs(extraSkillDirs).flatMap(dir => ['--skill-dir', dir])
}
