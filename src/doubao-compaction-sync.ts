/**
 * Bidirectional automatic context compaction synchronization between DSH
 * (`compaction-basic` / `token-meter`) and official Doubao CLI (`doubao acp serve`).
 *
 * Three cooperating paths keep both sides in sync without double-compaction:
 *   1. DSH → CLI (`session/event` `compaction/end`): whenever DSH durably commits
 *      a compaction (automatic or manual `/compact`), immediately invoke Doubao CLI
 *      ACP `/compact` (`startContextSection` / `/im/message/clear_context`) so the
 *      warm ACP process switches to a fresh server context section on the SAME cloud
 *      conversation instead of spawning a cold process or accumulating stale history.
 *   2. CLI → DSH (`agent/pre-step` + `agent/status` `idle`): when Doubao CLI emits
 *      an upstream auto-compaction signal (`MemoryEventTool` / `compaction_update`),
 *      immediately run DSH compaction in sync (on idle after the turn, or at the
 *      very next `agent/pre-step` inside a multi-step tool loop).
 *   3. Proactive threshold alignment (`agent/pre-step`): align DSH's auto-compaction
 *      trigger to Doubao's real `memory_profile` (e.g. `300k_230` → 230k) minus CLI's
 *      hidden server overhead (`system_prompt` + built-in `tools` + `skills` + notes),
 *      so DSH and CLI compact together once rather than CLI compacting early alone.
 *
 * Soft-injected via `ctx.inject(['compaction'], ...)` using minimal structural types:
 * zero extra peer dependencies and safe on hosts without compaction or tokenMeter.
 *
 * @module dsh-connect-doubao/compaction-sync
 */
import type { AcpCompactResult } from './doubao-acp-pool.ts'
import {
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_PROVIDER,
  cliAlignedCompactionThreshold,
  contextWindowForCliModel,
  findDoubaoModel,
  parseMemoryProfileTrigger,
  type DoubaoModelInfo,
} from './doubao-catalog.ts'
import { hostSessionKey } from './doubao-session.ts'
import type { DoubaoShim } from './doubao-shim.ts'

export interface CompactionSessionLike {
  readonly id: string | number
  readonly surface?: {
    readonly nodes: readonly number[]
    readonly systemNodes?: ReadonlyArray<{ readonly seq: number }>
    readonly replaceGeneration?: number
  }
  requestHeader?(): {
    readonly config?: {
      readonly provider?: string
      readonly model?: string
    }
  } | undefined
}

export interface CompactionAgentLike {
  readonly session: CompactionSessionLike
  readonly options?: { provider?: string; model?: string }
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface CompactionServiceLike {
  readonly config?: {
    readonly auto?: boolean
    readonly thresholdRatio?: number
    readonly headroomTokens?: number
    readonly modelPolicies?: ReadonlyArray<{
      readonly provider?: string
      readonly model?: string
      readonly thresholdRatio?: number
      readonly headroomTokens?: number
    }>
  }
  compactIfNeeded?(agent: CompactionAgentLike, trigger: 'pressure' | 'context-overflow', signal: AbortSignal): Promise<unknown>
  compactRegion?(start: number, end: number, agent: CompactionAgentLike, signal?: AbortSignal): Promise<unknown>
  compactNow?(agent: CompactionAgentLike, signal: AbortSignal): Promise<unknown>
}

export interface TokenMeterLike {
  measure(session: CompactionSessionLike, requestHeader?: unknown): {
    readonly totalTokens: number
    readonly surfaceTokens?: number
  }
}

export interface DoubaoCompactionSyncDeps {
  shim: Pick<
    DoubaoShim,
    'sessionCompactionHint' | 'clearUpstreamCompaction' | 'beginSessionCompactionSync'
  >
  cli: {
    hasWarmSession(sessionKey: string): boolean
    compactSession(sessionKey: string, signal?: AbortSignal): Promise<AcpCompactResult>
  }
  modelsProvider: () => readonly DoubaoModelInfo[]
  signal?: AbortSignal
}

const MAX_SYNC_FAILURES = 2

function isImageModelId(model: string | undefined): boolean {
  if (typeof model !== 'string' || model === '') return false
  const tail = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
  return tail.trim().toLowerCase() === DOUBAO_IMAGE_MODEL_ID
}

function isAutoCompactionEnabled(compaction: CompactionServiceLike): boolean {
  return compaction.config?.auto !== false
}

function dshPolicyCeilingFor(compaction: CompactionServiceLike, modelId: string, contextWindow: number): number {
  const override = compaction.config?.modelPolicies?.find(
    (p) => p.provider === DOUBAO_PROVIDER && p.model === modelId,
  )
  const ratio = typeof override?.thresholdRatio === 'number'
    ? override.thresholdRatio
    : (typeof compaction.config?.thresholdRatio === 'number' ? compaction.config.thresholdRatio : 0.9)
  const headroom = typeof override?.headroomTokens === 'number'
    ? override.headroomTokens
    : (typeof compaction.config?.headroomTokens === 'number' ? compaction.config.headroomTokens : 32_768)
  return Math.floor(Math.min(contextWindow * ratio, Math.max(1, contextWindow - headroom)))
}

/** Pick the full non-system surface span `[firstNonSystem, last]` when at least 2 nodes exist. */
export function compactableSpanOf(session: CompactionSessionLike): { start: number; end: number } | undefined {
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length < 2) return undefined
  const sysHead = session.surface?.systemNodes?.[0]?.seq
  const firstIdx = sysHead !== undefined && nodes[0] === sysHead ? 1 : 0
  if (nodes.length - firstIdx < 2) return undefined
  return { start: nodes[firstIdx]!, end: nodes[nodes.length - 1]! }
}

function isBusyManualCompactionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const rec = error as { name?: unknown; code?: unknown }
  return rec.code === 'busy' && (rec.name === 'ManualCompactionError' || rec.name === 'Error')
}

export function attachDoubaoCompactionSync(
  ctx: {
    inject?(names: string[], apply: (child: never) => void): void
    get?(name: string): unknown
    logger?: {
      info?(message: string, ...args: unknown[]): void
      warn?(message: string, ...args: unknown[]): void
    }
  },
  deps: DoubaoCompactionSyncDeps,
): { dispose(): void } {
  let disposed = false
  let activeService: CompactionServiceLike | undefined
  let activeDisposers: Array<() => void> = []

  const failureCounts = new WeakMap<object, { target: string; count: number }>()
  const idleSyncInFlight = new Set<string>()
  const lastProactiveGeneration = new WeakMap<object, number>()

  const detach = (): void => {
    activeService = undefined
    const disposers = activeDisposers
    activeDisposers = []
    for (const release of disposers) {
      try { release() } catch { /* ignore listener cleanup errors */ }
    }
  }

  const runCompactInTurn = async (
    compaction: CompactionServiceLike,
    agent: CompactionAgentLike,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const beforeGen = agent.session.surface?.replaceGeneration ?? 0
    const span = compactableSpanOf(agent.session)
    if (span !== undefined && typeof compaction.compactRegion === 'function') {
      try {
        await compaction.compactRegion(span.start, span.end, agent, signal)
        return true
      } catch (error: unknown) {
        if (signal.aborted) throw error
        // Only fall back to `compactIfNeeded('context-overflow')` when the surface did not
        // already advance (e.g. unbalanced edge or range validation error).
        const afterGen = agent.session.surface?.replaceGeneration ?? 0
        if (afterGen > beforeGen) return true
        if (typeof compaction.compactIfNeeded === 'function') {
          const fallback = await compaction.compactIfNeeded(agent, 'context-overflow', signal)
          return fallback !== null && fallback !== undefined
        }
        throw error
      }
    }
    if (typeof compaction.compactIfNeeded === 'function') {
      const result = await compaction.compactIfNeeded(agent, 'context-overflow', signal)
      return result !== null && result !== undefined
    }
    return false
  }

  const mount = (
    childCtx: {
      compaction?: CompactionServiceLike
      on?(name: string, listener: (...args: any[]) => unknown): unknown
      get?(name: string): unknown
      effect?(fn: () => () => void): void
    },
  ): void => {
    const compaction = childCtx.compaction
    if (disposed || !compaction) return
    detach()
    activeService = compaction

    const resolveTokenMeter = (): TokenMeterLike | undefined => {
      const m = (childCtx.get?.('tokenMeter') ?? ctx.get?.('tokenMeter')) as TokenMeterLike | undefined
      return m && typeof m.measure === 'function' ? m : undefined
    }

    const listen = (event: string, listener: (...args: any[]) => unknown): void => {
      if (typeof childCtx.on !== 'function') return
      const off = childCtx.on(event, listener)
      if (typeof off === 'function') activeDisposers.push(off as () => void)
    }

    // 1. DSH committed a compaction -> immediately sync-compact the warm Doubao CLI session.
    listen('session/event', (session: CompactionSessionLike, event: { type?: string; data?: { error?: unknown } }) => {
      if (disposed || activeService !== compaction) return
      if (event?.type !== 'compaction/end' || event.data?.error !== undefined) return
      if (session?.id === undefined || String(session.id) === '') return
      const hostKey = hostSessionKey(String(session.id))
      const routedProvider = session.requestHeader?.()?.config?.provider
      const hasDoubaoSession = routedProvider === DOUBAO_PROVIDER
        || deps.cli.hasWarmSession(hostKey)
        || deps.shim.sessionCompactionHint(hostKey) !== undefined
      if (!hasDoubaoSession) return
      deps.shim.clearUpstreamCompaction(hostKey)
      deps.shim.beginSessionCompactionSync(hostKey, deps.cli.compactSession(hostKey, deps.signal))
    })

    // 2. Step boundary: sync if CLI already auto-compacted OR proactively trigger at CLI's threshold.
    listen('agent/pre-step', async (
      payload: {
        agent: CompactionAgentLike
        signal: AbortSignal
        modelSelection?: { provider?: string; model?: string }
      },
      next: () => Promise<unknown>,
    ) => {
      if (disposed || activeService !== compaction || payload?.signal?.aborted) return next()
      const { agent, signal, modelSelection } = payload
      const hostId = agent?.session?.id
      if (hostId === undefined || String(hostId) === '') return next()
      const hostKey = hostSessionKey(String(hostId))

      const provider = modelSelection?.provider ?? agent.session.requestHeader?.()?.config?.provider
      const modelId = modelSelection?.model ?? agent.session.requestHeader?.()?.config?.model
      if (provider !== DOUBAO_PROVIDER || !modelId || isImageModelId(modelId)) {
        // User switched away from Doubao chat; drop any stale upstream compaction marker.
        if (provider !== DOUBAO_PROVIDER) deps.shim.clearUpstreamCompaction(hostKey)
        return next()
      }
      if (!isAutoCompactionEnabled(compaction)) return next()

      const hint = deps.shim.sessionCompactionHint(hostKey)
      const targetKey = `${DOUBAO_PROVIDER}/${modelId}`
      const recordedFailures = failureCounts.get(agent)
      const failures = recordedFailures?.target === targetKey ? recordedFailures.count : 0

      let triggerReason: 'cli-compacted' | 'cli-threshold' | undefined
      let proactiveThreshold: number | undefined
      if (hint?.upstreamCompacted === true) {
        triggerReason = 'cli-compacted'
      } else if (failures < MAX_SYNC_FAILURES) {
        const currentGen = agent.session.surface?.replaceGeneration ?? 0
        const span = compactableSpanOf(agent.session)
        if (span !== undefined && lastProactiveGeneration.get(agent) !== currentGen) {
          const meter = resolveTokenMeter()
          if (meter !== undefined) {
            const catalog = deps.modelsProvider()
            const modelInfo = findDoubaoModel(modelId, catalog)
            const contextWindow = modelInfo.contextWindow ?? contextWindowForCliModel(modelId)
            const dshDefaultThreshold = dshPolicyCeilingFor(compaction, modelId, contextWindow)
            const alignedThreshold = cliAlignedCompactionThreshold({
              contextWindow,
              ...(modelInfo.memoryProfile !== undefined ? { memoryProfile: modelInfo.memoryProfile } : {}),
              ...(hint?.lastUpstreamOverheadTokens !== undefined
                ? { upstreamOverheadTokens: hint.lastUpstreamOverheadTokens }
                : {}),
              continuationTurns: hint?.continuationTurns ?? 0,
              dshDefaultThreshold,
            })
            const measurement = meter.measure(agent.session)
            const serverTrigger = parseMemoryProfileTrigger(modelInfo.memoryProfile, contextWindow)
            const upstreamAtTrigger = hint?.lastContextWindowUsage !== undefined
              && hint.lastContextWindowUsage.totalUsed >= serverTrigger
            if (measurement.totalTokens >= alignedThreshold || upstreamAtTrigger) {
              triggerReason = 'cli-threshold'
              proactiveThreshold = alignedThreshold
            }
          }
        }
      }

      if (triggerReason === undefined) return next()

      const attemptGen = agent.session.surface?.replaceGeneration ?? 0
      if (triggerReason === 'cli-compacted') {
        deps.shim.clearUpstreamCompaction(hostKey)
      }
      try {
        const compacted = await runCompactInTurn(compaction, agent, signal)
        if (compacted) {
          failureCounts.delete(agent)
          const meter = resolveTokenMeter()
          const afterGen = agent.session.surface?.replaceGeneration ?? attemptGen
          if (triggerReason === 'cli-threshold' && proactiveThreshold !== undefined && meter !== undefined
            && meter.measure(agent.session).totalTokens >= proactiveThreshold) {
            // Avoid re-triggering on the exact same post-compaction generation if the checkpoint
            // plus system prompt alone still sits above the proactive threshold.
            lastProactiveGeneration.set(agent, afterGen)
          } else {
            lastProactiveGeneration.delete(agent)
          }
          ctx.logger?.info?.(`dsh-connect-doubao: synchronized compaction (${triggerReason}) for ${modelId}`)
        } else if (triggerReason === 'cli-threshold') {
          lastProactiveGeneration.set(agent, attemptGen)
        }
      } catch (error: unknown) {
        if (signal.aborted) throw error
        failureCounts.set(agent, { target: targetKey, count: failures + 1 })
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger?.warn?.(`dsh-connect-doubao: synchronized compaction (${triggerReason}) failed: ${message}; continuing turn`)
      }
      return next()
    })

    // 3. Turn finished cleanly after CLI auto-compacted -> compact DSH immediately on idle.
    listen('agent/status', (payload: { agent?: CompactionAgentLike; status?: string }) => {
      if (disposed || activeService !== compaction || payload?.status !== 'idle') return
      const agent = payload.agent
      if (!agent?.session?.id || typeof compaction.compactNow !== 'function') return
      if (!isAutoCompactionEnabled(compaction)) return
      const routed = agent.session.requestHeader?.()?.config
      if (routed?.provider !== DOUBAO_PROVIDER || !routed.model || isImageModelId(routed.model)) return
      const hostKey = hostSessionKey(String(agent.session.id))
      if (idleSyncInFlight.has(hostKey)) return
      if (deps.shim.sessionCompactionHint(hostKey)?.upstreamCompacted !== true) return
      if (compactableSpanOf(agent.session) === undefined) {
        deps.shim.clearUpstreamCompaction(hostKey)
        return
      }

      idleSyncInFlight.add(hostKey)
      const signal = deps.signal ?? new AbortController().signal
      void Promise.resolve()
        .then(() => compaction.compactNow!(agent, signal))
        .then((res) => {
          deps.shim.clearUpstreamCompaction(hostKey)
          if (res !== null && res !== undefined) {
            failureCounts.delete(agent)
            ctx.logger?.info?.(`dsh-connect-doubao: idle synchronized compaction completed for ${routed.model}`)
          }
        })
        .catch((error: unknown) => {
          if (signal.aborted) return
          if (isBusyManualCompactionError(error)) {
            // A waking user turn claimed the agent first — keep upstreamCompacted set so `agent/pre-step` syncs it.
            return
          }
          deps.shim.clearUpstreamCompaction(hostKey)
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger?.warn?.(`dsh-connect-doubao: idle synchronized compaction skipped: ${message}`)
        })
        .finally(() => {
          idleSyncInFlight.delete(hostKey)
        })
    })
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['compaction'], (compactCtx: never) => {
        const child = compactCtx as unknown as {
          compaction?: CompactionServiceLike
          on?(name: string, listener: (...args: any[]) => unknown): unknown
          get?(name: string): unknown
          effect?(fn: () => () => void): void
        }
        if (disposed || child.compaction === undefined) return
        const service = child.compaction
        mount(child)
        if (typeof child.effect === 'function') {
          child.effect.call(compactCtx, () => () => {
            if (activeService === service) detach()
          })
        }
      })
    } catch (error: unknown) {
      ctx.logger?.warn?.('dsh-connect-doubao: compaction sync injection skipped', error)
    }
  }

  return {
    dispose: () => {
      disposed = true
      detach()
    },
  }
}
