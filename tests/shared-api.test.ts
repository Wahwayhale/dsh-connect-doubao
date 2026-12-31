import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, expectTypeOf, it } from 'vitest'
import * as card from '../src/client/contract.ts'
import { DOUBAO_CHECKIN_PATH } from '../src/doubao-checkin.ts'
import * as host from '../src/doubao-status.ts'
import * as paths from '../src/shared/api-paths.ts'
import type * as Api from '../src/shared/api-types.ts'

function routePaths(exports: object) {
  return Object.fromEntries(Object.entries(exports).filter(([key]) => /^DOUBAO_.*_PATH$/.test(key)))
}

// Inspect isolated modules in memory, independent of whether lib/client.js exists.
function runtimeImports(file: string) {
  const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, verbatimModuleSyntax: true },
  })
  return ts.preProcessFile(outputText, true, true).importedFiles.map(entry => entry.fileName).sort()
}

describe('shared HTTP contract', () => {
  it('publishes the same exact routes on the host and the card', () => {
    expect(routePaths(host)).toEqual({ ...paths })
    expect(routePaths(card)).toEqual({ ...paths })
    expect(DOUBAO_CHECKIN_PATH).toBe(paths.DOUBAO_CHECKIN_PATH)
    expect(Object.values(paths).sort()).toEqual([
      '__save', 'acp-pool', 'auth', 'catalog', 'checkin', 'cli', 'cloud-sessions',
      'points-usage', 'quota', 'skills', 'stats', 'system', 'tasks',
    ].map(route => `/plugins/dsh-connect-doubao/${route}`))
  })

  it('erases host dependencies instead of relying on browser tree-shaking', () => {
    expect(runtimeImports('client/contract.ts')).toEqual(['../shared/api-paths.ts', '../shared/settings.ts'])
    for (const file of ['shared/api-paths.ts', 'shared/api-types.ts', 'shared/settings.ts']) {
      expect(runtimeImports(file), file).toEqual([])
    }
  })

  it('reads pre-remainingPoints quota responses without relaxing the host view', () => {
    const oldQuota = {
      ok: true, profile: '', plan: null, exhausted: false, available: 50, fetchedAt: 1, error: null,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
    } satisfies card.DoubaoQuotaView
    expect(card.classifyQuotaView(oldQuota)).toBe('ok')
    expectTypeOf(oldQuota).not.toExtend<Api.DoubaoQuotaView>()
  })

  it('accepts current responses and older snapshots without the newer optional fields', () => {
    expectTypeOf<Api.DoubaoQuotaView>().toExtend<card.DoubaoQuotaView>()
    expectTypeOf<Api.AcpPoolStatusView>().toExtend<card.AcpPoolStatusView>()
    expectTypeOf<Api.PointsUsageView>().toExtend<card.PointsUsageView>()
    expectTypeOf<Api.DoubaoCliView>().toExtend<card.DoubaoCliView>()
    expectTypeOf<Api.DoubaoStatsView>().toExtend<card.DoubaoStatsView>()
    expectTypeOf<Omit<Api.DoubaoCliView, 'stage'>>().toExtend<card.DoubaoCliView>()
    expectTypeOf<Omit<Api.AcpPoolSessionView, 'mode'>>().toExtend<card.AcpPoolSessionView>()
    expectTypeOf<Omit<Api.AcpPoolStatusView, 'availableCommands'>>().toExtend<card.AcpPoolStatusView>()
    expectTypeOf<Omit<Api.DoubaoLastTurnStatsView, 'queueMs' | 'upstreamMs' | 'deliveryMs'>>()
      .toExtend<card.DoubaoLastTurnStatsView>()
    expectTypeOf<Omit<Api.DoubaoStatsView['totals'],
      'avgDurationMs' | 'timingSamples' | 'totalQueueMs' | 'totalUpstreamMs' | 'totalDeliveryMs'>>()
      .toExtend<card.DoubaoStatsView['totals']>()
  })
})
