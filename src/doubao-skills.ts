/**
 * Official Doubao CLI skill catalog & `--skill-dir` bridge.
 *
 * Wraps `doubao skill list [--skill-dir <dir>...] --json`, maps all 31 official
 * online Doubao skills into the plugin's 7 capability groups (3 safe default-on
 * groups + 4 opt-in groups), and separates local user skills cleanly.
 *
 * @module dsh-connect-doubao/skills
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { execCliJson } from './doubao-cli-upstream.ts'
import type { DoubaoSkillGroupId } from './doubao-config.ts'

export type DoubaoSkillCategory = DoubaoSkillGroupId | 'local' | 'other'

export interface DoubaoCliSkillEntry {
  id: string
  name: string
  source: 'online' | 'user' | 'extra' | string
  category: string
  group: DoubaoSkillCategory
  available: boolean
  description: string
  localPath?: string
}

export interface DoubaoSkillsView {
  ok: boolean
  count: number
  officialCount: number
  localCount: number
  skills: DoubaoCliSkillEntry[]
  fetchedAt: number
  error: string | null
}

/** Verified mapping of official online Doubao skills (`doubao 2.42.1`) to plugin groups. */
export const OFFICIAL_SKILL_GROUP_MAP: Readonly<Record<string, DoubaoSkillGroupId>> = {
  // Visual & AV Creation (default on)
  'seedance-25': 'creative',
  'seed-music-doubao': 'creative',
  'doubao-creative-design': 'creative',
  'doubao-creative-video': 'creative',
  'doubao-visualization': 'creative',

  // AI MediaKit & Audio (default on)
  'byted-mediakit-image': 'mediakit',
  'byted-mediakit-video': 'mediakit',
  'doubao-record': 'mediakit',

  // Office Documents (default on)
  'ppt': 'office',
  'word': 'office',
  'word-document-processing': 'office',
  'pdf': 'office',
  'sheet': 'office',
  'html': 'office',

  // Lark / Feishu Suite (opt-in)
  'lark-doc': 'lark',
  'lark-base': 'lark',
  'lark-wiki': 'lark',
  'lark-drive': 'lark',
  'lark-whiteboard': 'lark',
  'lark-meeting': 'lark',
  'lark-meeting-realtime': 'lark',
  'lark-task': 'lark',
  'lark-markdown': 'lark',
  'doubao-enterprise-search': 'lark',

  // Real Browser Automation (opt-in)
  'browser-use-automation': 'browser',
  'browser-use-automation-mac': 'browser',

  // Cloud Cron Scheduler (opt-in)
  'doubao-cron-scheduler': 'cron',

  // Gift Card Redemption (opt-in)
  'gift-card-redemption': 'giftcard',
}

/** Classify any upstream skill into its capability group. */
export function resolveSkillGroup(id: string, source: string): DoubaoSkillCategory {
  const mapped = OFFICIAL_SKILL_GROUP_MAP[id]
  if (mapped !== undefined) return mapped
  if (source === 'user' || source === 'extra') return 'local'
  return 'other'
}

/** Build validated `--skill-dir <dir>` CLI flag pairs for existing directories. */
export function buildSkillDirArgs(extraSkillDirs: readonly string[] | undefined): string[] {
  if (!Array.isArray(extraSkillDirs) || extraSkillDirs.length === 0) return []
  const args: string[] = []
  const seen = new Set<string>()
  for (const raw of extraSkillDirs) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const resolved = resolve(trimmed)
    if (seen.has(resolved)) continue
    if (!existsSync(resolved)) continue
    seen.add(resolved)
    args.push('--skill-dir', resolved)
  }
  return args
}

const SKILLS_CACHE_TTL_MS = 5 * 60_000
let skillsMemo: { key: string; at: number; view: DoubaoSkillsView } | undefined

export function invalidateCliSkillsCache(): void {
  skillsMemo = undefined
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.replace(/^\uFEFF/, '').trim()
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
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    const t = line.trim()
    if (t.startsWith('{')) {
      const obj = tryParse(t)
      if (obj) return obj
    }
  }
  return undefined
}

/** Parse raw `doubao skill list --json` output into a normalized view (pure). */
export function parseCliSkillsJson(stdout: string, now = Date.now()): DoubaoSkillsView {
  const parsed = extractJsonObject(stdout)
  const result = parsed?.['result'] as { skills?: unknown[] } | undefined
  const rawList = Array.isArray(result?.skills) ? result.skills : []
  const skills: DoubaoCliSkillEntry[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    if (item === null || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const id = typeof r['id'] === 'string' ? r['id'].trim() : ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const source = typeof r['source'] === 'string' ? r['source'] : 'online'
    const category = typeof r['category'] === 'string' ? r['category'] : (source === 'online' ? 'official' : 'local')
    const name = typeof r['name'] === 'string' && r['name'].trim() !== '' ? r['name'].trim() : id
    const description = typeof r['description'] === 'string' ? r['description'].trim() : ''
    const localPath = typeof r['local_path'] === 'string' ? r['local_path'] : (typeof r['path'] === 'string' ? r['path'] : undefined)
    skills.push({
      id,
      name,
      source,
      category,
      group: resolveSkillGroup(id, source),
      available: r['available'] !== false && r['status'] !== 'invalid',
      description,
      ...(localPath !== undefined ? { localPath } : {}),
    })
  }
  const officialCount = skills.filter((s) => s.source === 'online').length
  const localCount = skills.length - officialCount
  return {
    ok: true,
    count: skills.length,
    officialCount,
    localCount,
    skills,
    fetchedAt: now,
    error: null,
  }
}

/** Fetch live skills list from official Doubao CLI (`doubao skill list --json`). */
export async function listCliSkills(options: {
  extraSkillDirs?: readonly string[]
  force?: boolean
  now?: number
} = {}): Promise<DoubaoSkillsView> {
  const now = options.now ?? Date.now()
  const dirArgs = buildSkillDirArgs(options.extraSkillDirs)
  const key = dirArgs.join('|')
  if (!options.force && skillsMemo !== undefined && skillsMemo.key === key && now - skillsMemo.at < SKILLS_CACHE_TTL_MS) {
    return skillsMemo.view
  }
  try {
    const { stdout } = await execCliJson(['skill', 'list', ...dirArgs, '--json'], { timeoutMs: 25_000 })
    const view = parseCliSkillsJson(stdout, now)
    skillsMemo = { key, at: now, view }
    return view
  } catch (error: unknown) {
    const message = ((error as Error)?.message ?? 'skill list failed').slice(0, 220)
    if (skillsMemo !== undefined && skillsMemo.key === key) {
      return { ...skillsMemo.view, error: message }
    }
    return {
      ok: false,
      count: 0,
      officialCount: 0,
      localCount: 0,
      skills: [],
      fetchedAt: now,
      error: message,
    }
  }
}
