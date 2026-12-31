import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import plugin, { Config, DOUBAO_MODELS, DOUBAO_PROVIDER, loaderSettings } from '../src/index.ts'

// Exercise the actual Cordis and DSH registry without reading a user profile,
// polling an account or calling a provider endpoint.
vi.mock('../src/doubao-cli-upstream.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/doubao-cli-upstream.ts')>(),
  cliChat: async () => ({ text: '', thinking: false, images: [] }),
  liveCliModels: () => DOUBAO_MODELS,
  refreshCliModels: async () => DOUBAO_MODELS,
}))
vi.mock('../src/doubao-store.ts', () => ({
  withStoredSettings: (settings: unknown) => settings,
  readStoredSettings: () => ({}),
  writeStoredSetting: () => { throw new Error('Unexpected settings write') },
}))

describe('DSH 0.3 host integration', () => {
  it('exposes the schema on the Cordis entry and reads volatile settings as plain values', () => {
    expect(plugin.Config).toBe(Config)
    const raw = { enabledModelIds: ['3'], toolEmulation: false, autoCheckin: true, syncDeleteCloudSessions: true, profileDir: 'fixture' }
    const parsed = plugin.Config(raw)
    expect(parsed.toolEmulation.get()).toBe(false)
    expect(parsed.syncDeleteCloudSessions.get()).toBe(true)
    expect(Config().syncDeleteCloudSessions.get()).toBe(false)
    expect(loaderSettings(parsed)).toEqual(raw)
    expect(loaderSettings(raw)).toEqual(raw)
    expect(loaderSettings({})).toEqual(loaderSettings(Config()))
  })

  it('registers the selected models and discovery, handles a path notification, then unloads', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      const llm = ctx.get('llm')!
      const fiber = await ctx.plugin(plugin, { enabledModelIds: ['3'], toolEmulation: false })
      expect(fiber.runtime?.Config).toBe(plugin.Config)
      expect(llm.listProviders().map(provider => provider.id)).toEqual([DOUBAO_PROVIDER])
      expect(llm.listConfigurableProviders()).toMatchObject([{ provider: DOUBAO_PROVIDER, settingsNs: plugin.name }])
      const modelIds = async () => (await llm.listModels(DOUBAO_PROVIDER)).map(model => model.id)
      await vi.waitFor(async () => { expect(await modelIds()).toEqual(['3']) })
      const call = await llm.prepareCall({ provider: DOUBAO_PROVIDER, model: '3' })
      expect(llm.providerRetryPolicy(DOUBAO_PROVIDER)).toMatchObject({ mode: 'normal', maxRetries: 0 })
      expect(call.config.model).toBe('3')
      expect(call.context?.contextWindow).toBeGreaterThan(0)
      expect((await llm.discoverModels(plugin.name, { provider: DOUBAO_PROVIDER })).map(model => model.id)).toEqual(['3'])
      // The payload is a list of paths, never a replacement settings object.
      fiber.ctx.emit('loader/volatile-update', [['toolEmulation']])
      expect(await modelIds()).toEqual(['3'])
      await fiber.dispose()
      expect(llm.listProviders()).toEqual([])
      expect(llm.listConfigurableProviders()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
