import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CORE_AUTH_COOKIE_NAMES,
  REQUIRED_COOKIE_NAMES,
  clearCredentialCache,
  invalidateCredentialCache,
  loadBrowserCredentials,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from '../src/doubao-auth.ts'
import { browserCandidates } from '../src/doubao-auth-browser.ts'
import { fetchQuota, invalidateQuotaCache } from '../src/doubao-quota.ts'
import { applyRenewals, invalidateRenewals } from '../src/doubao-account-http.ts'
import { classifyQuotaView, type DoubaoQuotaView } from '../src/client/contract.ts'
import { zh, en } from '../src/client/locales.ts'

// The POSIX keyring is the OS credential store; keep tests off the real one.
const keyringState = vi.hoisted(() => {
  const state: { secret: string | undefined } = { secret: undefined }
  return {
    state,
    readKeyringSecret: vi.fn(() =>
      state.secret === undefined
        ? { ok: false as const, kind: 'missing' as const }
        : { ok: true as const, secret: state.secret }),
    writeKeyringSecret: vi.fn((secret: string) => { state.secret = secret }),
    deleteKeyringSecret: vi.fn(() => { state.secret = undefined }),
  }
})

vi.mock('../src/doubao-auth-keyring.ts', () => keyringState)

const sampleCreds = {
  ok: true,
  header: REQUIRED_COOKIE_NAMES.map((name) => `${name}=v`).join('; '),
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'v'])),
}

describe('login & credential storage fixes', () => {
  let home = ''
  let savedUserProfile: string | undefined
  let savedHome: string | undefined

  beforeEach(() => {
    savedUserProfile = process.env.USERPROFILE
    savedHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), 'dsh-doubao-auth-fix-'))
    process.env.USERPROFILE = home
    process.env.HOME = home
    keyringState.state.secret = undefined
    keyringState.readKeyringSecret.mockClear()
    keyringState.writeKeyringSecret.mockClear()
    keyringState.deleteKeyringSecret.mockClear()
    invalidateCredentialCache()
  })

  afterEach(() => {
    clearCredentialCache()
    invalidateRenewals()
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(home, { recursive: true, force: true })
  })

  it('distinguishes a missing session (signed_out) from a corrupt/unreadable session (unreadable)', () => {
    const missing = loadDoubaoCredentials({ force: true })
    expect(missing.ok).toBe(false)
    expect(missing.reason).toContain('还没有浏览器登录态')
    expect(classifyQuotaView({
      ok: false,
      profile: '<not found>',
      plan: null,
      exhausted: false,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
      available: null,
      fetchedAt: 1,
      error: missing.reason ?? null,
    })).toBe('signed_out')

    if (process.platform === 'win32') {
      mkdirSync(join(home, '.dsh'), { recursive: true })
      writeFileSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'), Buffer.from('corrupt-dpapi-blob'))
    } else {
      keyringState.state.secret = 'corrupt-not-json'
    }
    const corrupt = loadDoubaoCredentials({ force: true })
    expect(corrupt.ok).toBe(false)
    expect(corrupt.reason).toMatch(/无法解密|无法读取|格式损坏/)
    expect(classifyQuotaView({
      ok: false,
      profile: '<not found>',
      plan: null,
      exhausted: false,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
      available: null,
      fetchedAt: 1,
      error: corrupt.reason ?? null,
    })).toBe('unreadable')
  })

  it.skipIf(process.platform !== 'win32')(
    'seals & unseals via DPAPI even when only core auth cookies are present, while rejecting missing core cookies',
    () => {
      // Only core auth cookies (e.g. auxiliary tracking cookie ttwid/s_v_web_id absent):
      // must remain usable instead of discarding the sign-in right after scan.
      const coreOnly = new Map(CORE_AUTH_COOKIE_NAMES.map((name) => [name, `val-${name}`]))
      saveBrowserCredentials(coreOnly)
      const loaded = loadBrowserCredentials()
      expect(loaded?.ok).toBe(true)
      expect(loaded?.pairs.get('sessionid')).toBe('val-sessionid')

      // Missing a core auth cookie (`uid_tt`) must still be rejected cleanly.
      const incomplete = new Map<string, string>([
        ['sessionid', 's1'],
        ['sessionid_ss', 's2'],
        ['sid_tt', 's3'],
      ])
      saveBrowserCredentials(incomplete)
      expect(loadBrowserCredentials()).toBeUndefined()
      const failed = loadDoubaoCredentials({ force: true })
      expect(failed.ok).toBe(false)
      expect(failed.reason).toContain('uid_tt')
    },
    20_000,
  )

  it.skipIf(process.platform === 'win32')(
    'stores the browser session in the OS keyring on POSIX instead of a file',
    () => {
      const pairs = new Map<string, string>(REQUIRED_COOKIE_NAMES.map((name) => [name, `posix-${name}`]))
      saveBrowserCredentials(pairs)
      expect(keyringState.writeKeyringSecret).toHaveBeenCalledTimes(1)
      expect(existsSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'))).toBe(false)

      invalidateCredentialCache()
      const loaded = loadDoubaoCredentials({ force: true })
      expect(loaded.ok).toBe(true)
      expect(loaded.pairs.get('sessionid')).toBe('posix-sessionid')

      // A re-login overwrites the keyring item; clearing drops it.
      clearCredentialCache()
      expect(keyringState.state.secret).toBeUndefined()
      expect(keyringState.deleteKeyringSecret).toHaveBeenCalled()
    },
  )

  it('includes per-user LOCALAPPDATA Chrome/Edge install paths in browserCandidates', () => {
    const candidates = browserCandidates({
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      ProgramFiles: 'D:\\Programs',
      'ProgramFiles(x86)': 'D:\\Programs (x86)',
    })
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe')
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe')
    expect(candidates).toContain('D:\\Programs\\Google\\Chrome\\Application\\chrome.exe')
    expect(candidates).toContain('D:\\Programs (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
  })

  it('clears rotated cookie renewals cleanly on invalidateRenewals', () => {
    // applyRenewals returns header verbatim when renewals map is empty
    expect(applyRenewals('sessionid=abc')).toBe('sessionid=abc')
    invalidateRenewals()
    expect(applyRenewals('sessionid=abc')).toBe('sessionid=abc')
  })
})

describe('quota error & classifier fixes', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    invalidateQuotaCache()
  })

  it('surfaces HTTP 200 business error codes (710012001 / 710022004 / generic) and missing data instead of returning silent empty ok', async () => {
    const cases = [
      { body: { code: 710012001, msg: 'expired', data: null }, expectedState: 'session_dead' },
      { body: { code: 710022004, msg: 'slide verify', data: null }, expectedState: 'risk_challenge' },
      { body: { code: 710022004, msg: 'rate limit', data: null }, expectedState: 'request_rejected' },
      { body: { code: '710022004', data: null }, expectedState: 'request_rejected' },
      { body: { code: 710022004, extra: { decision: { type: 'verify', subtype: 'slide' } } }, expectedState: 'request_rejected' },
      { body: { code: 710022004, msg: 'extra.decision: rate limit', extra: { decision: 'unknown' } }, expectedState: 'request_rejected' },
      { body: { code: 710022004, extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'slide' } } }, expectedState: 'risk_challenge' },
      { body: { code: 710022004, extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'semantic_reasoning' } } }, expectedState: 'risk_challenge' },
      { body: { code: 710022004, extra: { decision: { type: 'verify', subtype: 'semantic_reasoning' } } }, expectedState: 'request_rejected' },
      { body: { code: 50001, msg: 'quota backend down', data: null }, expectedState: 'network' },
      { body: { code: 0, data: null }, expectedState: 'network' },
    ] as const

    for (const testCase of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(testCase.body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })))
      const quota = await fetchQuota({ force: true, credentials: sampleCreds })
      expect(quota.error).toBeDefined()
      const view: DoubaoQuotaView = {
        ok: false,
        profile: '<not found>',
        plan: null,
        exhausted: false,
        windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
        available: null,
        fetchedAt: quota.fetchedAt,
        error: quota.error ?? null,
        ...(quota.errorKind && { errorKind: quota.errorKind }),
      }
      expect(classifyQuotaView(view)).toBe(testCase.expectedState)
      if (
        testCase.expectedState === 'risk_challenge'
        && 'extra' in testCase.body
        && testCase.body.extra.decision.subtype === 'semantic_reasoning'
      ) {
        expect(view.error).toContain('semantic_reasoning')
        expect(view.error).not.toMatch(/slider/i)
      }
      if (testCase.expectedState === 'request_rejected') {
        expect(view.error).not.toMatch(/rate limit|extra[.]decision|slider|risk challenge/i)
        const legacy = { ...view }
        delete legacy.errorKind
        expect(classifyQuotaView({ ...legacy, error: 'Doubao risk challenge (710022004): rate limit' })).toBe('request_rejected')
        expect(classifyQuotaView({ ...legacy, error: 'HTTP 429' })).toBe('quota_throttled')
      }
    }
  })

  it('offers actionable quota guidance in both languages', () => {
    for (const copy of [zh, en]) {
      expect(copy['account.request_rejected']).toContain(copy['quota.refresh'])
      expect(copy['account.request_rejected']).not.toMatch(/slider|滑块|限流|--verify|extra[.]decision/i)
      expect(copy['account.quota_throttled']).not.toMatch(/710022004|slider|滑块/i)
      expect(copy['account.risk_challenge']).toMatch(/slider|滑块/i)
      expect(copy['account.risk_challenge']).not.toMatch(/弹出的|just opened/)
    }
  })

  it('maps HTTP 401/403 from quota endpoint to session_dead instead of network', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })))
    const quota = await fetchQuota({ force: true, credentials: sampleCreds })
    expect(quota.error).toContain('401')
    expect(classifyQuotaView({
      ok: false,
      profile: '<not found>',
      plan: null,
      exhausted: false,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
      available: null,
      fetchedAt: quota.fetchedAt,
      error: quota.error ?? null,
    })).toBe('session_dead')
  })

  it('classifies undefined quota accurately based on loading / auth / routeError context', () => {
    expect(classifyQuotaView(undefined, { loading: true })).toBe('loading')
    expect(classifyQuotaView(undefined, {
      loading: false,
      auth: { ok: true, signedIn: true, expiresAt: 1000, daysLeft: 30, detail: null },
      routeError: 'HTTP 500',
    })).toBe('network')
    expect(classifyQuotaView(undefined, {
      loading: false,
      auth: { ok: true, signedIn: false, expiresAt: null, daysLeft: null, detail: '还没有浏览器登录态' },
    })).toBe('signed_out')
    expect(classifyQuotaView(undefined, {
      loading: false,
      auth: { ok: true, signedIn: false, expiresAt: null, daysLeft: null, detail: '本机保存的会话无法解密' },
    })).toBe('unreadable')
  })
})
