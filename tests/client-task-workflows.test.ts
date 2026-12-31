import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOUBAO_TASKS_PATH, type DoubaoTasksSnapshotView } from '../src/client/contract.ts'
import {
  DoubaoContextBanner, refreshDoubaoTasks, setDoubaoTasksSnapshotForTests,
} from '../src/client/DoubaoContextBanner.tsx'
import { DoubaoComposerPointsControl } from '../src/client/DoubaoPointsControl.tsx'
import { en, translator, zh } from '../src/client/locales.ts'

// Exercise both slots without a browser, including the real external-store subscriptions.
const hooks = { card: [] as unknown[], banner: [] as unknown[] }
let slots: unknown[]
let cursor: number
let mount = false
const unmount: Array<() => void> = []
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: () => {}, useLayoutEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const state = slots
    const i = cursor++
    if (!(i in state)) state[i] = initial
    return [state[i], (value: unknown) => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
  },
  useSyncExternalStore: (subscribe: (fn: () => void) => () => void, read: () => unknown) => {
    if (mount) unmount.push(subscribe(() => {}))
    return read()
  },
}))
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

const t = translator(zh)
const host = 'DSH/项目 1+%'
const plan = { sessionId: 'cli-plan', updatedAt: 17, summary: '计划摘要' }
const goal = { sessionId: 'cli-goal', startedAt: 20, objective: '测试覆盖率' }
const native = {
  id: 'video-1', kind: 'video', label: '视频任务', status: 'running' as const,
  startedAt: 1, endedAt: null, elapsedMs: 3_000, detail: null,
}
function snapshot(fields: Partial<DoubaoTasksSnapshotView> = {}): DoubaoTasksSnapshotView {
  return { ok: true, activeTasks: [], recentTasks: [], pendingPlan: null, activeGoal: null, updatedAt: 30, ...fields }
}
const request = vi.fn<typeof fetch>()
const reply = (body: unknown, status = 200) => Response.json(body, { status })
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
function expectPost(index: number, body: unknown, sessionId = host) {
  const [url, init] = request.mock.calls[index]!
  expect(url).toBe(DOUBAO_TASKS_PATH)
  expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: {
    'content-type': 'application/json', 'x-dsh-doubao-write': '1',
  } })
  expect(new Headers(init?.headers).get('x-dsh-doubao-host')).toBe(sessionId ? encodeURIComponent(sessionId) : null)
  expect(JSON.parse(String(init!.body))).toEqual(body)
}

function render(which: keyof typeof hooks, sessionId: string | undefined, provider = 'doubao') {
  slots = hooks[which]
  cursor = 0
  const component = which === 'card' ? DoubaoComposerPointsControl : DoubaoContextBanner
  return component({ sessionId, t, useProjection: () => ({ next: { provider, model: '9' } }) })
}
const banner = (sessionId = host) => render('banner', sessionId, 'deepseek')
const card = (sessionId = host) => render('card', sessionId)
interface ElementNode {
  type: unknown
  props: {
    children?: unknown; disabled?: boolean; value?: string; maxLength?: number; type?: string; 'aria-haspopup'?: string
    onChange?: (event: { currentTarget: { value: string } }) => void
    onClick?: () => void
    onKeyDown?: (event: { key: string; stopPropagation: () => void; preventDefault: () => void }) => void
  }
}
function text(node: unknown): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string') return node
  return node && typeof node === 'object' ? text((node as ElementNode).props?.children) : ''
}
function nodes(node: unknown): ElementNode[] {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(nodes)
  const el = node as ElementNode
  return [el, ...nodes(el.props?.children)]
}
const button = (tree: unknown, label: string) => nodes(tree).find(el => el.type === 'button' && text(el) === label)!.props
const inputs = (tree: unknown) => nodes(tree).filter(el => el.type === 'textarea' || el.type === 'input').map(el => el.props)
function openSkills(id = host) {
  nodes(card(id)).find(el => el.props['aria-haspopup'] === 'dialog')!.props.onClick!()
  button(card(id), t('mini.tabSkills')).onClick!()
}
function type(input: ElementNode['props'], value: string) {
  input.onChange!({ currentTarget: { value } })
  input.onKeyDown?.({ key: 'Enter', stopPropagation: vi.fn(), preventDefault: vi.fn() })
}

beforeEach(() => {
  hooks.card.length = hooks.banner.length = 0
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(() => {
  mount = false
  for (const teardown of unmount.splice(0)) teardown()
  setDoubaoTasksSnapshotForTests(undefined)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Plan / Goal composer workflows', () => {
  it('submits only by explicit click, locks immediately, and rejects pre-write and older polls', async () => {
    openSkills()
    expect(text(card())).toMatch(/独立.*CLI.*积分/)
    const label = t('banner.startPlan')
    expect(button(card(), label)).toMatchObject({ type: 'button', disabled: true })
    type(inputs(card())[0]!, '  检查\n依赖  ')
    type(inputs(card())[1]!, '另一个草稿')
    expect(request).not.toHaveBeenCalled()
    const old = Promise.withResolvers<Response>()
    const post = Promise.withResolvers<Response>()
    request.mockReturnValueOnce(old.promise).mockReturnValueOnce(post.promise)
    const read = refreshDoubaoTasks(host)
    expect(request.mock.calls[0]![1]).toMatchObject({ method: 'GET', headers: { 'x-dsh-doubao-host': encodeURIComponent(host) } })
    const send = button(card(), label).onClick!
    send(); send()
    expect(request).toHaveBeenCalledTimes(2)
    expectPost(1, { action: 'start-plan', prompt: '检查\n依赖' })
    expect(button(card(), t('banner.setGoal')).disabled).toBe(true)
    const full = '完整计划\n第二行 <img src=x>'
    post.resolve(reply({ ok: true, text: full, snapshot: snapshot({ pendingPlan: plan }) }))
    await flush()
    old.resolve(reply(snapshot({ activeGoal: goal, updatedAt: 99 })))
    await read
    request.mockResolvedValueOnce(reply(snapshot({ updatedAt: 29 })))
    await refreshDoubaoTasks(host)
    expect(text(banner())).toContain(plan.summary)
    expect(text(banner())).toContain(full)
    expect(text(banner())).not.toContain(goal.objective)
    expect(inputs(card()).map(field => field.value)).toEqual(['', '另一个草稿'])
    expect(button(card(), label).disabled).toBe(true)
    button(banner(), t('banner.closeResult')).onClick!()
    expect(text(banner())).not.toContain(full)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('requires opening the full plan for this host and version, including after restoring a snapshot', async () => {
    const full = { ...plan, text: '第一步\n需要批准的完整计划' }
    const load = async (id: string, updatedAt: number) => {
      request.mockResolvedValueOnce(reply(snapshot({ pendingPlan: { ...full, updatedAt } })))
      await refreshDoubaoTasks(id)
    }
    await load(host, 17)
    expect(text(banner())).toContain(plan.summary)
    expect(text(banner())).not.toContain(full.text)
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(true)
    button(banner(), t('banner.viewPlan')).onClick!()
    expect(text(banner())).toContain(full.text)
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(false)
    await load('B', 17)
    expect(button(banner('B'), t('banner.approvePlan')).disabled).toBe(true)
    await load(host, 18)
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(true)
    expect(request.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('limits all inputs and keeps a separate single-flight cancel available during a CLI write', async () => {
    openSkills()
    expect(inputs(card()).map(field => field.maxLength)).toEqual([8000, 8000])
    type(inputs(card())[0]!, '我的计划')
    const post = Promise.withResolvers<Response>()
    request.mockReturnValueOnce(post.promise)
    button(card(), t('banner.startPlan')).onClick!()
    request.mockResolvedValueOnce(reply(snapshot({ activeTasks: [native] })))
    await refreshDoubaoTasks(host)
    const cancel = button(banner(), t('banner.cancelTask'))
    expect(cancel.disabled).toBe(false)
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot() }))
    cancel.onClick!(); cancel.onClick!()
    await flush()
    expectPost(2, { action: 'cancel', id: native.id })
    expect(button(card(), t('banner.startPlan')).disabled).toBe(true)
    post.resolve(reply({ ok: false, error: '已中止', snapshot: snapshot({ pendingPlan: plan, activeGoal: goal }) }))
    await flush()
    expect(text(banner())).toContain('已中止')
    expect(inputs(card())[0]!.value).toBe('我的计划')
    button(banner(), t('banner.editGoal')).onClick!()
    expect(inputs(banner())[0]).toMatchObject({ maxLength: 8000, value: goal.objective })
    button(banner(), t('banner.cancelEdit')).onClick!()
    button(banner(), t('banner.revisePlan')).onClick!()
    expect(inputs(banner())[0]!.maxLength).toBe(8000)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('keeps a rejected new goal distinct from a concurrent goal; updates and deletes with the CLI version', async () => {
    openSkills()
    type(inputs(card())[1]!, '  新目标 ')
    request.mockResolvedValueOnce(reply({ ok: false, error: '目标已存在', snapshot: snapshot({ activeGoal: goal }) }, 409))
    button(card(), t('banner.setGoal')).onClick!()
    await flush()
    expectPost(0, { action: 'set-goal', objective: '新目标' })
    expect(inputs(card())[1]!.value).toBe('  新目标 ')
    expect(button(card(), t('banner.setGoal')).disabled).toBe(true)
    expect(text(card())).toContain('目标已存在')
    expect(text(banner())).toContain('目标已存在')
    expect(text(banner())).toContain(goal.objective)
    expect(text(banner())).not.toContain('目标进行中')
    expect(en['banner.goalActive']).not.toMatch(/active|running/i)
    button(banner(), t('banner.editGoal')).onClick!()
    type(inputs(banner())[0]!, '  修改目标 ')
    expect(request).toHaveBeenCalledTimes(1)
    const nextGoal = { ...goal, objective: '修改目标', startedAt: 21 }
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot({ activeGoal: nextGoal }), text: '已重新设置' }))
    button(banner(), t('banner.updateGoal')).onClick!()
    await flush()
    expectPost(1, { action: 'set-goal', sessionId: goal.sessionId, startedAt: 20, objective: '修改目标' })
    expect(text(banner())).toContain('已重新设置')
    expect(inputs(banner())).toHaveLength(0)
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot(), text: '已删除' }))
    button(banner(), t('banner.deleteGoal')).onClick!()
    await flush()
    expectPost(2, { action: 'delete-goal', sessionId: goal.sessionId, startedAt: 21 })
    expect(text(banner())).toContain('已删除')
    expect(inputs(card())[1]!.value).toBe('  新目标 ')
  })

  it('retains failed feedback and sends the new plan version only after the user reviews it', async () => {
    request.mockResolvedValueOnce(reply(snapshot({ pendingPlan: plan })))
    await refreshDoubaoTasks(host)
    button(banner(), t('banner.revisePlan')).onClick!()
    type(inputs(banner())[0]!, ' 补充测试 ')
    expect(request).toHaveBeenCalledTimes(1)
    request.mockResolvedValueOnce(reply({ ok: false, error: 'CLI 拒绝', snapshot: snapshot({ pendingPlan: plan }) }))
    button(banner(), t('banner.submitRevise')).onClick!()
    await flush()
    expectPost(1, { action: 'revise-plan', sessionId: plan.sessionId, updatedAt: 17, feedback: '补充测试' })
    expect(text(banner())).toContain('CLI 拒绝')
    expect(inputs(banner())[0]!.value).toBe(' 补充测试 ')
    const revised = { ...plan, updatedAt: 18, summary: '第二版' }
    request.mockResolvedValueOnce(reply({ ok: true, text: '带测试的计划正文', snapshot: snapshot({ pendingPlan: revised }) }))
    button(banner(), t('banner.submitRevise')).onClick!()
    await flush()
    expect(inputs(banner())).toHaveLength(0)
    expect(text(banner())).toContain('带测试的计划正文')
    request.mockResolvedValueOnce(reply({ ok: true, text: '执行返回正文', snapshot: snapshot() }))
    const approve = button(banner(), t('banner.approvePlan')).onClick!
    approve(); approve()
    await flush()
    expectPost(3, { action: 'approve-plan', sessionId: plan.sessionId, updatedAt: 18 })
    expect(request).toHaveBeenCalledTimes(4)
    expect(text(banner())).toContain('执行返回正文')
    button(banner(), t('banner.closeResult')).onClick!()
    expect(banner()).toBeNull()
  })

  it('does not rebind a stale edit to a replacement plan on conflict', async () => {
    const newer = { ...plan, updatedAt: 19 }
    request.mockResolvedValueOnce(reply(snapshot({ pendingPlan: plan })))
    await refreshDoubaoTasks(host)
    button(banner(), t('banner.revisePlan')).onClick!()
    type(inputs(banner())[0]!, '保留草稿')
    request.mockResolvedValueOnce(reply({ ok: false, error: '版本已变', snapshot: snapshot({ pendingPlan: newer }) }, 409))
    button(banner(), t('banner.submitRevise')).onClick!()
    await flush()
    expect(inputs(banner())[0]!.value).toBe('保留草稿')
    expect(button(banner(), t('banner.submitRevise')).disabled).toBe(true)
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot() }))
    button(banner(), t('banner.dismissPlan')).onClick!()
    await flush()
    expectPost(2, { action: 'dismiss-plan', sessionId: newer.sessionId, updatedAt: 19 })
  })

  it('isolates drafts, locks, late replies and fallback reads across DSH sessions', async () => {
    const pending = Promise.withResolvers<Response>()
    request.mockReturnValueOnce(pending.promise)
    openSkills()
    type(inputs(card())[1]!, '仅甲可见')
    button(card(), t('banner.setGoal')).onClick!()
    const other = 'B'
    expect(inputs(card(other))[1]!.value).toBe('')
    type(inputs(card(other))[0]!, '仅乙可见')
    expect(button(card(other), t('banner.startPlan')).disabled).toBe(false)
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot({ activeGoal: goal }) }))
    pending.resolve(reply({ ok: true, text: '甲会话正文' }))
    await flush()
    expect(request.mock.calls[1]![1]).toMatchObject({ method: 'GET', headers: { 'x-dsh-doubao-host': encodeURIComponent(host) } })
    expect(banner(other)).toBeNull()
    expect(text(banner())).toContain('甲会话正文')
    expect(text(banner())).toContain(goal.objective)
    expect(inputs(card(other))[0]!.value).toBe('仅乙可见')
    request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(reply(snapshot()))
    button(card(other), t('banner.startPlan')).onClick!()
    await flush()
    expectPost(2, { action: 'start-plan', prompt: '仅乙可见' }, other)
    expect(text(banner(other))).toContain(t('banner.actionFailed'))
    expect(inputs(card(other))[0]!.value).toBe('仅乙可见')
    expect(text(banner())).not.toContain(t('banner.actionFailed'))
  })

  it('never submits whitespace or over-limit drafts and accepts exactly 8000 characters', async () => {
    openSkills()
    const label = t('banner.startPlan')
    for (const value of ['  \n ', 'x'.repeat(8001)]) {
      type(inputs(card())[0]!, value)
      const invalid = button(card(), label)
      expect(invalid.disabled).toBe(true)
      invalid.onClick!()
    }
    expect(request).not.toHaveBeenCalled()
    const prompt = '字'.repeat(8000)
    type(inputs(card())[0]!, prompt)
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot({ pendingPlan: plan }) }))
    button(card(), label).onClick!()
    await flush()
    expectPost(0, { action: 'start-plan', prompt })
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(true)
    button(banner(), t('banner.approvePlan')).onClick!()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('hides the body when the CLI repeats it as the summary and revokes captured approvals', async () => {
    const body = '完整方案\n每一步都需要审阅 <script>test</script>'
    const full = { ...plan, summary: body, text: body }
    setDoubaoTasksSnapshotForTests(snapshot({ pendingPlan: full }), host)
    expect(text(banner())).not.toContain(body)
    button(banner(), t('banner.viewPlan')).onClick!()
    expect(text(banner()).split(body)).toHaveLength(2)
    const approve = button(banner(), t('banner.approvePlan')).onClick!
    button(banner(), t('banner.closeResult')).onClick!()
    approve()
    expect(request).not.toHaveBeenCalled()
    expect(text(banner())).not.toContain(body)
    button(banner(), t('banner.viewPlan')).onClick!()
    request.mockResolvedValueOnce(reply(snapshot({ pendingPlan: { ...full, updatedAt: 18 } })))
    await refreshDoubaoTasks(host)
    approve()
    expect(request).toHaveBeenCalledTimes(1)
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(true)
    button(banner(), t('banner.viewPlan')).onClick!()
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot(), text: '执行完成' }))
    button(banner(), t('banner.approvePlan')).onClick!()
    await flush()
    expectPost(1, { action: 'approve-plan', sessionId: plan.sessionId, updatedAt: 18 })
  })

  it('never treats an unrelated result as review of the pending plan', async () => {
    openSkills()
    type(inputs(card())[0]!, '提交建议信息')
    const pendingPlan = { ...plan, text: '实际计划' }
    request.mockResolvedValueOnce(reply({ ok: true, text: '不同的响应', snapshot: snapshot({ pendingPlan }) }))
    button(card(), t('banner.startPlan')).onClick!()
    await flush()
    expect(text(banner())).toContain('不同的响应')
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(true)
    button(banner(), t('banner.viewPlan')).onClick!()
    expect(text(banner())).toContain(pendingPlan.text)
    const approve = button(banner(), t('banner.approvePlan')).onClick!
    request.mockResolvedValueOnce(reply(snapshot({ pendingPlan: { ...pendingPlan, text: '正文已更改' } })))
    await refreshDoubaoTasks(host)
    approve()
    expect(button(banner(), t('banner.approvePlan')).disabled).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('preserves conflicting goal edits without retargeting an older update or stop action', async () => {
    setDoubaoTasksSnapshotForTests(snapshot({ activeGoal: goal }), host)
    const stop = button(banner(), t('banner.deleteGoal')).onClick!
    button(banner(), t('banner.editGoal')).onClick!()
    type(inputs(banner())[0]!, '保留我的修改')
    const update = button(banner(), t('banner.updateGoal')).onClick!
    const newer = { ...goal, objective: '另一个版本', startedAt: 25 }
    request.mockResolvedValueOnce(reply({ ok: false, error: '冲突', snapshot: snapshot({ activeGoal: newer }) }, 409))
    update()
    await flush()
    expect(inputs(banner())[0]!.value).toBe('保留我的修改')
    expect(button(banner(), t('banner.updateGoal')).disabled).toBe(true)
    expect(text(banner())).toContain(t('banner.staleEdit'))
    update(); stop()
    expect(request).toHaveBeenCalledTimes(1)
    button(banner(), t('banner.cancelEdit')).onClick!()
    button(banner(), t('banner.editGoal')).onClick!()
    expect(inputs(banner())[0]!.value).toBe(newer.objective)
  })

  it('keeps native cancellation available after a failed cancellation on a different provider', async () => {
    const running = snapshot({ activeTasks: [native] })
    setDoubaoTasksSnapshotForTests(running, host)
    request.mockResolvedValueOnce(reply({ ok: true, cancelled: false, snapshot: running }))
    button(banner(), t('banner.cancelTask')).onClick!()
    await flush()
    expect(text(banner())).toContain(t('banner.actionFailed'))
    request.mockResolvedValueOnce(reply({ ok: true, cancelled: true, snapshot: snapshot() }))
    button(banner(), t('banner.cancelTask')).onClick!()
    await flush()
    expectPost(1, { action: 'cancel', id: native.id })
    expect(banner()).toBeNull()
  })

  it('shares discovery polling on non-Doubao hosts, accelerates on active tasks and stops on unmount', async () => {
    vi.useFakeTimers()
    request.mockImplementation(async url => String(url) === DOUBAO_TASKS_PATH ? reply(snapshot()) : reply({ ok: false }))
    openSkills()
    mount = true
    banner(); card()
    mount = false
    await vi.advanceTimersByTimeAsync(0)
    const reads = () => request.mock.calls.filter(([url]) => String(url) === DOUBAO_TASKS_PATH)
    expect(reads()).toHaveLength(1)
    request.mockResolvedValueOnce(reply(snapshot({ activeTasks: [native] })))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(reads()).toHaveLength(2)
    expect(text(banner())).toContain(native.label)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(reads()).toHaveLength(3)
    for (const teardown of unmount.splice(0)) teardown()
    await vi.advanceTimersByTimeAsync(31_000)
    expect(reads()).toHaveLength(3)
  })

  it('omits the host header without a DSH id and cancels only by task id', async () => {
    request.mockResolvedValueOnce(reply(snapshot({ activeTasks: [native] })))
    await refreshDoubaoTasks()
    expect(new Headers(request.mock.calls[0]![1]?.headers).has('x-dsh-doubao-host')).toBe(false)
    const cancel = button(render('banner', undefined, 'deepseek'), t('banner.cancelTask')).onClick!
    request.mockResolvedValueOnce(reply({ ok: true, snapshot: snapshot() }))
    cancel(); cancel()
    await flush()
    expectPost(1, { action: 'cancel', id: native.id }, '')
    expect(request).toHaveBeenCalledTimes(2)
    expect(render('banner', undefined)).toBeNull()
  })
})
