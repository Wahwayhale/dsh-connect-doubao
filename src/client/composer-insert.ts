/**
 * Safe prompt-template insertion helper for the dialog composer mini-card.
 *
 * Implements Option A (zero accidental credit spend): clicking an upstream
 * capability card populates the DSH chat composer with a structured prompt
 * template so the user can fill in parameters and review before sending.
 *
 * Supports every composer engine used in DSH / Electron / Web hosts:
 *   - React 18/19 controlled `<textarea>` (anchor-scoped discovery, `_valueTracker`
 *     reset + native setter + `InputEvent`, plus `execCommand('insertText')`)
 *   - CodeMirror 6 (`.cm-content` / `cmView.view.dispatch` / `insertText`)
 *   - ProseMirror / TipTap / Lexical / Slate / `contenteditable="plaintext-only"`
 *     (`execCommand('insertText')` -> `ClipboardEvent('paste')` -> `beforeinput` -> DOM fallback)
 *   - Open Shadow DOM hosts
 *   - Dual clipboard fallback (`navigator.clipboard.writeText` + offscreen `<textarea>` `execCommand('copy')`)
 *
 * @module dsh-connect-doubao/client-composer-insert
 */

export type ComposerInsertResult = 'inserted' | 'copied' | 'failed'

export interface InsertComposerOptions {
  /** Stop trying other editors or clipboard fallbacks when the originating view is gone. */
  signal?: AbortSignal
  /** DOM element inside the composer toolbar (e.g. `conversation.input.right` wrapper) to scope discovery first. */
  anchorEl?: HTMLElement | null | undefined
}

const EDITABLE_SELECTOR = [
  'textarea:not([disabled]):not([readonly])',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]:not([aria-readonly="true"]):not([aria-disabled="true"])',
].join(', ')

function isVisibleEditable(el: HTMLElement, minWidth = 24): boolean {
  if (typeof el.closest === 'function') {
    if (el.closest('.dbq-rate-popover, .dbq-card, [aria-hidden="true"], [inert]') !== null) return false
  }
  const className = typeof el.className === 'string' ? el.className : ''
  if (className.includes('xterm-helper-textarea')) return false
  if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false
      const opacity = Number.parseFloat(style.opacity || '1')
      if (Number.isFinite(opacity) && opacity <= 0.01) return false
    } catch {
      /* Ignore detached or mock elements in tests. */
    }
  }

  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect()
    // Reject 0px / 1px measurement, clipboard, or terminal helper textareas.
    if (rect.width < minWidth || rect.height < 12) return false
  }
  return true
}

/** The slot itself can be display:contents or just the toolbar. Only measure a
 * local layout box shared with the editor, never a global search result. */
export function findComposerContainer(anchor: HTMLElement): HTMLElement | null {
  let parent = anchor.parentElement
  for (let depth = 0; parent && parent !== document.body && depth < 10; depth++, parent = parent.parentElement) {
    if (!parent.clientWidth) continue
    for (const editor of parent.querySelectorAll<HTMLElement>('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) {
      if (isVisibleEditable(editor, 120)) return parent
    }
  }
  return null
}

function queryEditablesInRoot(root: ParentNode): HTMLElement[] {
  if (typeof root.querySelectorAll !== 'function') return []
  const found: HTMLElement[] = []
  const seen = new Set<HTMLElement>()
  const addFrom = (container: ParentNode): void => {
    let nodes: NodeListOf<Element>
    try {
      nodes = container.querySelectorAll(EDITABLE_SELECTOR)
    } catch {
      // Minimal test mocks may only accept simple selectors like 'textarea'.
      nodes = container.querySelectorAll('textarea:not([disabled]):not([readonly])')
    }
    for (const node of nodes) {
      const el = node as HTMLElement
      if (!seen.has(el) && isVisibleEditable(el)) {
        seen.add(el)
        found.push(el)
      }
    }
    // Walk open shadow roots if any custom-element composer wraps the editor.
    try {
      const all = container.querySelectorAll('*')
      for (const el of all) {
        const sr = (el as HTMLElement).shadowRoot
        if (sr !== null && sr !== undefined) addFrom(sr)
      }
    } catch {
      /* Safe on minimal mocks. */
    }
  }
  addFrom(root)
  return found
}

function rankCandidates(candidates: HTMLElement[]): HTMLElement[] {
  return [...candidates].sort((a, b) => {
    const ar = typeof a.getBoundingClientRect === 'function' ? a.getBoundingClientRect() : { top: 0, width: 300, height: 40 }
    const br = typeof b.getBoundingClientRect === 'function' ? b.getBoundingClientRect() : { top: 0, width: 300, height: 40 }
    // Prefer wide composer boxes (>= 120px) over narrow inline search/tag inputs.
    const aWide = ar.width >= 120 ? 1 : 0
    const bWide = br.width >= 120 ? 1 : 0
    if (aWide !== bWide) return bWide - aWide
    // Then prefer the bottom-most visible editable element (chat composer).
    return br.top - ar.top
  })
}

function findComposerCandidates(anchorEl?: HTMLElement | null): HTMLElement[] {
  const ordered: HTMLElement[] = []
  const seen = new Set<HTMLElement>()
  const pushRanked = (list: HTMLElement[]): void => {
    for (const el of rankCandidates(list)) {
      if (!seen.has(el)) {
        seen.add(el)
        ordered.push(el)
      }
    }
  }

  // 1. Walk UP from our `conversation.input.right` anchor to hit the exact active composer first.
  let cur: HTMLElement | null | undefined = anchorEl?.parentElement
  for (let depth = 0; cur != null && depth < 10; depth++, cur = cur.parentElement) {
    const local = queryEditablesInRoot(cur)
    if (local.length > 0) {
      pushRanked(local)
      break
    }
  }

  // 2. Global fallback across document (and open shadow roots).
  if (typeof document !== 'undefined') {
    pushRanked(queryEditablesInRoot(document))
  }
  return ordered
}

function isTextareaElement(el: HTMLElement): el is HTMLTextAreaElement {
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'TEXTAREA') return true
  // Support lightweight mock textareas in unit tests that expose `.value` without `.tagName`.
  return tag === '' && typeof (el as HTMLTextAreaElement).value === 'string'
}

function insertIntoTextarea(textarea: HTMLTextAreaElement, text: string): boolean {
  const existing = textarea.value ?? ''
  const chunk = existing.trim() === '' ? text : `\n${text}`
  const nextValue = existing.trim() === '' ? text : `${existing.replace(/\s+$/, '')}\n${text}`
  const probe = text.slice(0, Math.min(text.length, 24))

  try {
    textarea.focus()
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(existing.length, existing.length)
    }
  } catch {
    /* Ignore focus error in headless/mock environments. */
  }

  // Strategy 1: Native browser `execCommand('insertText')` — triggers Blink + React 18/19 onChange & preserves Undo.
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    try {
      const ok = document.execCommand('insertText', false, chunk)
      if (ok || (textarea.value ?? '').includes(probe)) {
        return true
      }
    } catch {
      /* Fall through to React native value setter. */
    }
  }

  // Strategy 2: Reset React's `_valueTracker` + native prototype setter + InputEvent('input') & Event('change').
  const tracker = (textarea as unknown as { _valueTracker?: { setValue?: (v: string) => void } })._valueTracker
  try {
    tracker?.setValue?.(existing === nextValue ? '' : existing)
  } catch {
    /* Ignore tracker internals if absent. */
  }

  const proto = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : undefined
  const desc = proto !== undefined ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined
  if (typeof desc?.set === 'function') {
    try {
      desc.set.call(textarea, nextValue)
    } catch {
      textarea.value = nextValue
    }
  } else {
    textarea.value = nextValue
  }

  const inputEvent = typeof InputEvent === 'function'
    ? new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'insertText', data: chunk })
    : new Event('input', { bubbles: true })
  textarea.dispatchEvent(inputEvent)
  textarea.dispatchEvent(new Event('change', { bubbles: true }))

  try {
    textarea.focus()
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(nextValue.length, nextValue.length)
    }
  } catch {
    /* Ignore focus/selection error. */
  }

  return (textarea.value ?? '').includes(probe)
}

function collapseSelectionToEnd(editable: HTMLElement): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (typeof document.createRange !== 'function' || typeof window.getSelection !== 'function') return
  try {
    const range = document.createRange()
    range.selectNodeContents(editable)
    range.collapse(false)
    const sel = window.getSelection()
    if (sel !== null) {
      sel.removeAllRanges()
      sel.addRange(range)
    }
  } catch {
    /* Ignore selection error. */
  }
}

function waitEditorCommit(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

async function insertIntoRichEditable(editable: HTMLElement, text: string, signal?: AbortSignal): Promise<boolean> {
  const existing = editable.textContent ?? ''
  const chunk = existing.trim() === '' ? text : `\n${text}`
  const probe = text.slice(0, Math.min(text.length, 24))
  const hasInserted = (): boolean => (editable.textContent ?? '').includes(probe)

  // Strategy 1: CodeMirror 6 direct view dispatch (`.cm-content` exposes `cmView.view`).
  const cmView = (editable as unknown as {
    cmView?: {
      view?: {
        state?: { doc?: { length?: number } }
        dispatch?: (tr: unknown) => void
        focus?: () => void
      }
    }
  }).cmView?.view
  if (cmView !== undefined && typeof cmView.dispatch === 'function') {
    try {
      const docLen = typeof cmView.state?.doc?.length === 'number' ? cmView.state.doc.length : existing.length
      cmView.dispatch({
        changes: { from: docLen, to: docLen, insert: chunk },
        selection: { anchor: docLen + chunk.length },
      })
      cmView.focus?.()
      return true
    } catch {
      /* Fall through to generic rich-editor strategies. */
    }
  }

  try {
    editable.focus()
    collapseSelectionToEnd(editable)
  } catch {
    /* Ignore focus errors. */
  }

  // Strategy 2: Native `document.execCommand('insertText')` — works on ProseMirror, TipTap, CodeMirror 6, Lexical, plaintext-only.
  // Async-reconciling editors (Lexical / Slate / React-wrapped ProseMirror) call `preventDefault()` on
  // the resulting `beforeinput` and commit to the DOM on the next microtask/frame. Track `defaultPrevented`
  // and wait one tick before checking so we NEVER fall through and insert a 2nd/3rd duplicate copy!
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    let editorIntercepted = false
    const onBeforeInput = (ev: Event): void => {
      if (ev.defaultPrevented) editorIntercepted = true
    }
    const canListenEl = typeof editable.addEventListener === 'function' && typeof editable.removeEventListener === 'function'
    const canListenDoc = typeof document.addEventListener === 'function' && typeof document.removeEventListener === 'function'
    try {
      if (canListenEl) editable.addEventListener('beforeinput', onBeforeInput, false)
      if (canListenDoc) document.addEventListener('beforeinput', onBeforeInput, false)
      const ok = document.execCommand('insertText', false, chunk)
      if (!hasInserted()) await waitEditorCommit()
      if (ok || editorIntercepted || hasInserted()) return true
    } catch {
      /* Fall through. */
    } finally {
      if (canListenEl) editable.removeEventListener('beforeinput', onBeforeInput, false)
      if (canListenDoc) document.removeEventListener('beforeinput', onBeforeInput, false)
    }
  }

  if (signal?.aborted) return false
  // Strategy 3: Synthetic `ClipboardEvent('paste')` with DataTransfer — handled cleanly by Lexical, Slate, ProseMirror, TipTap.
  // `dispatchEvent()` returns `false` when the editor called `preventDefault()` to consume the paste asynchronously.
  if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
    try {
      const dt = new DataTransfer()
      dt.setData('text/plain', chunk)
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      })
      const notPrevented = editable.dispatchEvent(pasteEvent)
      if (!notPrevented || hasInserted()) {
        if (!hasInserted()) await waitEditorCommit()
        return true
      }
      await waitEditorCommit()
      if (hasInserted()) return true
    } catch {
      /* Fall through. */
    }
  }

  if (signal?.aborted) return false
  // Strategy 4: `InputEvent('beforeinput')` for modern editors.
  if (typeof InputEvent === 'function') {
    try {
      const beforeInput = new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: chunk,
      })
      const notPrevented = editable.dispatchEvent(beforeInput)
      if (!notPrevented || hasInserted()) {
        if (!hasInserted()) await waitEditorCommit()
        return true
      }
      await waitEditorCommit()
      if (hasInserted()) return true
    } catch {
      /* Fall through. */
    }
  }

  if (signal?.aborted) return false
  // Strategy 5: Plain DOM fallback ONLY if no editor handled Strategies 2-4.
  editable.textContent = existing.trim() === '' ? text : `${existing.replace(/\s+$/, '')}\n${text}`
  const inputEvent = typeof InputEvent === 'function'
    ? new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'insertText', data: chunk })
    : new Event('input', { bubbles: true })
  editable.dispatchEvent(inputEvent)
  try {
    editable.focus()
    collapseSelectionToEnd(editable)
  } catch {
    /* Ignore. */
  }
  return hasInserted()
}

async function copyTextToClipboard(text: string, signal?: AbortSignal): Promise<boolean> {
  // Attempt 1: Async Clipboard API
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* Fall back to execCommand('copy') for non-secure HTTP loopback or Electron webviews. */
  }

  if (signal?.aborted) return false
  // Attempt 2: Hidden temporary textarea + `document.execCommand('copy')`
  if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function' && typeof document.execCommand === 'function') {
    let helper: HTMLTextAreaElement | null = null
    try {
      helper = document.createElement('textarea')
      helper.value = text
      helper.setAttribute('readonly', '')
      helper.setAttribute('aria-hidden', 'true')
      helper.style.position = 'fixed'
      helper.style.top = '-9999px'
      helper.style.left = '-9999px'
      helper.style.opacity = '0'
      document.body.appendChild(helper)
      helper.focus()
      helper.select()
      const copied = document.execCommand('copy')
      return copied === true
    } catch {
      return false
    } finally {
      helper?.remove()
    }
  }
  return false
}

/**
 * Insert a prompt template into the active DSH chat composer (appending with a
 * newline when the user already typed something), or copy to clipboard when
 * no composer input is reachable.
 */
export async function insertPromptIntoComposer(
  template: string,
  options: InsertComposerOptions = {},
): Promise<ComposerInsertResult> {
  const text = template.trim()
  if (text === '') return 'failed'

  try {
    const candidates = findComposerCandidates(options.anchorEl)
    for (const candidate of candidates) {
      if (options.signal?.aborted) return 'failed'
      const ok = isTextareaElement(candidate)
        ? insertIntoTextarea(candidate, text)
        : await insertIntoRichEditable(candidate, text, options.signal)
      if (ok) return 'inserted'
    }
  } catch {
    /* Fall through to clipboard fallback. */
  }

  if (!options.signal?.aborted && await copyTextToClipboard(text, options.signal)) return 'copied'
  return 'failed'
}
