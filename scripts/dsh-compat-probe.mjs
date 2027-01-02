/** Internal worker. Only check-dsh-compat.mjs may launch it, in a fresh home. */
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { homedir } from 'node:os'

assert(process.permission && !process.permission.has('child'), 'Run scripts/check-dsh-compat.mjs instead')
assert.equal(homedir(), process.cwd())
const versions = JSON.parse(process.argv[2])
for (const [name, expected] of Object.entries(versions)) {
  const dir = new URL(`../node_modules/${name}/`, import.meta.url)
  assert(import.meta.resolve(name).startsWith(dir.href), `${name} resolved outside the selected installation`)
  const { version } = JSON.parse(readFileSync(new URL('package.json', dir), 'utf8'))
  assert.equal(version, expected, `Unexpected ${name} version: ${version} (expected ${expected})`)
  console.log(`${name}@${version}`)
}

// Install guards BEFORE loading any host or plugin code. There is no listening
// socket, even on loopback. The SDK must consume the in-memory HTTP response.
const blocked = []
function deny(operation) {
  blocked.push(operation)
  throw new Error(`Unexpected ${operation} in offline DSH probe`)
}
net.Socket.prototype.connect = () => deny('socket connection')
net.Server.prototype.listen = () => deny('socket listener')
const port = 12345
let closed = false
http.createServer = () => Object.assign(new EventEmitter(), {
  listen(requested, host) {
    if (requested !== 0 || host !== '127.0.0.1') deny('non-loopback shim')
    queueMicrotask(() => this.emit('listening'))
  },
  address: () => ({ port }),
  close(done) { closed = true; done() },
})

const model = 'matrix-chat'
const other = 'matrix-other'
const models = [model, other].map(id => ({ id, name: id, efforts: ['low', 'medium', 'high'] }))
childProcess.execFile = (file, args, _options, done) => {
  if (file !== process.env.DSH_DOUBAO_CLI_BIN || args.join(' ') !== 'model list --json') deny('CLI command')
  done(null, JSON.stringify({ ok: true, result: { models } }), '')
}
syncBuiltinESMExports()

const requests = []
globalThis.fetch = async (url, init) => {
  const request = new Request(url, init)
  if (request.url !== `http://127.0.0.1:${port}/v1/chat/completions` || request.method !== 'POST') deny('fetch')
  requests.push({ body: await request.json(), session: request.headers.get('x-dsh-doubao-session') })
  const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`
  return new Response(chunk({ role: 'assistant', content: 'off' }) + chunk({ content: 'line' })
    + chunk({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

const { Context } = await import('@deepseek-ai/cordis')
const { updateVolatile } = await import('@deepseek-ai/cosmokit')
const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
const { PiAiAdapter } = await import('@deepseek-ai/dsh-llm-pi-ai')
const { default: plugin, Config, createDoubaoAdapter, DOUBAO_PROVIDER: provider } = await import('../lib/index.js')
assert.equal(plugin.Config, Config)
assert.equal(provider, 'doubao')
// Catch accidental bundling or a second, private copy of the adapter peer.
const shim = { baseUrlSync: () => `http://127.0.0.1:${port}`, token: () => 'fixture' }
assert(createDoubaoAdapter({ shim }).adapter instanceof PiAiAdapter)

const ctx = new Context()
try {
  await ctx.plugin(LlmRuntime)
  const llm = ctx.get('llm')
  const fiber = await ctx.plugin(plugin, { enabledModelIds: [model], autoCheckin: false, toolEmulation: false, autoStartCliService: false })
  assert.equal(fiber.runtime.Config, Config)
  assert.deepEqual(llm.listProviders().map(row => row.id), [provider])
  assert.deepEqual(llm.listConfigurableProviders().map(row => [row.provider, row.settingsNs]), [[provider, plugin.name]])
  const checkPicker = async expected => {
    const discovered = await llm.discoverModels(plugin.name, { provider })
    assert.deepEqual(discovered.map(row => row.id), [expected])
    assert.deepEqual((await llm.listModels(provider)).map(row => row.id), [expected])
  }
  await checkPicker(model)
  updateVolatile(fiber.effectiveConfig.enabledModelIds, Config({ enabledModelIds: [other] }).enabledModelIds)
  fiber.ctx.emit('loader/volatile-update', [['enabledModelIds']])
  await checkPicker(other)

  // A model hidden from new sessions must still serve an existing session.
  const call = await llm.prepareCall({ provider, model, reasoningEffort: 'medium' })
  assert.equal(call.config.model, model)
  assert(call.context.contextWindow > 0)
  assert(call.inputModalities.includes('image'))
  assert.equal(call.retryPolicy.mode, 'normal')
  assert.equal(call.retryPolicy.maxRetries, 0)
  const chunks = []
  for await (const chunk of call.stream({
    ...call.config, sessionId: 'fixture-session', signal: AbortSignal.timeout(10_000),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
  })) chunks.push(chunk)
  assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason), [{ kind: 'stop' }])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'offline')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].body.model, model)
  assert.equal(requests[0].body.stream, true)
  assert.match(requests[0].session, /^[a-f0-9]{32}$/)

  await fiber.dispose()
  assert.deepEqual(llm.listProviders(), [])
  assert.deepEqual(llm.listConfigurableProviders(), [])
  await assert.rejects(llm.discoverModels(plugin.name, { provider }), { code: 'NO_DISCOVERY' })
  assert(closed, 'Plugin did not release its shim')
} finally {
  await ctx.fiber.dispose()
  assert.deepEqual(blocked, [])
}
console.log('PASS: Cordis registration, discovery/update, prepared pi-ai stream and disposal (offline)')
