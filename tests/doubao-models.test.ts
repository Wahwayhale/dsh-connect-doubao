import { Server } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { enabledModelIdsOf } from '../src/client/contract.ts'
import { findCatalogModelEntry } from '../src/client/DoubaoCatalogStore.ts'
import { createDoubaoAdapter, thinkingLevelMap } from '../src/doubao-adapter.ts'
import {
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  FALLBACK_CLI_MODELS,
  discoverDoubaoModels,
  doubaoCatalogEntries,
  enabledModelsOf,
  findDoubaoModel,
  isKnownModelId,
  isTaskModel,
  supportsReasoning,
  type DoubaoModelInfo,
} from '../src/doubao-catalog.ts'
import { toCliModelInfoList } from '../src/doubao-cli-upstream.ts'
import { effectiveIds, enabledIdsOf, isConfigured } from '../src/doubao-config.ts'
import { createDoubaoShim, requestOptions, type DoubaoShim } from '../src/doubao-shim.ts'

// Supply both metadata maps so the CLI converter never looks for a local profile.
const { models } = toCliModelInfoList([
  { id: '9', efforts: ['low', 'medium', 'high'] },
  { id: 'person-a', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'person-b', efforts: ['low', 'high', 'max'], is_default: true },
], {}, {})
const allIds = ['9', 'person-a', 'person-b', 'image-gen']

describe('Doubao catalog snapshots', () => {
  it('uses the CLI cold-start rows for lookup, discovery and the card, not the desktop menu', () => {
    const cold = toCliModelInfoList(FALLBACK_CLI_MODELS, {}, {}).models
    expect(enabledModelsOf(undefined)).toEqual(cold)
    expect(discoverDoubaoModels()).toEqual(discoverDoubaoModels(cold))
    expect(doubaoCatalogEntries()).toEqual(doubaoCatalogEntries(cold))
    expect(findDoubaoModel(undefined).id).toBe('9')
    expect(isKnownModelId('4')).toBe(true)
    expect(isKnownModelId('3')).toBe(false)
  })

  it('enriches CLI rows without adding desktop-only ids or duplicating the image alias', () => {
    const rate = { kind: 'ratio', text: '0.5x' } as const
    const { models: live } = toCliModelInfoList([
      { id: 'person-new', name: 'New', efforts: ['high'] },
      { id: 'person-new' },
      { id: 'image-gen', is_default: true, efforts: ['high'] },
    ], { 'person-new': 384_000, '3': 128_000 }, { 'person-new': rate, '3': rate })
    const entries = doubaoCatalogEntries(live)
    expect(entries.map(m => m.id)).toEqual(['person-new', 'image-gen'])
    expect(entries[0]).toMatchObject({ name: 'New', contextWindow: 384_000, rate })
    expect(entries[1]!.reasoningLevels).toEqual([])
    expect(findDoubaoModel(undefined, live).id).toBe('person-new')
  })

  it('keeps the account default for display without forcing a model onto the CLI', () => {
    const view = { ok: true, models: doubaoCatalogEntries(models), error: null }
    expect(findCatalogModelEntry(view, 'doubao/person-b')?.isDefault).toBe(true)
    expect(findDoubaoModel(undefined, models).id).toBe('person-b')
    expect(requestOptions({}, models)).not.toHaveProperty('modelKey')
    expect(findDoubaoModel(undefined, models.slice(0, 2)).id).toBe('9')
  })

  it('does not invent reasoning for removed ids or borrow it from the cold-start catalog', () => {
    expect(supportsReasoning('person-b', models)).toBe(true)
    const refreshed = models.filter(model => model.id !== 'person-b')
    for (const id of ['person-b', '4']) {
      expect(isKnownModelId(id, refreshed)).toBe(false)
      expect(findDoubaoModel(id, refreshed)).toEqual({ id, name: id, reasoning: false })
      expect(requestOptions({ model: id }, refreshed).modelKey).toBe(id)
      expect(supportsReasoning(id, refreshed)).toBe(false)
    }
  })

  it('takes task mode from the selected snapshot, not a desktop id collision', () => {
    expect(isTaskModel('9')).toBe(false)
    expect(isTaskModel('9', models)).toBe(false)
    expect(isTaskModel('9', DOUBAO_MODELS)).toBe(true)
    expect(isTaskModel('person-a', [{ ...models[1]!, taskMode: true }])).toBe(true)
  })
})

describe('Doubao picker selection', () => {
  it('treats absent and legacy empty selections as all on both sides of the card', () => {
    for (const config of [undefined, {}, { enabledModelIds: [] }]) {
      expect(isConfigured(config)).toBe(false)
      expect(effectiveIds(config)).toBeUndefined()
      expect(enabledModelIdsOf(config)).toBeUndefined()
      expect(enabledModelsOf(enabledIdsOf(config), models).map(m => m.id)).toEqual(allIds)
    }
    const loader = { enabledModelIds: ['person-a'] }
    expect(enabledIdsOf({ enabledModelIds: [] })).toEqual([])
    expect(enabledModelIdsOf({}, loader)).toEqual(['person-a'])
    expect(enabledModelIdsOf({ enabledModelIds: [] }, loader)).toBeUndefined()
  })

  it('intersects explicit ids with the current catalog, including dynamic and default entries', () => {
    const config = { enabledModelIds: ['person-a', 'retired', '9', 'person-a'] }
    expect(isConfigured(config)).toBe(true)
    expect(enabledModelIdsOf(config)).toEqual(effectiveIds(config))
    expect(enabledModelsOf(effectiveIds(config), models).map(m => m.id)).toEqual(['9', 'person-a'])
    expect(enabledModelsOf(['retired'], models)).toEqual([])
    expect(doubaoCatalogEntries(models).map(m => m.id)).toEqual(allIds)
  })

  it('prepares the first call when model discovery beats the loopback listener', async () => {
    const binding = Promise.withResolvers<string>()
    const shim = { baseUrlSync: () => undefined, baseUrl: () => binding.promise, token: () => 'fixture' } as DoubaoShim
    const { adapter } = createDoubaoAdapter({ shim, modelsProvider: () => models, enabledModelIds: ['person-a'] })
    const list = adapter.listModels(DOUBAO_PROVIDER)
    const resolve = adapter.resolveModel(DOUBAO_PROVIDER, 'person-a')
    const prepare = adapter.prepareCall(DOUBAO_PROVIDER, 'person-a')
    binding.resolve('http://127.0.0.1:1')
    expect((await list).map(m => m.id)).toEqual(['person-a'])
    await expect(resolve).resolves.toMatchObject({ id: 'person-a' })
    await expect(prepare).resolves.toMatchObject({ model: { id: 'person-a' } })
  })

  it('does not misreport a failed listener as an unknown model', async () => {
    const error = new Error('loopback unavailable')
    const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
      queueMicrotask(() => this.emit('error', error))
      return this
    })
    try {
      const shim = createDoubaoShim()
      try {
        const { adapter } = createDoubaoAdapter({ shim, modelsProvider: () => models })
        const stream = adapter.stream({ provider: DOUBAO_PROVIDER, model: 'person-a', messages: [] })
        await expect(stream[Symbol.asyncIterator]().next()).rejects.toBe(error)
        await expect(adapter.listModels(DOUBAO_PROVIDER)).resolves.toEqual([])
        await expect(adapter.prepareCall(DOUBAO_PROVIDER, 'person-a')).rejects.toBe(error)
        await expect(adapter.resolveModel(DOUBAO_PROVIDER, 'person-a')).rejects.toBe(error)
      } finally {
        await shim.close()
      }
    } finally {
      listen.mockRestore()
    }
  })

  it('keeps new CLI models out of the picker after refresh until selected', async () => {
    let catalog = models.slice(0, 2)
    // Metadata only: no shim listener, live CLI, or upstream request.
    const shim = { baseUrlSync: () => 'http://127.0.0.1:1', token: () => 'fixture' } as DoubaoShim
    const { adapter, invalidate, setEnabledModelIds } = createDoubaoAdapter({
      shim, modelsProvider: () => catalog, enabledModelIds: ['person-a'],
    })
    const ids = async () => (await adapter.listModels(DOUBAO_PROVIDER)).map(m => m.id)
    expect(await ids()).toEqual(['person-a'])
    catalog = models
    invalidate()
    expect(await ids()).toEqual(['person-a'])
    setEnabledModelIds(['person-b'])
    expect(await ids()).toEqual(['person-b'])
    await expect(adapter.resolveModel(DOUBAO_PROVIDER, 'person-a')).resolves.toMatchObject({ id: 'person-a' })
    setEnabledModelIds([])
    expect(await ids()).toEqual(allIds)
    expect((await adapter.resolveModel(DOUBAO_PROVIDER, 'image-gen')).reasoning).toBeUndefined()
  })
})

describe('Doubao reasoning effort mapping', () => {
  it.each([
    { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], expected: ['low', 'mid', 'high', 'xhigh', 'max'] },
    { efforts: ['max', 'high', 'low'], expected: ['low', null, 'high', null, 'max'] },
    { efforts: ['low', 'high', 'xhigh'], expected: ['low', null, 'high', 'xhigh', null] },
    { efforts: ['medium', 'max'], expected: [null, 'mid', null, null, 'max'] },
    { efforts: ['high'], expected: [null, null, 'high', null, null] },
    { efforts: ['max'], expected: [null, null, null, null, 'max'] },
    { efforts: [], expected: [null, null, null, null, null] },
  ])('maps only the named CLI rungs: $efforts', ({ efforts, expected }) => {
    const [model] = toCliModelInfoList([{ id: 'person-test', efforts }], {}, {}).models
    const [low, medium, high, xhigh, max] = expected
    const weakest = expected.find(id => id !== null) ?? null
    expect(thinkingLevelMap(model!)).toEqual({ off: weakest, minimal: weakest, low, medium, high, xhigh, max })
    expect(doubaoCatalogEntries([model!])[0]!.reasoningLevels.map(level => level.id))
      .toEqual(efforts.map(effort => effort === 'medium' ? 'mid' : effort))
  })

  it.each([['none'], ['unsupported']])('does not invent reasoning options for a %s-only model', effort => {
    const [model] = toCliModelInfoList([{ id: 'test', efforts: [effort] }], {}, {}).models
    expect(model!.reasoning).toBe(false)
    expect(doubaoCatalogEntries([model!])[0]!.reasoningLevels).toEqual([])
    expect(Object.values(thinkingLevelMap(model!)).every(level => level === null)).toBe(true)
  })

  it('distinguishes minimal from high and maps off to none only when supported', () => {
    const { models: [a, b] } = toCliModelInfoList([
      { id: 'a', efforts: ['high', 'minimal'] }, { id: 'b', efforts: ['none', 'minimal'] },
    ], {}, {})
    expect(thinkingLevelMap(a!)).toMatchObject({ off: 'minimal', minimal: 'minimal', low: null, high: 'high' })
    expect(thinkingLevelMap(b!)).toMatchObject({ off: 'none', minimal: 'minimal', high: null })
    expect(doubaoCatalogEntries([b!])[0]!.reasoningLevels.map(level => level.id)).toEqual(['minimal'])
  })

  it('uses verified defaults only for a missing menu and respects a disabled reasoning flag', () => {
    const fallback: DoubaoModelInfo = { id: '3', name: 'Turbo', reasoning: true }
    expect(thinkingLevelMap(fallback)).toMatchObject({ low: 'low', medium: 'mid', high: 'high', xhigh: null, max: null })
    for (const model of [{ ...fallback, reasoningOptions: [] }, { ...models[1]!, reasoning: false }]) {
      expect(Object.values(thinkingLevelMap(model)).every(value => value === null)).toBe(true)
      expect(doubaoCatalogEntries([model])[0]!.reasoningLevels).toEqual([])
    }
  })

  it('recognises the legacy Auto middle ordinal without treating an unknown last rung as high', () => {
    const reasoningOptions = [{ level: 3, name: '低' }, { level: 8, name: '中' }, { level: 99, name: 'Other' }]
    expect(thinkingLevelMap({ id: '9', name: 'Auto', reasoning: true, reasoningOptions }))
      .toMatchObject({ low: 'low', medium: 'mid', high: null, xhigh: null, max: null })
  })
})
