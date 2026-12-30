import { describe, expect, it } from 'vitest'
import {
  deleteKeyringSecret,
  readKeyringSecret,
  writeKeyringSecret,
  type KeyringCommandResult,
  type KeyringDeps,
} from '../src/doubao-auth-keyring.ts'

interface Call {
  command: string
  args: string[]
  input: string | undefined
  env: NodeJS.ProcessEnv
}

function fakeRun(result: KeyringCommandResult): { calls: Call[]; run: NonNullable<KeyringDeps['run']> } {
  const calls: Call[] = []
  return {
    calls,
    run: (command, args, input, env) => {
      calls.push({ command, args: [...args], input, env: { ...env } })
      return result
    },
  }
}

const BASE_ENV = {
  HOME: '/home/alice',
  USER: 'alice',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  XDG_RUNTIME_DIR: '/run/user/1000',
  DEEPSEEK_API_KEY: 'must-not-leak',
}

function linuxDeps(run: KeyringDeps['run'], overrides: Partial<KeyringDeps> = {}): KeyringDeps {
  return {
    platform: 'linux',
    exists: (path) => path === '/usr/bin/secret-tool',
    env: BASE_ENV,
    run,
    ...overrides,
  }
}

function macDeps(run: KeyringDeps['run'], overrides: Partial<KeyringDeps> = {}): KeyringDeps {
  return { platform: 'darwin', env: BASE_ENV, run, ...overrides }
}

describe('Linux libsecret keyring (secret-tool)', () => {
  it('reads the session with secret-tool lookup', () => {
    const { calls, run } = fakeRun({ status: 0, stdout: '{"header":"h"}', stderr: '' })
    const result = readKeyringSecret(linuxDeps(run))
    expect(result).toEqual({ ok: true, secret: '{"header":"h"}' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('/usr/bin/secret-tool')
    expect(calls[0]!.args).toEqual(['lookup', 'service', 'dsh-connect-doubao', 'type', 'browser-session'])
    expect(calls[0]!.input).toBeUndefined()
  })

  it('treats exit 1 with no stderr as no stored session', () => {
    const { run } = fakeRun({ status: 1, stdout: '', stderr: '' })
    expect(readKeyringSecret(linuxDeps(run))).toEqual({ ok: false, kind: 'missing' })
  })

  it('reports an unreadable keyring when the helper fails', () => {
    const { run } = fakeRun({ status: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus\nmore' })
    const result = readKeyringSecret(linuxDeps(run))
    expect(result).toEqual({ ok: false, kind: 'unreadable', detail: 'Cannot autolaunch D-Bus' })
  })

  it('reports a missing helper instead of falling back to a plain file', () => {
    const { run } = fakeRun({ status: 0 })
    const result = readKeyringSecret(linuxDeps(run, { exists: () => false }))
    expect(result.ok).toBe(false)
    if (!result.ok && result.kind === 'unreadable') expect(result.detail).toContain('secret-tool')
  })

  it('writes the session on stdin and narrows the child environment', () => {
    const secret = '{"pairs":[["sessionid","s"]]}'
    const { calls, run } = fakeRun({ status: 0 })
    writeKeyringSecret(secret, linuxDeps(run))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual([
      'store',
      '--label=DSH Connect Doubao browser session',
      'service',
      'dsh-connect-doubao',
      'type',
      'browser-session',
    ])
    expect(calls[0]!.input).toBe(secret)
    expect(calls[0]!.args.join(' ')).not.toContain(secret)
    expect(calls[0]!.env).toEqual({
      HOME: '/home/alice',
      USER: 'alice',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
    })
    expect(JSON.stringify(calls[0]!.env)).not.toContain('must-not-leak')
  })

  it('throws a readable error when the keyring write fails', () => {
    const { run } = fakeRun({ status: 1, stdout: '', stderr: 'The name org.freedesktop.secrets was not provided' })
    expect(() => writeKeyringSecret('x', linuxDeps(run))).toThrow(/写入系统钥匙串失败.*org\.freedesktop\.secrets/)
  })

  it('clears the keyring item', () => {
    const { calls, run } = fakeRun({ status: 0 })
    deleteKeyringSecret(linuxDeps(run))
    expect(calls[0]!.args).toEqual(['clear', 'service', 'dsh-connect-doubao', 'type', 'browser-session'])
  })
})

describe('macOS Keychain (security)', () => {
  it('writes the session as hex through security -i stdin, never argv', () => {
    const secret = '{"pairs":[["sessionid","s"]]}'
    const { calls, run } = fakeRun({ status: 0 })
    writeKeyringSecret(secret, macDeps(run))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('/usr/bin/security')
    expect(calls[0]!.args).toEqual(['-i'])
    expect(calls[0]!.input).toBe(
      `add-generic-password -a dsh-connect-doubao -s dsh-connect-doubao.browser-session -X ${Buffer.from(secret, 'utf8').toString('hex')} -U\n`,
    )
    expect(calls[0]!.args.join(' ')).not.toContain(secret)
    expect(calls[0]!.input).not.toContain(secret)
  })

  it('reads the password with find-generic-password -w and trims the newline', () => {
    const { calls, run } = fakeRun({ status: 0, stdout: '{"a":1}\n', stderr: '' })
    const result = readKeyringSecret(macDeps(run))
    expect(result).toEqual({ ok: true, secret: '{"a":1}' })
    expect(calls[0]!.args).toEqual([
      'find-generic-password', '-a', 'dsh-connect-doubao', '-s', 'dsh-connect-doubao.browser-session', '-w',
    ])
  })

  it('treats exit 44 or "could not be found" as no stored session', () => {
    expect(readKeyringSecret(macDeps(fakeRun({ status: 44, stderr: '' }).run))).toEqual({ ok: false, kind: 'missing' })
    expect(readKeyringSecret(macDeps(fakeRun({
      status: 1,
      stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
    }).run))).toEqual({ ok: false, kind: 'missing' })
  })

  it('deletes the item', () => {
    const { calls, run } = fakeRun({ status: 0 })
    deleteKeyringSecret(macDeps(run))
    expect(calls[0]!.args).toEqual([
      'delete-generic-password', '-a', 'dsh-connect-doubao', '-s', 'dsh-connect-doubao.browser-session',
    ])
  })

  it('refuses a payload that would overflow the interactive line buffer', () => {
    const { run } = fakeRun({ status: 0 })
    expect(() => writeKeyringSecret('x'.repeat(3000), macDeps(run))).toThrow(/上限/)
  })
})

describe('unsupported platforms', () => {
  it('reports no credential store and refuses to store', () => {
    const { run } = fakeRun({ status: 0 })
    const result = readKeyringSecret({ platform: 'freebsd', run, env: BASE_ENV, exists: () => true })
    expect(result.ok).toBe(false)
    expect(() => writeKeyringSecret('x', { platform: 'freebsd', run, env: BASE_ENV, exists: () => true }))
      .toThrow(/没有可用的系统凭据库/)
  })
})
