/**
 * The plugin's OWN settings file.
 *
 * Why this exists instead of the host settings service.
 *
 * The Loader hands `apply` a config object and the host can write it back with
 * `settings.mutate`, but on DSH 0.2.1 that whole path is closed to THIS plugin
 * for a reason we could not fix from the outside: the plugin's fiber never
 * reaches ACTIVE (it sits at state 1 = LOADING, next to `hmr`, `credentials` and
 * `skill-mcp-manager`), so `entry.fiber.runtime.Config` is never populated.
 * `ConfigEditor.entries()` keeps the row, `describe()` filters it out, and
 * `mutate()` fails with
 *
 *   No configurable plugin entry "dsh-connect-doubao"
 *
 * which the card surfaced as `保存失败：namespace … missing from describe()`.
 * The observable consequence is that EVERY settings write for this plugin has
 * always been dropped — including the ones a user made by hand — so the switch
 * could never persist, whatever the schema said.
 *
 * Rather than fight a lifecycle we do not control, the two switches live in a
 * file this plugin owns. That is strictly more reliable than the host path:
 * the write is synchronous, atomic (write-temp-then-rename), and the read does
 * not depend on any host service being up.
 *
 * Precedence: the file WINS over the config the Loader passes in, because the
 * file is the only place a write can land. A host config that disagrees is
 * ignored on purpose — trusting it would resurrect the silent-revert bug.
 *
 * @module dsh-connect-doubao/store
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import {
  CARD_FIELDS, LOADER_DEFAULTS, PROFILE_DIR_FIELD, normalizeSettings, profileDirOf, validSetting, type DoubaoSettings,
} from './shared/settings.ts'

/** Absolute path of the settings file. Mirrors where the credential cache lives. */
export function settingsFilePath(): string {
  return dshHomePath('dsh-connect-doubao.settings.json')
}

const PERSISTABLE_FIELDS = new Set<string>([...CARD_FIELDS, PROFILE_DIR_FIELD])

/** Only ENOENT is a valid empty baseline. Never expose a path or JSON excerpt to the card. */
function readSettingsObject(path: string): Record<string, unknown> {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('Cannot read Doubao settings file')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Doubao settings file')
  return raw as Record<string, unknown>
}

/** Settings readback, writes and image dispatch must not mistake a failed read for a reset. */
export function readVerifiedSettings(path: string = settingsFilePath()): Partial<DoubaoSettings> {
  const raw = readSettingsObject(path)
  if ('imageTextModelId' in raw && typeof raw.imageTextModelId !== 'string') {
    throw new Error('Invalid imageTextModelId in Doubao settings file')
  }
  return normalizeSettings(raw)
}

/** Registration remains tolerant: a bad file must not take down ordinary chat. */
export function readStoredSettings(path: string = settingsFilePath()): Partial<DoubaoSettings> {
  try {
    return normalizeSettings(readSettingsObject(path))
  } catch {
    return {}
  }
}

/**
 * Merge persisted settings over the Loader-supplied config.
 *
 * Only recognised keys are carried, so a hand-edited file cannot inject an
 * unknown field into the live config object.
 */
export function withStoredSettings(config: unknown, path: string = settingsFilePath()): DoubaoSettings {
  const base = normalizeSettings(config)
  return {
    ...LOADER_DEFAULTS,
    ...base,
    enabledModelIds: base.enabledModelIds ?? [],
    profileDir: profileDirOf(base) ?? '',
    ...readStoredSettings(path),
  }
}

/**
 * Persist one field, atomically.
 *
 * Write-temp-then-rename rather than a direct write: a crash mid-write would
 * otherwise leave a truncated JSON file, and `readStoredSettings` would then
 * silently fall back to the Loader config — the exact "my setting vanished"
 * symptom this module exists to remove.
 */
export function writeStoredSetting(
  field: string,
  value: unknown,
  path: string = settingsFilePath(),
): void {
  if (!PERSISTABLE_FIELDS.has(field)) throw new Error(`field ${field} is not persistable`)
  if (!validSetting(field, value)) throw new Error(`invalid value for ${field}`)
  const next = { ...readVerifiedSettings(path), ...normalizeSettings({ [field]: value }) }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid.toString()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
  } catch (error: unknown) {
    // A leftover temp file would accumulate on every failed save.
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}
