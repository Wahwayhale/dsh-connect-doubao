/**
 * The Doubao pi-ai provider, registered into the Harness LLM seam.
 *
 * Assembly follows the public `dsh-llm-pi-ai` extension points, as used by
 * `dsh-connect-workbuddy`:
 *
 *   Provider             ->  a live catalog pointing at the loopback shim's
 *                           OpenAI-shaped surface
 *   PiAiAdapter          ->  the Harness-facing adapter built from a resolved
 *                           provider profile
 *
 * The shim (not this file) owns the Doubao dialect and all inbound hardening;
 * this module only decides what the picker shows and how failures are labelled.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
 *   — pi-ai provider 的装配方式（createProvider + openAICompletionsApi +
 *     inert auth plane + 用 shim 的进程内 secret 作为 apiKey）由该项目实现。
 *
 * @module dsh-connect-doubao/adapter
 */
import type { Api, AuthContext, CredentialStore, Model, Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter, type PiAiAdapterOptions } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { DoubaoShim } from './doubao-shim.ts'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MAX_TOKENS,
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  DOUBAO_REASONING_LEVELS,
  enabledModelsOf,
  levelIdOf,
  type DoubaoModelInfo,
} from './doubao-catalog.ts'

/** Provider idle ceiling while one stream read is outstanding (10 min with SSE heartbeats). */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 600_000

/**
 * Inert pi-ai auth plane.
 *
 * The Doubao route authenticates only through the shim's per-process shared
 * secret (resolved as the OpenAI apiKey) plus the cookie jar the shim reads
 * from the local profile. pi-ai's own credential lifecycle and ambient
 * discovery must never manufacture a credential here.
 */
const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() { return undefined },
    async list() { return [] },
    async modify() {
      throw new Error('dsh-connect-doubao: the doubao route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() { return undefined },
    async fileExists() { return false },
  },
}

/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

/** Valid resolved image budgets for multimodal image input on this route. */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 4_194_304,
  maxImageBytes: 1_048_576,
} as const

/**
 * Thinking level map for an entry.
 *
 * The map is a TRANSLATION, not a passthrough: pi-ai spells levels OpenAI's way
 * (`minimal`, `low`, `medium`, `high`) while Doubao publishes only 低 / 中 / 高.
 * Doubao's own ids are sent as the values so the shim can hand them straight to
 * `streamChat` without a second lookup — see `toDoubaoLevel` in the shim.
 *
 * Doubao has no "off": the weakest published level is 低, so `off` maps to it
 * rather than to nothing. A model that declares no reasoning pins every level,
 * so the picker cannot request thinking from a route that will not honour it.
 */
function thinkingLevelMap(info: DoubaoModelInfo): Record<string, string | null> {
  const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
  if (!info.reasoning) {
    return Object.fromEntries([...levels, 'off'].map((level) => [level, null]))
  }
  // pi-ai only offers a level whose map entry is a string, and `xhigh`/`max` are
  // offered ONLY when mapped — that pair is how an unsupported rung disappears
  // from the picker instead of being silently clamped.
  //
  // The rungs are the MODEL's own, from the client menu: GLM publishes 低/高/最高
  // (3/5/7) and would answer 中 with whatever it likes, so a shared ladder either
  // offers levels a model cannot honour or hides ones it can. `minimal` and `off`
  // collapse onto the model's weakest rung, because Doubao has no "off".
  const rungs = ladderOf(info)
  const weakest = levelIdOf(rungs[0]!)
  const pick = (index: number): string | null => {
    const rung = rungs[Math.min(index, rungs.length - 1)]
    return rung === undefined ? weakest : levelIdOf(rung)
  }
  return {
    minimal: weakest,
    low: pick(0),
    medium: rungs.length >= 2 ? pick(1) : null,
    high: pick(rungs.length - 1),
    // Only declared when the model actually has the top rungs; pi-ai reads a
    // `null` as "not offered" and an absent key as "not offered" too, so
    // omitting them is what keeps a 3-rung model a 3-rung model.
    ...(rungs.length >= 4 ? { xhigh: pick(3) } : { xhigh: null }),
    ...(rungs.length >= 5 ? { max: pick(4) } : { max: null }),
    off: weakest,
  }
}

/**
 * The wire ordinals a model offers, weakest first.
 *
 * Falls back to the catalog-wide ladder for models whose source does not state
 * one (the IndexedDB cache, and the static catalog itself).
 */
function ladderOf(info: DoubaoModelInfo): number[] {
  const declared = (info.reasoningOptions ?? [])
    .map((option) => option.level)
    .filter((level) => Number.isFinite(level))
  // The fallback is the VERIFIED rungs, not the whole catalog: a model whose source
  // states no ladder (static catalog, IndexedDB cache) must not be offered 极高/最高
  // on the strength of another model's menu entry.
  const rungs = declared.length > 0
    ? declared
    : DOUBAO_REASONING_LEVELS.filter((level) => level.verified).map((level) => level.level)
  // MENU ORDER, not numeric order: 自动 declares 低(3) / 中(8) / 高(5), so sorting
  // would advertise 高 as the middle rung and 8 as the strongest — exactly
  // backwards. De-duplicating keeps a repeated ordinal from drawing twice.
  return [...new Set(rungs)]
}

/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info: DoubaoModelInfo, baseUrl: string, providerId: string): Model<Api> {
  const levels = thinkingLevelMap(info)
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    // All Doubao models accept image attachments: chat models read them via
    // CLI's multimodal Read tool, and `image-gen` uses FileBatchUpload +
    // image_edit for pixel-level reference-image generation (up to 10 images).
    input: ['text', 'image'] as Array<'text' | 'image'>,
    cost: NO_COST,
    contextWindow: info.contextWindow ?? DOUBAO_CONTEXT_WINDOW,
    maxTokens: DOUBAO_MAX_TOKENS,
    reasoning: info.reasoning,
    thinkingLevelMap: levels,
    compat: { supportsReasoningEffort: info.reasoning },
  }
}

export interface DoubaoAdapter {
  adapter: PiAiAdapter
  /** Rebuild the adapter's provider snapshot; call after a catalog change. */
  invalidate: () => void
  /**
   * Replace the ticked catalog ids and rebuild the snapshot.
   *
   * This is the ONLY effect the card's checklist has: it decides which entries
   * exist in DSH's model picker. Which one is actually used is the session's
   * choice, sent per request as `model_item_key`.
   *
   * `undefined` means "never configured" and serves the whole catalog; `[]`
   * serves nothing, which is a legitimate user choice.
   */
  setEnabledModelIds(ids: string[] | undefined): void
}

export interface DoubaoAdapterOptions {
  shim: DoubaoShim
  /** Initial ticked ids, or undefined for "never configured". */
  enabledModelIds?: string[] | undefined
  /**
   * Where the current catalog comes from. Defaults to the static list; the
   * plugin passes the DISCOVERED list so a model Doubao ships reaches this
   * provider without waiting for a plugin release. Called on every rebuild, so
   * it must be cheap — `liveModels()` memoises it.
   */
  modelsProvider?: () => readonly DoubaoModelInfo[]
  /**
   * Fires once after an initially-unbound loopback shim settles on its port,
   * so callers can re-emit adapter availability (`adapterRelease.replace`).
   */
  onBaseUrlReady?: () => void
  /** Host durable attachment service (`ctx.get('attachments')`), required by PiAiAdapter for image input. */
  resolveAttachments?: () => unknown
  /** Bridge host paths (`ctx.get('fs')?.processPathFromHostPath`) for image handle metadata. */
  resolveHostPath?: (hostPath: string) => string | undefined
}

/**
 * Assemble the adapter.
 *
 * Every model's `baseUrl` is re-resolved per read so the shim's ephemeral port
 * applies from the first snapshot after startup.
 */
export function createDoubaoAdapter(options: DoubaoAdapterOptions): DoubaoAdapter {
  const { shim } = options
  const providerId = DOUBAO_PROVIDER
  const providerName = DOUBAO_PROVIDER_DISPLAY_NAME

  /**
   * Which catalog ids are currently in force, or undefined for "never
   * configured" (serve everything). Updated by {@link setEnabledModelIds} when
   * the user saves a different checklist selection.
   */
  let enabledIds: string[] | undefined = options.enabledModelIds

  // pi-ai's `getModels` is synchronous and the shim's port binds asynchronously,
  // so the adapter warms the port once up front and reads the settled value.
  // `invalidate()` re-reads it; a failed bind leaves the catalog empty rather
  // than publishing a model pointed at `undefined`.
  let syncBaseUrl: string | undefined = shim.baseUrlSync()
  if (syncBaseUrl === undefined) {
    void shim.baseUrl().then((resolved) => {
      syncBaseUrl = resolved
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
      options.onBaseUrlReady?.()
    }).catch(() => {})
  }

  const buildModels = (): Model<Api>[] => {
    // The OpenAI SDK pi-ai drives appends `/chat/completions` to baseURL, so
    // the shim's routes line up with the `/v1` prefix in place. Until the port
    // is bound there is nothing to publish; an empty snapshot is legal and the
    // next read (once `invalidate()` runs) fills it in.
    const address = syncBaseUrl
    if (address === undefined) return []
    const baseUrl = `${address}/v1`
    // Filtered by the checklist selection, drawn from the CURRENT catalog (the
    // discovered one when the client cache yields it). A model Doubao adds shows
    // up here on the next rebuild rather than after a plugin release.
    return enabledModelsOf(enabledIds, (options.modelsProvider ?? (() => DOUBAO_MODELS))())
      .map(info => toPiModel(info, baseUrl, providerId))
  }

  // pi-ai 1.9's createProvider() also captures a getAllModels() snapshot.
  // Implement the chat-only interface so both catalog views use buildModels(),
  // including after the port binds or the enabled model selection changes.
  const api = openAICompletionsApi()
  const provider: Provider = {
    id: providerId,
    name: providerName,
    auth: {
      apiKey: {
        name: 'Doubao loopback shim secret',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'Doubao' }
        },
      },
    },
    getModels: buildModels,
    stream: (model, context, streamOptions) => api.stream(model, context, streamOptions),
    streamSimple: (model, context, streamOptions) => api.streamSimple(model, context, streamOptions),
  }

  const profile: ResolvedPiAiProviderProfile = {
    provider: providerId,
    displayName: providerName,
    streamIdleTimeoutMs: DOUBAO_STREAM_IDLE_TIMEOUT_MS,
    // A model turn may have produced tools or spent quota before it failed.
    retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'dsh-connect-doubao retryPolicy'),
    configuredMaxTokens: new Map(),
    // The catalog is static, so no model is known-bad up front. The route must
    // not pre-condemn a model that the shim would serve fine.
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }

  // Replacing (not mutating) the map forces the next profiles read to rebuild.
  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])

    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      auth: INERT_AUTH,
      // The shim's per-process shared secret becomes the OpenAI apiKey, which
      // pi-ai sends as `Authorization: Bearer`. The shim validates it and never
      // forwards it upstream.
      resolveApiKey: async () => shim.token(),
      // Without resolveAttachments PiAiAdapter throws
      // `pi-ai image input requires the durable attachment service` on any image
      // turn, even when model.input advertises 'image'. ReadImageRequest returns
      // resized request bytes which pi-ai then serialises as base64 image_url.
      ...(options.resolveAttachments !== undefined
        ? {
            resolveAttachments: options.resolveAttachments as NonNullable<PiAiAdapterOptions['resolveAttachments']>,
            resolveImageAccess: (attachments, ref) => {
              try {
                return resolveImageAttachmentAccess(
                  attachments,
                  (hostPath) => options.resolveHostPath?.(hostPath),
                  ref,
                )
              } catch {
                return undefined
              }
            },
          }
        : {}),
    })

  return {
    adapter,
    invalidate: () => {
      // Re-read the port in case the warm-up above has not settled yet.
      syncBaseUrl ??= shim.baseUrlSync()
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    },
    setEnabledModelIds: (ids) => {
      enabledIds = ids
      syncBaseUrl ??= shim.baseUrlSync()
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    },
  }
}
