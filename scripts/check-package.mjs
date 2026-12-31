/** Run after build: node scripts/check-package.mjs. No lifecycle hooks or registry access. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkBuild } from './check-build.mjs'

checkBuild()

const root = dirname(import.meta.dirname)
const peers = join(root, 'node_modules')
const parent = realpathSync(tmpdir())
const dir = mkdtempSync(join(parent, 'dsh-package-'))
const env = {
  SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
  LOCALAPPDATA: join(dir, 'Local'), APPDATA: join(dir, 'Roaming'),
}

function npm(command, ...args) {
  // npm.cmd needs a shell. Invoke npm's JS entry directly on Windows instead.
  const cli = process.env.npm_execpath?.endsWith('npm-cli.js') ? process.env.npm_execpath
    : process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : null
  const argv = [command, '--ignore-scripts', ...args, '--offline']
  if (cli) argv.unshift(cli)
  return execFileSync(cli ? process.execPath : 'npm', argv, {
    cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 60_000,
    env: {
      ...env, PATH: process.env.PATH, npm_config_cache: join(dir, 'cache'),
      npm_config_userconfig: join(dir, 'empty.npmrc'), npm_config_globalconfig: join(dir, 'global.npmrc'),
      npm_config_update_notifier: 'false',
    },
  })
}

try {
  writeFileSync(join(dir, 'package.json'), '{"private":true}')
  const [pack] = JSON.parse(npm('pack', '--json', root))
  npm('install', '--legacy-peer-deps', '--no-save', '--no-audit', '--no-fund', `./${pack.filename}`)

  const installed = join(dir, 'node_modules', pack.name)
  const paths = new Set(pack.files.map(file => file.path))
  function file(target) {
    assert.equal(typeof target, 'string', 'Expected a file path in the packed manifest')
    const path = target.replace(/^\.\//, '')
    assert(paths.has(path), `Missing from ${pack.filename}: ${target}`)
    const full = join(installed, path)
    const stat = statSync(full)
    assert(stat.isFile() && stat.size > 0, `Missing or empty installed file: ${target}`)
    return full
  }
  function checkExports(target) {
    if (typeof target === 'string') return file(target)
    for (const child of Object.values(target)) checkExports(child)
  }

  const manifest = file('package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.equal(pkg.name, pack.name)
  assert.equal(pkg.version, pack.version)
  checkExports(pkg.exports)
  const entry = file(pkg.main)
  assert.equal(file(pkg.exports['.'].default), entry)
  assert.equal(file(pkg.exports['.'].types), file(pkg.types))
  assert.equal(file(pkg.exports['./cordis.patch.yml']), file(pkg.dsh.bundle.patch))
  assert.equal(file(pkg.exports['./package.json']), manifest)
  assert.equal(file(pkg.exports['./client']), file('lib/client.js'))
  const bins = Object.keys(pkg.bin)
  for (const name of [pkg.name, pkg.name + '-doctor', pkg.name + '-probe']) {
    assert(bins.includes(name), 'Missing command: ' + name)
  }
  for (const name of bins) {
    const bin = file(pkg.bin[name])
    assert.match(readFileSync(bin, 'utf8'), /^#!\/usr\/bin\/env node\r?\n/, 'Missing Node shebang: ' + name)
    const command = process.platform === 'win32' ? name + '.cmd' : name
    assert(statSync(join(dir, 'node_modules', '.bin', command)).isFile(), 'No installed command: ' + name)
  }
  const images = JSON.parse(readFileSync(file('screenshots.json'), 'utf8'))
  assert(Array.isArray(images) && images.length, 'No screenshots declared')
  images.forEach(file)

  // Link only the host peers, never the workspace package or its entire node_modules.
  for (const name of Object.keys(pkg.peerDependencies)) {
    if (pkg.peerDependenciesMeta?.[name]?.optional) continue
    const dest = join(dir, 'node_modules', name)
    mkdirSync(dirname(dest), { recursive: true })
    symlinkSync(realpathSync(join(peers, name)), dest, 'junction')
  }

  const probe = join(dir, 'consumer.mjs')
  writeFileSync(probe, `
    import assert from 'node:assert/strict'
    import net from 'node:net'
    import { fileURLToPath } from 'node:url'
    const [name, expected] = process.argv.slice(2)
    assert.equal(fileURLToPath(import.meta.resolve(name)), expected)
    globalThis.fetch = net.Socket.prototype.connect = net.Server.prototype.listen = () => {
      process.exitCode = 1
      throw new Error('Unexpected network access during import')
    }
    const plugin = await import(name)
    assert.equal(plugin.default.name, name)
    assert.equal(typeof plugin.apply, 'function')
    assert.equal(plugin.default.apply, plugin.apply)
  `)
  execFileSync(process.execPath, [
    '--permission', `--allow-fs-read=${dir}`, `--allow-fs-read=${peers}`, probe, pkg.name, entry,
  ], {
    cwd: dir, windowsHide: true, stdio: 'inherit', timeout: 30_000,
    env: { ...env, DSH_DOUBAO_CLI_BIN: join(dir, 'disabled.exe'), DSH_DOUBAO_DISABLE_RENEWAL_PERSIST: '1' },
  })
  console.log(`PASS: ${pack.filename} (${paths.size} files, ${bins.length} bins, ${images.length} screenshots), offline import by name`)

  // Exercise the same installation, not lib/ in the checkout. Only the runtime
  // probe needs child processes, and only its empty home should be writable.
  const home = join(dir, 'home')
  mkdirSync(home)
  for (const script of ['package-turn-probe.mjs', 'package-acp-fixture.mjs']) {
    copyFileSync(join(root, 'scripts', script), join(dir, script))
  }
  execFileSync(process.execPath, [
    '--permission', '--allow-child-process', `--allow-fs-read=${dir}`, `--allow-fs-read=${peers}`,
    `--allow-fs-write=${home}`, join(dir, 'package-turn-probe.mjs'), pkg.name, entry,
  ], {
    cwd: home, windowsHide: true, stdio: 'inherit', timeout: 45_000,
    env: {
      SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TEMP: home, TMP: home,
      LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming'),
      DSH_DOUBAO_CLI_BIN: join(home, 'disabled.exe'), DSH_DOUBAO_DISABLE_RENEWAL_PERSIST: '1',
    },
  })
} finally {
  assert.equal(dirname(dir), parent)
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
