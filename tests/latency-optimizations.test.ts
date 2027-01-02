import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn as SpawnType } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CORE_AUTH_COOKIE_NAMES,
  CREDENTIAL_TTL_MS,
  clearCredentialCache,
  loadBrowserCredentials,
  saveBrowserCredentialsAsync,
} from '../src/doubao-auth.ts'
import { absorbSetCookies, invalidateRenewals, persistRenewalsAsync } from '../src/doubao-account-http.ts'
import { DoubaoAcpPool, PTC_MAX_CONSECUTIVE_NOT_FOUND } from '../src/doubao-acp-pool.ts'
import { killCliAcpProcess, setCliProcessOverrides } from '../src/doubao-cli-process.ts'
import { __setAcpChatImplForTests, __setCliProcessImplForTests, cliChat } from '../src/doubao-cli-upstream.ts'
import { PREFLIGHT_QUOTA_TIMEOUT_MS, invalidateQuotaCache } from '../src/doubao-quota.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { buildToolContract, compactToolParameters, type InboundTool } from '../src/doubao-tools.ts'
import { turnPreflight } from '../src/doubao-turn-meter.ts'

const shims: DoubaoShim[] = []
const pools: DoubaoAcpPool[] = []

afterEach(async () => {
  __setAcpChatImplForTests(undefined)
  __setCliProcessImplForTests(undefined)
  setCliProcessOverrides(undefined)
  invalidateQuotaCache()
  invalidateRenewals()
  clearCredentialCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const p of pools.splice(0)) p.dispose()
  for (const s of shims.splice(0)) await s.close()
})

describe('tool contract compaction and native-call loop prevention', () => {
  it('compacts large multi-tool schemas while preserving every name, property, enum, and required list', () => {
    const tools: InboundTool[] = Array.from({ length: 24 }, (_, idx) => ({
      type: 'function',
      function: {
        name: idx === 0 ? 'pwsh' : `tool_${idx}`,
        description: `Tool ${idx} detailed instructions. `.repeat(20),
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          title: `Tool${idx}Args`,
          type: 'object',
          additionalProperties: false,
          properties: {
            command: {
              type: 'string',
              description: 'The exact command to execute in the workspace shell with detailed guidance.',
            },
            mode: {
              type: 'string',
              enum: ['fast', 'safe'],
              description: 'Long optional mode description that should be compacted away in large catalogs.',
            },
            paths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of file paths.',
            },
            timeoutMs: {
              type: 'number',
              description: 'Optional timeout in milliseconds with long boilerplate default behavior.',
            },
          },
          required: ['command'],
        },
      },
    }))

    const rawSchemaBytes = tools.reduce(
      (sum, t) => sum + JSON.stringify(t.function?.parameters ?? {}).length + (t.function?.description?.length ?? 0),
      0,
    )
    const contract = buildToolContract(tools)

    // Large catalog compaction should cut bloat dramatically (>45% smaller than raw descriptions + schemas).
    expect(contract.length).toBeLessThan(rawSchemaBytes * 0.55)
    // Every tool name, property key, enum, and required marker stays intact.
    expect(contract).toContain('- pwsh')
    expect(contract).toContain('- tool_23')
    expect(contract).toContain('"command"')
    expect(contract).toContain('"mode":"fast|safe"')
    expect(contract).toContain('"paths":["string"]')
    expect(contract).toContain('"timeoutMs":"number"')
    expect(contract).toContain('"required":["command"]')
    // Schema boilerplate stripped.
    expect(contract).not.toContain('json-schema.org')
    expect(contract).not.toContain('additionalProperties')
    // Anti-native-call protocol and read-only batching guidance present.
    expect(contract).toContain('最高优先级调用协议')
    expect(contract).toContain('Function(<工具名>) not found')
    expect(contract).toContain('多个互不依赖的只读工具')
    expect(contract).toContain('重新读取')
  })

  it('keeps light compaction readable for small tool sets without breaking required fields', () => {
    const compacted = compactToolParameters({
      $schema: 'http://json-schema.org/draft-07/schema#',
      additionalProperties: false,
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
      },
      required: ['path'],
    }, false)
    expect(compacted).toEqual({
      type: 'object',
      properties: { path: { type: 'string', description: '文件路径' } },
      required: ['path'],
    })
  })

  it('reinforces anti-native-call rules on warm continuation turns and cliToolNote', async () => {
    const prompts: string[] = []
    const shim = createDoubaoShim({
      modelsProvider: () => [{ id: 'test-model', name: 'Test', reasoning: false }],
      resolveCredentials: () => ({ ok: false, header: '', pairs: new Map() }),
      chatImpl: async (prompt, opts) => {
        prompts.push(prompt)
        return cliChat(prompt, opts)
      },
    })
    shims.push(shim)

    const acpPrompts: string[] = []
    __setAcpChatImplForTests(async (prompt) => {
      acpPrompts.push(prompt)
      return { text: '收到', conversationId: 'conv-warm-1', thinking: false, images: [] }
    })

    const declaredTools = [
      { type: 'function', function: { name: 'pwsh', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
    ]
    const base = await shim.baseUrl()
    const post = (messages: unknown[]) => fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: false, tools: declaredTools, messages }),
    })

    const r1 = await post([{ role: 'user', content: '第一步' }])
    expect(r1.status).toBe(200)
    const r2 = await post([
      { role: 'user', content: '第一步' },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '第二步' },
    ])
    expect(r2.status).toBe(200)

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('严禁通过原生 function calling / tool_calls 调用任何 DSH 工具')
    expect(prompts[1]).toContain('互不依赖的只读调用可同轮批量输出')
    expect(acpPrompts[0]).toContain('严禁通过原生 function calling / tool_calls 调用它们')
    expect(acpPrompts[1]).toContain('严禁通过原生 function calling / tool_calls 调用它们')
  })
})

describe('killCliAcpProcess avoids killing shared service via taskkill /T', () => {
  it('closes stdin and kills only the ACP child process without spawning taskkill', () => {
    const spawnSpy = vi.fn()
    setCliProcessOverrides({ spawn: spawnSpy as unknown as typeof SpawnType })
    const stdinEnd = vi.fn()
    const kill = vi.fn()
    const fakeChild = {
      pid: 42424,
      stdin: { end: stdinEnd },
      kill,
    } as unknown as ChildProcess

    killCliAcpProcess(fakeChild)

    expect(stdinEnd).toHaveBeenCalledOnce()
    expect(kill).toHaveBeenCalledWith('SIGKILL')
    expect(spawnSpy).not.toHaveBeenCalled()
  })
})

describe('DoubaoAcpPool PTC runaway native-loop circuit breaker', () => {
  function makePtcPool(onPrompt: (send: (payload: Record<string, unknown>) => void, reply: (result?: unknown) => void) => void) {
    const received: Record<string, unknown>[] = []
    let killed = false
    const pool = new DoubaoAcpPool({
      bin: 'fake-doubao',
      cwd: process.cwd(),
      env: () => ({}),
      enqueue: (fn) => fn(),
      killProcessTree: (child) => {
        killed = true
        child.kill('SIGKILL')
      },
      timeoutMs: 10_000,
      spawn: (() => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin,
          stdout,
          stderr,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: () => {
            killed = true
            child.exitCode = 1
            queueMicrotask(() => {
              child.emit('exit', 1, 'SIGKILL')
              child.emit('close', 1, 'SIGKILL')
            })
            return true
          },
        })
        const send = (payload: Record<string, unknown>) => {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
        }
        let buf = ''
        stdin.setEncoding('utf8').on('data', (chunk: string) => {
          buf += chunk
          let idx: number
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line) continue
            const msg = JSON.parse(line) as { id?: number; method?: string }
            received.push(msg)
            if (msg.method === 'initialize') {
              send({ id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              send({ id: msg.id, result: { sessionId: 'acp-ptc-loop' } })
            } else if (msg.method === 'session/prompt') {
              onPrompt(
                (update) => send({ method: 'session/update', params: { sessionId: 'acp-ptc-loop', update } }),
                (result) => send({ id: msg.id, result }),
              )
            }
          }
        })
        return child as unknown as ChildProcess
      }) as unknown as typeof SpawnType,
    })
    pools.push(pool)
    return { pool, received, isKilled: () => killed }
  }

  it('cancels and rejects immediately on consecutive Function(run_code) not found failures without waiting for end_turn', async () => {
    const ptcTools = [{ type: 'function', function: { name: 'run_code' } }]
    const onNoReplay = vi.fn()
    const { pool, received, isKilled } = makePtcPool((notify) => {
      // Never sends reply({ stopReason: 'end_turn' }) — simulates a model stuck looping upstream.
      for (let i = 1; i <= PTC_MAX_CONSECUTIVE_NOT_FOUND; i++) {
        notify({
          sessionUpdate: 'tool_call_update',
          toolCallId: `rc-${i}`,
          status: 'failed',
          content: [{ type: 'text', text: 'Function(run_code) not found.' }],
        })
      }
    })

    await expect(pool.chat('run something', {
      sessionKey: 'ptc-break',
      declaredTools: ptcTools,
      onNoReplay,
    })).rejects.toMatchObject({ local: true, message: expect.stringContaining('standard') })

    expect(onNoReplay).toHaveBeenCalled()
    expect(isKilled()).toBe(true)
    expect(received).toContainEqual(expect.objectContaining({ method: 'session/cancel' }))
  })

  it('still allows recovery when fewer than PTC_MAX_CONSECUTIVE_NOT_FOUND failures are followed by answer text', async () => {
    const ptcTools = [{ type: 'function', function: { name: 'run_code' } }]
    const { pool } = makePtcPool((notify, reply) => {
      for (let i = 1; i < PTC_MAX_CONSECUTIVE_NOT_FOUND; i++) {
        notify({
          sessionUpdate: 'tool_call_update',
          toolCallId: `rc-${i}`,
          status: 'failed',
          content: [{ type: 'text', text: 'Function(run_code) not found.' }],
        })
      }
      notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '```doubao-tool\n{"name":"run_code","arguments":{"description":"ok","code":"inspect(1)"}}\n```' },
      })
      reply({ stopReason: 'end_turn' })
    })

    const res = await pool.chat('run something', {
      sessionKey: 'ptc-recover',
      declaredTools: ptcTools,
    })
    expect(res.text).toContain('doubao-tool')
    expect(res.text).not.toContain('standard')
  })
})

describe('non-blocking renewal persistence and bounded preflight timeout', () => {
  it('caches decrypted credentials for 60 minutes to avoid frequent synchronous DPAPI stalls', () => {
    expect(CREDENTIAL_TTL_MS).toBe(60 * 60 * 1000)
  })

  it('persists rotated cookies via the async saver without calling sync DPAPI', async () => {
    const saved: Array<Map<string, string>> = []
    const base = {
      ok: true,
      header: 'sessionid=s1; msToken=old',
      pairs: new Map([['sessionid', 's1'], ['msToken', 'old']]),
    }
    absorbSetCookies(new Headers({ 'x-ms-token': 'rotated-tok' }), base)
    const ok = await persistRenewalsAsync(async (pairs) => {
      saved.push(pairs)
    }, base)
    expect(ok).toBe(true)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.get('msToken')).toBe('rotated-tok')
  })

  it.skipIf(process.platform !== 'win32')('seals cookies asynchronously via saveBrowserCredentialsAsync and roundtrips via loadBrowserCredentials', async () => {
    const home = homedir()
    mkdirSync(join(home, 'Local'), { recursive: true })
    mkdirSync(join(home, 'Roaming'), { recursive: true })
    const core = new Map(CORE_AUTH_COOKIE_NAMES.map((name) => [name, `async-${name}`]))
    await saveBrowserCredentialsAsync(core)
    const loaded = loadBrowserCredentials()
    expect(loaded?.ok).toBe(true)
    expect(loaded?.pairs.get('sessionid')).toBe('async-sessionid')
  }, 20_000)

  it('bounds turnPreflight quota fetch timeout to PREFLIGHT_QUOTA_TIMEOUT_MS', async () => {
    expect(PREFLIGHT_QUOTA_TIMEOUT_MS).toBe(3_500)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { quota_remaining_amount: 100 } })))
    const creds = { ok: true, header: 'sessionid=t1', pairs: new Map([['sessionid', 't1']]) }
    const pre = await turnPreflight(new AbortController().signal, () => creds)
    expect(pre.quota?.remainingPoints).toBe(100)
    expect(timeoutSpy).toHaveBeenCalledWith(PREFLIGHT_QUOTA_TIMEOUT_MS)
  })
})
