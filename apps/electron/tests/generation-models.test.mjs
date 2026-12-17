import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { GENERATION_CAPABILITIES, generationModels, isArkAgentPlanBaseUrl, languageModels, hasGenerationCapability, isGenerationModel, isLanguageModel, supportsVideoReferenceInput } from '../src/shared/generation-models.ts'
import { normalizeModelCapabilities } from '../src/main/settings/model-capabilities.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'

test('deleting the last provider cannot bring it back through legacy migration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-provider-delete-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  const legacy = { apiKey: 'fixture', baseUrl: 'https://example.test/v1', model: 'gpt-image-1' }
  store.saveAISettings(legacy)
  assert.equal(store.getProviders().providers[0].modelCapabilities[legacy.model].imageGeneration, true)
  const empty = { providers: [], activeProviderId: '', enabledProviderIds: [] }
  store.saveProviders(empty)
  assert.deepEqual(new SettingsStore(directory).getProviders(), empty)
  assert.equal(store.getAISettings().apiKey, '')
})

test('generation capabilities and optional chat support survive provider settings normalization', () => {
  const models = ['chat', 'paint', 'voice-alias', 'tts-1', 'motion', 'hybrid']
  const modelCapabilities = normalizeModelCapabilities({
    paint: { imageEditing: true }, 'voice-alias': { audioGeneration: true }, 'tts-1': { audioGeneration: false, languageModel: false },
    motion: { videoGeneration: true }, hybrid: { imageGeneration: true, languageModel: true }
  }, models)
  const provider = { id: 'vendor', name: 'Vendor', models, modelCapabilities, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }
  assert.deepEqual(languageModels(provider), ['chat', 'hybrid'])
  assert.deepEqual(generationModels([provider], 'audioGeneration').map(item => item.model), ['voice-alias'])
  assert.deepEqual(generationModels([provider], 'videoGeneration').map(item => item.model), ['motion'])
  assert.deepEqual(generationModels([{ ...provider, baseUrl: 'https://example.net/v1' }], 'videoGeneration'), [])
  assert.equal(hasGenerationCapability('tts-1', 'audioGeneration'), true)
  assert.equal(hasGenerationCapability('seed-tts-2.0', 'audioGeneration'), true)
  assert.equal(hasGenerationCapability('ep-001234', 'videoGeneration'), true)
  assert.equal(hasGenerationCapability('ep-001234', 'videoGeneration', { imageGeneration: true }), false)
  assert.equal(hasGenerationCapability('ep-001234', 'videoGeneration', { languageModel: true, videoGeneration: true }), true)
  assert.equal(hasGenerationCapability('paint', 'imageGeneration', modelCapabilities.paint), false)
})

test('equal model IDs remain independently selectable across providers', () => {
  const providers = ['first', 'second'].map(id => ({ id, name: id, models: ['tts-1'] }))
  assert.deepEqual(generationModels(providers, 'audioGeneration').map(item => item.value), ['first::tts-1', 'second::tts-1'])
})

test('Ark Agent Plan TTS is selectable only with a Plan endpoint and retains its protocol', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-agent-plan-tts-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const base = {
    id: 'ark-plan', name: 'Ark Agent Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiKey: 'plan-key', models: ['seed-tts-2.0'], activeModel: '', audioAdapter: 'ark-agent-plan',
    modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true } }
  }
  assert.equal(isArkAgentPlanBaseUrl(base.baseUrl), true)
  assert.equal(isArkAgentPlanBaseUrl('https://ark.cn-beijing.volces.com/api/v3'), false)
  assert.deepEqual(generationModels([base], 'audioGeneration').map(({ value, audioAdapter }) => [value, audioAdapter]), [
    ['ark-plan::seed-tts-2.0', 'ark-agent-plan']
  ])
  assert.deepEqual(generationModels([{ ...base, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }], 'audioGeneration'), [])

  const store = new SettingsStore(directory)
  store.saveProviders({ providers: [base], activeProviderId: base.id, enabledProviderIds: [base.id] })
  assert.equal(store.getProviders().providers[0].audioAdapter, 'ark-agent-plan')
})

test('generation protocols persist and legacy providers retain their previous runtime defaults', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-generation-protocols-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const base = { name: 'Vendor', apiKey: '', models: ['ep-video', 'tts-1', 'chat'], activeModel: 'chat' }
  new SettingsStore(directory).saveProviders({
    providers: [
      { ...base, id: 'ark', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
      { ...base, id: 'gateway', baseUrl: 'https://gateway.example/v1', apiProtocol: 'anthropic', videoAdapter: 'new-api', audioAdapter: 'new-api',
        modelCapabilities: { 'ep-video': { videoReferenceInput: true, videoAdapter: 'openai-compatible' }, 'tts-1': { audioAdapter: 'openai-speech' }, chat: { audioAdapter: 'invalid', videoAdapter: 'invalid' } } },
      { ...base, id: 'legacy', baseUrl: 'https://legacy.example/v1', audioAdapter: 'openai-compatible' },
      { ...base, id: 'openai-video', baseUrl: 'https://video.example/v1', videoAdapter: 'openai-compatible' }
    ], activeProviderId: 'ark', enabledProviderIds: ['ark', 'gateway', 'legacy', 'openai-video']
  })
  const reloaded = new SettingsStore(directory)
  const exported = JSON.parse(JSON.stringify(reloaded.exportPortableConfig()))
  for (const { providers } of [reloaded.getProviders(), exported.providers, reloaded.importPortableConfig(exported).providers]) {
    const gateway = providers.find(provider => provider.id === 'gateway')
    assert.equal(gateway.apiProtocol, 'anthropic')
    assert.equal(gateway.videoAdapter, 'new-api')
    assert.equal(gateway.audioAdapter, 'new-api')
    assert.equal(gateway.modelCapabilities.chat.audioAdapter, undefined)
    assert.equal(gateway.modelCapabilities.chat.videoAdapter, undefined)
    assert.equal(generationModels([gateway], 'audioGeneration')[0].audioAdapter, 'openai-speech')
    assert.equal(providers.find(provider => provider.id === 'legacy').audioAdapter, 'openai-speech')
    assert.deepEqual(generationModels(providers, 'videoGeneration').map(({ providerId, videoAdapter, videoReferenceInput }) =>
      [providerId, videoAdapter, videoReferenceInput]), [
      ['ark', 'ark', false], ['gateway', 'openai-compatible', false], ['openai-video', 'openai-compatible', false]
    ])
    assert.ok(generationModels(providers, 'audioGeneration').some(({ providerId }) => providerId === 'gateway'))
  }
})

test('video reference input is opt-in per provider and model, not inferred from a model name', () => {
  const seedance = 'doubao-seedance-2-0-260128'
  const endpoint = 'ep-000123'
  assert.equal(supportsVideoReferenceInput(seedance), false)
  assert.equal(supportsVideoReferenceInput(seedance, { videoGeneration: true }), false)
  assert.equal(supportsVideoReferenceInput(seedance, { videoReferenceInput: false }), false)
  assert.equal(supportsVideoReferenceInput(endpoint, { videoReferenceInput: true }), true)

  const providers = [
    {
      id: 'first', name: 'First', models: [seedance, endpoint, 'paint', 'chat'],
      modelCapabilities: {
        [endpoint]: { videoReferenceInput: true },
        paint: { imageGeneration: true, videoGeneration: false, videoReferenceInput: true },
        chat: { videoReferenceInput: true }
      }
    },
    { id: 'second', name: 'Second', models: [endpoint], modelCapabilities: { [endpoint]: { videoReferenceInput: false } } }
  ]
  assert.deepEqual(generationModels(providers, 'videoGeneration').map(({ value, videoReferenceInput }) => [value, videoReferenceInput]), [
    [`first::${seedance}`, false], [`first::${endpoint}`, true], [`second::${endpoint}`, false]
  ])
  assert.equal(Object.hasOwn(generationModels(providers, 'imageGeneration')[0], 'videoReferenceInput'), false)
  assert.deepEqual(languageModels(providers[0]), ['chat'])
})

test('video reference input settings preserve booleans and drop invalid or absent values on disk and in portable config', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-video-reference-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  store.saveProviders({
    providers: [{
      id: 'vendor', name: 'Vendor', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: '',
      models: ['ep-enabled', 'ep-disabled', 'ep-invalid', 'ep-legacy'], activeModel: '',
      modelCapabilities: {
        'ep-enabled': { videoReferenceInput: true },
        'ep-disabled': { videoReferenceInput: false },
        'ep-invalid': { videoReferenceInput: 'true' }
      }
    }],
    activeProviderId: 'vendor',
    enabledProviderIds: ['vendor']
  })

  const reloaded = new SettingsStore(directory)
  const exported = JSON.parse(JSON.stringify(reloaded.exportPortableConfig()))
  for (const config of [reloaded.getProviders(), exported.providers, reloaded.importPortableConfig(exported).providers]) {
    const { modelCapabilities } = config.providers[0]
    assert.equal(modelCapabilities['ep-enabled'].videoReferenceInput, true)
    assert.equal(modelCapabilities['ep-disabled'].videoReferenceInput, false)
    assert.equal(Object.hasOwn(modelCapabilities['ep-invalid'], 'videoReferenceInput'), false)
    assert.equal(Object.hasOwn(modelCapabilities['ep-legacy'], 'videoReferenceInput'), false)
  }
})

test('vision understanding accepts only explicit booleans and does not affect model classification', () => {
  const models = ['vision', 'vision-only', 'hybrid', 'disabled', 'invalid', 'legacy']
  const modelCapabilities = normalizeModelCapabilities({
    vision: { visionUnderstanding: true },
    'vision-only': { visionUnderstanding: true, languageModel: false },
    hybrid: { visionUnderstanding: true, imageGeneration: true },
    disabled: { visionUnderstanding: false },
    invalid: { visionUnderstanding: 'true' }
  }, models)
  assert.equal(modelCapabilities.vision.visionUnderstanding, true)
  assert.equal(modelCapabilities.disabled.visionUnderstanding, false)
  assert.equal(Object.hasOwn(modelCapabilities.invalid, 'visionUnderstanding'), false)
  assert.equal(Object.hasOwn(modelCapabilities.legacy, 'visionUnderstanding'), false)
  assert.equal(isLanguageModel('vision', modelCapabilities.vision), true)
  assert.equal(isLanguageModel('vision-only', modelCapabilities['vision-only']), false)
  assert.equal(isLanguageModel('hybrid', modelCapabilities.hybrid), false)
  assert.equal(isGenerationModel('vision', modelCapabilities.vision), false)
  assert.equal(isGenerationModel('vision-only', modelCapabilities['vision-only']), false)

  const provider = { id: 'vendor', name: 'Vendor', models, modelCapabilities }
  for (const capability of GENERATION_CAPABILITIES) {
    assert.deepEqual(generationModels([provider], capability).map(item => item.model), capability === 'imageGeneration' ? ['hybrid'] : [])
  }
})

test('saved providers retain vision flags on disk and in portable config exports', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-vision-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  store.saveProviders({
    providers: [{
      id: 'vendor', name: 'Vendor', baseUrl: 'https://example.net/v1', apiKey: '',
      models: ['vision', 'disabled', 'legacy'], activeModel: 'vision',
      modelCapabilities: { vision: { visionUnderstanding: true }, disabled: { visionUnderstanding: false } }
    }],
    activeProviderId: 'vendor',
    enabledProviderIds: ['vendor']
  })

  const reloaded = new SettingsStore(directory)
  const saved = reloaded.getProviders()
  const exported = JSON.parse(JSON.stringify(reloaded.exportPortableConfig()))
  const restored = reloaded.importPortableConfig(exported)
  for (const config of [saved, exported.providers, restored.providers]) {
    const provider = config.providers[0]
    assert.equal(provider.activeModel, 'vision')
    assert.equal(provider.modelCapabilities.vision.visionUnderstanding, true)
    assert.equal(provider.modelCapabilities.disabled.visionUnderstanding, false)
    assert.equal(Object.hasOwn(provider.modelCapabilities.legacy, 'visionUnderstanding'), false)
  }
})

test('calibration survives a restart, respects manual context edits and resets after credential rotation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-calibrated-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  const facts = { contextWindow: 8192, contextSource: 'rejection',
    pricingSource: 'catalog', pricing: { inputPerMillion: 0, outputPerMillion: 4 } }
  const provider = { id: 'a', name: 'vendor', baseUrl: 'https://vendor.test/v1', apiKey: 'key', activeModel: 'one',
    models: ['one', 'two'], modelContextWindows: { one: 8192, two: 16384 },
    modelCalibrations: { one: { ...facts, message: 'discard' }, two: facts, deleted: facts } }
  store.saveProviders({ providers: [provider], activeProviderId: 'a', enabledProviderIds: ['a'] })
  const config = new SettingsStore(directory).getProviders()
  assert.deepEqual(config.providers[0].modelCalibrations, { one: facts, two: { pricingSource: 'catalog', pricing: facts.pricing } })
  config.providers[0].apiKey = 'second'
  store.saveProviders(config)
  const reset = new SettingsStore(directory).getProviders().providers[0]
  assert.equal(reset.modelCalibrations, undefined)
  assert.deepEqual(reset.modelContextWindows, { one: 100000, two: 16384 })
})
