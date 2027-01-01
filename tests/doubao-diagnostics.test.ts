import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DIAGNOSTICS_ENV, DIAGNOSTICS_LOG_FILE, diagnosticsEnabled, emitDiagnostic } from '../src/doubao-diagnostics.ts'
import { dshHomePath } from '../src/dsh-home.ts'

const logPath = (): string => dshHomePath(DIAGNOSTICS_LOG_FILE)

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(logPath(), { force: true, recursive: true })
})

function readRecords(): Array<Record<string, unknown>> {
  return readFileSync(logPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('opt-in diagnostics', () => {
  it('is off unless the flag is exactly "1"', () => {
    expect(diagnosticsEnabled()).toBe(false)
    expect(diagnosticsEnabled({ [DIAGNOSTICS_ENV]: '1' })).toBe(true)
    expect(diagnosticsEnabled({ [DIAGNOSTICS_ENV]: 'true' })).toBe(false)
    expect(diagnosticsEnabled({ [DIAGNOSTICS_ENV]: '0' })).toBe(false)
  })

  it('writes nothing when disabled', () => {
    emitDiagnostic('probe', { count: 1 })
    expect(existsSync(logPath())).toBe(false)
  })

  it('writes one JSON line with scalar and flat-array fields only', () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    emitDiagnostic('probe', {
      model: 'person-deepseek-v4-1-flash-261017',
      count: 3,
      ok: true,
      nothing: null,
      skipped: undefined,
      codes: ['a', 'b'],
      numbers: [1, 2],
      nested: { secret: 'x' } as never,
      callable: (() => 'x') as never,
      notFinite: Number.NaN,
      infinite: Number.POSITIVE_INFINITY,
      long: 'x'.repeat(200),
      many: Array.from({ length: 40 }, (_, i) => i),
      event: 'override-attempt',
      at: 'override-attempt',
    })
    const [record, ...rest] = readRecords()
    expect(rest).toHaveLength(0)
    expect(record!.event).toBe('probe')
    expect(record!.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(record!.model).toBe('person-deepseek-v4-1-flash-261017')
    expect(record!.count).toBe(3)
    expect(record!.ok).toBe(true)
    expect(record!.nothing).toBeNull()
    expect('skipped' in record!).toBe(false)
    expect(record!.codes).toEqual(['a', 'b'])
    expect(record!.numbers).toEqual([1, 2])
    expect('nested' in record!).toBe(false)
    expect('callable' in record!).toBe(false)
    expect('notFinite' in record!).toBe(false)
    expect('infinite' in record!).toBe(false)
    expect(record!.long).toBe('x'.repeat(120) + '…')
    expect(record!.many).toHaveLength(32)
  })

  it('appends in order and creates the log with owner-only permissions', () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    emitDiagnostic('first', { n: 1 })
    emitDiagnostic('second', { n: 2 })
    expect(readRecords().map(r => r.event)).toEqual(['first', 'second'])
    if (process.platform !== 'win32') {
      expect(statSync(logPath()).mode & 0o777).toBe(0o600)
    }
  })

  it('never throws when the log target is unwritable', () => {
    vi.stubEnv(DIAGNOSTICS_ENV, '1')
    mkdirSync(logPath(), { recursive: true })
    expect(() => emitDiagnostic('probe', { n: 1 })).not.toThrow()
  })
})