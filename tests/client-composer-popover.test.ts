import { describe, expect, it } from 'vitest'
import { composerPopoverLayout } from '../src/client/composer-popover.ts'

const desktop = { left: 0, top: 0, right: 1024, bottom: 720 }
const trigger = { left: 709, right: 831, top: 624, bottom: 652 }

describe('composer mini-card placement', () => {
  it('keeps the button alignment and caps the entire card on a spacious desktop', () => {
    expect(composerPopoverLayout(trigger, desktop, 720)).toEqual({
      left: 455, width: 376, bottom: 104, maxHeight: 500,
    })
  })

  it('fits a narrow split pane even though the browser window is wide', () => {
    const button = { left: 700, right: 822, top: 433, bottom: 461 }
    const composer = { left: 565, right: 875 }
    expect(composerPopoverLayout(button, { ...desktop, bottom: 550 }, 550, composer)).toEqual({
      left: 565, width: 310, bottom: 125, maxHeight: 413,
    })
  })

  it('opens below an upper trigger instead of clipping the tabs off screen', () => {
    const button = { left: 295, right: 417, top: 158, bottom: 186 }
    const layout = composerPopoverLayout(button, desktop, 720, { left: 50, right: 470 })
    expect(layout).toEqual({ left: 50, width: 376, top: 194, maxHeight: 500 })
  })

  it('respects all four edges as a zoomed viewport or dialog moves around the anchor', () => {
    const view = { left: 80, top: 100, right: 410, bottom: 540 }
    for (const top of [112, 235, 308, 422, 500]) {
      for (const right of [160, 300, 408]) {
        const button = { left: right - 80, top, right, bottom: top + 28 }
        const layout = composerPopoverLayout(button, view, 900)
        const y = layout.top ?? (900 - layout.bottom! - layout.maxHeight)
        expect(layout.left).toBeGreaterThanOrEqual(view.left + 12)
        expect(layout.left + layout.width).toBeLessThanOrEqual(view.right - 12)
        expect(y).toBeGreaterThanOrEqual(view.top + 12)
        expect(y + layout.maxHeight).toBeLessThanOrEqual(view.bottom - 12)
        expect(layout.maxHeight).toBeGreaterThan(0)
        expect(y >= button.bottom + 8 || y + layout.maxHeight <= top - 8).toBe(true)
      }
    }
  })
})
