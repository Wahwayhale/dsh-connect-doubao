import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin, { DOUBAO_PROVIDER } from '../src/index.ts'
import { __setAcpChatImplForTests, __setCliProcessImplForTests, enqueueCliTurn } from '../src/doubao-cli-upstream.ts'
import { CloudSessionSync } from '../src/doubao-cloud-sync.ts'
import { hostSessionKey } from '../src/doubao-session.ts'
import { DoubaoTaskTracker } from '../src/doubao-tasks.ts'
import { settingsFilePath, writeStoredSetting } from '../src/doubao-store.ts'

vi.mock('../src/doubao-cli-upstream.ts', async original => {
  const catalog = [{ id: 'fixture', name: 'Fixture', reasoning: false }]
  return {
    ...await original<typeof import('../src/doubao-cli-upstream.ts')>(),
    refreshCliModels: async () => catalog, liveCliModels: () => catalog,
  }
})

const file = join(homedir(), '.dsh', 'dsh-connect-doubao.session-links.json')
const userA = '12345678901234567'
const userB = '12345678901234568'
const request = { sessionIds: ['dsh-root'] }
const deletions: string[][] = []
const fail = new Set<string>()
let status: string
let reads: number

beforeEach(() => {
  status = `已登录\n用户 ID：${userA}\n设备 ID：9999999\n`
  reads = 0
  fail.clear()
  deletions.length = 0
  const fake = (_bin: string, args: string[], _opts: unknown, done: (err: Error | null, stdout: string, stderr: string) => void) => {
    if (args.join(' ') === 'auth status') { reads++; done(null, status, ''); return }
    if (args[0] === 'delete') {
      deletions.push(args)
      done(fail.has(args[1]!) ? new Error('delete failed') : null, '', '')
      return
    }
    throw new Error('Unexpected CLI command')
  }
  __setCliProcessImplForTests({ execFile: fake as unknown as typeof execFile })
})
afterEach(() => {
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  rmSync(file, { force: true })
  rmSync(settingsFilePath(), { force: true })
})

function fixture() {
  const controller = new AbortController()
  const tracker = new DoubaoTaskTracker()
  const warn = vi.fn()
  const prefs = { enabled: true }
  const sync = new CloudSessionSync({ enabled: () => prefs.enabled, signal: controller.signal, tracker, warn })
  const link = (id: string, host = 'dsh-root') => sync.begin(hostSessionKey(host), controller.signal)?.(id)
  return { controller, tracker, warn, sync, prefs, link }
}

function sender(ctx: Context) {
  const llm = ctx.get('llm')!
  const model = 'fixture'
  const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
  const reply = {
    role: 'assistant' as const, content: [{ type: 'text' as const, text: 'ok' }],
    source: { kind: 'model' as const, provider: DOUBAO_PROVIDER, model },
  }
  return async (sessionId?: string, next = false) => {
    const call = await llm.prepareCall({ provider: DOUBAO_PROVIDER, model })
    const messages = [user('secret message'), ...(next ? [reply, user('continue')] : [])]
    const finishes = []
    for await (const part of call.stream({ ...call.config, ...(sessionId && { sessionId }), messages })) {
      if (part.type === 'finish') finishes.push(part.reason.kind)
    }
    expect(finishes).toEqual(['stop'])
  }
}

describe('opt-in cloud session deletion', () => {
  it('links real DSH adapter sessions across a plugin reload, not legacy keys, local ACP handles or disposal', async () => {
    const ctx = new Context()
    const announce = (event: string, payload: object) => (ctx as any).parallel(event, payload)
    const host = 'permanent-host-id'
    let nextId = 'before-opt-in'
    __setAcpChatImplForTests(async () => ({
      text: 'ok', thinking: false, images: [], conversationId: nextId,
      ...(nextId === 'local-acp' ? { localConversationId: true as const } : {}),
    }))
    try {
      await ctx.plugin(LlmRuntime)
      const send = sender(ctx)
      const disabled = await ctx.plugin(plugin)
      await send(host)
      expect(reads).toBe(0)
      expect(existsSync(file)).toBe(false)
      await disabled.dispose()
      const active = await ctx.plugin(plugin, { syncDeleteCloudSessions: true })
      nextId = 'legacy'
      await send()
      expect(reads).toBe(0)
      for (const id of ['first-cloud', 'local-acp', 'regenerated-cloud']) {
        nextId = id
        await send(host)
      }
      nextId = 'different-host'
      await send('another')
      const json = readFileSync(file, 'utf8')
      for (const value of [userA, host, 'secret message', 'local-acp', 'legacy', 'before-opt-in']) expect(json).not.toContain(value)
      await announce('session/disposed', { id: host, sessionIds: [host] })
      await announce('workspace/session-archived', { sessionIds: [host] })
      await active.dispose()
      await announce('workspace/session-deleted', { sessionIds: [host] })
      expect(deletions).toEqual([])
      await ctx.plugin(plugin, { syncDeleteCloudSessions: true })
      writeStoredSetting('syncDeleteCloudSessions', false)
      await announce('workspace/session-deleted', { sessionIds: [host] })
      expect(deletions).toEqual([])
      writeStoredSetting('syncDeleteCloudSessions', true)
      await announce('workspace/session-deleted', { sessionIds: [host, host] })
      expect(deletions).toEqual([['delete', 'first-cloud', '--yes'], ['delete', 'regenerated-cloud', '--yes']])
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject([{ id: 'different-host' }])
    } finally { await ctx.fiber.dispose() }
  })

  it('requires consent when ACP creates a thread, not just when its cloud ID appears', async () => {
    const ctx = new Context()
    const resumed: (string | undefined)[] = []
    __setAcpChatImplForTests(async (_prompt, options) => {
      resumed.push(options.conversationId)
      const next = options.continueConversation
      return {
        text: 'ok', thinking: false, images: [], conversationId: next ? `cloud-${resumed.length}` : 'temporary',
        ...(!next && { localConversationId: true as const }),
      }
    })
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(plugin, { syncDeleteCloudSessions: true })
      const send = sender(ctx)
      writeStoredSetting('syncDeleteCloudSessions', false)
      await send('before')
      writeStoredSetting('syncDeleteCloudSessions', true)
      await send('before', true)
      await send('after')
      await send('after', true)
      expect(resumed).toEqual([undefined, 'temporary', undefined, 'temporary'])
      await (ctx as any).parallel('workspace/session-deleted', { sessionIds: ['before', 'after'] })
      expect(deletions).toEqual([['delete', 'cloud-4', '--yes']])
    } finally { await ctx.fiber.dispose() }
  })

  it('links each cold replay independently of consent for the original conversation', async () => {
    const ctx = new Context()
    const resumes: (string | undefined)[] = []
    __setAcpChatImplForTests(async (_prompt, options) => {
      resumes.push(options.conversationId)
      return {
        text: 'ok', thinking: false, images: [], conversationId: `branch-${resumes.length}`,
        ...(options.fallbackPrompt && { replayedHistory: true }),
      }
    })
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(plugin, { syncDeleteCloudSessions: true })
      const send = sender(ctx)
      await send('both')
      await send('both', true)
      writeStoredSetting('syncDeleteCloudSessions', false)
      await send('replay-only')
      writeStoredSetting('syncDeleteCloudSessions', true)
      await send('replay-only', true)
      await send('original-only')
      writeStoredSetting('syncDeleteCloudSessions', false)
      await send('original-only', true)
      writeStoredSetting('syncDeleteCloudSessions', true)
      expect(resumes).toEqual([undefined, 'branch-1', undefined, 'branch-3', undefined, 'branch-5'])
      await (ctx as any).parallel('workspace/session-deleted', { sessionIds: ['both', 'replay-only', 'original-only'] })
      expect(deletions.map(args => args[1])).toEqual(['branch-1', 'branch-2', 'branch-4', 'branch-5'])
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('isolates CLI accounts, drops duplicate links and retains failures for manual panel retry', async () => {
    const { sync, link, tracker, warn } = fixture()
    await link('failed')
    await link('failed')
    await link('child-thread', 'child')
    await link('unknown', 'unaffected')
    status = `User ID: ${userB}\nDevice ID: 9999999`
    await link('other-user')
    await sync.deleted(request)
    expect(deletions).toEqual([['delete', 'other-user', '--yes']])
    status = `用户 ID：${userA}`
    fail.add('failed')
    tracker.setActiveGoal({ sessionId: 'child-thread', objective: 'fixture', startedAt: 1 })
    await sync.deleted({ sessionIds: ['dsh-root', 'child'] })
    expect(deletions.map(row => row[1])).toEqual(['other-user', 'failed', 'child-thread'])
    expect(tracker.snapshot().activeGoal).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('手动删除'))
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject([{ id: 'failed' }, { id: 'unknown' }])
    fail.clear()
    expect((await sync.removeManually('failed')).ok).toBe(true)
    await sync.deleted(request)
    expect(deletions).toHaveLength(4)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject([{ id: 'unknown' }])
  })

  it('refuses aliases, missing user IDs, ambiguous IDs, mid-turn switches and corrupt link files', async () => {
    const { sync, link, warn, controller } = fixture()
    await link('--all')
    await link(' id ')
    await link('../escape')
    status = '设备 ID：1111'
    await link('device')
    status = `用户 ID：${userA}\n用户 ID：${userB}`
    await link('multiple')
    status = `用户 ID：${userA}`
    const finish = sync.begin(hostSessionKey('dsh-root'), controller.signal)!
    status = `用户 ID：${userB}`
    await finish('changed')
    expect(existsSync(file)).toBe(false)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '{broken')
    await link('new-cloud')
    await sync.deleted(request)
    expect(warn).toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect(deletions).toEqual([])
  })

  it.each(['disable', 'unload', 'switch', 'relogin'])('revalidates before dispatch after a queued %s', async action => {
    const { sync, link, controller, prefs } = fixture()
    await link('queued-id')
    const gate = Promise.withResolvers<void>()
    const busy = enqueueCliTurn(() => gate.promise)
    const deleting = sync.deleted(request)
    try {
      await vi.waitFor(() => expect(reads).toBe(3))
      if (action === 'disable') prefs.enabled = false
      if (action === 'unload') controller.abort()
      if (action === 'switch') status = `用户 ID：${userB}`
      if (action === 'relogin') sync.invalidate()
    } finally { gate.resolve(); await busy }
    await deleting
    expect(deletions).toEqual([])
    expect(readFileSync(file, 'utf8')).toContain('queued-id')
  })

  it.each(['before ID', 'during verification'])('honors a permanent deletion %s without claiming later sessions', async phase => {
    const { sync, controller, link } = fixture()
    const finish = sync.begin(hostSessionKey('dsh-root'), controller.signal)!
    if (phase === 'before ID') {
      await sync.deleted(request)
      await finish('late-cloud')
    } else {
      await Promise.all([finish('late-cloud'), sync.deleted(request)])
    }
    expect(deletions).toEqual([['delete', 'late-cloud', '--yes']])
    await link('new-cloud')
    expect(deletions).toHaveLength(1)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject([{ id: 'new-cloud' }])
  })

  it('does not use another account’s deletion event to claim an in-flight ID', async () => {
    const { sync, controller } = fixture()
    const finish = sync.begin(hostSessionKey('dsh-root'), controller.signal)!
    status = `用户 ID：${userB}`
    await sync.deleted(request)
    status = `用户 ID：${userA}`
    await finish('late-cloud')
    expect(deletions).toEqual([])
    expect(readFileSync(file, 'utf8')).toContain('late-cloud')
  })

  it('preserves other owners when a late ID is already shared', async () => {
    const { sync, controller, link } = fixture()
    await link('shared-id', 'second')
    const finish = sync.begin(hostSessionKey('dsh-root'), controller.signal)!
    await sync.deleted(request)
    await finish('shared-id')
    expect(deletions).toEqual([])
    await sync.deleted({ sessionIds: ['second'] })
    expect(deletions).toEqual([['delete', 'shared-id', '--yes']])
  })

  it.each(['switch', 'relogin', 'unload'])('does not dispatch a queued manual retry after %s', async action => {
    const { sync, link, controller, prefs } = fixture()
    await link('queued-id')
    prefs.enabled = false // explicit panel actions do not need sync enabled
    const gate = Promise.withResolvers<void>()
    const busy = enqueueCliTurn(() => gate.promise)
    const deleting = sync.removeManually('queued-id')
    try {
      await vi.waitFor(() => expect(reads).toBe(3))
      if (action === 'switch') status = `用户 ID：${userB}`
      if (action === 'relogin') sync.invalidate()
      if (action === 'unload') controller.abort()
    } finally { gate.resolve(); await busy }
    expect((await deleting).ok).toBe(false)
    expect(deletions).toEqual([])
    expect(readFileSync(file, 'utf8')).toContain('queued-id')
  })

  it('refuses an unconfirmed account on manual retry, without requiring sync for an explicit deletion', async () => {
    const { sync, link, prefs } = fixture()
    await link('from-a')
    prefs.enabled = false
    for (const other of ['设备 ID：999', `用户 ID：${userB}`]) {
      status = other
      expect((await sync.removeManually('from-a')).ok).toBe(false)
    }
    expect(deletions).toEqual([])
    status = `用户 ID：${userA}`
    expect((await sync.removeManually('from-a')).ok).toBe(true)
    expect(deletions).toEqual([['delete', 'from-a', '--yes']])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('handles simultaneous permanent deletions of different owners of a shared cloud session', async () => {
    const { sync, link } = fixture()
    await link('shared')
    await link('shared', 'second')
    await Promise.all([sync.deleted(request), sync.deleted({ sessionIds: ['second'] }), sync.deleted(request)])
    expect(deletions).toEqual([['delete', 'shared', '--yes']])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('keeps shared cloud sessions until the last owner and deduplicates repeat announcements', async () => {
    const { sync, link } = fixture()
    await link('shared')
    await link('shared', 'other')
    await sync.deleted(request)
    expect(deletions).toEqual([])
    const last = { sessionIds: ['other'] }
    await Promise.all([sync.deleted(last), sync.deleted(last)])
    expect(deletions).toEqual([['delete', 'shared', '--yes']])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })
})
