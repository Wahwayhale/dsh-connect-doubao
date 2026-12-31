/**
 * Regression suite for Issue #7: all plugin user-data paths must respect
 * `$DSH_HOME` (matching `@deepseek-ai/dsh-home-paths`) instead of hardcoding
 * `join(homedir(), '.dsh', ...)`.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DSH_HOME_DIR_NAME,
  DSH_HOME_ENV,
  dshHomePath,
  expandHomePath,
  resolveDshHome,
} from '../src/dsh-home.ts'
import { browserFingerprint, invalidateBrowserFingerprint } from '../src/doubao-account-http.ts'
import { artifactRootDir } from '../src/doubao-artifacts.ts'
import {
  browserFingerprintPath,
  browserProfileDir,
  readBrowserFingerprint,
  writeBrowserFingerprint,
} from '../src/doubao-auth-browser.ts'
import {
  clearBrowserCredentials,
  invalidateCredentialCache,
  loadDoubaoCredentials,
} from '../src/doubao-auth.ts'
import { defaultAutoCheckinStateFile, registerAutoCheckin } from '../src/doubao-auto-checkin.ts'
import { cliWorkdir, invalidateCliModels, liveCliModels } from '../src/doubao-cli-upstream.ts'
import { readInstalledClientIdentity } from '../src/doubao-client-identity.ts'
import { imageUploadDir } from '../src/doubao-image-input.ts'
import { getPointsUsageLedger, pointsLedgerFilePath } from '../src/doubao-points-ledger.ts'
import { createDoubaoShim, imageMarkdownLocal } from '../src/doubao-shim.ts'
import { readStoredSettings, settingsFilePath, writeStoredSetting } from '../src/doubao-store.ts'
import { TOOL_FENCE_LANGUAGE } from '../src/doubao-tools.ts'

describe('resolveDshHome / expandHomePath / dshHomePath', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const trackedKeys = [
    DSH_HOME_ENV,
    'USERPROFILE',
    'HOME',
    'DSH_DOUBAO_ARTIFACT_DIR',
    'DSH_DOUBAO_CLI_CWD',
    'DSH_DOUBAO_IMAGE_DIR',
    'DSH_DOUBAO_DEBUG_PROMPT',
    'DSH_DOUBAO_DEBUG_TOOLS',
  ] as const

  let root: string
  let fakeHome: string
  let customDshHome: string

  beforeEach(() => {
    for (const key of trackedKeys) savedEnv[key] = process.env[key]
    root = mkdtempSync(join(tmpdir(), 'dsh-doubao-dsh-home-'))
    fakeHome = join(root, 'user-home')
    customDshHome = join(root, 'custom-drive', 'DSH_Data', '.dsh')
    mkdirSync(fakeHome, { recursive: true })
    process.env.USERPROFILE = fakeHome
    process.env.HOME = fakeHome
    delete process.env[DSH_HOME_ENV]
    delete process.env.DSH_DOUBAO_ARTIFACT_DIR
    delete process.env.DSH_DOUBAO_CLI_CWD
    delete process.env.DSH_DOUBAO_IMAGE_DIR
    delete process.env.DSH_DOUBAO_DEBUG_PROMPT
    delete process.env.DSH_DOUBAO_DEBUG_TOOLS
    invalidateBrowserFingerprint()
    invalidateCredentialCache()
    invalidateCliModels()
  })

  afterEach(() => {
    invalidateBrowserFingerprint()
    invalidateCredentialCache()
    invalidateCliModels()
    for (const key of trackedKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('defaults to ~/.dsh when DSH_HOME is unset, empty, or whitespace-only', () => {
    const expected = resolve(join(homedir(), DSH_HOME_DIR_NAME))
    expect(resolveDshHome({})).toBe(expected)
    expect(resolveDshHome({ DSH_HOME: undefined })).toBe(expected)
    expect(resolveDshHome({ DSH_HOME: '' })).toBe(expected)
    expect(resolveDshHome({ DSH_HOME: '   \t\r\n  ' })).toBe(expected)
  })

  it('resolves explicit absolute, trimmed, and relative DSH_HOME values to absolute paths', () => {
    expect(resolveDshHome({ DSH_HOME: customDshHome })).toBe(resolve(customDshHome))
    expect(resolveDshHome({ DSH_HOME: `  ${customDshHome}  ` })).toBe(resolve(customDshHome))

    const rel = resolveDshHome({ DSH_HOME: './nested/dsh-home' })
    expect(isAbsolute(rel)).toBe(true)
    expect(rel).toBe(resolve('./nested/dsh-home'))
  })

  it('expands bare ~, ~/..., and ~\\... against homedir while leaving ~user untouched', () => {
    expect(expandHomePath('~')).toBe(homedir())
    expect(expandHomePath('~/custom-dsh')).toBe(join(homedir(), 'custom-dsh'))
    expect(expandHomePath('~\\custom-dsh')).toBe(join(homedir(), 'custom-dsh'))
    expect(expandHomePath('~alice/custom-dsh')).toBe('~alice/custom-dsh')

    expect(resolveDshHome({ DSH_HOME: '~' })).toBe(resolve(homedir()))
    expect(resolveDshHome({ DSH_HOME: '~/alt-dsh' })).toBe(resolve(join(homedir(), 'alt-dsh')))
    expect(resolveDshHome({ DSH_HOME: '~\\alt-dsh' })).toBe(resolve(join(homedir(), 'alt-dsh')))
    expect(resolveDshHome({ DSH_HOME: '~alice/alt-dsh' })).toBe(resolve('~alice/alt-dsh'))
  })

  it('joins path segments onto resolved DSH_HOME', () => {
    process.env.DSH_HOME = customDshHome
    expect(dshHomePath()).toBe(resolve(customDshHome))
    expect(dshHomePath('doubao-images')).toBe(join(resolve(customDshHome), 'doubao-images'))
    expect(dshHomePath('a', 'b.json')).toBe(join(resolve(customDshHome), 'a', 'b.json'))
  })

  it('routes every plugin storage, cache, profile, and artifact path under DSH_HOME without touching ~/.dsh', async () => {
    process.env.DSH_HOME = customDshHome
    const expectedRoot = resolve(customDshHome)

    // 1. Settings file (doubao-store.ts)
    expect(settingsFilePath()).toBe(join(expectedRoot, 'dsh-connect-doubao.settings.json'))
    writeStoredSetting('autoCheckin', true)
    expect(readStoredSettings().autoCheckin).toBe(true)

    // 2. Browser profile + fingerprint (doubao-auth-browser.ts, doubao-account-http.ts, doubao-client-identity.ts)
    expect(browserProfileDir()).toBe(join(expectedRoot, 'doubao-browser-profile'))
    expect(browserFingerprintPath()).toBe(join(expectedRoot, 'doubao-browser-fingerprint.json'))
    writeBrowserFingerprint({
      userAgent: 'TestBrowser/1.0',
      referer: 'https://www.doubao.com/chat/',
      query: { aid: '497858', pc_version: '9.8.7' },
    })
    expect(readBrowserFingerprint()?.userAgent).toBe('TestBrowser/1.0')
    expect(browserFingerprint()?.userAgent).toBe('TestBrowser/1.0')
    expect(readInstalledClientIdentity().runtimeVersion).toBe('9.8.7')

    // 3. Sealed credential path (doubao-auth.ts)
    const dpapiFile = join(expectedRoot, 'doubao-credentials-browser.dpapi')
    writeFileSync(dpapiFile, Buffer.from('corrupt-dpapi-blob'))
    const creds = loadDoubaoCredentials({ force: true })
    expect(creds.ok).toBe(false)
    expect(creds.reason).toContain('无法解密')
    clearBrowserCredentials()
    expect(existsSync(dpapiFile)).toBe(false)

    // 4. Artifacts, auto-checkin state, points ledger
    expect(artifactRootDir()).toBe(join(expectedRoot, 'doubao-artifacts'))
    expect(defaultAutoCheckinStateFile()).toBe(join(expectedRoot, 'dsh-connect-doubao-autocheckin.json'))
    expect(pointsLedgerFilePath()).toBe(join(expectedRoot, 'dsh-connect-doubao-points-ledger.json'))

    // 5. CLI workspace, inbound image uploads, and CLI model catalog cache
    expect(cliWorkdir()).toBe(join(expectedRoot, 'doubao-cli-workspace'))
    expect(imageUploadDir()).toBe(join(expectedRoot, 'doubao-cli-workspace', 'uploads'))
    writeFileSync(
      join(expectedRoot, 'doubao-cli-models.json'),
      JSON.stringify({ at: Date.now(), models: [{ id: 'custom-dsh-model', name: 'Custom DSH Model', efforts: ['low'] }] }),
      'utf8',
    )
    invalidateCliModels()
    expect(liveCliModels().some((m) => m.id === 'custom-dsh-model')).toBe(true)

    // 6. Local image output (doubao-shim.ts)
    const pngDataUrl = 'data:image/png;base64,' + Buffer.alloc(16, 0x42).toString('base64')
    const markdown = await imageMarkdownLocal([{ url: pngDataUrl }])
    expect(markdown).toContain(join(expectedRoot, 'doubao-images').replace(/\\/g, '/'))

    // 7. Debug prompt & tool-reject logs (doubao-shim.ts) — also work on a fresh DSH_HOME that didn't exist yet
    const freshDshHome = join(root, 'fresh-dsh-for-log')
    process.env.DSH_HOME = freshDshHome
    process.env.DSH_DOUBAO_DEBUG_PROMPT = '1'
    process.env.DSH_DOUBAO_DEBUG_TOOLS = '1'
    const shim = createDoubaoShim({
      toolEmulation: () => true,
      chatImpl: async () => ({
        text: `\`\`\`${TOOL_FENCE_LANGUAGE}\n{"name":"unknown_tool","arguments":{}}\n\`\`\``,
        thinking: false,
        images: [],
      }),
      modelsProvider: () => [{ id: '9', name: 'Auto', reasoning: false, contextWindow: 128_000 }],
    })
    try {
      const base = await shim.baseUrl()
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
        body: JSON.stringify({
          model: '9',
          messages: [{ role: 'user', content: 'hello' }],
          tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }],
          stream: false,
        }),
      })
      expect(res.ok).toBe(true)
      const promptLog = join(resolve(freshDshHome), 'doubao-prompt.log')
      const rejectLog = join(resolve(freshDshHome), 'doubao-tool-reject.log')
      expect(existsSync(promptLog)).toBe(true)
      expect(readFileSync(promptLog, 'utf8')).toContain('hello')
      expect(existsSync(rejectLog)).toBe(true)
      expect(readFileSync(rejectLog, 'utf8')).toContain('unknown_tool')
    } finally {
      await shim.close()
    }

    // 8. Auto-checkin state persistence under DSH_HOME
    process.env.DSH_HOME = customDshHome
    const autoHandle = registerAutoCheckin({
      enabled: () => false,
      initialDelayMs: 0,
      intervalMs: 60_000,
    })
    try {
      autoHandle.markSigned('signed')
      const checkinFile = join(expectedRoot, 'dsh-connect-doubao-autocheckin.json')
      expect(existsSync(checkinFile)).toBe(true)
      expect(JSON.parse(readFileSync(checkinFile, 'utf8')).outcome).toBe('signed')
    } finally {
      autoHandle.dispose()
    }

    // Critical assertion from Issue #7: ~/.dsh under fakeHome was NEVER created.
    expect(existsSync(join(fakeHome, DSH_HOME_DIR_NAME))).toBe(false)
  })

  it('dynamically retargets the default pointsUsageLedger singleton to DSH_HOME without leaking or touching ~/.dsh', () => {
    const legacyDir = join(fakeHome, DSH_HOME_DIR_NAME)
    mkdirSync(legacyDir, { recursive: true })
    const legacyFile = join(legacyDir, 'dsh-connect-doubao-points-ledger.json')
    const now = Date.now()
    const legacyPayload = JSON.stringify({
      updatedAt: now,
      entries: [{ id: 'legacy-1', at: now, model: '9', modelName: 'Legacy', points: 42, inputTokens: 1, outputTokens: 1, durationMs: 10 }],
    })
    writeFileSync(legacyFile, legacyPayload, 'utf8')

    // Point DSH_HOME to a non-ASCII path with spaces and seed a custom ledger there.
    const dshA = join(root, '我的 DSH 目录', '.dsh')
    mkdirSync(dshA, { recursive: true })
    const fileA = join(dshA, 'dsh-connect-doubao-points-ledger.json')
    writeFileSync(fileA, JSON.stringify({
      updatedAt: now,
      entries: [{ id: 'custom-a', at: now, model: '9', modelName: 'Auto', points: 7, inputTokens: 2, outputTokens: 3, durationMs: 20 }],
    }), 'utf8')

    process.env.DSH_HOME = dshA
    const ledger = getPointsUsageLedger()
    expect(ledger.view(now).entries.map((e) => e.id)).toEqual(['custom-a'])

    // Clearing while DSH_HOME=dshA must ONLY clear dshA's file, leaving legacy ~/.dsh intact.
    ledger.clear()
    expect(JSON.parse(readFileSync(fileA, 'utf8')).entries).toEqual([])
    expect(JSON.parse(readFileSync(legacyFile, 'utf8')).entries).toHaveLength(1)

    // Switching DSH_HOME to another directory reloads from the new directory.
    const dshB = join(root, 'second-dsh')
    mkdirSync(dshB, { recursive: true })
    writeFileSync(join(dshB, 'dsh-connect-doubao-points-ledger.json'), JSON.stringify({
      updatedAt: now,
      entries: [{ id: 'custom-b', at: now, model: '4', modelName: 'Turbo', points: 11, inputTokens: 4, outputTokens: 5, durationMs: 30 }],
    }), 'utf8')
    process.env.DSH_HOME = dshB
    expect(ledger.view(now).entries.map((e) => e.id)).toEqual(['custom-b'])
  })

  it('does not read fallback files from ~/.dsh when DSH_HOME points elsewhere', () => {
    const legacyDir = join(fakeHome, DSH_HOME_DIR_NAME)
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'dsh-connect-doubao.settings.json'), JSON.stringify({ autoCheckin: true }), 'utf8')
    writeFileSync(join(legacyDir, 'doubao-credentials-browser.dpapi'), Buffer.from('legacy-corrupt-blob'))
    writeFileSync(
      join(legacyDir, 'doubao-browser-fingerprint.json'),
      JSON.stringify({ userAgent: 'LegacyUA/1.0', referer: 'https://www.doubao.com/chat/', query: { aid: '1' } }),
      'utf8',
    )

    process.env.DSH_HOME = customDshHome
    invalidateBrowserFingerprint()
    invalidateCredentialCache()

    expect(readStoredSettings()).toEqual({})
    expect(readBrowserFingerprint()).toBeUndefined()
    expect(browserFingerprint()).toBeNull()
    const creds = loadDoubaoCredentials({ force: true })
    expect(creds.ok).toBe(false)
    expect(creds.reason).toContain('还没有浏览器登录态')
  })

  it('preserves explicit feature-specific env overrides over DSH_HOME', () => {
    process.env.DSH_HOME = customDshHome
    const artifactOverride = join(root, 'explicit-artifacts')
    const cliCwdOverride = join(root, 'explicit-cli-cwd')
    const imageOverride = join(root, 'explicit-uploads')
    process.env.DSH_DOUBAO_ARTIFACT_DIR = artifactOverride
    process.env.DSH_DOUBAO_CLI_CWD = cliCwdOverride
    process.env.DSH_DOUBAO_IMAGE_DIR = imageOverride

    expect(artifactRootDir()).toBe(artifactOverride)
    expect(cliWorkdir()).toBe(resolve(cliCwdOverride))
    expect(imageUploadDir()).toBe(imageOverride)
  })

  it('has no remaining hardcoded homedir()+.dsh paths anywhere under src/ except src/dsh-home.ts', () => {
    const srcDir = fileURLToPath(new URL('../src', import.meta.url))
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue
        if (entry.name === 'dsh-home.ts') continue
        const text = readFileSync(full, 'utf8')
        // Strip single-line and block comments so JSDoc mentions of `~/.dsh` don't trip the guard.
        const codeOnly = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
        if (
          /(?:join|resolve)\([^)]*homedir\(\)[^)]*['"]\.dsh['"]/.test(codeOnly)
          || /\$\{[^}]*homedir\(\)[^}]*\}[\\/]\.dsh\b/.test(codeOnly)
          || /['"]\.dsh['"]/.test(codeOnly)
        ) {
          offenders.push(full)
        }
      }
    }
    walk(srcDir)
    expect(offenders).toEqual([])
  })
})
