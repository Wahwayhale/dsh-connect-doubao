import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
let cli: typeof import('../src/doubao-cli-upstream.ts')
let images: typeof import('../src/doubao-image-input.ts')

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

let home: string

beforeEach(async () => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-cli-workspace-')))
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('DSH_DOUBAO_CLI_BIN', 'test-doubao')
  vi.stubEnv('DSH_DOUBAO_CLI_CWD', undefined)
  vi.stubEnv('DSH_DOUBAO_IMAGE_DIR', undefined)
  // Each fixture must have its own home before the plugin resolves its data root.
  vi.resetModules()
  cli = await import('../src/doubao-cli-upstream.ts')
  images = await import('../src/doubao-image-input.ts')
})

afterEach(() => {
  cli.__setCliProcessImplForTests(undefined)
  vi.unstubAllEnvs()
  vi.mocked(writeFileSync).mockReset()
  rmSync(home, { recursive: true, force: true })
})

/** Exercise the real workspace setup, stopping at spawn without a CLI or an account. */
async function checkLaunch(expected: string, cwd?: string): Promise<void> {
  const stop = new Error('fake launch')
  const spawn = vi.fn(() => { throw stop })
  cli.__setCliProcessImplForTests({ spawn })
  await expect(cli.runCliStreamTurn({ prompt: 'test', ...(cwd ? { cwd } : {}) })).rejects.toBe(stop)
  expect(spawn).toHaveBeenCalledWith('test-doubao', expect.arrayContaining(['-C', expected]), expect.objectContaining({ cwd: expected }))
}

describe('CLI workspace protection', () => {
  it('seeds the default workspace but never refreshes a user-edited note', async () => {
    vi.stubEnv('DSH_DOUBAO_CLI_CWD', '   ')
    const dir = join(home, '.dsh', 'doubao-cli-workspace')
    const note = join(dir, 'AGENTS.md')
    expect(cli.cliWorkdir()).toBe(dir)
    expect(images.imageUploadDir()).toBe(join(dir, 'uploads'))
    await checkLaunch(dir)
    expect(readFileSync(note, 'utf8')).toContain('`Read`')

    const original = Buffer.from('\uFEFF用户自己的规则\r\n')
    writeFileSync(note, original)
    await checkLaunch(dir)
    expect(readFileSync(note)).toEqual(original)
  })

  it('keeps a dedicated override usable when the first request stages an image before launch', async () => {
    const dir = join(home, '自定义 workspace')
    vi.stubEnv('DSH_DOUBAO_CLI_CWD', `  ${dir}${sep}.  `)
    const paths = images.stageImageInputs([{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }])
    expect(paths).toHaveLength(1)
    expect(dirname(paths[0]!)).toBe(join(dir, 'uploads'))
    await checkLaunch(dir)
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('`uploads`')
  })

  it.each(['.git', 'package.json', 'main.c'])('keeps the configured project cwd and adds no rules beside %s', async (entry) => {
    const project = join(home, 'project')
    mkdirSync(project)
    writeFileSync(join(project, entry), 'fixture')
    vi.stubEnv('DSH_DOUBAO_CLI_CWD', project)
    expect(images.imageUploadDir()).toBe(join(project, 'uploads'))
    await checkLaunch(project)
    expect(readdirSync(project)).toEqual([entry])
  })

  it('also protects an empty project subdirectory supplied directly as the turn cwd', async () => {
    const project = join(home, 'repo')
    mkdirSync(join(project, '.git'), { recursive: true })
    const nested = join(project, 'src', 'empty')
    await checkLaunch(nested, nested)
    expect(readdirSync(nested)).toEqual([])
    expect(existsSync(join(home, '.dsh'))).toBe(false)
  })

  it('does not seed through a directory symlink or Windows junction', async () => {
    const target = join(home, 'target')
    const alias = join(home, 'alias')
    mkdirSync(target)
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    vi.stubEnv('DSH_DOUBAO_CLI_CWD', alias)
    await checkLaunch(alias)
    expect(readdirSync(target)).toEqual([])
  })

  it('leaves a competing creator’s bytes intact and still launches from the same cwd', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = cli.cliWorkdir()
    vi.mocked(writeFileSync).mockImplementationOnce((file, data, options) => {
      fs.writeFileSync(file, 'other writer', { flag: 'wx' })
      fs.writeFileSync(file, data, options)
    })
    await checkLaunch(dir)
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('other writer')
  })
})
