import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { modelCalibrationTool } from '../electron/main-process/ai/model-calibration.ts'
import { mainState } from '../electron/main-process/state.ts'
import { calibrateProvider, learnContextLimit } from '../src/main/settings/model-repair.ts'
import { parseProviderCatalog } from '../src/main/settings/provider-model-service.ts'
import { suggestProviderCalibration } from '../src/main/settings/provider-calibration.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'

const costs = { modelPricing: [], budgetLimit: 1 }
const provider = {
  id: 'gateway', name: 'Private relay', apiKey: 'secret', baseUrl: 'https://proxy.example/v1',
  models: ['chat'], activeModel: 'chat', modelContextWindows: { chat: 100000 },
}
const pricing = { inputPerMillion: 0.5, outputPerMillion: 2, cacheReadPerMillion: 0.1 }
const catalog = { data: [{ id: 'chat', context_length: 65536, pricing }] }
const expected = { model: 'chat', contextWindow: 65536, contextSource: 'catalog', pricing, pricingSource: 'catalog' }

test('catalog parsing accepts integer, decimal and binary token counts without mistaking output caps for context', () => {
  const { modelMetadata } = parseProviderCatalog({ models: [
    { slug: 'one', contextWindow: '128K', max_tokens: 1000 },
    { id: 'two', limits: { max_context_length: '1.5M tokens' } },
    { id: 'three', model_info: { context_window: '128 Ki' } },
    { id: 'four', contextWindowK: 256 },
    { id: 'five', metadata: { context_tokens: '65536' } },
    { id: 'output', max_tokens: 64000, max_output_tokens: 1200, max_completion_tokens: 3000 },
    { id: 'conflict', context_window: 1000, context_length: 2000 },
    ...[-10, 0, NaN, Infinity, Number.MAX_SAFE_INTEGER, 4000.5, '32k?', '123xyz'].map((context_length, i) => ({ id: 'bad-' + i, context_length })),
  ] })
  assert.deepEqual(Object.values(modelMetadata).map(row => row.contextWindow), [128000, 1500000, 131072, 256000, 65536])
  assert.equal(parseProviderCatalog({ Result: { Datas: [{ ModelID: 'm', ContextWindowSize: 131072 }] } }).modelMetadata.m.contextWindow, 131072)
})

test('catalog output caps require an unambiguous per-response limit and stay separate from context and pricing', () => {
  const { modelMetadata } = parseProviderCatalog({ data: [
    { id: 'chat', context_length: 128000, max_output_tokens: 32768, max_tokens: 1000, pricing },
    { id: 'camel', maxCompletionTokens: '64 Ki' },
    { id: 'route', top_provider: { max_completion_tokens: 8192 } },
    { id: 'nested', model_info: { maxOutputTokens: 9000 }, limits: { outputTokenLimit: '9k' } },
    { id: 'anthropic', type: 'model', max_input_tokens: 200000, max_tokens: 64000 },
    { id: 'conflict', context_window: 99999, max_output_tokens: 5000, top_provider: { max_completion_tokens: 6000 } },
    { id: 'duplicate', max_output_tokens: 5000 }, { id: 'duplicate', max_output_tokens: 6000 },
    { id: 'ambiguous', type: 'model', max_tokens: 8000 },
    { id: 'unknown', max_input_tokens: 8000, max_tokens: 9000 },
    { id: 'bad-input', type: 'model', max_input_tokens: 0, max_tokens: 8000 },
    { id: 'prices', output_price: 5, pricing: { completion: 10, max_output_tokens: 2000 } },
    ...[NaN, 0, -10, 3.5, 0x1_0000_0000, '32k?', '100.1', 'no', true].map((max_output_tokens, i) => ({ id: 'bad-' + i, max_output_tokens }))
  ] })
  assert.deepEqual(modelMetadata, {
    chat: { supportedReasoningEfforts: [], contextWindow: 128000, maxOutputTokens: 32768, pricing },
    camel: { supportedReasoningEfforts: [], maxOutputTokens: 65536 },
    route: { supportedReasoningEfforts: [], maxOutputTokens: 8192 },
    nested: { supportedReasoningEfforts: [], maxOutputTokens: 9000 },
    anthropic: { supportedReasoningEfforts: [], maxOutputTokens: 64000 },
    conflict: { supportedReasoningEfforts: [], contextWindow: 99999 }
  })
})

test('normalizes explicit per-million, per-thousand and per-token rates, including a declared zero rate', () => {
  for (const fields of [
    { pricing },
    { input_per_million: '0.5', output_per_million: '2', cache_read_per_million: '0.1' },
    { model_info: { input_cost_per_token: '5e-7', output_cost_per_token: 0.000002, cache_read_input_token_cost: 0.0000001 } },
    { pricing: { currency: 'USD', unit: 'per 1K tokens', prompt: '.0005', completion: '.002', input_cache_read: '.0001' } },
    { pricing: { unit: 'USD/1M tokens', input: '0.5', output: '2.00', cached_input: '0.1' } },
  ]) assert.deepEqual(parseProviderCatalog({ data: [{ id: 'chat', ...fields }] }).modelMetadata.chat.pricing, pricing)
  const zero = { inputPerMillion: 0, outputPerMillion: 0 }
  assert.deepEqual(parseProviderCatalog({ data: [{ id: 'chat', pricing: zero }] }).modelMetadata.chat.pricing, zero)
})

test('ignores mixed units, unsupported currencies, incomplete, tiered, malformed or conflicting prices', () => {
  for (const value of [
    { prompt: '0.01', completion: '0.1' }, { inputPerMillion: 1 }, { ...pricing, currency: 'CNY' },
    { ...pricing, unit: 'per request' }, { ...pricing, tiers: [{ from: 2000 }] }, { ...pricing, unit: 'per token' },
    { ...pricing, cacheReadPerMillion: -1 }, { ...pricing, inputPerMillion: true },
    { ...pricing, outputPerMillion: '10 USD' }, { ...pricing, outputPerMillion: null }, { ...pricing, outputPerMillion: Infinity },
    { ...pricing, prompt_per_million: 8 }
  ]) {
    assert.deepEqual(suggestProviderCalibration(provider, costs, { data: [{ id: 'chat', pricing: value }] }), [])
  }
  assert.deepEqual(suggestProviderCalibration(provider, costs, { data: [{ id: 'chat', pricing }, { id: 'chat', pricing: { ...pricing, inputPerMillion: 8 } }] }), [])
})

test('OpenRouter unlabelled prompt/completion token prices need the official endpoint', () => {
  const response = { data: [{ id: 'chat', pricing: { prompt: '0.0000005', completion: '0.000002', input_cache_read: '0.0000001' } }] }
  for (const baseUrl of [provider.baseUrl, 'https://openrouter.ai.proxy.test/api/v1', 'https://openrouter.ai/other']) {
    assert.deepEqual(suggestProviderCalibration({ ...provider, baseUrl }, costs, response), [])
  }
  assert.deepEqual(suggestProviderCalibration({ ...provider, baseUrl: 'https://openrouter.ai/api/v1/' }, costs, response),
    [{ model: 'chat', pricing, pricingSource: 'catalog' }])
})

test('catalog-level rate declarations constrain each model and never supply a price by themselves', () => {
  const data = [{ id: 'chat', pricing: { input: 0.0005, output: 0.002, cached_input: 0.0001 } }]
  const common = { data, pricingUnit: 'USD / 1K tokens' }
  assert.deepEqual(suggestProviderCalibration(provider, costs, common), [{ model: 'chat', pricing, pricingSource: 'catalog' }])
  for (const response of [
    { ...common, currency: 'CNY' }, { ...common, data: [{ ...data[0], price_unit: 'per token' }] },
    { ...pricing, data: [{ id: 'chat' }] }, { data: [{ id: 'chat', ...pricing, inputPerMillion: 1e20 }] }
  ]) assert.deepEqual(suggestProviderCalibration(provider, costs, response), [])
})

test('only declared facts for configured chat models are proposed, with no state mutation or secret leakage', () => {
  const config = { ...provider, models: ['chat', 'gpt-image-1', 'tts-1', 'seedance-2', 'constructor'] }
  const data = [...config.models, 'not-installed'].map(id => ({
    id, ...pricing, context_window: 65536, supported_reasoning_levels: ['low', 'high', 'untrusted'], default_reasoning_level: 'high',
    baseUrl: 'untrusted', apiKey: 'untrusted', name: 'untrusted'
  }))
  const before = structuredClone({ config, data, costs })
  const result = suggestProviderCalibration(config, costs, { data })
  assert.deepEqual(result, [{ ...expected, supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }])
  assert.deepEqual({ config, data, costs }, before)
})

test('manual context, explicit zero overrides and observed context rejections beat catalog changes', () => {
  const manual = { modelPricing: [{ model: 'chat', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 }], budgetLimit: null }
  for (const current of [
    { modelContextWindows: { chat: 8192 } },
    { modelContextWindows: { chat: 100000 }, modelCalibrations: { chat: { contextWindow: 8192, contextSource: 'catalog' } } },
    { modelContextWindows: { chat: 32768 }, modelCalibrations: { chat: { contextWindow: 32768, contextSource: 'rejection' } } },
  ]) assert.deepEqual(suggestProviderCalibration({ ...provider, ...current }, manual, catalog), [])
  assert.deepEqual(suggestProviderCalibration(provider, manual, catalog), [{ model: 'chat', contextWindow: 65536, contextSource: 'catalog' }])
})

test('built-ins use exact first-party model matches, and live declarations replace them without repeated writes', () => {
  const model = 'deepseek-flash'
  const firstParty = { ...provider, baseUrl: 'https://api.deepseek.com/v1', models: [model], activeModel: model }
  const [fallback] = suggestProviderCalibration(firstParty, costs)
  assert.equal(fallback.contextWindow, 1_000_000)
  assert.equal(fallback.contextSource, 'builtin')
  assert.equal(fallback.pricingSource, 'builtin')
  assert.equal(fallback.pricing.inputPerMillion, .3)
  const automatic = { ...firstParty, modelContextWindows: { [model]: fallback.contextWindow }, modelCalibrations: { [model]: fallback } }
  const live = { data: [{ id: model, pricing, contextWindow: 65536 }] }
  const result = suggestProviderCalibration(automatic, costs, live)
  assert.deepEqual(result, [{ ...expected, model }])
  const calibrated = { ...firstParty, modelContextWindows: { [model]: 65536 }, modelCalibrations: { [model]: result[0] } }
  assert.deepEqual(suggestProviderCalibration(calibrated, costs, live), [])
  assert.deepEqual(suggestProviderCalibration(calibrated, costs), [])
  for (const baseUrl of [provider.baseUrl, 'https://api.deepseek.com/proxy', 'https://api.deepseek.com.fake/v1', 'http://api.deepseek.com/v1']) {
    assert.deepEqual(suggestProviderCalibration({ ...firstParty, baseUrl }, costs), [])
  }
  const exact = suggestProviderCalibration({
    ...provider, baseUrl: 'https://api.openai.com/v1/', models: ['gpt-4o', 'gpt-4o-custom', 'openai/gpt-4o', 'my-gpt-4o', 'deepseek-flash']
  }, costs)
  assert.deepEqual(exact, [{ model: 'gpt-4o', pricing: { inputPerMillion: 2.5, outputPerMillion: 10 }, pricingSource: 'builtin' }])
})

function providerToolFixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-provider-tool-'))
  const oldStore = mainState.settingsStore
  const store = mainState.settingsStore = new SettingsStore(root)
  t.after(() => {
    mainState.settingsStore = oldStore
    rmSync(root, { recursive: true, force: true })
  })
  const alternate = { ...provider, id: 'other', apiKey: 'other-fixture-key', models: ['chat', 'second'],
    modelContextWindows: { chat: 65536 }, modelCalibrations: { chat: { contextWindow: 65536, contextSource: 'catalog' } } }
  store.saveProviders({ activeProviderId: provider.id, enabledProviderIds: [provider.id, alternate.id], providers: [provider, alternate] })
  let writes = 0
  const publish = async next => { writes++; store.saveProviders(next) }
  const request = { providerId: provider.id }
  return { store, request, publish, tool: modelCalibrationTool(request, undefined, publish),
    reopen: () => new SettingsStore(root), writes: () => writes }
}

test('output-only calibration survives reload, respects manual context and is cleared when the account changes', t => {
  const { store, reopen } = providerToolFixture(t)
  const config = store.getProviders()
  const chat = config.providers[0]
  chat.modelCalibrations = { chat: { manualContextWindow: 100000 } }
  const catalog = { data: [{ id: 'chat', context_length: 200000, max_output_tokens: 64000 }] }
  assert.deepEqual(calibrateProvider(chat, costs, catalog, 'context'), [])
  assert.deepEqual(calibrateProvider(chat, costs, catalog, 'background'), ['maxOutputTokens'])
  assert.deepEqual(calibrateProvider(chat, costs, catalog, 'all'), [])
  assert.equal(chat.modelContextWindows.chat, 100000)
  chat.models.push('output-only', 'invalid')
  chat.modelCalibrations['output-only'] = { maxOutputTokens: 4096 }
  chat.modelCalibrations.invalid = { maxOutputTokens: -1 }
  store.saveProviders(config)
  const saved = reopen().getProviders()
  assert.deepEqual(saved.providers[0].modelCalibrations, {
    chat: { manualContextWindow: 100000, maxOutputTokens: 64000 }, 'output-only': { maxOutputTokens: 4096 }
  })
  saved.providers[0].apiKey = 'new-fixture-key'
  store.saveProviders(saved)
  assert.deepEqual(reopen().getProviders().providers[0].modelCalibrations, { chat: { manualContextWindow: 100000 } })
})

test('the tool inspects then durably updates one provider by reference without emitting its secrets', async t => {
  const { store, tool, writes } = providerToolFixture(t)
  const before = store.getProviders()
  const preview = await tool.handler({ action: 'inspect', scope: 'enabled', field: 'context' })
  assert.equal(preview.status, 'preview')
  assert.equal(writes(), 0)
  assert.doesNotMatch(JSON.stringify(preview), /other-fixture-key|secret|proxy\.example/)
  const providerRef = preview.reports.find(report => !report.current).providerRef
  const reordered = { ...before, providers: [...before.providers].reverse() }
  store.saveProviders(reordered)
  const args = {
    action: 'update', scope: 'enabled', providerRef, model: 'chat',
    updates: { activeModel: 'second', apiProtocol: 'openai-responses', enableThinking: true,
      temperature: 0, contextWindow: 65536, reasoningEffort: 'medium' }
  }
  const updated = await tool.handler(args)
  assert.deepEqual(updated, { status: 'complete', changes: 6,
    updated: ['activeModel', 'apiProtocol', 'enableThinking', 'temperature', 'contextWindow', 'reasoningEffort'] })
  const after = store.getProviders()
  assert.deepEqual(after.providers.find(row => row.id === provider.id), before.providers[0])
  const other = after.providers.find(row => row.id === 'other')
  assert.equal(other.activeModel, 'second')
  assert.equal(other.apiKey, before.providers[1].apiKey)
  assert.equal(other.baseUrl, before.providers[1].baseUrl)
  assert.equal(other.apiProtocol, 'openai-responses')
  assert.equal(other.enableThinking, true)
  assert.equal(other.temperature, 0)
  assert.equal(other.modelContextWindows.chat, 65536, 'explicit context stays exact when changing protocol')
  assert.equal(other.modelCapabilities.chat.reasoningEffort, 'medium')
  assert.deepEqual(other.modelCalibrations?.chat, { manualContextWindow: 65536 })
  assert.equal((await tool.handler(args)).status, 'no_changes')
  assert.equal(writes(), 1)
})

test('private model references target the exact model without disclosing it and keep a manual 100000-token limit', async t => {
  const { store, tool, reopen, writes } = providerToolFixture(t)
  const privateModel = 'ep-private-deployment-123456'
  const existing = store.getProviders()
  const providers = existing.providers.map(row => ({ ...row, models: [...row.models, privateModel],
    modelCapabilities: { ...row.modelCapabilities, [privateModel]: { languageModel: true } } }))
  providers[0].modelCalibrations = { [privateModel]: { pricing, pricingSource: 'catalog' } }
  store.saveProviders({ ...existing, providers })
  const inspect = { action: 'inspect', scope: 'enabled', field: 'context' }
  const report = await tool.handler(inspect)
  assert.doesNotMatch(JSON.stringify(report), new RegExp(privateModel))
  const current = report.reports.find(row => row.current)
  const other = report.reports.find(row => !row.current)
  const { modelRef } = current.models.find(row => row.model.startsWith('private-model-'))
  assert.match(modelRef, /^[a-f0-9]{24}$/)
  assert.notEqual(other.models.find(row => row.model.startsWith('private-model-')).modelRef, modelRef)
  const saved = store.getProviders()
  store.saveProviders({ ...saved, providers: saved.providers.reverse() })
  const reordered = await tool.handler(inspect)
  assert.equal(reordered.reports.find(row => row.current).models.find(row => row.model.startsWith('private-model-')).modelRef, modelRef)

  const update = { action: 'update', scope: 'current', modelRef,
    updates: { activeModelRef: modelRef, apiProtocol: 'openai-responses', contextWindow: 100000 } }
  assert.equal((await tool.handler({ ...update, scope: 'enabled', providerRef: other.providerRef })).status, 'target_not_found')
  assert.equal((await tool.handler({ ...update, model: 'chat' })).status, 'invalid_arguments')
  const result = await tool.handler(update)
  assert.deepEqual(result, { status: 'complete', changes: 3, updated: ['activeModel', 'apiProtocol', 'contextWindow'] })
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateModel))
  const reloaded = reopen().getProviders().providers.find(row => row.id === provider.id)
  assert.equal(reloaded.activeModel, privateModel)
  assert.equal(reloaded.apiProtocol, 'openai-responses')
  assert.equal(reloaded.modelContextWindows[privateModel], 100000)
  assert.deepEqual(reloaded.modelCalibrations[privateModel], { manualContextWindow: 100000 })
  assert.deepEqual(suggestProviderCalibration(reloaded, costs, { data: [{ id: privateModel, context_length: 65536 }] }), [])
  assert.equal(learnContextLimit(reloaded, privateModel, 65536), false)
  assert.equal((await tool.handler(update)).status, 'no_changes')
  assert.equal(writes(), 1)
})

test('the tool rejects unsafe, invalid, unavailable and cancelled updates without writing', async t => {
  const { tool, writes, request, publish } = providerToolFixture(t)
  const command = { action: 'update', scope: 'current', updates: { temperature: 0.7 } }
  for (const [input, status] of [
    [{ ...command, updates: { apiKey: 'should-not-echo', temperature: 0.7 } }, 'unsupported_fields'],
    [{ ...command, updates: { baseUrl: 'https://example.test' } }, 'unsupported_fields'],
    [{ ...command, updates: { temperature: 3 } }, 'invalid_arguments'],
    [{ ...command, updates: { contextWindow: 0x1_0000_0000 }, model: 'chat' }, 'invalid_arguments'],
    [{ ...command, updates: { activeModel: 'unknown-model' } }, 'target_not_found'],
    [{ ...command, scope: 'enabled', providerRef: '0'.repeat(24) }, 'target_not_found']
  ]) {
    const result = await tool.handler(input)
    assert.equal(result.status, status)
    assert.doesNotMatch(JSON.stringify(result), /should-not-echo|example\.test/)
  }
  assert.equal((await modelCalibrationTool(request, undefined, publish, false).handler(command)).status, 'unavailable')
  assert.equal((await modelCalibrationTool(request, AbortSignal.abort(), publish).handler(command)).status, 'cancelled')
  assert.equal((await modelCalibrationTool(request, undefined, async () => { throw new Error('secret') }).handler(command)).status, 'save_failed')
  assert.equal(writes(), 0)
})
