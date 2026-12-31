import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, promises as fs, readdirSync, rmSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  __setPointsUsageLedgerForTests,
  PointsUsageLedger,
  remainingPointsOfQuota,
} from '../src/doubao-points-ledger.ts'
import { registerDoubaoPointsUsageRoute, DOUBAO_POINTS_USAGE_PATH } from '../src/doubao-status.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import type { DoubaoModelInfo } from '../src/doubao-catalog.ts'
import type { DoubaoChatResult } from '../src/doubao-types.ts'

const fetchQuotaMock = vi.fn(async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }))
vi.mock('../src/doubao-quota.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-quota.ts')>()
  return { ...actual, fetchQuota: (...args: unknown[]) => fetchQuotaMock(...args) }
})
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename), writeFile: vi.fn(actual.writeFile) }
})

const shims: DoubaoShim[] = []
afterEach(async () => {
  __setPointsUsageLedgerForTests(undefined)
  fetchQuotaMock.mockClear()
  for (const s of shims.splice(0)) await s.close()
})

function makeFakeRes(): { res: ServerResponse; state: { status: number; body: string } } {
  const state = { status: 0, body: '' }
  const res = {
    writeHead(code: number) { state.status = code; return res },
    end(body?: unknown) { state.body = body === undefined ? '' : String(body) },
  } as unknown as ServerResponse
  return { res, state }
}

function makeFakeReq(method: string, body?: unknown, writeHeader = true): IncomingMessage {
  const headers: Record<string, string> = { host: '127.0.0.1:39517' }
  if (writeHeader) headers['x-dsh-doubao-write'] = '1'
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const base = { method, headers }
  return Object.assign(base, {
    async *[Symbol.asyncIterator]() { for (const c of payload) yield c },
  }) as unknown as IncomingMessage
}

describe('PointsUsageLedger persistence', () => {
  const stats = { inputTokens: 2, outputTokens: 1, durationMs: 10 }
  let dir: string
  let storagePath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'doubao-ledger-'))
    storagePath = join(dir, 'ledger.json')
  })
  afterEach(() => {
    vi.mocked(rename).mockReset()
    vi.mocked(writeFile).mockReset()
    rmSync(dir, { recursive: true, force: true })
  })

  const open = (read = async () => 100) => new PointsUsageLedger(read, { storagePath })
  const append = (ledger: PointsUsageLedger, model: string) => ledger.begin({ model, modelName: model }).complete(stats)

  function holdNextRename() {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      started.resolve()
      await release.promise
      await fs.rename(from, to)
    })
    return { started: started.promise, release: release.resolve }
  }

  it('serializes concurrent saves and resolves complete only after publication', async () => {
    const ledger = open()
    const gate = holdNextRename()
    const turn = ledger.begin({ model: 'a', modelName: 'a' })
    const completed = vi.fn()
    const first = turn.complete(stats).then(completed)
    const repeated = turn.complete(stats).then(completed)
    await gate.started
    const more = ['b', 'c'].map(model => append(ledger, model))
    try {
      await vi.waitFor(() => expect(ledger.view().totalCalls).toBe(3))
      expect(writeFile).toHaveBeenCalledOnce()
      expect(completed).not.toHaveBeenCalled()
      expect(open().view().totalCalls).toBe(0)
    } finally { gate.release() }
    await Promise.all([first, repeated, ...more])
    expect(open().view().entries).toEqual(ledger.view().entries)
    expect(readdirSync(dir)).toEqual(['ledger.json'])
  })

  it('preserves an in-flight publication when the next queued write fails', async () => {
    const ledger = open()
    const gate = holdNextRename()
    const first = append(ledger, 'first')
    await gate.started
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('disk full'))
    const next = append(ledger, 'second')
    try {
      await vi.waitFor(() => expect(ledger.view().totalCalls).toBe(2))
    } finally { gate.release() }
    await Promise.all([first, next])
    expect(open().view().entries.map(e => e.model)).toEqual(['first'])
    expect(readdirSync(dir)).toEqual(['ledger.json'])
  })

  it('clear invalidates a pending rename and queued snapshots synchronously', async () => {
    const ledger = open()
    await append(ledger, 'saved')
    const gate = holdNextRename()
    const pending = append(ledger, 'publishing')
    await gate.started
    const queued = append(ledger, 'queued')
    try {
      await vi.waitFor(() => expect(ledger.view().totalCalls).toBe(3))
      ledger.clear()
      expect(ledger.view().totalCalls).toBe(0)
      expect(open().view().totalCalls).toBe(0)
    } finally { gate.release() }
    await Promise.all([pending, queued])
    expect(open().view().totalCalls).toBe(0)
    expect(readdirSync(dir)).toEqual(['ledger.json'])
  })

  it('ignores a pre-clear after-read that finishes after a new save', async () => {
    const after = Promise.withResolvers<number>()
    const started = Promise.withResolvers<void>()
    const ledger = open(vi.fn(async () => 100).mockResolvedValueOnce(100).mockImplementationOnce(() => {
      started.resolve()
      return after.promise
    }))
    const pending = append(ledger, 'old')
    await started.promise
    ledger.clear()
    await append(ledger, 'new')
    after.resolve(97)
    await pending
    expect(ledger.view().entries.map(e => e.model)).toEqual(['new'])
    expect(open().view().entries).toEqual(ledger.view().entries)
  })

  it('keeps the last snapshot on partial write or rename failure and recovers on the next save', async () => {
    const ledger = open()
    await append(ledger, 'saved')
    vi.mocked(writeFile).mockImplementationOnce(async (file) => {
      await fs.writeFile(file, '{')
      throw new Error('disk full')
    })
    await append(ledger, 'partial')
    vi.mocked(rename).mockRejectedValueOnce(new Error('busy'))
    await append(ledger, 'busy')
    expect(open().view().entries.map(e => e.model)).toEqual(['saved'])
    expect(readdirSync(dir)).toEqual(['ledger.json'])
    await append(ledger, 'recovered')
    expect(open().view().entries.map(e => e.model)).toEqual(['recovered', 'busy', 'partial', 'saved'])
  })
})

describe('PointsUsageLedger — measured per-call points deduction', () => {
  it('computes integer balance delta per call, aggregates by model and keeps newest first', async () => {
    const readings = [1000, 994, 994, 989] // call 1: 6 pts, call 2: 5 pts
    const ledger = new PointsUsageLedger(async () => readings.shift(), { now: (() => {
      let t = 1_700_000_000_000
      return () => (t += 1000)
    })() })

    const p1 = ledger.begin({ model: 'm1', modelName: '模型一' })
    await p1.complete({ inputTokens: 200, outputTokens: 80, durationMs: 4_200 })
    const p2 = ledger.begin({ model: 'm2', modelName: '模型二' })
    await p2.complete({ inputTokens: 300, outputTokens: 120, durationMs: 8_000 })

    const v = ledger.view()
    expect(v.totalCalls).toBe(2)
    expect(v.totalMeasuredPoints).toBe(11)
    expect(v.entries[0]!.model).toBe('m2')
    expect(v.entries[0]!.points).toBe(5)
    expect(v.entries[1]!.points).toBe(6)
    expect(v.byModel).toHaveLength(2)
    expect(v.byModel[0]!.model).toBe('m1') // 6 > 5 sorted by points desc
    expect(v.byModel[0]!.points).toBe(6)
  })

  it('counts measured calls including zeroes using the same server midnight as the daily totals', async () => {
    const midnight = new Date(2026, 11, 31).getTime()
    let now = midnight - 1
    const readings = [100, 94, undefined, 94, 94]
    const ledger = new PointsUsageLedger(async () => readings.shift(), { now: () => now })
    const append = (model: string) => ledger.begin({ model, modelName: model })
      .complete({ inputTokens: 1, outputTokens: 1, durationMs: 1 })

    await append('image') // 6 points yesterday
    expect(ledger.view()).toMatchObject({ todayCalls: 1, todayMeasuredCount: 1, todayMeasuredPoints: 6 })

    now = midnight
    await append('image') // unknown at midnight
    expect(ledger.view()).toMatchObject({ todayCalls: 1, todayMeasuredCount: 0, todayMeasuredPoints: 0 })

    now++
    await append('flash') // measured zero
    expect(ledger.view()).toMatchObject({
      todayCalls: 2, todayMeasuredCount: 1, todayMeasuredPoints: 0,
      totalCalls: 3, measuredCount: 2, totalMeasuredPoints: 6,
      byModel: [{ model: 'image', calls: 2, points: 6 }, { model: 'flash', calls: 1, points: 0 }],
    })
    expect(ledger.view(new Date(2027, 0, 1).getTime())).toMatchObject({
      todayCalls: 0, todayMeasuredCount: 0, todayMeasuredPoints: 0, totalCalls: 3,
    })
  })

  it('does not count a rising balance as a measured zero with a custom reader', async () => {
    const readings = [100, 294, 294, 294]
    const ledger = new PointsUsageLedger(async () => readings.shift())
    for (let i = 0; i < 2; i++) {
      await ledger.begin({ model: 'image-gen', modelName: 'Seedream' })
        .complete({ inputTokens: 2, outputTokens: 1, durationMs: 10 })
    }
    expect(ledger.view().entries.map(e => e.points)).toEqual([0, null])
    expect(ledger.view()).toMatchObject({ totalCalls: 2, measuredCount: 1, totalMeasuredPoints: 0 })
  })

  it('records one unmeasured success when the after-read throws', async () => {
    const read = vi.fn<() => Promise<number>>().mockResolvedValueOnce(100).mockRejectedValueOnce(new Error('offline'))
    const ledger = new PointsUsageLedger(read)
    const turn = ledger.begin({ model: 'm', modelName: 'M' })
    const stats = { inputTokens: 1, outputTokens: 1, durationMs: 1 }
    await Promise.all([turn.complete(stats), turn.complete(stats)])
    expect(read).toHaveBeenCalledTimes(2)
    expect(ledger.view().entries.map(e => e.points)).toEqual([null])
  })

  it('marks points null when balance unreadable, ignores discarded probes and bounds ring buffer', async () => {
    const ledger = new PointsUsageLedger(async () => undefined, { maxEntries: 2 })
    const discarded = ledger.begin({ model: 'm', modelName: 'M' })
    discarded.discard()
    await discarded.complete({ inputTokens: 1, outputTokens: 1, durationMs: 1 })
    expect(ledger.view().totalCalls).toBe(0)

    for (let i = 0; i < 3; i++) {
      const p = ledger.begin({ model: 'm', modelName: `M${i}` })
      await p.complete({ inputTokens: 10, outputTokens: 5, durationMs: 100 })
    }
    const v = ledger.view()
    expect(v.totalCalls).toBe(2) // capped at maxEntries=2
    expect(v.entries[0]!.modelName).toBe('M2')
    expect(v.entries[0]!.points).toBeNull()
    expect(v.measuredCount).toBe(0)
    expect(v.totalMeasuredPoints).toBe(0)
  })

  it('remainingPointsOfQuota prefers official remainingPoints and falls back to window sums', () => {
    expect(remainingPointsOfQuota({
      exhausted: false, fetchedAt: 1, remainingPoints: 489,
      windows: [{ type: 'incentive', windowType: 3, usedPercent: 92, remainingPercent: 8, resetsAt: 1, startedAt: 0, windowMs: 0, usedAmount: 6011, totalAmount: 6500 }],
    })).toBe(489)
    expect(remainingPointsOfQuota({
      exhausted: false, fetchedAt: 1,
      windows: [{ type: 'incentive', windowType: 3, usedPercent: 92, remainingPercent: 8, resetsAt: 1, startedAt: 0, windowMs: 0, usedAmount: 6011, totalAmount: 6500 }],
    })).toBe(489)
    expect(remainingPointsOfQuota({ exhausted: false, fetchedAt: 1, windows: [], error: 'HTTP 500' })).toBeUndefined()
  })

  it('serves GET view and guards POST reset with write header via registerDoubaoPointsUsageRoute', async () => {
    const ledger = new PointsUsageLedger(async () => 100)
    const p = ledger.begin({ model: 'm', modelName: 'M' })
    await p.complete({ inputTokens: 10, outputTokens: 10, durationMs: 500 })

    let route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> } | undefined
    const disposer = vi.fn()
    const webServer = {
      register(r: typeof route) { route = r; return disposer },
    }
    const dispose = registerDoubaoPointsUsageRoute({ webServer: webServer as never }, {
      read: () => ledger.view(),
      reset: () => ledger.clear(),
    })
    expect(route?.path).toBe(DOUBAO_POINTS_USAGE_PATH)
    expect(dispose).toBeDefined()

    const getOut = makeFakeRes()
    await route!.handler(makeFakeReq('GET'), getOut.res)
    expect(getOut.state.status).toBe(200)
    expect(JSON.parse(getOut.state.body).totalCalls).toBe(1)

    // POST without write header -> 403 and does not clear.
    const badPost = makeFakeRes()
    await route!.handler(makeFakeReq('POST', { action: 'reset' }, false), badPost.res)
    expect(badPost.state.status).toBe(403)
    expect(ledger.view().totalCalls).toBe(1)

    // Proper POST reset clears.
    const okPost = makeFakeRes()
    await route!.handler(makeFakeReq('POST', { action: 'reset' }, true), okPost.res)
    expect(okPost.state.status).toBe(200)
    expect(JSON.parse(okPost.state.body).totalCalls).toBe(0)
    expect(ledger.view().totalCalls).toBe(0)
    dispose()
  })

  it('shim records measured consumption in background WITHOUT blocking response on after-balance read', async () => {
    let resolveAfter: ((v: number | undefined) => void) | undefined
    let calls = 0
    const ledger = new PointsUsageLedger(async () => {
      calls += 1
      if (calls === 1) return Promise.resolve(500) // before-balance
      return new Promise<number | undefined>((res) => { resolveAfter = res }) // after-balance gated
    })
    __setPointsUsageLedgerForTests(ledger)

    const catalog: DoubaoModelInfo[] = [{ id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', reasoning: false }]
    const chatImpl = async (): Promise<DoubaoChatResult> => ({
      text: '好的', thinking: false, images: [], conversationId: 'conv-ledger-1',
    })
    const shim = createDoubaoShim({ chatImpl, modelsProvider: () => catalog, toolEmulation: () => true })
    shims.push(shim)
    const base = await shim.baseUrl()

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'seed-2-2-preview', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    await res.json()
    // Response already returned to caller while after-balance read is still pending!
    expect(resolveAfter).toBeDefined()
    expect(ledger.view().totalCalls).toBe(0)

    // Now let the after-balance read resolve (500 -> 497 => 3 points consumed).
    resolveAfter!(497)
    await new Promise((r) => setTimeout(r, 20))
    const v = ledger.view()
    expect(v.totalCalls).toBe(1)
    expect(v.entries[0]!.points).toBe(3)
    expect(v.entries[0]!.model).toBe('seed-2-2-preview')
  })
})
