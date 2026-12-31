import { useEffect, useState } from 'react'
import { DOUBAO_CLI_PATH, type CloudSessionEntry, type DoubaoCliView } from './contract.ts'
import { observeCliLogin, type useCliAccount } from './DoubaoCliAccount.ts'
import { readCloudSessions } from './DoubaoCloudApi.ts'

/** Lazy reads belong to the visible status tab, not just to the lifetime of the card. */
export function useMiniStatus(active: boolean, account: ReturnType<typeof useCliAccount>) {
  const [status, setStatus] = useState<{ owner: AbortSignal; view: DoubaoCliView }>()
  const [recent, setRecent] = useState<{ owner: AbortSignal; rows: CloudSessionEntry[] }>()
  useEffect(() => {
    if (!active || typeof fetch !== 'function') return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, account.signal])
    let reading = false
    const readStatus = async () => {
      if (reading || signal.aborted) return
      reading = true
      try {
        const response = await fetch(DOUBAO_CLI_PATH, {
          method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal,
        })
        if (!response.ok) return
        const view = await response.json() as DoubaoCliView
        if (signal.aborted || typeof view?.loginPending !== 'boolean' || typeof view.loggedIn !== 'boolean') return
        observeCliLogin(view.loginPending, view.loginGeneration)
        if (!signal.aborted) setStatus({ owner: account.signal, view })
      } catch {
        /* Older hosts may not support CLI status. */
      } finally {
        reading = false
      }
    }
    // A scan may outlive the settings panel which started it. Only poll during a scan.
    if (account.pending) {
      const timer = setInterval(() => { void readStatus() }, 2_000)
      return () => { clearInterval(timer); controller.abort() }
    }
    void readStatus()
    void readCloudSessions(5, signal).then(data => {
      if (!signal.aborted) setRecent({ owner: account.signal, rows: data.sessions })
    }).catch(() => { /* Retain the last valid list for this account only. */ })
    return () => controller.abort()
  }, [active, account])
  return {
    cliStatus: status?.owner === account.signal ? status.view : undefined,
    cloudSessions: recent?.owner === account.signal ? recent.rows : undefined,
  }
}
