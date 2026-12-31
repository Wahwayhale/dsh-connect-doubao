import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let home: string
let root: string

beforeEach(() => {
  vi.resetModules()
  home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
  root = join(home, 'custom root')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('DSH_HOME', `  ${root}  `)
  vi.stubEnv('DSH_DOUBAO_IMAGE_DIR', undefined) // undo setup-env's upload override
  expect(homedir()).toBe(home)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('DSH_HOME', () => {
  it('defaults to ~/.dsh, trims overrides, expands tilde and resolves relative paths', async () => {
    const { resolveDshHome } = await import('../src/dsh-home.ts')
    expect(resolveDshHome({})).toBe(join(home, '.dsh'))
    expect(resolveDshHome({ DSH_HOME: ' \t ' })).toBe(join(home, '.dsh'))
    expect(resolveDshHome()).toBe(root)
    expect(resolveDshHome({ DSH_HOME: '~' })).toBe(home)
    expect(resolveDshHome({ DSH_HOME: ' ~/custom root ' })).toBe(root)
    expect(resolveDshHome({ DSH_HOME: '~\\custom root' })).toBe(root)
    expect(resolveDshHome({ DSH_HOME: './relative' })).toBe(resolve('relative'))
  })

  it('keeps settings and later imports on the first root until restart', async () => {
    const store = await import('../src/doubao-store.ts')
    const file = 'dsh-connect-doubao.settings.json'
    store.writeStoredSetting('toolEmulation', true)
    expect(JSON.parse(readFileSync(join(root, file), 'utf8'))).toMatchObject({ toolEmulation: true })

    const next = join(home, 'next')
    vi.stubEnv('DSH_HOME', next)
    expect(store.withStoredSettings({ toolEmulation: false }).toolEmulation).toBe(true)
    const { dshHomePath } = await import('../src/dsh-home.ts')
    expect(dshHomePath()).toBe(root)
    expect(dshHomePath('a', 'b')).toBe(join(root, 'a', 'b'))
    const { cliWorkdir } = await import('../src/doubao-cli-process.ts')
    expect(cliWorkdir()).toBe(join(root, 'doubao-cli-workspace'))

    vi.resetModules()
    const restarted = await import('../src/doubao-store.ts')
    expect(restarted.settingsFilePath()).toBe(join(next, file))
    expect(restarted.readStoredSettings()).toEqual({})
  })

  it('keeps cloud links in the startup root across sync instances', async () => {
    const cli = await import('../src/doubao-cli-upstream.ts')
    vi.spyOn(cli, 'execCliJson').mockResolvedValue({ stdout: 'User ID: 123', stderr: '' })
    const { CloudSessionSync } = await import('../src/doubao-cloud-sync.ts')
    const { hostSessionKey } = await import('../src/doubao-session.ts')
    const { DoubaoTaskTracker } = await import('../src/doubao-tasks.ts')
    const { signal } = new AbortController()
    const options = { enabled: () => true, signal, tracker: new DoubaoTaskTracker(), warn: vi.fn() }
    const link = (id: string) => new CloudSessionSync(options).begin(hostSessionKey('host'), signal)!(id)

    await link('first')
    vi.stubEnv('DSH_HOME', undefined)
    await link('second')
    const file = 'dsh-connect-doubao.session-links.json'
    expect(JSON.parse(readFileSync(join(root, file), 'utf8'))).toMatchObject([{ id: 'first' }, { id: 'second' }])
    expect(existsSync(join(home, '.dsh', file))).toBe(false)
  })

  it('keeps cached and refreshed fingerprints on the startup root until restart', async () => {
    const { writeBrowserFingerprint } = await import('../src/doubao-auth-browser.ts')
    const http = await import('../src/doubao-account-http.ts')
    const fingerprint = { userAgent: 'first', referer: 'fixture:chat', query: { aid: '1' } }
    writeBrowserFingerprint(fingerprint)
    expect(http.browserFingerprint()).toEqual(fingerprint)

    const next = join(home, 'next')
    mkdirSync(next)
    writeFileSync(join(next, 'doubao-browser-fingerprint.json'), JSON.stringify({ ...fingerprint, userAgent: 'next' }))
    vi.stubEnv('DSH_HOME', next)
    writeBrowserFingerprint({ ...fingerprint, userAgent: 'updated' })
    expect(http.browserFingerprint()?.userAgent).toBe('first')
    http.invalidateBrowserFingerprint()
    expect(http.browserFingerprint()?.userAgent).toBe('updated')

    vi.resetModules()
    const restarted = await import('../src/doubao-account-http.ts')
    expect(restarted.browserFingerprint()?.userAgent).toBe('next')
  })

  it('clears only the selected browser session without invoking DPAPI', async () => {
    const { clearBrowserCredentials } = await import('../src/doubao-auth.ts')
    const { browserProfileDir, browserFingerprintPath } = await import('../src/doubao-auth-browser.ts')
    expect(browserProfileDir()).toBe(join(root, 'doubao-browser-profile'))
    expect(browserFingerprintPath()).toBe(join(root, 'doubao-browser-fingerprint.json'))

    const fallback = join(home, '.dsh')
    const file = 'doubao-credentials-browser.dpapi'
    for (const dir of [fallback, root]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, file), 'fixture')
    }
    vi.stubEnv('DSH_HOME', undefined)
    clearBrowserCredentials()
    expect(existsSync(join(root, file))).toBe(false)
    expect(readFileSync(join(fallback, file), 'utf8')).toBe('fixture')
  })

  it('loads models and points and locates check-in state under the selected root', async () => {
    mkdirSync(root)
    const entry = { id: 'call', at: Date.now(), model: 'fixture', modelName: 'Fixture', points: 7 }
    writeFileSync(join(root, 'doubao-cli-models.json'), JSON.stringify({ models: [{ id: entry.model }] }))
    writeFileSync(join(root, 'dsh-connect-doubao-points-ledger.json'), JSON.stringify({ entries: [entry] }))

    const { liveCliModels } = await import('../src/doubao-cli-models.ts')
    const { getPointsUsageLedger } = await import('../src/doubao-points-ledger.ts')
    const { defaultAutoCheckinStateFile } = await import('../src/doubao-auto-checkin.ts')
    expect(liveCliModels().map(model => model.id)).toContain(entry.model)
    expect(getPointsUsageLedger().view().entries).toMatchObject([entry])
    expect(defaultAutoCheckinStateFile()).toBe(join(root, 'dsh-connect-doubao-autocheckin.json'))
  })

  it('gives workspace, upload and artifact overrides precedence over DSH_HOME', async () => {
    const { cliWorkdir } = await import('../src/doubao-cli-process.ts')
    const { imageUploadDir } = await import('../src/doubao-image-input.ts')
    const { artifactRootDir } = await import('../src/doubao-artifacts.ts')
    expect(imageUploadDir()).toBe(join(root, 'doubao-cli-workspace', 'uploads'))
    expect(artifactRootDir()).toBe(join(root, 'doubao-artifacts'))

    const cwd = join(home, 'workspace')
    vi.stubEnv('DSH_DOUBAO_CLI_CWD', cwd)
    expect(cliWorkdir()).toBe(cwd)
    expect(imageUploadDir()).toBe(join(cwd, 'uploads'))
    vi.stubEnv('DSH_DOUBAO_IMAGE_DIR', join(home, 'in'))
    vi.stubEnv('DSH_DOUBAO_ARTIFACT_DIR', join(home, 'out'))
    expect(imageUploadDir()).toBe(join(home, 'in'))
    expect(artifactRootDir()).toBe(join(home, 'out'))
  })

  it('saves verified image bytes locally under the selected root', async () => {
    const { imageMarkdownLocalWithArtifacts } = await import('../src/doubao-image-delivery.ts')
    const verifiedBytes = Buffer.from('89504e470d0a1a0a', 'hex')
    const { artifacts } = await imageMarkdownLocalWithArtifacts([{ url: 'fixture:png', verifiedBytes }])
    expect(artifacts).toHaveLength(1)
    expect(dirname(artifacts[0]!.localPath)).toBe(join(root, 'doubao-images'))
    expect(readFileSync(artifacts[0]!.localPath)).toEqual(verifiedBytes)
  })
})
