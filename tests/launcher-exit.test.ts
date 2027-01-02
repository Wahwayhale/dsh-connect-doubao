/**
 * Regression for #41: on Windows the msedge.exe launcher exits immediately
 * after handing the URL to an already-running browser, while the real browser
 * (with our dedicated profile and dynamic debug port) comes up a few hundred
 * milliseconds later. Treating the launcher exit as "browser closed" aborted
 * sign-in before the user could scan (#41).
 */
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { isBrowserGone, waitForDevtools } from '../src/doubao-auth-browser.ts'

let servers: Server[] = []

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
  servers = []
})

/** Start a fake CDP endpoint that only answers after `readyAfter` ms. */
async function fakeCdp(readyAfter: number): Promise<number> {
  const started = Date.now()
  const server = createServer((req, res) => {
    if (req.url === '/json/version' && Date.now() - started >= readyAfter) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1/fake' }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  servers.push(server)
  const address = server.address()
  return typeof address === 'object' && address !== null ? address.port : 0
}

describe('browser launcher exit must not abort sign-in (#41)', () => {
  it('waitForDevtools keeps polling the dynamic port after the launcher exits', async () => {
    const port = await fakeCdp(600)
    // The launcher has already exited; the browser is still coming up.
    const attached = await waitForDevtools(port, Date.now() + 5_000, () => true)
    expect(attached).toBeDefined()
    expect(attached!.port).toBe(port)
    expect(attached!.attachedExisting).toBe(false)
  })

  it('isBrowserGone is false while CDP still answers, even after launcher exit', async () => {
    const port = await fakeCdp(0)
    expect(await isBrowserGone(true, false, port)).toBe(false)
  })

  it('isBrowserGone is true only when CDP is unreachable after launcher exit', async () => {
    // A port nobody listens on.
    expect(await isBrowserGone(true, false, 1)).toBe(true)
  })

  it('isBrowserGone stays false for an attached existing browser regardless of launcher state', async () => {
    // attachedExisting bypasses the check entirely (that browser owns its port).
    expect(await isBrowserGone(true, true, 1)).toBe(false)
  })
})
