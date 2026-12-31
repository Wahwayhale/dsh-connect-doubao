import { describe, expect, it } from 'vitest'
import { DoubaoStatsTracker, type RecordSuccessInput } from '../src/doubao-stats.ts'
import { resolveChatUsage } from '../src/doubao-tokens.ts'

const turn: RecordSuccessInput = {
  model: '5', stream: false, continuation: false,
  usage: resolveChatUsage({ messages: [], answerText: 'ok' }),
  durationMs: 1_000, ttftMs: null, decodeMs: 0,
}

const noTimings = { timingSamples: 0, totalQueueMs: 0, totalUpstreamMs: 0, totalDeliveryMs: 0 }

describe('DoubaoStatsTracker turn timings', () => {
  it('keeps separate denominators for requests, successes and completely timed successes', () => {
    const tracker = new DoubaoStatsTracker()
    tracker.recordSuccess({
      ...turn, stream: true, queueMs: 100, upstreamMs: 850, deliveryMs: 50,
      ttftMs: 300, decodeMs: 500,
    })
    tracker.recordSuccess({ ...turn, durationMs: 5_000 })
    expect(tracker.snapshot().lastTurn).toMatchObject({ queueMs: null, upstreamMs: null, deliveryMs: null })
    tracker.recordSuccess({ ...turn, durationMs: 3_000, queueMs: 0, upstreamMs: 2_900, deliveryMs: 100 })
    tracker.recordFailure({ model: turn.model, durationMs: 12_000 })

    expect(tracker.snapshot()).toMatchObject({
      totals: {
        requests: 4, succeeded: 3, failed: 1, totalDurationMs: 21_000, avgDurationMs: 3_000,
        timingSamples: 2, totalQueueMs: 100, totalUpstreamMs: 3_750, totalDeliveryMs: 150,
        avgTtftMs: 300, decodeMs: 500,
      },
      lastTurn: { stream: false, durationMs: 3_000, queueMs: 0, upstreamMs: 2_900, deliveryMs: 100 },
    })
  })

  it.each([
    { name: 'missing stage', input: { queueMs: 0, upstreamMs: 1_000 } },
    { name: 'negative stage', input: { queueMs: -1, upstreamMs: 1_001, deliveryMs: 0 } },
    { name: 'non-finite stage', input: { queueMs: 0, upstreamMs: NaN, deliveryMs: 0 } },
    { name: 'duration mismatch', input: { queueMs: 10, upstreamMs: 1_000, deliveryMs: 0 } },
    { name: 'invalid duration', input: { durationMs: Infinity, queueMs: 0, upstreamMs: 0, deliveryMs: 0 } },
  ])('does not count a $name as a measured turn', ({ input }) => {
    const tracker = new DoubaoStatsTracker()
    tracker.recordSuccess({ ...turn, ...input })
    expect(tracker.snapshot()).toMatchObject({
      totals: { succeeded: 1, ...noTimings },
      lastTurn: { queueMs: null, upstreamMs: null, deliveryMs: null },
    })
  })

  it('rounds cumulative boundaries, resets all sums, and accepts a real zero-duration sample', () => {
    const tracker = new DoubaoStatsTracker()
    tracker.recordSuccess({ ...turn, durationMs: 4.8, queueMs: 1.6, upstreamMs: 2.6, deliveryMs: 0.6 })
    expect(tracker.snapshot().lastTurn).toMatchObject({ durationMs: 5, queueMs: 2, upstreamMs: 2, deliveryMs: 1 })

    tracker.reset()
    expect(tracker.snapshot()).toMatchObject({
      totals: { ...noTimings, totalDurationMs: 0, avgDurationMs: null }, lastTurn: null,
    })
    tracker.recordFailure({ model: turn.model, durationMs: 500 })
    expect(tracker.snapshot().totals.avgDurationMs).toBeNull()
    tracker.recordSuccess({ ...turn, durationMs: 0, queueMs: 0, upstreamMs: 0, deliveryMs: 0 })
    expect(tracker.snapshot()).toMatchObject({
      totals: { ...noTimings, timingSamples: 1, avgDurationMs: 0, totalDurationMs: 500 },
      lastTurn: { queueMs: 0, upstreamMs: 0, deliveryMs: 0 },
    })
  })
})
