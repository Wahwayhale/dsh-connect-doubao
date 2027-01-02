/** CLI process defaults and workspace safeguards shared by all invocation modes. */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, opendirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { dshHomePath } from './dsh-home.ts'

export function resolveCliBinary(): string {
  const override = process.env.DSH_DOUBAO_CLI_BIN ?? process.env.DOUBAO_CLI_BIN
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const native = join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
    if (existsSync(native)) return native
  } else if (process.platform === 'darwin') {
    const native = join(homedir(), 'Library', 'Application Support', 'doubao_cli', 'app', 'current', 'doubao')
    if (existsSync(native)) return native
  } else {
    const native = join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'doubao_cli', 'app', 'current', 'doubao')
    if (existsSync(native)) return native
  }
  return 'doubao'
}

function defaultCliWorkdir(): string {
  return dshHomePath('doubao-cli-workspace')
}

/** Shared by CLI cwd/-C and image staging. Never redirect a configured path to protect the note. */
export function cliWorkdir(): string {
  const dir = resolve(process.env.DSH_DOUBAO_CLI_CWD?.trim() || defaultCliWorkdir())
  mkdirSync(dir, { recursive: true })
  return dir
}

export function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' }
}

const WORKSPACE_AGENTS_NOTE = [
  '# 外部调用隔离目录',
  '',
  '本目录由外部程序（DeepSeek Harness 插件）以非交互方式使用，不是用户的项目工作区。',
  '- 普通对话与推理请求请直接输出文字回答，不要在本目录创建或修改文件，也不要运行本地 Bash/PowerShell 命令。',
  '- 图片附件例外：当提示词中给出本目录 `uploads` 下的图片文件路径时，那些是用户上传的图片附件，请直接使用 `Read` 工具读取这些图片文件查看画面内容并回答，这是允许且预期的操作，不要拒绝读取。',
  '- 只有当调用方在提示词中给出 ```doubao-tool 工具契约时，才严格按该契约输出围栏（那些工具由外部执行器运行）。',
  '- 图像生成请求属于云端生图技能，正常生成图片并在回复中给出图片链接即可，无需在本地落盘。',
  '',
].join('\n')

/** Only bootstrap a fresh workspace. Images may already have been staged before the first turn. */
function canSeedWorkspace(workdir: string): boolean {
  const home = homedir()
  if (dirname(workdir) === workdir || relative(workdir, home) === '' || relative(workdir, process.cwd()) === '') return false
  if (!lstatSync(workdir).isDirectory()) return false // includes symlinks and Windows junctions

  // Stop at the first unrelated entry, even for projects without a known manifest.
  const dir = opendirSync(workdir)
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name
      if (name !== 'uploads' || !entry.isDirectory()) return false
    }
  } finally {
    dir.closeSync()
  }

  // An empty custom cwd can itself be a subdirectory of a project. Check physical
  // ancestors without changing the path handed to the CLI or listing parent directories.
  if (relative(workdir, defaultCliWorkdir()) === '') return true
  const markers = ['.git', '.hg', '.svn', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']
  for (let parent = dirname(realpathSync.native(workdir)); parent !== dirname(parent); parent = dirname(parent)) {
    if (markers.some((name) => lstatSync(join(parent, name), { throwIfNoEntry: false }) !== undefined)) return false
    if (relative(parent, home) === '') break
  }
  return true
}

export function ensureWorkspaceAgentsNote(workdir: string): void {
  try {
    if (!canSeedWorkspace(workdir)) return
    // Never refresh even an older plugin note. Another process can win the create race.
    writeFileSync(join(workdir, 'AGENTS.md'), WORKSPACE_AGENTS_NOTE, { flag: 'wx' })
  } catch {
    // Existing note, inaccessible directory or failed inspection: keep the cwd and skip the note.
  }
}

// Keep a single live binding for stream turns, ACP, login and process-tree cleanup.
export let spawnImpl: typeof spawn = spawn
let execFileImpl: typeof execFile = execFile

/** Partial test overrides compose; only an explicit reset restores both functions. */
export function setCliProcessOverrides(next: { spawn?: typeof spawn; execFile?: typeof execFile } | undefined): void {
  if (next === undefined) {
    spawnImpl = spawn
    execFileImpl = execFile
    return
  }
  if (next.spawn !== undefined) spawnImpl = next.spawn
  if (next.execFile !== undefined) execFileImpl = next.execFile
}

/** Run a CLI command that prints a single JSON document to stdout. */
export function execCliJson(
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string; signal?: AbortSignal } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    // Passing an already-aborted signal to execFile can still start the child.
    options.signal?.throwIfAborted()
    execFileImpl(resolveCliBinary(), [...args], {
      cwd: options.cwd ?? cliWorkdir(),
      env: cliEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: options.timeoutMs ?? 45_000,
      ...(options.signal ? { signal: options.signal } : {}),
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
      const err = typeof stderr === 'string' ? stderr : String(stderr ?? '')
      if (error) {
        const wrapped = new Error(cleanStderr(err) || String(error.message || 'CLI command failed')) as Error & { stdout?: string; stderr?: string; code?: unknown }
        wrapped.stdout = out
        wrapped.stderr = err
        wrapped.code = (error as { code?: unknown }).code
        rejectPromise(wrapped)
        return
      }
      resolvePromise({ stdout: out, stderr: err })
    })
  })
}

export function cleanStderr(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.includes('[cli-chat]'))
    .join(' | ')
    .slice(0, 600)
}

// `exit` proves the process is gone, not that all its output has arrived.
// Normally `close` follows immediately; inherited pipes can keep it pending forever.
export const CLI_STDIO_DRAIN_MS = 500
export const CLI_KILL_WAIT_MS = 1_000

export function watchCliClose(
  child: ChildProcess,
  onExit: () => void,
  onClose: (code: number | null, drainExpired: boolean) => void,
): () => void {
  let drain: ReturnType<typeof setTimeout> | undefined
  const detach = (): void => {
    if (drain !== undefined) clearTimeout(drain)
    child.off('exit', exit)
    child.off('close', close)
    // A cancelled turn also detaches, including between exit and close.
    // No more output can be consumed; inherited pipe handles must not keep
    // the host alive after the drain timer has been disarmed.
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
  const close = (code: number | null): void => {
    detach()
    onClose(code, false)
  }
  const exit = (code: number | null): void => {
    drain = setTimeout(() => {
      detach()
      onClose(code, true)
    }, CLI_STDIO_DRAIN_MS)
    drain.unref?.()
    onExit()
  }
  child.once('exit', exit)
  child.once('close', close)
  return detach
}

/** Arm BEFORE kill: a synchronous exit must not be missed. Never wait for inherited pipes. */
export function waitForCliExit(child: ChildProcess): Promise<void> | undefined {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return
  return new Promise<void>(resolve => {
    const done = (): void => {
      clearTimeout(timer)
      child.off('exit', done)
      child.off('close', done)
      resolve()
    }
    const timer = setTimeout(done, CLI_KILL_WAIT_MS)
    timer.unref?.()
    child.once('exit', done)
    child.once('close', done)
  })
}

/**
 * Stop an `acp serve` frontend process directly without `taskkill /T`.
 *
 * When the user has not started `doubao --service-start`, the first `acp serve`
 * spawns the shared `doubao --type=service` daemon as its child. Using `/T`
 * kills that shared backend for every active ACP session and forces a 3–12s
 * cold restart on the next turn. ACP denies shell/write permissions, so the
 * frontend has no untrusted descendant processes to tree-kill.
 */
export function killCliAcpProcess(child: ChildProcess): void {
  try { child.stdin?.end() } catch { /* already closed */ }
  try { child.kill('SIGKILL') } catch { /* already gone */ }
}

/** Kill a CLI child and its Windows child tree on abort/timeout. */
export function killCliProcessTree(child: ChildProcess): void {
  try { child.kill('SIGKILL') } catch { /* already gone */ }
  if (process.platform === 'win32' && child.pid !== undefined && child.pid > 0) {
    try {
      const killer = spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => { /* direct kill already ran */ })
      killer.unref()
    } catch {
      // taskkill missing — direct kill already ran.
    }
  }
}
