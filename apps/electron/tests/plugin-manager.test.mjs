import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const PluginManager = await loadSetupComponent(new URL('../src/renderer/components/settings/PluginManager.vue', import.meta.url))
const componentSource = await readFile(new URL('../src/renderer/components/settings/PluginManager.vue', import.meta.url), 'utf8')
const aiSettingsSource = await readFile(new URL('../src/renderer/components/settings/AISettings.vue', import.meta.url), 'utf8')

const schema = {
  type: 'object',
  properties: {
    apiVersion: { type: 'string', title: 'API 版本', description: '请求头里的版本号', default: '2024-01-01', enum: ['2024-01-01', '2023-06-01'] },
    timeoutSeconds: { type: 'integer', title: '超时（秒）', default: 30, minimum: 1, maximum: 600 },
    temperature: { type: 'number', title: '默认温度', default: 0.7, minimum: 0, maximum: 2 },
    useStream: { type: 'boolean', title: '启用流式', default: true }
  },
  required: ['apiVersion']
}

function plugin (overrides = {}) {
  return {
    id: 'demo-chat',
    name: 'Demo Chat',
    version: '1.0.0',
    description: 'Example OpenAI-compatible provider plugin',
    kind: 'provider',
    capabilities: ['provider.chat', 'provider.models'],
    luaApiVersion: 1,
    enabled: true,
    source: 'ai',
    configSchema: schema,
    config: { apiVersion: '2024-01-01', timeoutSeconds: 30, temperature: 0.7, useStream: true },
    dir: '/plugins/demo-chat',
    ...overrides
  }
}

function detailOf (entry) {
  return {
    ...entry,
    manifest: { schemaVersion: 1, id: entry.id, name: entry.name },
    files: [
      { path: 'main.lua', content: 'function chat_build_request(ctx)\n  return { path = "/chat" }\nend\n', size: 60 },
      { path: 'README.md', content: '# Demo', size: 6 }
    ]
  }
}

function mountManager (t, options = {}) {
  const fixture = rendererFixture(t)
  let list = options.plugins || [plugin()]
  let changed
  const calls = { list: 0, get: [], setEnabled: [], setConfig: [], test: [], logs: [], reveal: [], delete: [], unsubscribed: 0 }
  const emitted = []
  const api = {
    list: async () => {
      calls.list++
      if (options.listError) throw new Error(options.listError)
      return { plugins: list }
    },
    get: async id => {
      calls.get.push(id)
      if (options.getError) throw new Error(options.getError)
      const entry = list.find(item => item.id === id)
      if (!entry) throw new Error('not_found: plugin ' + id)
      return { plugin: options.detail ? options.detail(entry) : detailOf(entry) }
    },
    setEnabled: async (id, enabled) => {
      calls.setEnabled.push({ id, enabled })
      if (options.setEnabledError) throw new Error(options.setEnabledError)
      const next = { ...list.find(item => item.id === id), enabled }
      list = list.map(item => item.id === id ? next : item)
      return { plugin: next }
    },
    setConfig: async (id, config) => {
      calls.setConfig.push({ id, config })
      if (options.setConfigError) throw new Error(options.setConfigError)
      const next = { ...list.find(item => item.id === id), config }
      list = list.map(item => item.id === id ? next : item)
      return { plugin: next }
    },
    test: async (id, mode) => {
      calls.test.push({ id, mode })
      if (options.test) return options.test(id, mode)
      return { ok: true, checks: [{ name: 'load', ok: true }], errors: [] }
    },
    logs: async id => {
      calls.logs.push(id)
      if (options.logsError) throw new Error(options.logsError)
      return { entries: options.logs || [] }
    },
    reveal: async id => {
      calls.reveal.push(id)
      if (options.revealError) throw new Error(options.revealError)
      return { ok: true }
    },
    delete: async id => {
      calls.delete.push(id)
      if (options.deleteError) throw new Error(options.deleteError)
      list = list.filter(item => item.id !== id)
      return { ok: true }
    },
    onChanged: callback => {
      changed = callback
      return () => { changed = null; calls.unsubscribed++ }
    }
  }
  fixture.window.electronAPI = { plugins: api }
  const mounted = fixture.mount(PluginManager, { onAuthorPlugin: request => emitted.push(request) })
  return {
    ...mounted,
    fixture,
    calls,
    emitted,
    api,
    get list () { return list },
    set list (value) { list = value },
    notifyChanged: () => changed?.(),
    hasChangedListener: () => Boolean(changed)
  }
}

async function settle () {
  await flush()
  await flush()
  await flush()
}

test('loads plugins on mount and filters by name, id, capabilities and version', async t => {
  const manager = mountManager(t, {
    plugins: [plugin(), plugin({ id: 'other-proto', name: 'Other Proto', description: 'Second protocol plugin', capabilities: ['provider.chat'], version: '2.1.0' })]
  })
  await flush()
  assert.equal(manager.state.loading, false)
  assert.equal(manager.state.loadError, '')
  assert.equal(manager.calls.list, 1)
  assert.equal(manager.state.plugins.length, 2)
  assert.equal(manager.state.cards.length, 2)
  assert.equal(manager.state.cards[0].sourceOpen, false)
  assert.equal(manager.state.cards[0].configOpen, false)
  assert.equal(manager.state.cards[0].logsOpen, false)
  assert.equal(manager.state.cards[0].test, null)

  for (const query of [' demo ', 'DEMO-CHAT', 'provider.models', '1.0.0', 'openai-compatible']) {
    manager.state.search = query
    assert.equal(manager.state.filteredPlugins.length, 1, query)
    assert.equal(manager.state.filteredPlugins[0].id, 'demo-chat')
  }
  manager.state.search = '2.1.0'
  assert.equal(manager.state.filteredPlugins[0].id, 'other-proto')
  manager.state.search = 'absent'
  assert.equal(manager.state.filteredPlugins.length, 0)
  assert.equal(manager.state.cards.length, 0)
  manager.state.search = ''
  assert.equal(manager.state.filteredPlugins.length, 2)
})

test('empty list and load failures keep distinct states and retry recovers', async t => {
  const manager = mountManager(t, { plugins: [] })
  await flush()
  assert.equal(manager.state.loading, false)
  assert.equal(manager.state.plugins.length, 0)
  assert.equal(manager.state.loadError, '')
  manager.api.list = async () => { throw new Error('harness offline') }
  await manager.state.loadPlugins()
  assert.equal(manager.state.loadError, 'harness offline')
  assert.equal(manager.state.loading, false)
  manager.api.list = async () => ({ plugins: [plugin()] })
  await manager.state.loadPlugins()
  assert.equal(manager.state.loadError, '')
  assert.equal(manager.state.plugins.length, 1)
})

test('enable and disable call plugins.setEnabled and keep the list on failure', async t => {
  const manager = mountManager(t)
  await flush()
  await manager.state.toggleEnabled(manager.state.plugins[0])
  assert.deepEqual(manager.calls.setEnabled, [{ id: 'demo-chat', enabled: false }])
  assert.equal(manager.state.plugins[0].enabled, false)
  assert.equal(manager.state.cards[0].plugin.enabled, false)
  await manager.state.toggleEnabled(manager.state.plugins[0])
  assert.deepEqual(manager.calls.setEnabled[1], { id: 'demo-chat', enabled: true })
  assert.equal(manager.state.plugins[0].enabled, true)

  manager.api.setEnabled = async () => { throw new Error('permission denied') }
  await manager.state.toggleEnabled(manager.state.plugins[0])
  assert.equal(manager.state.errors.length, 1)
  assert.ok(manager.state.errors[0].length > 0)
  assert.equal(manager.state.plugins[0].enabled, true)
  manager.state.clearFeedback()
  assert.equal(manager.state.errors.length, 0)
})

test('delete requires confirmation, calls plugins.delete and reports success or failure', async t => {
  const manager = mountManager(t, { plugins: [plugin(), plugin({ id: 'other', name: 'Other' })] })
  await flush()
  const target = manager.state.plugins[0]
  await manager.state.removePlugin()
  assert.deepEqual(manager.calls.delete, [])
  assert.equal(manager.state.status, '')

  manager.state.pendingRemoval = target
  await manager.state.removePlugin()
  assert.deepEqual(manager.calls.delete, ['demo-chat'])
  assert.ok(manager.state.status.length > 0)
  assert.equal(manager.state.pendingRemoval, undefined)
  assert.equal(manager.state.plugins.length, 1)
  assert.equal(manager.state.plugins[0].id, 'other')
  assert.equal(manager.state.loading, false)

  manager.api.delete = async id => { manager.calls.delete.push(id); throw new Error('disk busy') }
  manager.state.pendingRemoval = manager.state.plugins[0]
  await manager.state.removePlugin()
  assert.equal(manager.state.errors.length, 1)
  assert.ok(manager.state.errors[0].length > 0)
  assert.equal(manager.state.status, '')
  assert.equal(manager.state.plugins.length, 1)
})

test('author buttons emit create and update requests', async t => {
  const manager = mountManager(t)
  await flush()
  manager.state.authorCreate()
  manager.state.authorUpdate(manager.state.plugins[0])
  assert.deepEqual(manager.emitted, [
    { id: null, name: null },
    { id: 'demo-chat', name: 'Demo Chat' }
  ])
})

test('source view loads detail lazily and exposes files read-only', async t => {
  const manager = mountManager(t)
  await flush()
  assert.deepEqual(manager.calls.get, [])
  await manager.state.toggleSource('demo-chat')
  assert.deepEqual(manager.calls.get, ['demo-chat'])
  assert.equal(manager.state.detailId, 'demo-chat')
  assert.equal(manager.state.sourceOpen, true)
  assert.equal(manager.state.cards[0].sourceOpen, true)
  assert.deepEqual(manager.state.sourceFiles.map(file => file.path), ['main.lua', 'README.md'])
  assert.equal(manager.state.selectedSourceFile.path, 'main.lua')
  assert.match(manager.state.selectedSourceFile.content, /chat_build_request/)
  manager.state.selectedSourcePath = 'README.md'
  assert.equal(manager.state.selectedSourceFile.content, '# Demo')
  await manager.state.toggleSource('demo-chat')
  assert.equal(manager.state.sourceOpen, false)
  assert.equal(manager.state.cards[0].sourceOpen, false)
  await manager.state.toggleSource('demo-chat')
  assert.equal(manager.calls.get.length, 1)
  assert.equal(manager.state.selectedSourceFile.path, 'README.md')
})

test('source view reports empty file lists and detail load failures', async t => {
  const empty = mountManager(t, { detail: entry => ({ ...detailOf(entry), files: [] }) })
  await flush()
  await empty.state.toggleSource('demo-chat')
  assert.equal(empty.state.sourceOpen, true)
  assert.equal(empty.state.sourceFiles.length, 0)
  assert.equal(empty.state.selectedSourceFile, undefined)
  assert.equal(empty.state.detailError, '')
})

test('detail load failure surfaces sourceLoadError data without opening files', async t => {
  const manager = mountManager(t, { getError: 'not_found: plugin demo-chat' })
  await flush()
  await manager.state.toggleSource('demo-chat')
  assert.equal(manager.state.sourceOpen, true)
  assert.equal(manager.state.detail, null)
  assert.equal(manager.state.detailError, 'not_found: plugin demo-chat')
  assert.equal(manager.state.detailLoading, false)
})

test('config form merges defaults, validates fields and saves through plugins.setConfig', async t => {
  const manager = mountManager(t)
  await flush()
  await manager.state.toggleConfig('demo-chat')
  assert.deepEqual(manager.calls.get, ['demo-chat'])
  assert.equal(manager.state.configOpen, true)
  assert.equal(manager.state.cards[0].configOpen, true)
  assert.deepEqual(manager.state.configFields.map(field => field.key), ['apiVersion', 'timeoutSeconds', 'temperature', 'useStream'])
  assert.deepEqual(manager.state.configFields.map(field => field.isEnum), [true, false, false, false])
  assert.deepEqual(manager.state.configFields.map(field => field.required), [true, false, false, false])
  assert.equal(manager.state.configFields[1].type, 'integer')
  assert.equal(manager.state.configFields[1].title, '超时（秒）')
  assert.equal(manager.state.configDraft.apiVersion, '2024-01-01')
  assert.equal(manager.state.configDraft.timeoutSeconds, 30)
  assert.equal(manager.state.configDraft.temperature, 0.7)
  assert.equal(manager.state.configDraft.useStream, true)

  manager.state.configDraft.apiVersion = '   '
  manager.state.configDraft.timeoutSeconds = 1.5
  manager.state.configDraft.temperature = 'abc'
  manager.state.configDraft.useStream = false
  await manager.state.saveConfig('demo-chat')
  assert.deepEqual(manager.calls.setConfig, [])
  assert.ok(manager.state.configErrors.apiVersion)
  assert.ok(manager.state.configErrors.timeoutSeconds)
  assert.ok(manager.state.configErrors.temperature)
  assert.equal(manager.state.configErrors.useStream, undefined)
  assert.ok(manager.state.configSavedId === '')

  manager.state.configDraft.apiVersion = 'not-an-option'
  manager.state.configDraft.timeoutSeconds = '30'
  manager.state.configDraft.temperature = '1.25'
  await manager.state.saveConfig('demo-chat')
  assert.ok(manager.state.configErrors.apiVersion)
  assert.equal(manager.state.configErrors.timeoutSeconds, undefined)
  assert.equal(manager.state.configErrors.temperature, undefined)
  assert.deepEqual(manager.calls.setConfig, [])

  manager.state.configDraft.apiVersion = ''
  await manager.state.saveConfig('demo-chat')
  assert.ok(manager.state.configErrors.apiVersion)
  assert.deepEqual(manager.calls.setConfig, [])

  manager.state.configDraft.apiVersion = '2023-06-01'
  manager.state.configDraft.timeoutSeconds = 0
  await manager.state.saveConfig('demo-chat')
  assert.ok(manager.state.configErrors.timeoutSeconds)
  assert.deepEqual(manager.calls.setConfig, [])

  manager.state.configDraft.timeoutSeconds = '45'
  manager.state.configDraft.temperature = '0.5'
  await manager.state.saveConfig('demo-chat')
  assert.equal(manager.calls.setConfig.length, 1)
  assert.deepEqual(manager.calls.setConfig[0], {
    id: 'demo-chat',
    config: { apiVersion: '2023-06-01', timeoutSeconds: 45, temperature: 0.5, useStream: false }
  })
  assert.equal(manager.state.configSavedId, 'demo-chat')
  assert.equal(manager.state.configSaving, '')
  assert.deepEqual(manager.state.configErrors, {})
  assert.equal(manager.state.configDraft.timeoutSeconds, 45)
  assert.equal(manager.state.plugins[0].config.timeoutSeconds, 45)

  manager.state.configDraft.temperature = ''
  await manager.state.saveConfig('demo-chat')
  assert.equal(manager.calls.setConfig.length, 2)
  assert.deepEqual(manager.calls.setConfig[1].config, {
    apiVersion: '2023-06-01', timeoutSeconds: 45, useStream: false
  })
})

test('config save failures surface and keep the draft; missing schema shows no fields', async t => {
  const manager = mountManager(t, { setConfigError: 'invalid_config: bad value' })
  await flush()
  await manager.state.toggleConfig('demo-chat')
  await manager.state.saveConfig('demo-chat')
  assert.equal(manager.state.configError, 'invalid_config: bad value')
  assert.equal(manager.state.configSavedId, '')
  assert.equal(manager.state.configSaving, '')
  assert.equal(manager.state.configDraft.apiVersion, '2024-01-01')
})

test('a plugin without configSchema has no config fields', async t => {
  const manager = mountManager(t, { plugins: [plugin({ configSchema: null, config: {} })] })
  await flush()
  await manager.state.toggleConfig('demo-chat')
  assert.equal(manager.state.configFields.length, 0)
  assert.equal(manager.state.configOpen, true)
})

test('offline and live tests record running, checks, errors and rejections', async t => {
  const pending = Promise.withResolvers()
  let responder = async () => ({ ok: true, checks: [{ name: 'load', ok: true }], errors: [] })
  const manager = mountManager(t, { test: (id, mode) => responder(id, mode) })
  await flush()
  responder = () => pending.promise
  const running = manager.state.runTest('demo-chat', 'offline')
  assert.equal(manager.state.tests['demo-chat'].running, true)
  assert.equal(manager.state.cards[0].test.running, true)
  assert.equal(manager.state.cards[0].test.mode, 'offline')
  await manager.state.runTest('demo-chat', 'live')
  assert.equal(manager.calls.test.length, 1)
  pending.resolve({
    ok: true,
    checks: [{ name: 'load', ok: true }, { name: 'hooks', ok: true, message: '2 hooks' }],
    errors: [],
    reply: 'hello'
  })
  await running
  assert.equal(manager.state.tests['demo-chat'].running, false)
  assert.equal(manager.state.tests['demo-chat'].finished, true)
  assert.equal(manager.state.tests['demo-chat'].ok, true)
  assert.equal(manager.state.tests['demo-chat'].checks.length, 2)
  assert.equal(manager.state.tests['demo-chat'].checks[1].message, '2 hooks')
  assert.equal(manager.state.tests['demo-chat'].reply, 'hello')
  assert.deepEqual(manager.calls.test[0], { id: 'demo-chat', mode: 'offline' })

  responder = async () => ({
    ok: false,
    checks: [{ name: 'hooks', ok: false, message: 'missing chat_build_request' }],
    errors: ['missing hook']
  })
  await manager.state.runTest('demo-chat', 'live')
  assert.deepEqual(manager.calls.test[1], { id: 'demo-chat', mode: 'live' })
  assert.equal(manager.state.tests['demo-chat'].mode, 'live')
  assert.equal(manager.state.tests['demo-chat'].ok, false)
  assert.equal(manager.state.tests['demo-chat'].finished, true)
  assert.deepEqual(manager.state.tests['demo-chat'].errors, ['missing hook'])
  assert.equal(manager.state.tests['demo-chat'].checks[0].message, 'missing chat_build_request')

  responder = async () => { throw new Error('no provider configured for plugin demo-chat') }
  await manager.state.runTest('demo-chat', 'live')
  assert.equal(manager.state.tests['demo-chat'].error, 'no provider configured for plugin demo-chat')
  assert.equal(manager.state.tests['demo-chat'].running, false)
  assert.equal(manager.state.tests['demo-chat'].finished, false)
})

test('logs load with formatted times and levels, and report empty and error states', async t => {
  const entries = [
    { ts: Date.UTC(2026, 11, 18, 10, 30, 0), level: 'info', message: 'plugin loaded' },
    { ts: Date.UTC(2026, 11, 18, 10, 31, 0), level: 'error', message: 'request failed' }
  ]
  const manager = mountManager(t, { logs: entries })
  await flush()
  await manager.state.toggleLogs('demo-chat')
  assert.deepEqual(manager.calls.logs, ['demo-chat'])
  assert.equal(manager.state.logsOpen, true)
  assert.equal(manager.state.cards[0].logsOpen, true)
  assert.deepEqual(manager.state.logs, entries)
  assert.ok(manager.state.formatLogTime(entries[0].ts).length > 0)
  assert.equal(manager.state.formatLogTime(Number.NaN), '')
  await manager.state.toggleLogs('demo-chat')
  assert.equal(manager.state.logsOpen, false)

  manager.api.logs = async () => ({ entries: [] })
  await manager.state.toggleLogs('demo-chat')
  assert.equal(manager.state.logsOpen, true)
  assert.deepEqual(manager.state.logs, [])
  assert.equal(manager.state.logsError, '')

  manager.api.logs = async () => { throw new Error('logs offline') }
  await manager.state.toggleLogs('demo-chat')
  await manager.state.toggleLogs('demo-chat')
  assert.equal(manager.state.logsError, 'logs offline')
})

test('reveal calls plugins.reveal and reports errors', async t => {
  const manager = mountManager(t)
  await flush()
  await manager.state.reveal('demo-chat')
  assert.deepEqual(manager.calls.reveal, ['demo-chat'])
  assert.equal(manager.state.errors.length, 0)
  manager.api.reveal = async () => { throw new Error('folder missing') }
  await manager.state.reveal('demo-chat')
  assert.equal(manager.calls.reveal.length, 1)
  assert.equal(manager.state.errors.length, 1)
})

test('changed events refresh the list and open detail, close deleted plugins, and unsubscribe on unmount', async t => {
  const manager = mountManager(t)
  await flush()
  await manager.state.toggleSource('demo-chat')
  await manager.state.toggleLogs('demo-chat')
  assert.equal(manager.calls.get.length, 1)
  assert.equal(manager.calls.logs.length, 1)
  assert.equal(manager.hasChangedListener(), true)

  manager.list = [plugin({ name: 'Demo Chat v2' })]
  manager.notifyChanged()
  await settle()
  assert.equal(manager.state.plugins[0].name, 'Demo Chat v2')
  assert.equal(manager.calls.list, 2)
  assert.equal(manager.calls.get.length, 2)
  assert.equal(manager.calls.logs.length, 2)
  assert.equal(manager.state.sourceOpen, true)
  assert.equal(manager.state.detailId, 'demo-chat')

  manager.list = []
  manager.notifyChanged()
  await settle()
  assert.equal(manager.state.detailId, '')
  assert.equal(manager.state.detail, null)
  assert.equal(manager.state.sourceOpen, false)
  assert.equal(manager.state.logsOpen, false)

  manager.app.unmount()
  assert.equal(manager.calls.unsubscribed, 1)
  assert.equal(manager.hasChangedListener(), false)
})

test('PluginManager renders schema-driven config, read-only source, tests, logs and delete confirmation', () => {
  for (const key of [
    'settings.plugins.title', 'settings.plugins.description', 'settings.plugins.authorCreate', 'settings.plugins.authorUpdate',
    'settings.plugins.searchPlaceholder', 'settings.plugins.installed', 'settings.plugins.loading', 'settings.plugins.loadError',
    'settings.plugins.emptyTitle', 'settings.plugins.emptyHint', 'settings.plugins.noResults', 'settings.plugins.enabled',
    'settings.plugins.disabled', 'settings.plugins.enable', 'settings.plugins.disable', 'settings.plugins.reveal',
    'settings.plugins.delete', 'settings.plugins.deleteConfirmTitle', 'settings.plugins.deleteConfirmMessage',
    'settings.plugins.deleteSuccess', 'settings.plugins.deleteError', 'settings.plugins.revealError',
    'settings.plugins.toggleError', 'settings.plugins.source', 'settings.plugins.hideSource', 'settings.plugins.sourceEmpty',
    'settings.plugins.sourceLoadError', 'settings.plugins.config', 'settings.plugins.hideConfig', 'settings.plugins.noConfig',
    'settings.plugins.configSave', 'settings.plugins.configSaved', 'settings.plugins.configSaveError',
    'settings.plugins.configRequired', 'settings.plugins.configInvalidNumber', 'settings.plugins.configInvalidInteger',
    'settings.plugins.configInvalidEnum', 'settings.plugins.test', 'settings.plugins.testing', 'settings.plugins.testOffline',
    'settings.plugins.testLive', 'settings.plugins.testPassed', 'settings.plugins.testFailed', 'settings.plugins.testError',
    'settings.plugins.logs', 'settings.plugins.hideLogs', 'settings.plugins.logsEmpty', 'settings.plugins.logsLoadError',
    'settings.plugins.pluginKindProvider', 'settings.plugins.kind', 'settings.plugins.version',
    'settings.plugins.capabilities', 'settings.plugins.statusError'
  ]) {
    assert.ok(componentSource.includes(key), `missing i18n key ${key}`)
  }
  for (const call of [
    'plugins.list()', 'plugins.get(', 'plugins.setEnabled(', 'plugins.setConfig(', 'plugins.test(',
    'plugins.logs(', 'plugins.reveal(', 'plugins.delete(', 'onChanged?.('
  ]) {
    assert.ok(componentSource.includes(call), `missing plugins API call ${call}`)
  }
  assert.match(componentSource, /<pre class="source-view">/)
  assert.doesNotMatch(componentSource, /<textarea\b|contenteditable/i)
  assert.doesNotMatch(componentSource, /plugins\.save\b|type="file"/)
  assert.match(componentSource, /<select/)
  assert.match(componentSource, /type="checkbox"/)
  assert.match(componentSource, /type="number"/)
  assert.match(componentSource, /type="text"/)
  assert.match(componentSource, /<ConfirmDialog/)
  assert.match(componentSource, /emit\('authorPlugin', \{ id: null, name: null \}\)/)
  assert.match(componentSource, /emit\('authorPlugin', \{ id: plugin\.id, name: plugin\.name \}\)/)
  assert.match(componentSource, /<div v-if="plugins\.length \|\| loadError" class="actions">/)
  assert.match(componentSource, /class="empty-action" @click="authorCreate"/)
})

test('AISettings mounts PluginManager for the plugins category and forwards authorPlugin', () => {
  assert.match(aiSettingsSource, /import PluginManager from '\.\/PluginManager\.vue'/)
  assert.match(aiSettingsSource, /<PluginManager v-else-if="activeCategoryId === 'plugins'" @author-plugin="emit\('authorPlugin', \$event\)" \/>/)
  assert.match(aiSettingsSource, /\(e: 'authorPlugin', request: \{ id: string \| null; name: string \| null \}\): void/)
})
