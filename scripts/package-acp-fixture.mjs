/** Stand-in for `doubao acp serve` in the installed-package check. No account or network. */
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

assert(process.send && process.permission && !process.permission.has('child'))
const sessionId = `fixture-${process.pid}`
const send = payload => console.log(JSON.stringify({ jsonrpc: '2.0', ...payload }))
const update = data => send({ method: 'session/update', params: { sessionId, update: data } })
const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
let pending
let stalled = false
let model
function finish() {
  assert.notEqual(pending, undefined)
  chunk('结束')
  send({ id: pending, result: { stopReason: 'end_turn' } })
  pending = undefined
}

process.on('disconnect', () => process.exit(0))
process.on('message', message => {
  assert.equal(message, 'continue')
  finish()
})
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } })
  else if (method === 'session/new') send({ id, result: { sessionId } })
  else if (method === 'session/set_config_option') {
    assert.equal(params.sessionId, sessionId)
    if (params.configId === 'model') model = params.value
    else assert.equal(params.configId, 'effort')
    send({ id, result: {} })
  } else if (method === 'session/prompt') {
    assert.equal(model, 'fixture-chat', 'Expected the selected model on the ACP session')
    assert.equal(params.sessionId, sessionId)
    assert.equal(pending, undefined)
    pending = id
    const text = params.prompt.map(part => part.text).join('')
    process.send({ text })
    if (text.endsWith('挂起工具')) {
      stalled = true
      update({ sessionUpdate: 'tool_call', toolCallId: 'stalled', title: 'fixture', status: 'in_progress' })
      continue // No text, tool result or prompt response, even on cancel.
    }
    chunk('回')
    chunk('答😀')
    if (text.endsWith('暂停')) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'slow', title: 'fixture', status: 'in_progress' })
    } else if (!text.endsWith('首次')) finish()
    // On the first turn we only finish once the host actually sees the prefix.
  } else if (method === 'session/cancel') {
    assert.equal(params.sessionId, sessionId)
    if (stalled) continue
    process.send({ cancelled: true })
    finish() // Deliberately race cancellation with a late success.
  } else assert.fail(`Unexpected ACP method: ${method}`)
}
