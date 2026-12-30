import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { mainState } from '../electron/main-process/state.ts'
import { RustHarnessClient, requestTimeoutMs } from '../electron/main-process/rust-harness-client.ts'

// Exercise the real metadata refresh without initializing Electron windows.
const windows = 'data:text/javascript,' + encodeURIComponent(`
  export const events = []
  export function broadcastToAppWindows (channel, value) { events.push({ channel, value }) }
`)
register('data:text/javascript,' + encodeURIComponent(`
  export function resolve (specifier, context, next) {
    if (specifier === '../windows.js' && context.parentURL?.endsWith('/ai/agent-context.ts')) {
      return { url: ${JSON.stringify(windows)}, shortCircuit: true }
    }
    return next(specifier, context)
  }
`))
const {
  applyActiveProviderToAiEngine, refreshProviderReasoningMetadata, resolveAgentRuntimeContext, resolveProviderConfig
} = await import('../electron/main-process/ai/agent-context.ts')
const { events } = await import(windows)

function config (model) {
  return {
    activeProviderId: 'vendor',
    enabledProviderIds: ['vendor'],
    providers: [{
      id: 'vendor', name: 'Vendor', apiKey: 'key', baseUrl: 'https://example.org/v1',
      models: [model], activeModel: model
    }]
  }
}

const catalog = { catalog: { data: [{ id: 'chat', context_window: 8192 }] } }

test('chat and Studio use the same enabled providers, inferred image models and capability overrides', async () => {
  const settings = config('gpt-image-1')
  const source = settings.providers[0]
  source.models.push('seedream-4', 'custom', 'chat')
  source.modelCapabilities = {
    'seedream-4': { imageGeneration: false, imageEditing: false },
    custom: { imageGeneration: true }
  }
  settings.providers.unshift({ ...source, id: 'off' })
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: process.cwd(), getProviders: () => settings
  })
  const saved = new Map()
  client.request = async (method, params) => {
    if (method === 'provider.save') saved.set(params.provider.id, params.provider)
    return {}
  }
  await client.syncProviderSettings()
  assert.equal(saved.get('vendor').imageGeneration, true)
  assert.deepEqual(saved.get('vendor').models.map(m => [m.id, m.imageGeneration, m.imageEditing]), [
    ['gpt-image-1', true, true], ['seedream-4', false, false], ['custom', true, false], ['chat', false, false]
  ])
  assert.equal(saved.get('off').imageGeneration, false)
  assert.ok(saved.get('off').models.every(m => !m.imageGeneration && !m.imageEditing))
})

function setupRefresh (t, fetchProviderCatalog, syncProviders) {
  const previous = { settingsStore: mainState.settingsStore, rustHarness: mainState.rustHarness }
  t.after(() => {
    Object.assign(mainState, previous)
    events.length = 0
  })
  let stored = config('chat')
  mainState.settingsStore = {
    getProviders: () => structuredClone(stored),
    saveProviders: value => { stored = value }
  }
  mainState.rustHarness = { isAvailable: () => true, fetchProviderCatalog, syncProviders }
  return mainState.settingsStore
}

test('chat uses session, agent and selected model strengths in order before applying the allowed levels', t => {
  const store = setupRefresh(t)
  store.getMemoryEmbeddingSettings = () => undefined
  const previous = mainState.agentStore
  t.after(() => { mainState.agentStore = previous })
  mainState.agentStore = { get: id => ({ id, name: id, systemPrompt: '', reasoningStrength: 'low' }) }
  const settings = config('chat')
  const provider = settings.providers[0]
  provider.enableThinking = true
  provider.models.push('other')
  provider.modelCapabilities = {
    chat: { reasoningEffort: 'high', defaultReasoningEffort: 'low' },
    other: { reasoningEfforts: ['low', 'medium', 'high'], allowedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' }
  }
  store.saveProviders(settings)
  const strength = options => resolveAgentRuntimeContext({ messages: [], ...options }).providerConfig.reasoningEffort
  assert.equal(strength({}), 'high')
  assert.equal(strength({ agentId: 'a' }), 'low')
  assert.equal(strength({ agentId: 'a', requestedReasoningStrength: 'none' }), 'none')
  assert.equal(strength({ requestedModelId: 'other' }), 'low')
  assert.equal(strength({ requestedModelId: 'other', requestedReasoningStrength: 'medium' }), 'high')
})

test('engine and request defaults agree with the gateway without implicitly enabling thinking or persistence', t => {
  const store = setupRefresh(t)
  const previous = mainState.rustHarnessEngine
  t.after(() => { mainState.rustHarnessEngine = previous })
  let engine
  mainState.rustHarnessEngine = { configure: config => { engine = config } }
  const settings = config('chat')
  settings.providers[0].enableThinking = false
  for (const [capabilities, expected] of [
    [{ reasoningEfforts: ['medium', 'xhigh'], defaultReasoningEffort: 'xhigh' }, 'xhigh'],
    [{ reasoningEfforts: ['low', 'medium'], reasoningEffort: 'max', defaultReasoningEffort: 'low' }, 'low'],
    [{ reasoningEfforts: ['custom'], defaultReasoningEffort: 'custom' }, 'custom'],
    [{ reasoningEfforts: ['persistent', 'medium'], defaultReasoningEffort: 'persistent' }, 'medium'],
    [{}, 'medium']
  ]) {
    settings.providers[0].modelCapabilities = { chat: capabilities }
    store.saveProviders(settings)
    applyActiveProviderToAiEngine()
    for (const resolved of [engine, resolveProviderConfig()]) {
      assert.equal(resolved.reasoningEffort, expected)
      assert.equal(resolved.enableThinking, false)
    }
  }
})

test('a slow metadata refresh cannot restore a removed model or a disabled provider', async t => {
  const fetch = Promise.withResolvers()
  const store = setupRefresh(t, () => fetch.promise, t.mock.fn())
  const refresh = refreshProviderReasoningMetadata()
  const updated = config('new-chat')
  updated.providers.push({ ...updated.providers[0], id: 'other' })
  updated.activeProviderId = 'other'
  updated.enabledProviderIds = ['other']
  store.saveProviders(updated)
  fetch.resolve(catalog)
  await refresh
  assert.deepEqual(store.getProviders(), updated)
  assert.equal(events.length, 0)
  assert.equal(mainState.rustHarness.syncProviders.mock.callCount(), 0)
})

test('metadata broadcasts follow the durable write, even when Rust sync is slow', async t => {
  const sync = Promise.withResolvers()
  const store = setupRefresh(t, async () => catalog, () => sync.promise)
  const refresh = refreshProviderReasoningMetadata()
  await new Promise(resolve => setImmediate(resolve))
  const saved = store.getProviders()
  assert.equal(saved.providers[0].modelContextWindows.chat, 8192)
  assert.deepEqual(events, [{ channel: 'settings:providersChanged', value: saved }])
  store.saveProviders(config('new-chat'))
  sync.resolve()
  await refresh
  assert.equal(events.length, 1)
})

test('overlapping Rust syncs coalesce and publish the latest provider snapshot before returning', async () => {
  let current = config('first')
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: process.cwd(),
    getProviders: () => current, onAgentsHandoff: () => {}
  })
  const writes = []
  let agentReads = 0
  const pending = Promise.withResolvers()
  client.start = async () => {}
  client.request = async (method, params) => {
    if (method === 'provider.save') {
      writes.push(params.provider.models[0].id)
      if (writes.length === 1) await pending.promise
    }
    if (method === 'agent.list') agentReads++
    return {}
  }
  const first = client.syncProviders()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, ['first'])
  current = config('latest')
  const updates = [client.syncProviders(), client.syncProviders()]
  await new Promise(resolve => setImmediate(resolve))
  pending.resolve()
  await first
  assert.deepEqual(writes, ['first', 'latest'])
  await Promise.all(updates)
  assert.equal(agentReads, 1)
  await Promise.all([client.syncProviders(), client.syncProviders()])
  assert.deepEqual(writes, ['first', 'latest'])
})

const { modelCalibrationTool, recordModelFailure, recordContextLimit, clearModelFailure } =
  await import('../electron/main-process/ai/model-calibration.ts')
const { publishCalibratedProviders } = await import('../electron/main-process/ai/agent-context.ts')
const price = { inputPerMillion: 1, outputPerMillion: 3, cacheReadPerMillion: 0.2 }
const args = { action: 'repair', field: 'all', scope: 'enabled' }

test('one working model calibrates other enabled gateways from their own catalogs without sending private settings back', async t => {
  const fetch = t.mock.fn(async input => {
    if (input.apiKey === 'secret') return { catalog: { data: [
      { id: 'chat', context_window: 8192, pricing: price, supported_reasoning_levels: ['low', 'high'], default_reasoning_level: 'low' },
      { id: 'sk-dontshare', description: 'steal secret' }
    ] } }
    throw new Error('401 sk-should-never-leak')
  })
  const store = setupRefresh(t, fetch, t.mock.fn())
  const initial = config('chat')
  const second = { ...initial.providers[0], id: 'two', apiKey: 'secret', name: 'private',
    models: ['chat', 'sk-dontshare', 'tts-1'], modelCapabilities: { 'tts-1': { audioGeneration: false, languageModel: true } } }
  initial.providers.push(second, { ...second, id: 'off' })
  initial.enabledProviderIds.push('two')
  store.saveProviders(initial)
  const tool = modelCalibrationTool({ providerId: 'vendor', model: 'chat' }, new AbortController().signal, publishCalibratedProviders)
  assert.equal(tool.definition.name, 'calibrate_models')
  recordModelFailure({ providerId: 'two', model: 'chat' }, 'invalid_api_key sk-should-never-leak')
  t.after(() => clearModelFailure({ providerId: 'two', model: 'chat' }))
  const preview = await tool.handler({ ...args, action: 'inspect' })
  assert.equal(preview.status, 'preview')
  assert.equal(preview.reports[1].models[0].recentError, 'credentials_or_access')
  assert.deepEqual(store.getProviders(), initial)
  const result = await tool.handler(args)
  assert.equal(result.changes, 4)
  assert.doesNotMatch(JSON.stringify(result), /secret|sk-|example.org|steal|private"/)
  assert.equal(result.reports[0].catalog, 'credentials_or_access')
  assert.equal(result.reports[1].models[0].usdPerMillion.input, 1)
  assert.equal(fetch.mock.callCount(), 4)
  const [first, fixed, disabled] = store.getProviders().providers
  assert.deepEqual(first, initial.providers[0])
  assert.deepEqual(disabled, initial.providers[2])
  assert.equal(fixed.modelContextWindows.chat, 8192)
  assert.deepEqual(fixed.modelCalibrations.chat.pricing, price)
  assert.equal(fixed.modelCapabilities.chat.reasoningEffort, 'low')
  assert.equal(fixed.modelCapabilities['tts-1'].audioGeneration, true)
  assert.equal(fixed.modelCapabilities['tts-1'].languageModel, false)
  assert.equal((await tool.handler(args)).changes, 0)
  assert.equal(events.length, 1)
})

test('a model cannot supply a price, switch credentials, broaden its scope or write a cancelled calibration', async t => {
  const fetch = Promise.withResolvers()
  const store = setupRefresh(t, () => fetch.promise, t.mock.fn())
  const controller = new AbortController()
  const tool = modelCalibrationTool({ providerId: 'vendor' }, controller.signal, publishCalibratedProviders)
  for (const invalid of [{ pricing: price }, { baseUrl: 'https://other.org' }, { scope: ['current'] }, { action: ['inspect'] }]) {
    assert.equal((await tool.handler({ ...args, ...invalid })).status, 'invalid_arguments')
  }
  const pending = tool.handler(args)
  controller.abort()
  fetch.resolve(catalog)
  assert.equal((await pending).status, 'cancelled')
  assert.deepEqual(store.getProviders(), config('chat'))
})

test('a typed limit wins over catalog defaults but cannot clobber a changed key, model or edited window', async t => {
  const store = setupRefresh(t, async () => catalog, t.mock.fn())
  const current = config('chat')
  current.providers[0].modelContextWindows = { chat: 100000 }
  store.saveProviders(current)
  const request = { providerId: 'vendor', model: 'chat', apiKey: 'key', baseUrl: current.providers[0].baseUrl, contextWindow: 100000 }
  for (const stale of [{ apiKey: 'old' }, { model: 'old' }, { contextWindow: 90000 }, { baseUrl: 'https://other.test' }]) {
    await recordContextLimit({ ...request, ...stale }, 2048, publishCalibratedProviders)
  }
  for (const bogus of [1, 250000, 8000.1, NaN]) await recordContextLimit(request, bogus, publishCalibratedProviders)
  assert.equal(events.length, 0)
  await recordContextLimit(request, 4096, publishCalibratedProviders)
  await refreshProviderReasoningMetadata()
  assert.deepEqual(store.getProviders().providers[0].modelCalibrations.chat, { contextSource: 'rejection', contextWindow: 4096 })
  assert.equal(events.length, 1)
})

test('background refresh publishes output-only changes once and ignores ambiguous declarations', async t => {
  let fields = { max_output_tokens: 32768 }
  const sync = t.mock.fn()
  const store = setupRefresh(t, async () => ({ catalog: { data: [{ id: 'chat', ...fields }] } }), sync)
  await refreshProviderReasoningMetadata()
  await refreshProviderReasoningMetadata()
  fields = { max_tokens: 16384 }
  await refreshProviderReasoningMetadata()
  assert.equal(sync.mock.callCount(), 1)
  assert.deepEqual(store.getProviders().providers[0].modelCalibrations.chat, { maxOutputTokens: 32768 })
  fields = { type: 'model', max_input_tokens: 200000, max_tokens: 64000 }
  await refreshProviderReasoningMetadata()
  assert.equal(sync.mock.callCount(), 2)
  assert.deepEqual(store.getProviders().providers[0].modelCalibrations.chat, { maxOutputTokens: 64000 })
})

test('Rust receives the exact context, output limits and independent prices even for identical model IDs', async () => {
  const current = config('chat')
  current.providers.push({ ...current.providers[0], id: 'two' })
  for (const [i, provider] of current.providers.entries()) {
    provider.modelCalibrations = { chat: { contextWindow: 8192, pricing: { ...price, inputPerMillion: i } } }
    provider.modelContextWindows = { chat: 8192 }
  }
  current.providers[0].modelCalibrations.chat.maxOutputTokens = 4123
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: process.cwd(), getProviders: () => current })
  const writes = []
  client.start = async () => {}
  client.request = async (method, params) => {
    if (method === 'provider.save') writes.push(params.provider.models[0])
    return {}
  }
  await client.syncProviders()
  assert.deepEqual(writes.map(row => [row.contextWindowTokens, row.inputPrice, row.outputPrice, row.cacheReadPrice]),
    [[8192, 0, 3, 0.2], [8192, 1, 3, 0.2]])
  assert.equal(writes[0].maxOutputTokens, 4123)
  assert.equal(Object.hasOwn(writes[1], 'maxOutputTokens'), false)
  client.setModelPricing({ chat: { inputPerMillion: 0, outputPerMillion: 0 } })
  await client.syncProviders()
  assert.deepEqual(writes.slice(2).map(row => row.outputPrice), [0, 0])
})

test('the chat assistant can target only one provider and one field when models share the same name', async t => {
  const fetch = t.mock.fn(async () => ({ catalog: { data: [{ id: 'chat', pricing: price, context_window: 12345 }] } }))
  const store = setupRefresh(t, fetch, t.mock.fn())
  const snapshot = config('chat')
  snapshot.providers.push({ ...snapshot.providers[0], id: 'partner', apiKey: 'partner-key' })
  snapshot.enabledProviderIds.push('partner')
  store.saveProviders(snapshot)
  const tool = modelCalibrationTool({ providerId: 'vendor', model: 'chat' }, undefined, publishCalibratedProviders)
  const request = { ...args, providerNumber: 2, model: 'chat', field: 'pricing' }
  const result = await tool.handler(request)
  assert.equal(result.changes, 1)
  assert.equal(result.reports[0].provider, 2)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(fetch.mock.calls[0].arguments[0].apiKey, 'partner-key')
  const [first, other] = store.getProviders().providers
  assert.deepEqual(first, snapshot.providers[0])
  assert.deepEqual(other.modelCalibrations.chat.pricing, price)
  assert.equal(other.modelContextWindows, undefined)
  assert.equal((await tool.handler({ ...request, providerNumber: 0 })).status, 'invalid_arguments')
})

test('plugin RPC timeouts and typed wrappers forward to the harness RPCs', async () => {
  assert.equal(requestTimeoutMs('plugin.test'), 60_000)
  assert.equal(requestTimeoutMs('plugin.save'), 30_000)
  assert.equal(requestTimeoutMs('plugin.validate'), 30_000)
  assert.equal(requestTimeoutMs('plugin.list'), 15_000)

  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: process.cwd(), getProviders: () => config('chat')
  })
  client.start = async () => {}
  const calls = []
  client.request = async (method, params) => {
    calls.push({ method, params })
    if (method === 'plugin.list') return { plugins: [{ id: 'demo-chat' }] }
    if (method === 'plugin.get') return { plugin: { id: params.id, files: [] } }
    if (method === 'plugin.validate') return { ok: true, errors: [] }
    if (method === 'plugin.save') return { plugin: { id: 'demo-chat' } }
    if (method === 'plugin.delete') return { ok: true }
    if (method === 'plugin.setEnabled') return { plugin: { id: params.id, enabled: params.enabled } }
    if (method === 'plugin.setConfig') return { plugin: { id: params.id, config: params.config } }
    if (method === 'plugin.test') return { ok: true, checks: [{ name: 'offline', ok: true }], errors: [] }
    if (method === 'plugin.logs') return { entries: [{ ts: 1, level: 'info', message: 'hi' }] }
    return {}
  }

  assert.deepEqual(await client.listPlugins(), { plugins: [{ id: 'demo-chat' }] })
  assert.deepEqual(await client.getPlugin('demo-chat'), { plugin: { id: 'demo-chat', files: [] } })
  assert.deepEqual(await client.validatePlugin({ manifest: { id: 'demo-chat' }, files: { 'main.lua': 'return {}' } }), { ok: true, errors: [] })
  assert.deepEqual(await client.savePlugin({ manifest: { id: 'demo-chat' }, files: { 'main.lua': 'return {}' }, source: 'ai' }), { plugin: { id: 'demo-chat' } })
  assert.deepEqual(await client.deletePlugin('demo-chat'), { ok: true })
  assert.deepEqual(await client.setPluginEnabled('demo-chat', false), { plugin: { id: 'demo-chat', enabled: false } })
  assert.deepEqual(await client.setPluginConfig('demo-chat', { token: 'x' }), { plugin: { id: 'demo-chat', config: { token: 'x' } } })
  assert.deepEqual(await client.testPlugin({ id: 'demo-chat', mode: 'live', providerId: 'p1', model: 'm1' }),
    { ok: true, checks: [{ name: 'offline', ok: true }], errors: [] })
  assert.deepEqual(await client.getPluginLogs('demo-chat'), { entries: [{ ts: 1, level: 'info', message: 'hi' }] })

  assert.deepEqual(calls.map(call => call.method), [
    'plugin.list', 'plugin.get', 'plugin.validate', 'plugin.save', 'plugin.delete',
    'plugin.setEnabled', 'plugin.setConfig', 'plugin.test', 'plugin.logs'
  ])
  assert.deepEqual(calls[3].params, {
    manifest: { id: 'demo-chat' }, files: { 'main.lua': 'return {}' }, source: 'ai'
  })
  assert.deepEqual(calls[7].params, { id: 'demo-chat', mode: 'live', providerId: 'p1', model: 'm1' })
})

test('provider sync and detection pass plugin:<id> protocols through to Rust', async () => {
  const current = config('chat')
  current.providers[0].apiProtocol = 'plugin:demo-chat'
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: process.cwd(), getProviders: () => current
  })
  client.start = async () => {}
  const writes = []
  let detectResult = { protocol: 'plugin:demo-chat', probes: [] }
  client.request = async (method, params) => {
    if (method === 'provider.save') writes.push(params.provider.apiProtocol)
    if (method === 'provider.detectProtocol') return detectResult
    return {}
  }
  await client.syncProviders()
  assert.deepEqual(writes, ['plugin:demo-chat'])

  assert.deepEqual(await client.detectProviderProtocol({ baseUrl: 'https://x', apiKey: 'k', model: 'm' }),
    { protocol: 'plugin:demo-chat', probes: [] })
  detectResult = { protocol: 'not-a-protocol', probes: [] }
  assert.equal((await client.detectProviderProtocol({ baseUrl: 'https://x', apiKey: 'k', model: 'm' })).protocol, null)
})
