/** Read-only metadata checks, not a release verdict. Use npm run check:release for the full gate. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkReleaseGit } from './check-release-git.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const { values: { 'strict-git': strictGit } } = parseArgs({
  options: { 'strict-git': { type: 'boolean', default: false } },
})
const results = []

function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, pass: true, detail: detail ?? '' })
  } catch (error) {
    results.push({ name, pass: false, detail: (error && error.message) || String(error) })
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

// --- 1. repository -----------------------------------------------------------
check('git 仓库存在（.git/）', () => {
  assert(existsSync(join(ROOT, '.git')), '未找到 .git —— 先执行 git init')
  return '.git/ 存在'
})

check('仓库至少有一个 commit', () => {
  const out = execFileSync('git', ['log', '--oneline', '-1'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert(out.trim().length > 0, '仓库还没有 commit —— 先 git commit')
  return out.trim()
})

// --- 2. screenshots and Git coverage -----------------------------------------
const screenshots = []
check('screenshots.json 的市场截图在位', () => {
  const images = JSON.parse(readFileSync(join(ROOT, 'screenshots.json'), 'utf8'))
  assert(Array.isArray(images) && images.length > 0, 'screenshots.json 必须是非空数组')
  for (const required of ['quota-card', 'settings-section']) {
    assert(images.includes('docs/assets/dsh-connect-doubao-' + required + '.png'), '缺少主图：' + required)
  }
  for (const rel of images) {
    assert(typeof rel === 'string' && /^docs\/assets\/[^/\\]+\.png$/.test(rel), '无效的截图路径：' + rel)
    screenshots.push(rel)
  }
  for (const rel of screenshots) {
    const data = readFileSync(join(ROOT, rel))
    assert(data.length > 1024 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', '无效的 PNG：' + rel)
  }
  return screenshots.length + ' 张 PNG'
})

check('核对发布输入的 Git 跟踪状态', () => {
  const warning = checkReleaseGit(ROOT, strictGit, screenshots)
  if (!warning) return '必要文件和市场截图已纳入 Git 索引'
  console.warn(`注意：${warning}`)
  return '开发模式仅提醒；提交前请用 --strict-git 复核'
})

// --- 3. build artifacts ------------------------------------------------------
check('lib/client.js 在位且为 CJS（M7 崩溃修复）', () => {
  const p = join(ROOT, 'lib', 'client.js')
  assert(existsSync(p), '缺少 lib/client.js —— 先 npm run build')
  const first = readFileSync(p, 'utf8').split('\n').find(l => l.trim() !== '') ?? ''
  assert(first.includes('window.__ModuleLoader__.load('),
    `首行是 ${JSON.stringify(first.slice(0, 60))}，不是 __ModuleLoader__ 包装 —— ESM 产物会让桌面端启动即崩`)
  return `首行: ${first.trim().slice(0, 48)}`
})

check('lib/index.js 在位（宿主 provider 入口）', () => {
  assert(existsSync(join(ROOT, 'lib', 'index.js')), '缺少 lib/index.js')
  return '存在'
})

// --- 4. metadata -------------------------------------------------------------
check('package.json 无 TODO 占位符', () => {
  const found = JSON.stringify(pkg).match(/TODO[A-Z-]*/g)
  assert(!found, `仍有占位符：${[...new Set(found)].join(', ')}`)
  return '干净'
})

check('package.json 声明了 repository / homepage / bugs', () => {
  for (const key of ['repository', 'homepage', 'bugs']) {
    assert(pkg[key], `缺少 ${key}`)
  }
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository.url
  assert(/git\+https:\/\/github\.com\//.test(repoUrl),
    `repository.url 应带 git+ 前缀，当前是 ${repoUrl}`)
  return repoUrl
})

check('package.json 的 files 含 docs/assets（否则市场页无图）', () => {
  assert(Array.isArray(pkg.files) && pkg.files.includes('docs/assets'), 'files 里没有 docs/assets')
  return 'docs/assets 已在 files 中'
})

check('官方 @deepseek-ai/* 走 peerDependencies（市场 R11）', () => {
  const peers = Object.keys(pkg.peerDependencies ?? {})
  assert(peers.length > 0, 'peerDependencies 为空')
  const deps = Object.keys(pkg.dependencies ?? {})
  const leaked = deps.filter(d => d.startsWith('@deepseek-ai/'))
  assert(leaked.length === 0, `这些官方包被放进了 dependencies：${leaked.join(', ')}`)
  return `${peers.length} 个 peer 依赖，0 个官方包泄漏到 dependencies`
})

// --- 5. docs -----------------------------------------------------------------
for (const rel of ['README.md', 'README.en.md', 'LICENSE']) {
  check(`必需文件存在：${rel}`, () => {
    const p = join(ROOT, rel)
    assert(existsSync(p), `缺少 ${rel}`)
    return `${readFileSync(p).length} 字节`
  })
}

check('两份 README 都嵌了主图', () => {
  for (const rel of ['README.md', 'README.en.md']) {
    const text = readFileSync(join(ROOT, rel), 'utf8')
    assert(/!\[.*\]\(docs\/assets\/.*\.png\)/.test(text), `${rel} 没有嵌入 docs/assets 下的图片`)
  }
  return '两份都嵌了'
})

// --- 6. submission -----------------------------------------------------------
check('投稿 YAML 通过全部规则校验', () => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'validate-submission.mjs')], {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  return 'validate-submission.mjs 通过'
})

// --- report ------------------------------------------------------------------
const failed = results.filter(r => !r.pass)
const width = Math.max(...results.map(r => r.name.length))
console.log('='.repeat(width + 34))
console.log('发布前检查 · dsh-connect-doubao')
console.log('='.repeat(width + 34))
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.detail}`)
}
console.log('-'.repeat(width + 34))
console.log(`${results.length - failed.length}/${results.length} 通过`)

if (failed.length === 0) {
  console.log('\n本地元数据检查通过，不代表已完成宿主验收或可以发布。见 RELEASE-CHECKLIST.md。')
} else {
  console.log(`\nNOT READY —— ${failed.length} 项未通过：`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
}
process.exitCode = failed.length === 0 ? 0 : 1
