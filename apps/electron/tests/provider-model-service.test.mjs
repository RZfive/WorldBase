import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import {
  buildProviderModelsUrl,
  clampReasoningEffort,
  parseProviderModelMetadata,
  parseProviderCatalog,
  parseProviderModels
} from '../src/main/settings/provider-model-service.ts'
import { normalizeModelCapabilities } from '../src/main/settings/model-capabilities.ts'

test('buildProviderModelsUrl handles OpenAI and Anthropic version paths', () => {
  assert.equal(buildProviderModelsUrl('https://api.openai.com/v1/', 'openai'), 'https://api.openai.com/v1/models')
  assert.equal(buildProviderModelsUrl('https://api.anthropic.com', 'anthropic'), 'https://api.anthropic.com/v1/models')
  assert.equal(buildProviderModelsUrl('https://api.anthropic.com/v1', 'anthropic'), 'https://api.anthropic.com/v1/models')
})

test('parseProviderModels deduplicates, sorts, and accepts compatible response shapes', () => {
  assert.deepEqual(parseProviderModels({
    data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'a-model' }, { id: ' ' }]
  }), ['a-model', 'z-model'])
  assert.deepEqual(parseProviderModels({ models: ['model-b', { id: 'model-a' }] }), ['model-a', 'model-b'])
})

test('parseProviderModels accepts slug-keyed entries', () => {
  assert.deepEqual(parseProviderModels({
    models: [{ slug: 'glm-5.3' }, { slug: 'glm-5.3-flash' }, { id: 'other' }]
  }), ['glm-5.3', 'glm-5.3-flash', 'other'])
})

test('parseProviderCatalog normalizes ids and metadata from one Rust catalog response', () => {
  assert.deepEqual(parseProviderCatalog({
    data: [{
      id: 'glm-5.3',
      supported_reasoning_levels: ['low', 'high'],
      default_reasoning_level: 'high',
      context_window: 1048576
    }]
  }), {
    models: ['glm-5.3'],
    modelMetadata: {
      'glm-5.3': { supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', contextWindow: 1048576 }
    }
  })
})

test('parseProviderCatalog accepts the Ark Agent Plan account catalog response shape', () => {
  assert.deepEqual(parseProviderCatalog({
    Result: {
      Datas: [{ ModelID: 'glm-5.3' }, { ModelID: 'kimi-k3' }]
    }
  }), {
    models: ['glm-5.3', 'kimi-k3'],
    modelMetadata: {}
  })
})

test('parseProviderModelMetadata extracts declared effort levels and context windows', () => {
  assert.deepEqual(parseProviderModelMetadata({
    models: [
      {
        slug: 'glm-5.3',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Light reasoning' },
          { effort: 'high', description: 'Enhanced reasoning' },
          { effort: 'max', description: 'Maximum reasoning' }
        ],
        default_reasoning_level: 'max',
        context_window: 1048576
      },
      { slug: 'glm-5-turbo', supported_reasoning_levels: [] },
      { slug: 'context-only', context_window: 204800 }
    ]
  }), {
    'glm-5.3': { supportedReasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'max', contextWindow: 1048576 },
    'context-only': { supportedReasoningEfforts: [], contextWindow: 204800 }
  })
  assert.deepEqual(parseProviderModelMetadata({ data: [{ id: 'gpt-5.1' }] }), {})
  assert.deepEqual(parseProviderModelMetadata('not an object'), {})
})

test('parseProviderModelMetadata understands the deepseek effort nesting', () => {
  assert.deepEqual(parseProviderModelMetadata({
    data: [{
      id: 'deepseek-flash',
      context_window: 1048576,
      effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' }
    }]
  }), {
    'deepseek-flash': { supportedReasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', contextWindow: 1048576 }
  })
})

test('clampReasoningEffort keeps supported requests and passes through unknown declarations', () => {
  const supported = ['low', 'high', 'max']
  assert.equal(clampReasoningEffort('high', supported), 'high')
  assert.equal(clampReasoningEffort('max', supported), 'max')
  assert.equal(clampReasoningEffort('medium', undefined), 'medium')
  assert.equal(clampReasoningEffort('medium', []), 'medium')
  assert.equal(clampReasoningEffort('medium', ['low', 'high', 'max']), 'high')
  assert.equal(clampReasoningEffort('medium', ['low', 'high']), 'high')
  assert.equal(clampReasoningEffort('low', ['medium', 'high']), 'medium')
  assert.equal(clampReasoningEffort('max', ['low', 'high']), 'high')
  assert.equal(clampReasoningEffort('minimal', ['low', 'max']), 'low')
  assert.equal(clampReasoningEffort('low', ['nonsense']), 'low')
  assert.equal(clampReasoningEffort('xhigh', ['low', 'high', 'xhigh']), 'xhigh')
  assert.equal(clampReasoningEffort('max', ['low', 'high', 'xhigh']), 'xhigh')
  assert.equal(clampReasoningEffort('xhigh', ['low', 'high', 'max']), 'max')
  assert.equal(clampReasoningEffort('xhigh', undefined), 'xhigh')
  // cc-switch canonical set: none < minimal < low < medium < high < xhigh < max < ultra
  assert.equal(clampReasoningEffort('ultra', ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']), 'ultra')
  assert.equal(clampReasoningEffort('none', ['minimal', 'low', 'medium', 'high']), 'minimal')
  assert.equal(clampReasoningEffort('ultra', ['low', 'high', 'xhigh']), 'xhigh')
  assert.equal(clampReasoningEffort('none', undefined), 'none')
})

test('normalizeModelCapabilities preserves reasoning-effort metadata across saves', () => {
  // Regression: the sanitizer used to rebuild each entry with only the image
  // flags, so gateway-declared levels and the user's allowed multi-pick were
  // dropped on every save — models fell back to the full 8-level enum.
  const normalized = normalizeModelCapabilities({
    'glm-4.6': {
      imageGeneration: true,
      imageEditing: false,
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'high',
      reasoningEffort: 'high',
      allowedReasoningEfforts: ['low', 'high']
    }
  }, ['glm-4.6'])

  assert.deepEqual(normalized['glm-4.6'], {
    imageGeneration: true,
    imageEditing: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    reasoningEffort: 'high',
    allowedReasoningEfforts: ['low', 'high']
  })
})

test('normalizeModelCapabilities drops malformed effort fields and backfills image flags', () => {
  const normalized = normalizeModelCapabilities({
    broken: { reasoningEfforts: [], allowedReasoningEfforts: 'nope', reasoningEffort: 'turbo' },
    declared: { reasoningEfforts: ['medium'] }
  }, ['broken', 'declared'])

  assert.deepEqual(normalized.broken, { imageGeneration: false, imageEditing: false })
  assert.deepEqual(normalized.declared, { imageGeneration: false, imageEditing: false, reasoningEfforts: ['medium'] })
})

test('only the supported model persists a boolean opt-in for persistent reasoning', () => {
  const astra = 'gpt-6.3-astra'
  const older = 'gpt-6.2-astra'
  const models = [astra, older]
  const normalized = normalizeModelCapabilities({ [astra]: { persistentReasoning: true }, [older]: { persistentReasoning: true } }, models)
  assert.equal(normalized[astra].persistentReasoning, true)
  assert.equal(normalized[older].persistentReasoning, undefined)
  assert.equal(normalizeModelCapabilities({ [astra]: { persistentReasoning: 'true' } }, models)[astra].persistentReasoning, undefined)
})
