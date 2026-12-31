import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import {
  ALL_SKILL_GROUPS,
  DEFAULT_ENABLED_SKILL_GROUPS,
  DOUBAO_ACP_DEFAULT_MODE_FIELD,
  DOUBAO_ENABLED_SKILL_GROUPS_FIELD,
  DOUBAO_EXTRA_SKILL_DIRS_FIELD,
  DOUBAO_LOW_POINTS_THRESHOLD_FIELD,
  DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD,
  DOUBAO_SKILLS_PATH,
  DOUBAO_TOOL_EMULATION_FIELD,
  acpDefaultModeOf,
  enabledSkillGroupsOf,
  extraSkillDirsOf,
  lowPointsThresholdOf,
  showNonDoubaoTriggerOf,
  toolEmulationOf,
  type DoubaoSkillGroupId,
  type DoubaoSkillsView,
} from './contract.ts'
import { useBooleanSetting, type CardSettings } from './DoubaoCardSettings.ts'
import { ShieldCheckIcon, SlidersIcon } from './icons.tsx'
import type { DoubaoCardKey, Translate } from './locales.ts'

const LOW_THRESHOLD_OPTIONS = [5, 10, 15, 20, 30] as const
const SAFE_SKILL_SET = new Set<DoubaoSkillGroupId>(DEFAULT_ENABLED_SKILL_GROUPS)

type SavePreference = (field: string, value: unknown) => Promise<boolean>

function useLiveSkills(extraSkillDirs: string[]) {
  const [liveSkills, setLiveSkills] = useState<DoubaoSkillsView | undefined>(undefined)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [skillsBusy, setSkillsBusy] = useState(false)
  const [skillsFailed, setSkillsFailed] = useState(false)
  const skillsRequest = useRef(0)
  const skillDirsKey = JSON.stringify(extraSkillDirs)
  const previousDirs = useRef(skillDirsKey)

  const loadLiveSkills = useCallback(async (force = false): Promise<void> => {
    const request = ++skillsRequest.current
    setSkillsBusy(true)
    try {
      const response = await fetch(force ? DOUBAO_SKILLS_PATH + '?force=1' : DOUBAO_SKILLS_PATH, {
        method: 'GET', cache: 'no-store', headers: { accept: 'application/json' },
      })
      const data = response.ok ? await response.json() as DoubaoSkillsView : undefined
      if (skillsRequest.current !== request) return
      if (!data?.ok || !Array.isArray(data.skills)) throw new Error('Skill directory unavailable')
      setLiveSkills(data)
      setSkillsFailed(!!data.stale)
    } catch {
      if (skillsRequest.current === request) setSkillsFailed(true)
    } finally {
      if (skillsRequest.current === request) setSkillsBusy(false)
    }
  }, [])

  // Collapsing the list keeps both its count and any in-flight read.
  function toggleSkills(): void {
    setSkillsOpen(!skillsOpen)
    if (!skillsOpen && !skillsBusy && liveSkills === undefined) void loadLiveSkills()
  }

  // A directory change or unmount invalidates an outstanding read.
  useEffect(() => () => { skillsRequest.current++ }, [])
  useEffect(() => {
    if (previousDirs.current === skillDirsKey) return
    previousDirs.current = skillDirsKey
    skillsRequest.current++
    setLiveSkills(undefined)
    setSkillsFailed(false)
    if (skillsOpen) void loadLiveSkills(true)
    else setSkillsBusy(false)
  }, [skillsOpen, skillDirsKey, loadLiveSkills])

  return { liveSkills, skillsOpen, toggleSkills, skillsBusy, skillsFailed, loadLiveSkills }
}

function SkillGroups({ t, canWrite, enabledSkillGroups, directory, save }: {
  t: Translate
  canWrite: boolean
  enabledSkillGroups: DoubaoSkillGroupId[]
  directory: ReturnType<typeof useLiveSkills>
  save: SavePreference
}): ReactElement {
  const { liveSkills, skillsOpen, toggleSkills, skillsBusy, skillsFailed, loadLiveSkills } = directory

  function onToggleSkillGroup(groupId: DoubaoSkillGroupId, enabled: boolean): void {
    const set = new Set<DoubaoSkillGroupId>(enabledSkillGroups)
    if (enabled) set.add(groupId)
    else set.delete(groupId)
    void save(DOUBAO_ENABLED_SKILL_GROUPS_FIELD, [...set])
  }

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span className="dbq-section-title-left">
          <ShieldCheckIcon size={14} />
          <span>{t('cap.skillsTitle')}</span>
        </span>
        <span className="dbq-count">
          {t('cap.enabledSummary', { count: enabledSkillGroups.length, total: ALL_SKILL_GROUPS.length })}
        </span>
      </div>
      <div className="dbq-note">{t('cap.skillsSubtitle')}</div>
      <div className="dbq-models">
        {ALL_SKILL_GROUPS.map((groupId) => {
          const checked = enabledSkillGroups.includes(groupId)
          const isSafe = SAFE_SKILL_SET.has(groupId)
          return (
            <label key={groupId} className={`dbq-model${checked ? ' dbq-model-checked' : ''}`}>
              <input
                type="checkbox"
                checked={checked}
                disabled={!canWrite}
                onChange={(e) => onToggleSkillGroup(groupId, e.currentTarget.checked)}
              />
              <span className="dbq-model-main">
                <span className="dbq-model-name">
                  <span>{t(`cap.group.${groupId}.name` as DoubaoCardKey)}</span>
                  <span className={isSafe ? 'dbq-badge dbq-badge-safe' : 'dbq-badge dbq-badge-optin'}>
                    {isSafe ? t('cap.safeBadge') : t('cap.optInBadge')}
                  </span>
                </span>
                <span className="dbq-model-desc">{t(`cap.group.${groupId}.desc` as DoubaoCardKey)}</span>
              </span>
            </label>
          )
        })}
      </div>

      <div className="dbq-actions">
        <button
          type="button"
          className="dbq-btn dbq-btn-sm"
          onClick={toggleSkills}
        >
          {skillsOpen ? t('skills.hideList') : t('skills.showList')}
        </button>
        {skillsOpen && (
          <button
            type="button"
            className="dbq-btn dbq-btn-sm"
            disabled={skillsBusy}
            onClick={() => void loadLiveSkills(true)}
          >
            {skillsBusy ? t('skills.loading') : t('skills.refresh')}
          </button>
        )}
        {liveSkills !== undefined && (
          <span className="dbq-note">
            {t('skills.liveCount', { total: liveSkills.count, official: liveSkills.officialCount, local: liveSkills.localCount })}
          </span>
        )}
      </div>

      {skillsOpen && skillsFailed && (
        <div className="dbq-note" role="status">{t(liveSkills ? 'skills.stale' : 'skills.failed')}</div>
      )}
      {skillsOpen && !!liveSkills?.warnings?.length && (
        <div className="dbq-note" role="status">{t('skills.partial')}</div>
      )}
      {skillsOpen && liveSkills !== undefined && liveSkills.skills.length > 0 && (
        <div className="dbq-live-skill-grid">
          {liveSkills.skills.map((sk) => (
            <div key={JSON.stringify([sk.source, sk.category, sk.id, sk.localPath])} className="dbq-live-skill-item">
              <div className="dbq-live-skill-head">
                <span className="dbq-live-skill-name" title={sk.id}>{sk.name}</span>
                <span className="dbq-badge">
                  {sk.group === 'local' ? t('skills.local') : sk.group === 'other' ? t('skills.unmapped')
                    : t(`cap.group.${sk.group}.name` as DoubaoCardKey)}
                </span>
              </div>
              {!sk.available && <span className="dbq-model-desc">{t('skills.unavailable')}</span>}
              {sk.description && (
                <span className="dbq-live-skill-desc" title={sk.description}>{sk.description}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ExtraSkillDirs({ t, canWrite, extraSkillDirs, newSkillDir, setNewSkillDir, save }: {
  t: Translate
  canWrite: boolean
  extraSkillDirs: string[]
  newSkillDir: string
  setNewSkillDir: (dir: string) => void
  save: SavePreference
}): ReactElement {
  async function onAddExtraSkillDir(): Promise<void> {
    const clean = newSkillDir.trim()
    if (clean === '') return
    const next = [...new Set([...extraSkillDirs, clean])]
    if (await save(DOUBAO_EXTRA_SKILL_DIRS_FIELD, next)) setNewSkillDir('')
  }

  function onRemoveExtraSkillDir(dir: string): void {
    void save(DOUBAO_EXTRA_SKILL_DIRS_FIELD, extraSkillDirs.filter(d => d !== dir))
  }

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('skills.extraDirsTitle')}</span>
        <span className="dbq-count">{String(extraSkillDirs.length)}</span>
      </div>
      <div className="dbq-note">{t('skills.extraDirsNote')}</div>
      <div className="dbq-dir-input-row">
        <input
          type="text"
          className="dbq-banner-input"
          value={newSkillDir}
          disabled={!canWrite}
          placeholder={t('skills.extraDirsPlaceholder')}
          onChange={(e) => setNewSkillDir(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void onAddExtraSkillDir()
          }}
        />
        <button
          type="button"
          className="dbq-btn dbq-btn-sm"
          disabled={!canWrite || newSkillDir.trim() === ''}
          onClick={() => void onAddExtraSkillDir()}
        >
          {t('skills.addDir')}
        </button>
      </div>
      {extraSkillDirs.length === 0 ? (
        <div className="dbq-note">{t('skills.emptyDirs')}</div>
      ) : (
        <div className="dbq-dir-list">
          {extraSkillDirs.map((dir) => (
            <div key={dir} className="dbq-dir-chip">
              <span>{dir}</span>
              <button
                type="button"
                className="dbq-btn dbq-btn-sm"
                disabled={!canWrite}
                onClick={() => onRemoveExtraSkillDir(dir)}
              >
                {t('skills.removeDir')}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ComposerPreferences({ t, canWrite, configured, prefError, save }: {
  t: Translate
  canWrite: boolean
  configured: unknown
  prefError: string | null
  save: SavePreference
}): ReactElement {
  const showNonDoubaoTrigger = showNonDoubaoTriggerOf(configured)
  const lowPointsThreshold = lowPointsThresholdOf(configured)
  const acpDefaultMode = acpDefaultModeOf(configured)
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span className="dbq-section-title-left">
          <SlidersIcon size={14} />
          <span>{t('cap.composerTitle')}</span>
        </span>
      </div>

      <label className="dbq-model">
        <input
          type="checkbox"
          checked={showNonDoubaoTrigger}
          disabled={!canWrite}
          onChange={(e) => void save(DOUBAO_SHOW_NON_DOUBAO_TRIGGER_FIELD, e.currentTarget.checked)}
        />
        <span className="dbq-model-main">
          <span className="dbq-model-name"><span>{t('cap.showNonDoubao')}</span></span>
          <span className="dbq-model-desc">{t('cap.showNonDoubaoNote')}</span>
        </span>
      </label>

      <div className="dbq-pref-row">
        <div className="dbq-pref-info">
          <span className="dbq-label">{t('cap.lowThreshold')}</span>
          <span className="dbq-model-desc">{t('cap.lowThresholdNote')}</span>
        </div>
        <div className="dbq-seg-group" role="group" aria-label={t('cap.lowThreshold')}>
          {LOW_THRESHOLD_OPTIONS.map((pct) => (
            <button
              key={pct}
              type="button"
              className={`dbq-seg-btn${lowPointsThreshold === pct ? ' dbq-seg-btn-active' : ''}`}
              disabled={!canWrite}
              onClick={() => void save(DOUBAO_LOW_POINTS_THRESHOLD_FIELD, pct)}
            >
              {`${pct}%`}
            </button>
          ))}
        </div>
      </div>

      <div className="dbq-pref-row">
        <div className="dbq-pref-info">
          <span className="dbq-label">{t('cap.acpMode')}</span>
          <span className="dbq-model-desc">{t('cap.acpModeNote')}</span>
        </div>
        <div className="dbq-seg-group" role="group" aria-label={t('cap.acpMode')}>
          <button
            type="button"
            className={`dbq-seg-btn${acpDefaultMode === 'default' ? ' dbq-seg-btn-active' : ''}`}
            disabled={!canWrite}
            onClick={() => void save(DOUBAO_ACP_DEFAULT_MODE_FIELD, 'default')}
          >
            {t('cap.acpModeDefault')}
          </button>
          <button
            type="button"
            className={`dbq-seg-btn${acpDefaultMode === 'plan' ? ' dbq-seg-btn-active' : ''}`}
            disabled={!canWrite}
            onClick={() => void save(DOUBAO_ACP_DEFAULT_MODE_FIELD, 'plan')}
          >
            {t('cap.acpModePlan')}
          </button>
        </div>
      </div>
      {prefError !== null && <span className="dbq-error">{prefError}</span>}
    </div>
  )
}

export function DoubaoCapabilitiesTab({ active, t, settings }: {
  active: boolean
  t: Translate
  settings: CardSettings
}): ReactElement | null {
  const { canWrite, configured, persistField } = settings
  const [prefError, setPrefError] = useState<string | null>(null)
  const [newSkillDir, setNewSkillDir] = useState('')
  const extraSkillDirs = extraSkillDirsOf(configured)
  const directory = useLiveSkills(extraSkillDirs)
  const { checked: toolsOn, error: toolsError, toggle: onToggleTools } = useBooleanSetting(
    settings, DOUBAO_TOOL_EMULATION_FIELD, toolEmulationOf, t,
  )
  if (!active) return null

  const save: SavePreference = async (field, value) => {
    setPrefError(null)
    try {
      await persistField(field, value)
      return true
    } catch (error: unknown) {
      setPrefError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
      return false
    }
  }

  return (
    <>
      <SkillGroups
        t={t}
        canWrite={canWrite}
        enabledSkillGroups={enabledSkillGroupsOf(configured)}
        directory={directory}
        save={save}
      />
      <ExtraSkillDirs
        t={t}
        canWrite={canWrite}
        extraSkillDirs={extraSkillDirs}
        newSkillDir={newSkillDir}
        setNewSkillDir={setNewSkillDir}
        save={save}
      />
      <ComposerPreferences t={t} canWrite={canWrite} configured={configured} prefError={prefError} save={save} />
      <div className="dbq-section">
        <div className="dbq-section-title">
          <span>{t('tools.title')}</span>
          <span className="dbq-count">{toolsOn ? t('tools.enabled') : t('tools.disabled')}</span>
        </div>
        <div className="dbq-note">{t('tools.note')}</div>
        <label className="dbq-model">
          <input
            type="checkbox"
            checked={toolsOn}
            disabled={!canWrite}
            onChange={event => void onToggleTools(event.currentTarget.checked)}
          />
          <span className="dbq-model-main">
            <span className="dbq-model-name"><span>{t('tools.toggle')}</span></span>
          </span>
        </label>
        {toolsOn && <div className="dbq-note dbq-warn">{t('tools.warning')}</div>}
        {toolsError !== null && <span className="dbq-error">{toolsError}</span>}
      </div>
    </>
  )
}
