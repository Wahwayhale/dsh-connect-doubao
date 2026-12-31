import { useEffect, useSyncExternalStore } from 'react'
import { DOUBAO_ACP_POOL_PATH, WRITE_HEADERS, type AcpPoolStatusView } from './contract.ts'
import { getCliAccount, useCliAccount } from './DoubaoCliAccount.ts'

// Settings and every open composer share one pool and one reset operation.
const poolListeners = new Set<() => void>()
let poolSnapshot: { owner: AbortSignal; view: AcpPoolStatusView } | undefined
let poolInflight: { owner: AbortSignal; request: Promise<void>; resetting: boolean } | undefined

function poolView() {
  return poolSnapshot?.owner === getCliAccount().signal ? poolSnapshot.view : undefined
}

async function loadPool(owner: AbortSignal, force?: boolean): Promise<AcpPoolStatusView | undefined> {
  try {
    const response = await fetch(DOUBAO_ACP_POOL_PATH, {
      credentials: 'same-origin', signal: owner,
      ...(force === undefined ? { method: 'GET', headers: { accept: 'application/json' } } : {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'reset', force }),
      }),
    })
    if (!response.ok) return
    const view = await response.json() as AcpPoolStatusView
    if (typeof view?.activeCount === 'number' && Array.isArray(view.sessions)) return view
  } catch { /* Older host or cancelled scan. */ }
}

function requestPool(force?: boolean): Promise<void> {
  const { signal, pending } = getCliAccount()
  if (pending || typeof fetch !== 'function') return Promise.resolve()
  // A reset supersedes an old read; polling must never supersede a reset.
  if (poolInflight?.owner === signal && (force === undefined || poolInflight.resetting)) return poolInflight.request
  const request = loadPool(signal, force).then(view => {
    if (poolInflight?.request !== request) return
    poolInflight = undefined
    if (signal.aborted) return
    if (view) poolSnapshot = { owner: signal, view }
    for (const listener of poolListeners) listener()
  })
  poolInflight = { owner: signal, request, resetting: force !== undefined }
  if (force !== undefined) for (const listener of poolListeners) listener()
  return request
}

export function refreshAcpPool(): Promise<void> {
  return requestPool()
}

export function resetAcpPool(forceAll = false): Promise<void> {
  return requestPool(forceAll)
}

function subscribePool(listener: () => void) {
  poolListeners.add(listener)
  return () => { poolListeners.delete(listener) }
}

export function setDoubaoAcpPoolSnapshotForTests(view: AcpPoolStatusView | undefined): void {
  poolSnapshot = view ? { owner: getCliAccount().signal, view } : undefined
  poolInflight = undefined
}

function resetting() {
  return poolInflight?.owner === getCliAccount().signal && poolInflight.resetting
}

export function useAcpPool(visible: boolean) {
  const account = useCliAccount()
  const acpPool = useSyncExternalStore(subscribePool, poolView, poolView)
  const poolBusy = useSyncExternalStore(subscribePool, resetting, resetting)
  useEffect(() => {
    if (visible && !account.pending) void refreshAcpPool()
  }, [visible, account])
  const onResetAcpPool = async (force: boolean) => {
    if (!account.signal.aborted) await resetAcpPool(force)
  }
  return { account, acpPool, poolBusy, onResetAcpPool }
}
