import test from 'node:test'
import assert from 'node:assert/strict'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { inspectProviderModels, parseClassification } from '../src/renderer/components/settings/provider-model-review.ts'

const Panel = await loadSetupComponent(new URL('../src/renderer/components/settings/ProviderPanel.vue', import.meta.url))
const modelCapabilities = {
  'tts-1': { audioGeneration: false, reasoningEfforts: ['low', 'high'] },
  'gpt-image-1': { imageGeneration: false, imageEditing: false },
  'seedance-2': { videoGeneration: false, audioGeneration: true },
  'ep-custom-id': { languageModel: true },
  'gpt-image-2': { languageModel: true, imageGeneration: true },
  'sora-2': { languageModel: true, videoGeneration: false, visionUnderstanding: true },
  'tts-1-hd': { audioGeneration: false },
  'studio-voice-v3': { languageModel: true },
  'https://private.example.net/api': {}, 'sk-abcde12345': {}
}
const provider = {
  id: 'vendor', name: 'Private vendor', apiKey: 'sk-private', baseUrl: 'https://private.example.net/v1',
  activeModel: 'studio-voice-v3', models: Object.keys(modelCapabilities), modelCapabilities,
  embeddingModels: [{ id: 'tts-1-hd' }]
}
const suggestion = { model: 'studio-voice-v3', suggested: ['audioGeneration'] }
const response = { ok: true, text: JSON.stringify({ suggestions: [suggestion] }) }

async function setup (t, current = provider, props = {}) {
  const fixture = rendererFixture(t)
  let config = {
    providers: [structuredClone(current), { id: 'other', name: 'Other', models: ['chat'], activeModel: 'chat', apiKey: '', baseUrl: '' }],
    enabledProviderIds: ['vendor'], activeProviderId: 'vendor'
  }
  const writes = []
  const api = fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async next => { writes.push(next); config = next },
    saveCostSettings: async () => {}
  }
  const { state, app } = fixture.mount(Panel, props)
  await flush()
  return { state, api, writes, app }
}

test('open the exact failed provider for review without activating or editing it', async t => {
  const { state, writes } = await setup(t, provider, { reviewProviderId: 'other' })
  assert.equal(state.selectedProviderId, 'other')
  assert.equal(state.reviewOpen, true)
  assert.equal(state.editing, false)
  assert.deepEqual(state.enabledProviderIds, ['vendor'])
  assert.equal(writes.length, 0)
})

test('deterministic checks leave dual-use models, vision, embeddings and opaque endpoint IDs alone', () => {
  const check = inspectProviderModels(provider)
  assert.deepEqual(check.fixes.map(row => [row.model, row.suggested]), [
    ['tts-1', ['audioGeneration']], ['gpt-image-1', ['imageGeneration', 'imageEditing']], ['seedance-2', ['videoGeneration']]
  ])
  assert.deepEqual(check.candidates, [{ model: 'studio-voice-v3', uses: ['languageModel'] }])
  const mismatched = inspectProviderModels({ ...provider, videoAdapter: 'ark', audioAdapter: 'ark-agent-plan', models: ['tts-1', 'sora'], modelCapabilities: {} })
  assert.equal(mismatched.videoIssue, true)
  assert.equal(mismatched.audioIssue, true)
})

test('one-click repair creates an editable draft and undo preserves subsequent manual changes', async t => {
  const { state, writes } = await setup(t)
  state.applyModelCorrections(state.reviewChanges)
  assert.equal(state.editing, true)
  assert.equal(state.reviewChanges.length, 0)
  assert.equal(state.editDraft.modelCapabilities['tts-1'].audioGeneration, true)
  assert.equal(state.selectedProvider.modelCapabilities['tts-1'].audioGeneration, false)
  assert.deepEqual(state.editDraft.modelCapabilities['tts-1'].reasoningEfforts, ['low', 'high'])
  state.editDraft.name = 'Unsaved edit'
  state.editDraft.apiKey = 'sk-replaced'
  state.setModelCapability('seedance-2', 'languageModel', true)
  state.undoModelCorrections()
  assert.equal(state.editDraft.modelCapabilities['tts-1'].audioGeneration, false)
  assert.equal(state.editDraft.modelCapabilities['seedance-2'].videoGeneration, true)
  assert.equal(state.editDraft.modelCapabilities['seedance-2'].languageModel, true)
  assert.equal(state.editDraft.name, 'Unsaved edit')
  assert.equal(state.editDraft.apiKey, 'sk-replaced')
  state.applyModelCorrections(state.reviewChanges)
  assert.equal(writes.length, 0)
  await state.saveEdit()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].providers[0].modelCapabilities['tts-1'].audioGeneration, true)
  assert.equal(writes[0].providers[0].name, 'Unsaved edit')
  assert.equal(writes[0].providers[0].apiKey, 'sk-replaced')
  assert.deepEqual(writes[0].enabledProviderIds, ['vendor'])
})

test('AI review sends only whitelisted uses and model names, requires a separate apply, and rejects stale results', async t => {
  const { state, api, writes, app } = await setup(t)
  assert.equal(state.reviewers.some(row => row.providerId === 'other'), false)
  state.startEdit()
  await flush()
  let calls = 0
  api.requestCanvasText = async request => {
    calls++
    assert.equal(request.providerId, 'vendor')
    assert.deepEqual(JSON.parse(request.input), { models: [{ model: 'studio-voice-v3', uses: ['languageModel'] }] })
    assert.doesNotMatch(JSON.stringify(request), /private|sk-|https:|apiKey/i)
    return response
  }
  await flush()
  assert.equal(calls, 0)
  await state.classifyModels()
  assert.equal(calls, 1)
  assert.equal(state.reviewSuggestions.length, 1)
  assert.equal(state.editDraft.modelCapabilities['studio-voice-v3'].languageModel, true)
  const wait = Promise.withResolvers()
  api.requestCanvasText = async () => wait.promise
  const job = state.classifyModels()
  state.setModelCapability('studio-voice-v3', 'imageGeneration', true)
  wait.resolve(response)
  await job
  assert.equal(state.reviewSuggestions.length, 0)
  assert.equal(writes.length, 0)
  state.cancelEdit()
  await flush()
  const last = state.classifyModels()
  app.unmount()
  await last
  assert.equal(state.reviewSuggestions.length, 0)
})

test('malformed or out-of-scope AI changes cannot be applied', () => {
  const { candidates } = inspectProviderModels(provider)
  for (const suggestions of [
    [suggestion, suggestion], [{ ...suggestion, model: 'unrelated' }], [null], false,
    ...[[], ['apiKey'], ['videoReferenceInput'], ['audioGeneration', 'videoGeneration'], ['imageEditing', 'imageEditing']]
      .map(suggested => [{ ...suggestion, suggested }])
  ]) {
    assert.throws(() => parseClassification(JSON.stringify({ suggestions }), candidates))
  }
  const result = parseClassification(JSON.stringify({ suggestions: [{ ...suggestion, baseUrl: 'untrusted' }] }), candidates)
  assert.deepEqual(result, [{ ...suggestion, uses: ['languageModel'] }])
})

test('only selected unresolved uses are reviewed, then individual suggestions can be accepted without another call', async t => {
  const { state, api, writes } = await setup(t)
  state.startEdit()
  state.editDraft.catalogSecretAccessKey = 'private-catalog-value'
  for (const name of ['vendor-synth', 'private-catalog-value', 'custom-chat']) {
    state.newModelName = name
    state.addManualModel()
  }
  state.selectedModelNames = [suggestion.model, 'vendor-synth', 'private-catalog-value']
  await flush()
  let calls = 0
  api.requestCanvasText = async request => {
    calls++
    assert.deepEqual(JSON.parse(request.input).models.map(row => row.model), [suggestion.model, 'vendor-synth'])
    return { ok: true, text: JSON.stringify({ suggestions: [suggestion, { ...suggestion, model: 'vendor-synth' }] }) }
  }
  await state.classifyModels()
  state.applyModelCorrections([state.reviewSuggestions[0]])
  await flush()
  assert.equal(state.reviewSuggestions.length, 1)
  state.applyModelCorrections(state.reviewSuggestions)
  assert.equal(state.editDraft.modelCapabilities['vendor-synth'].audioGeneration, true)
  assert.equal(state.editDraft.modelCapabilities['studio-voice-v3'].audioGeneration, true)
  assert.equal(calls, 1)
  assert.equal(writes.length, 0)
  state.undoModelCorrections()
  assert.equal(state.editDraft.modelCapabilities['vendor-synth'].audioGeneration, false)
  assert.equal(state.editDraft.modelCapabilities['studio-voice-v3'].audioGeneration, true)
})

const ark = {
  ...provider, models: ['chat', 'doubao-seedance-2-0-260128'], modelCapabilities: {}, activeModel: 'chat',
  videoAdapter: 'openai-compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
}
const plan = {
  ...ark, baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', audioAdapter: 'openai-speech',
  models: ['chat', 'seed-tts-2.0']
}

test('protocol checks require both an official URL and a dedicated model family across the affected interface', () => {
  assert.equal(inspectProviderModels(ark).protocol.suggested, 'ark')
  assert.equal(inspectProviderModels(plan).protocol.suggested, 'ark-agent-plan')
  for (const current of [
    { ...ark, videoAdapter: undefined }, { ...plan, audioAdapter: 'ark-agent-plan' },
    { ...ark, baseUrl: 'https://ark.cn-beijing.volces.com.proxy.test/api/v3' },
    { ...plan, baseUrl: plan.baseUrl + '?access=private' },
    { ...ark, models: [...ark.models, 'ep-custom'] }, { ...plan, models: [...plan.models, 'tts-1'] },
    { ...ark, models: ['sora-2'] }, { ...plan, models: ['custom-seed-tts-2.0'] },
    { ...ark, modelCapabilities: { [ark.models[1]]: { languageModel: true, videoGeneration: true } } },
    { ...plan, embeddingModels: [{ id: plan.models[1] }] },
  ]) assert.equal(inspectProviderModels(current).protocol, undefined)
})

test('repair and undo an official video protocol in a draft without changing credentials or overwriting a later adapter selection', async t => {
  const { state, writes } = await setup(t, ark)
  assert.equal(state.reviewFixCount, 1)
  state.applyModelCorrections([], state.modelReview.protocol)
  assert.equal(state.editDraft.videoAdapter, 'ark')
  assert.equal(state.selectedProvider.videoAdapter, ark.videoAdapter)
  assert.equal(state.reviewFixCount, 0)
  state.undoModelCorrections()
  assert.equal(state.editDraft.videoAdapter, 'openai-compatible')
  state.applyModelCorrections([], state.modelReview.protocol)
  state.editDraft.videoAdapter = 'new-api'
  state.undoModelCorrections()
  assert.equal(state.editDraft.videoAdapter, 'new-api')
  const stale = state.modelReview.protocol
  state.editDraft.baseUrl = 'https://proxy.example.net/v1'
  state.applyModelCorrections([], stale)
  assert.equal(state.editDraft.videoAdapter, 'new-api')
  assert.equal(state.editDraft.apiKey, ark.apiKey)
  assert.equal(writes.length, 0)
})

test('a single draft action and undo cover voice protocol and model uses together, persisting only on save', async t => {
  const { state, writes } = await setup(t, {
    ...plan, models: [...plan.models, 'gpt-image-1'], modelCapabilities: { 'gpt-image-1': modelCapabilities['gpt-image-1'] }
  })
  assert.equal(state.reviewFixCount, 2)
  state.applyModelCorrections(state.reviewChanges, state.modelReview.protocol)
  assert.equal(state.editDraft.audioAdapter, 'ark-agent-plan')
  assert.equal(state.editDraft.modelCapabilities['gpt-image-1'].imageGeneration, true)
  state.undoModelCorrections()
  assert.equal(state.editDraft.audioAdapter, 'openai-speech')
  assert.equal(state.editDraft.modelCapabilities['gpt-image-1'].imageGeneration, false)
  state.applyModelCorrections(state.reviewChanges, state.modelReview.protocol)
  assert.equal(writes.length, 0)
  await state.saveEdit()
  const saved = writes[0].providers[0]
  assert.equal(saved.audioAdapter, 'ark-agent-plan')
  assert.equal(saved.videoAdapter, plan.videoAdapter)
  assert.equal(saved.baseUrl, plan.baseUrl)
  assert.equal(saved.apiKey, plan.apiKey)
  assert.equal(saved.activeModel, 'chat')
})
