#!/usr/bin/env node
/**
 * Diagnostic doctor for the Doubao plugin after the CLI migration.
 *
 * All checks are read-only (no prompt sent, no browser opened, no desktop client
 * CDP port needed, no local state reset):
 *   - Official Doubao CLI binary / version / online login verification;
 *   - CLI model catalog availability;
 *   - Cookie session health (used ONLY by quota card & daily check-in);
 *   - Quota endpoint and check-in campaign endpoint reachability.
 */
import { cliAuthStatus, refreshCliModels } from './doubao-cli-upstream.ts'
import { loadDoubaoCredentials } from './doubao-auth.ts'
import { probeAccount } from './doubao-account-http.ts'
import { fetchQuota } from './doubao-quota.ts'
import { doubaoCheckinView } from './doubao-checkin.ts'

interface CheckRow {
  name: string
  ok: boolean
  detail: string
  hint?: string
}

export async function runDoctorChecks(): Promise<CheckRow[]> {
  const rows: CheckRow[] = []
  const cli = await cliAuthStatus({ force: true })
  rows.push({
    name: '豆包 CLI 二进制',
    ok: cli.installed,
    detail: cli.installed ? `${cli.version ?? 'unknown'} (${cli.binary})` : (cli.detail ?? 'not found'),
    ...(cli.installed ? {} : { hint: 'npm install -g @bytedance/doubao-cli' }),
  })
  rows.push({
    name: '豆包 CLI 登录态（对话/生图）',
    ok: cli.loggedIn,
    detail: cli.loggedIn ? '已登录并通过在线验证' : (cli.detail ?? '未登录'),
    ...(cli.loggedIn ? {} : { hint: '在 DSH 设置 → 豆包连接 卡片顶部点「登录豆包 CLI」扫码，或终端运行 doubao login' }),
  })

  const models = cli.loggedIn ? await refreshCliModels({ force: true }) : []
  rows.push({
    name: 'CLI 模型目录',
    ok: models.length > 1,
    detail: `${models.length} 个条目（含 image-gen）`,
  })

  const creds = loadDoubaoCredentials()
  rows.push({
    name: 'Cookie 会话（额度卡片/签到专用）',
    ok: creds.ok,
    detail: creds.ok ? '本地密封会话可解密读取' : (creds.reason ?? '未登录'),
    ...(creds.ok ? {} : { hint: '在 DSH 设置 → 豆包连接 卡片底部点「重新登录」完成浏览器扫码（仅影响额度卡片与签到，不影响 CLI 对话）' }),
  })

  if (creds.ok) {
    const account = await probeAccount(creds)
    rows.push({ name: '账号接口连通性（Cookie HTTP）', ok: account.ok, detail: account.detail })
  }

  try {
    const q = await fetchQuota({ force: true })
    rows.push({
      name: '额度卡片读取',
      ok: q.error === undefined,
      detail: q.error ?? `${q.plan ?? '未知套餐'}，exhausted=${String(q.exhausted)}，窗口数=${String(q.windows.length)}`,
    })
  } catch (error: unknown) {
    rows.push({ name: '额度卡片读取', ok: false, detail: (error as Error)?.message ?? 'error' })
  }

  try {
    const c = await doubaoCheckinView({ force: true })
    rows.push({
      name: '每日签到状态',
      ok: c.ok,
      detail: c.ok ? `state=${c.state}，连续 ${String(c.continuousDays ?? '-')} 天` : (c.detail ?? c.reason ?? 'unknown'),
    })
  } catch (error: unknown) {
    rows.push({ name: '每日签到状态', ok: false, detail: (error as Error)?.message ?? 'error' })
  }

  return rows
}

export async function main(): Promise<number> {
  const rows = await runDoctorChecks()
  for (const r of rows) {
    process.stdout.write(`${r.ok ? '[OK  ]' : '[WARN]'} ${r.name}: ${r.detail}${r.hint ? `\n       → ${r.hint}` : ''}\n`)
  }
  const cliOk = rows.slice(0, 3).every((r) => r.ok)
  process.stdout.write(cliOk
    ? '\n模型推理通道（官方豆包 CLI）可用。\n'
    : '\n模型推理通道未就绪，请按上方提示登录豆包 CLI。\n')
  return cliOk ? 0 : 1
}

if (process.argv[1] && /cli-doctor\.(?:m?js|ts)$/.test(process.argv[1])) {
  main().then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      process.stderr.write(`${(error as Error)?.message ?? String(error)}\n`)
      process.exitCode = 1
    },
  )
}
