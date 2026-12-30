/**
 * DSH Connect Doubao — plugin entrypoint.
 *
 * Assembles three pieces and hands them to the Harness LLM seam:
 *
 *   createDoubaoShim()         loopback HTTP surface (OpenAI wire in/out)
 *   createDoubaoAdapter()      pi-ai provider registered into ctx.llm
 *   registerDoubaoQuotaRoute   read-only quota view for the settings card
 *
 * Model inference, image generation and the model catalog run on official
 * Doubao CLI (`doubao-cli-upstream.ts`, injected via `chatImpl: cliChat` and
 * `modelsProvider: liveCliModels`) — no /chat/completion HTTP calls and no CDP
 * page relay. The quota card and daily check-in keep using the sealed browser
 * cookie session over plain HTTP (`doubao-quota.ts`, `doubao-checkin.ts`).
 *
 * 参考：dsh-connect-workbuddy 的 provider 注册链路（adapter + 可配置 provider +
 *   模型发现 + webServer 只读路由），结构参照其做法。
 *
 * @module dsh-connect-doubao
 */
import { createDoubaoAdapter } from './doubao-adapter.ts'
import { createDoubaoShim } from './doubao-shim.ts'
import {
  registerDoubaoQuotaRoute,
  registerDoubaoCatalogRoute,
  registerDoubaoSaveRoute,
  registerDoubaoAuthRoute,
  registerDoubaoStatsRoute,
  registerDoubaoCheckinRoute,
  registerDoubaoCliRoute,
  registerDoubaoPointsUsageRoute,
  registerDoubaoAcpPoolRoute,
  registerDoubaoSkillsRoute,
  registerDoubaoTasksRoute,
  registerDoubaoCloudSessionsRoute,
  registerDoubaoSystemRoute,
} from './doubao-status.ts'
import { getPointsUsageLedger } from './doubao-points-ledger.ts'
import {
  cancelCliLogin,
  cliChat,
  configureCliRuntimeOptions,
  disposeCliAcpPool,
  liveCliModels,
  refreshCliModels,
} from './doubao-cli-upstream.ts'
import { DoubaoStatsTracker } from './doubao-stats.ts'
import { setProfileOverride } from './doubao-profile.ts'
import { invalidateQuotaCache } from './doubao-quota.ts'
import { invalidateCheckinCache } from './doubao-checkin.ts'
import { invalidateCliSkillsCache } from './doubao-skills.ts'
import { getDoubaoTaskTracker } from './doubao-tasks.ts'
import { attachDoubaoDshTools } from './doubao-dsh-tools.ts'
import type { WebServerLike } from './doubao-status.ts'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MAX_TOKENS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  enabledModelsOf,
} from './doubao-catalog.ts'
import {
  Config,
  acpDefaultModeOf,
  autoCheckinOf,
  effectiveIds,
  enabledSkillGroupsOf,
  extraSkillDirsOf,
  loaderSettings,
  profileDirOf,
  toolEmulationOf,
} from './doubao-config.ts'
import { registerAutoCheckin } from './doubao-auto-checkin.ts'
import { writeStoredSetting, readStoredSettings, withStoredSettings } from './doubao-store.ts'
import type { DoubaoLoaderSettings, DoubaoSettings } from './doubao-config.ts'

export const PLUGIN_ID = 'dsh-connect-doubao'
export const PLUGIN_NAME = 'DSH Connect Doubao'

/**
 * Diagnostic trail for the settings-presentation registration.
 *
 * `settings.configure()` is what makes this plugin a settings namespace, and it
 * can fail in four completely different places without raising: the inject
 * child never runs (no `settings` service), `ctx.effect` never runs, the call
 * itself throws, or it succeeds and the host still does not list us. Those look
 * identical from the outside — a missing namespace — so each step records
 * whether it was reached and the save route reports the trail.
 */
export const presentationDiag: {
  injectRan?: boolean
  hasSettings?: boolean
  hasFiber?: boolean
  effectRan?: boolean
  configureRan?: boolean
  error?: string
  /** Entry ids the host's config editor actually holds, as seen from the settings service. */
  editorEntries?: string[]
  /** Why enumerating them failed, when it did. */
  editorError?: string
  /** `ctx.fiber.entry.options.id` — the id `settings.mutate()` resolves against. */
  fiberEntryId?: string
  /** The namespace this plugin asks the save route to write into. */
  settingsNs?: string
} = {}
/**
 * The plugin's Cordis name — the value the Loader and the Settings service key
 * on. It must be the ENTRY ID, not a human-readable title.
 *
 * Two working siblings prove the rule: `dsh-connect-trae` and
 * `dsh-connect-workbuddy` both export `name === their entry id`, and both have
 * a namespace in `settings.describe()`. This plugin exported
 * `'DSH Connect Doubao'`, and its namespace was the ONE absent from a 28-entry
 * `describe()` list even though it calls `settings.configure()` exactly like
 * they do. A display title is not an identifier; the settings row never existed
 * because nothing registered under that name.
 */
export const name = PLUGIN_ID

export * from './doubao-auth.ts'
export * from './doubao-types.ts'
export * from './doubao-quota.ts'
export * from './doubao-catalog.ts'
export * from './doubao-config.ts'
export {
  buildHeaders,
  buildQueryUrl,
  absorbSetCookies,
  currentCookieValue,
  applyRenewals,
  invalidateRenewals,
  doubaoBusinessCode,
  doubaoVerifyDecisionSubtype,
  probeAccount,
  QUOTA_ENDPOINT,
} from './doubao-account-http.ts'
export { createDoubaoAdapter, DOUBAO_STREAM_IDLE_TIMEOUT_MS } from './doubao-adapter.ts'
export {
  createDoubaoShim,
  buildPrompt,
  fitPromptToByteBudget,
  overflowIfOversized,
  type DoubaoShim,
} from './doubao-shim.ts'
export * from './doubao-tools.ts'
export * from './doubao-tokens.ts'
export { registerAutoCheckin, MAX_ATTEMPTS, START_HOUR } from './doubao-auto-checkin.ts'
export { AUTO_CHECKIN_FIELD, autoCheckinOf } from './doubao-config.ts'
export * from './doubao-stats.ts'
export {
  doubaoQuotaView,
  registerDoubaoQuotaRoute,
  registerDoubaoCatalogRoute,
  registerDoubaoSaveRoute,
  registerDoubaoAuthRoute,
  registerDoubaoStatsRoute,
  registerDoubaoCheckinRoute,
  DOUBAO_QUOTA_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_AUTH_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_CHECKIN_PATH,
  DOUBAO_CLI_PATH,
  registerDoubaoCliRoute,
  registerDoubaoPointsUsageRoute,
  DOUBAO_POINTS_USAGE_PATH,
  registerDoubaoAcpPoolRoute,
  DOUBAO_ACP_POOL_PATH,
  registerDoubaoSkillsRoute,
  DOUBAO_SKILLS_PATH,
  registerDoubaoTasksRoute,
  DOUBAO_TASKS_PATH,
  registerDoubaoCloudSessionsRoute,
  DOUBAO_CLOUD_SESSIONS_PATH,
  registerDoubaoSystemRoute,
  DOUBAO_SYSTEM_PATH,
} from './doubao-status.ts'
export { PointsUsageLedger, pointsUsageLedger, getPointsUsageLedger, remainingPointsOfQuota, MAX_POINTS_LEDGER_ENTRIES } from './doubao-points-ledger.ts'
export type { PointsUsageView, PointsUsageEntry, PointsUsageModelSummary, PointsCallHandle } from './doubao-points-ledger.ts'
export { cliChat, disposeCliAcpPool, liveCliModels, refreshCliModels, cliAuthStatus, readUpstreamRateMap, rateFromTagList } from './doubao-cli-upstream.ts'
export * from './doubao-skills.ts'
export * from './doubao-artifacts.ts'
export * from './doubao-tasks.ts'
export * from './doubao-dsh-tools.ts'
export * from './doubao-cloud-sessions.ts'
export * from './doubao-service.ts'
// `Config` is re-exported (not redefined) from './doubao-config.ts' above: the
// Loader needs it as a real schemastery schema on this entry module.

/**
 * Settings namespace for this provider's configurable entry.
 *
 * DEPRECATED as a name to use: the Host resolves a provider's namespace by
 * EXACT match against the Loader entry id, which a profile chooses. Use
 * {@link settingsNamespaceOf}, which reads the entry the Loader actually made.
 * Kept as a documented fallback for hosts that expose no entry id.
 */
export const DOUBAO_SETTINGS_NS = 'llm:doubao'

/**
 * Minimal structural type for the context this plugin touches.
 *
 * Declared structurally rather than imported from `@deepseek-ai/cordis` so the
 * package builds and typechecks without the peer dependency installed. At
 * runtime Cordis passes a real `Context`, which satisfies this shape.
 */
export type DoubaoAdapterRelease = (() => void) & { replace?: (ids: string[]) => void }

export interface DoubaoPluginContext {
  llm: {
    registerAdapter(ids: string[], adapter: unknown): DoubaoAdapterRelease
    registerConfigurableProviders(entries: Array<{
      provider: string
      displayName: string
      settingsNs: string
      settingsPath: string[]
      declared: boolean
    }>): () => void
    registerModelDiscovery(
      ns: string,
      fn: (request: { provider?: string }) => Promise<Array<{
        id: string
        name: string
        contextWindow: number
        maxTokens: number
        inputModalities: ('text' | 'image')[]
      }>>,
    ): () => void
  }
  inject(names: string[], apply: (webCtx: never) => void): void
  on(name: 'loader/volatile-update', listener: (paths: readonly (readonly string[])[]) => void): unknown
  effect(fn: () => () => void): void
  logger: { error(message: string, error?: unknown): void; warn?(message: string, error?: unknown): void }
  get?(name: string): unknown
}

/**
 * Services required before the provider may register.
 *
 * `inject: ['llm']` is REQUIRED, not decorative. Cordis only exposes a service
 * to a plugin that declared it, and touching `ctx.llm` without the declaration
 * throws `cannot get property "llm" without inject` from inside `apply()` — which
 * takes the whole plugin down silently: no provider, no quota route, and only a
 * log line to show for it. Verified against a real DSH 0.2.0-rc.2 host (M5-B).
 *
 * `webServer` is deliberately NOT listed: it mounts later, and on Desktop it may
 * never appear, so listing it would hold the entire plugin back forever. The
 * quota route waits on a NESTED `ctx.inject(['webServer'], ...)` instead.
 *
 * `settings` is a soft probe (`ctx.get`), not an inject entry: the settings
 * surface differs by host line, and Cordis' gate is hard enough that naming a
 * service this host does not provide stops `apply` from ever running.
 */
export const inject = ['llm']

/**
 * The namespace the HOST actually serves this plugin's config under.
 *
 * The Host resolves a provider's namespace by EXACT match, and the namespace it
 * serves is the Loader entry id — which a profile may mount as
 * `dsh-connect-doubao` or, as the live Desktop host does, as an include. A
 * guessed name that misses makes the config entry read as unconfigured and the
 * model's settings disappear. So ask the Loader entry, with the declared id as
 * the documented fallback.
 */
export function settingsNamespaceOf(ctx: unknown): string {
  const entry = (ctx as { fiber?: { entry?: { options?: { id?: string } } } }).fiber?.entry
  return entry?.options?.id ?? PLUGIN_ID
}

/**
 * Wire the provider and the read-only routes.
 *
 * `apply` wires every disposer into one `ctx.effect`, so unloading the plugin
 * releases the shim's port, the adapter, the directory entry, the discovery
 * callback and the HTTP routes — nothing outlives the plugin.
 */
export function apply(ctx: DoubaoPluginContext, config: DoubaoLoaderSettings | DoubaoSettings = Config()): void {
  let shim: ReturnType<typeof createDoubaoShim> | undefined
  let adapterRelease: DoubaoAdapterRelease | undefined
  let directoryRelease: (() => void) | undefined
  let discoveryRelease: (() => void) | undefined
  let disposed = false

  // The namespace the host serves, resolved once from the Loader entry.
  const settingsNs = settingsNamespaceOf(ctx)
  // Preserve selections made through the card on earlier hosts. Unsaved fields
  // follow the Loader's current configuration, including volatile updates.
  const readSettings = (): DoubaoSettings => withStoredSettings(loaderSettings(config))
  let current = readSettings()

  // Point credential discovery at the user's choice before ANY caller runs.
  // `apply` is the only place that sees the stored settings this early, and the
  // shim/quota/adapter all reach for credentials through the module-level
  // resolver — so the override has to be installed here, not lazily.
  setProfileOverride(profileDirOf(current))
  configureCliRuntimeOptions({
    extraSkillDirs: () => extraSkillDirsOf(current),
    acpDefaultMode: () => acpDefaultModeOf(current),
  })

  let notifyAdapters = (): void => {}

  const stats = new DoubaoStatsTracker()

  try {
    shim = createDoubaoShim({
      // Read live so a settings change takes effect without a host restart.
      toolEmulation: () => toolEmulationOf(current),
      stats,
      // All model turns run on official Doubao CLI — never /chat/completion.
      chatImpl: cliChat,
      // Chat authenticates via Doubao CLI login; cookie session is only for quota/check-in.
      modelsProvider: liveCliModels,
    })
    let invalidateAdapter: (() => void) | undefined
    notifyAdapters = (): void => {
      if (disposed) return
      invalidateAdapter?.()
      try {
        adapterRelease?.replace?.([DOUBAO_PROVIDER])
      } catch {
        /* registration may have already been disposed */
      }
    }
    const { adapter, invalidate, setEnabledModelIds } = createDoubaoAdapter({
      shim,
      enabledModelIds: effectiveIds(current),
      modelsProvider: liveCliModels,
      onBaseUrlReady: notifyAdapters,
      // Same attachment wiring as the built-in llm-pi-ai plugin, so image
      // turns pass PiAiAdapter's durable-attachment gate and reach our shim.
      resolveAttachments: () => ctx.get?.('attachments'),
      resolveHostPath: (hostPath) => {
        const fs = ctx.get?.('fs') as { processPathFromHostPath?: (p: string) => string | undefined } | undefined
        return fs?.processPathFromHostPath?.(hostPath)
      },
    })
    invalidateAdapter = invalidate

    // Register the adapter first: an empty INITIAL registration is invalid
    // (`INVALID_ADAPTER`), whereas releasing a landed one is always legal.
    adapterRelease = ctx.llm.registerAdapter([DOUBAO_PROVIDER], adapter)
    directoryRelease = ctx.llm.registerConfigurableProviders([
      {
        provider: DOUBAO_PROVIDER,
        displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
        settingsNs,
        settingsPath: [],
        declared: false,
      },
    ])

    // Automatic sign-in runs in the HOST, not the card: a closed settings tab
    // must not stop a schedule the user turned on. The switch is read live, so
    // flipping it in the card takes effect on the next tick without a restart.
    const autoCheckin = registerAutoCheckin({
      enabled: () => autoCheckinOf(current),
      onSettled: (state) => {
        ctx.logger.warn?.(
          `dsh-connect-doubao: 自动签到 ${state.date} 结果=${state.outcome ?? 'none'} 尝试=${state.attempts}`
            + (state.outcome === 'failed' ? ` 原因=${state.reason ?? 'unknown'}` : ''),
        )
      },
    })

    // Softly register native DSH agent tools (`ctx.tools.register`) for the
    // user's enabled Doubao upstream skill groups so ANY model in DSH can
    // call Seedream, Seedance 2.5, SeedMusic, MediaKit, Office, etc.
    const dshTools = attachDoubaoDshTools(ctx, {
      getEnabledGroups: () => enabledSkillGroupsOf(current),
      getExtraSkillDirs: () => extraSkillDirsOf(current),
    })

    ctx.effect(() => () => {
      disposed = true
      dshTools.dispose()
      getDoubaoTaskTracker().dispose()
      autoCheckin.dispose()
      disposeCliAcpPool()
      cancelCliLogin()
      adapterRelease?.()
      directoryRelease?.()
      discoveryRelease?.()
      void shim?.close()
      shim = undefined
    })

    // The shim's port is ephemeral and resolved per model read, so the first
    // snapshot after startup already points at the live port.
    invalidate()

    // Populate the live HTTP model catalog asynchronously so pure browser-login
    // installs (with no desktop Preferences file) still see the full model list.
    void refreshCliModels().then(() => {
      notifyAdapters()
    }).catch(() => {})

    // Model discovery publishes the catalog, filtered by the user's ticked
    // entries. The list itself comes from live HTTP + the CLIENT'S OWN CACHE
    // (see doubao-discovery.ts), so a model Doubao ships appears here without
    // a plugin release; the static catalog is only the fallback.
    //
    // The checklist decides which entries exist in DSH's model picker. Routing
    // is a separate axis: the picked entry travels as `model_item_key`, and
    // `input_skill` (生图) is a third axis on top of that.
    try {
      discoveryRelease = ctx.llm.registerModelDiscovery(settingsNs, async (request) => {
        if (request.provider !== undefined && request.provider !== DOUBAO_PROVIDER) return []
        const catalog = await refreshCliModels()
        return enabledModelsOf(effectiveIds(current), catalog).map(model => ({
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow ?? DOUBAO_CONTEXT_WINDOW,
          maxTokens: DOUBAO_MAX_TOKENS,
          inputModalities: model.id === DOUBAO_IMAGE_MODEL_ID ? ['text' as const] : ['text' as const, 'image' as const],
        }))
      })
    } catch (error: unknown) {
      // Discovery is optional: the provider still streams without it.
      ctx.logger.error('dsh-connect-doubao: model discovery registration failed', error)
    }

    /**
     * Settings presentation, via a NESTED `ctx.inject(['settings'], ...)`.
     *
     * This used to be a soft `ctx.get('settings')` probe at apply time, and that
     * is why this plugin's settings row never existed: `apply` can run BEFORE
     * the settings service is mounted, so the probe returned `undefined` and
     * `configure()` was simply never called — no error, no retry, and the
     * namespace stayed absent from `settings.describe()` while
     * `dsh-connect-trae` and `dsh-connect-workbuddy` were both listed.
     *
     * Both working siblings use an inject child for exactly this reason: the
     * child is held back until the service exists, and re-runs if it is replaced.
     * The soft probe stays only as the fallback for hosts that never provide
     * `settings` at all (that is also why `settings` is not in the top-level
     * `inject`, which would stop `apply` from running entirely).
     */
    const presentationOwner = (ctx as unknown as { fiber?: unknown }).fiber
    try {
      if (typeof ctx.inject === 'function') {
        // `configEditor` is injected alongside `settings` on purpose. Without it
        // Cordis refuses even to READ `settingsCtx.configEditor`
        // ("cannot get property \"configEditor\" without inject"), which is why the
        // first version of this probe could not tell "entry absent" apart from
        // "entry present but schemaless".
        // `configEditor` is deliberately NOT in this array. It brings its own
        // dependency on `profileContext`, and a child that demands a service the
        // host does not provide never activates — which would take the card with
        // it. The probe below asks for it separately, so a failure there costs
        // only the diagnostic.
        ctx.inject(['settings'], (settingsCtx: never) => {
          const child = settingsCtx as unknown as {
            settings?: { configure(presentation: { auto?: boolean }, owner?: unknown): () => void }
            effect?: (fn: () => unknown) => unknown
          }
          presentationDiag.injectRan = true
          presentationDiag.hasSettings = child.settings !== undefined
          presentationDiag.hasFiber = presentationOwner !== undefined
          // The id the host keys settings on. `mutate` looks entries up by
          // `options.id`, so recording it lets the probe compare the two directly
          // instead of inferring it from an error message.
          presentationDiag.fiberEntryId = String(
            (presentationOwner as { entry?: { options?: { id?: unknown } } } | undefined)?.entry?.options?.id,
          )
          presentationDiag.settingsNs = settingsNs
          const settings = child.settings
          if (settings === undefined || typeof settings.configure !== 'function') return
          // The working reference (`@opencode2dsh/dsh-plugin`) claims the page with
          // `configure({ auto: false }, ...)` registered on the CHILD effect, not the
          // outer one — `auto: true` asks the host to synthesise a form from the
          // schema, which is not what a plugin that ships its own card wants.
          const claim = (): unknown => {
            presentationDiag.effectRan = true
            const dispose = settings.configure({ auto: false }, presentationOwner)
            presentationDiag.configureRan = true
            return dispose
          }
          if (typeof child.effect === 'function') child.effect.call(settingsCtx, claim)
          else claim()
        })
        // Diagnostic-only sibling. `ConfigEditor.entries()` keeps a Loader entry
        // only when its parent is an `include` AND its id is unique across the
        // profile, so for the save route "not in configEditor" and "not unique"
        // are the same symptom. Asking here costs one extra service and cannot
        // stop the card from working if it is unavailable.
        ctx.inject(['configEditor'], (editorCtx: never) => {
          try {
            const editor = editorCtx as unknown as {
              configEditor?: {
                entries?: () => Array<{
                  options?: { id?: unknown }
                  parent?: { tree?: { ctx?: { fiber?: { entry?: { id?: unknown } } } } }
                  fiber?: { state?: unknown; runtime?: { Config?: unknown } }
                }>
              }
            }
            const rows = typeof editor.configEditor?.entries === 'function' ? editor.configEditor.entries() : undefined
            if (rows === undefined) {
              presentationDiag.editorError = 'configEditor present but no entries()'
              return
            }
            presentationDiag.editorEntries = rows.map(row => {
              const runtime = row.fiber?.runtime as { Config?: unknown } | null | undefined
              const config = runtime?.Config as { toJSON?: unknown } | undefined
              const ours = String(row.options?.id) === PLUGIN_ID ? ':ours' : ''
              return `${String(row.options?.id)}@${String(row.fiber?.state)}${config === undefined ? ':noschema' : ':schema'}${ours}`
            })
          } catch (error: unknown) {
            presentationDiag.editorError = (error as Error)?.message ?? String(error)
          }
        })
      }
    } catch (error: unknown) {
      presentationDiag.error = (error as Error)?.message ?? String(error)
      ctx.logger.error('dsh-connect-doubao: settings presentation registration failed', error)
    }

    // The event carries changed paths. The values live on the original refs.
    const onSettingsChanged = (): void => {
      const previousProfile = profileDirOf(current)
      current = readSettings()
      if (profileDirOf(current) !== previousProfile) {
        setProfileOverride(profileDirOf(current))
        invalidateQuotaCache()
        invalidateCheckinCache()
      }
      invalidateCliSkillsCache()
      dshTools.sync()
      setEnabledModelIds(effectiveIds(current))
      notifyAdapters()
    }
    ctx.on('loader/volatile-update', onSettingsChanged)

    // Read-only routes. `webServer` can mount after this row (and on Desktop may
    // never mount), so wait reactively instead of sampling ctx.get() once.
    ctx.inject(['webServer'], (webCtx) => {
      try {
        const disposeQuota = registerDoubaoQuotaRoute(webCtx)
        const disposeCatalog = registerDoubaoCatalogRoute(webCtx, {
          modelsProvider: liveCliModels,
          refreshModels: async () => { await refreshCliModels({ force: true }) },
          onRefreshed: notifyAdapters,
        })
        const disposeSave = registerDoubaoSaveRoute(
          webCtx as unknown as { webServer: WebServerLike; get?: (name: string) => unknown },
          {
            // Keep the card's existing persistence format across the migration.
            write: (field: string, value: unknown) => { writeStoredSetting(field, value) },
            // The card distinguishes an absent selection (first run) from [].
            // Keep the on-disk readback contract, including explicit empty lists.
            read: () => readStoredSettings(),
            diagnostics: () => ({ ...presentationDiag, pluginName: name }),
            onApplied: onSettingsChanged,
          },
        )
        const disposeAuth = registerDoubaoAuthRoute(webCtx, {
          onSignedIn: () => {
            void refreshCliModels({ force: true }).then(() => {
              notifyAdapters()
            }).catch(() => {})
          },
        })
        const disposeCli = registerDoubaoCliRoute(webCtx, {
          onSignedIn: () => {
            void refreshCliModels({ force: true }).then(() => {
              notifyAdapters()
            }).catch(() => {})
          },
        })
        const disposeStats = registerDoubaoStatsRoute(webCtx, {
          read: () => shim?.stats() ?? stats.snapshot(0),
          reset: () => { shim?.resetStats(); if (shim === undefined) stats.reset() },
        })
        const disposeCheckin = registerDoubaoCheckinRoute(webCtx, {
          autoStatus: () => ({ enabled: autoCheckinOf(current), ...autoCheckin.state() }),
          onManualSigned: (outcome) => { autoCheckin.markSigned(outcome) },
        })
        const disposePointsUsage = registerDoubaoPointsUsageRoute(webCtx, {
          read: () => getPointsUsageLedger().view(),
          reset: () => { getPointsUsageLedger().clear() },
        })
        const disposeAcpPool = registerDoubaoAcpPoolRoute(webCtx)
        const disposeSkills = registerDoubaoSkillsRoute(webCtx, {
          extraSkillDirs: () => extraSkillDirsOf(current),
        })
        const disposeTasks = registerDoubaoTasksRoute(webCtx)
        const disposeCloudSessions = registerDoubaoCloudSessionsRoute(webCtx)
        const disposeSystem = registerDoubaoSystemRoute(webCtx)
        ctx.effect(() => () => {
          disposeQuota()
          disposeCatalog()
          disposeSave()
          disposeAuth()
          disposeStats()
          disposeCheckin()
          disposeCli()
          disposePointsUsage()
          disposeAcpPool()
          disposeSkills()
          disposeTasks()
          disposeCloudSessions()
          disposeSystem()
        })
      } catch (error: unknown) {
        ctx.logger.error('dsh-connect-doubao: web route registration failed', error)
      }
    })
  } catch (error: unknown) {
    disposed = true
    ctx.logger.error('dsh-connect-doubao: provider registration failed', error)
    // Release whatever landed before the throw; a half-registered provider
    // would be visible in the model picker and unroutable.
    adapterRelease?.()
    directoryRelease?.()
    discoveryRelease?.()
    void shim?.close()
    shim = undefined
  }
}

// Cordis unwraps a default export before it looks for the configuration schema.
export default { name, inject, Config, apply }
