#!/usr/bin/env node
/**
 * Read-only smoke probe for the Doubao plugin (official Doubao CLI backend).
 *
 * Checks, without sending any inference prompt:
 *   1. Official Doubao CLI installation and login (`auth status --verify`);
 *   2. Model catalog from `doubao model list`;
 *   3. Account quota read over Cookie HTTP (for the quota card);
 *   4. Daily check-in state read over Cookie HTTP.
 *
 * Exit code 0 when the CLI model path is ready, 1 otherwise.
 */
import { cliAuthStatus, refreshCliModels } from './doubao-cli-upstream.ts'
import { fetchQuota } from './doubao-quota.ts'
import { doubaoCheckinView } from './doubao-checkin.ts'

export async function main(): Promise<number> {
  const cli = await cliAuthStatus({ force: true })
  const models = cli.loggedIn ? await refreshCliModels({ force: true }) : []
  let quotaSummary: Record<string, unknown> = { ok: false }
  let checkinSummary: Record<string, unknown> = { ok: false }
  try {
    const q = await fetchQuota({ force: true })
    quotaSummary = {
      ok: q.error === undefined,
      plan: q.plan ?? null,
      exhausted: q.exhausted,
      windows: q.windows.length,
      error: q.error ?? null,
    }
  } catch (error: unknown) {
    quotaSummary = { ok: false, error: (error as Error)?.message ?? 'quota read failed' }
  }
  try {
    const c = await doubaoCheckinView({ force: true })
    checkinSummary = { ok: c.ok, state: c.state, continuousDays: c.continuousDays }
  } catch (error: unknown) {
    checkinSummary = { ok: false, error: (error as Error)?.message ?? 'check-in read failed' }
  }

  const report = {
    ok: cli.loggedIn,
    transport: 'official-doubao-cli',
    cli: {
      installed: cli.installed,
      loggedIn: cli.loggedIn,
      version: cli.version,
      binary: cli.binary,
      detail: cli.detail,
      modelCount: models.length,
      models: models.slice(0, 8).map((m) => ({ id: m.id, name: m.name })),
    },
    quotaCard: quotaSummary,
    dailyCheckin: checkinSummary,
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  return cli.loggedIn ? 0 : 1
}

if (process.argv[1] && /cli-probe\.(?:m?js|ts)$/.test(process.argv[1])) {
  main().then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      process.stderr.write(`${(error as Error)?.message ?? String(error)}\n`)
      process.exitCode = 1
    },
  )
}
