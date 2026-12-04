import { describe, expect, it } from 'vitest'
import { browserCandidates, dshHostCandidates } from '../src/doubao-auth-browser.ts'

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

describe('DSH Electron host fallback candidates', () => {
  it('lists common Linux DSH install paths', () => {
    const candidates = dshHostCandidates({ HOME: '/home/alice' }, 'linux')
    expect(candidates).toContain('/opt/DSH NEXT/dsh-desktop-next')
    expect(candidates).toContain('/usr/bin/dsh-desktop-next')
  })

  it('lists macOS DSH application bundles', () => {
    const candidates = dshHostCandidates({ HOME: '/Users/alice' }, 'darwin')
    expect(candidates).toContain('/Applications/DSH NEXT.app/Contents/MacOS/dsh-desktop-next')
  })

  it('derives Windows DSH install paths from the injected environment', () => {
    const candidates = dshHostCandidates({
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      ProgramFiles: 'D:\\Programs',
    }, 'win32')
    expect(candidates).toContain('D:\\Programs\\DSH NEXT\\dsh-desktop-next.exe')
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\DSH NEXT\\dsh-desktop-next.exe')
  })
})
