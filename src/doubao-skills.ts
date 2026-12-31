/** Official Doubao CLI catalog, including the independent local and online namespaces. */
import { normalizeSkillDirs } from './doubao-skill-dirs.ts'
import { execCliJson } from './doubao-cli-upstream.ts'
import type { DoubaoSkillGroupId } from './shared/settings.ts'
import { NATIVE_SKILL_ROUTES, OFFICIAL_SKILL_GROUP_MAP, type NativeSkillRoute } from './doubao-skill-manifest.ts'

export { BUNDLED_SKILL_GROUP_MAP, OFFICIAL_SKILL_GROUP_MAP } from './doubao-skill-manifest.ts'

export type DoubaoSkillCategory = DoubaoSkillGroupId | 'local' | 'other'

export interface DoubaoCliSkillEntry {
  id: string
  name: string
  source: string
  category: string
  group: DoubaoSkillCategory
  available: boolean
  status?: string
  unavailableReason?: string
  description: string
  localPath?: string
}

export interface DoubaoSkillsView {
  ok: boolean
  count: number
  /** Online, official (including IDs for which the plugin has no group). */
  officialCount: number
  localCount: number
  /** Includes ungrouped official, personal, enterprise and unrecognized sources. */
  unmappedCount?: number
  skills: DoubaoCliSkillEntry[]
  fetchedAt: number
  error: string | null
  warnings?: string[]
  stale?: boolean
}

const localSources = new Set(['extra', 'project', 'user', 'local'])

/** Source takes priority over ID. Online personal/enterprise skills aren't official. */
export function resolveSkillGroup(id: string, source: string, category?: string): DoubaoSkillCategory {
  if (localSources.has(source) || category === 'local') return 'local'
  if (source !== 'online' || (category !== undefined && category !== 'official')) return 'other'
  return Object.hasOwn(OFFICIAL_SKILL_GROUP_MAP, id) ? OFFICIAL_SKILL_GROUP_MAP[id]! : 'other'
}

export { buildSkillDirArgs, normalizeSkillDirs } from './doubao-skill-dirs.ts'

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  // npm launchers can add a preamble before a pretty-printed document or JSON line.
  const text = raw.trim()
  const parse = (value: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(value)
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    } catch { /* not a JSON object */ }
    return undefined
  }
  const document = parse(text) ?? parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  if (document) return document
  for (const line of text.split(/\r?\n/).reverse()) {
    const obj = line.trimStart().startsWith('{') && parse(line)
    if (obj && ('result' in obj || 'ok' in obj)) return obj
  }
  return undefined
}

function failure(now: number, error: string): DoubaoSkillsView {
  return { ok: false, count: 0, officialCount: 0, localCount: 0, unmappedCount: 0, skills: [], fetchedAt: now, error }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Parse CLI 2.42 `result.skills`. A valid empty list differs from an invalid response. */
export function parseCliSkillsJson(stdout: string, now = Date.now()): DoubaoSkillsView {
  const parsed = extractJsonObject(stdout)
  const result = parsed?.result as Record<string, unknown> | undefined
  if (parsed?.ok === false || !Array.isArray(result?.skills)) return failure(now, 'Invalid CLI skill list')
  const warnings = Array.isArray(result.warnings) ? result.warnings.map(text).filter(Boolean) : []
  const entries = new Map<string, DoubaoCliSkillEntry>()
  for (const item of result.skills) {
    if (item === null || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const id = text(r.id)
    if (!id) continue
    const source = text(r.source).toLowerCase() || 'unknown'
    const localPath = text(r.local_path) || text(r.path)
    // Older online fixtures omit category. Missing *source* never implies official.
    const category = localSources.has(source) || localPath ? 'local'
      : text(r.category).toLowerCase() || (source === 'online' && r.category === undefined ? 'official' : 'unknown')
    const status = text(r.status).toLowerCase()
    const available = (r.available === undefined || r.available === true) && (!status || status === 'valid')
    const unavailableReason = text(r.unavailable_reason)
    // The CLI can emit both local and online entries with the very same ID.
    const key = JSON.stringify([source, category, id, localPath])
    const prior = entries.get(key)
    if (prior && (!prior.available || available)) continue // conflicting duplicate: disabled wins
    entries.set(key, {
      id, name: text(r.name) || id, source, category, group: resolveSkillGroup(id, source, category),
      available, description: text(r.description),
      ...(status ? { status } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(localPath ? { localPath } : {}),
    })
  }
  const skills = [...entries.values()]
  if (result.skills.length && !skills.length) return failure(now, 'Invalid CLI skill entries')
  return {
    ok: true,
    count: skills.length,
    officialCount: skills.filter(s => s.source === 'online' && s.category === 'official').length,
    localCount: skills.filter(s => s.group === 'local').length,
    unmappedCount: skills.filter(s => s.group === 'other').length,
    skills, fetchedAt: now, error: null,
    ...(warnings.length ? { warnings } : {}),
  }
}

// A partial first result may revoke a default route but cannot activate an
// unobserved compatibility alias (e.g. the Mac browser skill on Windows).
const undiscoveredIds = new Set(Object.keys(OFFICIAL_SKILL_GROUP_MAP))
for (const route of Object.values<NativeSkillRoute>(NATIVE_SKILL_ROUTES)) {
  for (const ids of Object.values(route.variants)) {
    for (const alias of ids.slice(1)) undiscoveredIds.delete(alias)
  }
}

/**
 * No discovery is required to register the static tools. A successful list can
 * narrow their routes, never grant new ones. A live local namesake makes an
 * unqualified skill ID ambiguous, even if an official entry also exists.
 */
export function allowedOfficialSkillIds(view: DoubaoSkillsView, previous?: ReadonlySet<string>): Set<string> {
  const partial = !view.ok || view.stale || view.warnings?.some(w => /online skills are temporarily unavailable/i.test(w))
  const allowed = new Set(partial ? previous ?? undiscoveredIds : [])
  const blocked = new Set<string>()
  for (const s of view.skills) {
    const group = resolveSkillGroup(s.id, s.source, s.category)
    if (group === 'local' || group === 'other') {
      if (s.available) blocked.add(s.id)
    } else if (!s.available) blocked.add(s.id)
    else if (!partial) allowed.add(s.id)
  }
  for (const id of blocked) allowed.delete(id)
  return allowed
}

const SKILLS_CACHE_TTL_MS = 5 * 60_000
const MAX_CACHE_SCOPES = 16
interface SkillCacheEntry {
  /** Keep the effective restrictions with the view, including for partial replay. */
  snapshot?: { view: DoubaoSkillsView; allowed: ReadonlySet<string> }
  pending?: Promise<DoubaoSkillsView>
}
const cache = new Map<string, SkillCacheEntry>()
const listeners = new Map<string, Set<(view: DoubaoSkillsView) => void>>()

/** CLI discovery also includes project skills from its working directory. */
export function skillDirectoryKey(dirs: readonly string[]): string {
  return JSON.stringify([process.env.DSH_DOUBAO_CLI_CWD, process.env.DSH_DOUBAO_CLI_BIN ?? process.env.DOUBAO_CLI_BIN, dirs])
}

/** Passive only: never spawn the CLI at plugin startup or on a settings change. */
export function watchCliSkills(
  key: string, update: (view: DoubaoSkillsView, replayAllowed?: ReadonlySet<string>) => void,
): () => void {
  const subscribers = listeners.get(key) ?? new Set()
  listeners.set(key, subscribers)
  subscribers.add(update)
  const snapshot = cache.get(key)?.snapshot
  if (snapshot) update(structuredClone(snapshot.view), new Set(snapshot.allowed))
  return () => {
    subscribers.delete(update)
    if (!subscribers.size) listeners.delete(key)
  }
}

export function invalidateCliSkillsCache(): void {
  cache.clear() // pending requests lose ownership; not a grant to an attached tool
}

/** Cache successful responses only, scoped to the ordered, effective --skill-dir arguments. */
export async function listCliSkills(options: {
  extraSkillDirs?: readonly string[]
  force?: boolean
  now?: number
} = {}): Promise<DoubaoSkillsView> {
  const now = options.now ?? Date.now()
  const dirs = normalizeSkillDirs(options.extraSkillDirs)
  const key = skillDirectoryKey(dirs)
  const prior = cache.get(key)
  if (!options.force && prior) {
    if (prior.pending) return structuredClone(await prior.pending)
    const view = prior.snapshot?.view
    if (view && now >= view.fetchedAt && now - view.fetchedAt < SKILLS_CACHE_TTL_MS) return structuredClone(view)
  }
  const entry: SkillCacheEntry = prior?.snapshot ? { snapshot: prior.snapshot } : {}
  cache.delete(key)
  cache.set(key, entry)
  if (cache.size > MAX_CACHE_SCOPES) cache.delete(cache.keys().next().value!)
  const fetch = async (): Promise<DoubaoSkillsView> => {
    let view: DoubaoSkillsView
    try {
      const args = ['skill', 'list', ...dirs.flatMap(dir => ['--skill-dir', dir]), '--json']
      const { stdout } = await execCliJson(args, { timeoutMs: 25_000 })
      view = parseCliSkillsJson(stdout, now)
    } catch {
      // Don't forward arbitrary CLI stderr (account details, local paths) to the client.
      view = failure(now, 'CLI skill list failed')
    }
    if (!view.ok) return entry.snapshot ? { ...entry.snapshot.view, error: view.error, stale: true } : view
    if (cache.get(key) === entry) {
      entry.snapshot = { view, allowed: allowedOfficialSkillIds(view, entry.snapshot?.allowed) }
      for (const update of [...listeners.get(key) ?? []]) update(structuredClone(view))
    }
    return view
  }
  entry.pending = fetch()
  try {
    return structuredClone(await entry.pending)
  } finally {
    delete entry.pending
    if (!entry.snapshot && cache.get(key) === entry) cache.delete(key)
  }
}
