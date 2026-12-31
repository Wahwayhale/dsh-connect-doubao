import { realpathSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ALL_SKILL_GROUPS, DEFAULT_ENABLED_SKILL_GROUPS, type DoubaoSkillGroupId } from '../src/doubao-config.ts'
import {
  attachDoubaoDshTools, buildDoubaoToolSpecs, type DshToolDescriptor, type RunUpstreamSkillInput,
} from '../src/doubao-dsh-tools.ts'
import {
  allowedOfficialSkillIds, invalidateCliSkillsCache, listCliSkills, parseCliSkillsJson,
  resolveSkillGroup, watchCliSkills, skillDirectoryKey,
} from '../src/doubao-skills.ts'
import { getDoubaoTaskTracker } from '../src/doubao-tasks.ts'
import { hostSessionKey } from '../src/doubao-session.ts'

const { list, turn } = vi.hoisted(() => ({ list: vi.fn(), turn: vi.fn() }))
vi.mock('../src/doubao-cli-upstream.ts', () => ({
  execCliJson: list,
  buildCliImagePrompt: (prompt: string) => 'Seedream ' + prompt,
  collectSessionImageUris: () => [],
}))
vi.mock('../src/doubao-turn-meter.ts', () => ({ runMeteredCliTurn: turn }))

const official = (id: string, props = {}) => ({ id, source: 'online', category: 'official', ...props })
const output = (skills: unknown[], warnings: string[] = []) => JSON.stringify({ ok: true, result: { skills, warnings } })
const partial = ['Online skills are temporarily unavailable. Showing local skills only.']
const cleanups: (() => void)[] = []
function publish(skills: unknown[], extraSkillDirs: string[] = [], warnings: string[] = []) {
  list.mockResolvedValueOnce({ stdout: output(skills, warnings) })
  return listCliSkills({ extraSkillDirs, force: true })
}
function mount(groups: readonly DoubaoSkillGroupId[] = ALL_SKILL_GROUPS, dirs: string[] = []) {
  const config = { groups, dirs }
  const registered = new Map<string, DshToolDescriptor>()
  const register = vi.fn((tool: DshToolDescriptor) => {
    registered.set(tool.name, tool)
    return () => registered.delete(tool.name)
  })
  const runSkill = vi.fn(async (_input: RunUpstreamSkillInput) => ({ text: 'done', artifacts: [] }))
  let detach: () => void
  const controller = attachDoubaoDshTools({
    inject: (_, cb) => cb({ tools: { register }, effect: (fn: () => () => void) => { detach = fn() } } as never),
  }, { getEnabledGroups: () => config.groups, getExtraSkillDirs: () => config.dirs, runSkill })
  cleanups.push(controller.dispose)
  return { ...controller, registered, register, config, runSkill, detach: () => detach() }
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  invalidateCliSkillsCache()
  getDoubaoTaskTracker().dispose()
  vi.resetAllMocks()
})

describe('skill directory and native DSH tools', () => {
  it('keeps a fixed ten-tool, seven-group ceiling without probing at mount or sync', async () => {
    const h = mount(DEFAULT_ENABLED_SKILL_GROUPS)
    expect(h.registered.size).toBe(6)
    h.config.groups = ALL_SKILL_GROUPS
    h.sync()
    expect(h.registered.size).toBe(10)
    expect(new Set(buildDoubaoToolSpecs({ getExtraSkillDirs: () => [] }).map(s => s.group))).toEqual(new Set(ALL_SKILL_GROUPS))
    expect(list).not.toHaveBeenCalled()
    list.mockRejectedValueOnce(new Error('private failure'))
    expect((await listCliSkills()).error).not.toContain('private')
    expect(h.registered.size).toBe(10)
    await publish(['doubao-record', 'lark-mail', 'computer-use-automation', 'browser-record-replay',
      'doubao-event-listener', 'doubao-creative-drama', 'unknown'].map(id => official(id)))
    expect(h.registered.size).toBe(0)
    expect(resolveSkillGroup('doubao-record', 'online')).toBe('lark')
    expect(resolveSkillGroup('computer-use-automation', 'online')).toBe('other')
  })

  it('distinguishes local, unofficial and invalid entries, including duplicate denials', () => {
    const view = parseCliSkillsJson('launcher\n' + output([
      official('ppt'), official('ppt', { available: false }), official('ppt'),
      official('word'), { id: 'word', source: 'project', local_path: 'my-word' },
      official('pdf'), official('pdf', { category: 'personal' }),
      official('sheet', { status: 'invalid', unavailable_reason: 'disabled' }),
      official('html'), official('html', { category: 'enterprise', available: false }),
    ]))
    expect(view).toMatchObject({ ok: true, count: 8, localCount: 1, officialCount: 5, unmappedCount: 2 })
    expect(allowedOfficialSkillIds(view)).toEqual(new Set(['html']))
    expect(parseCliSkillsJson(output([])).ok).toBe(true)
    expect(parseCliSkillsJson(output([{}])).ok).toBe(false)
  })

  it('routes MediaKit audio only to file processing, with the owning host session and abort signal', async () => {
    const h = mount(['mediakit'])
    const old = h.registered.get('doubao_mediakit')!
    await publish([official('doubao-record'), official('byted-mediakit-audio'), official('byted-mediakit-video', { available: false })])
    const media = h.registered.get('doubao_mediakit')!
    expect(media.parameters.properties.mediaType?.enum).toEqual(['audio'])
    const signal = new AbortController().signal
    await media.execute({ mediaType: 'AUDIO', instruction: 'trim', sessionId: 'forged' }, { agent: { session: { id: 'host' } }, signal })
    expect(h.runSkill.mock.calls[0]![0]).toMatchObject({ prompt: expect.stringContaining('byted-mediakit-audio'), expectedArtifacts: ['audio'], sessionId: 'host', signal })
    expect(h.runSkill.mock.calls[0]![0].prompt).not.toContain('doubao-record')
    await expect(old.execute({ mediaType: 'video' })).rejects.toThrow()
    await expect(media.execute({ mediaType: 'record' })).rejects.toThrow()
    await publish([official('doubao-record')])
    expect(h.registered.size).toBe(0)
    await expect(media.execute({ mediaType: 'audio' })).rejects.toThrow()
    expect(h.runSkill).toHaveBeenCalledTimes(1)
  })

  it('advertises only viable selectors, rejects unknown and missing defaults, and dispatches exact active IDs', async () => {
    await publish(['doubao-creative-design', 'doubao-creative-video', 'seed-audio', 'word-document-processing',
      'doubao-enterprise-search', 'lark-mail'].map(id => official(id)))
    const h = mount()
    expect(h.register).toHaveBeenCalledTimes(5)
    const image = h.registered.get('doubao_generate_image')!
    expect(image.parameters.required).toContain('mode')
    expect(image.parameters.properties.mode?.enum).toEqual(['design'])
    await expect(image.execute({ prompt: 'a' })).rejects.toThrow()
    await expect(image.execute({ mode: 'seedream' })).rejects.toThrow()
    const video = h.registered.get('doubao_generate_video')!
    await expect(video.execute({ mode: 'seedance' })).rejects.toThrow()
    const office = h.registered.get('doubao_office_doc')!
    await expect(office.execute({ format: 'constructor' })).rejects.toThrow()
    await expect(office.execute({ format: 'pdf' })).rejects.toThrow()
    const lark = h.registered.get('doubao_lark_action')!
    await expect(lark.execute({ domain: 'mail' })).rejects.toThrow()
    await expect(lark.execute({ domain: 'doc extra' })).rejects.toThrow()
    expect(h.runSkill).not.toHaveBeenCalled()
    await image.execute({ mode: 'design' })
    await video.execute({ mode: 'creative' })
    await h.registered.get('doubao_generate_music')!.execute({})
    await office.execute({ format: 'word' })
    await lark.execute({ domain: 'enterprise-search' })
    expect(h.runSkill.mock.calls.map(([input]) => input.prompt)).toEqual([
      'doubao-creative-design', 'doubao-creative-video', 'seed-audio', 'word-document-processing', 'doubao-enterprise-search',
    ].map(id => expect.stringContaining(id)))
  })

  it('does not promote unobserved aliases when a partial first list shadows a default', async () => {
    const h = mount(['browser', 'creative'])
    await publish([{ id: 'browser-use-automation', source: 'user' }], [], partial)
    expect(h.registered.has('doubao_browser_agent')).toBe(false)
    expect(h.registered.has('doubao_generate_image')).toBe(true)
    const replay = mount(['browser'])
    expect(replay.registered.size).toBe(0)
  })

  it('propagates the host session through every static descriptor, never through model arguments', async () => {
    const h = mount()
    for (const tool of h.registered.values()) {
      await tool.execute({ mediaType: 'image', format: 'html', domain: 'doc', sessionId: 'forged' },
        { agent: { session: { id: 'host-id' } } })
    }
    expect(h.runSkill.mock.calls.map(([input]) => input.sessionId)).toEqual(Array(10).fill('host-id'))
    await h.registered.get('doubao_cron')!.execute({ sessionId: 'forged' }, { agent: null })
    expect(h.runSkill.mock.calls[10]![0]).not.toHaveProperty('sessionId')
  })

  it('keeps previous denials on failures, partial lists, cache replay and same-scope invalidation', async () => {
    const h = mount()
    await publish([official('ppt'), official('pdf')])
    await publish([{ id: 'ppt', source: 'extra' }], [], partial)
    const next = mount()
    for (const host of [h, next]) {
      expect([...host.registered.keys()]).toEqual(['doubao_office_doc'])
      expect(host.registered.get('doubao_office_doc')!.parameters.properties.format?.enum).toEqual(['pdf'])
    }
    list.mockRejectedValueOnce(new Error('offline'))
    expect((await listCliSkills({ force: true })).stale).toBe(true)
    invalidateCliSkillsCache()
    h.sync()
    expect(h.registered.size).toBe(1)
    await publish([])
    expect(h.registered.size).toBe(0)
    await publish([official('ppt')])
    expect(h.registered.size).toBe(1)
  })

  it('isolates ordered normalized directories, replays cached lists and revokes stale handles', async () => {
    const a = ['src', './src', 'tests']
    const b = ['tests', 'src']
    const h = mount(['office', 'cron'], a)
    await publish([official('ppt')], a)
    expect(list.mock.calls[0]![0]).toEqual(['skill', 'list', '--skill-dir', realpathSync.native('src'), '--skill-dir', realpathSync.native('tests'), '--json'])
    const old = h.registered.get('doubao_office_doc')!
    await publish([official('doubao-cron-scheduler')], b)
    expect(h.registered.get('doubao_office_doc')).toBe(old)
    h.config.dirs = b
    await expect(old.execute({ format: 'ppt' })).rejects.toThrow()
    h.sync()
    expect([...h.registered.keys()]).toEqual(['doubao_cron'])
    const cron = h.registered.get('doubao_cron')!
    await publish([], a)
    expect(h.registered.get('doubao_cron')).toBe(cron)
    h.config.groups = ['office']
    await expect(cron.execute({})).rejects.toThrow()
    h.sync()
    expect(h.registered.size).toBe(0)
    h.config.groups = ['cron']
    h.sync()
    h.detach()
    await expect(cron.execute({})).rejects.toThrow()
    await publish([official('doubao-cron-scheduler')], b)
    expect(h.registered.size).toBe(0)
    expect(h.runSkill).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(4)
  })

  it('ignores out-of-order and invalidated requests and releases observers on dispose', async () => {
    const pending = Promise.withResolvers<{ stdout: string }>()
    list.mockReturnValueOnce(pending.promise)
    const update = vi.fn()
    cleanups.push(watchCliSkills(skillDirectoryKey([]), update))
    const h = mount()
    const first = listCliSkills()
    const shared = listCliSkills()
    await publish([])
    pending.resolve({ stdout: output([official('ppt')]) })
    await Promise.all([first, shared])
    expect(list).toHaveBeenCalledTimes(2)
    expect(h.registered.size).toBe(0)
    const invalidated = publish([official('pdf')])
    invalidateCliSkillsCache()
    await invalidated
    expect(update).toHaveBeenCalledTimes(1)
    h.dispose()
    await publish([official('ppt')])
    expect(h.registered.size).toBe(0)
  })

  it('scopes metered tasks to the host, never treating a host ID as CLI resume or forcing a model', async () => {
    const tracker = getDoubaoTaskTracker()
    const office = buildDoubaoToolSpecs({ getExtraSkillDirs: () => [] }).find(s => s.group === 'office')!.tool
    turn.mockResolvedValue({ ok: true, text: 'ok', events: [] })
    await office.execute({ format: 'ppt', sessionId: 'forged' }, { agent: { session: { id: 'owner' } } })
    const input = turn.mock.calls[0]![0]
    expect(input).not.toHaveProperty('modelId')
    expect(input).not.toHaveProperty('resumeId')
    expect(tracker.snapshot(Date.now(), hostSessionKey('owner')).recentTasks).toHaveLength(1)
    expect(tracker.snapshot(Date.now(), hostSessionKey('other')).recentTasks).toHaveLength(0)
    await office.execute({ format: 'ppt', sessionId: 'forged' })
    expect(tracker.snapshot(Date.now(), hostSessionKey('other')).recentTasks).toHaveLength(1)
  })
})
