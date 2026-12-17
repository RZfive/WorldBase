import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { providerConfigTool, canManageProviderConfig } from '../electron/main-process/ai/provider-config-tool.ts'
import { mainState } from '../electron/main-process/state.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'

const initialProvider = {
  id: 'gateway',
  name: 'Gateway',
  baseUrl: 'https://proxy.example/v1',
  apiKey: 'fixture-secret-key',
  models: ['chat'],
  activeModel: 'chat'
}

function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-provider-config-'))
  const previous = {
    settingsStore: mainState.settingsStore,
    providerCatalogCredentials: mainState.providerCatalogCredentials
  }
  const store = mainState.settingsStore = new SettingsStore(root)
  const credentials = new Map()
  mainState.providerCatalogCredentials = {
    has: id => credentials.has(id),
    get: id => credentials.get(id),
    save: (id, value) => { credentials.set(id, value) },
    remove: id => { credentials.delete(id) }
  }
  t.after(() => {
    Object.assign(mainState, previous)
    rmSync(root, { recursive: true, force: true })
  })
  store.saveProviders({ activeProviderId: 'gateway', enabledProviderIds: ['gateway'], providers: [initialProvider] })
  let writes = 0
  const publish = async next => { writes++; store.saveProviders(next) }
  return {
    store,
    credentials,
    publish,
    writes: () => writes,
    tool: providerConfigTool({ providerId: 'gateway' }, undefined, publish)
  }
}

test('provider config tool lists providers without exposing secrets', async t => {
  const { tool, credentials } = fixture(t)
  credentials.set('gateway', { accessKeyId: 'access-id', secretAccessKey: 'catalog-secret' })
  const result = await tool.handler({ action: 'list' })
  assert.equal(result.status, 'ok')
  assert.equal(result.defaultProviderId, 'gateway')
  const listed = result.providers[0]
  assert.equal(listed.id, 'gateway')
  assert.equal(listed.hasApiKey, true)
  assert.equal(listed.hasCatalogCredentials, true)
  assert.equal(listed.current, true)
  const serialized = JSON.stringify(result)
  assert.doesNotMatch(serialized, /fixture-secret-key|access-id|catalog-secret/)
})

test('provider config tool adds, updates and deletes a provider through the shared save path', async t => {
  const { tool, store, writes, credentials } = fixture(t)
  const added = await tool.handler({
    action: 'add',
    provider: {
      name: 'New gateway',
      baseUrl: 'https://new.example/v1',
      apiKey: 'new-key',
      apiProtocol: 'openai-responses',
      models: ['model-a', 'model-b'],
      activeModel: 'model-b',
      embeddingModels: ['embed-1'],
      catalogAccessKeyId: 'catalog-ak',
      catalogSecretAccessKey: 'catalog-sk',
      catalogEdition: 'enterprise'
    }
  })
  assert.equal(added.status, 'complete')
  assert.equal(added.action, 'add')
  assert.match(added.providerId, /^provider_/)
  assert.equal(writes(), 1)
  const created = store.getProviders().providers.find(item => item.id === added.providerId)
  assert.equal(created.name, 'New gateway')
  assert.equal(created.apiKey, 'new-key')
  assert.equal(created.apiProtocol, 'openai-responses')
  assert.deepEqual(created.models, ['model-a', 'model-b'])
  assert.equal(created.activeModel, 'model-b')
  assert.deepEqual(created.embeddingModels.map(item => item.id), ['embed-1'])
  assert.deepEqual(credentials.get(added.providerId), { accessKeyId: 'catalog-ak', secretAccessKey: 'catalog-sk' })

  const updated = await tool.handler({
    action: 'update',
    providerId: added.providerId,
    updates: {
      apiKey: '',
      models: ['model-c'],
      baseUrl: 'https://changed.example/v1',
      enabled: false,
      catalogAccessKeyId: '',
      catalogSecretAccessKey: ''
    }
  })
  assert.equal(updated.status, 'complete')
  assert.equal(updated.action, 'update')
  assert.deepEqual(updated.updated, ['baseUrl', 'apiKey', 'models', 'activeModel', 'enabled', 'catalogAccessKeyId', 'catalogSecretAccessKey'])
  const changed = store.getProviders().providers.find(item => item.id === added.providerId)
  assert.equal(changed.apiKey, '')
  assert.deepEqual(changed.models, ['model-c'])
  assert.equal(changed.activeModel, 'model-c')
  assert.equal(store.getProviders().enabledProviderIds.includes(added.providerId), false)
  assert.equal(credentials.has(added.providerId), false)

  const deleted = await tool.handler({ action: 'delete', providerId: added.providerId })
  assert.equal(deleted.status, 'complete')
  assert.equal(store.getProviders().providers.some(item => item.id === added.providerId), false)
})

test('provider config tool rejects invalid input and unsafe states without writing', async t => {
  const { tool, store, writes, publish } = fixture(t)
  const before = JSON.stringify(store.getProviders())
  for (const [args, status] of [
    [{ action: 'add', provider: { name: 'Missing base', models: ['m'] } }, 'invalid_arguments'],
    [{ action: 'add', provider: { name: 'Missing model', baseUrl: 'https://x.example' } }, 'invalid_arguments'],
    [{ action: 'add', provider: { name: 'Unknown field', baseUrl: 'https://x.example', models: ['m'], extra: true } }, 'invalid_arguments'],
    [{ action: 'add', provider: { name: 'Bad catalog', baseUrl: 'https://x.example', models: ['m'], catalogAccessKeyId: 'only-one' } }, 'invalid_arguments'],
    [{ action: 'update', providerId: 'gateway', updates: { temperature: 9 } }, 'invalid_arguments'],
    [{ action: 'update', providerId: 'gateway', updates: { activeModel: 'unknown-model' } }, 'target_not_found'],
    [{ action: 'update', providerId: 'gateway', updates: { enabled: false } }, 'invalid_arguments'],
    [{ action: 'update', providerId: 'missing', updates: { name: 'x' } }, 'target_not_found'],
    [{ action: 'delete', providerId: 'missing' }, 'target_not_found'],
    [{ action: 'set_default', providerId: 'missing' }, 'target_not_found']
  ]) {
    const result = await tool.handler(args)
    assert.equal(result.status, status, JSON.stringify(args))
    assert.equal(result.changes, 0)
  }
  assert.equal(JSON.stringify(store.getProviders()), before)
  assert.equal(writes(), 0)

  const readonly = providerConfigTool({ providerId: 'gateway' }, undefined, publish, false)
  const listed = await readonly.handler({ action: 'list' })
  assert.equal(listed.status, 'ok')
  assert.equal((await readonly.handler({ action: 'update', providerId: 'gateway', updates: { name: 'x' } })).status, 'unavailable')

  const cancelled = providerConfigTool({ providerId: 'gateway' }, AbortSignal.abort(), publish)
  assert.equal((await cancelled.handler({ action: 'update', providerId: 'gateway', updates: { name: 'x' } })).status, 'cancelled')

  const failing = providerConfigTool({ providerId: 'gateway' }, undefined, async () => { throw new Error('save failed') })
  assert.equal((await failing.handler({ action: 'set_default', providerId: 'gateway' })).status, 'no_changes')
})

test('provider config tool respects allow/deny policy names', () => {
  assert.equal(canManageProviderConfig({ deniedToolNames: [], allowedToolNames: [] }), true)
  assert.equal(canManageProviderConfig({ deniedToolNames: ['manage_providers'], allowedToolNames: [] }), false)
  assert.equal(canManageProviderConfig({ deniedToolNames: [], allowedToolNames: ['manage_providers'] }), true)
  assert.equal(canManageProviderConfig({ deniedToolNames: [], allowedToolNames: ['other'] }), false)
})
