/**
 * Browser-session storage for platforms without DPAPI.
 *
 * Windows keeps the session in a DPAPI-sealed file (see `doubao-auth.ts`).
 * POSIX has no DPAPI equivalent available without a native dependency, so the
 * session goes to the OS credential store instead of a plain file:
 *
 *   Linux: libsecret's `secret-tool` → GNOME Keyring / KWallet Secret Service
 *   macOS: the login Keychain through `/usr/bin/security`
 *
 * SECURITY: the serialized cookie jar reaches the helper on stdin and is read
 * back on stdout; it never appears in argv or the child environment. Children
 * get an allow-listed environment (D-Bus/session variables only), not the
 * host's full environment. Nothing here logs a value.
 *
 * @module dsh-connect-doubao/auth-keyring
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

/** Result of looking the browser session up in the OS credential store. */
export type KeyringReadResult =
  | { ok: true; secret: string }
  | { ok: false; kind: 'missing' }
  | { ok: false; kind: 'unreadable'; detail: string }

/** Minimal spawnSync result shape, so tests can run without a real keyring. */
export interface KeyringCommandResult {
  status: number | null
  stdout?: string | null | undefined
  stderr?: string | null | undefined
  error?: Error | undefined
}

export interface KeyringDeps {
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Defaults to the real `fs.existsSync`; tests inject the helper lookup. */
  exists?: (path: string) => boolean
  /** Source environment; only the allow-listed names reach the helper. */
  env?: NodeJS.ProcessEnv
  /** Defaults to a real `spawnSync`; tests inject a fake. */
  run?: (command: string, args: string[], input: string | undefined, env: NodeJS.ProcessEnv) => KeyringCommandResult
}

const SECRET_TOOL_PATHS = [
  '/usr/bin/secret-tool',
  '/usr/local/bin/secret-tool',
  '/bin/secret-tool',
  '/snap/bin/secret-tool',
  '/run/current-system/sw/bin/secret-tool',
] as const
const SECRET_TOOL_LABEL = 'DSH Connect Doubao browser session'
const SECRET_TOOL_SERVICE = 'dsh-connect-doubao'
const SECRET_TOOL_TYPE = 'browser-session'
const SECURITY_PATH = '/usr/bin/security'
const KEYCHAIN_SERVICE = 'dsh-connect-doubao.browser-session'
const KEYCHAIN_ACCOUNT = 'dsh-connect-doubao'
const COMMAND_TIMEOUT_MS = 20_000
/** `security -i` reads a command line into a 4096-byte buffer: 4094 + newline. */
const SECURITY_LINE_MAX_BYTES = 4094

const CHILD_ENV_NAMES = [
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
] as const

function allowedEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of CHILD_ENV_NAMES) {
    const value = source[name]
    if (typeof value === 'string' && value !== '') env[name] = value
  }
  return env
}

function defaultRun(command: string, args: string[], input: string | undefined, env: NodeJS.ProcessEnv): KeyringCommandResult {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 1 << 20,
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
    input,
    env,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error }
}

/** One line of diagnostics; helper stderr never contains the secret. */
function failureDetail(result: KeyringCommandResult): string {
  if (result.error !== undefined) return result.error.message
  const stderr = (result.stderr ?? '').trim()
  if (stderr !== '') return stderr.split(/\r?\n/)[0]!.slice(0, 300)
  return `exit ${String(result.status)}`
}

function findSecretTool(deps: KeyringDeps): string | undefined {
  const exists = deps.exists ?? existsSync
  return SECRET_TOOL_PATHS.find((path) => exists(path))
}

function readLinuxKeyring(deps: KeyringDeps): KeyringReadResult {
  const tool = findSecretTool(deps)
  if (tool === undefined) {
    return { ok: false, kind: 'unreadable', detail: '没有找到 secret-tool（libsecret-tools），无法读取系统钥匙串里的登录态' }
  }
  const run = deps.run ?? defaultRun
  const result = run(
    tool,
    ['lookup', 'service', SECRET_TOOL_SERVICE, 'type', SECRET_TOOL_TYPE],
    undefined,
    allowedEnv(deps.env ?? process.env),
  )
  if (result.error !== undefined) return { ok: false, kind: 'unreadable', detail: failureDetail(result) }
  if (result.status === 0) {
    const secret = (result.stdout ?? '').replace(/\r?\n$/, '')
    return secret === '' ? { ok: false, kind: 'missing' } : { ok: true, secret }
  }
  // No matching item: exit 1, no output, no error text.
  if (result.status === 1 && (result.stderr ?? '').trim() === '') return { ok: false, kind: 'missing' }
  return { ok: false, kind: 'unreadable', detail: failureDetail(result) }
}

function writeLinuxKeyring(secret: string, deps: KeyringDeps): void {
  const tool = findSecretTool(deps)
  if (tool === undefined) {
    throw new Error('没有找到 secret-tool（libsecret-tools），无法把登录态保存到系统钥匙串；请先安装 libsecret-tools')
  }
  const run = deps.run ?? defaultRun
  const result = run(
    tool,
    ['store', `--label=${SECRET_TOOL_LABEL}`, 'service', SECRET_TOOL_SERVICE, 'type', SECRET_TOOL_TYPE],
    secret,
    allowedEnv(deps.env ?? process.env),
  )
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`写入系统钥匙串失败：${failureDetail(result)}`)
  }
}

function deleteLinuxKeyring(deps: KeyringDeps): void {
  const tool = findSecretTool(deps)
  if (tool === undefined) return
  const run = deps.run ?? defaultRun
  run(
    tool,
    ['clear', 'service', SECRET_TOOL_SERVICE, 'type', SECRET_TOOL_TYPE],
    undefined,
    allowedEnv(deps.env ?? process.env),
  )
}

function readMacKeychain(deps: KeyringDeps): KeyringReadResult {
  const run = deps.run ?? defaultRun
  const result = run(
    SECURITY_PATH,
    ['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w'],
    undefined,
    allowedEnv(deps.env ?? process.env),
  )
  if (result.error !== undefined) return { ok: false, kind: 'unreadable', detail: failureDetail(result) }
  if (result.status === 0) {
    const secret = (result.stdout ?? '').replace(/\r?\n$/, '')
    return secret === '' ? { ok: false, kind: 'missing' } : { ok: true, secret }
  }
  if (result.status === 44 || /could not be found/i.test(result.stderr ?? '')) return { ok: false, kind: 'missing' }
  return { ok: false, kind: 'unreadable', detail: failureDetail(result) }
}

function writeMacKeychain(secret: string, deps: KeyringDeps): void {
  // `-X` takes the password as hex, so no character in the JSON needs quoting.
  // The command goes through `security -i` on stdin, never in argv.
  const hex = Buffer.from(secret, 'utf8').toString('hex')
  const line = `add-generic-password -a ${KEYCHAIN_ACCOUNT} -s ${KEYCHAIN_SERVICE} -X ${hex} -U`
  if (Buffer.byteLength(line) + 1 > SECURITY_LINE_MAX_BYTES) {
    throw new Error('浏览器登录态过大，超过 macOS Keychain 单次写入上限，无法保存')
  }
  const run = deps.run ?? defaultRun
  const result = run(SECURITY_PATH, ['-i'], `${line}\n`, allowedEnv(deps.env ?? process.env))
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`写入 macOS Keychain 失败：${failureDetail(result)}`)
  }
}

function deleteMacKeychain(deps: KeyringDeps): void {
  const run = deps.run ?? defaultRun
  run(
    SECURITY_PATH,
    ['delete-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE],
    undefined,
    allowedEnv(deps.env ?? process.env),
  )
}

/** Read the browser session from the OS credential store (POSIX only). */
export function readKeyringSecret(deps: KeyringDeps = {}): KeyringReadResult {
  const platform = deps.platform ?? process.platform
  if (platform === 'linux') return readLinuxKeyring(deps)
  if (platform === 'darwin') return readMacKeychain(deps)
  return { ok: false, kind: 'unreadable', detail: `当前系统（${platform}）没有可用的系统凭据库` }
}

/** Store the browser session in the OS credential store (POSIX only). */
export function writeKeyringSecret(secret: string, deps: KeyringDeps = {}): void {
  const platform = deps.platform ?? process.platform
  if (platform === 'linux') return writeLinuxKeyring(secret, deps)
  if (platform === 'darwin') return writeMacKeychain(secret, deps)
  throw new Error(`当前系统（${platform}）没有可用的系统凭据库，无法保存浏览器登录态`)
}

/** Delete the stored browser session (POSIX only); absent entries are fine. */
export function deleteKeyringSecret(deps: KeyringDeps = {}): void {
  const platform = deps.platform ?? process.platform
  if (platform === 'linux') return deleteLinuxKeyring(deps)
  if (platform === 'darwin') return deleteMacKeychain(deps)
}
