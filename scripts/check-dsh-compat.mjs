/**
 * After npm ci and build: node scripts/check-dsh-compat.mjs [0.3|0.4]
 * Both rows are offline. On a cold npm cache, --warm-cache is a separate,
 * dependency-only step for 0.3; it never imports the plugin or runs hooks.
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { checkBuild } from './check-build.mjs'

const root = dirname(import.meta.dirname)
const probe = 'scripts/dsh-compat-probe.mjs'
const hosts = {
  '0.3': {
    '@deepseek-ai/cordis': '4.2.1',
    '@deepseek-ai/cosmokit': '1.10.1',
    '@deepseek-ai/schemastery': '3.20.1',
    '@deepseek-ai/dsh-llm': '0.3.0-rc.1',
    '@deepseek-ai/dsh-llm-pi-ai': '0.3.0-rc.1',
    '@earendil-works/pi-ai': '1.9.0',
  },
  '0.4': {
    '@deepseek-ai/cordis': '4.3.0',
    '@deepseek-ai/cosmokit': '1.11.0',
    '@deepseek-ai/schemastery': '3.21.0',
    '@deepseek-ai/dsh-llm': '0.4.0-rc.1',
    '@deepseek-ai/dsh-llm-pi-ai': '0.4.0-rc.1',
    '@earendil-works/pi-ai': '1.11.0',
  },
}

function installLegacy(dir, warm) {
  // Keep compatible locked transitives, not the 0.4 host or its newer SDK.
  // Even the optional loader would pull in incompatible Cordis peers.
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  for (const key of Object.keys(packages)) {
    if (key.includes('node_modules/@deepseek-ai/')) delete packages[key]
  }
  delete packages['node_modules/@earendil-works/pi-ai']
  packages[''] = { dependencies: hosts['0.3'] }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: hosts['0.3'] }))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
  try {
    execSync(`npm install --ignore-scripts --no-audit --no-fund ${warm ? '--prefer-offline' : '--offline'}`, {
      cwd: dir, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, npm_config_userconfig: join(dir, 'empty.npmrc'), npm_config_update_notifier: 'false' },
    })
  } catch (error) {
    if (!warm) console.error('If the 0.3 cache is cold, first run: node scripts/check-dsh-compat.mjs --warm-cache')
    throw error
  }
}

function run(version, warm = false) {
  const parent = resolve(tmpdir())
  const scratch = mkdtempSync(join(parent, 'doubao-dsh-compat-'))
  try {
    // The probe and lib/ must resolve peers from the SAME installation. Changing
    // cwd or NODE_PATH alone would still load the project's 0.4 ESM imports.
    const target = version === '0.3' ? scratch : root
    if (version === '0.3') {
      installLegacy(scratch, warm)
      if (warm) return
      cpSync(join(root, 'lib'), join(scratch, 'lib'), { recursive: true })
      mkdirSync(join(scratch, 'scripts'))
      copyFileSync(join(root, probe), join(scratch, probe))
    }
    const home = join(scratch, 'home')
    mkdirSync(home)
    execFileSync(process.execPath, [
      '--permission', `--allow-fs-read=${home}`, `--allow-fs-write=${home}`,
      ...['node_modules', 'lib', 'package.json'].map(file => `--allow-fs-read=${join(target, file)}`),
      join(target, probe), JSON.stringify(hosts[version]),
    ], {
      cwd: home, stdio: 'inherit', timeout: 30_000, windowsHide: true,
      // Do not inherit credentials, proxy settings, NODE_OPTIONS or CLI paths.
      env: {
        SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
        LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming'), TEMP: home, TMP: home,
        DSH_DOUBAO_CLI_BIN: join(home, 'disabled.exe'),
        DSH_DOUBAO_DISABLE_RENEWAL_PERSIST: '1',
      },
    })
  } finally {
    assert.equal(dirname(scratch), parent)
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

const [arg, extra] = process.argv.slice(2)
if (extra !== undefined || (arg !== undefined && arg !== '--warm-cache' && !Object.hasOwn(hosts, arg))) {
  throw new Error('Usage: node scripts/check-dsh-compat.mjs [0.3|0.4|--warm-cache]')
}
if (arg === '--warm-cache') {
  run('0.3', true)
} else {
  checkBuild()
  for (const version of arg ? [arg] : Object.keys(hosts)) run(version)
}
