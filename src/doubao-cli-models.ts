/** CLI model discovery, local metadata, and effort selection share one catalog snapshot. */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import {
  DOUBAO_IMAGE_MODEL_ID,
  FALLBACK_CLI_MODELS,
  cliCatalogFromRaw,
  type DoubaoModelInfo,
  type DoubaoModelRate,
  type RawCliModel,
} from './doubao-catalog.ts'
import { cliWorkdir, ensureWorkspaceAgentsNote, execCliJson } from './doubao-cli-process.ts'

/** CLI `--effort` rungs in weakest → strongest order. */
export const CLI_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type CliEffort = (typeof CLI_EFFORT_ORDER)[number]

/** How long an in-memory CLI model catalog snapshot stays fresh. */
export const CLI_MODEL_TTL_MS = 10 * 60 * 1000

/** Legacy `model_item_key` → CLI model id mapping for saved sessions. */
const LEGACY_MODEL_MAP: Readonly<Record<string, string>> = {
  '0': 'seed-lite-7b',
  '3': '4',
  '5': 'seed-2-2-preview',
}

/** Per-model upstream metadata from menu cache (`total_window_size` + `memory_profile` + `tag_list` rate). */
let upstreamMenuMemo: {
  at: number
  windowMap: Record<string, number>
  rateMap: Record<string, DoubaoModelRate>
  memoryProfileMap: Record<string, string>
} | undefined

/**
 * Extract the billing multiplier tag from a model menu's `tag_list`.
 *
 * Real examples measured in upstream `menuConfV2`:
 *   `[{"text":"0.65x"}]`                 -> { text: "0.65x", kind: "ratio" }
 *   `[{"text":"0.76X"}]`                 -> { text: "0.76x", kind: "ratio" }
 *   `[{"text":"限时优惠 0.05x"}]`         -> { text: "限时优惠 0.05x", kind: "promo" }
 *   `[{"text":"新上线 0.08x"}]`           -> { text: "新上线 0.08x", kind: "promo" }
 *   `[{"text":"1214 更新 0.01x"}]`        -> { text: "1214 更新 0.01x", kind: "promo" }
 *   `[{"text":"小额免费"}]` / no tag_list -> undefined (not a numeric multiplier)
 */
export function rateFromTagList(tagList: unknown): DoubaoModelRate | undefined {
  if (!Array.isArray(tagList)) return undefined
  for (const item of tagList) {
    if (item === null || typeof item !== 'object') continue
    const rawText = (item as { text?: unknown }).text
    if (typeof rawText !== 'string') continue
    const text = rawText.trim()
    const match = /\d+(?:\.\d+)?\s*[xX]/.exec(text)
    if (!match) continue
    const ratioClean = match[0].replace(/\s+/g, '').replace(/X$/, 'x')
    if (text === match[0] || text === ratioClean) return { text: ratioClean, kind: 'ratio' }
    // Has surrounding campaign/status wording — keep verbatim label as promo tag.
    return { text, kind: 'promo' }
  }
  return undefined
}

function readUpstreamMenuMeta(): {
  windowMap: Record<string, number>
  rateMap: Record<string, DoubaoModelRate>
  memoryProfileMap: Record<string, string>
} {
  if (upstreamMenuMemo !== undefined && Date.now() - upstreamMenuMemo.at < 60_000) {
    return {
      windowMap: upstreamMenuMemo.windowMap,
      rateMap: upstreamMenuMemo.rateMap,
      memoryProfileMap: upstreamMenuMemo.memoryProfileMap,
    }
  }
  const windowMap: Record<string, number> = {}
  const rateMap: Record<string, DoubaoModelRate> = {}
  const memoryProfileMap: Record<string, string> = {}
  type MenuItem = { model_item_key?: unknown; model_extra_params?: unknown; tag_list?: unknown }
  const readItem = (item: MenuItem): void => {
    const key = typeof item?.model_item_key === 'string' ? item.model_item_key : ''
    if (!key) return
    try {
      const extra = typeof item.model_extra_params === 'string'
        ? JSON.parse(item.model_extra_params) as Record<string, unknown>
        : (item.model_extra_params as Record<string, unknown> | undefined)
      const tws = Number(extra?.['total_window_size'])
      if (Number.isFinite(tws) && tws >= 32_000 && tws <= 2_000_000) windowMap[key] = tws
      const mp = extra?.['memory_profile']
      if (typeof mp === 'string' && mp.trim() !== '') memoryProfileMap[key] = mp.trim()
    } catch { /* ignore malformed entry */ }
    const rate = rateFromTagList(item.tag_list)
    if (rate !== undefined) rateMap[key] = rate
  }
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const candidates = [
      join(localAppData, 'DoubaoWork', 'User Data', 'Default', 'Preferences'),
      join(localAppData, 'Doubao', 'User Data', 'Default', 'Preferences'),
    ]
    for (const prefFile of candidates) {
      if (!existsSync(prefFile)) continue
      try {
        const prefs = JSON.parse(readFileSync(prefFile, 'utf8')) as {
          saman?: { local_storage_for_web?: Record<string, unknown> }
        }
        const rawCache = prefs.saman?.local_storage_for_web?.['frontend-request-cache']
        if (typeof rawCache !== 'string') continue
        const cache = JSON.parse(rawCache) as Record<string, { data?: { modeSelectData?: { menuConfV2?: unknown } } }>
        for (const cacheKey of Object.keys(cache)) {
          if (!cacheKey.includes('BriefListRequestCache')) continue
          const mc = cache[cacheKey]?.data?.modeSelectData?.menuConfV2 as {
            model_list?: { item_list?: MenuItem[] }
            mode_list?: { item_list?: Array<{ model_list?: { item_list?: MenuItem[] } }> }
          } | undefined
          for (const item of mc?.model_list?.item_list ?? []) readItem(item)
          for (const mode of mc?.mode_list?.item_list ?? []) {
            for (const item of mode?.model_list?.item_list ?? []) readItem(item)
          }
        }
        if (Object.keys(windowMap).length > 0 || Object.keys(rateMap).length > 0 || Object.keys(memoryProfileMap).length > 0) break
      } catch { /* next candidate */ }
    }
  }
  upstreamMenuMemo = { at: Date.now(), windowMap, rateMap, memoryProfileMap }
  return { windowMap, rateMap, memoryProfileMap }
}

/**
 * Read upstream `total_window_size` per model from local `menuConfV2` preference
 * cache (plain local JSON file read — no client process needed). These values
 * come from Doubao's own `brief_list` menu push (`256000` for Doubao-family, and
 * `300000` for `person-*` models).
 */
export function readUpstreamWindowMap(): Record<string, number> {
  return readUpstreamMenuMeta().windowMap
}

/** Read per-model rate tags (`tag_list`) from the local `menuConfV2` cache (60s memo). */
export function readUpstreamRateMap(): Record<string, DoubaoModelRate> {
  return readUpstreamMenuMeta().rateMap
}

/** Read per-model `memory_profile` (e.g. `300k_230`, `256k`) from the local `menuConfV2` cache (60s memo). */
export function readUpstreamMemoryProfileMap(): Record<string, string> {
  return readUpstreamMenuMeta().memoryProfileMap
}

/** Overlay current upstream `rate` and `memoryProfile` metadata onto catalog models (same ref when unchanged). */
function hydrateModelMenuMeta(
  models: DoubaoModelInfo[],
  rateMap: Record<string, DoubaoModelRate>,
  memoryProfileMap: Record<string, string>,
): DoubaoModelInfo[] {
  let changed = false
  const next = models.map((m) => {
    const r = rateMap[m.id]
    const mp = m.id === DOUBAO_IMAGE_MODEL_ID ? undefined : memoryProfileMap[m.id]
    const prevKey = `${m.rate === undefined ? '' : `${m.rate.kind}:${m.rate.text}`}|${m.memoryProfile ?? ''}`
    const nextKey = `${r === undefined ? '' : `${r.kind}:${r.text}`}|${mp ?? ''}`
    if (prevKey === nextKey) return m
    changed = true
    const { rate: _dropRate, memoryProfile: _dropMp, ...rest } = m
    return {
      ...rest,
      ...(r !== undefined ? { rate: r } : {}),
      ...(mp !== undefined && mp !== '' ? { memoryProfile: mp } : {}),
    }
  })
  return changed ? next : models
}

/** Enrich CLI rows without giving the local desktop menu a vote on membership. */
export function toCliModelInfoList(
  rawModels: readonly RawCliModel[],
  windowMap?: Record<string, number>,
  rateMap?: Record<string, DoubaoModelRate>,
  memoryProfileMap?: Record<string, string>,
) {
  const needsMeta = windowMap === undefined || rateMap === undefined || memoryProfileMap === undefined
  const meta = needsMeta ? readUpstreamMenuMeta() : undefined
  // When callers pass explicit windowMap AND rateMap (unit tests), do not leak local desktop profiles.
  const effectiveMemoryProfiles = memoryProfileMap
    ?? (windowMap !== undefined && rateMap !== undefined ? {} : (meta?.memoryProfileMap ?? {}))
  return cliCatalogFromRaw(
    rawModels,
    windowMap ?? meta?.windowMap ?? {},
    rateMap ?? meta?.rateMap ?? {},
    effectiveMemoryProfiles,
  )
}

function catalogCachePath(): string {
  return dshHomePath('doubao-cli-models.json')
}

interface CatalogRefresh {
  controller: AbortController
  refreshed: Promise<boolean>
  models?: Promise<DoubaoModelInfo[]>
}

let catalogMemo: { at: number; verified: boolean; models: DoubaoModelInfo[]; effortsMap: Record<string, string[]> } | undefined
let lastCatalogAttempt = -Infinity
let inFlightCatalog: CatalogRefresh | undefined
let ignoreDiskCache = false

function rememberCatalog(models: DoubaoModelInfo[], effortsMap: Record<string, string[]>, source: 'cli' | 'disk', at: number): DoubaoModelInfo[] {
  catalogMemo = { at, models, effortsMap, verified: source === 'cli' }
  if (source === 'cli') {
    try {
      const serializable = models
        .filter((m) => m.id !== DOUBAO_IMAGE_MODEL_ID)
        .map((m) => ({
          id: m.id,
          name: m.name,
          efforts: effortsMap[m.id] ?? [],
          ...(m.isDefault ? { is_default: true } : {}),
        }))
      mkdirSync(dirname(catalogCachePath()), { recursive: true })
      writeFileSync(catalogCachePath(), JSON.stringify({ at, models: serializable }), 'utf8')
      ignoreDiskCache = false
    } catch {
      // Disk cache is a convenience, never a requirement.
    }
  }
  return models
}

/** Synchronous current CLI catalog (memory → disk cache → static fallback). */
export function liveCliModels(now = Date.now()): DoubaoModelInfo[] {
  if (catalogMemo !== undefined) {
    const meta = readUpstreamMenuMeta()
    catalogMemo = { ...catalogMemo, models: hydrateModelMenuMeta(catalogMemo.models, meta.rateMap, meta.memoryProfileMap) }
    return catalogMemo.models
  }
  try {
    const file = catalogCachePath()
    if (!ignoreDiskCache && existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { at?: number; models?: RawCliModel[] }
      if (Array.isArray(parsed.models) && parsed.models.length > 0) {
        const built = toCliModelInfoList(parsed.models)
        // Loading a stale snapshot from disk must not buy another full TTL.
        const at = typeof parsed.at === 'number' && parsed.at <= now ? parsed.at : -Infinity
        if (built.models.length > 1) return rememberCatalog(built.models, built.effortsMap, 'disk', at)
      }
    }
  } catch {
    // Fall through to static fallback.
  }
  const built = toCliModelInfoList(FALLBACK_CLI_MODELS)
  // A fallback is usable immediately, but must not suppress the first CLI refresh.
  catalogMemo = { at: -Infinity, verified: false, ...built }
  return built.models
}

/** Only a recent successful CLI read can authorize a persisted filter. */
export function settledCliModels(): readonly DoubaoModelInfo[] {
  if (inFlightCatalog || !catalogMemo?.verified || Date.now() - catalogMemo.at >= CLI_MODEL_TTL_MS) return []
  return catalogMemo.models
}

/** Stop competing CLI work before a scan, preserving the last display snapshot. */
export function cancelCatalogRefresh(): void {
  const pending = inFlightCatalog
  inFlightCatalog = undefined
  lastCatalogAttempt = -Infinity
  pending?.controller.abort()
}

/** Discard pending results too: an old account's refresh must not repopulate the cache. */
export function invalidateCliCatalog(accountChanged = false): void {
  if (accountChanged) {
    // A freshly discovered catalog must not inherit the old 60s menu overlay.
    upstreamMenuMemo = undefined
    // Even a read-only old cache must never be used for the next account.
    ignoreDiskCache = true
    try { unlinkSync(catalogCachePath()) } catch { /* no writable cache */ }
  }
  catalogMemo = undefined
  cancelCatalogRefresh()
}

/** Extract the JSON object from CLI stdout (skips npm launcher preambles). */
function parseJsonFromStdout(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.replace(/^﻿/, '').trim()
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(s)
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
  const direct = tryParse(trimmed)
  if (direct) return direct
  // Line-delimited or preamble-then-JSON output.
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    const t = line.trim()
    if (t.startsWith('{')) {
      const obj = tryParse(t)
      if (obj) return obj
    }
  }
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) return tryParse(trimmed.slice(first, last + 1))
  return undefined
}

/** Fetch the live model catalog from `doubao model list --json` and memoise it. */
export function refreshCliModels(options: { force?: boolean; now?: number } = {}): Promise<DoubaoModelInfo[]> {
  const now = options.now ?? Date.now()
  if (!inFlightCatalog && !options.force && catalogMemo !== undefined &&
    (now - lastCatalogAttempt < 30_000 || (catalogMemo.verified && now - catalogMemo.at < CLI_MODEL_TTL_MS))) {
    return Promise.resolve(liveCliModels(now))
  }
  const request = requestCatalog(now)
  request.models ??= request.refreshed.then(() => liveCliModels())
  return request.models
}

/** Manual refresh must report a failed CLI read, even when discovery can still use the cache. */
export function refreshCliCatalogForSettings(): Promise<boolean> {
  return requestCatalog(Date.now()).refreshed
}

function requestCatalog(now: number): CatalogRefresh {
  if (inFlightCatalog) return inFlightCatalog
  lastCatalogAttempt = now
  const controller = new AbortController()
  // Keep displaying the old list on failure, but require a successful retry
  // before any window can use it to narrow DSH discovery.
  if (catalogMemo) catalogMemo.verified = false
  const refreshed = (async (): Promise<boolean> => {
    try {
      // `model list` requires a workspace dir but never creates a conversation.
      const workdir = cliWorkdir()
      ensureWorkspaceAgentsNote(workdir)
      const { stdout } = await execCliJson(['model', 'list', '--json'], {
        cwd: workdir, timeoutMs: 45_000, signal: controller.signal,
      })
      if (controller.signal.aborted) return false
      const parsed = parseJsonFromStdout(stdout)
      if (parsed?.ok === false) return false
      const result = parsed?.['result'] as { models?: RawCliModel[] } | undefined
      const raw = Array.isArray(result?.models) ? result.models : []
      if (raw.length === 0) return false
      const built = toCliModelInfoList(raw)
      if (built.models.length <= 1) return false
      rememberCatalog(built.models, built.effortsMap, 'cli', now)
      return true
    } catch {
      return false
    }
  })()
  const request = { controller, refreshed }
  inFlightCatalog = request
  void refreshed.then(() => {
    if (inFlightCatalog === request) inFlightCatalog = undefined
  })
  return request
}

/** Resolve a picker model id to the model id the CLI expects. */
export function resolveCliModelId(modelKey: string | undefined): string | undefined {
  if (modelKey === undefined || modelKey === '' || modelKey === DOUBAO_IMAGE_MODEL_ID) return undefined
  const legacy = Object.hasOwn(LEGACY_MODEL_MAP, modelKey) ? LEGACY_MODEL_MAP[modelKey] : undefined
  if (legacy !== undefined && !Object.hasOwn(catalogMemo?.effortsMap ?? {}, modelKey)) return legacy
  return modelKey
}

/** Clamp a desired CLI effort to one a model actually declares (pure). */
export function clampCliEffort(want: CliEffort, declared: readonly string[] | undefined): CliEffort {
  if (declared === undefined || declared.length === 0 || declared.includes(want)) return want
  const order = CLI_EFFORT_ORDER as readonly string[]
  const wantIdx = order.indexOf(want)
  let best: string = declared[0]!
  let bestDist = Infinity
  for (const candidate of declared) {
    const idx = order.indexOf(candidate)
    if (idx < 0) continue
    const dist = Math.abs(idx - wantIdx) * 10 - (idx > wantIdx ? 1 : 0)
    if (dist < bestDist) {
      bestDist = dist
      best = candidate
    }
  }
  return (order.includes(best) ? best : want) as CliEffort
}

/** Translate the plugin reasoning level to a supported CLI effort. */
export function resolveCliEffort(modelId: string | undefined, reasoningLevel: string | undefined): CliEffort | undefined {
  const mapped: Record<string, CliEffort> = {
    low: 'low',
    mid: 'medium',
    medium: 'medium',
    none: 'none',
    minimal: 'minimal',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  }
  const want = reasoningLevel !== undefined && Object.hasOwn(mapped, reasoningLevel) ? mapped[reasoningLevel] : undefined
  if (want === undefined) return undefined
  const selected = modelId ?? catalogMemo?.models.find(model => model.isDefault)?.id
  const declared = selected !== undefined ? catalogMemo?.effortsMap[selected] : undefined
  return clampCliEffort(want, declared)
}
