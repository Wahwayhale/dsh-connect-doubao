/**
 * Official Doubao CLI background service control & diagnostic self-check.
 *
 * Wraps:
 *   - `doubao --service-status`
 *   - `doubao --service-start`
 *   - `doubao --service-stop`
 *   - `doubao --service-restart --yes`
 *   - One-click sanitized health report (`version`, `auth`, `service`, `acpPool`, latency).
 *
 * @module dsh-connect-doubao/service
 */
import { acpPoolStatus, cliAuthStatus, execCliJson } from './doubao-cli-upstream.ts'

export interface CliServiceStatusView {
  ok: boolean
  running: boolean
  pid: number | null
  uptimeText: string | null
  summary: string
  checkedAt: number
}

export interface CliDiagnosticReportView {
  ok: boolean
  generatedAt: number
  cliInstalled: boolean
  cliLoggedIn: boolean
  cliVersion: string | null
  authProbeMs: number
  service: CliServiceStatusView
  acpPoolActive: number
  acpPoolMax: number
  notes: string[]
}

/** Parse `--service-status` stdout into a structured status view (pure). */
export function parseServiceStatusText(raw: string, now = Date.now()): CliServiceStatusView {
  const clean = raw.trim()
  const running = /运行中|已开启|\b(?:running|active)\b/i.test(clean)
    && !/未开启|未运行|已停止|\b(?:inactive|stopped|not\s+(?:running|active))\b/i.test(clean)
  const pidMatch = /(?:pid|进程号)[：:\s]+(\d+)/i.exec(clean)
  const pid = pidMatch?.[1] ? Number(pidMatch[1]) : null
  const uptimeMatch = /(?:运行时长|uptime)[：:\s]+([^\r\n]+)/i.exec(clean)
  const uptimeText = uptimeMatch?.[1]?.trim() || null
  const firstLine = clean.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '状态未知'
  return {
    ok: true,
    running,
    pid: pid !== null && Number.isFinite(pid) ? pid : null,
    uptimeText,
    summary: firstLine.slice(0, 180),
    checkedAt: now,
  }
}

export async function getCliServiceStatus(signal?: AbortSignal): Promise<CliServiceStatusView> {
  signal?.throwIfAborted()
  const now = Date.now()
  try {
    const { stdout, stderr } = await execCliJson(['--service-status'], { timeoutMs: 12_000, ...(signal && { signal }) })
    signal?.throwIfAborted()
    return parseServiceStatusText(stdout || stderr, now)
  } catch (error: unknown) {
    signal?.throwIfAborted()
    return {
      ok: false,
      running: false,
      pid: null,
      uptimeText: null,
      summary: ((error as Error)?.message ?? '无法读取服务状态').slice(0, 180),
      checkedAt: now,
    }
  }
}

export async function runCliServiceAction(action: 'start' | 'stop' | 'restart', signal?: AbortSignal): Promise<CliServiceStatusView> {
  const args = action === 'start'
    ? ['--service-start']
    : action === 'stop'
      ? ['--service-stop']
      : ['--service-restart', '--yes']
  try {
    await execCliJson(args, { timeoutMs: 25_000, ...(signal && { signal }) })
  } catch {
    // Re-read status right after so caller sees true state + message.
  }
  return getCliServiceStatus(signal)
}

export async function runCliHealthDiagnostic(
  readPool: typeof acpPoolStatus = acpPoolStatus,
  signal?: AbortSignal,
): Promise<CliDiagnosticReportView> {
  const startedAt = Date.now()
  const auth = await cliAuthStatus({ force: true, verify: true, ...(signal && { signal }) })
  const authProbeMs = Math.max(0, Date.now() - startedAt)
  const service = await getCliServiceStatus(signal)
  signal?.throwIfAborted()
  const pool = readPool()
  const notes: string[] = []
  if (!auth.installed) notes.push('未检测到官方豆包 CLI，请先安装 @bytedance/doubao-cli。')
  else if (!auth.loggedIn) notes.push('官方豆包 CLI 尚未登录，请在「登录与运维」中扫码登录。')
  else notes.push(`官方豆包 CLI ${auth.version ?? ''} 在线验证通过（耗时 ${authProbeMs}ms）。`)
  notes.push(`ACP 热池当前活跃 ${pool.activeCount}/${pool.maxSessions} 个会话。`)
  notes.push(`CLI 共享服务：${service.summary}`)
  return {
    ok: auth.installed && auth.loggedIn,
    generatedAt: Date.now(),
    cliInstalled: auth.installed,
    cliLoggedIn: auth.loggedIn,
    cliVersion: auth.version,
    authProbeMs,
    service,
    acpPoolActive: pool.activeCount,
    acpPoolMax: pool.maxSessions,
    notes,
  }
}
