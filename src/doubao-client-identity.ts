/**
 * Client identity read from the installed Doubao app at RUNTIME.
 *
 * Installed versions and device identities can change after an update or
 * reinstall. Never embed a device id from a development machine in the plugin.
 *
 * WHERE THE VALUES COME FROM
 * --------------------------
 *   pc_version       app/manifest.json -> version          (the app build)
 *   chromium_version app/<chromium>.manifest (file name)   (the embedded Chromium)
 *   device_id        User Data/Local State -> aha.device.device_id
 *                    (the long-lived device id the client registers)
 *   runtime_version  the web runtime the client embeds; the browser
 *                    fingerprint already knows it
 *
 * Missing values are empty. Account requests can fall back to version strings,
 * but omit unknown device identifiers.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dshHomePath } from './dsh-home.ts'

export interface InstalledClientIdentity {
  /** The Doubao app build, e.g. 2.39.21. */
  pcVersion: string
  /** The web runtime the client embeds, e.g. 3.47.1. */
  runtimeVersion: string
  /** The Chromium build the app embeds, e.g. 147.0.7727.149. */
  chromiumVersion: string
  /** The long-lived device id the client registered on this machine. */
  deviceId: string
  /** Where the values came from — for the diagnostic surface, not secrets. */
  sources: string[]
}

function appCandidates(): string[] {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files'
  return [
    process.env.DOUBAO_CLIENT_APP,
    'E:\\DoubaoWork\\app',
    'E:\\Doubao\\app',
    join(local, 'DoubaoWork', 'app'),
    join(local, 'Doubao', 'app'),
    join(programFiles, 'DoubaoWork', 'app'),
  ].filter((value): value is string => typeof value === 'string' && value !== '')
}

function userDataCandidates(): string[] {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  return [
    process.env.DOUBAO_CLIENT_USER_DATA,
    'E:\\DoubaoWork\\User Data',
    'E:\\Doubao\\User Data',
    join(local, 'DoubaoWork', 'User Data'),
    join(local, 'Doubao', 'User Data'),
  ].filter((value): value is string => typeof value === 'string' && value !== '')
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

/** Read whatever the installed client can tell us. Never throws. */
export function readInstalledClientIdentity(): InstalledClientIdentity {
  const identity: InstalledClientIdentity = {
    pcVersion: '',
    runtimeVersion: '',
    chromiumVersion: '',
    deviceId: '',
    sources: [],
  }

  for (const dir of appCandidates()) {
    const manifest = readJson(join(dir, 'manifest.json')) as { version?: unknown } | undefined
    const version = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
    if (/^\d+(\.\d+)*$/.test(version)) {
      identity.pcVersion = version
      identity.sources.push(join(dir, 'manifest.json'))
    }
    try {
      for (const name of readdirSync(dir)) {
        const match = /^(\d+\.\d+\.\d+\.\d+)\.manifest$/.exec(name)
        if (match) {
          identity.chromiumVersion = match[1]!
          identity.sources.push(join(dir, name))
          break
        }
      }
    } catch {
      // No readable app directory here.
    }
    if (identity.pcVersion && identity.chromiumVersion) break
  }

  for (const dir of userDataCandidates()) {
    const state = readJson(join(dir, 'Local State')) as
      | { aha?: { device?: { device_id?: unknown } } }
      | undefined
    const deviceId = typeof state?.aha?.device?.device_id === 'string'
      ? state.aha.device.device_id.trim()
      : ''
    if (/^[0-9A-Za-z_-]{8,64}$/.test(deviceId)) {
      identity.deviceId = deviceId
      identity.sources.push(join(dir, 'Local State'))
      break
    }
  }

  // The embedded web runtime tracks the web container's own version, which
  // the browser fingerprint already recorded.
  const fingerprint = readJson(dshHomePath('doubao-browser-fingerprint.json')) as
    | { query?: Record<string, unknown> }
    | undefined
  const query = fingerprint?.query ?? {}
  const runtime = typeof query.pc_version === 'string' ? query.pc_version.trim() : ''
  if (/^\d+(\.\d+)*$/.test(runtime)) {
    identity.runtimeVersion = runtime
    identity.sources.push('doubao-browser-fingerprint.json')
  }

  return identity
}
