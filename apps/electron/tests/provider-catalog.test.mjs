import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { SettingsStore } from '../src/main/settings/settings-store.ts'
import {
  catalogModelNames, deleteCatalogEntry, moveModels, moveProviders, providerToEnable, updateCatalog
} from '../src/renderer/components/provider-catalog.ts'
import { getEnabledProviders } from '../src/renderer/components/chat/panel/provider-utils.ts'
import { rendererFixture } from './helpers/renderer-fixture.mjs'

const provider = (id, models) => ({
  id, name: id, apiKey: 'test-key-' + id, baseUrl: 'https://example.test/v1', models, activeModel: models[0]
})
const move = (from, to, side = 'before') => ({ from, to, side })
const alpha = { providerId: 'a', providerName: 'a' }

test('reordering a filtered catalog survives restart with defaults, hidden rows, credentials and model settings intact', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-catalog-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  store.saveProviders({
    activeProviderId: 'a', enabledProviderIds: ['a', 'b'],
    providers: [
      {
        ...provider('a', ['fast', 'gpt-image-1', 'large']),
        embeddingModels: [{ id: 'fast', dimensions: 1024 }, { id: 'vector', dimensions: 512 }],
        modelContextWindows: { large: 200000 }, modelCalibrations: { large: { manualContextWindow: 200000 } },
        modelCapabilities: { large: { visionUnderstanding: true } }
      },
      provider('disabled', ['other']), provider('b', ['fast'])
    ]
  })
  const config = store.getProviders()
  const first = config.providers[0]
  assert.equal(moveModels(first, catalogModelNames(first), move('vector', 'gpt-image-1')), true)
  assert.equal(moveProviders(config, ['a', 'b'], move('a', 'b', 'after')), true)
  assert.equal(moveModels(first, ['fast', 'large'], move('large', 'fast')), true)
  store.saveProviders(config)
  const saved = new SettingsStore(directory).getProviders()
  assert.deepEqual(saved.providers.map(p => p.id), ['b', 'disabled', 'a'])
  assert.deepEqual(saved.enabledProviderIds, ['b', 'a'])
  assert.equal(saved.activeProviderId, 'a')
  const row = saved.providers[2]
  assert.deepEqual(catalogModelNames(row), ['large', 'vector', 'gpt-image-1', 'fast'])
  assert.deepEqual(row.models, ['large', 'gpt-image-1', 'fast'])
  assert.deepEqual(row.embeddingModels, [{ id: 'vector', dimensions: 512 }, { id: 'fast', dimensions: 1024 }])
  assert.equal(row.activeModel, 'fast')
  assert.equal(row.apiKey, 'test-key-a')
  assert.equal(row.modelCalibrations.large.manualContextWindow, 200000)
  assert.equal(row.modelCapabilities.large.visionUnderstanding, true)
  assert.deepEqual(getEnabledProviders(saved).map(p => p.models), [['fast'], ['large', 'fast']])
})

test('deleting an endpoint removes only its own metadata and picks the next usable chat model or provider', () => {
  const a = {
    ...provider('a', ['shared', 'gpt-image-1', 'other']),
    modelOrder: ['vector', 'shared', 'gpt-image-1', 'other'],
    embeddingModels: [{ id: 'shared', dimensions: 512 }, { id: 'vector' }],
    modelContextWindows: { shared: 32000 }, modelCapabilities: { shared: { languageModel: true } },
    modelCalibrations: { shared: { manualContextWindow: 32000 } }
  }
  const config = {
    providers: [a, provider('off', ['chat']), provider('b', ['shared'])],
    activeProviderId: 'a', enabledProviderIds: ['a', 'b']
  }
  assert.equal(deleteCatalogEntry(config, { ...alpha, model: 'shared' }), true)
  assert.equal(a.activeModel, 'other')
  assert.deepEqual(a.modelCapabilities, {})
  assert.deepEqual(a.modelCalibrations, {})
  assert.deepEqual(a.modelContextWindows, {})
  assert.equal(a.embeddingModels[0].dimensions, 512)
  assert.deepEqual(config.providers[2].models, ['shared'])
  assert.equal(deleteCatalogEntry(config, { ...alpha, model: 'other' }), true)
  assert.equal(a.activeModel, '')
  assert.equal(config.activeProviderId, 'b')
  assert.deepEqual(config.enabledProviderIds, ['a', 'b'])
  assert.deepEqual(catalogModelNames(a), ['vector', 'shared', 'gpt-image-1'])
  assert.equal(deleteCatalogEntry(config, alpha), true)
  assert.deepEqual(config.providers.map(p => p.id), ['off', 'b'])
  assert.deepEqual(config.enabledProviderIds, ['b'])
})

test('deleting the last model retains the provider until separately deleted', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-last-model-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  const config = { providers: [provider('a', ['last'])], activeProviderId: 'a', enabledProviderIds: ['a'] }
  assert.equal(deleteCatalogEntry(config, { ...alpha, model: 'last' }), true)
  store.saveProviders(config)
  const reopened = new SettingsStore(directory).getProviders()
  assert.deepEqual(getEnabledProviders(reopened), [])
  assert.equal(reopened.providers[0].apiKey, 'test-key-a')
  assert.equal(reopened.providers[0].activeModel, '')
  assert.equal(deleteCatalogEntry(reopened, alpha), true)
  store.saveProviders(reopened)
  assert.deepEqual(new SettingsStore(directory).getProviders(), { providers: [], activeProviderId: '', enabledProviderIds: [] })
})

test('invalid or unchanged moves and stale deletion targets do not write a catalog', async t => {
  const fixture = rendererFixture(t)
  const config = { providers: [provider('a', ['one', 'two'])], activeProviderId: 'a', enabledProviderIds: ['a'] }
  const saveProviders = t.mock.fn(async () => ({ success: false }))
  fixture.window.electronAPI = { getProviders: async () => config, saveProviders }
  const update = change => updateCatalog(change, 'Save failed')
  await update(c => deleteCatalogEntry(c, { ...alpha, providerName: 'renamed' }))
  await update(c => deleteCatalogEntry(c, { ...alpha, model: 'removed' }))
  for (const action of [move('one', 'two'), move('two', 'two'), move('one', 'unknown')]) {
    await update(c => moveModels(c.providers[0], ['one', 'two'], action))
  }
  assert.equal(saveProviders.mock.callCount(), 0)
  await assert.rejects(update(c => deleteCatalogEntry(c, alpha)), /Save failed/)
  assert.equal(saveProviders.mock.callCount(), 1)
  assert.deepEqual(config.providers[0].models, ['one', 'two'])
})

test('switching to a previously disabled provider needs confirmation of that specific fallback', () => {
  const config = {
    providers: [provider('a', ['last']), provider('b', ['other']), provider('c', ['third'])],
    activeProviderId: 'a', enabledProviderIds: ['a']
  }
  assert.equal(providerToEnable(config, alpha).name, 'b')
  const target = { ...alpha, model: 'last', enableProviderId: 'b' }
  assert.equal(deleteCatalogEntry(config, alpha), false)
  assert.deepEqual(config.enabledProviderIds, ['a'])
  config.providers.reverse()
  assert.equal(deleteCatalogEntry(config, target), false)
  assert.deepEqual(config.providers.at(-1).models, ['last'])
  assert.equal(deleteCatalogEntry(config, { ...target, enableProviderId: 'c' }), true)
  assert.equal(config.activeProviderId, 'c')
  assert.deepEqual(config.enabledProviderIds, ['c', 'a'])
})
