import { describe, expect, it } from 'vitest'
import { buildDoubaoToolSpecs, compileDshToolParameters } from '../src/doubao-dsh-tools.ts'

describe('compileDshToolParameters', () => {
  it('compiles the author property map into a JSON Schema object', () => {
    const schema = compileDshToolParameters({
      prompt: { type: 'string', required: true, description: 'p' },
      mode: { type: 'string', required: false, description: 'm' },
    })
    expect(schema).toEqual({
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'p' },
        mode: { type: 'string', description: 'm' },
      },
      required: ['prompt'],
    })
  })

  it('omits required when no property is required', () => {
    const schema = compileDshToolParameters({ note: { type: 'string', description: 'n' } })
    expect(schema).toEqual({ type: 'object', properties: { note: { type: 'string', description: 'n' } } })
    expect('required' in schema).toBe(false)
  })
})

describe('buildDoubaoToolSpecs', () => {
  it('emits a standard JSON Schema for every registered tool', () => {
    const specs = buildDoubaoToolSpecs({ getExtraSkillDirs: () => [] })
    expect(specs.length).toBeGreaterThan(0)
    for (const { tool } of specs) {
      expect(tool.parameters.type).toBe('object')
      const keys = Object.keys(tool.parameters.properties)
      expect(keys.length).toBeGreaterThan(0)
      for (const prop of Object.values(tool.parameters.properties)) {
        expect('required' in prop).toBe(false)
      }
      for (const key of tool.parameters.required ?? []) {
        expect(keys).toContain(key)
      }
    }
  })
})
