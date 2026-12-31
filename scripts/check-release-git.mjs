import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { join } from 'node:path'

// A fresh checkout can't enumerate a file that was never committed. Pin the
// release entry points and configuration as well as scanning for new inputs.
export const requiredReleaseFiles = [
  '.gitignore', '.github/workflows/ci.yml', 'package.json', 'package-lock.json',
  'tsconfig.json', 'tsconfig.client.json', 'tsdown.config.ts', 'vitest.config.ts',
  'cordis.patch.yml', 'screenshots.json', 'README.md', 'README.en.md', 'LICENSE', 'CHANGELOG.md',
  'awesome-dsh-plugin-submission/Wahwayhale__dsh-connect-doubao.yml',
  'src/index.ts', 'src/client/index.ts', 'src/bin.ts', 'src/cli-probe.ts', 'src/cli-doctor.ts',
  'tests/setup-env.ts', 'tests/release-git.test.ts',
  'scripts/publish.ps1', 'scripts/publish-checklist.mjs', 'scripts/check-release-git.mjs',
  'scripts/check-locale-literals.mjs', 'scripts/client-bundle-smoke.mjs', 'scripts/validate-submission.mjs',
  'scripts/check-build.mjs', 'scripts/check-dsh-compat.mjs', 'scripts/dsh-compat-probe.mjs',
  'scripts/check-package.mjs', 'scripts/package-acp-fixture.mjs', 'scripts/package-turn-probe.mjs',
]

export function checkReleaseGit(root, strict = false, screenshots = []) {
  const required = new Set([...requiredReleaseFiles, ...screenshots])
  const scope = [
    'src', 'tests', 'scripts', '.github', 'awesome-dsh-plugin-submission',
    ':(glob)tsconfig*.json', ':(glob)*.config.*',
    ...Array.from(required, file => ':(literal)' + file),
  ]
  function files(...flags) {
    return execFileSync('git', ['--no-optional-locks', 'ls-files', '-z', ...flags, '--', ...scope], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\0').filter(Boolean)
  }

  const tracked = new Set(files('--cached'))
  const pending = new Set(files('--others', '--deleted', '--exclude-standard'))
  // Check the index too: a new ignore rule can hide a previously tracked input
  // on re-add. Git resolves negations and local/global excludes for both lists.
  const ignored = new Set(files('--cached', '--others', '--ignored', '--exclude-standard').filter(file => {
    if (required.has(file)) return true
    // Don't suggest committing local logs, credentials or build caches.
    if (/(^|\/)(node_modules|dist|lib|coverage)\//.test(file)) return false
    return /\.(?:[cm]?[jt]sx?|ps1|py|sh|ya?ml|jsonc?)$/i.test(file)
  }))
  const missing = []
  for (const file of required) {
    if (!statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) {
      missing.push(file)
      pending.delete(file)
    } else if (!tracked.has(file) && !ignored.has(file)) {
      pending.add(file)
    }
  }

  if (!missing.length && !pending.size && !ignored.size) return
  const problems = []
  function describe(label, paths) {
    const preview = strict ? paths : paths.slice(0, 6)
    return `${label}（${paths.length}）：${preview.map(file => JSON.stringify(file)).join(', ')}${preview.length < paths.length ? ' …' : ''}`
  }
  if (missing.length) problems.push(describe('必需文件缺失', missing.sort()))
  if (pending.size) problems.push(describe('未跟踪或缺失', [...pending].sort()))
  if (ignored.size) problems.push(describe('被忽略，请用 git check-ignore -v --no-index 核对', [...ignored].sort()))
  const message = problems.join('；') + '。请逐项核对 git status --short -uall。'
  if (strict) throw new Error(message)
  return message
}
