/** Durable deletion links, deliberately separate from the short-lived resume cache. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import { execCliJson, isCliLoginPending } from './doubao-cli-upstream.ts'
import { deleteCloudSession, isValidCloudSessionId } from './doubao-cloud-sessions.ts'
import { hostSessionKey } from './doubao-session.ts'
import type { DoubaoTaskTracker } from './doubao-tasks.ts'

interface Link { account: string; host: string; id: string }
const hostPattern = /^[a-f0-9]{32}$/
const validId = (id: unknown): id is string => isValidCloudSessionId(id) && id === id.trim()

/** Use the CLI's user ID, never its device ID, display name or the independent web cookie jar. */
async function cliAccount(signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted || isCliLoginPending()) return
  try {
    const { stdout } = await execCliJson(['auth', 'status'], { timeoutMs: 5_000, signal })
    const users = [...stdout.matchAll(/^\s*(?:用户|user)\s*ID\s*[:：]\s*([1-9]\d{0,31})\s*$/gim)]
    if (users.length !== 1 || signal.aborted || isCliLoginPending()) return
    return createHash('sha256').update('doubao-cli\0').update(users[0]![1]!).digest('hex')
  } catch { return undefined }
}

// Read afresh before each synchronous mutation: one plugin mount must not write
// back its startup snapshot over another mount's newly created links.
function readLinks(path: string): Link[] {
  let data: unknown
  try { data = JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (!Array.isArray(data) || !data.every(row => row && typeof row.account === 'string'
    && /^[a-f0-9]{64}$/.test(row.account) && typeof row.host === 'string' && hostPattern.test(row.host) && validId(row.id))) {
    throw new Error('Invalid cloud session links')
  }
  return data
}

function saveLinks(path: string, links: Link[]): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(links), { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* not created */ }
    throw error
  }
}

interface Opening {
  host: string
  /** Only a permanent deletion observed during this turn can claim a late ID. */
  deletedBy?: Promise<string | undefined>
}

interface SyncOptions {
  enabled(): boolean
  tracker: DoubaoTaskTracker
  signal: AbortSignal
  warn(message: string): void
}

export class CloudSessionSync {
  private readonly path = dshHomePath('dsh-connect-doubao.session-links.json')
  private epoch = new AbortController()
  private readonly pending = new Set<string>()
  private readonly openings = new Set<Opening>()

  constructor(private readonly options: SyncOptions) {}

  /** A new login or disabling sync revokes even work already waiting in the CLI queue. */
  invalidate(): void {
    this.epoch.abort()
    this.openings.clear()
    this.epoch = new AbortController()
  }

  private active(signal: AbortSignal): boolean {
    return !signal.aborted && !isCliLoginPending() && this.options.enabled()
  }

  /** Capture consent at dispatch. Only an actual host key, never an opening-message hash, comes here. */
  begin(host: string, turn: AbortSignal) {
    const signal = AbortSignal.any([turn, this.epoch.signal, this.options.signal])
    if (!hostPattern.test(host) || !this.active(signal)) return
    const initial = cliAccount(signal)
    const opening: Opening = { host }
    this.openings.add(opening)
    const release = () => { this.openings.delete(opening) }
    const link = async (id: string): Promise<void> => {
      // A delayed ACP ID can arrive after the opening request was released.
      this.openings.add(opening)
      try {
        if (!validId(id) || !this.active(signal)) return
        const account = await initial
        if (!account || account !== await cliAccount(signal) || !this.active(signal)) {
          if (!signal.aborted) this.options.warn('无法确认本轮 CLI 账号，未关联云端会话。')
          return
        }
        const links = readLinks(this.path)
        if (links.some(link => link.account === account && link.host === host && link.id === id)) return
        saveLinks(this.path, [...links, { account, host, id }])
        // Do not block the host's deletion event on a potentially long-running
        // chat. Reuse the same last-owner and account checks for the late ID.
        if (opening.deletedBy && await opening.deletedBy === account && this.active(signal)) {
          await this.removeLinked(new Set([host]), account, id, signal)
        }
      } catch { this.options.warn('无法保存或更新云端会话关联，请在云端会话面板手动管理。') }
      finally { release() }
    }
    return Object.assign(link, { release })
  }

  private forget(account: string, id: string): void {
    const links = readLinks(this.path)
    const keep = links.filter(link => link.account !== account || link.id !== id)
    if (links.length !== keep.length) saveLinks(this.path, keep)
  }

  /** Explicit panel deletion is also the retry path. A broken index must not block it. */
  async removeManually(id: string) {
    const signal = AbortSignal.any([this.options.signal, this.epoch.signal])
    let links: Link[] = []
    try { links = readLinks(this.path).filter(link => link.id === id) } catch { /* manual deletion still works */ }
    const account = links.length ? await cliAccount(signal) : undefined
    if (links.length && !links.some(link => link.account === account)) {
      return { ok: false, error: '无法确认 CLI 账号，请刷新云端会话后重试。' }
    }
    // An explicit panel action does not require sync to be on. It must still
    // belong to the same login when it reaches the front of the CLI queue.
    const result = await deleteCloudSession(id, this.options.tracker, {
      signal,
      beforeDelete: async () => !isCliLoginPending() && (!account || await cliAccount(signal) === account),
    })
    if (result.ok && account && !signal.aborted) {
      try { this.forget(account, id) } catch { this.options.warn('云端会话已删除，无法清理本地关联。') }
    }
    return result
  }

  /** DSH reports only confirmed, permanently removed session IDs, including descendants. */
  async deleted(request: { readonly sessionIds: readonly string[] }): Promise<void> {
    const signal = AbortSignal.any([this.epoch.signal, this.options.signal])
    if (!this.active(signal) || !Array.isArray(request?.sessionIds)) return
    const hosts = new Set(request.sessionIds.filter(id => typeof id === 'string' && id.trim()).map(hostSessionKey))
    if (!hosts.size) return
    try {
      const affected = readLinks(this.path).filter(link => hosts.has(link.host))
      const opening = [...this.openings].filter(turn => hosts.has(turn.host))
      if (!affected.length && !opening.length) return
      const current = cliAccount(signal)
      for (const turn of opening) turn.deletedBy ??= current
      const account = await current
      if (!account || !this.active(signal)) return
      const ids = new Set(affected.filter(link => link.account === account).map(link => link.id))
      for (const id of ids) {
        if (!this.active(signal)) return
        await this.removeLinked(hosts, account, id, signal)
      }
    } catch { this.options.warn('无法读取或更新云端会话关联，已停止同步删除。') }
  }

  private async removeLinked(hosts: Set<string>, account: string, id: string, signal: AbortSignal): Promise<void> {
    // Deduplicate repeated notices, not distinct owners. Two owners can go
    // away concurrently; each must reach the queue to release its own link.
    const notice = [...hosts].sort().join(',')
    const key = `${account}:${id}:${notice}`
    if (this.pending.has(key)) return
    this.pending.add(key)
    try {
      let skipped = false
      const result = await deleteCloudSession(id, this.options.tracker, {
        signal,
        beforeDelete: async () => {
          if (await cliAccount(signal) !== account || !this.active(signal)) return false
          const links = readLinks(this.path)
          const owners = links.filter(link => link.account === account && link.id === id)
          // A shared conversation survives until its last owner is gone.
          if (!owners.length || owners.some(link => !hosts.has(link.host))) {
            const keep = links.filter(link => !(link.account === account && link.id === id && hosts.has(link.host)))
            if (keep.length !== links.length) saveLinks(this.path, keep)
            skipped = true
            return false
          }
          return true
        },
      })
      if (result.ok) this.forget(account, id)
      else if (!skipped && !signal.aborted) this.options.warn('同步删除未完成，已保留关联。请在云端会话面板核对后手动删除。')
    } finally { this.pending.delete(key) }
  }
}
