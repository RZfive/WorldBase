import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { parseProviderCatalog } from '../src/main/settings/provider-model-service.ts'
import { suggestProviderCalibration } from '../src/main/settings/provider-calibration.ts'

const costs = { modelPricing: [], budgetLimit: 1 }
const provider = {
  id: 'gateway', name: 'Private relay', apiKey: 'secret', baseUrl: 'https://proxy.example/v1',
  models: ['chat'], activeModel: 'chat', modelContextWindows: { chat: 100000 },
}
const pricing = { inputPerMillion: 0.5, outputPerMillion: 2, cacheReadPerMillion: 0.1 }
const catalog = { data: [{ id: 'chat', context_length: 65536, pricing }] }
const expected = { model: 'chat', contextWindow: 65536, contextSource: 'catalog', pricing, pricingSource: 'catalog' }

test('catalog parsing accepts integer, decimal and binary token counts and ignores output caps', () => {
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
