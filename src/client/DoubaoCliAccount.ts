import { useSyncExternalStore } from 'react'

// Settings and the pinned composer card share one CLI identity, independent of
// web cookies. Revoke old handlers immediately, before React's next render.
function createScope(pending: boolean) {
  const controller = new AbortController()
  return { controller, signal: controller.signal, pending }
}
let scope: ReturnType<typeof createScope> | undefined
let generation: number | undefined
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
// The desktop loader evaluates the bundle before any browser UI is mounted.
export function getCliAccount(): { signal: AbortSignal; pending: boolean } {
  return scope ??= createScope(false)
}

export function useCliAccount() {
  return useSyncExternalStore(subscribe, getCliAccount, getCliAccount)
}

export function observeCliLogin(pending: boolean, revision?: number): void {
  // A full sign-out and scan in another window can fit between two reads
  // which both say loggedIn=true. Older hosts expose only the pending flag.
  const changed = revision !== undefined && generation !== undefined && revision !== generation
  if (revision !== undefined) generation = revision
  if (scope?.pending === pending && !changed) return
  const previous = scope
  scope = createScope(pending)
  previous?.controller.abort()
  for (const listener of listeners) listener()
}
