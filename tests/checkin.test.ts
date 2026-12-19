import { describe, expect, it } from 'vitest'
import {
  CAMPAIGN_GROUP,
  DOUBAO_CHECKIN_PATH,
  checkinViewOf,
} from '../src/doubao-checkin.ts'

/**
 * The pure mapper is where the card's numbers come from, so it is tested
 * without a network: every branch the card can render is reachable by
 * constructing a detail payload.
 */
describe('checkin view mapping', () => {
  it('reports a signed day with its day count and reward', () => {
    const view = checkinViewOf({
      progress: { total_amount: 1234 },
      tasks: [
        {
          task_kind: 'daily_signin',
          daily_checkin: {
            checked_in_today: true,
            continuous_days: 7,
            total_days: 42,
            last_checkin_date: '2026-12-11',
            reward: { reward_amount: 60 },
          },
        },
      ],
    })
    expect(view.state).toBe('signed')
    expect(view.continuousDays).toBe(7)
    expect(view.totalDays).toBe(42)
    expect(view.rewardAmount).toBe(60)
    expect(view.totalEarned).toBe(1234)
    expect(view.date).toBe('2026-12-11')
    expect(view.ok).toBe(true)
  })

  it('reports an unsigned day without inventing a reward', () => {
    const view = checkinViewOf({
      tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: false, continuous_days: 0 } }],
    })
    expect(view.state).toBe('unsigned')
    expect(view.continuousDays).toBe(0)
    expect(view.rewardAmount).toBeNull()
  })

  it('distinguishes "no signin task at all" from "not signed in"', () => {
    // A campaign without the task is NOT a day the user failed to sign:
    // rendering it as unsigned would push a button that cannot help.
    const view = checkinViewOf({ tasks: [{ task_kind: 'chat' }] })
    expect(view.state).toBe('unknown')
  })

  it('counts only rewards that are claimable and addressable', () => {
    const view = checkinViewOf({
      tasks: [
        { task_status: 2, task_id: 'a', campaign_code: 'x' },
        { task_status: 1, task_id: 'b', campaign_code: 'y' },
        { task_status: 2, campaign_code: 'no-id' },
      ],
      milestones: [{ task_status: 2, task_id: 'c', campaign_code: 'z' }],
    })
    // 'b' is not finished, 'no-id' cannot be claimed, so only a and c count.
    expect(view.claimableCount).toBe(2)
  })

  it('falls back to the Beijing date when the server sends none', () => {
    // 2026-12-11T17:00Z is already the 12th in Beijing (UTC+8).
    const view = checkinViewOf({ tasks: [] }, Date.parse('2026-12-11T17:00:00Z'))
    expect(view.date).toBe('2026-12-12')
  })
})

describe('checkin route contract', () => {
  it('mounts under the plugin namespace', () => {
    expect(DOUBAO_CHECKIN_PATH).toBe('/plugins/dsh-connect-doubao/checkin')
  })

  it('keeps the campaign group the endpoints expect', () => {
    expect(CAMPAIGN_GROUP).toBe('pc_incentive_task_mvp_v3')
  })
})
