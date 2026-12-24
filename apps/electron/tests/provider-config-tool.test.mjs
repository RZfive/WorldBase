import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { providerConfigTool, canManageProviderConfig, PROVIDER_CONFIG_PROMPT } from '../electron/main-process/ai/provider-config-tool.ts'
import { PLUGIN_AUTHORING_PROMPT, canAuthorPlugins, resolvePluginAuthoringAccess, isPluginAuthoringSurface } from '../electron/main-process/ai/plugin-authoring.ts'
import { MODEL_CALIBRATION_PROMPT } from '../electron/main-process/ai/model-calibration.ts'
import { mainState } from '../electron/main-process/state.ts'
import { SettingsStore, isPluginApiProtocol } from '../src/main/settings/settings-store.ts'
import { messages } from '../src/locales/index.ts'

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

function pluginSummary (overrides = {}) {
  return {
    id: 'demo-chat',
    name: 'Demo Chat',
    version: '1.0.0',
    description: 'Demo provider plugin',
    kind: 'provider',
    capabilities: ['provider.chat'],
    luaApiVersion: 1,
    enabled: true,
    source: 'manual',
    config: {},
    dir: '/plugins/demo-chat',
    ...overrides
  }
}

function stubHarness (t, plugins = [pluginSummary()]) {
  const previous = mainState.rustHarness
  const calls = []
  mainState.rustHarness = {
    call: async (method, params) => {
      calls.push({ method, params })
      if (method === 'plugin.list') return { plugins: structuredClone(plugins) }
      throw new Error('unexpected RPC ' + method)
    }
  }
  t.after(() => { mainState.rustHarness = previous })
  return { calls }
}

test('provider config tool accepts plugin:<id> for an installed chat provider plugin', async t => {
  const { tool, store, writes } = fixture(t)
  const { calls } = stubHarness(t)

  const added = await tool.handler({
    action: 'add',
    provider: {
      name: 'Plugin gateway',
      baseUrl: 'https://plugin.example/v1',
      apiProtocol: 'plugin:demo-chat',
      models: ['demo']
    }
  })
  assert.equal(added.status, 'complete')
  assert.equal(added.provider.apiProtocol, 'plugin:demo-chat')
  assert.deepEqual(added.plugin, { id: 'demo-chat', name: 'Demo Chat', version: '1.0.0', enabled: true })
  assert.equal(writes(), 1)
  const created = store.getProviders().providers.find(row => row.id === added.providerId)
  assert.equal(created.apiProtocol, 'plugin:demo-chat')
  assert.equal(calls.at(-1).method, 'plugin.list')

  const listed = await tool.handler({ action: 'list' })
  assert.equal(listed.status, 'ok')
  const listedPlugin = listed.providers.find(row => row.id === added.providerId)
  assert.equal(listedPlugin.apiProtocol, 'plugin:demo-chat')
  assert.deepEqual(listedPlugin.plugin, { id: 'demo-chat', name: 'Demo Chat', version: '1.0.0', enabled: true })
  assert.equal(listed.providers.find(row => row.id === 'gateway').plugin, undefined)

  const updated = await tool.handler({
    action: 'update',
    providerId: 'gateway',
    updates: { apiProtocol: 'plugin:demo-chat' }
  })
  assert.equal(updated.status, 'complete')
  assert.ok(updated.updated.includes('apiProtocol'))
  assert.deepEqual(updated.plugin, { id: 'demo-chat', name: 'Demo Chat', version: '1.0.0', enabled: true })
  assert.equal(store.getProviders().providers.find(row => row.id === 'gateway').apiProtocol, 'plugin:demo-chat')
})

test('disabled provider plugins can be configured and are reported as disabled', async t => {
  const { tool, store } = fixture(t)
  stubHarness(t, [pluginSummary({ enabled: false })])

  const added = await tool.handler({
    action: 'add',
    provider: { name: 'Disabled plugin gateway', baseUrl: 'https://plugin.example/v1', apiProtocol: 'plugin:demo-chat', models: ['demo'] }
  })
  assert.equal(added.status, 'complete')
  assert.deepEqual(added.plugin, { id: 'demo-chat', name: 'Demo Chat', version: '1.0.0', enabled: false })
  assert.equal(store.getProviders().providers.find(row => row.id === added.providerId).apiProtocol, 'plugin:demo-chat')
})

test('provider config tool rejects malformed, unknown and non-chat plugins without writing', async t => {
  const { tool, store, writes } = fixture(t)
  const before = JSON.stringify(store.getProviders())

  for (const apiProtocol of ['plugin:', 'plugin:Bad_ID', 'plugin:x', 'not-a-protocol', 42]) {
    const result = await tool.handler({
      action: 'add',
      provider: { name: 'Bad', baseUrl: 'https://bad.example/v1', apiProtocol, models: ['m'] }
    })
    assert.equal(result.status, 'invalid_arguments', String(apiProtocol))
  }

  // No harness configured at all.
  mainState.rustHarness = null
  const previous = mainState.rustHarness
  t.after(() => { mainState.rustHarness = previous })
  const noHarness = await tool.handler({
    action: 'update', providerId: 'gateway', updates: { apiProtocol: 'plugin:demo-chat' }
  })
  assert.equal(noHarness.status, 'unavailable')

  stubHarness(t, [
    pluginSummary({ id: 'other-tool', kind: 'tool', capabilities: ['provider.chat'] }),
    pluginSummary({ id: 'missing-cap', capabilities: ['other'] }),
    pluginSummary({ id: 'broken', error: 'invalid manifest' })
  ])
  for (const id of ['unknown-plugin', 'other-tool', 'missing-cap', 'broken']) {
    const result = await tool.handler({
      action: 'update', providerId: 'gateway', updates: { apiProtocol: `plugin:${id}` }
    })
    assert.equal(result.status, 'invalid_arguments', id)
    assert.equal(result.message, `plugin ${id} is not installed or is not a chat provider plugin`)
  }

  mainState.rustHarness = { call: async () => { throw new Error('harness offline') } }
  const offline = await tool.handler({
    action: 'update', providerId: 'gateway', updates: { apiProtocol: 'plugin:demo-chat' }
  })
  assert.equal(offline.status, 'unavailable')
  assert.match(offline.message, /harness offline/)

  assert.equal(JSON.stringify(store.getProviders()), before)
  assert.equal(writes(), 0)
})

test('settings store preserves plugin:<id> protocols and rejects malformed ids', t => {
  const { store } = fixture(t)
  store.saveProviders({
    activeProviderId: 'gateway',
    enabledProviderIds: ['gateway', 'plugin-provider'],
    providers: [
      initialProvider,
      {
        id: 'plugin-provider', name: 'Plugin', baseUrl: 'https://plugin.example/v1', apiKey: '',
        apiProtocol: '  plugin:demo-chat  ', detectedApiProtocol: 'plugin:demo-chat',
        models: ['chat'], activeModel: 'chat'
      },
      {
        id: 'bad-plugin', name: 'Bad', baseUrl: 'https://bad.example/v1', apiKey: '',
        apiProtocol: 'plugin:Bad_ID', detectedApiProtocol: 'plugin:Bad_ID',
        models: ['chat'], activeModel: 'chat'
      }
    ]
  })
  const saved = store.getProviders().providers
  const pluginProvider = saved.find(row => row.id === 'plugin-provider')
  assert.equal(pluginProvider.apiProtocol, 'plugin:demo-chat')
  assert.equal(pluginProvider.detectedApiProtocol, 'plugin:demo-chat')
  const bad = saved.find(row => row.id === 'bad-plugin')
  assert.equal(bad.apiProtocol, '')
  assert.equal(bad.detectedApiProtocol, undefined)
  assert.equal(isPluginApiProtocol('plugin:demo-chat'), true)
  assert.equal(isPluginApiProtocol('plugin:Demo'), false)
  assert.equal(isPluginApiProtocol('openai-chat'), false)
})

test('desktop instructions preserve routing and permission rules without repeating the tool reference', () => {
  assert.match(PLUGIN_AUTHORING_PROMPT, /\[\[plugin:<id>\|<label>\]\]/)
  assert.match(PLUGIN_AUTHORING_PROMPT, /never .*shell\/file/i)
  assert.match(PLUGIN_AUTHORING_PROMPT, /validate.*save.*offline.*live/is)
  assert.doesNotMatch(PLUGIN_AUTHORING_PROMPT, /chat_build_request|chat_parse_event|luaApiVersion|configSchema/)
  assert.match(PROVIDER_CONFIG_PROMPT, /manage_providers.*list/i)
  assert.match(PROVIDER_CONFIG_PROMPT, /user approval/i)
  assert.match(PROVIDER_CONFIG_PROMPT, /secrets/i)
  assert.doesNotMatch(PROVIDER_CONFIG_PROMPT, /openai-chat|openai-responses/)
  assert.match(MODEL_CALIBRATION_PROMPT, /calibrate_models.*inspect.*repair.*update/i)
  assert.match(MODEL_CALIBRATION_PROMPT, /paid probes.*billed/i)
})

test('plugin authoring prompt and access helpers gate manage_plugins to local main chats', () => {
  assert.match(PLUGIN_AUTHORING_PROMPT, /manage_plugins/)
  assert.match(PLUGIN_AUTHORING_PROMPT, /plugin:<id>/)
  assert.match(PROVIDER_CONFIG_PROMPT, /plugin:<id>/)
  const base = { allowedToolNames: [], deniedToolNames: [] }
  assert.equal(isPluginAuthoringSurface({}), true)
  assert.equal(isPluginAuthoringSurface({ sideChat: true }), false)
  assert.equal(isPluginAuthoringSurface({ channelBindingId: 'channel-1' }), false)
  assert.equal(isPluginAuthoringSurface({ groupId: 'group-1' }), false)
  assert.equal(canAuthorPlugins(base), true)
  assert.equal(canAuthorPlugins({ allowedToolNames: ['manage_plugins'], deniedToolNames: [] }), true)
  assert.equal(canAuthorPlugins({ allowedToolNames: ['other'], deniedToolNames: [] }), false)
  assert.equal(canAuthorPlugins({ allowedToolNames: [], deniedToolNames: ['manage_plugins'] }), false)
  assert.equal(canAuthorPlugins(base, { sideChat: true }), false)

  const enabled = resolvePluginAuthoringAccess({ allowedToolNames: [], deniedToolNames: [' shell ', 'shell'] })
  assert.deepEqual(enabled, { enabled: true, deniedToolNames: ['shell'] })
  assert.deepEqual(resolvePluginAuthoringAccess(base, { sideChat: true }), {
    enabled: false, deniedToolNames: ['manage_plugins']
  })
  assert.deepEqual(resolvePluginAuthoringAccess({ allowedToolNames: [], deniedToolNames: ['manage_plugins'] }, { groupId: 'g' }), {
    enabled: false, deniedToolNames: ['manage_plugins']
  })
})

test('plugin IPC, preload and env declarations cover every channel and authoring hook', () => {
  const ipcSource = readFileSync(new URL('../electron/main-process/ipc.ts', import.meta.url), 'utf8')
  for (const channel of ['plugins:list', 'plugins:get', 'plugins:save', 'plugins:validate', 'plugins:delete', 'plugins:setEnabled', 'plugins:setConfig', 'plugins:test', 'plugins:logs', 'plugins:reveal']) {
    assert.ok(ipcSource.includes(`ipcMain.handle('${channel}'`), `missing handler ${channel}`)
  }
  for (const method of ['plugin.list', 'plugin.get', 'plugin.save', 'plugin.validate', 'plugin.delete', 'plugin.setEnabled', 'plugin.setConfig', 'plugin.test', 'plugin.logs']) {
    assert.ok(ipcSource.includes(`'${method}'`), `missing RPC ${method}`)
  }
  assert.ok(ipcSource.includes('Plugin management requires the Rust harness, which is not initialized.'))
  assert.ok(ipcSource.includes("broadcastToAppWindows('plugins:changed'"))
  assert.ok(ipcSource.includes('shell.showItemInFolder'))
  assert.ok(ipcSource.includes('resolvePluginAuthoringAccess(runtimeContext, { channelBindingId, groupId })'))
  assert.ok(ipcSource.includes('resolvePluginAuthoringAccess(runtimeContext, { sideChat, channelBindingId, groupId })'))
  assert.ok(ipcSource.includes('...(pluginAuthoring.enabled ? [PLUGIN_AUTHORING_PROMPT] : [])'))
  assert.ok(ipcSource.includes('deniedToolNames: pluginAuthoring.deniedToolNames'))

  const preloadSource = readFileSync(new URL('../electron/preload.ts', import.meta.url), 'utf8')
  const envSource = readFileSync(new URL('../src/env.d.ts', import.meta.url), 'utf8')
  for (const source of [preloadSource, envSource]) {
    assert.ok(source.includes('plugins: {'))
    assert.ok(source.includes('onChanged'))
    assert.ok(source.includes('plugin:${string}'))
  }
  for (const channel of ['plugins:list', 'plugins:get', 'plugins:save', 'plugins:validate', 'plugins:delete', 'plugins:setEnabled', 'plugins:setConfig', 'plugins:test', 'plugins:logs', 'plugins:reveal', 'plugins:changed']) {
    assert.ok(preloadSource.includes(`'${channel}'`), `preload missing ${channel}`)
  }
})

test('plugin i18n keys exist in both locales without empty strings', () => {
  const pluginKeys = [
    'title', 'description', 'authorCreate', 'authorUpdate', 'searchPlaceholder', 'installed', 'loading', 'loadError',
    'emptyTitle', 'emptyHint', 'noResults', 'enabled', 'disabled', 'enable', 'disable', 'reveal', 'delete',
    'deleteConfirmTitle', 'deleteConfirmMessage', 'deleteSuccess', 'deleteError', 'revealError', 'toggleError',
    'source', 'hideSource', 'sourceEmpty', 'sourceLoadError', 'config', 'hideConfig', 'noConfig', 'configSave',
    'configSaved', 'configSaveError', 'configRequired', 'configInvalidNumber', 'configInvalidInteger',
    'configInvalidEnum', 'test', 'testing', 'testOffline', 'testLive', 'testPassed', 'testFailed', 'testError',
    'logs', 'hideLogs', 'logsEmpty', 'logsLoadError', 'pluginKindProvider', 'kind', 'version', 'capabilities', 'statusError'
  ]
  const providerKeys = [
    'apiProtocolPlugin', 'apiProtocolPluginOption', 'apiProtocolPluginLabel', 'apiProtocolPluginHint',
    'apiProtocolPluginDisabled', 'apiProtocolPluginMissing', 'apiProtocolPluginUnavailable'
  ]
  const chatUiKeys = [
    'pluginTaskFallback', 'removePluginTask', 'pluginAuthoringCreateTitle', 'pluginAuthoringCreateLabel',
    'pluginAuthoringUpdateTitle', 'pluginAuthoringUpdateLabel', 'pluginAuthoringCreatePrompt', 'pluginAuthoringUpdatePrompt'
  ]
  for (const locale of ['zh-CN', 'en-US']) {
    const settings = messages[locale].settings
    assert.equal(settings.nav.plugins, locale === 'zh-CN' ? '插件' : 'Plugins')
    assert.equal(settings.navigation.preview.intelligence, locale === 'zh-CN' ? '技能、插件、MCP、应用' : 'Skills, plugins, MCP, apps')
    for (const key of pluginKeys) {
      assert.equal(typeof settings.plugins[key], 'string', `${locale} settings.plugins.${key}`)
      assert.notEqual(settings.plugins[key], '', `${locale} settings.plugins.${key}`)
    }
    for (const key of providerKeys) {
      assert.equal(typeof settings.provider[key], 'string', `${locale} settings.provider.${key}`)
      assert.notEqual(settings.provider[key], '', `${locale} settings.provider.${key}`)
    }
    for (const key of chatUiKeys) {
      assert.equal(typeof messages[locale].chatUi[key], 'string', `${locale} chatUi.${key}`)
      assert.notEqual(messages[locale].chatUi[key], '', `${locale} chatUi.${key}`)
    }
  }
})
