import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { execFile, spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { __setCliProcessImplForTests, cancelCliLogin, cliLoginSnapshot, createCliRuntime } from '../src/doubao-cli-upstream.ts'
import { DoubaoStatsTracker } from '../src/doubao-stats.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, type DoubaoPluginContext } from '../src/index.ts'
import { getDoubaoTaskTracker } from '../src/doubao-tasks.ts'
import { createDoubaoShim } from '../src/doubao-shim.ts'
import { registerAutoCheckin } from '../src/doubao-auto-checkin.ts'
import { DOUBAO_AUTH_PATH, DOUBAO_CLI_PATH, DOUBAO_CATALOG_PATH, DOUBAO_QUOTA_PATH, DOUBAO_STATS_PATH, DOUBAO_SYSTEM_PATH, doubaoQuotaView, type WebServerLike } from '../src/doubao-status.ts'

vi.mock('../src/doubao-cli-upstream.ts', async original => {
  const cli = await original<typeof import('../src/doubao-cli-upstream.ts')>()
  return {
    ...cli, createCliRuntime: vi.fn(cli.createCliRuntime),
    refreshCliModels: vi.fn(async () => []), liveCliModels: () => [],
  }
})
vi.mock('../src/doubao-auth-browser.ts', () => ({ browserLogin: async () => ({ ok: true, pairs: new Map() }) }))
vi.mock('../src/doubao-auth.ts', async original => ({
  ...await original<typeof import('../src/doubao-auth.ts')>(),
  saveBrowserCredentials: vi.fn(),
  loadDoubaoCredentials: () => ({ ok: false, error: 'offline' }),
}))
vi.mock('../src/doubao-quota.ts', async original => ({
  ...await original<typeof import('../src/doubao-quota.ts')>(),
  fetchQuota: async () => ({ windows: [], exhausted: false, fetchedAt: Date.now() }),
}))

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const release of cleanup.splice(0)) release()
  getDoubaoTaskTracker().dispose()
  cancelCliLogin()
  __setCliProcessImplForTests(undefined)
  vi.restoreAllMocks()
})

function host() {
  const effects: Array<() => void> = []
  const injections = new Map<string, (child: never) => void>()
  const released: string[] = []
  const ctx: DoubaoPluginContext = {
    llm: {
      registerAdapter: () => () => { released.push('adapter') },
      registerConfigurableProviders: () => () => { released.push('directory') },
      registerModelDiscovery: () => () => { released.push('discovery') },
    },
    effect: init => { effects.push(init()) },
    inject: ([name], init) => { injections.set(name!, init) },
    on: () => {}, logger: { error: vi.fn() },
  }
  const dispose = () => { for (const release of effects) release() }
  cleanup.push(dispose)
  function web(failAt?: number, failRelease?: number) {
    const handlers = new Map<string, Parameters<WebServerLike['register']>[0]['handler']>()
    const routes = new Set<string>()
    const off: Array<() => void> = []
    let registrations = 0
    const webServer: WebServerLike = { register({ path, handler }) {
      const id = ++registrations
      if (id === failAt) throw new Error('register')
      handlers.set(path, handler)
      routes.add(path)
      return () => {
        if (!routes.delete(path)) throw new Error('double release')
        if (id === failRelease) throw new Error('unregister')
      }
    } }
    injections.get('webServer')!({ webServer, effect: (init: () => () => void) => off.push(init()) } as never)
    const post = async (path: string, action: string, expected = 200) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ action }))]), {
        method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
      }) as IncomingMessage
      let status = 0
      let body: Record<string, unknown> = {}
      const res = { writeHead(code: number) { status = code }, setHeader() {}, end(data: string) { body = JSON.parse(data) } } as unknown as ServerResponse
      await handlers.get(path)!(req, res)
      expect(status).toBe(expected)
      return body
    }
    return { routes, post, dispose: () => off.forEach(fn => fn()) }
  }
  return { ctx, dispose, web, released, injections }
}

describe('plugin resource ownership', () => {
  it('rolls back a partial route mount without losing the provider or blocking a retry', () => {
    const h = host()
    apply(h.ctx)
    expect(h.web(6).routes.size).toBe(0)
    expect(h.ctx.logger.error).toHaveBeenCalledWith(expect.stringContaining('web route'), expect.any(Error))
    const live = h.web()
    expect(live.routes).toEqual(expect.objectContaining({ size: 13 }))
    for (const path of [DOUBAO_QUOTA_PATH, DOUBAO_CATALOG_PATH, DOUBAO_STATS_PATH]) expect(live.routes.has(path)).toBe(true)
    expect(h.released).toEqual([])
    h.dispose()
    expect(live.routes.size).toBe(0)
  })

  it('releases routes with the injected service and keeps disposing after one release throws', () => {
    const h = host()
    apply(h.ctx)
    const first = h.web(undefined, 3)
    first.dispose()
    expect(first.routes.size).toBe(0)
    const second = h.web()
    first.dispose()
    expect(second.routes.size).toBe(13)
    h.dispose()
    second.dispose()
    expect(second.routes.size).toBe(0)
    expect(h.web().routes.size).toBe(0)
    expect(h.ctx.logger.error).toHaveBeenCalledTimes(1)
  })

  it('rolls back all provider resources immediately when event wiring fails, exactly once', () => {
    const h = host()
    const timer = vi.spyOn(globalThis, 'clearInterval')
    h.ctx.on = () => { throw new Error('volatile update failed') }
    apply(h.ctx)
    expect(timer).toHaveBeenCalled()
    expect(h.released.slice().sort()).toEqual(['adapter', 'directory', 'discovery'])
    h.dispose()
    expect(h.released).toHaveLength(3)
  })

  it('does not tear down programmatic tasks on plugin unload or register late settings', () => {
    const h = host()
    const standalone = getDoubaoTaskTracker().start('chat', 'outside plugin')
    apply(h.ctx)
    h.dispose()
    expect(standalone.signal.aborted).toBe(false)
    const configure = vi.fn()
    h.injections.get('settings')!({ settings: { configure } } as never)
    expect(configure).not.toHaveBeenCalled()
  })

  it('releases settings even when the child has no effect helper', () => {
    const h = host()
    apply(h.ctx)
    const release = vi.fn()
    h.injections.get('settings')!({ settings: { configure: () => release } } as never)
    h.dispose()
    h.dispose()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('refreshes the displayed profile immediately on mount and restoration, without resetting CLI stats', async () => {
    // setup-env supplies an isolated home. Only the empty directory marker is needed.
    const profile = join(homedir(), 'fixture-profile')
    const dir = join(profile, 'Default', 'Network')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'Cookies'), '')
    const a = host(), b = host()
    apply(a.ctx, { profileDir: profile, enabledModelIds: [], autoCheckin: false, toolEmulation: false })
    const reset = vi.spyOn(DoubaoStatsTracker.prototype, 'reset')
    expect((await doubaoQuotaView()).profile).toBe(profile + ' (via manual)')
    apply(b.ctx)
    expect((await doubaoQuotaView()).profile).toBe('<not found>')
    b.dispose()
    expect((await doubaoQuotaView()).profile).toBe(profile + ' (via manual)')
    expect(reset).not.toHaveBeenCalled()
  })

  it('reports the mounted pool in system diagnostics, not the standalone pool', async () => {
    const a = host(), b = host()
    const runtime = createCliRuntime()
    const initial = runtime.read()
    vi.spyOn(runtime, 'read').mockReturnValue({ ...initial, activeCount: 3 })
    vi.mocked(createCliRuntime).mockReturnValueOnce(runtime)
    apply(a.ctx)
    apply(b.ctx)
    __setCliProcessImplForTests({
      execFile: ((_bin, _args, _opts, callback) => callback(null, 'ok', '')) as typeof execFile,
    })
    expect(await a.web().post(DOUBAO_SYSTEM_PATH, 'diagnostic')).toMatchObject({ acpPoolActive: 3 })
    expect(await b.web().post(DOUBAO_SYSTEM_PATH, 'diagnostic')).toMatchObject({ acpPoolActive: 0 })
  })

  it('does not start new diagnostic subprocesses after web service detachment', async () => {
    const h = host()
    apply(h.ctx)
    const web = h.web()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const calls: string[][] = []
    __setCliProcessImplForTests({ execFile: ((_bin, args, _opts, cb) => {
      calls.push([...args])
      started.resolve()
      void release.promise.then(() => cb(null, 'ok', ''))
    }) as typeof execFile })
    const pending = web.post(DOUBAO_SYSTEM_PATH, 'diagnostic', 409)
    await started.promise
    web.dispose()
    release.resolve()
    await pending
    await web.post(DOUBAO_SYSTEM_PATH, 'service-restart', 409)
    expect(calls).toEqual([['--version']])
  })

  it('does not reset CLI turns or stats when just the web account signs in', async () => {
    const h = host()
    apply(h.ctx)
    const reset = vi.spyOn(DoubaoStatsTracker.prototype, 'reset')
    expect(await h.web().post(DOUBAO_AUTH_PATH, 'login')).toMatchObject({ ok: true })
    expect(reset).not.toHaveBeenCalled()
  })

  it('resets all live mounts on a CLI identity change, but only the initiating mount owns the QR process', async () => {
    const a = host(), b = host(), c = host()
    for (const instance of [a, b, c]) apply(instance.ctx)
    const reset = vi.spyOn(DoubaoStatsTracker.prototype, 'reset')
    const children: Array<EventEmitter & { kill: ReturnType<typeof vi.fn> }> = []
    __setCliProcessImplForTests({
      spawn: (() => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
        })
        children.push(child)
        return child
      }) as unknown as typeof spawn,
      execFile: ((_bin, _args, _opts, callback) => callback(null, 'ok', '')) as typeof execFile,
    })
    const card = a.web()
    expect(await card.post(DOUBAO_CLI_PATH, 'login')).toMatchObject({ loginPending: true })
    card.dispose()
    b.dispose()
    expect(children[0]!.kill).not.toHaveBeenCalled()
    children[0]!.emit('close', 0)
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(2))
    expect(new Set(reset.mock.instances).size).toBe(2)
    expect((await cliLoginSnapshot()).loggedIn).toBe(true)
    await c.web().post(DOUBAO_CLI_PATH, 'relogin')
    expect(reset).toHaveBeenCalledTimes(4)
    c.dispose()
    expect(children[1]!.kill).toHaveBeenCalledTimes(1)
    children[1]!.emit('close', 1)
  })

  it('discards previous-account continuation ids without losing the current listener', async () => {
    const ids: Array<string | undefined> = []
    const shim = createDoubaoShim({ modelsProvider: () => [], chatImpl: async (_text, options) => {
      ids.push(options.conversationId)
      return { text: 'ack', conversationId: 'previous', thinking: false, images: [] }
    } })
    try {
      const url = await shim.baseUrl() + '/v1/chat/completions'
      const messages = [{ role: 'user', content: 'hi' }]
      const send = async () => {
        const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
          body: JSON.stringify({ model: '9', messages, stream: false }) })
        expect(response.status).toBe(200)
        await response.json()
        messages.push({ role: 'assistant', content: 'ack' }, { role: 'user', content: 'next' })
      }
      await send()
      await send()
      shim.resetSessions()
      await send()
      expect(ids).toEqual([undefined, 'previous', undefined])
    } finally { await shim.close() }
  })

  it('aborts an unfinished response on reset, without touching another caller sharing the tracker', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const pending = Promise.withResolvers<{ text: string; images: []; thinking: false; conversationId: string }>()
    const other = getDoubaoTaskTracker().start('chat', 'another shim')
    const shim = createDoubaoShim({ modelsProvider: () => [], chatImpl: async (_text, options) => {
      started.resolve(options.signal!)
      return pending.promise
    } })
    try {
      const response = fetch(await shim.baseUrl() + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() },
        body: JSON.stringify({ model: '9', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      })
      const signal = await started.promise
      shim.resetSessions()
      expect(signal.aborted).toBe(true)
      expect(other.signal.aborted).toBe(false)
      const aborted = await response
      expect(aborted.status).toBe(400)
      expect(await aborted.json()).toMatchObject({ error: { code: 'DOUBAO_CANCELLED' } })
      pending.resolve({ text: 'late', images: [], thinking: false, conversationId: 'old' })
      expect(shim.stats().totals).toMatchObject({ succeeded: 0, failed: 0 })
    } finally { await shim.close() }
  })

  it('prevents an old check-in result from settling a new account or a disposed timer', async () => {
    const pending = Promise.withResolvers<{ ok: true; alreadySigned: false; reason: null }>()
    const signin = vi.fn(() => pending.promise)
    const onSettled = vi.fn()
    const auto = registerAutoCheckin({ enabled: () => true, signin, now: () => Date.UTC(2026, 6, 1, 4), onSettled })
    cleanup.push(auto.dispose)
    const running = auto.tick()
    auto.resetAccount()
    pending.resolve({ ok: true, alreadySigned: false, reason: null })
    await running
    expect(auto.state()).toMatchObject({ done: false, attempts: 0 })
    auto.dispose()
    await auto.tick()
    auto.markSigned('signed')
    expect(signin).toHaveBeenCalledTimes(1)
    expect(onSettled).not.toHaveBeenCalled()
    expect(auto.state().done).toBe(false)
  })
})
