import { EventEmitter } from 'node:events'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { get, type IncomingMessage } from 'node:http'
import { text } from 'node:stream/consumers'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it, vi } from 'vitest'
import plugin, { DOUBAO_CATALOG_PATH, DOUBAO_PROVIDER, DOUBAO_SAVE_PATH, DOUBAO_STATS_PATH } from '../src/index.ts'
import type { DoubaoCatalogView } from '../src/doubao-status.ts'
import { CLI_MODEL_TTL_MS } from '../src/doubao-cli-models.ts'
import * as transport from '../src/doubao-cli-transport.ts'
import type { DshToolDescriptor } from '../src/doubao-dsh-tools.ts'
import { settingsFilePath } from '../src/doubao-store.ts'
import { __setCliProcessImplForTests, cancelCliLogin, invalidateCliModels, startCliLogin } from '../src/doubao-cli-upstream.ts'

// setup-env.ts isolates the home directory. Stub the CLI process, not its catalog logic.
function catalogFixture() {
  let reply: unknown = { ok: true, result: { models: [{ id: 'original' }] } }
  const execFile = vi.fn((_bin, _args, _opts, done) => done(null, JSON.stringify(reply), ''))
  // A normal login must stay pending without invalidating the last verified list.
  const spawn = () => Object.assign(new EventEmitter(), { kill: vi.fn() })
  __setCliProcessImplForTests({
    execFile: execFile as unknown as typeof import('node:child_process').execFile,
    spawn: spawn as unknown as typeof import('node:child_process').spawn,
  })
  return { respond: (next: unknown) => { reply = next }, execFile }
}

afterEach(() => {
  __setCliProcessImplForTests(undefined)
  invalidateCliModels({ accountChanged: true })
  rmSync(settingsFilePath(), { force: true })
})

it('mounts and removes the settings stats GET on the real DSH web server', async () => {
  catalogFixture()
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const url = ctx.get('webServer')!.getOrigin() + DOUBAO_STATS_PATH
    const readStats = async () => {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        get(url, { agent: false, signal: AbortSignal.timeout(5_000) }, resolve).on('error', reject)
      })
      return { status: res.statusCode, headers: res.headers, body: await text(res) }
    }

    expect((await readStats()).status).toBe(404)
    const fiber = await ctx.plugin(plugin, { autoCheckin: false })
    expect((await readStats()).status).toBe(503) // Required route, no admission provider yet.

    // Supply a test peer only for this read, through the host's admission event.
    ctx.on('webserver/authorize', (request, policy) => {
      if (policy !== 'required' || request.method !== 'GET' || request.url.pathname !== DOUBAO_STATS_PATH) return
      return {
        kind: 'allow',
        peer: {
          id: 'stats-test' as PeerId, ctx, principal: { kind: 'owner' },
          signal: ctx.fiber.signal, interactions: 'none', dispose: ctx.fiber.dispose,
        },
      }
    })
    const response = await readStats()
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toMatch(/^application\/json\b/)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(response.body)).toMatchObject({
      ok: true, activeConversations: 0, totals: { requests: 0 }, sessions: [], lastTurn: null,
    })

    await fiber.dispose()
    expect((await readStats()).status).toBe(404)
  } finally {
    await ctx.fiber.dispose()
  }
})

async function mountCatalogServer(ctx: Context, cli: ReturnType<typeof catalogFixture>, syncDeleteCloudSessions = false) {
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  ctx.on('webserver/authorize', (request, policy) => {
    if (policy !== 'required' || (request.url.pathname !== DOUBAO_CATALOG_PATH && request.url.pathname !== DOUBAO_SAVE_PATH)) return
    return {
      kind: 'allow',
      peer: {
        id: 'catalog-test' as PeerId, ctx, principal: { kind: 'owner' },
        signal: ctx.fiber.signal, interactions: 'none', dispose: ctx.fiber.dispose,
      },
    }
  })
  await ctx.plugin(plugin, { autoCheckin: false, syncDeleteCloudSessions })
  const url = ctx.get('webServer')!.getOrigin() + DOUBAO_CATALOG_PATH
  const catalog = async (method: 'GET' | 'POST', expected = 200) => {
    const res = await fetch(url, {
      method, headers: { 'x-dsh-doubao-write': '1' }, signal: AbortSignal.timeout(5_000), redirect: 'error',
    })
    const body = await res.json() as DoubaoCatalogView
    expect(res.status).toBe(expected)
    return body
  }
  const saveUrl = ctx.get('webServer')!.getOrigin() + DOUBAO_SAVE_PATH
  const post = (field: string, value: unknown) => fetch(saveUrl, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
    body: JSON.stringify({ field, value }), signal: AbortSignal.timeout(5_000), redirect: 'error',
  })
  const read = async (expected = 200) => {
    const res = await fetch(saveUrl, { signal: AbortSignal.timeout(5_000), redirect: 'error' })
    expect(res.status).toBe(expected)
    return res.json()
  }
  const duringRefresh = async (next: unknown, check: () => Promise<void>) => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    cli.execFile.mockImplementationOnce((_bin, _args, _opts, done) => {
      started.resolve()
      void finish.promise.then(() => done(null, JSON.stringify(next), ''))
    })
    const refreshing = catalog('POST')
    try {
      await started.promise
      await check()
    } finally {
      finish.resolve()
      await refreshing
    }
  }
  return { catalog, read, post, duringRefresh }
}

it('shows an inherited cloud deletion opt-in even without a settings scope and respects a saved opt-out', async () => {
  const ctx = new Context()
  try {
    const { read, post } = await mountCatalogServer(ctx, catalogFixture(), true)
    expect(await read()).toMatchObject({ value: { syncDeleteCloudSessions: true } })
    expect((await post('syncDeleteCloudSessions', false)).status).toBe(200)
    expect(await read()).toMatchObject({ value: { syncDeleteCloudSessions: false } })
  } finally { await ctx.fiber.dispose() }
})

it('distinguishes an unsuccessful manual catalog refresh from a cached read and recovers on retry', async () => {
  const cli = catalogFixture()
  const ctx = new Context()
  try {
    const { catalog, read, post, duringRefresh } = await mountCatalogServer(ctx, cli)
    const save = (value: string[]) => post('enabledModelIds', value)
    const original = await catalog('GET')
    expect(original).toMatchObject({ ok: true, models: expect.arrayContaining([expect.objectContaining({ id: 'original' })]) })
    cli.respond({ ok: false, error: 'fixture offline' })
    expect(await catalog('POST', 503)).toMatchObject({ ok: false })
    expect(await catalog('GET')).toEqual(original)
    // The older window can still display the cached list but cannot persist it.
    expect((await save(['original'])).status).toBe(409)
    cli.respond({ ok: true, result: { models: [{ id: 'replacement' }] } })
    const updated = await catalog('POST')
    expect(updated).toMatchObject({ ok: true, models: expect.arrayContaining([expect.objectContaining({ id: 'replacement' })]) })
    expect(await catalog('GET')).toEqual(updated)
    // A second settings window may still have the original catalog open. Never
    // drop just part of its selection or let it hide every current model.
    expect((await save(['replacement'])).status).toBe(200)
    for (const ids of [['original'], ['original', 'replacement']]) {
      const stale = await save(ids)
      expect(stale.status).toBe(409)
      expect(await stale.json()).toEqual({ ok: false, error: 'catalog-changed' })
    }
    expect(await read()).toMatchObject({ value: { enabledModelIds: ['replacement'] } })
    expect(cli.execFile).toHaveBeenCalledTimes(3)

    // While another window switches accounts, a fallback id must not become
    // a persisted filter for a CLI account that has not answered yet.
    cli.execFile.mockImplementationOnce((_bin, _args, opts, done) => {
      opts.signal.addEventListener('abort', () => done(new Error('cancelled'), '', ''), { once: true })
    })
    startCliLogin({ relogin: true })
    try {
      expect(cli.execFile.mock.calls.at(-1)?.[1]).toEqual(['logout'])
      expect(await catalog('POST', 503)).toMatchObject({ ok: false })
      // DSH also requests discovery independently of the settings window.
      await ctx.get('llm')!.discoverModels(plugin.name, { provider: DOUBAO_PROVIDER })
      expect(cli.execFile).toHaveBeenCalledTimes(4) // Do not contend with the login lock.
      expect((await save(['replacement'])).status).toBe(409)
    } finally {
      cancelCliLogin()
    }
    // Simulate the previous account's cache surviving invalidation.
    writeFileSync(join(homedir(), '.dsh', 'doubao-cli-models.json'), JSON.stringify({
      at: Date.now(), models: [{ id: 'replacement' }],
    }))
    expect((await save(['replacement'])).status).toBe(409)
    expect(await catalog('GET')).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: '4' })]) })
    expect((await save(['4'])).status).toBe(409)
    expect((await post('imageTextModelId', '4')).status).toBe(409)
    await duringRefresh({ result: { models: [{ id: 'current' }] } }, async () => {
      expect((await save(['4'])).status).toBe(409)
      expect(await read()).toMatchObject({ value: { enabledModelIds: ['replacement'] } })
    })
    expect((await save(['current'])).status).toBe(200)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('applies the saved image model to both mounted routes without changing discovery or replaying a retired model', async () => {
  const cli = catalogFixture()
  const pin = 'person-deepseek-fixture'
  cli.respond({ result: { models: [{ id: '9' }, { id: pin }] } })
  const ctx = new Context()
  const tools = new Map<string, DshToolDescriptor>()
  ctx.provide('tools', {
    register(tool: DshToolDescriptor) {
      tools.set(tool.name, tool)
      return () => { tools.delete(tool.name) }
    },
  })
  const run = vi.spyOn(transport, 'runCliStreamTurn').mockResolvedValue({
    ok: true, exitCode: 0, text: 'fixture', errorText: '', durationMs: 1, events: [],
  })
  try {
    const { catalog, post, read } = await mountCatalogServer(ctx, cli)
    const llm = ctx.get('llm')!
    const provider = DOUBAO_PROVIDER
    const model = 'image-gen'
    const picker = async () => (await llm.discoverModels(plugin.name, { provider })).map(m => m.id)
    const generate = async () => {
      const call = await llm.prepareCall({ provider, model })
      const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'fixture' }] }]
      const finishes = []
      for await (const part of call.stream({ ...call.config, messages, signal: AbortSignal.timeout(5000) })) {
        if (part.type === 'finish') finishes.push(part.reason.kind)
      }
      // Our fake CLI intentionally returns no image. The route must not replay it.
      expect(finishes).toEqual(['error'])
    }
    await picker()
    expect((await post('enabledModelIds', [model])).status).toBe(200)
    const native = tools.get('doubao_generate_image')!
    const design = () => native.execute({ mode: 'design', prompt: 'fixture', imageTextModelId: '9' })
    expect((await post('imageTextModelId', pin)).status).toBe(200)
    expect(await picker()).toEqual([model])
    await generate()
    await design()
    expect(run.mock.calls.map(([input]) => input.modelId)).toEqual([pin, pin])

    // A read failure is not an explicit reset. Neither route can send a turn,
    // and a write to an unrelated preference must not destroy the original.
    const path = settingsFilePath()
    const saved = readFileSync(path, 'utf8')
    const corrupt = '{"imageTextModelId":"private'
    writeFileSync(path, corrupt)
    const failed = await read(500)
    expect(failed).toMatchObject({ ok: false })
    expect(JSON.stringify(failed)).not.toContain('private')
    expect((await post('toolEmulation', false)).status).toBe(500)
    expect(readFileSync(path, 'utf8')).toBe(corrupt)
    await generate()
    await expect(design()).rejects.toMatchObject({ local: true })
    expect(run).toHaveBeenCalledTimes(2)
    writeFileSync(path, saved)
    expect(await read()).toMatchObject({ value: { imageTextModelId: pin } })

    cli.respond({ result: { models: [{ id: '9' }] } })
    await catalog('POST')
    await generate()
    await expect(design()).rejects.toMatchObject({ local: true })
    expect(run).toHaveBeenCalledTimes(2)
    expect((await post('imageTextModelId', '')).status).toBe(200)
    await generate()
    await design()
    expect(run.mock.calls.map(([input]) => input.modelId)).toEqual([pin, pin, '9', undefined])
    expect(await picker()).toEqual([model])
  } finally {
    run.mockRestore()
    await ctx.fiber.dispose()
  }
})

it.each(['expired', 'disk-only', 'offline', 'login', 'refreshing', 'removed'])(
  'blocks an unverified image text model but permits clearing it (%s)', async state => {
    const cli = catalogFixture()
    const reply = { ok: true, result: { models: [{ id: 'picker' }, { id: 'person-A' }, { id: 'person-B' }] } }
    cli.respond(reply)
    const ctx = new Context()
    try {
      const { catalog, read, post, duringRefresh } = await mountCatalogServer(ctx, cli)
      const saveImage = (id: string) => post('imageTextModelId', id)
      const stored = { enabledModelIds: ['picker'], imageTextModelId: 'person-A' }
      expect((await post('enabledModelIds', stored.enabledModelIds)).status).toBe(200)
      const saved = await saveImage('person-A')
      expect(saved.status).toBe(200)
      expect(await saved.json()).toMatchObject({ ok: true, value: stored })

      if (state === 'expired') {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CLI_MODEL_TTL_MS)
      } else if (state === 'disk-only') {
        invalidateCliModels() // Reload this account's recent but unverified disk cache.
      } else if (state === 'offline') {
        cli.respond({ ok: false, error: 'fixture offline' })
        await catalog('POST', 503)
      } else if (state === 'login') {
        startCliLogin() // Unlike relogin, this leaves the verified snapshot in memory.
      } else if (state === 'removed') {
        cli.respond({ ok: true, result: { models: [{ id: 'person-A' }] } })
        await catalog('POST')
      }

      const check = async () => {
        // A row may still be visible in the catalog without being safe to persist.
        const { models } = await catalog('GET')
        expect(models.some(m => m.id === 'person-B')).toBe(state !== 'removed')
        const rejected = await saveImage('person-B')
        expect(rejected.status).toBe(409)
        expect(await rejected.json()).toEqual({ ok: false, error: 'catalog-changed' })
        expect(await read()).toMatchObject({ ok: true, value: stored })

        const cleared = await saveImage('')
        expect(cleared.status).toBe(200)
        const reset = { ok: true, value: { ...stored, imageTextModelId: '' } }
        expect(await cleared.json()).toMatchObject(reset)
        expect(await read()).toMatchObject(reset)
      }
      if (state === 'refreshing') await duringRefresh(reply, check)
      else await check()
    } finally {
      if (state === 'login') cancelCliLogin()
      vi.restoreAllMocks()
      await ctx.fiber.dispose()
    }
  },
)
