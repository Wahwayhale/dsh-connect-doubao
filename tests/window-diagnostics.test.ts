import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { contextWindowForCliModel } from '../src/doubao-catalog.ts'
import { invalidateCliCatalog, readUpstreamWindowMap } from '../src/doubao-cli-models.ts'
import { DIAGNOSTICS_LOG_FILE } from '../src/doubao-diagnostics.ts'
import { dshHomePath } from '../src/dsh-home.ts'

const PERSON_ID = 'person-deepseek-v4-1-flash-261017'

type LogEvent = Record<string, unknown> & { event: string }

function localAppDataDir(): string {
  const dir = process.env.LOCALAPPDATA
  if (!dir) throw new Error('tests/setup-env.ts must isolate LOCALAPPDATA')
  return dir
}

function fixtureRoot(): string {
  return join(localAppDataDir(), 'DoubaoWork')
}

function preferencesFile(): string {
  return join(fixtureRoot(), 'User Data', 'Default', 'Preferences')
}

function diagnosticsLog(): string {
  return dshHomePath(DIAGNOSTICS_LOG_FILE)
}

function writePreferencesFixture(): void {
  const cache = {
    [`projection-BriefListRequestCache-${PERSON_ID}`]: {
      data: {
        modeSelectData: {
          menuConfV2: {
            model_list: {
              item_list: [
                {
                  model_item_key: PERSON_ID,
                  model_extra_params: JSON.stringify({ total_window_size: 300_000 }),
                  tag_list: [{ text: '0.65x' }],
                },
              ],
            },
          },
        },
      },
    },
  }
  const file = preferencesFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({
    saman: { local_storage_for_web: { 'frontend-request-cache': JSON.stringify(cache) } },
  }), 'utf8')
}

function readDiagnosticsLog(): LogEvent[] {
  const file = diagnosticsLog()
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as LogEvent)
}

function eventsNamed(name: string): LogEvent[] {
  return readDiagnosticsLog().filter((entry) => entry.event === name)
}

function cleanup(): void {
  rmSync(diagnosticsLog(), { force: true })
  rmSync(fixtureRoot(), { recursive: true, force: true })
}

beforeEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  invalidateCliCatalog(true)
})

afterEach(() => {
  cleanup()
  invalidateCliCatalog(true)
  vi.unstubAllEnvs()
})

describe('Doubao window diagnostics', () => {
  it('logs one menu-preferences event for a parsed menu cache and not on memo hits', () => {
    vi.stubEnv('DSH_DOUBAO_DIAGNOSTICS', '1')
    writePreferencesFixture()
    invalidateCliCatalog(true)

    expect(readUpstreamWindowMap()).toEqual({ [PERSON_ID]: 300_000 })
    const menu = eventsNamed('menu-preferences')
    expect(menu).toHaveLength(1)
    expect(menu[0]).toMatchObject({ found: true, windows: 1, rates: 1, fallback: false })
    expect(Object.keys(menu[0]!).sort()).toEqual(['at', 'event', 'fallback', 'found', 'rates', 'windows'])
    // The event carries counts only: no paths or raw cache content.
    expect(JSON.stringify(menu[0])).not.toContain(localAppDataDir())
    expect(JSON.stringify(menu[0])).not.toContain('Preferences')

    // 60s memo hit: same result, no duplicate event.
    expect(readUpstreamWindowMap()).toEqual({ [PERSON_ID]: 300_000 })
    expect(eventsNamed('menu-preferences')).toHaveLength(1)
  })

  it('logs a fallback menu-preferences event when no Preferences cache exists', () => {
    vi.stubEnv('DSH_DOUBAO_DIAGNOSTICS', '1')
    invalidateCliCatalog(true)

    expect(readUpstreamWindowMap()).toEqual({})
    const menu = eventsNamed('menu-preferences')
    expect(menu).toHaveLength(1)
    expect(menu[0]).toMatchObject({ found: false, windows: 0, rates: 0, fallback: true })
  })

  it('logs the window source for menu hits and both rule fallbacks', () => {
    vi.stubEnv('DSH_DOUBAO_DIAGNOSTICS', '1')
    invalidateCliCatalog(true)

    expect(contextWindowForCliModel('seed-lite-7b', { 'seed-lite-7b': 300_000 })).toBe(300_000)
    expect(contextWindowForCliModel('person-custom', {})).toBe(300_000)
    expect(contextWindowForCliModel('seed-lite-7b', { 'seed-lite-7b': 1_000 })).toBe(256_000)
    expect(contextWindowForCliModel('person-custom', { 'person-custom': 1_000 })).toBe(300_000)

    const events = eventsNamed('window-resolved')
    expect(events.map(({ model, window, source }) => ({ model, window, source }))).toEqual([
      { model: 'seed-lite-7b', window: 300_000, source: 'menu-cache' },
      { model: 'person-custom', window: 300_000, source: 'fallback-person' },
      { model: 'seed-lite-7b', window: 256_000, source: 'fallback-default' },
      { model: 'person-custom', window: 300_000, source: 'fallback-person' },
    ])
  })

  it('writes no diagnostics when the opt-in flag is off', () => {
    vi.unstubAllEnvs()
    writePreferencesFixture()
    invalidateCliCatalog(true)
    rmSync(diagnosticsLog(), { force: true })

    expect(readUpstreamWindowMap()).toEqual({ [PERSON_ID]: 300_000 })
    expect(contextWindowForCliModel(PERSON_ID, { [PERSON_ID]: 300_000 })).toBe(300_000)
    expect(readUpstreamWindowMap()).toEqual({ [PERSON_ID]: 300_000 })
    expect(existsSync(diagnosticsLog())).toBe(false)
  })
})
