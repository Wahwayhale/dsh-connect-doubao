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
 * Doubao CLI (`doubao-cli-upstream.ts`, injected via a per-mount CLI runtime and
 * `modelsProvider: liveCliModels`) — no /chat/completion HTTP calls and no CDP
 * page relay. The quota card and daily check-in keep using the sealed browser
 * cookie session over plain HTTP (`doubao-quota.ts`, `doubao-checkin.ts`).
 *
 * 参考：dsh-connect-workbuddy 的 provider 注册链路（adapter + 可配置 provider +
 *   模型发现 + webServer 只读路由），结构参照其做法。
 *
 * @module dsh-connect-doubao
 */
import { ResourceScope } from './doubao-lifetime.ts'
import { CloudSessionSync } from './doubao-cloud-sync.ts'
import { createDoubaoAdapter } from './doubao-adapter.ts'
import { createDoubaoShim } from './doubao-shim.ts'
import {
  invalidateWebAccountCaches,
  watchWebAccount,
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
  createCliRuntime,
  watchCliLogin,
  isCliLoginPending,
  liveCliModels,
  refreshCliModels,
} from './doubao-cli-upstream.ts'
import { refreshCliCatalogForSettings, settledCliModels } from './doubao-cli-models.ts'
import { DoubaoStatsTracker } from './doubao-stats.ts'
import { mountProfileOverride } from './doubao-profile.ts'
import { invalidateCliSkillsCache } from './doubao-skills.ts'
import { DoubaoTaskTracker } from './doubao-tasks.ts'
import { attachDoubaoDshTools, runUpstreamSkillTurn } from './doubao-dsh-tools.ts'
import { attachDoubaoCompactionSync } from './doubao-compaction-sync.ts'
import type { RouteContextLike } from './doubao-status.ts'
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
  autoStartCliServiceOf,
  effectiveIds,
  enabledSkillGroupsOf,
  extraSkillDirsOf,
  imageTextModelIdOf,
  loaderSettings,
  profileDirOf,
  syncDeleteCloudSessionsOf,
  toolEmulationOf,
} from './doubao-config.ts'
import { registerAutoCheckin } from './doubao-auto-checkin.ts'
import { ensureCliServiceRunning } from './doubao-service.ts'
import { loadDoubaoCredentials } from './doubao-auth.ts'
import { writeStoredSetting, readVerifiedSettings, withStoredSettings } from './doubao-store.ts'
import { DoubaoUpstreamError } from './doubao-types.ts'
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
  hasCompactedCheckpoint,
  overflowIfOversized,
  type DoubaoShim,
  type SessionCompactionHint,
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
export { cliChat, disposeCliAcpPool, liveCliModels, refreshCliModels, cliAuthStatus, readUpstreamMemoryProfileMap, readUpstreamRateMap, rateFromTagList } from './doubao-cli-upstream.ts'
export * from './doubao-skills.ts'
export * from './doubao-artifacts.ts'
export * from './doubao-tasks.ts'
export * from './doubao-dsh-tools.ts'
export * from './doubao-compaction-sync.ts'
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
  on(name: 'workspace/session-deleted', listener: (request: { readonly sessionIds: readonly string[] }) => Promise<void>): unknown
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
 * `settings` is a nested injection, not a hard dependency: the settings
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

/** Mount the provider once, with shorter-lived scopes for replaceable services. */
export function apply(ctx: DoubaoPluginContext, config: DoubaoLoaderSettings | DoubaoSettings = Config()): void {
  const lifetime = new ResourceScope(error => ctx.logger.error('dsh-connect-doubao: resource release failed', error))
  const tasks = new DoubaoTaskTracker()
  let webAccountVersion = 0

  // The namespace the host serves, resolved once from the Loader entry.
  const settingsNs = settingsNamespaceOf(ctx)
  // Preserve selections made through the card on earlier hosts. Unsaved fields
  // follow the Loader's current configuration, including volatile updates.
  const readSettings = (): DoubaoSettings => withStoredSettings(loaderSettings(config))
  let current = readSettings()

  // A direct caller may supply a default pin. An explicit disk reset ('') wins.
  // Recheck before image turns as another host may have updated or repaired the file.
  const readPreferences = () => {
    const stored = readVerifiedSettings()
    const fallback = imageTextModelIdOf(config)
    if (stored.imageTextModelId === undefined && fallback) stored.imageTextModelId = fallback
    return stored
  }
  const imageTextModelId = (): string => {
    try {
      return imageTextModelIdOf(readPreferences())
    } catch {
      throw new DoubaoUpstreamError(
        '无法读取豆包设置，未发送生图请求。请检查 dsh-connect-doubao.settings.json 后重试。',
        undefined, false, { local: true },
      )
    }
  }

  const cli = createCliRuntime({
    extraSkillDirs: () => extraSkillDirsOf(current),
    acpDefaultMode: () => acpDefaultModeOf(current),
    imageTextModelId,
  })
  try {
    ctx.effect(() => lifetime.dispose)
    const profile = mountProfileOverride(profileDirOf(current), invalidateWebAccountCaches)
    lifetime.own(profile.dispose)
    lifetime.own(() => { ++webAccountVersion })
    lifetime.own(cli.dispose)
    lifetime.own(() => tasks.dispose())

    // Disposal also happens on runtime release/rollback. Only the workspace's
    // permanent-deletion announcement authorizes a destructive cloud operation.
    let deletionListener = false
    const cloudSync = new CloudSessionSync({
      tracker: tasks, signal: lifetime.signal,
      enabled: () => {
        if (!deletionListener || !syncDeleteCloudSessionsOf(current)) return false
        try {
          // Another host may have disabled sync while this turn was queued.
          return readVerifiedSettings().syncDeleteCloudSessions ?? syncDeleteCloudSessionsOf(loaderSettings(config))
        } catch { return false }
      },
      warn: message => ctx.logger.warn?.(`dsh-connect-doubao: ${message}`),
    })
    try {
      const off = ctx.on('workspace/session-deleted', request => cloudSync.deleted(request))
      deletionListener = true
      if (typeof off === 'function') lifetime.own(() => off())
    } catch { /* Older hosts may not support permanent deletion events. */ }

    const stats = new DoubaoStatsTracker()
    const shim = createDoubaoShim({
      beginCloudSession: (host, signal) => cloudSync.begin(host, signal),
      // Read live so a settings change takes effect without a host restart.
      toolEmulation: () => toolEmulationOf(current),
      stats,
      tasks,
      cliRuntime: cli,
      // Chat authenticates via Doubao CLI login; cookie session is only for quota/check-in.
      modelsProvider: liveCliModels,
    })
    lifetime.own(() => { void shim.close().catch(error => ctx.logger.error('dsh-connect-doubao: shim close failed', error)) })
    let adapterRelease: DoubaoAdapterRelease | undefined
    let invalidateAdapter: (() => void) | undefined
    const notifyAdapters = (): void => {
      if (lifetime.disposed) return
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
    lifetime.own(adapterRelease)
    lifetime.own(ctx.llm.registerConfigurableProviders([
      {
        provider: DOUBAO_PROVIDER,
        displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
        settingsNs,
        settingsPath: [],
        declared: false,
      },
    ]))

    // Automatic sign-in runs in the HOST, not the card: a closed settings tab
    // must not stop a schedule the user turned on. The switch is read live, so
    // flipping it in the card takes effect on the next tick without a restart.
    const autoCheckin = registerAutoCheckin({
      enabled: () => autoCheckinOf(current),
      accountId: () => {
        const credentials = loadDoubaoCredentials()
        return credentials.errorKind === 'dpapi_timeout' ? null : credentials.pairs.get('uid_tt')
      },
      onSettled: (state) => {
        ctx.logger.warn?.(
          `dsh-connect-doubao: 自动签到 ${state.date} 结果=${state.outcome ?? 'none'} 尝试=${state.attempts}`
            + (state.outcome === 'failed' ? ` 原因=${state.reason ?? 'unknown'}` : ''),
        )
      },
    })

    lifetime.own(autoCheckin.dispose)

    // Softly register native DSH agent tools (`ctx.tools.register`) for the
    // user's enabled Doubao upstream skill groups so ANY model in DSH can
    // call Seedream, Seedance 2.5, SeedMusic, MediaKit, Office, etc.
    const dshTools = attachDoubaoDshTools(ctx, {
      getEnabledGroups: () => enabledSkillGroupsOf(current),
      runSkill: input => runUpstreamSkillTurn(
        input.kind === 'seedream' ? { ...input, imageTextModelId: imageTextModelId() } : input, tasks,
      ),
      getExtraSkillDirs: () => extraSkillDirsOf(current),
    })

    lifetime.own(dshTools.dispose)

    // Synchronize automatic & manual context compaction with Doubao CLI:
    // align proactive thresholds to Doubao's `memory_profile`, sync DSH on
    // upstream CLI auto-compaction, and reset the warm ACP section via `/compact`
    // right as DSH commits a compaction checkpoint.
    const compactionSync = attachDoubaoCompactionSync(ctx, {
      shim,
      cli,
      modelsProvider: liveCliModels,
      signal: lifetime.signal,
    })

    lifetime.own(compactionSync.dispose)

    // The shim's port is ephemeral and resolved per model read, so the first
    // snapshot after startup already points at the live port.
    invalidate()

    // A stale disk snapshot can populate the picker immediately while the CLI refreshes.
    void refreshCliModels().then(() => {
      notifyAdapters()
    }).catch(() => {})

    // Only discovery is filtered. Existing chats can still route to unticked CLI ids.
    try {
      lifetime.own(ctx.llm.registerModelDiscovery(settingsNs, async (request) => {
        if (lifetime.disposed) return []
        if (request.provider !== undefined && request.provider !== DOUBAO_PROVIDER) return []
        const catalog = await refreshCliModels()
        if (lifetime.disposed) return []
        return enabledModelsOf(effectiveIds(current), catalog).map(model => ({
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow ?? DOUBAO_CONTEXT_WINDOW,
          maxTokens: DOUBAO_MAX_TOKENS,
          inputModalities: ['text' as const, 'image' as const],
        }))
      }))
    } catch (error: unknown) {
      // Discovery is optional: the provider still streams without it.
      ctx.logger.error('dsh-connect-doubao: model discovery registration failed', error)
    }

    // Both optional services can mount well after apply(), or be replaced.
    const presentationOwner = (ctx as unknown as { fiber?: unknown }).fiber
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (settingsCtx: never) => {
          if (lifetime.disposed) return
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
            if (lifetime.disposed) return
            presentationDiag.effectRan = true
            const dispose = settings.configure({ auto: false }, presentationOwner)
            presentationDiag.configureRan = true
            return lifetime.own(dispose)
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
          if (lifetime.disposed) return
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

    // CLI identity owns remote threads and warm workers. The separate web
    // account owns check-in state and quota. Never erase the user's ledger.
    lifetime.own(watchWebAccount(() => {
      if (lifetime.disposed) return
      ++webAccountVersion
      autoCheckin.resetAccount()
    }))
    const resetCliAccount = () => {
      if (lifetime.disposed) return
      shim.resetSessions()
      tasks.dispose()
      cli.dispose()
      stats.reset()
      invalidateCliSkillsCache()
      dshTools.sync()
      notifyAdapters()
    }
    const maybeAutoStartCliService = (): void => {
      if (lifetime.disposed) return
      if (process.env.DSH_DOUBAO_DISABLE_AUTO_SERVICE === '1') return
      if (!autoStartCliServiceOf(current) || isCliLoginPending()) return
      void ensureCliServiceRunning({ signal: lifetime.signal }).then(result => {
        if (lifetime.disposed) return
        if (result.attemptedStart && !result.running) {
          ctx.logger.warn?.(`dsh-connect-doubao: 自动启动 CLI 共享后台服务未成功（${result.summary}）`)
        }
      }).catch(() => {
        /* Best-effort startup warm-up: never break plugin activation or leak rejections. */
      })
    }
    lifetime.own(watchCliLogin({
      onLoginStart: () => { cloudSync.invalidate(); cli.dispose() },
      onRelogin: resetCliAccount,
      onSignedIn: () => {
        resetCliAccount()
        void refreshCliModels({ force: true }).then(notifyAdapters).catch(() => {})
        maybeAutoStartCliService()
      },
    }))
    const onSettingsChanged = (): void => {
      if (lifetime.disposed) return
      const previous = profileDirOf(current)
      const previousAutoService = autoStartCliServiceOf(current)
      current = readSettings()
      if (!syncDeleteCloudSessionsOf(current)) cloudSync.invalidate()
      if (profileDirOf(current) !== previous) profile.update(profileDirOf(current))
      if (!previousAutoService && autoStartCliServiceOf(current)) maybeAutoStartCliService()
      // Directory order is part of the skill cache key. Unrelated settings
      // changes must not detach an in-flight list from its tool subscriber.
      dshTools.sync()
      setEnabledModelIds(effectiveIds(current))
      notifyAdapters()
    }
    const off = ctx.on('loader/volatile-update', onSettingsChanged)
    if (typeof off === 'function') lifetime.own(() => off())

    // Start the shared Doubao CLI daemon in the background by default so the
    // first chat turn skips the 3-12s service + MCP cold-start penalty.
    maybeAutoStartCliService()

    // A failed mount is local to this webServer, not a provider failure.
    ctx.inject(['webServer'], child => {
      const web = child as RouteContextLike & { effect?: (init: () => () => void) => void }
      try {
        lifetime.mount(web, routes => {
          routes.own(registerDoubaoQuotaRoute(web))
          routes.own(registerDoubaoCatalogRoute(web, {
            modelsProvider: liveCliModels,
            refreshModels: () => !isCliLoginPending() && refreshCliCatalogForSettings(),
            onRefreshed: notifyAdapters,
          }))
          routes.own(registerDoubaoSaveRoute(web, {
            modelsProvider: () => isCliLoginPending() ? [] : settledCliModels(),
            write: (field, value) => { writeStoredSetting(field, value) },
            // Keep enabledModelIds itself a disk-only readback for save verification.
            read: () => {
              const stored = readPreferences()
              // Some hosts render the card without a settings scope. Never show
              // deletion as off there while the Loader has explicitly enabled it.
              if (stored.syncDeleteCloudSessions === undefined && syncDeleteCloudSessionsOf(loaderSettings(config))) {
                stored.syncDeleteCloudSessions = true
              }
              return stored.enabledModelIds === undefined && current.enabledModelIds.length > 0
                ? { ...stored, effectiveEnabledModelIds: current.enabledModelIds }
                : stored
            },
            diagnostics: () => ({ ...presentationDiag, pluginName: name }),
            onApplied: onSettingsChanged,
          }))
          routes.own(registerDoubaoAuthRoute(web, { signal: lifetime.signal }))
          routes.own(registerDoubaoCliRoute(web, { signal: lifetime.signal }))
          routes.own(registerDoubaoStatsRoute(web, { read: shim.stats, reset: shim.resetStats }))
          routes.own(registerDoubaoCheckinRoute(web, {
            accountVersion: () => webAccountVersion,
            autoStatus: () => ({ enabled: autoCheckinOf(current), ...autoCheckin.state() }),
            onManualSigned: autoCheckin.markSigned,
            onManualClientRequired: autoCheckin.markClientRequired,
          }))
          routes.own(registerDoubaoPointsUsageRoute(web, {
            read: () => getPointsUsageLedger().view(),
            reset: () => { getPointsUsageLedger().clear() },
          }))
          routes.own(registerDoubaoAcpPoolRoute(web, cli))
          const extraSkillDirs = () => extraSkillDirsOf(current)
          routes.own(registerDoubaoSkillsRoute(web, { extraSkillDirs }))
          routes.own(registerDoubaoTasksRoute(web, { tracker: tasks, extraSkillDirs }))
          routes.own(registerDoubaoCloudSessionsRoute(web, {
            tracker: tasks, remove: id => cloudSync.removeManually(id),
          }))
          routes.own(registerDoubaoSystemRoute(web, { readPool: cli.read, signal: routes.signal }))
        })
      } catch (error: unknown) {
        ctx.logger.error('dsh-connect-doubao: web route registration failed', error)
      }
    })
  } catch (error: unknown) {
    lifetime.dispose()
    ctx.logger.error('dsh-connect-doubao: provider registration failed', error)
  }
}

// Cordis unwraps a default export before it looks for the configuration schema.
export default { name, inject, Config, apply }
