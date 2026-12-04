import { describe, expect, it } from 'vitest'
import { browserCandidates } from '../src/doubao-auth-browser.ts'

describe('cross-platform Chromium browser detection', () => {
  it('lists well-known Linux Chromium installs', () => {
    const candidates = browserCandidates({ HOME: '/home/alice' }, 'linux')
    expect(candidates).toContain('/usr/bin/google-chrome-stable')
    expect(candidates).toContain('/usr/bin/chromium')
    expect(candidates).toContain('/usr/bin/microsoft-edge-stable')
    expect(candidates).toContain('/snap/bin/chromium')
  })

  it('lists macOS system and per-user application bundles', () => {
    const candidates = browserCandidates({ HOME: '/Users/alice' }, 'darwin')
    expect(candidates).toContain('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    expect(candidates).toContain('/Users/alice/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  })

  it('keeps the Windows env-injection contract even when platform is POSIX', () => {
    const candidates = browserCandidates({ LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' }, 'linux')
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe')
    expect(candidates.every((candidate) => candidate.includes('\\'))).toBe(true)
  })
})
