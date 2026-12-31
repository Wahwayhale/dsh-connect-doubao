/**
 * Tests for the plugin's own settings file.
 *
 * These matter more than the average unit test: this file is the ONLY place a
 * setting can be persisted (the host settings path is closed to this plugin —
 * see `src/doubao-store.ts`), so a regression here is the silent-revert bug
 * coming back.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  readStoredSettings,
  readVerifiedSettings,
  settingsFilePath,
  withStoredSettings,
  writeStoredSetting,
} from '../src/doubao-store.ts'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-store-'))
  file = join(dir, 'settings.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('readStoredSettings', () => {
  it('returns {} when the file does not exist', () => {
    expect(readStoredSettings(file)).toEqual({})
  })

  it('returns {} for corrupt JSON rather than throwing', () => {
    writeFileSync(file, '{not json', 'utf8')
    expect(readStoredSettings(file)).toEqual({})
  })

  it('keeps only recognised, correctly typed fields', () => {
    writeFileSync(file, JSON.stringify({
      enabledModelIds: ['0', 7, '3'],
      toolEmulation: 'yes',
      somethingElse: 'ignored',
    }), 'utf8')
    const stored = readStoredSettings(file)
    expect(stored.enabledModelIds).toEqual(['0', '3'])
    expect(stored.toolEmulation).toBeUndefined()
  })
})

describe('writeStoredSetting', () => {
  it('creates the file and the parent directory on first write', () => {
    const nested = join(dir, 'a', 'b', 'settings.json')
    writeStoredSetting('toolEmulation', true, nested)
    expect(readStoredSettings(nested)).toEqual({ toolEmulation: true })
  })

  it('merges into existing fields instead of replacing the object', () => {
    writeStoredSetting('enabledModelIds', ['0'], file)
    writeStoredSetting('toolEmulation', true, file)
    expect(readStoredSettings(file)).toEqual({ enabledModelIds: ['0'], toolEmulation: true })
  })

  it('overwrites the same field', () => {
    writeStoredSetting('toolEmulation', true, file)
    writeStoredSetting('toolEmulation', false, file)
    expect(readStoredSettings(file)).toEqual({ toolEmulation: false })
  })

  it('leaves no temp file behind', () => {
    writeStoredSetting('toolEmulation', true, file)
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('rejects an unknown field', () => {
    expect(() => { writeStoredSetting('nope', true, file) }).toThrow('not persistable')
  })

  it('rejects a wrong value type without touching the file', () => {
    writeStoredSetting('toolEmulation', true, file)
    expect(() => { writeStoredSetting('toolEmulation', 'true', file) }).toThrow('invalid value')
    expect(readStoredSettings(file)).toEqual({ toolEmulation: true })
  })

  it('rejects a non-string element in the model list', () => {
    expect(() => { writeStoredSetting('enabledModelIds', ['0', 3], file) }).toThrow('invalid value')
  })

  it('writes valid JSON that a fresh read can parse', () => {
    writeStoredSetting('enabledModelIds', ['0', '3'], file)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabledModelIds: ['0', '3'] })
  })
})

describe('syncDeleteCloudSessions persistence', () => {
  const enabled = { syncDeleteCloudSessions: true }

  it('inherits only an absent setting and keeps an explicit opt-out across unrelated writes', () => {
    expect(readVerifiedSettings(file).syncDeleteCloudSessions).toBeUndefined()
    expect(withStoredSettings(enabled, file).syncDeleteCloudSessions).toBe(true)
    writeStoredSetting('syncDeleteCloudSessions', false, file)
    writeStoredSetting('toolEmulation', true, file)
    expect(readVerifiedSettings(file)).toEqual({ syncDeleteCloudSessions: false, toolEmulation: true })
    expect(withStoredSettings(enabled, file).syncDeleteCloudSessions).toBe(false)
  })

  it.each(['true', 1, null, {}, ['yes']])('fails closed for malformed disk value %j even if the Loader enables deletion', value => {
    writeFileSync(file, JSON.stringify({ syncDeleteCloudSessions: value, toolEmulation: true }))
    expect(readVerifiedSettings(file)).toEqual({ syncDeleteCloudSessions: false, toolEmulation: true })
    expect(withStoredSettings(enabled, file).syncDeleteCloudSessions).toBe(false)
    writeStoredSetting('toolEmulation', false, file)
    expect(readVerifiedSettings(file).syncDeleteCloudSessions).toBe(false)
  })
})

describe('imageTextModelId persistence', () => {
  it('distinguishes a first run from an inaccessible settings file without blocking registration', () => {
    expect(readVerifiedSettings(file)).toEqual({})
    mkdirSync(file)
    expect(() => readVerifiedSettings(file)).toThrow('settings')
    expect(withStoredSettings({ enabledModelIds: ['chat'] }, file).enabledModelIds).toEqual(['chat'])
  })

  it.each(['{"imageTextModelId":"private', 'null', '[]', '3', '{"imageTextModelId":4}'])(
    'refuses to infer a default or overwrite unusable settings: %s', contents => {
      writeFileSync(file, contents)
      expect(() => readVerifiedSettings(file)).toThrow('settings')
      expect(() => writeStoredSetting('toolEmulation', true, file)).toThrow('settings')
      expect(() => writeStoredSetting('imageTextModelId', '', file)).toThrow('settings')
      expect(readFileSync(file, 'utf8')).toBe(contents)
      expect(readdirSync(dir)).toEqual(['settings.json'])
    },
  )

  it('keeps the exact ID and explicit reset across unrelated writes and config merges', () => {
    const base = { imageTextModelId: 'from-config' }
    writeStoredSetting('enabledModelIds', ['4'], file)
    expect(withStoredSettings(base, file).imageTextModelId).toBe('from-config')
    writeStoredSetting('imageTextModelId', 'person-A', file)
    writeStoredSetting('toolEmulation', false, file)
    const stored = { enabledModelIds: ['4'], imageTextModelId: 'person-A', toolEmulation: false }
    expect(readStoredSettings(file)).toEqual(stored)
    expect(withStoredSettings(base, file)).toMatchObject(stored)

    writeStoredSetting('imageTextModelId', '', file)
    writeStoredSetting('enabledModelIds', ['9'], file)
    const cleared = { ...stored, imageTextModelId: '', enabledModelIds: ['9'] }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(cleared)
    expect(withStoredSettings(base, file)).toMatchObject(cleared)
  })

  it.each(['image-gen', '  ', ' person-A ', '-x'])('retains invalid stored %j but refuses to write it anew', value => {
    writeFileSync(file, JSON.stringify({ imageTextModelId: value }), 'utf8')
    expect(readStoredSettings(file)).toEqual({ imageTextModelId: value })
    writeStoredSetting('toolEmulation', true, file)
    expect(withStoredSettings({}, file).imageTextModelId).toBe(value)
    expect(() => writeStoredSetting('imageTextModelId', value, file)).toThrow('invalid value')
    expect(readStoredSettings(file)).toEqual({ imageTextModelId: value, toolEmulation: true })
  })

  it('ignores non-string disk values rather than overriding a configured ID', () => {
    writeFileSync(file, JSON.stringify({ imageTextModelId: 4, toolEmulation: false }), 'utf8')
    expect(readStoredSettings(file)).toEqual({ toolEmulation: false })
    expect(withStoredSettings({ imageTextModelId: 'person-A' }, file).imageTextModelId).toBe('person-A')
  })
})

describe('withStoredSettings', () => {
  it('falls back to the Loader config when no file exists', () => {
    const merged = withStoredSettings({ enabledModelIds: ['0'], toolEmulation: true }, file)
    expect(merged).toEqual({
      enabledModelIds: ['0'], toolEmulation: true, profileDir: '', autoCheckin: false, syncDeleteCloudSessions: false,
    })
  })

  it('lets the file win over the Loader config', () => {
    // The file is the only place a write can land, so a disagreeing Loader
    // config is stale by definition — trusting it would resurrect the bug.
    writeStoredSetting('toolEmulation', false, file)
    const merged = withStoredSettings({ enabledModelIds: ['0'], toolEmulation: true }, file)
    expect(merged.toolEmulation).toBe(false)
    expect(merged.enabledModelIds).toEqual(['0'])
  })

  it('defaults automatic sign-in to OFF', () => {
    // Signing in spends the day's reward on a schedule nobody asked for, so the
    // absent case must read as off rather than as "not configured yet".
    const merged = withStoredSettings({}, file)
    expect(merged.autoCheckin).toBe(false)
  })

  it('persists the automatic sign-in switch', () => {
    writeStoredSetting('autoCheckin', true, file)
    expect(readStoredSettings(file)).toEqual({ autoCheckin: true })
    // A stored value beats the Loader's default.
    expect(withStoredSettings({ autoCheckin: false }, file).autoCheckin).toBe(true)
  })

  it('rejects a non-boolean automatic sign-in value', () => {
    expect(() => { writeStoredSetting('autoCheckin', 'yes', file) }).toThrow(/invalid value/)
  })

  it('stores and returns the manual profile directory', () => {
    writeStoredSetting('profileDir', 'D:/Doubao/User Data', file)
    expect(readStoredSettings(file)).toEqual({ profileDir: 'D:/Doubao/User Data' })
  })

  it('lets a stored profile directory win over the Loader config', () => {
    // A recorded pick is the one value we know reached disk, so a disagreeing
    // Loader entry is stale by definition.
    writeStoredSetting('profileDir', 'D:/Doubao/User Data', file)
    const merged = withStoredSettings({ profileDir: 'C:/stale' }, file)
    expect(merged.profileDir).toBe('D:/Doubao/User Data')
  })

  it('falls back to the Loader profile directory before the empty default', () => {
    const merged = withStoredSettings({ profileDir: 'E:/Doubao/User Data' }, file)
    expect(merged.profileDir).toBe('E:/Doubao/User Data')
  })

  it('treats a blank profile directory as unset so auto-detection resumes', () => {
    writeStoredSetting('profileDir', '', file)
    const merged = withStoredSettings({ profileDir: 'E:/Doubao/User Data' }, file)
    expect(merged.profileDir).toBe('')
  })

  it('rejects a non-string profile directory', () => {
    expect(() => { writeStoredSetting('profileDir', 42, file) }).toThrow('invalid value')
  })

  it('defaults to an empty model list, tools on and automatic discovery', () => {
    expect(withStoredSettings(undefined, file)).toEqual({
      enabledModelIds: [],
      toolEmulation: true,
      profileDir: '',
      autoCheckin: false,
      syncDeleteCloudSessions: false,
    })
  })
})

describe('settingsFilePath', () => {
  it('lives next to the credential cache under ~/.dsh', () => {
    expect(settingsFilePath()).toMatch(/[\\/]\.dsh[\\/]dsh-connect-doubao\.settings\.json$/)
  })
})
