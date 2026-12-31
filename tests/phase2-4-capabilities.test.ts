/**
 * Phase 2-4 comprehensive test suite:
 *   - Official + local CLI skills discovery & `--skill-dir` validation
 *   - Multi-modal artifact sniffer, URL extractor & SHA-256 harvester
 *   - Live task tracker, Plan approval & Goal state management
 *   - Native DSH tool registration (`attachDoubaoDshTools`) with dynamic safety boundary & two-step gift card guard
 *   - Cross-device cloud sessions parsing, Markdown export & CLI service/diagnostics parser
 *   - Host routes `/skills`, `/tasks`, `/cloud-sessions`, `/system` (auth: 'required' & write guard)
 *   - Client L3 Conditional Context Banner (`DoubaoContextBanner` + `conversation.input.above` slot)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        const slot = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
          setter: (next: unknown) => {
            slot.value = typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(slot.value)
              : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})

vi.mock('react-dom', () => ({
  createPortal: (children: unknown) => children,
}))

import {
  buildSkillDirArgs,
  parseCliSkillsJson,
  resolveSkillGroup,
} from '../src/doubao-skills.ts'
import {
  downloadAndPersistArtifacts,
  extractArtifactUrls,
  sniffArtifactType,
} from '../src/doubao-artifacts.ts'
import { DoubaoTaskTracker } from '../src/doubao-tasks.ts'
import { attachDoubaoDshTools, type DshToolDescriptor } from '../src/doubao-dsh-tools.ts'
import { formatExportMarkdown, parseCloudSessionsJson } from '../src/doubao-cloud-sessions.ts'
import { parseServiceStatusText } from '../src/doubao-service.ts'
import {
  DOUBAO_CLOUD_SESSIONS_PATH,
  DOUBAO_SKILLS_PATH,
  DOUBAO_SYSTEM_PATH,
  DOUBAO_TASKS_PATH,
  WRITE_HEADER,
  registerDoubaoCloudSessionsRoute,
  registerDoubaoSkillsRoute,
  registerDoubaoSystemRoute,
  registerDoubaoTasksRoute,
} from '../src/doubao-status.ts'
import { apply as applyClient } from '../src/client/index.ts'
import { insertPromptIntoComposer } from '../src/client/composer-insert.ts'
import {
  DoubaoContextBanner,
  setDoubaoTasksSnapshotForTests,
} from '../src/client/DoubaoContextBanner.tsx'
import { setDoubaoPointsSnapshotForTests } from '../src/client/DoubaoPointsControl.tsx'
import { translator, zh } from '../src/client/locales.ts'
import type { DoubaoSkillGroupId } from '../src/doubao-config.ts'

const t = translator(zh)

interface ElementNode {
  type?: unknown
  props?: Record<string, unknown>
}

function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object') {
    const el = node as ElementNode
    return collectText(el.props?.children)
  }
  return ''
}

function findNodes(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, out)
    return out
  }
  const el = node as ElementNode
  if (predicate(el)) out.push(el)
  if (el.props?.children !== undefined) findNodes(el.props.children, predicate, out)
  return out
}

interface MockResState {
  status: number
  body: Record<string, unknown>
}

function makeReq(method: 'GET' | 'POST', body?: unknown, writeHeader = true, url = '/'): IncomingMessage {
  const headers: Record<string, string> = {
    host: '127.0.0.1:4310',
    'content-type': 'application/json',
    ...(method === 'POST' && writeHeader ? { [WRITE_HEADER]: '1' } : {}),
  }
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  return Object.assign({ method, url, headers }, {
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }) as unknown as IncomingMessage
}

function makeRes(): { res: ServerResponse; state: MockResState } {
  const state: MockResState = { status: 0, body: {} }
  const res = {
    writeHead(status: number) {
      state.status = status
      return res
    },
    end(raw?: string) {
      if (raw) {
        try { state.body = JSON.parse(raw) as Record<string, unknown> } catch { /* noop */ }
      }
      return res
    },
  } as unknown as ServerResponse
  return { res, state }
}

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-doubao-p24-'))
  stateHooks.length = 0
  stateCursor = 0
})

afterEach(() => {
  setDoubaoTasksSnapshotForTests(undefined)
  setDoubaoPointsSnapshotForTests(undefined)
  vi.restoreAllMocks()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('Phase 2: official & local skills catalog (`doubao-skills.ts`)', () => {
  it('parses CLI skills JSON, maps official groups accurately, and separates local skills', () => {
    const raw = JSON.stringify({
      ok: true,
      result: {
        skills: [
          { id: 'seedance-25', name: 'Seedance 2.5', source: 'online', description: 'Flagship video' },
          { id: 'byted-mediakit-video', name: 'MediaKit Video', source: 'online', description: 'Video edit' },
          { id: 'ppt', name: 'PPT', source: 'online', description: 'Slides' },
          { id: 'lark-doc', name: 'Lark Doc', source: 'online', description: 'Cloud doc' },
          { id: 'browser-use-automation', name: 'Browser', source: 'online', description: 'Web agent' },
          { id: 'doubao-cron-scheduler', name: 'Cron', source: 'online', description: 'Cron' },
          { id: 'gift-card-redemption', name: 'GiftCard', source: 'online', description: 'Redeem' },
          { id: 'my-local-skill', name: 'My Local', source: 'user', local_path: '/tmp/my-local' },
          { id: 'ppt', name: 'PPT Dup', source: 'online' },
        ],
      },
    })

    const view = parseCliSkillsJson(raw, 1_700_000_000_000)
    expect(view.ok).toBe(true)
    expect(view.count).toBe(8)
    expect(view.officialCount).toBe(7)
    expect(view.localCount).toBe(1)

    const byId = new Map(view.skills.map((s) => [s.id, s]))
    expect(byId.get('seedance-25')?.group).toBe('creative')
    expect(byId.get('byted-mediakit-video')?.group).toBe('mediakit')
    expect(byId.get('ppt')?.group).toBe('office')
    expect(byId.get('lark-doc')?.group).toBe('lark')
    expect(byId.get('browser-use-automation')?.group).toBe('browser')
    expect(byId.get('doubao-cron-scheduler')?.group).toBe('cron')
    expect(byId.get('gift-card-redemption')?.group).toBe('giftcard')
    expect(byId.get('my-local-skill')?.group).toBe('local')
    expect(resolveSkillGroup('unknown-online', 'online')).toBe('other')
  })

  it('builds validated `--skill-dir` arguments only for existing deduplicated paths', () => {
    const dirA = join(tempDir, 'skills-a')
    const dirB = join(tempDir, 'skills-b')
    mkdirSync(dirA)
    mkdirSync(dirB)
    const missing = join(tempDir, 'does-not-exist')

    const args = buildSkillDirArgs([dirA, '', missing, dirA, dirB])
    expect(args).toEqual(['--skill-dir', realpathSync.native(dirA), '--skill-dir', realpathSync.native(dirB)])
  })
})

describe('Phase 2: universal multi-modal artifact harvester (`doubao-artifacts.ts`)', () => {
  it('sniffs PNG, MP4, MP3, WAV, PDF, PPTX, HTML, and SVG accurately', () => {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64)])
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64)])
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)])
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(64)])
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64)])
    const pptx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('ppt/slides/slide1.xml'), Buffer.alloc(64)])
    const html = Buffer.from('<!DOCTYPE html><html><body><h1>Chart</h1></body></html>')
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>')

    expect(sniffArtifactType(png)).toEqual({ kind: 'image', ext: 'png' })
    expect(sniffArtifactType(mp4)).toEqual({ kind: 'video', ext: 'mp4' })
    expect(sniffArtifactType(mp3)).toEqual({ kind: 'audio', ext: 'mp3' })
    expect(sniffArtifactType(wav)).toEqual({ kind: 'audio', ext: 'wav' })
    expect(sniffArtifactType(pdf)).toEqual({ kind: 'document', ext: 'pdf' })
    expect(sniffArtifactType(pptx)).toEqual({ kind: 'document', ext: 'pptx' })
    expect(sniffArtifactType(html)).toEqual({ kind: 'web', ext: 'html' })
    expect(sniffArtifactType(svg)).toEqual({ kind: 'web', ext: 'svg' })
  })

  it('extracts deduplicated Doubao CDN URLs and harvests with SHA-256 dedup + targetDir copy', async () => {
    const text = '视频已生成：https://aka.doubaocdn.com/s/ABC123 预览图 https://p3-flow-imagex-sign.byteimg.com/rc_gen/demo.png'
    const urls = extractArtifactUrls(text, [{ tool_result: 'https://aka.doubaocdn.com/s/ABC123' }])
    expect(urls).toEqual([
      'https://aka.doubaocdn.com/s/ABC123',
      'https://p3-flow-imagex-sign.byteimg.com/rc_gen/demo.png',
    ])

    const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(5_000, 0x41)])
    const rootDir = join(tempDir, 'artifacts-root')
    const targetDir = join(tempDir, 'user-output')

    const fakeFetch = vi.fn(async () => new Response(mp4Bytes, {
      status: 200,
      headers: { 'content-type': 'video/mp4' },
    })) as unknown as typeof fetch

    const saved = await downloadAndPersistArtifacts(
      ['https://aka.doubaocdn.com/s/VID1', 'https://aka.doubaocdn.com/s/VID2'],
      {
        expectedKinds: ['video'],
        rootDir,
        targetDir,
        fetchImpl: fakeFetch,
      },
    )

    expect(saved).toHaveLength(1)
    expect(saved[0]!.kind).toBe('video')
    expect(saved[0]!.ext).toBe('mp4')
    expect(saved[0]!.localPath.startsWith(targetDir)).toBe(true)
    expect(existsSync(saved[0]!.localPath)).toBe(true)
  })
})

describe('Phase 2: native DSH tool registration (`doubao-dsh-tools.ts`) & task tracker', () => {
  it('registers ONLY enabled groups, dynamically re-syncs, and enforces giftcard two-step confirmation', async () => {
    const registered = new Map<string, DshToolDescriptor>()
    let groups: DoubaoSkillGroupId[] = ['creative', 'mediakit', 'office']
    const prompts: string[] = []

    const fakeCtx = {
      inject(names: string[], cb: (child: never) => void) {
        if (names.includes('tools')) {
          cb({
            tools: {
              register(tool: DshToolDescriptor) {
                registered.set(tool.name, tool)
                return () => { registered.delete(tool.name) }
              },
            },
          } as never)
        }
      },
    }

    const controller = attachDoubaoDshTools(fakeCtx, {
      getEnabledGroups: () => groups,
      getExtraSkillDirs: () => [],
      runSkill: async (input) => {
        prompts.push(input.prompt)
        return { text: 'OK', artifacts: [] }
      },
    })

    expect([...registered.keys()].sort()).toEqual([
      'doubao_generate_image',
      'doubao_generate_music',
      'doubao_generate_video',
      'doubao_mediakit',
      'doubao_office_doc',
      'doubao_visualize',
    ])
    expect(registered.has('doubao_lark_action')).toBe(false)
    expect(registered.has('doubao_browser_agent')).toBe(false)
    expect(registered.has('doubao_cron')).toBe(false)
    expect(registered.has('doubao_redeem_gift_card')).toBe(false)

    groups = ['creative', 'mediakit', 'office', 'lark', 'giftcard']
    controller.sync()
    expect(registered.has('doubao_lark_action')).toBe(true)
    expect(registered.has('doubao_redeem_gift_card')).toBe(true)

    const giftTool = registered.get('doubao_redeem_gift_card')!
    await giftTool.execute({ code: 'TEST-CODE-123' })
    expect(prompts[0]).toContain('严禁直接执行兑换')

    await giftTool.execute({ code: 'TEST-CODE-123', confirm: true })
    expect(prompts[1]).toContain('正式兑换礼品卡')

    const imgTool = registered.get('doubao_generate_image')!
    await imgTool.execute({
      prompt: '将参考图转换为油画风格',
      referenceImages: 'C:\\tmp\\ref1.png\nhttps://example.com/ref2.jpg',
      modelVersion: 'seedream_5.5',
    })
    expect(prompts[2]).toContain('FileBatchUpload')
    expect(prompts[2]).toContain('image_edit')
    expect(prompts[2]).toContain('C:\\tmp\\ref1.png')
    expect(prompts[2]).toContain('https://example.com/ref2.jpg')
    expect(prompts[2]).toContain('seedream_5.5')

    controller.dispose()
    expect(registered.size).toBe(0)
  })

  it('tracks running tasks, aborts signal on cancel, and manages Plan/Goal state', () => {
    const tracker = new DoubaoTaskTracker()
    const handle = tracker.start('video', 'Seedance 2.5 视频生成')
    expect(tracker.snapshot().activeTasks).toHaveLength(1)
    expect(handle.signal.aborted).toBe(false)

    expect(tracker.cancel(handle.id)).toBe(true)
    expect(handle.signal.aborted).toBe(true)
    expect(tracker.snapshot().activeTasks).toHaveLength(0)
    expect(tracker.snapshot().recentTasks[0]?.status).toBe('cancelled')

    tracker.setPendingPlan({ sessionId: 'sess_1', summary: '重构鉴权模块', updatedAt: Date.now() })
    tracker.setActiveGoal({ sessionId: 'sess_2', objective: '补全全链路单测', startedAt: Date.now() })
    expect(tracker.snapshot().pendingPlan?.sessionId).toBe('sess_1')
    expect(tracker.snapshot().activeGoal?.sessionId).toBe('sess_2')

    tracker.dispose()
    expect(tracker.snapshot().pendingPlan).toBeNull()
    expect(tracker.snapshot().activeGoal).toBeNull()
  })
})

describe('Phase 3-4: cloud sessions, CLI service parser & secured HTTP routes', () => {
  it('parses cloud session lists, formats Markdown exports, and parses service status output', () => {
    const listView = parseCloudSessionsJson(JSON.stringify({
      result: {
        count: 2,
        next_cursor: 'cur_2',
        has_more: true,
        sessions: [
          { session_id: 's_100', title: '前端架构评审', updated_at: '2026-12-30 09:00', cwd: 'D:\\repo' },
          { session_id: 's_101', title: 'Seedance 脚本', updated_at: '2026-12-29 21:15' },
        ],
      },
    }))
    expect(listView.ok).toBe(true)
    expect(listView.sessions).toHaveLength(2)
    expect(listView.hasMore).toBe(true)
    expect(listView.nextCursor).toBe('cur_2')

    const md = formatExportMarkdown('s_100', [
      { query: '请审查这段代码', response: '整体结构良好，建议补充超时控制。' },
    ])
    expect(md).toContain('s_100')
    expect(md).toContain('请审查这段代码')
    expect(md).toContain('建议补充超时控制')

    const running = parseServiceStatusText('服务状态：运行中\nPID: 12840\n运行时长: 2h 15m')
    expect(running.running).toBe(true)
    expect(running.pid).toBe(12840)
    expect(running.uptimeText).toBe('2h 15m')

    const stopped = parseServiceStatusText('服务未运行 (stopped)')
    expect(stopped.running).toBe(false)
    expect(parseServiceStatusText('Service: inactive').running).toBe(false)
    expect(parseServiceStatusText('Service: not active').running).toBe(false)
    expect(parseServiceStatusText('Service: active (running)').running).toBe(true)
  })

  it('registers /skills, /tasks, /cloud-sessions, and /system with auth:required and write-header checks', async () => {
    const routes = new Map<string, { auth?: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }>()
    const webCtx = {
      webServer: {
        register(r: { path: string; auth?: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          routes.set(r.path, { auth: r.auth, handler: r.handler })
          return () => { routes.delete(r.path) }
        },
      },
    }

    const tracker = new DoubaoTaskTracker()
    const taskHandle = tracker.start('image', 'Seedream 生图')
    tracker.setPendingPlan({ sessionId: 'p1', summary: '分 3 步实施', updatedAt: Date.now() })

    registerDoubaoSkillsRoute(webCtx, {
      list: async () => ({
        ok: true, count: 1, officialCount: 1, localCount: 0,
        skills: [{ id: 'ppt', name: 'PPT', source: 'online', category: 'official', group: 'office', available: true, description: '' }],
        fetchedAt: Date.now(), error: null,
      }),
    })
    registerDoubaoTasksRoute(webCtx, {
      tracker,
      approvePlan: async () => ({ ok: true, text: 'done', error: null }),
    })
    registerDoubaoCloudSessionsRoute(webCtx, {
      list: async () => ({ ok: true, count: 1, sessions: [{ sessionId: 's1', title: 'Demo', updatedAt: '', cwd: null }], nextCursor: null, hasMore: false, error: null }),
      exportSession: async (id) => ({ ok: true, sessionId: id, turns: [], markdown: `### ${id}`, error: null }),
    })
    registerDoubaoSystemRoute(webCtx, {
      status: async () => ({ ok: true, running: true, pid: 42, uptimeText: '1m', summary: '运行中', checkedAt: Date.now() }),
      diagnostic: async () => ({
        ok: true, generatedAt: Date.now(), cliInstalled: true, cliLoggedIn: true, cliVersion: '2.42.1',
        authProbeMs: 120, service: { ok: true, running: true, pid: 42, uptimeText: '1m', summary: '运行中', checkedAt: Date.now() },
        acpPoolActive: 1, acpPoolMax: 3, notes: ['CLI OK'],
      }),
    })

    for (const p of [DOUBAO_SKILLS_PATH, DOUBAO_TASKS_PATH, DOUBAO_CLOUD_SESSIONS_PATH, DOUBAO_SYSTEM_PATH]) {
      expect(routes.get(p)?.auth).toBe('required')
    }

    const skRes = makeRes()
    await routes.get(DOUBAO_SKILLS_PATH)!.handler(makeReq('GET'), skRes.res)
    expect(skRes.state.status).toBe(200)
    expect(skRes.state.body.officialCount).toBe(1)

    const forbidden = makeRes()
    await routes.get(DOUBAO_TASKS_PATH)!.handler(makeReq('POST', { action: 'cancel', id: taskHandle.id }, false), forbidden.res)
    expect(forbidden.state.status).toBe(403)

    const cancelRes = makeRes()
    await routes.get(DOUBAO_TASKS_PATH)!.handler(makeReq('POST', { action: 'cancel', id: taskHandle.id }), cancelRes.res)
    expect(cancelRes.state.status).toBe(200)
    expect(cancelRes.state.body.cancelled).toBe(true)

    const approveRes = makeRes()
    await routes.get(DOUBAO_TASKS_PATH)!.handler(makeReq('POST', { action: 'approve-plan', sessionId: 'p1', updatedAt: tracker.snapshot().pendingPlan!.updatedAt }), approveRes.res)
    expect(approveRes.state.status).toBe(200)
    expect(tracker.snapshot().pendingPlan).toBeNull()

    const expRes = makeRes()
    await routes.get(DOUBAO_CLOUD_SESSIONS_PATH)!.handler(makeReq('POST', { action: 'export', sessionId: 's1' }), expRes.res)
    expect(expRes.state.status).toBe(200)
    expect(expRes.state.body.markdown).toBe('### s1')

    const diagRes = makeRes()
    await routes.get(DOUBAO_SYSTEM_PATH)!.handler(makeReq('POST', { action: 'diagnostic' }), diagRes.res)
    expect(diagRes.state.status).toBe(200)
    expect(diagRes.state.body.cliVersion).toBe('2.42.1')
  })
})

describe('Phase 3: L3 Conditional Context Banner (`DoubaoContextBanner.tsx`)', () => {
  it('registers `conversation.input.above` slot from client entry', () => {
    const registered: Array<{ name: string; id?: string; order?: number }> = []
    const fakeCtx = {
      effect: (fn: () => void) => { fn() },
      locale: {
        register: () => () => {},
        bind: () => t,
      },
      get: () => undefined,
      slots: {
        inject: (_name: string, cb: () => void) => { cb() },
        register: (opts: { name: string; id?: string; order?: number }) => {
          registered.push(opts)
          return () => {}
        },
      },
    }
    applyClient(fakeCtx as never)
    expect(registered.find((r) => r.name === 'conversation.input.above')).toMatchObject({
      name: 'conversation.input.above',
      id: 'doubao-context-banner',
      order: 50,
    })
  })

  it('returns null when idle and renders prioritized task/plan/goal/low-points banners on demand', async () => {
    const postedBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postedBodies.push(JSON.parse(String(init.body ?? '{}')))
      }
      return new Response(JSON.stringify({
        ok: true,
        snapshot: { ok: true, activeTasks: [], recentTasks: [], pendingPlan: null, activeGoal: null, updatedAt: Date.now() },
      }), { status: 200 })
    }))

    const renderBanner = (provider = 'doubao') => {
      stateCursor = 0
      return DoubaoContextBanner({
        sessionId: 's1',
        useProjection: () => ({ next: { provider, model: '9' } }),
        t,
      })
    }

    // Idle state -> null (zero DOM / zero height)
    expect(renderBanner('deepseek')).toBeNull()
    expect(renderBanner('doubao')).toBeNull()

    // Priority 1: Active task supersedes pending plan
    setDoubaoTasksSnapshotForTests({
      ok: true,
      activeTasks: [{
        id: 't1', kind: 'video', label: 'Seedance 2.5 视频生成',
        startedAt: Date.now() - 12_000, endedAt: null, elapsedMs: 12_000, status: 'running', detail: null,
      }],
      recentTasks: [],
      pendingPlan: { sessionId: 'p1', summary: 'Lower priority plan', updatedAt: Date.now() },
      activeGoal: null,
      updatedAt: Date.now(),
    })
    const taskTree = renderBanner()
    expect((taskTree as ElementNode).props?.['data-banner-kind']).toBe('task')
    expect(collectText(taskTree)).toContain('Seedance 2.5 视频生成')

    // Invoke Cancel button -> POST /tasks { action: 'cancel', id: 't1' }
    const cancelBtn = findNodes(taskTree, (el) => el.type === 'button')[0]!
    ;(cancelBtn.props?.onClick as () => void)()
    await new Promise((r) => setTimeout(r, 0))
    expect(postedBodies[0]).toEqual({ action: 'cancel', id: 't1' })
    expect(renderBanner()).toBeNull()

    // Priority 2: Pending Plan
    setDoubaoTasksSnapshotForTests({
      ok: true,
      activeTasks: [],
      recentTasks: [],
      pendingPlan: { sessionId: 'p1', summary: '优化数据库索引', updatedAt: Date.now() },
      activeGoal: null,
      updatedAt: Date.now(),
    })
    const planTree = renderBanner()
    expect((planTree as ElementNode).props?.['data-banner-kind']).toBe('plan')
    expect(collectText(planTree)).toContain('优化数据库索引')
    expect(collectText(planTree)).toContain('批准执行')

    // Priority 3: Active Goal
    setDoubaoTasksSnapshotForTests({
      ok: true,
      activeTasks: [],
      recentTasks: [],
      pendingPlan: null,
      activeGoal: { sessionId: 'g1', objective: '自动化全回归测试', startedAt: Date.now() },
      updatedAt: Date.now(),
    })
    const goalTree = renderBanner()
    expect((goalTree as ElementNode).props?.['data-banner-kind']).toBe('goal')
    expect(collectText(goalTree)).toContain('自动化全回归测试')

    // Priority 4: Critical low points (<= 5%) on Doubao model only
    setDoubaoTasksSnapshotForTests({
      ok: true, activeTasks: [], recentTasks: [], pendingPlan: null, activeGoal: null, updatedAt: Date.now(),
    })
    setDoubaoPointsSnapshotForTests({
      ok: true,
      profile: 'mock',
      plan: '标准套餐',
      exhausted: false,
      available: 20,
      remainingPoints: 20,
      windows: {
        package: {
          usedPercent: 97, remainingPercent: 3, resetsAt: null, resetsInMs: null,
          label: null, startsOnUse: false, usedAmount: 980, totalAmount: 1000,
        },
        fiveHour: null,
        weekly: null,
        incentive: [],
      },
      fetchedAt: Date.now(),
      error: null,
    })
    const lowTree = renderBanner('doubao')
    expect((lowTree as ElementNode).props?.['data-banner-kind']).toBe('low-points')
    expect(collectText(lowTree)).toContain('3%')
    expect(renderBanner('deepseek')).toBeNull()
  })

  it('skips hidden 0px/1px helper textareas, prefers anchor composer, supports rich editors & execCommand copy fallback', async () => {
    // 1) Hidden 1x20 measurement textarea below real composer MUST be skipped
    const hiddenDecoy = {
      tagName: 'TEXTAREA',
      className: 'xterm-helper-textarea',
      value: '',
      closest: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 900, width: 1, height: 20 }),
      dispatchEvent: () => true,
      focus: () => {},
      setSelectionRange: () => {},
    }
    let trackerResetTo: string | undefined
    const realComposer = {
      tagName: 'TEXTAREA',
      className: 'chat-composer-input',
      value: '已有草稿',
      _valueTracker: { setValue: (v: string) => { trackerResetTo = v } },
      closest: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 550, width: 620, height: 72 }),
      dispatchEvent: () => true,
      focus: () => {},
      setSelectionRange: () => {},
    }
    const fakeAnchor = {
      parentElement: {
        parentElement: null,
        querySelectorAll: (sel: string) => sel === '*' ? [] : [hiddenDecoy, realComposer],
      },
    } as unknown as HTMLElement

    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => sel === '*' ? [] : [hiddenDecoy, realComposer],
      execCommand: () => false,
    })

    const res1 = await insertPromptIntoComposer('SeedMusic 模板', { anchorEl: fakeAnchor })
    expect(res1).toBe('inserted')
    expect(hiddenDecoy.value).toBe('')
    expect(realComposer.value).toBe('已有草稿\nSeedMusic 模板')
    expect(trackerResetTo).toBe('已有草稿')

    // 2) CodeMirror 6 `.cm-content` rich editor uses direct `cmView.view.dispatch`
    let cmDispatched: unknown
    const cmEditable = {
      tagName: 'DIV',
      className: 'cm-content',
      textContent: '',
      cmView: {
        view: {
          state: { doc: { length: 0 } },
          dispatch: (tr: unknown) => { cmDispatched = tr },
          focus: () => {},
        },
      },
      closest: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 500, width: 600, height: 80 }),
      dispatchEvent: () => true,
      focus: () => {},
    }
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => sel === '*' ? [] : [cmEditable],
      execCommand: () => false,
    })
    const res2 = await insertPromptIntoComposer('Seedance 2.5 视频')
    expect(res2).toBe('inserted')
    expect(cmDispatched).toEqual({
      changes: { from: 0, to: 0, insert: 'Seedance 2.5 视频' },
      selection: { anchor: 'Seedance 2.5 视频'.length },
    })

    // 3) Clipboard fallback uses hidden textarea + execCommand('copy') when navigator.clipboard rejects
    let copiedText = ''
    const tempEl = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute: () => {},
      focus: () => {},
      select: () => { copiedText = tempEl.value },
      remove: () => {},
    }
    vi.stubGlobal('navigator', {
      clipboard: { writeText: async () => { throw new Error('NotAllowedError') } },
    })
    vi.stubGlobal('document', {
      querySelectorAll: () => [],
      body: { appendChild: () => {} },
      createElement: () => tempEl,
      execCommand: (cmd: string) => cmd === 'copy',
    })
    const res3 = await insertPromptIntoComposer('兜底剪贴板内容')
    expect(res3).toBe('copied')
    expect(copiedText).toBe('兜底剪贴板内容')

    // 4) Async-reconciling rich editor (e.g. Lexical/ProseMirror that prevents default & updates asynchronously)
    // MUST receive the template EXACTLY ONCE, never 2x or 3x!
    let insertCount = 0
    const listeners = new Map<string, Set<(ev: Event) => void>>()
    const asyncRichEditor = {
      tagName: 'DIV',
      className: 'ProseMirror',
      textContent: '',
      closest: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 500, width: 600, height: 80 }),
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        const set = listeners.get(type) ?? new Set()
        set.add(fn)
        listeners.set(type, set)
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: (ev: Event) => {
        if (ev.type === 'paste' || ev.type === 'beforeinput') {
          insertCount++
          ev.preventDefault()
          setTimeout(() => { asyncRichEditor.textContent += '模板内容' }, 0)
          return false
        }
        return true
      },
      focus: () => {},
    }
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => sel === '*' ? [] : [asyncRichEditor],
      execCommand: (_cmd: string, _ui?: boolean, val?: string) => {
        // Simulate Lexical/ProseMirror intercepting beforeinput with preventDefault + async commit
        const ev = new Event('beforeinput', { bubbles: true, cancelable: true })
        ev.preventDefault()
        for (const fn of listeners.get('beforeinput') ?? []) fn(ev)
        insertCount++
        setTimeout(() => { asyncRichEditor.textContent += String(val ?? '') }, 0)
        return false
      },
    })
    const res4 = await insertPromptIntoComposer('唯一模板内容')
    expect(res4).toBe('inserted')
    expect(insertCount).toBe(1)
    expect(asyncRichEditor.textContent).toBe('唯一模板内容')
  })
})
