import { describe, expect, it } from 'vitest'
import * as card from '../src/client/contract.ts'
import * as host from '../src/doubao-config.ts'
import * as shared from '../src/shared/settings.ts'

describe('shared settings contract', () => {
  it.each([
    ['enabledModelIds', host.ENABLED_MODEL_IDS_FIELD, card.DOUBAO_ENABLED_MODELS_FIELD],
    ['imageTextModelId', host.IMAGE_TEXT_MODEL_ID_FIELD, card.DOUBAO_IMAGE_TEXT_MODEL_ID_FIELD],
    ['toolEmulation', host.TOOL_EMULATION_FIELD, card.DOUBAO_TOOL_EMULATION_FIELD],
    ['autoCheckin', host.AUTO_CHECKIN_FIELD, card.DOUBAO_AUTO_CHECKIN_FIELD],
    ['syncDeleteCloudSessions', host.SYNC_DELETE_CLOUD_SESSIONS_FIELD, card.DOUBAO_SYNC_DELETE_CLOUD_SESSIONS_FIELD],
    ['showNonDoubaoTrigger', host.SHOW_NON_DOUBAO_TRIGGER_FIELD, card.DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD],
    ['lowPointsThresholdPercent', host.LOW_POINTS_THRESHOLD_FIELD, card.DOUBAO_LOW_POINTS_THRESHOLD_FIELD],
    ['enabledSkillGroups', host.ENABLED_SKILL_GROUPS_FIELD, card.DOUBAO_ENABLED_SKILL_GROUPS_FIELD],
    ['extraSkillDirs', host.EXTRA_SKILL_DIRS_FIELD, card.DOUBAO_EXTRA_SKILL_DIRS_FIELD],
    ['acpDefaultMode', host.ACP_DEFAULT_MODE_FIELD, card.DOUBAO_ACP_DEFAULT_MODE_FIELD],
  ])('preserves the %s wire key on both sides', (key, hostKey, cardKey) => {
    expect(hostKey).toBe(key)
    expect(cardKey).toBe(key)
  })

  it('re-exports the same group definitions and snapshot readers', () => {
    for (const name of [
      'ALL_SKILL_GROUPS', 'DEFAULT_ENABLED_SKILL_GROUPS', 'enabledSkillGroupsOf', 'acpDefaultModeOf',
      'extraSkillDirsOf', 'imageTextModelIdOf', 'lowPointsThresholdOf', 'autoCheckinOf', 'showNonDoubaoTriggerOf',
      'syncDeleteCloudSessionsOf',
    ] as const) {
      expect(host[name]).toBe(shared[name])
      expect(card[name]).toBe(shared[name])
    }
  })

  it('keeps plain and volatile Loader defaults identical without sharing mutable snapshots', () => {
    const defaults = { enabledModelIds: [], toolEmulation: true, autoCheckin: false, syncDeleteCloudSessions: false, profileDir: '' }
    expect(shared.LOADER_DEFAULTS).toEqual(defaults)
    expect(host.loaderSettings(host.Config())).toEqual(defaults)
    const snapshot = host.loaderSettings({})
    expect(snapshot).toEqual(defaults)
    snapshot.enabledModelIds.push('new')
    expect(host.loaderSettings({})).toEqual(defaults)
    expect(host.PROFILE_DIR_FIELD).toBe('profileDir')
    expect(host.profileDirOf({ profileDir: '  ' })).toBeUndefined()
    expect(host.profileDirOf({ profileDir: ' path ' })).toBe(' path ')
  })

  it('defaults only absent or non-array groups and never grants a filtered-out group', () => {
    expect(host.ALL_SKILL_GROUPS).toEqual(['creative', 'mediakit', 'office', 'lark', 'browser', 'cron', 'giftcard'])
    const safe = ['creative', 'mediakit', 'office']
    expect(card.DEFAULT_ENABLED_SKILL_GROUPS).toEqual(safe)
    const groups = host.enabledSkillGroupsOf(undefined)
    expect(groups).toEqual(safe)
    groups.push('lark')
    expect(card.enabledSkillGroupsOf({ enabledSkillGroups: 'lark' })).toEqual(safe)
    expect(card.enabledSkillGroupsOf({ enabledSkillGroups: [] })).toEqual([])
    expect(card.enabledSkillGroupsOf({ enabledSkillGroups: ['local', 'other', ' LARK ', null] })).toEqual([])
    const enabledSkillGroups = ['cron', 'unknown', 0, 'creative', 'cron', 'lark']
    expect(host.enabledSkillGroupsOf({ enabledSkillGroups })).toEqual(['cron', 'creative', 'lark'])
  })

  it('trims and de-duplicates directory strings without resolving or case-folding paths', () => {
    const extraSkillDirs = Object.freeze([' ./A ', null, '', ' ~/dir ', './A', '  ', 1, './a'])
    expect(card.extraSkillDirsOf({ extraSkillDirs })).toEqual(['./A', '~/dir', './a'])
    expect(host.extraSkillDirsOf({ extraSkillDirs: './A' })).toEqual([])
    expect(host.extraSkillDirsOf(null)).toEqual([])
  })

  it.each([
    [undefined, 10], [NaN, 10], [Infinity, 10], [-Infinity, 10], ['20', 10],
    [0, 5], [5, 5], [12.49, 12], [12.5, 13], [30, 30], [99, 30],
  ] as const)('normalizes threshold %s to %s', (lowPointsThresholdPercent, expected) => {
    expect(host.lowPointsThresholdOf({ lowPointsThresholdPercent })).toBe(expected)
    expect(card.lowPointsThresholdOf({ lowPointsThresholdPercent })).toBe(expected)
  })

  it('accepts only the exact plan mode and explicit true for opt-in switches', () => {
    expect(card.acpDefaultModeOf({ acpDefaultMode: 'plan' })).toBe('plan')
    for (const acpDefaultMode of [undefined, 'default', 'Plan', ' plan ', true]) {
      expect(host.acpDefaultModeOf({ acpDefaultMode })).toBe('default')
    }
    for (const value of [undefined, null, false, true, 1, 'true']) {
      expect(host.autoCheckinOf({ autoCheckin: value })).toBe(value === true)
      expect(host.syncDeleteCloudSessionsOf({ syncDeleteCloudSessions: value })).toBe(value === true)
      expect(shared.validSetting(host.SYNC_DELETE_CLOUD_SESSIONS_FIELD, value)).toBe(typeof value === 'boolean')
      expect(card.showNonDoubaoTriggerOf({ showNonDoubaoTrigger: value })).toBe(value === true)
    }
  })

  it('preserves the different host and card fallbacks for an unsaved tool switch', () => {
    for (const value of [undefined, null, 'true', 0, true, false]) {
      expect(host.toolEmulationOf({ toolEmulation: value })).toBe(value !== false)
      expect(card.toolEmulationOf({ toolEmulation: value })).toBe(value === true)
    }
  })

  it('shares the optional image text model preference independently of the picker filter', () => {
    expect(shared.IMAGE_TEXT_MODEL_ID_FIELD).toBe('imageTextModelId')
    expect(shared.CARD_FIELDS).toContain(shared.IMAGE_TEXT_MODEL_ID_FIELD)
    for (const config of [undefined, {}, { enabledModelIds: ['4'] }, { imageTextModelId: 4 }, { imageTextModelId: '' }]) {
      expect(host.imageTextModelIdOf(config)).toBe('')
    }
    const settings = host.loaderSettings({ enabledModelIds: ['4'], imageTextModelId: 'person-A' })
    expect(host.imageTextModelIdOf(settings)).toBe('person-A')
    expect(host.effectiveIds(settings)).toEqual(['4'])
  })

  it('validates new image text model IDs without silently repairing stored strings', () => {
    const field = shared.IMAGE_TEXT_MODEL_ID_FIELD
    for (const value of ['', '4', 'person-A']) expect(shared.validSetting(field, value)).toBe(true)
    for (const value of [undefined, null, 4, false, ['4']]) expect(shared.validSetting(field, value)).toBe(false)
    for (const value of ['image-gen', '  ', ' 4', '4 ', 'bad id', '-x', '--help']) {
      expect(shared.validSetting(field, value), value).toBe(false)
      expect(shared.imageTextModelIdOf({ imageTextModelId: value })).toBe(value)
    }
  })

  it('applies model selection precedence before filtering and treating an empty list as all', () => {
    const loader = { enabledModelIds: ['loader'] }
    const fallback = { effectiveEnabledModelIds: ['host'] }
    expect(card.enabledModelIdsOf({}, loader)).toEqual(['loader'])
    expect(card.enabledModelIdsOf(fallback, loader)).toEqual(['host'])
    const cleared = { ...fallback, enabledModelIds: [] }
    expect(host.enabledIdsOf(cleared)).toEqual([])
    expect(host.effectiveIds(cleared)).toBeUndefined()
    expect(card.enabledModelIdsOf(cleared, loader)).toBeUndefined()
    expect(card.enabledModelIdsOf({ ...fallback, enabledModelIds: [false] }, loader)).toBeUndefined()
    const stored = { ...fallback, enabledModelIds: ['b', 42, 'a', 'b'] }
    expect(host.effectiveIds(stored)).toEqual(['b', 'a', 'b'])
    expect(card.enabledModelIdsOf(stored, loader)).toEqual(host.effectiveIds(stored))
  })
})
