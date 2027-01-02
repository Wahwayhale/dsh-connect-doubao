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
import { REQUEST_IMAGE_BUDGETS } from './doubao-image-budget.ts'
import { hostSessionKey, PURPOSE_HEADER, SESSION_HEADER } from './doubao-session.ts'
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
  reasoningOptionsOf,
  type DoubaoModelInfo,
} from './doubao-catalog.ts'

/**
 * DSH times the next decoded model event: SSE comments do not reset it. Its
 * profile requires a positive timer, so use the largest supported delay and
 * let the transport enforce real idle, including tool suspension and idle=0.
 */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 2_147_483_647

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

/**
 * Match each pi-ai effort by identity, never by its position in a model menu.
 * In particular, 3/5/7 means low/high/max, not low/medium/high. Explicit nulls
 * keep pi-ai from offering unsupported levels with its default wire spelling.
 */
export function thinkingLevelMap(info: DoubaoModelInfo): Record<string, string | null> {
  const supported = new Set<string>()
  for (const { level, name } of reasoningOptionsOf(info)) {
    // The legacy Auto menu spells 中 as ordinal 8. The CLI shim takes `mid`.
    supported.add(level === 8 && name === '中' ? 'mid' : levelIdOf(level))
  }
  const pick = (id: string) => supported.has(id) ? id : null
  // Preserve the existing off/minimal aliases, even if the menu is shuffled.
  const weakest = DOUBAO_REASONING_LEVELS.find(level => supported.has(level.id))?.id ?? null
  return {
    minimal: weakest,
    low: pick('low'),
    medium: pick('mid'),
    high: pick('high'),
    xhigh: pick('xhigh'),
    max: pick('max'),
    off: weakest && info.supportsEffortNone ? 'none' : weakest,
  }
}

/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info: DoubaoModelInfo, baseUrl: string, providerId: string): Model<Api> {
  const levels = thinkingLevelMap(info)
  const reasoning = Object.values(levels).some(level => level !== null)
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
    reasoning,
    thinkingLevelMap: levels,
    compat: { supportsReasoningEffort: reasoning },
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
   * `undefined` and legacy `[]` both serve the whole current catalog.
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
  const binding = syncBaseUrl === undefined ? shim.baseUrl().then(resolved => {
    syncBaseUrl = resolved
    profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    options.onBaseUrlReady?.()
  }) : undefined
  // Discovery tolerates an unavailable provider, whereas an explicit call
  // must report the original listening error. Observe it even when idle.
  const discoveryReady = binding?.catch(() => {})

  const buildModels = (): Model<Api>[] => {
    // The OpenAI SDK pi-ai drives appends `/chat/completions` to baseURL, so
    // the shim's routes line up with the `/v1` prefix in place. Until the port
    // is bound there is nothing to publish; an empty snapshot is legal and the
    // next read (once `invalidate()` runs) fills it in.
    const address = syncBaseUrl
    if (address === undefined) return []
    const baseUrl = `${address}/v1`
    // The pi-ai resolver must still find the model of a previously opened session.
    return (options.modelsProvider?.() ?? DOUBAO_MODELS)
      .map(info => toPiModel(info, baseUrl, providerId))
  }

  // Use a live catalog rather than a snapshot taken before the port binds.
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

  // The checklist filters discovery, not execution. PiAiAdapter uses the same
  // provider registry for listModels, resolveModel, prepareCall and stream.
  class PickerAdapter extends PiAiAdapter {
    // Discovery can resolve from cache before listen() fires. Pi-ai freezes
    // its current model map on entry, so wait *before* asking for a snapshot.
    override async listModels(provider: string) {
      if (syncBaseUrl === undefined) await discoveryReady
      if (syncBaseUrl === undefined) return []
      return enabledModelsOf(enabledIds, await super.listModels(provider))
    }

    override async resolveModel(...args: Parameters<PiAiAdapter['resolveModel']>) {
      if (syncBaseUrl === undefined) await binding
      return super.resolveModel(...args)
    }

    override async prepareCall(...args: Parameters<PiAiAdapter['prepareCall']>) {
      if (syncBaseUrl === undefined) await binding
      return super.prepareCall(...args)
    }

    override stream(options: Parameters<PiAiAdapter['stream']>[0]) {
      // Preserve synchronous snapshot capture for calls made after startup.
      return syncBaseUrl === undefined ? this.streamAfterBind(options) : super.stream(options)
    }

    private async *streamAfterBind(options: Parameters<PiAiAdapter['stream']>[0]) {
      await binding
      yield* super.stream(options)
    }
  }

  const adapter = new PickerAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    // The shim's per-process shared secret becomes the OpenAI apiKey, which
    // pi-ai sends as `Authorization: Bearer`. The shim validates it and never
    // forwards it upstream.
    resolveApiKey: async () => shim.token(),
    prepareHeaders: ({ sessionId, purpose }, headers) => {
      if (sessionId !== undefined && String(sessionId) !== '') {
        headers.set(SESSION_HEADER, hostSessionKey(String(sessionId)))
      }
      if (typeof purpose === 'string' && purpose !== '') {
        headers.set(PURPOSE_HEADER, purpose)
      }
      return headers
    },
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
