import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, vi } from 'vitest'
import type { ProfileProbeDeps } from '../src/doubao-profile.ts'

// Establish the baseline before module initialization. Tests use vi.unstubAllEnvs()
// to return to this sandbox, not to the environment of the machine running them.
const root = resolve(tmpdir())
const home = mkdtempSync(join(root, 'dsh-doubao-vitest-'))
afterAll(() => {
  if (dirname(home) === root) rmSync(home, { recursive: true, force: true, maxRetries: 2 })
})

process.env.HOME = process.env.USERPROFILE = home
process.env.LOCALAPPDATA = join(home, 'Local')
process.env.APPDATA = join(home, 'Roaming')
process.env.XDG_DATA_HOME = join(home, '.local', 'share')
// Do not let the machine's custom Harness home escape this worker's sandbox.
delete process.env.DSH_HOME
delete process.env.HOMEDRIVE
delete process.env.HOMEPATH
if (homedir() !== home) throw new Error('Vitest worker did not adopt the isolated home directory')

// CLI workspace (including project skills), trajectories and artifacts now
// default to the isolated home or LocalAppData. Keep uploads explicit for image tests.
process.env.DSH_DOUBAO_CLI_BIN = process.env.DOUBAO_CLI_BIN = join(home, 'disabled-doubao.exe')
process.env.DSH_DOUBAO_IMAGE_DIR = join(home, 'uploads')
delete process.env.DSH_DOUBAO_CLI_CWD
delete process.env.DSH_DOUBAO_CLI_AGENT_MODE_DIR
delete process.env.DSH_DOUBAO_ARTIFACT_DIR
delete process.env.DSH_DOUBAO_PROFILE
delete process.env.DOUBAO_CLIENT_APP
delete process.env.DOUBAO_CLIENT_USER_DATA

delete process.env.DSH_DOUBAO_IDLE_TIMEOUT_MS
delete process.env.DSH_DOUBAO_TOOL_TIMEOUT_MS
delete process.env.DSH_DOUBAO_DEBUG_TOOLS
delete process.env.DSH_DOUBAO_DEBUG_PROMPT
delete process.env.DSH_DOUBAO_DEBUG_PLAN
process.env.DSH_DOUBAO_DISABLE_RENEWAL_PERSIST = '1'
process.env.DSH_DOUBAO_DISABLE_AUTO_SERVICE = '1'

// Account HTTP probes fixed installation paths at import time, even without overrides.
vi.mock('../src/doubao-client-identity.ts', () => ({
  readInstalledClientIdentity: () => ({ pcVersion: '', runtimeVersion: '', chromiumVersion: '', deviceId: '', sources: [] }),
}))

// Skip real user enumeration, process queries and drive scans, but run the real
// discovery logic with test fixtures. The scanRoots getter must stay lazy.
vi.mock('../src/doubao-profile.ts', async (original) => {
  const profile = await original<typeof import('../src/doubao-profile.ts')>()
  const isolated = (deps: ProfileProbeDeps = {}): ProfileProbeDeps => Object.create(deps, {
    appDataBases: { get: () => deps.appDataBases ?? [] },
    processCommandLines: { get: () => deps.processCommandLines ?? (() => []) },
    scanRoots: { get: () => deps.scanRoots ?? [] },
  })
  return {
    ...profile,
    listDoubaoProfiles: (deps?: ProfileProbeDeps) => profile.listDoubaoProfiles(isolated(deps)),
    findDoubaoUserDataDir: (deps?: ProfileProbeDeps) => profile.findDoubaoUserDataDir(isolated(deps)),
    describeProfileLocation: (deps?: ProfileProbeDeps) => profile.describeProfileLocation(isolated(deps)),
  }
})
