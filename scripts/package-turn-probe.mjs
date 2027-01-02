/** Run by check-package.mjs beside the installed tarball, never in the checkout. */
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

const [name, entry] = process.argv.slice(2)
const home = homedir()
assert(process.permission && process.permission.has('child'))
assert.equal(home, process.cwd())
assert.equal(process.env.DSH_DOUBAO_CLI_BIN, join(home, 'disabled.exe'))
assert.equal(fileURLToPath(import.meta.resolve(name)), entry)

// Keep the actual HTTP server, SDK and pipes. Only the one ephemeral loopback
// socket and our Node fixture are allowed, even when the plugin tries fallback.
function deny(operation) {
  process.exitCode = 1 // A caught error (e.g. a best-effort refresh) also fails the probe.
  throw new Error(`Unexpected ${operation} in installed-package probe`)
}
const { listen } = net.Server.prototype
const { connect } = net.Socket.prototype
let server
net.Server.prototype.listen = function (port, host, ...rest) {
  if (server || host !== '127.0.0.1' || port !== 0) deny('listener')
  server = this
  return listen.call(this, port, host, ...rest)
}
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (options.host !== '127.0.0.1' || Number(options.port) !== server?.address()?.port) deny('connection')
  return connect.apply(this, args)
}
const httpFetch = globalThis.fetch
const model = 'fixture-chat'
const imageModel = 'image-gen'
const imageTextModelId = 'person-deepseek-fixture'
let expectedModel = model
let requests = 0
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  const endpoint = `http://127.0.0.1:${server?.address()?.port}/v1/chat/completions`
  if (request.url !== endpoint || request.method !== 'POST') deny('fetch')
  const body = await request.clone().json()
  if (body.model !== expectedModel || !body.stream) deny('model request')
  requests++
  return httpFetch(request, { redirect: 'error' })
}

const bin = process.env.DSH_DOUBAO_CLI_BIN
const fixture = join(import.meta.dirname, 'package-acp-fixture.mjs')
const workers = []
const imageCalls = []
const serviceCalls = []
let serviceRunning = false
const { spawn } = childProcess
childProcess.execFile = (file, args, _options, done) => {
  if (file !== bin) deny('CLI command')
  const cmd = args.join(' ')
  if (cmd === 'model list --json') {
    const models = [{ id: model, name: model }, { id: imageTextModelId, name: 'DeepSeek Fixture' }]
    done(null, JSON.stringify({ ok: true, result: { models } }), '')
    return
  }
  if (cmd === '--service-status') {
    serviceCalls.push(cmd)
    done(null, serviceRunning ? '服务任务状态：已开启（运行中）\n服务任务进程号：4242' : '服务任务状态：未开启', '')
    return
  }
  if (cmd === '--service-start') {
    serviceCalls.push(cmd)
    serviceRunning = true
    done(null, '服务任务已启动', '')
    return
  }
  deny('CLI command')
}
childProcess.spawn = (file, args, options) => {
  // Direct kill already ran. The fixtures have no descendants and no taskkill access.
  if (file === 'taskkill') throw new Error('No process tree')
  if (file === bin && args[0] === '-C' && expectedModel === imageModel) {
    imageCalls.push([...args])
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stdin.once('finish', () => {
      // Only an echoed reference, never a generated image. A download attempt
      // (including one with a truncated signature) fails the fetch guard above.
      const ref = 'https://aka.doubaocdn.com/s/fixture?signature=input&expires=1'
      const emit = frame => child.stdout.write(JSON.stringify(frame) + '\n')
      if (imageCalls.length === 1) {
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'FileBatchUpload' }] } })
        emit({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ uri: ref }] }] } })
      } else {
        const input = JSON.stringify({ image_reference_url_list: [ref] }).replace('&', '\\u0026')
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'image_edit', input }] } })
      }
      emit({ type: 'result', subtype: 'success', is_error: false, result: `图片已生成\n${ref}` })
      child.stdout.end()
    })
    child.stdout.once('end', () => child.emit('close', 0))
    return child
  }
  if (file !== bin || args[0] !== 'acp' || args[1] !== 'serve') deny('subprocess')
  const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${fixture}`, fixture], {
    cwd: options.cwd, env: { SystemRoot: process.env.SystemRoot },
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  const worker = { child, events: [], replies: 0, closed: once(child, 'close') }
  child.on('message', event => worker.events.push(event))
  // Observe the wire separately from IPC: a cancellation notification alone
  // does not prove that the late success actually reached the running plugin.
  createInterface({ input: child.stdout }).on('line', line => {
    if (JSON.parse(line).result?.stopReason === 'end_turn') worker.replies++
  })
  workers.push(worker)
  return child
}
for (const op of ['exec', 'execSync', 'execFileSync', 'fork', 'spawnSync']) childProcess[op] = () => deny(op)
syncBuiltinESMExports()

const { Context } = await import('@deepseek-ai/cordis')
const { BlockAssembler, LlmRuntime } = await import('@deepseek-ai/dsh-llm')
const { default: plugin, DOUBAO_PROVIDER: provider, getPointsUsageLedger } = await import(name)
const ctx = new Context()
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
try {
  const tools = new Map()
  ctx.provide('tools', {
    register(tool) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
  })
  await ctx.plugin(LlmRuntime)
  const llm = ctx.get('llm')
  const fiber = await ctx.plugin(plugin, {
    enabledModelIds: [model, imageModel], imageTextModelId, autoCheckin: false, toolEmulation: false,
  })
  const listed = await llm.discoverModels(name, { provider })
  assert.deepEqual(listed.map(row => row.id), [model, imageModel])

  async function turn(sessionId, messages, mode = 'normal') {
    const call = await llm.prepareCall({ provider, model })
    const collector = new BlockAssembler()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    const finishes = []
    let text = ''
    for await (const chunk of call.stream({ ...call.config, sessionId, messages, signal })) {
      collector.push(chunk)
      if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
      if (chunk.type !== 'text-delta') continue
      text += chunk.text
      if (text === '回答😀') {
        if (mode === 'stream') workers.at(-1).child.send('continue')
        if (mode === 'cancel') controller.abort()
      }
    }
    if (mode === 'timeout') {
      assert(!signal.aborted, 'The probe aborted instead of the plugin deadline firing')
      assert.deepEqual(finishes, ['error'])
      assert.equal(text, '')
      return
    }
    if (mode === 'cancel') {
      assert(controller.signal.aborted, 'No partial response before cancellation')
      assert.deepEqual(finishes, ['aborted'])
      assert.equal(text, '回答😀')
      return
    }
    assert.deepEqual(finishes, ['stop'])
    assert.equal(text, '回答😀结束')
    return collector.message({ model, provider })
  }

  const opening = user('首次')
  const firstA = await turn('A', [opening], 'stream')
  const firstB = await turn('B', [opening], 'stream')
  const history = [opening, firstA, user('追问')]
  history.push(await turn('A', history))
  await turn('A', [...history, user('暂停')], 'cancel')
  // No sleep or explicit process wait: the user immediately retries.
  const resumed = [...history, user('恢复')]
  resumed.push(await turn('A', resumed))
  const followUp = user('另一个问题')
  const secondB = await turn('B', [opening, firstB, followUp])
  // Use a longer transcript: only a prefix comparison can disqualify reuse.
  const edited = { ...firstB, content: [{ type: 'text', text: '已编辑' }] }
  await turn('B', [opening, edited, followUp, secondB, user('编辑后')])

  assert.equal(requests, 7)
  assert.equal(getPointsUsageLedger().view().totalCalls, 6)

  // Start a silent tool on the recovered warm worker. The installed plugin,
  // not the host's 10 s abort, must fail it once and retire that worker.
  process.env.DSH_DOUBAO_TOOL_TIMEOUT_MS = '250'
  await turn('A', [...resumed, user('挂起工具')], 'timeout')
  delete process.env.DSH_DOUBAO_TOOL_TIMEOUT_MS
  assert.equal(getPointsUsageLedger().view().totalCalls, 6)
  await turn('A', [...resumed, user('超时后继续')])
  assert.equal(requests, 9)

  // A successful CLI turn without an image must fail the alias without replay.
  // Do not let a CLI success message masquerade as a delivered image.
  expectedModel = imageModel
  const imageArgs = [
    '-C', join(home, '.dsh', 'doubao-cli-workspace'), '--model', imageTextModelId,
    '--permission-mode', 'always_allow', '--output-format', 'stream-json', '-p', '-',
  ]
  const image = await llm.prepareCall({ provider, model: imageModel })
  const finishes = []
  for await (const part of image.stream({ ...image.config, messages: [user('绘图')], signal: AbortSignal.timeout(10_000) })) {
    if (part.type === 'finish') finishes.push(part.reason.kind)
  }
  assert.deepEqual(finishes, ['error'])
  assert.deepEqual(imageCalls, [imageArgs])
  const native = tools.get('doubao_generate_image')
  const noImage = await native.execute({ prompt: '海报', mode: 'design', imageTextModelId: model })
  assert.match(noImage, /未获得可交付的图片文件.*不要自动重试。$/)
  assert.doesNotMatch(noImage, /图片已生成|产物文件|doubaocdn|signature=/)

  const closed = once(server, 'close')
  let deadline
  try {
    await Promise.race([
      Promise.all([fiber.dispose(), closed, ...workers.map(worker => worker.closed)]),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Installed plugin failed to close HTTP or ACP')), 5_000)
      }),
    ])
  } finally {
    clearTimeout(deadline)
  }
  assert(!server.listening)
  assert.deepEqual(llm.listProviders(), [])
  assert.equal(requests, 10)
  assert.deepEqual(imageCalls, [imageArgs, imageArgs])
  assert.deepEqual(workers.map(worker => worker.replies), [3, 2, 1, 1, 1])
  assert(workers.every(({ child }) => child.killed), 'An ACP fixture exited before plugin cleanup')
  const [a, b, recovered, changed, afterTimeout] = workers.map(worker => worker.events)
  assert.deepEqual(a, [{ text: '首次' }, { text: '追问' }, { text: '暂停' }, { cancelled: true }])
  assert.deepEqual(b, [{ text: '首次' }, { text: '另一个问题' }])
  assert.equal(recovered.length, 2)
  assert.deepEqual(recovered[1], { text: '挂起工具' })
  assert.equal(afterTimeout.length, 1)
  assert.match(afterTimeout[0].text, /首次.*追问.*恢复.*超时后继续$/s)
  assert.doesNotMatch(afterTimeout[0].text, /挂起工具|暂停/)
  assert.match(recovered[0].text, /首次.*追问.*恢复$/s)
  assert.doesNotMatch(recovered[0].text, /暂停/)
  assert.equal(changed.length, 1)
  assert.match(changed[0].text, /首次.*已编辑.*另一个问题.*编辑后$/s)
  const ledger = getPointsUsageLedger().view()
  assert.equal(ledger.totalCalls, 8)
  assert.equal(ledger.entries.filter(item => item.model === 'skill:seedream').length, 1)
  assert(ledger.entries.every(item => item.points === null))
  assert.equal(serviceRunning, true)
  assert.deepEqual(serviceCalls, ['--service-status', '--service-start', '--service-status'])
  console.log('PASS: installed DSH stream, 2 chat sessions, 10 loopback requests, 1 cancel, 1 tool timeout, 8 ledger entries, 5 ACP fixtures closed')
  console.log('PASS: installed image-gen and doubao_generate_image used --model ' + imageTextModelId + ' once each')
  console.log('PASS: no reference downloads or replays; undelivered native CLI success metered once')
} finally {
  for (const { child } of workers) if (child.exitCode === null && child.signalCode === null) child.kill()
  await ctx.fiber.dispose()
}
