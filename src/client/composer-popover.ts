import { findComposerContainer } from './composer-insert.ts'

/** The card is portalled to body, so all dimensions here are in CSS viewport pixels. */
type Bounds = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>

const EDGE = 12
const GAP = 8
const CARD_WIDTH = 376
const CARD_HEIGHT = 500

export interface ComposerPopoverLayout {
  left: number
  width: number
  maxHeight: number
  top?: number
  bottom?: number
}

export function composerPopoverLayout(
  anchor: Bounds,
  view: Bounds,
  layoutHeight: number,
  composer?: Pick<Bounds, 'left' | 'right'>,
): ComposerPopoverLayout {
  const leftEdge = Math.max(view.left + EDGE, composer?.left ?? view.left)
  const rightEdge = Math.min(view.right - EDGE, composer?.right ?? view.right)
  const width = Math.min(CARD_WIDTH, Math.max(0, rightEdge - leftEdge))
  const left = Math.max(leftEdge, Math.min(anchor.right, rightEdge) - width)

  // Keep the usual position above the button when it fits. Limit the *whole*
  // card to the chosen side, even when the editor grows or the keyboard opens.
  const topEdge = view.top + EDGE
  const bottomEdge = view.bottom - EDGE
  const aboveEnd = Math.min(anchor.top - GAP, bottomEdge)
  const belowStart = Math.max(anchor.bottom + GAP, topEdge)
  const above = aboveEnd - topEdge
  const below = bottomEdge - belowStart
  const up = above >= CARD_HEIGHT || above >= below
  const maxHeight = Math.max(0, Math.min(CARD_HEIGHT, up ? above : below))
  return {
    left, width, maxHeight,
    ...(up ? { bottom: layoutHeight - aboveEnd } : { top: belowStart }),
  }
}

/** Reposition while open, including pinned cards in resizable or scrolling panes. */
export function observeComposerPopover(anchor: HTMLElement, update: (layout: ComposerPopoverLayout) => void) {
  const composer = findComposerContainer(anchor)
  const pane = anchor.closest('dialog, [role="dialog"], main, [role="main"]')
  const viewport = window.visualViewport
  let last: ComposerPopoverLayout | undefined
  const reposition = (): void => {
    const height = document.documentElement.clientHeight || window.innerHeight
    const width = document.documentElement.clientWidth || window.innerWidth
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const bounds = pane?.clientWidth && pane.clientHeight ? pane.getBoundingClientRect() : undefined
    const view = {
      left: Math.max(left, bounds?.left ?? 0),
      top: Math.max(top, bounds?.top ?? 0),
      right: Math.min(left + (viewport?.width ?? width), bounds?.right ?? width),
      bottom: Math.min(top + (viewport?.height ?? height), bounds?.bottom ?? height),
    }
    const next = composerPopoverLayout(anchor.getBoundingClientRect(), view, height, composer?.getBoundingClientRect())
    if (last && last.width === next.width && last.left === next.left && last.maxHeight === next.maxHeight
      && last.top === next.top && last.bottom === next.bottom) return
    last = next
    update(next)
  }
  const onScroll = (event: Event): void => {
    if (event.target instanceof Element && !event.target.contains(anchor)) return
    reposition()
  }
  reposition()
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reposition)
  observer?.observe(anchor)
  if (composer) observer?.observe(composer)
  if (pane) observer?.observe(pane)
  window.addEventListener('resize', reposition)
  window.addEventListener('scroll', onScroll, true)
  viewport?.addEventListener('resize', reposition)
  viewport?.addEventListener('scroll', reposition)
  return () => {
    observer?.disconnect()
    window.removeEventListener('resize', reposition)
    window.removeEventListener('scroll', onScroll, true)
    viewport?.removeEventListener('resize', reposition)
    viewport?.removeEventListener('scroll', reposition)
  }
}
