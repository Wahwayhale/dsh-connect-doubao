import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { requiredReleaseFiles } from '../scripts/check-release-git.mjs'

const cover = 'docs/assets/dsh-connect-doubao-quota-card.png'
const settings = 'docs/assets/dsh-connect-doubao-settings-section.png'

function checkout() {
  const parent = resolve(tmpdir())
  const root = mkdtempSync(join(parent, 'release-git-'))
  onTestFinished(() => {
    if (dirname(root) === parent) rmSync(root, { recursive: true, force: true, maxRetries: 2 })
  })
  // Never inherit a hook's GIT_DIR, GIT_WORK_TREE or alternate index.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    CI: 'true', // Only --strict-git should turn warnings into failures.
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, '.git', 'empty-global-config'),
  }
  const options = { cwd: root, env, encoding: 'utf8' as const }
  function git(...args: string[]) {
    return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], options)
  }
  function write(file: string, data: string | Buffer = '') {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  function check(status: number, ...args: string[]) {
    const result = spawnSync(process.execPath, ['scripts/publish-checklist.mjs', ...args], options)
    if (result.error) throw result.error
    expect(result.status, result.stdout + result.stderr).toBe(status)
    return result
  }

  git('init', '-q')
  // Only the two scripts under test need real contents; no build or host required.
  for (const file of requiredReleaseFiles) write(file)
  for (const file of ['scripts/check-release-git.mjs', 'scripts/publish-checklist.mjs']) {
    write(file, readFileSync(new URL('../' + file, import.meta.url)))
  }
  write('.gitignore', 'lib/\nnode_modules/\n*.log\n.env\n*.png\n!docs/assets/*.png\n')
  write('package.json', JSON.stringify({
    repository: 'git+https://github.com/example/plugin.git', homepage: 'example', bugs: 'example',
    files: ['docs/assets'], peerDependencies: { '@deepseek-ai/example': '*' },
  }))
  for (const file of ['README.md', 'README.en.md']) write(file, `![cover](${cover})`)
  write('screenshots.json', JSON.stringify([cover, settings]))
  const png = Buffer.alloc(1025)
  png.write('89504e470d0a1a0a', 'hex')
  for (const image of [cover, settings]) write(image, png)
  write('lib/client.js', 'window.__ModuleLoader__.load()')
  write('lib/index.js')
  git('add', '--', '.')
  git('commit', '-qm', 'fixture')
  return { root, git, write, check }
}

test('strict checks accept indexed edits, re-included screenshots and ignored local output', () => {
  const { git, write, check } = checkout()
  write('src/index.ts', '// local edit')
  write('tests/new.test.ts')
  git('add', '--', 'tests/new.test.ts')
  for (const file of ['scripts/debug.log', 'src/.env', 'tests/node_modules/pkg/index.js']) write(file)
  expect(check(0, '--strict-git').stderr).toBe('')
})

test('development warns without staging; strict mode lists every untracked input', () => {
  const { root, write, check } = checkout()
  const files = ['src/新 文件.ts', 'tests/new.test.ts', 'scripts/new.mjs', '.github/workflows/extra.yml',
    'awesome-dsh-plugin-submission/extra.yml', 'tsconfig.extra.json', 'extra.config.js']
  for (const file of files) write(file)
  const index = join(root, '.git', 'index')
  const before = readFileSync(index)
  const warning = check(0).stderr
  expect(warning).toContain('未跟踪')
  expect(warning).toContain('…')
  const failure = check(1, '--strict-git').stdout
  for (const file of files) expect(failure).toContain(file)
  expect(readFileSync(index)).toEqual(before)
})

test('strict mode detects an absent required entry even without a Git diff, and a worktree deletion', () => {
  const { root, git, check } = checkout()
  git('rm', '-q', '--', 'tests/release-git.test.ts')
  git('commit', '-qm', 'omit test')
  expect(git('status', '--porcelain')).toBe('')
  expect(check(0).stderr).toContain('必需文件缺失')
  expect(check(1, '--strict-git').stdout).toContain('tests/release-git.test.ts')
  rmSync(join(root, 'scripts/check-package.mjs'))
  expect(check(1, '--strict-git').stdout).toContain('scripts/check-package.mjs')
})

test('ignored source and required documents are identified separately from untracked files', () => {
  const { git, write, check } = checkout()
  git('rm', '--cached', '-q', '--', 'CHANGELOG.md')
  write('.git/info/exclude', 'src/hidden.ts\nCHANGELOG.md\n')
  write('src/hidden.ts')
  const warning = check(0).stderr
  expect(warning).toContain('被忽略')
  expect(warning).not.toContain('未跟踪')
  const failure = check(1, '--strict-git').stdout
  expect(failure).toContain('src/hidden.ts')
  expect(failure).toContain('CHANGELOG.md')
})

test('a new ignore rule alone fails strict mode even when the required file is tracked', () => {
  const { write, check } = checkout()
  write('.git/info/exclude', 'LICENSE\n')
  expect(check(0).stderr).toContain('LICENSE')
  expect(check(1, '--strict-git').stdout).toMatch(/被忽略.*"LICENSE"/)
})

test('screenshot Git issues are advisory by default, but invalid PNG data always fails', () => {
  const { git, write, check } = checkout()
  git('rm', '--cached', '-q', '--', cover)
  write('.gitignore', `lib/\n${settings}\n`)
  const warning = check(0).stderr
  expect(warning).toContain(cover)
  expect(warning).toContain(settings)
  const failure = check(1, '--strict-git').stdout
  expect(failure).toContain(cover)
  expect(failure).toContain(settings)
  write(cover, 'invalid')
  expect(check(1).stdout).toContain('无效的 PNG')
})
