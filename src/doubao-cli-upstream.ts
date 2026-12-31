/**
 * Official Doubao CLI upstream for the plugin.
 *
 * Replaces BOTH legacy model-serving transports (`/chat/completion` HTTP direct
 * with fingerprint alignment, and CDP `browser-relay` through an open page):
 * every text turn, image turn and model catalog read now goes through the
 * official `@bytedance/doubao-cli` native binary (`doubao`), which carries its
 * own client signing and session.
 *
 * What stays outside this module: the quota card and daily check-in, which read
 * Doubao's account endpoints over plain Cookie HTTP (no desktop client, no CDP,
 * no `/chat/completion`) and therefore keep their own `doubao-auth.ts` cookie jar.
 *
 * Measured against `@bytedance/doubao-cli` 2.42.1 on Windows x64 (2026-12-29):
 *   - `doubao model list --json` lists ~20 models and per-model `efforts`
 *     (`low|medium|high|xhigh|max`); passing an effort a model does not declare
 *     fails with exit 2 `invalid_arguments`, so we clamp to declared efforts.
 *   - `-p -` reads UTF-8 prompt from stdin (`stdio: 'pipe'` works on Windows),
 *     native flags must precede `-p`, `--output-format stream-json` emits NDJSON:
 *     `system/init` → `stream_event` (`content_block_delta.text_delta`) →
 *     `assistant` → `result` (`result.result.content`, `session_id`, `log_id`).
 *   - `--resume <numeric session_id>` continues the same cloud thread.
 *     A deleted/expired thread fails with `712017001` / 数据不存在 (exit 1);
 *     `fallbackPrompt` lets us restart a fresh thread with the full transcript.
 *   - Image generation works without any local skill by explicitly asking for
 *     Doubao's own Seedream (`imageViaCli` prompt wrapper) and returns an
 *     `https://aka.doubaocdn.com/s/...` short link that 302s to the PNG bytes.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dshHomePath } from './dsh-home.ts'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_IMAGE_MODEL_NAME,
  DOUBAO_PERSON_MODEL_WINDOW,
  type DoubaoModelInfo,
  type DoubaoModelRate,
  type DoubaoReasoningOption,
} from './doubao-catalog.ts'
import {
  DoubaoUpstreamError,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from './doubao-types.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'
import { ACP_POOL_MAX_SESSIONS, ACP_SESSION_IDLE_TTL_MS, DoubaoAcpPool, type AcpChatCallOptions, type AcpPoolStatusView } from './doubao-acp-pool.ts'

/** CLI `--effort` rungs in weakest → strongest order. */
export const CLI_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type CliEffort = (typeof CLI_EFFORT_ORDER)[number]

/** Default idle timeout for one CLI chat turn (30 min; overridable via DSH_DOUBAO_IDLE_TIMEOUT_MS, 0 = unlimited). */
export const CLI_CHAT_TIMEOUT_MS = 1_800_000
/** Optional hard wall-clock ceiling per turn (`0` = unlimited; idle timeout & AbortSignal still apply). */
export const CLI_CHAT_MAX_TURN_MS = 0

/** Resolve the idle timeout in ms (`0` = unlimited; positive = idle budget). */
export function resolveTurnIdleTimeoutMs(fallbackMs: number = CLI_CHAT_TIMEOUT_MS): number {
  const raw = process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw.trim())
    if (Number.isFinite(n) && n >= 0) return Math.round(n)
  }
  return fallbackMs
}
/** Image turns include cloud rendering + link assembly (measured ~40–44s). */
export const CLI_IMAGE_TIMEOUT_MS = 240_000

/** How long an in-memory CLI model catalog snapshot stays fresh. */
export const CLI_MODEL_TTL_MS = 10 * 60 * 1000

/** Legacy `model_item_key` → CLI model id mapping for saved sessions. */
const LEGACY_MODEL_MAP: Readonly<Record<string, string>> = {
  '0': 'seed-lite-7b',
  '3': '4',
  '5': 'seed-2-2-preview',
}

/** Minimal static fallback used only before any CLI catalog fetch/cache exists. */
export const FALLBACK_CLI_MODELS: ReadonlyArray<{ id: string; name: string; efforts: string[] }> = [
  { id: '9', name: 'Auto', efforts: ['low', 'medium', 'high'] },
  { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: ['low', 'medium', 'high'] },
  { id: '4', name: 'Doubao 2.1 Turbo', efforts: ['low', 'medium', 'high'] },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', efforts: ['low', 'medium', 'high'] },
  { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
]

export function resolveCliBinary(): string {
  const override = process.env.DSH_DOUBAO_CLI_BIN ?? process.env.DOUBAO_CLI_BIN
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const native = join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
    if (existsSync(native)) return native
  } else if (process.platform === 'darwin') {
    const native = join(homedir(), 'Library', 'Application Support', 'doubao_cli', 'app', 'current', 'doubao')
    if (existsSync(native)) return native
  } else {
    const native = join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'doubao_cli', 'app', 'current', 'doubao')
    if (existsSync(native)) return native
  }
  return 'doubao'
}

export function cliWorkdir(): string {
  const dir = process.env.DSH_DOUBAO_CLI_CWD?.trim() || dshHomePath('doubao-cli-workspace')
  mkdirSync(dir, { recursive: true })
  return resolve(dir)
}

function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' }
}

const WORKSPACE_AGENTS_NOTE = [
  '# 外部调用隔离目录',
  '',
  '本目录由外部程序（DeepSeek Harness 插件）以非交互方式使用，不是用户的项目工作区。',
  '- 普通对话与推理请求请直接输出文字回答，不要在本目录创建或修改文件，也不要运行本地 Bash/PowerShell 命令。',
  '- 图片附件例外：当提示词中给出本目录 `uploads` 下的图片文件路径时，那些是用户上传的图片附件，请直接使用 `Read` 工具读取这些图片文件查看画面内容并回答，这是允许且预期的操作，不要拒绝读取。',
  '- 只有当调用方在提示词中给出 ```doubao-tool 工具契约时，才严格按该契约输出围栏（那些工具由外部执行器运行）。',
  '- 图像生成请求属于云端生图技能，正常生成图片并在回复中给出图片链接即可，无需在本地落盘。',
  '',
].join('\n')

/**
 * Ensure the isolated workspace does not invite CLI into editing local files,
 * while explicitly allowing `Read` on staged user image attachments. Existing
 * copies from older releases are refreshed in place so upgrades take effect.
 */
function ensureWorkspaceAgentsNote(workdir: string): void {
  try {
    const file = join(workdir, 'AGENTS.md')
    if (existsSync(file) && readFileSync(file, 'utf8') === WORKSPACE_AGENTS_NOTE) return
    writeFileSync(file, WORKSPACE_AGENTS_NOTE, 'utf8')
  } catch {
    // Best effort — prompt-level constraints still apply when unwritable.
  }
}

/* ------------------------------------------------------------------ *
 * Spawn / exec seams (unit tests inject fakes here — never spawn real CLI)
 * ------------------------------------------------------------------ */

type SpawnFn = typeof spawn
type ExecFileFn = typeof execFile

let spawnImpl: SpawnFn = spawn
let execFileImpl: ExecFileFn = execFile

/** @internal Test seam — pass `undefined` to restore real child_process functions. */
export function __setCliProcessImplForTests(
  next: { spawn?: SpawnFn; execFile?: ExecFileFn } | undefined,
): void {
  disposeDefaultAcpPool()
  // Scripted `-p` fakes in existing unit tests exercise the `-p` transport directly;
  // ACP pool has its own unit tests (`tests/acp-pool.test.ts`) with a fake ACP server.
  useAcpByDefault = next === undefined
  if (next === undefined) {
    spawnImpl = spawn
    execFileImpl = execFile
    return
  }
  if (next.spawn !== undefined) spawnImpl = next.spawn
  if (next.execFile !== undefined) execFileImpl = next.execFile
}

/** Run a CLI command that prints a single JSON document to stdout. */
export function execCliJson(
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFileImpl(resolveCliBinary(), [...args], {
      cwd: options.cwd ?? cliWorkdir(),
      env: cliEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: options.timeoutMs ?? 45_000,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
      const err = typeof stderr === 'string' ? stderr : String(stderr ?? '')
      if (error) {
        const wrapped = new Error(cleanStderr(err) || String(error.message || 'CLI command failed')) as Error & { stdout?: string; stderr?: string; code?: unknown }
        wrapped.stdout = out
        wrapped.stderr = err
        wrapped.code = (error as { code?: unknown }).code
        rejectPromise(wrapped)
        return
      }
      resolvePromise({ stdout: out, stderr: err })
    })
  })
}

function cleanStderr(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.includes('[cli-chat]'))
    .join(' | ')
    .slice(0, 600)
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

/* ------------------------------------------------------------------ *
 * Model catalog from `doubao model list --json`
 * ------------------------------------------------------------------ */

export interface RawCliModel {
  id?: unknown
  name?: unknown
  efforts?: unknown
  default_effort?: unknown
  is_default?: unknown
}

const EFFORT_OPTION_MAP: Readonly<Record<string, { level: number; name: string }>> = {
  minimal: { level: 2, name: '极低' },
  low: { level: 3, name: '低' },
  medium: { level: 4, name: '中' },
  high: { level: 5, name: '高' },
  xhigh: { level: 6, name: '极高' },
  max: { level: 7, name: '最高' },
}

/** Declared CLI effort strings per model id, used to clamp unsupported rungs. */
let effortsByModelId: Record<string, string[]> = {}

function reasoningOptionsForEfforts(efforts: readonly string[]): DoubaoReasoningOption[] {
  const out: DoubaoReasoningOption[] = []
  const seenLevels = new Set<number>()
  for (const e of efforts) {
    const mapped = EFFORT_OPTION_MAP[e]
    if (!mapped || seenLevels.has(mapped.level)) continue
    seenLevels.add(mapped.level)
    out.push({ level: mapped.level, name: mapped.name })
  }
  return out
}

/** Per-model upstream metadata from menu cache (`total_window_size` + `tag_list` rate). */
let upstreamMenuMemo: { at: number; windowMap: Record<string, number>; rateMap: Record<string, DoubaoModelRate> } | undefined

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

function readUpstreamMenuMeta(): { windowMap: Record<string, number>; rateMap: Record<string, DoubaoModelRate> } {
  if (upstreamMenuMemo !== undefined && Date.now() - upstreamMenuMemo.at < 60_000) {
    return { windowMap: upstreamMenuMemo.windowMap, rateMap: upstreamMenuMemo.rateMap }
  }
  const windowMap: Record<string, number> = {}
  const rateMap: Record<string, DoubaoModelRate> = {}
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
        if (Object.keys(windowMap).length > 0 || Object.keys(rateMap).length > 0) break
      } catch { /* next candidate */ }
    }
  }
  upstreamMenuMemo = { at: Date.now(), windowMap, rateMap }
  return { windowMap, rateMap }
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

/** Overlay current upstream `rate` tags onto catalog models (returns same ref when unchanged). */
function hydrateModelRates(models: DoubaoModelInfo[], rateMap: Record<string, DoubaoModelRate>): DoubaoModelInfo[] {
  let changed = false
  const next = models.map((m) => {
    const r = rateMap[m.id]
    const prevKey = m.rate === undefined ? undefined : `${m.rate.kind}:${m.rate.text}`
    const nextKey = r === undefined ? undefined : `${r.kind}:${r.text}`
    if (prevKey === nextKey) return m
    changed = true
    const { rate: _drop, ...rest } = m
    return r !== undefined ? { ...rest, rate: r } : rest
  })
  return changed ? next : models
}

/** Resolve per-model upstream context window (`total_window_size`) with rule fallback. */
export function contextWindowForCliModel(id: string, windowMap?: Record<string, number>): number {
  const fromMenu = windowMap?.[id]
  if (typeof fromMenu === 'number' && Number.isFinite(fromMenu) && fromMenu >= 32_000 && fromMenu <= 2_000_000) {
    return fromMenu
  }
  if (id === DOUBAO_IMAGE_MODEL_ID) return DOUBAO_CONTEXT_WINDOW
  if (id.startsWith('person-')) return DOUBAO_PERSON_MODEL_WINDOW
  return DOUBAO_CONTEXT_WINDOW
}

/** Convert raw CLI model list records into plugin `DoubaoModelInfo` entries. */
export function toCliModelInfoList(
  rawModels: readonly RawCliModel[],
  windowMap: Record<string, number> = readUpstreamWindowMap(),
  rateMap: Record<string, DoubaoModelRate> = readUpstreamRateMap(),
): {
  models: DoubaoModelInfo[]
  effortsMap: Record<string, string[]>
} {
  const effortsMap: Record<string, string[]> = {}
  const out: DoubaoModelInfo[] = []
  const seen = new Set<string>()
  for (const raw of rawModels) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '' || id === DOUBAO_IMAGE_MODEL_ID || seen.has(id)) continue
    const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id
    const efforts = Array.isArray(raw.efforts)
      ? raw.efforts.filter((e): e is string => typeof e === 'string' && e.trim() !== '').map((e) => e.trim())
      : []
    seen.add(id)
    effortsMap[id] = efforts
    const reasoningOptions = reasoningOptionsForEfforts(efforts)
    out.push({
      id,
      name,
      reasoning: efforts.length > 0,
      ...(raw.is_default === true ? { isDefault: true } : {}),
      ...(reasoningOptions.length > 0 ? { reasoningOptions } : {}),
      contextWindow: contextWindowForCliModel(id, windowMap),
      ...(rateMap[id] !== undefined ? { rate: rateMap[id] } : {}),
    })
  }
  // Explicit Seedream alias for users who want a dedicated image model entry.
  out.push({ id: DOUBAO_IMAGE_MODEL_ID, name: DOUBAO_IMAGE_MODEL_NAME, reasoning: false, contextWindow: contextWindowForCliModel(DOUBAO_IMAGE_MODEL_ID, windowMap) })
  return { models: out, effortsMap }
}

function catalogCachePath(): string {
  return dshHomePath('doubao-cli-models.json')
}

let catalogMemo: { at: number; models: DoubaoModelInfo[] } | undefined
let lastCatalogAttempt = -Infinity
let inFlightCatalog: Promise<DoubaoModelInfo[]> | undefined

function rememberCatalog(models: DoubaoModelInfo[], effortsMap: Record<string, string[]>, persist: boolean): DoubaoModelInfo[] {
  effortsByModelId = effortsMap
  catalogMemo = { at: Date.now(), models }
  if (persist) {
    try {
      const serializable = models
        .filter((m) => m.id !== DOUBAO_IMAGE_MODEL_ID)
        .map((m) => ({
          id: m.id,
          name: m.name,
          efforts: effortsMap[m.id] ?? [],
        }))
      mkdirSync(dirname(catalogCachePath()), { recursive: true })
      writeFileSync(catalogCachePath(), JSON.stringify({ at: Date.now(), models: serializable }), 'utf8')
    } catch {
      // Disk cache is a convenience, never a requirement.
    }
  }
  return models
}

/** Synchronous current CLI catalog (memory → disk cache → static fallback). */
export function liveCliModels(now = Date.now()): DoubaoModelInfo[] {
  if (catalogMemo !== undefined) {
    catalogMemo = { ...catalogMemo, models: hydrateModelRates(catalogMemo.models, readUpstreamRateMap()) }
    return catalogMemo.models
  }
  try {
    const file = catalogCachePath()
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { models?: RawCliModel[] }
      if (Array.isArray(parsed.models) && parsed.models.length > 0) {
        const built = toCliModelInfoList(parsed.models)
        return rememberCatalog(built.models, built.effortsMap, false)
      }
    }
  } catch {
    // Fall through to static fallback.
  }
  const built = toCliModelInfoList(FALLBACK_CLI_MODELS.map((m) => ({ ...m })))
  effortsByModelId = built.effortsMap
  return built.models
}

/** Drop in-memory model catalog and auth caches so the next read reloads fresh. */
export function invalidateCliModels(): void {
  catalogMemo = undefined
  authStatusMemo = undefined
}

/** Fetch the live model catalog from `doubao model list --json` and memoise it. */
export function refreshCliModels(options: { force?: boolean; now?: number } = {}): Promise<DoubaoModelInfo[]> {
  const now = options.now ?? Date.now()
  if (inFlightCatalog) return inFlightCatalog
  if (!options.force && catalogMemo !== undefined && now - lastCatalogAttempt < 30_000) {
    return Promise.resolve(liveCliModels(now))
  }
  if (!options.force && catalogMemo !== undefined && now - catalogMemo.at < CLI_MODEL_TTL_MS) {
    return Promise.resolve(liveCliModels(now))
  }
  lastCatalogAttempt = now
  const run = (async (): Promise<DoubaoModelInfo[]> => {
    try {
      // `model list` requires a workspace dir but never creates a conversation.
      const workdir = cliWorkdir()
      ensureWorkspaceAgentsNote(workdir)
      const { stdout } = await execCliJson(['model', 'list', '--json'], { cwd: workdir, timeoutMs: 45_000 })
      const parsed = parseJsonFromStdout(stdout)
      const result = parsed?.['result'] as { models?: RawCliModel[] } | undefined
      const raw = Array.isArray(result?.models) ? result.models : []
      if (raw.length === 0) return liveCliModels()
      const built = toCliModelInfoList(raw)
      if (built.models.length <= 1) return liveCliModels()
      return rememberCatalog(built.models, built.effortsMap, true)
    } catch {
      return liveCliModels()
    }
  })()
  inFlightCatalog = run
  void run.finally(() => {
    if (inFlightCatalog === run) inFlightCatalog = undefined
  })
  return run
}

/** Resolve a picker model id to the model id the CLI expects. */
export function resolveCliModelId(modelKey: string | undefined): string | undefined {
  if (modelKey === undefined || modelKey === '' || modelKey === DOUBAO_IMAGE_MODEL_ID) return undefined
  const legacy = LEGACY_MODEL_MAP[modelKey]
  if (legacy !== undefined) return legacy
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

/** Translate plugin reasoning level (`low|mid|high|xhigh|max`) to a supported CLI effort. */
export function resolveCliEffort(modelId: string | undefined, reasoningLevel: string | undefined): CliEffort | undefined {
  const mapped: Record<string, CliEffort> = {
    low: 'low',
    mid: 'medium',
    medium: 'medium',
    minimal: 'low',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  }
  const want = reasoningLevel === undefined ? undefined : mapped[reasoningLevel]
  if (want === undefined) return undefined
  const declared = modelId !== undefined ? effortsByModelId[modelId] : undefined
  return clampCliEffort(want, declared)
}

/* ------------------------------------------------------------------ *
 * Stream-json process execution
 * ------------------------------------------------------------------ */

export interface CliStreamTurnInput {
  prompt: string
  modelId?: string
  effort?: string
  resumeId?: string
  permissionMode?: string
  /** Additional native CLI flags placed before `-p` (e.g. `--skill-dir`, `--plan`, `--approve-plan`). */
  extraArgs?: readonly string[]
  timeoutMs?: number
  /** Optional hard wall-clock ceiling per turn (`0` or omitted = unlimited). */
  maxTurnMs?: number
  signal?: AbortSignal
  onText?: (delta: string) => void
  onActivity?: () => void
  cwd?: string
}

export interface CliStreamTurnResult {
  ok: boolean
  text: string
  sessionId?: string
  logId?: string
  exitCode: number | null
  errorText: string
  durationMs: number
  /** Non-delta events kept for image URL extraction (bounded). */
  events: unknown[]
}

/** Kill a CLI child and its Windows child tree on abort/timeout. */
export function killCliProcessTree(child: ChildProcess): void {
  try { child.kill('SIGKILL') } catch { /* already gone */ }
  if (process.platform === 'win32' && child.pid !== undefined && child.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.unref()
    } catch {
      // taskkill missing — direct kill already ran.
    }
  }
}

function abortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

/** One serialised CLI execution queue per host process: no overlapping account turns. */
let cliTurnQueue: Promise<unknown> = Promise.resolve()

export function enqueueCliTurn<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const exec = async (): Promise<T> => {
    if (signal?.aborted) throw abortError()
    return fn()
  }
  const next = cliTurnQueue.then(exec, exec)
  cliTurnQueue = next.catch(() => undefined)
  return next
}

/** Run `doubao ... -p - --output-format stream-json` and collect NDJSON events. */
export function runCliStreamTurn(input: CliStreamTurnInput): Promise<CliStreamTurnResult> {
  const bin = resolveCliBinary()
  const workdir = input.cwd ? resolve(input.cwd) : cliWorkdir()
  mkdirSync(workdir, { recursive: true })
  ensureWorkspaceAgentsNote(workdir)

  // Native options must precede `-p` (official help contract).
  const args: string[] = ['-C', workdir]
  if (input.resumeId) args.push('--resume', input.resumeId)
  if (input.modelId) args.push('--model', input.modelId)
  if (input.effort) args.push('--effort', input.effort)
  if (input.extraArgs !== undefined && input.extraArgs.length > 0) args.push(...input.extraArgs)
  args.push('--permission-mode', input.permissionMode ?? 'ask_always', '--output-format', 'stream-json', '-p', '-')

  const timeoutMs = input.timeoutMs ?? CLI_CHAT_TIMEOUT_MS
  const maxTurnMs = input.maxTurnMs ?? CLI_CHAT_MAX_TURN_MS
  const hasMaxTurnCap = Number.isFinite(maxTurnMs) && maxTurnMs > 0
  let activeToolCount = 0

  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now()
    let child: ChildProcess
    try {
      child = spawnImpl(bin, args, {
        cwd: workdir,
        env: cliEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error: unknown) {
      rejectPromise(error)
      return
    }

    let settled = false
    let buf = ''
    let stderr = ''
    let initSessionId: string | undefined
    let resultEv: { subtype?: string; is_error?: boolean; session_id?: string; log_id?: string; result?: { content?: unknown } | string; errors?: unknown[]; error?: { code?: string; message?: string } } | undefined
    const textDeltas: string[] = []
    let streamedOut = ''
    let lastAssistantText = ''
    const events: unknown[] = []

    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let maxTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (maxTimer !== undefined) clearTimeout(maxTimer)
      input.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      killCliProcessTree(child)
      finish(() => rejectPromise(abortError()))
    }

    const expire = (label: string, ms: number): void => {
      killCliProcessTree(child)
      finish(() => resolvePromise({
        ok: false,
        text: '',
        exitCode: null,
        errorText: `timeout: 豆包 CLI ${label}（${Math.round(ms / 1000)} 秒）`,
        durationMs: Date.now() - startedAt,
        events,
      }))
    }

    const resetIdleTimer = (): void => {
      if (settled) return
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      // Suspend idle timer while local tools (tests / builds) are running,
      // or when timeoutMs <= 0 (unlimited idle budget).
      if (timeoutMs <= 0 || activeToolCount > 0) return
      idleTimer = setTimeout(() => expire('长时间无新输出', timeoutMs), timeoutMs)
      idleTimer.unref?.()
    }

    resetIdleTimer()
    if (hasMaxTurnCap) {
      maxTimer = setTimeout(() => expire('单轮总时长超出上限', maxTurnMs), maxTurnMs)
      maxTimer.unref?.()
    }

    if (input.signal) {
      if (input.signal.aborted) {
        onAbort()
        return
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
    }

    const handleLine = (line: string): void => {
      const t = line.trim()
      if (!t) return
      let ev: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(t)
        if (parsed === null || typeof parsed !== 'object') return
        ev = parsed as Record<string, unknown>
      } catch {
        return // Non-JSON diagnostic line — ignore.
      }
      const type = typeof ev['type'] === 'string' ? ev['type'] : ''
      if (type === 'system') {
        const sid = ev['session_id']
        if (typeof sid === 'string' && sid !== '' && initSessionId === undefined) initSessionId = sid
        events.push(ev)
      } else if (type === 'stream_event') {
        const inner = ev['event'] as { type?: unknown; delta?: { type?: unknown; text?: unknown } } | undefined
        if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
          const piece = inner.delta.text
          textDeltas.push(piece)
          streamedOut += piece
          input.onText?.(piece)
        }
      } else if (type === 'assistant') {
        const msg = ev['message'] as { content?: unknown } | undefined
        if (Array.isArray(msg?.content)) {
          const parts: string[] = []
          for (const block of msg.content) {
            if (block && typeof block === 'object') {
              const b = block as { type?: unknown; text?: unknown }
              if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
              if (b.type === 'tool_use') activeToolCount += 1
            }
          }
          resetIdleTimer()
          if (parts.length > 0) {
            lastAssistantText = parts.join('\n')
          }
          // Keep EVERY assistant event — pure image blocks carry no text part!
          if (events.length < 800) events.push(ev)
        }
      } else if (type === 'user') {
        const msg = ev['message'] as { content?: unknown } | undefined
        if (Array.isArray(msg?.content)) {
          for (const block of msg.content) {
            if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
              activeToolCount = Math.max(0, activeToolCount - 1)
            }
          }
          resetIdleTimer()
        }
      } else if (type === 'result') {
        resultEv = ev as typeof resultEv
        if (events.length < 800) events.push(ev)
      } else {
        if (events.length < 800) events.push(ev)
      }
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      input.onActivity?.()
      resetIdleTimer()
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        handleLine(line)
        nl = buf.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
    })
    child.on('error', (err: Error) => {
      finish(() => rejectPromise(err))
    })
    child.on('close', (code: number | null) => {
      if (buf.trim() !== '') handleLine(buf)
      finish(() => {
        const ev = resultEv
        const success = ev !== undefined && ev.subtype === 'success' && ev.is_error === false && code === 0
        let finalText = ''
        if (ev !== undefined && success) {
          const content = ev.result && typeof ev.result === 'object' ? ev.result.content : ev.result
          finalText = typeof content === 'string' ? content : (lastAssistantText || textDeltas.join(''))
        } else {
          finalText = textDeltas.join('')
        }
        // Ensure streaming callers received the whole answer even if the CLI
        // delivered text only in the terminal `result` frame.
        if (input.onText && finalText !== '') {
          if (streamedOut === '') {
            input.onText(finalText)
          } else if (finalText.startsWith(streamedOut) && finalText.length > streamedOut.length) {
            input.onText(finalText.slice(streamedOut.length))
          }
        }
        const errParts: string[] = []
        if (!success) {
          for (const e of resultEv?.errors ?? []) errParts.push(typeof e === 'string' ? e : JSON.stringify(e))
          if (resultEv?.error?.code) errParts.push(resultEv.error.code)
          if (resultEv?.error?.message) errParts.push(resultEv.error.message)
          const clean = cleanStderr(stderr)
          if (clean) errParts.push(clean)
        }
        const out: CliStreamTurnResult = {
          ok: success,
          text: finalText,
          exitCode: code,
          errorText: errParts.join(' | ').slice(0, 1200),
          durationMs: Date.now() - startedAt,
          events,
        }
        const sid = (typeof resultEv?.session_id === 'string' && resultEv.session_id !== '' ? resultEv.session_id : initSessionId)
        if (sid !== undefined) out.sessionId = sid
        if (typeof resultEv?.log_id === 'string') out.logId = resultEv.log_id
        resolvePromise(out)
      })
    })

    try {
      child.stdin?.on('error', () => { /* EPIPE when CLI exits early — surfaced via close */ })
      child.stdin?.end(input.prompt, 'utf8')
    } catch {
      // stdin closed early; close event will carry the failure.
    }
  })
}

/* ------------------------------------------------------------------ *
 * Error classification into plugin DoubaoUpstreamError
 * ------------------------------------------------------------------ */

export function isDeadCliConversation(message: string): boolean {
  return /712017001|数据不存在|conversation.{0,24}(not found|不存在|已删除)|session.{0,24}(not found|不存在)/i.test(message)
}

export function toCliUpstreamError(errorText: string, opts: { spawnError?: Error; timeout?: boolean } = {}): DoubaoUpstreamError {
  if (opts.spawnError) {
    const err = opts.spawnError
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || /ENOENT|not recognized|找不到/i.test(err.message)) {
      return new DoubaoUpstreamError(
        '未找到官方豆包 CLI（doubao）。请先执行 npm install -g @bytedance/doubao-cli 安装并重启 DSH。',
        undefined, false, { kind: 'upstream', httpStatus: 503 },
      )
    }
    return new DoubaoUpstreamError(`豆包 CLI 启动失败：${err.message.slice(0, 200)}`, undefined, false, { kind: 'network', transport: true })
  }
  const t = errorText
  if (opts.timeout || /timeout:/i.test(t)) {
    return new DoubaoUpstreamError('豆包 CLI 响应超时。CLI 任务模式偶尔排队较久，请稍后手动重试或换用更快的模型。', undefined, false, { kind: 'network', transport: true })
  }
  if (t.includes('login_required') || /当前未登录|请先登录|login required/i.test(t)) {
    return new DoubaoUpstreamError(
      '豆包 CLI 尚未登录。请打开 DSH 设置中的「豆包连接」卡片，点击顶部的「登录豆包 CLI」扫码（或在终端执行 doubao login）。',
      undefined, false, { kind: 'session_dead', httpStatus: 401 },
    )
  }
  if (/conflict|正在切换账号/.test(t)) {
    return new DoubaoUpstreamError('豆包 CLI 正在登录或切换账号（conflict），请完成扫码或等几秒后重试。', undefined, false, { kind: 'upstream', httpStatus: 409 })
  }
  if (/auth_unavailable|无法连接身份验证服务/.test(t)) {
    return new DoubaoUpstreamError(`豆包 CLI 身份验证服务暂不可用，请稍后重试：${t.slice(0, 200)}`, undefined, false, { kind: 'network', transport: true })
  }
  if (/违反豆包使用规范|内容审核|content.{0,12}(blocked|moderat)/i.test(t)) {
    return new DoubaoUpstreamError('豆包内容审核拦截了这条消息，请调整表达或拆小问题后重试。', undefined, false, { kind: 'content_blocked' })
  }
  if (/710022002|访问频繁|rate.?limit|频率限制/i.test(t)) {
    return new DoubaoUpstreamError(
      '豆包上游额度或请求频率已达上限（限流）。请查看设置卡片里的额度读数并等待恢复，插件不会自动重发。',
      710022002, false, { kind: 'quota_exhausted', httpStatus: 429 },
    )
  }
  if (isDeadCliConversation(t)) {
    return new DoubaoUpstreamError('豆包 CLI 历史会话已不存在（将被清理后重建新会话）。', 710020202, false, { kind: 'upstream' })
  }
  if (/invalid_arguments/.test(t) || /不支持所选|非法参数/.test(t)) {
    if (/长度上限|超出长度|too (long|large)|context length|262,144|262144/i.test(t)) {
      return new DoubaoUpstreamError(
        `context window exceeded: 豆包 CLI 提示词超出长度上限。${t.slice(0, 200)}`,
        undefined, false, { kind: 'context_overflow' },
      )
    }
    return new DoubaoUpstreamError(`豆包 CLI 参数无效（模型 ID 或推理档位不匹配）：${t.slice(0, 260)}`, undefined, false, { kind: 'upstream', httpStatus: 400 })
  }
  if (/710022004/.test(t)) {
    return new DoubaoUpstreamError('豆包上游返回 710022004（可能是额度墙或临时限流）。请查看额度卡片并稍后手动重试。', 710022004, false, { kind: 'upstream', httpStatus: 409 })
  }
  return new DoubaoUpstreamError(`豆包 CLI 执行失败：${t.slice(0, 400) || '无详细输出'}`, undefined, false, { kind: 'upstream' })
}

/* ------------------------------------------------------------------ *
 * Public chat implementation (injectable into createDoubaoShim)
 * ------------------------------------------------------------------ */

const CLI_NO_LOCAL_TOOLS_NOTE = [
  '',
  '',
  '【运行环境约束】上方的工作目录只是一个空的隔离目录，不是你的用户工作区。',
  '严禁调用你自带的 Bash/PowerShell/Read/Write/Edit 等本地工具或读取本地文件。',
  '所有文件与命令操作只能通过上面声明的 DSH 工具并以 ```doubao-tool 代码围栏输出，由外部 DSH 执行后把 [tool result] 发回给你。',
].join('\n')

/** Supported explicit Seedream model versions accepted by upstream `image_gen` / `image_edit`. */
export const SEEDREAM_MODEL_VERSIONS = [
  'seedream_5.5',
  'seedream_5.0_pro',
  'seedream_5.0_flash',
  'seedream_4.5',
] as const
export type SeedreamModelVersion = (typeof SEEDREAM_MODEL_VERSIONS)[number]

const SEEDREAM_MODEL_VERSION_SET: ReadonlySet<string> = new Set(SEEDREAM_MODEL_VERSIONS)
const MAX_CLI_REFERENCE_IMAGES = 10

export interface CliImagePromptOptions {
  /** Local file paths or http(s) URLs used as pixel-level reference images (max 10). */
  referenceImages?: readonly string[]
  /** Optional explicit Seedream model_version (`seedream_5.5`, `seedream_5.0_pro`, etc.). */
  modelVersion?: string
}

/**
 * Wrap user image description in the prompt shape verified to trigger Seedream
 * in CLI. When `referenceImages` are supplied, guides CLI through the verified
 * `FileBatchUpload` -> `image_edit` (`image_reference_url_list`) pipeline for
 * true pixel-level reference-image generation / editing / multi-image fusion.
 */
export function buildCliImagePrompt(rawPrompt: string, options: CliImagePromptOptions = {}): string {
  const clean = rawPrompt.trim()
  const rawRefs = options.referenceImages ?? []
  const refs: string[] = []
  const seen = new Set<string>()
  for (const item of rawRefs) {
    if (refs.length >= MAX_CLI_REFERENCE_IMAGES) break
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    refs.push(trimmed)
  }
  const versionRaw = options.modelVersion?.trim()
  const version = versionRaw !== undefined && SEEDREAM_MODEL_VERSION_SET.has(versionRaw)
    ? versionRaw
    : undefined
  const versionHint = version !== undefined
    ? `请将 model_version 指定为 "${version}"。`
    : ''

  if (refs.length === 0) {
    return `请使用豆包自带的图像生成能力（文生图 Seedream）画一张图：${clean}。` +
      versionHint +
      '注意：不要使用任何本地第三方脚本技能，直接生成图片并把图片链接发给我。'
  }

  const localPaths = refs.filter((r) => !/^https?:\/\//i.test(r))
  const remoteUrls = refs.filter((r) => /^https?:\/\//i.test(r))
  const lines: string[] = [
    '请使用豆包自带的参考图生图/修图能力（Seedream image_edit）完成以下生图需求：',
    clean || '基于参考图进行高清重绘与风格细节优化',
    '',
  ]
  if (localPaths.length > 0) {
    lines.push(`本地参考图绝对路径（共 ${localPaths.length} 张）：`)
    localPaths.forEach((p, idx) => { lines.push(`${idx + 1}. ${p}`) })
    lines.push('')
  }
  if (remoteUrls.length > 0) {
    lines.push(`网络参考图 URL（共 ${remoteUrls.length} 张）：`)
    remoteUrls.forEach((u, idx) => { lines.push(`${idx + 1}. ${u}`) })
    lines.push('')
  }
  lines.push('操作要求：')
  if (localPaths.length > 0) {
    lines.push('1. 必须先调用 FileBatchUpload 工具上传上述全部本地参考图以获取图片 URL；')
    lines.push(
      remoteUrls.length > 0
        ? '2. 再调用 image_edit 工具，将上传获得的 URL 与上述网络参考图 URL 一起填入 image_reference_url_list 完成图生图（不要退化为仅调用 image_gen 文生图）；'
        : '2. 再调用 image_edit 工具，将上传获得的 URL 填入 image_reference_url_list 完成图生图（不要退化为仅调用 image_gen 文生图）；',
    )
  } else {
    lines.push('1. 直接调用 image_edit 工具，将上述网络参考图 URL 填入 image_reference_url_list 完成图生图（不要退化为仅调用 image_gen 文生图）；')
  }
  if (versionHint !== '') {
    lines.push(`${localPaths.length > 0 ? '3' : '2'}. ${versionHint}`)
  }
  lines.push('注意：局部修改/换风格时请保持原图比例（除非用户明确要求新比例）；不要使用任何本地第三方脚本技能，直接生成图片并把生成图链接发给我。')
  return lines.join('\n')
}

/** Collect candidate image URLs from reply text and arbitrary event JSON fields. */
export function extractCliImageUrls(text: string, events: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const tryUrl = (candidate: string): void => {
    if (out.length >= 24 || seen.has(candidate)) return
    let u = candidate.replace(/[，。；、,;!.]+$/, '')
    // Skip obvious avatars/profile icons when walking arbitrary tool payloads.
    if (/\/avatar[s]?[/_-]|user-avatar|profile_photo/i.test(u) && !/rc_gen_image/i.test(u)) return
    const shortLink = /^https?:\/\/aka\.doubaocdn\.com\/s\//i.test(u)
    const cdnImage = /byteimg\.com|imagex|doubaocdn|bytecdn|volces\.com/i.test(u) &&
      (/image|tplv|tos-cn|flow-imagex/i.test(u) || /rc_gen_image\//i.test(u))
    if (shortLink || cdnImage) {
      seen.add(u)
      out.push(u)
    }
  }

  for (const match of text.match(/https?:\/\/[^\s"'<>\\)\]）】]+/g) ?? []) {
    tryUrl(match.replace(/\\\//g, '/'))
  }

  const visit = (value: unknown, depth: number): void => {
    if (out.length >= 24 || depth > 12 || value === null || value === undefined) return
    if (typeof value === 'string') {
      const unescaped = value.replace(/\\\//g, '/')
      for (const m of unescaped.match(/https?:\/\/[^\s"'<>\\)\]）】]+/g) ?? []) tryUrl(m)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'string' && /^(url|uri|image_url|src)$/i.test(key) && v.startsWith('http')) {
          tryUrl(v)
        } else {
          visit(v, depth + 1)
        }
      }
    }
  }
  for (const ev of events) visit(ev, 0)
  return out
}

function isImageBytes(buf: Buffer, contentType: string): boolean {
  if (buf.length < 10_240) return false
  if (contentType.toLowerCase().startsWith('image/')) return true
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true
  return false
}

/**
 * Extract original `<uri>` short links and other clean short links from CLI's
 * local session trajectory files for a given sessionId.
 *
 * Why this exists: when `image_gen` runs on the server side, stream-json only
 * forwards plain `text` blocks and drops `<RichMediaCard>` / tool-result `<uri>`
 * payloads. The `<uri>` (`https://aka.doubaocdn.com/s/...`) resolves to the
 * UNWATERMARKED original (`~tplv-...-image.image`), whereas `--export` renders
 * the RichMediaCard as `cgen_lwm3` (logo watermark template). Reading local
 * trajectory files is instant, read-only and costs zero inference quota.
 */
function parseTrajectoryImageLinks(text: string): { generated: string[]; excludedRefs: Set<string> } {
  const excludedRefs = new Set<string>()
  const URL_RE = /https?:\/\/[^\s"'<>\\)\]）】]+/g

  // Pass 1: identify uploaded reference image URLs from `FileBatchUpload` tool
  // results and `image_edit` `image_reference_url_list` arguments so we never
  // return the user's own reference image back as a generated output.
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    if (/file\(s\)\s+uploaded\s+successfully|FileBatchUpload/i.test(line)) {
      for (const m of line.match(URL_RE) ?? []) excludedRefs.add(m.replace(/[，。；、,;!.]+$/, ''))
    }
    for (const m of line.matchAll(/image_reference_url_list[\s\\"]*:\s*\[([^\]]*)\]/g)) {
      const inner = m[1] ?? ''
      for (const u of inner.match(URL_RE) ?? []) excludedRefs.add(u.replace(/[，。；、,;!.]+$/, ''))
    }
  }

  const uriLinks: string[] = []
  const richCardLinks: string[] = []
  const otherShortLinks: string[] = []
  const seen = new Set<string>()
  const pushUnique = (list: string[], u: string): void => {
    const clean = u.replace(/[，。；、,;!.]+$/, '')
    if (excludedRefs.has(clean) || seen.has(clean) || list.length >= 16) return
    seen.add(clean)
    list.push(clean)
  }

  for (const m of text.matchAll(/<uri>\s*(https?:\/\/[^\s<]+?)\s*<\/uri>/g)) {
    if (m[1]) pushUnique(uriLinks, m[1])
  }
  for (const m of text.matchAll(/<RichMediaCard>([\s\S]*?)<\/RichMediaCard>/gi)) {
    const inner = m[1] ?? ''
    for (const u of inner.match(/https?:\/\/aka\.doubaocdn\.com\/s\/[A-Za-z0-9]+/g) ?? []) {
      pushUnique(richCardLinks, u)
    }
  }
  if (uriLinks.length === 0 && richCardLinks.length === 0) {
    for (const m of text.matchAll(/https?:\/\/aka\.doubaocdn\.com\/s\/[A-Za-z0-9]+/g)) {
      pushUnique(otherShortLinks, m[0])
    }
  }

  return {
    generated: [...uriLinks, ...richCardLinks, ...otherShortLinks],
    excludedRefs,
  }
}

function collectSessionImageLinksDetail(sessionId: string): { generated: string[]; excludedRefs: Set<string> } {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return { generated: [], excludedRefs: new Set() }
  const base = process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR ??
    (process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'doubao_cli', 'agent_mode')
      : join(homedir(), '.local', 'share', 'doubao_cli', 'agent_mode'))
  if (!existsSync(base)) return { generated: [], excludedRefs: new Set() }

  const sessionDirs: string[] = []
  const findSessionDirs = (dir: string, depth: number, budget: { n: number }): void => {
    if (depth > 6 || budget.n > 4000 || sessionDirs.length >= 8) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      budget.n++
      if (budget.n > 4000 || sessionDirs.length >= 8) return
      if (!ent.isDirectory()) continue
      const p = join(dir, ent.name)
      if (ent.name === sessionId) sessionDirs.push(p)
      else findSessionDirs(p, depth + 1, budget)
    }
  }
  findSessionDirs(base, 0, { n: 0 })

  const files: string[] = []
  const findTrajectories = (dir: string, depth: number): void => {
    if (depth > 6 || files.length >= 24) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (files.length >= 24) return
      const p = join(dir, ent.name)
      if (ent.isDirectory()) findTrajectories(p, depth + 1)
      else if (ent.name === 'trajectory.jsonl') files.push(p)
    }
  }
  for (const sd of sessionDirs) findTrajectories(sd, 0)

  const generated: string[] = []
  const seen = new Set<string>()
  const excludedRefs = new Set<string>()
  for (const file of files) {
    try {
      // Read tail of trajectory if very large — image_gen / image_edit results are near the end.
      const raw = readFileSync(file, 'utf8')
      const text = (raw.length > 4_000_000 ? raw.slice(-4_000_000) : raw).replace(/\\\//g, '/')
      const parsed = parseTrajectoryImageLinks(text)
      for (const ex of parsed.excludedRefs) excludedRefs.add(ex)
      for (const u of parsed.generated) {
        if (!seen.has(u) && generated.length < 16) { seen.add(u); generated.push(u) }
      }
    } catch {
      // Skip unreadable file; other candidates still tried.
    }
  }
  return {
    generated: generated.filter((u) => !excludedRefs.has(u)),
    excludedRefs,
  }
}

export function collectSessionImageUris(sessionId: string): string[] {
  return collectSessionImageLinksDetail(sessionId).generated
}

/** Strip RichMediaCard blocks, image Markdown links and bare URLs so caption stays clean. */
function cleanImageCaption(text: string, imageUrls: readonly string[]): string {
  let cleaned = text
    .replace(/<RichMediaCard>[\s\S]*?<\/RichMediaCard>/gi, '')
    .replace(/!?\[[^\]]*\]\(\s*https?:\/\/[^)\s]+\s*\)/g, (m) =>
      /rc_gen_image|doubaocdn|imagex|byteimg|tplv|\/image/i.test(m) ? '' : m)
  for (const u of imageUrls) cleaned = cleaned.split(u).join('')
  return cleaned
    .replace(/^[ \t]*图片链接[：:][ \t]*$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function verifyImageUrl(url: string, signal?: AbortSignal): Promise<Buffer | undefined> {
  try {
    const timeoutSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(30_000) : undefined
    const combined = signal !== undefined && timeoutSignal !== undefined
      ? AbortSignal.any([signal, timeoutSignal])
      : (signal ?? timeoutSignal)
    const res = await fetch(url, {
      // GET is required: aka.doubaocdn.com short links answer 404 to HEAD.
      method: 'GET',
      redirect: 'follow',
      ...(combined !== undefined ? { signal: combined } : {}),
    })
    if (!res.ok) return undefined
    const buf = Buffer.from(await res.arrayBuffer())
    if (!isImageBytes(buf, res.headers.get('content-type') ?? '')) return undefined
    return buf
  } catch {
    return undefined
  }
}

/** Official read-only fallback: `doubao --export <sessionId>` response strings. */
async function exportSessionResponses(sessionId: string, signal?: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await enqueueCliTurn(
      () => execCliJson(['--export', sessionId], { timeoutMs: 20_000 }),
      signal,
    )
    const text = stdout.trim()
    const start = text.indexOf('[')
    if (start < 0) return []
    const arr: unknown = JSON.parse(text.slice(start))
    if (!Array.isArray(arr)) return []
    const out: string[] = []
    for (const item of arr) {
      if (item && typeof item === 'object' && typeof (item as { response?: unknown }).response === 'string') {
        out.push((item as { response: string }).response)
      }
    }
    return out
  } catch {
    return []
  }
}

async function runCliImageTurn(
  prompt: string,
  options: ChatRequestOptions & { signal?: AbortSignal; callbacks?: StreamCallbacks },
): Promise<DoubaoChatResult> {
  const timeoutMs = CLI_IMAGE_TIMEOUT_MS
  const refImages = options.referenceImages ?? []
  const result = await enqueueCliTurn(() => runCliStreamTurn({
    prompt: buildCliImagePrompt(prompt, refImages.length > 0 ? { referenceImages: refImages } : {}),
    modelId: '9',
    permissionMode: 'always_allow',
    timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }), options.signal)

  if (!result.ok) throw toCliUpstreamError(result.errorText, { timeout: result.exitCode === null })

  const shortLinksFirst = (urls: readonly string[]): string[] => [
    ...urls.filter((u) => /aka\.doubaocdn\.com\/s\//i.test(u)),
    ...urls.filter((u) => !/aka\.doubaocdn\.com\/s\//i.test(u)),
  ]

  // Priority 1: local trajectory `<uri>` clean original links (excluding
  // `FileBatchUpload` / `image_reference_url_list` input reference URLs).
  // Priority 2: stream-json text/event URLs (short links first).
  const trajDetail = result.sessionId !== undefined
    ? collectSessionImageLinksDetail(result.sessionId)
    : { generated: [], excludedRefs: new Set<string>() }
  const excludedUrls = new Set<string>(trajDetail.excludedRefs)
  for (const ref of refImages) {
    if (/^https?:\/\//i.test(ref)) excludedUrls.add(ref.trim())
  }
  const uriLinks = trajDetail.generated
  const streamUrls = extractCliImageUrls(result.text, result.events)
    .filter((u) => !excludedUrls.has(u))
  const primary = shortLinksFirst([...new Set([...uriLinks, ...streamUrls])])

  const verifiedUrls: string[] = []
  const tried = new Set<string>()
  const hashes = new Set<string>()
  // Pre-seed SHA-256 of local input reference images so the original reference
  // file is never mistakenly returned as a newly generated image.
  for (const ref of refImages) {
    if (/^https?:\/\//i.test(ref)) continue
    try {
      const refBuf = readFileSync(ref)
      if (refBuf.length > 0) hashes.add(createHash('sha256').update(refBuf).digest('hex'))
    } catch { /* unreadable/missing ref path never blocks output verification */ }
  }

  const downloadRound = async (candidates: readonly string[]): Promise<void> => {
    for (const url of candidates) {
      if (verifiedUrls.length >= 4 || tried.size >= 32) return
      if (excludedUrls.has(url) || tried.has(url)) continue
      tried.add(url)
      const buf = await verifyImageUrl(url, options.signal)
      if (buf === undefined) continue
      const hash = createHash('sha256').update(buf).digest('hex')
      if (hashes.has(hash)) continue
      hashes.add(hash)
      verifiedUrls.push(url)
    }
  }

  await downloadRound(primary)
  // Priority 3 (fallback only when nothing downloadable above): official `doubao --export`.
  let exportResponses: string[] = []
  if (verifiedUrls.length === 0 && result.sessionId !== undefined) {
    exportResponses = await exportSessionResponses(result.sessionId, options.signal)
    const exportUrls = shortLinksFirst(
      exportResponses.flatMap((t) => extractCliImageUrls(t, [])).filter((u) => !excludedUrls.has(u)),
    )
    await downloadRound(exportUrls)
  }

  if (verifiedUrls.length === 0) {
    throw new DoubaoUpstreamError(
      `豆包 CLI 没有返回可下载的图片。模型回复：${result.text.slice(0, 200)}`,
      undefined, false, { kind: 'upstream' },
    )
  }

  const cleanText = cleanImageCaption(result.text, [...primary, ...uriLinks]) || '图片已生成'
  // Emit clean caption once after images are verified (never stream raw short-link lines).
  options.callbacks?.onText?.(cleanText)

  return {
    text: cleanText,
    ...(result.sessionId !== undefined ? { conversationId: result.sessionId } : {}),
    ...(result.logId !== undefined ? { messageId: result.logId } : {}),
    thinking: false,
    images: verifiedUrls.map((url) => ({ url })),
  }
}

type AcpChatFn = (prompt: string, options: AcpChatCallOptions) => Promise<DoubaoChatResult>

let defaultAcpPool: DoubaoAcpPool | undefined
let useAcpByDefault = true
let acpChatOverride: AcpChatFn | undefined
let runtimeSkillDirsProvider: (() => readonly string[]) | undefined
let runtimeAcpModeProvider: (() => 'default' | 'plan') | undefined

/** Configure live runtime providers for `--skill-dir` and default ACP mode. */
export function configureCliRuntimeOptions(options: {
  extraSkillDirs?: () => readonly string[]
  acpDefaultMode?: () => 'default' | 'plan'
}): void {
  runtimeSkillDirsProvider = options.extraSkillDirs
  runtimeAcpModeProvider = options.acpDefaultMode
}

function getDefaultAcpPool(): DoubaoAcpPool {
  if (defaultAcpPool === undefined) {
    const workdir = cliWorkdir()
    ensureWorkspaceAgentsNote(workdir)
    defaultAcpPool = new DoubaoAcpPool({
      bin: resolveCliBinary(),
      cwd: workdir,
      env: cliEnv,
      ...(runtimeSkillDirsProvider !== undefined ? { extraSkillDirs: runtimeSkillDirsProvider } : {}),
      enqueue: enqueueCliTurn,
      killProcessTree: killCliProcessTree,
      timeoutMs: CLI_CHAT_TIMEOUT_MS,
      maxTurnMs: CLI_CHAT_MAX_TURN_MS,
      spawn: ((command: string, args: readonly string[], opts: Parameters<SpawnFn>[2]) =>
        spawnImpl(command, args as string[], opts as Parameters<SpawnFn>[2])) as unknown as SpawnFn,
    })
  }
  return defaultAcpPool
}

function disposeDefaultAcpPool(): void {
  if (defaultAcpPool !== undefined) {
    defaultAcpPool.dispose()
    defaultAcpPool = undefined
  }
}

/** Release warm ACP child processes on plugin dispose / hot reload. */
export function disposeCliAcpPool(): void {
  disposeDefaultAcpPool()
}

/** Read live ACP warm pool status without spawning any process. */
export function acpPoolStatus(): AcpPoolStatusView {
  if (defaultAcpPool === undefined) {
    return {
      ok: true,
      activeCount: 0,
      busyCount: 0,
      maxSessions: ACP_POOL_MAX_SESSIONS,
      idleTtlMs: ACP_SESSION_IDLE_TTL_MS,
      availableCommands: [],
      sessions: [],
    }
  }
  return defaultAcpPool.snapshot()
}

/** Reset idle (or all) warm ACP sessions on user request. */
export function resetCliAcpPool(forceAll = false): AcpPoolStatusView {
  if (defaultAcpPool !== undefined) {
    defaultAcpPool.reset(forceAll)
  }
  return acpPoolStatus()
}

/** @internal Test seam — inject a fake ACP chat implementation (pass undefined to clear). */
export function __setAcpChatImplForTests(fn: AcpChatFn | undefined): void {
  acpChatOverride = fn
}

/**
 * Text + image model turn entry. Text turns prefer the warm ACP session pool
 * (2–4x lower TTFT, no per-turn process cold start) and fall back cleanly to
 * per-turn `-p` stream-json when ACP fails before emitting any text.
 */
export async function cliChat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
    /** Full-transcript prompt used to restart when `--resume` hits a dead thread. */
    fallbackPrompt?: string
  } = {},
): Promise<DoubaoChatResult> {
  if (options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID) {
    return runCliImageTurn(prompt, options)
  }

  const modelId = resolveCliModelId(options.modelKey)
  const effort = resolveCliEffort(modelId, options.reasoningLevel)
  const resumeId = options.conversationId && options.conversationId !== '' ? options.conversationId : undefined
  const hasDeclaredTools = Array.isArray(options.declaredTools) && options.declaredTools.length > 0
  const toolSuffix = hasDeclaredTools || prompt.includes('doubao-tool') ? CLI_NO_LOCAL_TOOLS_NOTE : ''
  const basePrompt = `${prompt}${toolSuffix}`
  const fallbackPrompt = options.fallbackPrompt !== undefined && options.fallbackPrompt.trim() !== ''
    ? `${options.fallbackPrompt}${toolSuffix}`
    : undefined

  let emittedChars = 0
  const wrappedCallbacks: StreamCallbacks | undefined = options.callbacks === undefined ? undefined : {
    onText: (d) => {
      emittedChars += d.length
      options.callbacks?.onText?.(d)
    },
    onThinking: (d) => {
      options.callbacks?.onThinking?.(d)
    },
    onActivity: () => {
      options.callbacks?.onActivity?.()
    },
  }

  let fellBackFromAcp = false
  const acpFn: AcpChatFn | undefined = acpChatOverride
    ?? (useAcpByDefault ? (p, o) => getDefaultAcpPool().chat(p, o) : undefined)

  if (acpFn !== undefined) {
    try {
      const mode = runtimeAcpModeProvider?.()
      return await acpFn(basePrompt, {
        ...options,
        ...(modelId !== undefined ? { modelId } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(wrappedCallbacks !== undefined ? { callbacks: wrappedCallbacks } : {}),
      })
    } catch (error: unknown) {
      if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error
      if (emittedChars > 0) {
        throw toCliUpstreamError((error as Error)?.message ?? String(error))
      }
      // ACP failed before producing any text: fall through to `-p` on a clean new
      // thread (never `--resume` a thread that ACP may have already submitted to).
      fellBackFromAcp = true
    }
  }

  const executeOnce = (id: string | undefined, text: string): Promise<CliStreamTurnResult> =>
    enqueueCliTurn(() => runCliStreamTurn({
      prompt: text,
      ...(modelId !== undefined ? { modelId } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(id !== undefined ? { resumeId: id } : {}),
      // `-p` is non-interactive: under `ask_always` a Read permission prompt is
      // refused or stalls. For image turns switch to `ask_risky`, where reading a
      // staged image runs unattended while risky commands still require approval.
      permissionMode: options.hasImages ? 'ask_risky' : 'ask_always',
      timeoutMs: resolveTurnIdleTimeoutMs(),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.callbacks?.onText !== undefined ? { onText: options.callbacks.onText } : {}),
      ...(options.callbacks?.onActivity !== undefined ? { onActivity: options.callbacks.onActivity } : {}),
    }), options.signal)

  let result: CliStreamTurnResult
  try {
    if (fellBackFromAcp) {
      result = await executeOnce(undefined, fallbackPrompt ?? basePrompt)
    } else {
      result = await executeOnce(resumeId, basePrompt)
      // A thread deleted upstream (or expired) should not cost the user this turn:
      // restart once with the full transcript supplied by the shim.
      if (!result.ok && resumeId !== undefined && fallbackPrompt !== undefined && isDeadCliConversation(result.errorText)) {
        result = await executeOnce(undefined, fallbackPrompt)
      }
    }
  } catch (error: unknown) {
    if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error
    throw toCliUpstreamError((error as Error)?.message ?? String(error), { spawnError: error as Error })
  }

  if (!result.ok) {
    throw toCliUpstreamError(result.errorText, { timeout: result.exitCode === null && result.errorText.startsWith('timeout:') })
  }

  const text = result.text !== '' ? result.text : '（豆包 CLI 返回了空回复）'
  return {
    text,
    ...(result.sessionId !== undefined ? { conversationId: result.sessionId } : {}),
    ...(result.logId !== undefined ? { messageId: result.logId } : {}),
    thinking: false,
    images: [],
  }
}

/* ------------------------------------------------------------------ *
 * Auth status & QR-code login manager (for the settings card)
 * ------------------------------------------------------------------ */

export interface CliAuthStatus {
  installed: boolean
  loggedIn: boolean
  version: string | null
  detail: string | null
  binary: string
}

let authStatusMemo: { at: number; value: CliAuthStatus } | undefined

export async function cliAuthStatus(options: { force?: boolean; verify?: boolean } = {}): Promise<CliAuthStatus> {
  // Never spawn a competing `auth status` process while QR login holds the
  // account/session lock — concurrent auth commands can abort the login flow.
  if (loginState.loginPending) {
    return {
      installed: true,
      loggedIn: false,
      version: authStatusMemo?.value.version ?? null,
      detail: 'CLI 登录进行中，暂不并发查询登录状态',
      binary: resolveCliBinary(),
    }
  }
  return checkCliAuthStatusNow(options)
}

async function checkCliAuthStatusNow(options: { force?: boolean; verify?: boolean } = {}): Promise<CliAuthStatus> {
  const now = Date.now()
  if (!options.force && authStatusMemo !== undefined && now - authStatusMemo.at < 15_000) {
    return authStatusMemo.value
  }
  const binary = resolveCliBinary()
  let version: string | null = null
  try {
    const v = await execCliJson(['--version'], { timeoutMs: 10_000 })
    version = (v.stdout || v.stderr).trim().slice(0, 60) || null
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code
    const out: CliAuthStatus = {
      installed: false,
      loggedIn: false,
      version: null,
      detail: code === 'ENOENT' ? '未安装官方豆包 CLI（npm i -g @bytedance/doubao-cli）' : ((error as Error)?.message ?? 'CLI 无法启动').slice(0, 200),
      binary,
    }
    authStatusMemo = { at: now, value: out }
    return out
  }

  try {
    const args = options.verify === false ? ['auth', 'status'] : ['auth', 'status', '--verify']
    await execCliJson(args, { timeoutMs: 15_000 })
    const out: CliAuthStatus = { installed: true, loggedIn: true, version, detail: null, binary }
    authStatusMemo = { at: Date.now(), value: out }
    return out
  } catch (error: unknown) {
    const msg = (error as Error)?.message ?? '未登录'
    const out: CliAuthStatus = { installed: true, loggedIn: false, version, detail: msg.slice(0, 200), binary }
    authStatusMemo = { at: now, value: out }
    return out
  }
}

/** Progress phase of an in-flight QR login, localized by the card. */
export type CliLoginStage = 'preparing' | 'fetching_qr' | 'qr_ready' | 'scanned' | 'finalizing'

export interface CliLoginSnapshot {
  loggedIn: boolean
  version: string | null
  /** Human-readable login error / notice from the login flow (null on normal signed-out state). */
  detail: string | null
  loginPending: boolean
  /** `data:image/png;base64,...` while a QR scan is in progress. */
  qrDataUrl: string | null
  /** Current phase while `loginPending` is true. */
  stage: CliLoginStage | null
}

const LOGIN_TIMEOUT_MS = 5 * 60_000
const QR_FILE_POLL_MS = 300
const LOGIN_RETRY_DELAY_MS = 800

const loginState: {
  child: ChildProcess | null
  loginPending: boolean
  qrDataUrl: string | null
  lastError: string | null
  stage: CliLoginStage | null
  qrPath: string | null
  timer: NodeJS.Timeout | null
  generation: number
  timedOut: boolean
} = {
  child: null,
  loginPending: false,
  qrDataUrl: null,
  lastError: null,
  stage: null,
  qrPath: null,
  timer: null,
  generation: 0,
  timedOut: false,
}

function clearLoginTimer(): void {
  if (loginState.timer !== null) {
    clearTimeout(loginState.timer)
    loginState.timer = null
  }
}

/** Strip ANSI CSI/OSC escape codes so paths and Chinese notices match cleanly. */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function isCompletePng(buf: Buffer): boolean {
  if (buf.length < 200) return false
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return false
  const tailStart = Math.max(0, buf.length - 64)
  return buf.indexOf(Buffer.from('IEND', 'ascii'), tailStart) !== -1
}

/** Extract the LAST `QR_IMAGE=` path (CLI may re-issue a fresh code after expiry/rejection). */
export function extractLastQrImagePath(captured: string): string | null {
  const clean = stripAnsi(captured)
  const re = /QR_IMAGE\s*=\s*["']?([^"'\r\n]+?\.png)/gi
  let last: string | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    if (m[1]) last = m[1].trim()
  }
  if (!last) return null
  return resolve(last)
}

function applyLoginProgressText(captured: string): void {
  const clean = stripAnsi(captured)
  if (clean.includes('手机已确认') || clean.includes('正在重新登录')) {
    loginState.stage = 'finalizing'
    return
  }
  if (clean.includes('已扫描二维码') || clean.includes('正在等待手机确认')) {
    loginState.stage = 'scanned'
    return
  }
  // If a fresh code is issued after rejection, `qrPath` change will restore qr_ready once loaded.
  if (clean.includes('正在获取登录二维码') && loginState.qrDataUrl === null) {
    loginState.stage = 'fetching_qr'
  }
}

/** Extract concise, user-actionable Chinese notices from CLI output (never raw log noise). */
function extractLoginError(captured: string, code: number | null): string {
  const lines = stripAnsi(captured)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.includes('[cli-chat]') && !l.includes('QR_IMAGE=') && !l.startsWith('QR_'))
  const cjkLines = lines.filter((l) => /[\u4e00-\u9fff]/.test(l))
  const picked = (cjkLines.length > 0 ? cjkLines : lines).slice(-3)
  const text = picked.join(' | ') || `登录进程退出（code=${String(code)}）`
  return text.slice(0, 260)
}

function isLoginNetworkFailure(message: string): boolean {
  return /无法连接登录服务|检查网络连接|网络连接后重试|网络.*超时|ETIMEDOUT|ENOTFOUND|ECONNRESET|ERR_NAME|ERR_CONNECTION/i.test(message)
}

/** Current combined CLI status (never runs `auth status` while QR login holds the lock). */
export async function cliLoginSnapshot(options: { force?: boolean } = {}): Promise<CliLoginSnapshot & { ok: boolean }> {
  if (loginState.loginPending) {
    return {
      ok: true,
      loggedIn: false,
      version: authStatusMemo?.value.version ?? null,
      detail: loginState.lastError,
      loginPending: true,
      qrDataUrl: loginState.qrDataUrl,
      stage: loginState.stage,
    }
  }
  const st = await cliAuthStatus({ ...(options.force !== undefined ? { force: options.force } : {}) })
  return {
    ok: st.installed,
    loggedIn: st.loggedIn,
    version: st.version,
    detail: loginState.lastError,
    loginPending: false,
    qrDataUrl: null,
    stage: null,
  }
}

interface LoginAttemptResult {
  code: number | null
  captured: string
  gotAnyQr: boolean
  spawnFailed: string | null
  cancelled: boolean
}

/** Spawn one `doubao login --qr=png` round with open stdin and file polling. */
function spawnOneLoginAttempt(gen: number): Promise<LoginAttemptResult> {
  return new Promise((resolvePromise) => {
    if (gen !== loginState.generation || !loginState.loginPending) {
      resolvePromise({ code: null, captured: '', gotAnyQr: false, spawnFailed: null, cancelled: true })
      return
    }
    const bin = resolveCliBinary()
    const workdir = cliWorkdir()
    let child: ChildProcess
    try {
      child = spawnImpl(bin, ['login', '--qr=png'], {
        cwd: workdir,
        env: { ...cliEnv(), NO_COLOR: '1' },
        // Keep stdin as an open pipe (never EOF): some non-interactive CLIs treat
        // stdin EOF as "user cancelled" and abort QR login immediately.
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error: unknown) {
      resolvePromise({
        code: null,
        captured: '',
        gotAnyQr: false,
        spawnFailed: `无法启动 CLI 登录：${(error as Error)?.message ?? String(error)}`.slice(0, 200),
        cancelled: false,
      })
      return
    }
    if (gen !== loginState.generation) {
      killCliProcessTree(child)
      resolvePromise({ code: null, captured: '', gotAnyQr: false, spawnFailed: null, cancelled: true })
      return
    }

    loginState.child = child
    try { child.stdin?.on('error', () => { /* ignore EPIPE when child exits */ }) } catch { /* fake streams */ }

    let captured = ''
    let gotAnyQr = false
    let loadedPath: string | null = null
    let settled = false

    const tryLoadQrFile = (): void => {
      const target = loginState.qrPath
      if (!target) return
      if (loginState.qrDataUrl !== null && target === loadedPath) return
      try {
        const png = readFileSync(target)
        if (!isCompletePng(png)) return
        loginState.qrDataUrl = `data:image/png;base64,${png.toString('base64')}`
        loadedPath = target
        gotAnyQr = true
        if (loginState.stage !== 'scanned' && loginState.stage !== 'finalizing') {
          loginState.stage = 'qr_ready'
        }
      } catch {
        // File may be mid-write or briefly locked — the interval retries until readable.
      }
    }

    const pollTimer = setInterval(tryLoadQrFile, QR_FILE_POLL_MS)
    pollTimer.unref?.()

    const inspectOutput = (chunk: Buffer | string): void => {
      if (settled) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      captured = (captured + text).slice(-32_000)
      const qrPath = extractLastQrImagePath(captured)
      if (qrPath !== null) loginState.qrPath = qrPath
      applyLoginProgressText(captured)
      tryLoadQrFile()
    }
    child.stdout?.on('data', inspectOutput)
    child.stderr?.on('data', inspectOutput)

    const finish = (result: Omit<LoginAttemptResult, 'gotAnyQr' | 'cancelled' | 'captured'>, cancelled = false): void => {
      if (settled) return
      settled = true
      clearInterval(pollTimer)
      if (loginState.child === child) loginState.child = null
      try { child.stdin?.destroy() } catch { /* already closed */ }
      resolvePromise({
        ...result,
        captured,
        gotAnyQr,
        cancelled: cancelled || gen !== loginState.generation || !loginState.loginPending,
      })
    }

    child.on('error', (err) => {
      finish({ code: null, spawnFailed: `CLI 登录启动失败：${err.message}`.slice(0, 200) })
    })
    child.on('close', (code) => {
      tryLoadQrFile()
      finish({ code, spawnFailed: null })
    })
  })
}

async function bestEffortLogout(): Promise<void> {
  try {
    await execCliJson(['logout'], { timeoutMs: 20_000 })
  } catch {
    // `logout` can return non-zero when already signed out; safe to ignore here.
  }
}

/** Finish login state cleanly and refresh cached models once verified signed in. */
function completeLoginSuccess(gen: number, verified: CliAuthStatus): void {
  if (gen !== loginState.generation) return
  clearLoginTimer()
  loginState.loginPending = false
  loginState.child = null
  loginState.qrDataUrl = null
  loginState.qrPath = null
  loginState.stage = null
  loginState.lastError = null
  authStatusMemo = { at: Date.now(), value: verified }
  void refreshCliModels({ force: true }).catch(() => undefined)
}

function completeLoginFailure(gen: number, message: string | null): void {
  if (gen !== loginState.generation) return
  clearLoginTimer()
  loginState.loginPending = false
  loginState.child = null
  loginState.qrDataUrl = null
  loginState.qrPath = null
  loginState.stage = null
  loginState.lastError = message
  authStatusMemo = undefined
}

/**
 * Orchestrate QR login:
 *  1. Release our own warm ACP processes so they do not hold the account lock.
 *  2. For explicit `relogin` (or a dead local session that exits without a QR),
 *     run `logout` first, then `login --qr=png`.
 *  3. Verify real online sign-in on exit (exit code 0 alone does NOT prove login).
 */
async function runCliLoginFlow(gen: number, relogin: boolean): Promise<void> {
  try {
    disposeDefaultAcpPool()
  } catch { /* best effort */ }

  // Overall budget shared across the initial attempt and at most one recovery retry.
  clearLoginTimer()
  loginState.timedOut = false
  loginState.timer = setTimeout(() => {
    loginState.timedOut = true
    if (loginState.loginPending && loginState.child !== null) killCliProcessTree(loginState.child)
  }, LOGIN_TIMEOUT_MS)
  loginState.timer.unref?.()

  if (relogin) {
    loginState.stage = 'preparing'
    await bestEffortLogout()
    if (gen !== loginState.generation || !loginState.loginPending) return
  }

  for (let round = 1; round <= 2; round++) {
    loginState.qrPath = null
    loginState.qrDataUrl = null
    if (loginState.stage === null) loginState.stage = 'preparing'

    const res = await spawnOneLoginAttempt(gen)
    if (res.cancelled || gen !== loginState.generation || !loginState.loginPending) return

    if (res.spawnFailed !== null) {
      completeLoginFailure(gen, res.spawnFailed)
      return
    }

    // Always verify real online login on exit — never trust exit code 0 alone.
    loginState.stage = 'finalizing'
    const verified = await checkCliAuthStatusNow({ force: true })
    if (gen !== loginState.generation || !loginState.loginPending) return
    if (verified.loggedIn) {
      completeLoginSuccess(gen, verified)
      return
    }

    const reason = loginState.timedOut
      ? '等待扫码确认超时（超过 5 分钟），请重新点击登录生成新二维码。'
      : extractLoginError(res.captured, res.code)
    // Only auto-recover (logout stale local session -> retry once) when NO QR code
    // was ever produced. Never logout or loop when a QR was already shown to the user.
    if (round === 1 && !res.gotAnyQr && !loginState.timedOut && !isLoginNetworkFailure(reason)) {
      loginState.stage = 'preparing'
      loginState.qrDataUrl = null
      await bestEffortLogout()
      if (gen !== loginState.generation || !loginState.loginPending) return
      await sleepMs(LOGIN_RETRY_DELAY_MS)
      if (gen !== loginState.generation || !loginState.loginPending) return
      loginState.stage = 'preparing'
      continue
    }

    const message = res.code === 0
      ? `CLI 登录未完成（未获得新二维码）：${reason}`
      : reason
    completeLoginFailure(gen, message)
    return
  }

  completeLoginFailure(gen, '登录未完成，请稍后重试或在终端运行 doubao login')
}

/**
 * Start QR login asynchronously (idempotent while one is already running).
 * POST callers get `{ loginPending: true }` immediately and poll GET for the PNG.
 */
export function startCliLogin(options: { relogin?: boolean } = {}): void {
  if (loginState.loginPending) return
  const gen = ++loginState.generation
  clearLoginTimer()
  loginState.loginPending = true
  loginState.child = null
  loginState.qrDataUrl = null
  loginState.qrPath = null
  loginState.lastError = null
  loginState.stage = 'preparing'
  void runCliLoginFlow(gen, Boolean(options.relogin)).catch((error: unknown) => {
    completeLoginFailure(gen, `CLI 登录异常：${((error as Error)?.message ?? String(error)).slice(0, 200)}`)
  })
}

/** Cancel an in-flight QR login attempt. */
export function cancelCliLogin(): void {
  ++loginState.generation
  clearLoginTimer()
  if (loginState.child !== null) killCliProcessTree(loginState.child)
  loginState.child = null
  loginState.loginPending = false
  loginState.qrDataUrl = null
  loginState.qrPath = null
  loginState.stage = null
  loginState.lastError = null
  loginState.timedOut = false
  authStatusMemo = undefined
}

/** Test helper — reset login manager state without spawning processes. */
export function __resetCliLoginForTests(): void {
  cancelCliLogin()
  loginState.lastError = null
  authStatusMemo = undefined
}
