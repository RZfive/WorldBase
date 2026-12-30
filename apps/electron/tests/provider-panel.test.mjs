import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createI18n } from 'vue-i18n'
import './register-ts-hooks.mjs'
import { messages } from '../src/locales/index.ts'
import { getRecommendedProviderTemplate } from '../src/shared/provider-templates.ts'
import { generationModels } from '../src/shared/generation-models.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

// Settings > Providers, "choose models from provider". The picker's trigger
// badge used to show only the selected count, so a freshly fetched catalog
// always read as "0" until the user picked something. The badge now reads
// selected/available and the hint below counts both.

const MultiSelectDropdown = await loadSetupComponent(new URL('../src/renderer/components/settings/MultiSelectDropdown.vue', import.meta.url))
const ProviderPanel = await loadSetupComponent(new URL('../src/renderer/components/settings/ProviderPanel.vue', import.meta.url))

const zh = messages['zh-CN'].settings.provider

function i18n () {
  return createI18n({ legacy: false, locale: 'zh-CN', messages })
}

test('the multi-select badge counts available options, not only selected ones', t => {
  const fixture = rendererFixture(t)
  const options = ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash'].map(value => ({ value, label: value }))

  const empty = fixture.mount(MultiSelectDropdown, { modelValue: [], options, label: 'Models' }, [i18n()])
  assert.equal(empty.state.countText, '0/3')
  assert.equal(empty.state.countTitle, '已选 0 项，共 3 项可选')

  const picked = fixture.mount(MultiSelectDropdown, { modelValue: ['deepseek-flash', 'deepseek-v4-pro'], options, label: 'Models' }, [i18n()])
  assert.equal(picked.state.countText, '2/3')

  const none = fixture.mount(MultiSelectDropdown, { modelValue: [], options: [], label: 'Models' }, [i18n()])
  assert.equal(none.state.countText, '0/0')
})

test('fetched provider models are offered and counted before any is selected', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const catalog = ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro']
  const fetches = []
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    fetchProviderModels: async input => { fetches.push(input); return { models: catalog } },
    detectProviderProtocol: async () => { throw new Error('an explicit protocol must not be probed') }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()

  const template = getRecommendedProviderTemplate()
  state.useTemplate(template)
  await flush()
  assert.equal(state.editing, true)
  assert.deepEqual(state.editDraft.models, ['deepseek-flash', 'deepseek-v4-pro'])
  assert.equal(state.editDraft.activeModel, 'deepseek-flash')
  assert.equal(state.remoteModelOptions.length, 0, 'nothing is fetched without a key')
  assert.equal(state.remoteModelsPlaceholder, zh.remoteModelsPlaceholder)

  // Pasting a key schedules the debounced catalog fetch.
  state.editDraft.apiKey = 'sk-' + 'a'.repeat(32)
  await flush()
  t.mock.timers.tick(700)
  await flush()
  await flush()

  assert.equal(fetches.length, 1)
  assert.equal(fetches[0].baseUrl, template.baseUrl)
  assert.equal(fetches[0].apiProtocol, 'openai-chat')
  assert.equal(state.remoteModelsLoading, false)
  assert.equal(state.remoteModelsError, '')
  assert.equal(state.remoteModels.length, 4)
  assert.deepEqual(
    state.remoteModelOptions.map(option => option.value),
    ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'],
    'models the template already configured are not offered twice'
  )
  assert.equal(state.selectedRemoteModels.length, 0)
  assert.equal(state.remoteModelsPlaceholder, zh.remoteModelsPlaceholder)

  // Adding everything that was offered leaves an honest "all added" state.
  state.selectedRemoteModels = state.remoteModelOptions.map(option => option.value)
  await flush()
  state.addSelectedRemoteModels()
  await flush()
  assert.equal(state.editDraft.models.length, 4)
  assert.equal(state.remoteModelOptions.length, 0)
  assert.equal(state.remoteModelsPlaceholder, zh.remoteModelsAllAdded)
  assert.equal(state.statusMsg, '已添加 2 个远端模型')
})

test('Ark Agent Plan passes separate catalog credentials and edition', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const fetches = []
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    fetchProviderModels: async input => {
      fetches.push(input)
      return { models: ['glm-5.3'] }
    },
    detectProviderProtocol: async () => { throw new Error('an explicit protocol must not be probed') }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.useTemplate(getRecommendedProviderTemplate())
  state.editDraft.baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3'
  state.editDraft.apiKey = 'inference-api-key'
  state.editDraft.apiProtocol = 'openai-responses'
  state.editDraft.catalogAccessKeyId = 'catalog-access-key-id'
  state.editDraft.catalogSecretAccessKey = 'catalog-secret-access-key'
  state.editDraft.catalogEdition = 'enterprise'
  await flush()

  await state.fetchRemoteModels()
  await flush()

  assert.equal(state.isArkAgentPlanProvider, true)
  assert.equal(state.canFetchRemoteModels, true)
  assert.equal(fetches.length, 1)
  assert.equal(fetches[0].apiKey, 'inference-api-key')
  assert.equal(fetches[0].catalogAccessKeyId, 'catalog-access-key-id')
  assert.equal(fetches[0].catalogSecretAccessKey, 'catalog-secret-access-key')
  assert.equal(fetches[0].catalogEdition, 'enterprise')
  assert.deepEqual(state.remoteModels, ['glm-5.3'])
})

test('Ark catalog authentication errors explain the required credentials and keep configured models assignable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    fetchProviderModels: async () => {
      throw new Error('Provider model request failed (401): Required authenticated query context is missing.')
    }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.useTemplate(getRecommendedProviderTemplate())
  state.editDraft.baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3'
  state.editDraft.apiKey = 'inference-api-key'
  await flush()
  await state.fetchRemoteModels()

  assert.equal(state.remoteModelsError, zh.catalogAuthRequired)
  assert.deepEqual(state.remoteModels, [])
  assert.equal(state.remoteModelsPlaceholder, zh.remoteModelsPlaceholder)
  assert.deepEqual(state.remoteModelOptions, [])
  const model = state.modelRows[0].model
  state.setModelCapability(model, 'videoGeneration', true)
  assert.deepEqual(state.modelRows[0].usages, ['languageModel', 'videoGeneration'])
})

test('adding a generation model keeps it out of the default language model picker', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.useTemplate(getRecommendedProviderTemplate())
  const previous = state.editDraft.activeModel
  state.newModelName = 'vendor-narration'
  state.newModelUsage = 'audioGeneration'
  state.addManualModel()
  assert.deepEqual(state.modelRows.at(-1).usages, ['audioGeneration'])
  assert.equal(state.languageOptions.includes('vendor-narration'), false)
  assert.equal(state.editDraft.activeModel, previous)
  assert.equal(state.editDraft.modelCapabilities['vendor-narration'].audioGeneration, true)
  state.setModelCapability('vendor-narration', 'visionUnderstanding', true)
  assert.equal(state.languageOptions.includes('vendor-narration'), false)
  assert.equal(state.editDraft.activeModel, previous)
  state.setModelCapability('vendor-narration', 'languageModel', true)
  assert.equal(state.languageOptions.includes('vendor-narration'), true)
  assert.equal(state.editDraft.modelCapabilities['vendor-narration'].visionUnderstanding, true)
})

test('overview and editor use a single list with one row per model and combined capability tags', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({
      providers: [{
        id: 'vendor', name: 'Vendor', baseUrl: 'https://example.net/v1', apiKey: '',
        models: ['chat', 'image-model', 'image-editor', 'dual-use', 'video-model', 'tts-1'], activeModel: 'chat',
        embeddingModels: [{ id: 'embed', dimensions: 1536, distance: 'dot' }],
        videoAdapter: 'new-api',
        modelCapabilities: {
          'image-model': { imageGeneration: true },
          'image-editor': { imageEditing: true },
          'dual-use': { imageGeneration: true, languageModel: true },
          'video-model': { videoGeneration: true }
        }
      }],
      activeProviderId: 'vendor',
      enabledProviderIds: ['vendor']
    }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null })
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()

  const names = ['chat', 'image-model', 'image-editor', 'dual-use', 'video-model', 'tts-1', 'embed']
  assert.deepEqual(state.overviewModels.map(model => model.name), names)
  assert.deepEqual(state.overviewModels.filter(model => model.isDefault).map(model => model.name), ['chat'])
  assert.deepEqual(state.overviewModels.at(-1).fields.map(field => field.value), ['1,536', 'dot'])
  assert.equal(state.videoAdapter, 'new-api')
  assert.ok(state.overviewModels.find(model => model.name === 'image-editor').tags.includes(zh.imageEditing))
  assert.deepEqual(state.overviewModels.find(model => model.name === 'dual-use').tags, ['对话', zh.imageGeneration])
  assert.deepEqual(state.overviewModels.find(model => Object.is(model.name, 'video-model')).tags, ['视频生成', '视频接入方式：New API'])

  state.startEdit()
  assert.deepEqual(state.languageOptions, ['chat', 'dual-use'])
  assert.deepEqual(state.modelNames, names)
  assert.deepEqual(state.modelRows.map(row => row.usages), [
    ['languageModel'], ['imageGeneration'], ['imageEditing'], ['languageModel', 'imageGeneration'],
    ['videoGeneration'], ['audioGeneration'], ['embedding']
  ])
  state.toggleAllModels()
  assert.deepEqual(state.selectedModelNames, names)
  assert.deepEqual(state.selectedChatModels, ['chat', 'dual-use'])
  state.batchEffortSelection = ['low']
  state.applyBatchAllowedEfforts()
  assert.deepEqual(state.editDraft.modelCapabilities.chat.allowedReasoningEfforts, ['low'])
  assert.equal(state.editDraft.modelCapabilities['video-model'].allowedReasoningEfforts, undefined)
  state.removeSelectedModels()
  assert.deepEqual(state.modelNames, [])
  assert.equal(state.editDraft.activeModel, '')
})

test('model details expand independently, keep values when collapsed and stay scoped to the selected provider', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({
      providers: ['first', 'second'].map(id => ({
        id, name: id, baseUrl: 'https://example.net/v1', apiKey: '',
        models: ['chat', 'gpt-image-1', 'sora-2'], activeModel: 'chat',
        embeddingModels: [{ id: 'embed' }]
      })),
      activeProviderId: 'first', enabledProviderIds: ['first']
    }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null })
  }
  const language = i18n()
  const { state } = fixture.mount(ProviderPanel, {}, [language])
  await flush()
  assert.equal(state.expandedModels.size, 0)
  assert.equal(state.overviewModels.find(model => model.name === 'sora-2').detailsHint, '')
  assert.match(state.overviewModels[0].detailsHint, /上下文.*价格/)
  state.toggleModelDetails('chat')
  state.toggleModelDetails('embed')
  state.startEdit()
  assert.deepEqual([...state.expandedModels], ['chat', 'embed'])
  language.global.locale.value = 'en-US'
  assert.match(state.modelRows[0].detailsHint, /Context and pricing/)
  assert.ok(state.modelRows.at(-1).detailsHint.includes(messages['en-US'].settings.provider.embeddingTestButton))
  state.handleCtxInput('chat', { target: { value: '128' } })
  state.handlePricingInput('chat', 'inputPerMillion', { target: { value: '1.2' } })
  state.updateModelAllowedEfforts('chat', ['high'])
  state.toggleModelDetails('chat')
  assert.deepEqual([...state.expandedModels], ['embed'])
  state.toggleModelDetails('chat')
  assert.equal(state.getCtxInK(state.editDraft, 'chat'), 128)
  assert.equal(state.getPricing(state.editDraft, 'chat').inputPerMillion, 1.2)
  assert.deepEqual(state.editDraft.modelCapabilities.chat.allowedReasoningEfforts, ['high'])
  state.startRenameModel(state.modelNames.indexOf('embed'))
  state.renamingModelName = 'renamed'
  state.confirmRenameModel(state.renamingModelIndex)
  assert.ok(state.expandedModels.has('renamed'))
  state.removeModel('renamed')
  assert.deepEqual([...state.expandedModels], ['chat'])
  state.cancelEdit()
  state.selectProvider('second')
  assert.equal(state.expandedModels.size, 0)
})

test('leaving a provider editor asks only about unsaved input and protects a draft from template navigation', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({
      providers: [{ id: 'first', name: 'First', baseUrl: 'https://example.net/v1', apiKey: '', models: ['chat'], activeModel: 'chat' }],
      activeProviderId: 'first', enabledProviderIds: ['first']
    }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: 10 })
  }
  const confirm = fixture.window.confirm = t.mock.fn(() => false)
  const { state, props } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startEdit()
  state.toggleModelDetails('chat')
  state.toggleAllModels()
  state.editDraft.detectedApiProtocol = 'openai-chat'
  assert.equal(state.canLeave(), true)
  assert.equal(confirm.mock.callCount(), 0)
  state.editBudgetLimit = 12
  assert.equal(state.canLeave(), false)
  state.editBudgetLimit = 10
  assert.equal(state.canLeave(), true)
  state.handleCtxInput('chat', { target: { value: '256' } })
  state.toggleModelDetails('chat')
  assert.equal(state.canLeave(), false)
  props.useTemplate = getRecommendedProviderTemplate().id
  await flush()
  assert.equal(state.editDraft.id, 'first')
  assert.equal(state.getCtxInK(state.editDraft, 'chat'), 256)
  state.cancelEdit()
  state.startAdd()
  assert.equal(state.canLeave(), true)
  state.newModelName = 'unfinished'
  assert.equal(state.canLeave(), false)
  fixture.window.confirm = () => true
  assert.equal(state.canLeave(), true)
})

test('Ark Agent Plan is available as a separate speech API protocol', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null })
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, {
    name: 'Ark Agent Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiKey: 'plan-key', apiProtocol: 'anthropic', audioAdapter: 'ark-agent-plan'
  })
  state.newModelName = 'seed-tts-2.0'
  state.addManualModel()
  await flush()

  assert.equal(state.audioAdapter, 'ark-agent-plan')
  assert.equal(state.audioAdapterLabels['ark-agent-plan'], '火山方舟 Agent Plan TTS')
})

test('one catalog import infers mixed uses, keeps chat defaults clean and saves a usable video adapter', async t => {
  const fixture = rendererFixture(t)
  const models = ['gpt-image-1', 'sora-2', 'chat', 'tts-1', 'text-embedding-3-small']
  let config = { providers: [], activeProviderId: '', enabledProviderIds: [] }
  const probes = []
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {},
    fetchProviderModels: async () => ({ models }),
    detectProviderProtocol: async input => { probes.push(input.model); return { protocol: 'openai-chat' } }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, { name: 'Vendor', baseUrl: 'https://example.net/v1', apiKey: 'placeholder-key' })
  await flush()
  await state.fetchRemoteModels()
  await flush()
  assert.deepEqual(probes, ['chat'])
  assert.equal(state.remoteModelOptions[1].description, '视频生成')
  state.selectedRemoteModels = models
  state.addSelectedRemoteModels()
  assert.deepEqual(state.modelRows.map(row => row.usages), [
    ['imageGeneration', 'imageEditing'], ['videoGeneration'], ['languageModel'], ['audioGeneration'], ['embedding']
  ])
  assert.deepEqual(state.languageOptions, ['chat'])
  assert.equal(state.editDraft.activeModel, 'chat')
  assert.deepEqual(state.remoteModelOptions, [])
  await state.saveEdit()
  assert.equal(config.providers[0].videoAdapter, 'openai-compatible')
  assert.deepEqual(config.providers[0].embeddingModels, [{ id: 'text-embedding-3-small' }])
  await state.loadSettings()
  assert.deepEqual(state.modelNames, models)
  assert.deepEqual(state.languageOptions, ['chat'])
})

test('media connection methods can be saved before models are assigned and used after reopening', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  let config = { providers: [], activeProviderId: '', enabledProviderIds: [] }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, {
    name: 'Gateway', baseUrl: 'https://example.net/v1', apiProtocol: 'anthropic',
    videoAdapter: 'new-api', audioAdapter: 'openai-speech'
  })
  state.newModelName = 'chat'
  state.addManualModel()
  assert.equal(state.hasVideoModels, false)
  assert.equal(state.hasAudioModels, false)
  await state.saveEdit()
  await state.loadSettings()
  state.startEdit()
  assert.equal(state.editDraft.videoAdapter, 'new-api')
  assert.equal(state.editDraft.audioAdapter, 'openai-speech')
  for (const [model, usage] of [['vendor-motion', 'videoGeneration'], ['vendor-narration', 'audioGeneration']]) {
    state.newModelName = model
    state.newModelUsage = usage
    state.addManualModel()
  }
  await state.saveEdit()
  await state.loadSettings()
  assert.equal(state.hasVideoModels, true)
  assert.equal(state.hasAudioModels, true)
  assert.equal(state.selectedProvider.apiProtocol, 'anthropic')
  assert.deepEqual(generationModels(config.providers, 'videoGeneration').map(({ model, videoAdapter }) => [model, videoAdapter]), [['vendor-motion', 'new-api']])
  assert.deepEqual(generationModels(config.providers, 'audioGeneration').map(({ model, audioAdapter }) => [model, audioAdapter]), [['vendor-narration', 'openai-speech']])
})

test('model rows save independent overrides and can return to the provider default', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const view = rendererFixture(t)
  const provider = {
    id: 'gateway', name: 'Gateway', baseUrl: 'https://api.example.test/v1', apiKey: '', activeModel: '',
    models: ['sora-2', 'sora-2-pro', 'tts-1', 'tts-1-hd'], videoAdapter: 'openai-compatible', audioAdapter: 'openai-speech',
    modelCapabilities: { 'sora-2-pro': { videoGeneration: true } }
  }
  let config = { providers: [provider], activeProviderId: '', enabledProviderIds: ['gateway'] }
  view.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = view.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startEdit()
  state.setModelMediaAdapter('sora-2', 'video', 'new-api')
  state.setModelMediaAdapter('tts-1', 'audio', 'new-api')
  await state.saveEdit()
  await state.loadSettings()
  assert.deepEqual(generationModels(config.providers, 'videoGeneration').map(row => row.videoAdapter), ['new-api', 'openai-compatible'])
  assert.deepEqual(generationModels(config.providers, 'audioGeneration').map(row => row.audioAdapter), ['new-api', 'openai-speech'])
  state.startEdit()
  assert.equal(state.modelRows.find(row => Object.is(row.model, 'sora-2')).videoOverride, 'new-api')
  state.setModelMediaAdapter('sora-2', 'video', '')
  state.setModelMediaAdapter('tts-1', 'audio', '')
  await state.saveEdit()
  assert.deepEqual(generationModels(config.providers, 'videoGeneration').map(row => row.videoAdapter), ['openai-compatible', 'openai-compatible'])
  assert.deepEqual(generationModels(config.providers, 'audioGeneration').map(row => row.audioAdapter), ['openai-speech', 'openai-speech'])
})

test('one model can be assigned multiple uses and retain protocols and budget after reopening', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const model = 'provider-model'
  let catalogRequests = 0
  let config = { providers: [], activeProviderId: '', enabledProviderIds: [] }
  let cost = { modelPricing: [], budgetLimit: 12 }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => cost,
    saveProviders: async updated => { config = updated },
    saveCostSettings: async updated => { cost = updated },
    fetchProviderModels: async () => {
      catalogRequests += 1
      return { models: [model], modelMetadata: { [model]: { supportedReasoningEfforts: [], maxOutputTokens: 32768 } } }
    }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, {
    name: 'Gateway', baseUrl: 'https://gateway.example/v1', apiKey: 'fixture-key', apiProtocol: 'openai-responses',
    videoAdapter: 'new-api', audioAdapter: 'openai-speech'
  })
  assert.equal(state.editBudgetLimit, '12')
  state.editBudgetLimit = '25.50'
  await flush()
  await state.fetchRemoteModels()
  assert.deepEqual(state.remoteModelOptions.map(option => option.value), [model])
  state.selectedRemoteModels = [model]
  state.addSelectedRemoteModels()
  for (const usage of ['videoGeneration', 'embedding', 'audioGeneration', 'imageGeneration']) {
    state.setModelCapability(model, usage, true)
    assert.deepEqual(state.remoteModelOptions, [])
  }
  assert.equal(catalogRequests, 1)
  assert.deepEqual(state.editDraft.models, [model])
  assert.deepEqual(state.languageOptions, [model])
  assert.equal(state.modelRows.length, 1)
  assert.deepEqual(state.modelRows[0].usages, ['languageModel', 'imageGeneration', 'videoGeneration', 'audioGeneration', 'embedding'])
  state.setModelCapability(model, 'languageModel', false)
  assert.deepEqual(state.languageOptions, [])
  assert.equal(state.modelRows[0].usages.includes('imageGeneration'), true)
  state.setModelCapability(model, 'languageModel', true)
  state.setModelCapability(model, 'audioGeneration', false)
  assert.equal(state.hasAudioModels, false)
  assert.equal(state.hasVideoModels, true)
  assert.deepEqual(state.languageOptions, [model])
  await state.saveEdit()
  assert.equal(cost.budgetLimit, 25.5)
  await state.loadSettings()
  state.startEdit()
  assert.deepEqual(state.editDraft.modelCalibrations[model], { maxOutputTokens: 32768 })
  assert.equal(state.editDraft.apiProtocol, 'openai-responses')
  assert.equal(state.editDraft.videoAdapter, 'new-api')
  assert.equal(state.editDraft.audioAdapter, 'openai-speech')
  assert.equal(state.modelRows.length, 1)
  assert.equal(state.modelRows[0].embedding.id, model)
  assert.equal(state.modelRows[0].usages.includes('imageGeneration'), true)
  state.setModelCapability(model, 'imageGeneration', false)
  assert.deepEqual(state.modelRows[0].usages, ['languageModel', 'videoGeneration', 'embedding'])
  assert.deepEqual(state.languageOptions, [model])
  state.startRenameModel(0)
  state.renamingModelName = 'renamed'
  state.confirmRenameModel(0)
  assert.deepEqual(state.modelNames, ['renamed'])
  assert.equal(state.modelRows[0].embedding.id, 'renamed')
  state.removeModel('renamed')
  assert.deepEqual(state.modelNames, [])
  state.editBudgetLimit = '30'
  state.cancelEdit()
  assert.equal(cost.budgetLimit, 25.5)
})

test('saves providers whose only declared models are embeddings', async t => {
  const fixture = rendererFixture(t)
  let config = { providers: [], activeProviderId: '', enabledProviderIds: [] }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, { name: 'Embeddings', baseUrl: 'https://embedding.example/v1' })
  state.newModelName = 'text-embedding-3-small'
  state.addManualModel()
  assert.deepEqual(state.modelRows[0].usages, ['embedding'])
  state.setModelCapability('text-embedding-3-small', 'languageModel', true)
  assert.deepEqual(state.languageOptions, ['text-embedding-3-small'])
  state.setModelCapability('text-embedding-3-small', 'languageModel', false)
  state.handleEmbeddingDimensionsInput('text-embedding-3-small', { target: { value: '1536' } })
  await state.saveEdit()
  assert.deepEqual(config.providers[0].models, [])
  assert.deepEqual(config.providers[0].embeddingModels, [{ id: 'text-embedding-3-small', dimensions: 1536 }])
  assert.equal(config.providers[0].activeModel, '')
})

test('persistent reasoning is an opt-in model setting only for Astra on Responses', async t => {
  const fixture = rendererFixture(t)
  const astra = 'gpt-6.3-astra'
  const older = 'gpt-6.2-astra'
  let config = {
    providers: [{
      id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: '',
      apiProtocol: '', detectedApiProtocol: 'openai-responses',
      models: [astra, older], activeModel: astra, enableThinking: true,
      modelCapabilities: { [astra]: { allowedReasoningEfforts: ['medium', 'high'] } }
    }],
    activeProviderId: 'openai',
    enabledProviderIds: ['openai']
  }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startEdit()
  assert.equal(state.canUsePersistentReasoning(state.editDraft, astra), true)
  assert.equal(state.canUsePersistentReasoning(state.editDraft, older), false)
  assert.equal(state.getModelCapabilities(state.editDraft, astra).persistentReasoning, undefined)
  state.editDraft.apiProtocol = 'openai-chat'
  state.updateModelPersistentReasoning(astra, true)
  assert.equal(state.getModelCapabilities(state.editDraft, astra).persistentReasoning, undefined)

  state.editDraft.apiProtocol = 'openai-responses'
  state.updateModelPersistentReasoning(astra, true)
  state.updateModelPersistentReasoning(older, true)
  await state.saveEdit()
  assert.equal(config.providers[0].modelCapabilities[astra].persistentReasoning, true)
  assert.deepEqual(config.providers[0].modelCapabilities[astra].allowedReasoningEfforts, ['medium', 'high'])
  assert.equal(config.providers[0].modelCapabilities[older].persistentReasoning, undefined)

  await state.loadSettings()
  state.startEdit()
  assert.equal(state.getModelCapabilities(state.editDraft, astra).persistentReasoning, true)
  state.updateModelPersistentReasoning(astra, false)
  await state.saveEdit()
  assert.equal(config.providers[0].modelCapabilities[astra].persistentReasoning, undefined)
})

test('only video models offer the video reference input chip and both toggle states survive reopening', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const seedance = 'doubao-seedance-2-0-260128'
  let config = {
    providers: [{
      id: 'vendor', name: 'Vendor', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: '',
      models: ['chat', seedance, 'ep-000123', 'ep-000456', 'speech'], activeModel: 'chat',
      modelCapabilities: {
        'ep-000456': { videoReferenceInput: true },
        speech: { audioGeneration: true }
      }
    }],
    activeProviderId: 'vendor',
    enabledProviderIds: ['vendor']
  }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()

  state.startEdit()
  const chips = () => state.modelRows.filter(row => row.usages.includes('videoGeneration') || row.usages.includes('audioGeneration')).map(({ model, videoReferenceInput }) => [model, videoReferenceInput])
  assert.deepEqual(chips(), [[seedance, false], ['ep-000123', false], ['ep-000456', true], ['speech', undefined]])
  state.setModelCapability('ep-000123', 'videoReferenceInput', true)
  state.setModelCapability('ep-000456', 'videoReferenceInput', false)
  const updatedChips = [[seedance, false], ['ep-000123', true], ['ep-000456', false], ['speech', undefined]]
  assert.deepEqual(chips(), updatedChips)
  assert.deepEqual(state.languageOptions, ['chat'])
  assert.equal(state.editDraft.activeModel, 'chat')
  await state.saveEdit()

  const saved = config.providers[0].modelCapabilities
  assert.equal(saved['ep-000123'].videoReferenceInput, true)
  assert.equal(saved['ep-000456'].videoReferenceInput, false)
  assert.equal(Object.hasOwn(saved[seedance], 'videoReferenceInput'), false)
  assert.equal(Object.hasOwn(saved.speech, 'videoReferenceInput'), false)

  await state.loadSettings()
  state.startEdit()
  assert.deepEqual(chips(), updatedChips)
})

test('vision understanding survives toggling, renaming, saving, and reopening a model', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  let config = {
    providers: [{
      id: 'vendor', name: 'Vendor', baseUrl: 'https://example.net/v1', apiKey: '',
      models: ['chat', 'vision-only'], activeModel: 'chat',
      modelCapabilities: { 'vision-only': { languageModel: false, visionUnderstanding: true } }
    }],
    activeProviderId: 'vendor',
    enabledProviderIds: ['vendor']
  }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()

  state.startEdit()
  assert.deepEqual(state.modelRows.map(row => row.model), ['chat', 'vision-only'])
  assert.equal(state.editDraft.modelCapabilities['vision-only'].visionUnderstanding, true)
  state.setModelCapability('vision-only', 'visionUnderstanding', false)
  state.setModelCapability('chat', 'visionUnderstanding', true)
  assert.deepEqual(state.languageOptions, ['chat'])
  assert.equal(state.hasVideoModels, false)
  assert.equal(state.hasAudioModels, false)
  assert.equal(state.editDraft.modelCapabilities.chat.languageModel, undefined)
  state.startRenameModel(0)
  state.renamingModelName = 'renamed-vision'
  state.confirmRenameModel(0)
  await state.saveEdit()

  const saved = config.providers[0]
  assert.deepEqual(saved.models, ['renamed-vision', 'vision-only'])
  assert.equal(saved.activeModel, 'renamed-vision')
  assert.equal(saved.modelCapabilities['renamed-vision'].visionUnderstanding, true)
  assert.equal(saved.modelCapabilities['vision-only'].visionUnderstanding, false)
  assert.equal(saved.modelCapabilities['vision-only'].languageModel, false)
  assert.equal(Object.hasOwn(saved.modelCapabilities, 'chat'), false)

  await state.loadSettings()
  state.startEdit()
  assert.equal(state.editDraft.modelCapabilities['renamed-vision'].visionUnderstanding, true)
  assert.equal(state.editDraft.modelCapabilities['vision-only'].visionUnderstanding, false)
})

test('copying a provider template retains its per-model vision settings', async t => {
  const fixture = rendererFixture(t)
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  const template = getRecommendedProviderTemplate()
  state.useTemplate({
    ...template,
    models: template.models.map(model => ({ ...model, capabilities: { visionUnderstanding: model.id === template.defaultModel } }))
  })
  for (const model of template.models) {
    assert.equal(state.editDraft.modelCapabilities[model.id].visionUnderstanding, model.id === template.defaultModel)
  }
})


test('manual overrides survive save even when the model ID suggests a different usage', async t => {
  const fixture = rendererFixture(t)
  let config = { providers: [], activeProviderId: '', enabledProviderIds: [] }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated },
    saveCostSettings: async () => {}
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, { name: 'Vendor', baseUrl: 'https://example.net/v1' })
  state.newModelName = 'ep-123456'
  state.newModelUsage = 'languageModel'
  state.addManualModel()
  assert.deepEqual(state.languageOptions, ['ep-123456'])
  state.newModelName = 'gpt-image-1'
  await state.saveEdit()
  await state.loadSettings()
  assert.deepEqual(state.modelRows.map(row => row.usages), [['languageModel'], ['imageGeneration', 'imageEditing']])
  assert.equal(config.providers[0].modelCapabilities['ep-123456'].videoGeneration, false)
  assert.deepEqual(state.languageOptions, ['ep-123456'])
})

test('a delayed pricing read cannot roll back a newer list switch', async t => {
  const fixture = rendererFixture(t)
  let config = {
    providers: ['one', 'two'].map(id => ({
      id, name: id, apiKey: '', baseUrl: 'https://example.net/v1', models: ['chat'], activeModel: 'chat'
    })),
    activeProviderId: 'one', enabledProviderIds: ['one', 'two']
  }
  const costs = { modelPricing: [], budgetLimit: null }
  const pending = Promise.withResolvers()
  let changed
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => costs,
    saveProviders: async updated => { config = updated },
    onProvidersChanged: listener => { changed = listener }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  fixture.window.electronAPI.getCostSettings = () => pending.promise
  changed(config)
  await state.toggleEnabled('two')
  pending.resolve(costs)
  await flush()
  assert.equal(state.isEnabled('two'), false)
  assert.deepEqual(config.enabledProviderIds, ['one'])
})

test('list switches keep selection and drafts, move the default, guard the last chat and roll back failures', async t => {
  const fixture = rendererFixture(t)
  let config = {
    providers: ['one', 'two', 'media'].map(id => ({
      id, name: id, apiKey: '', baseUrl: 'https://example.net/v1',
      models: [id === 'media' ? 'gpt-image-1' : 'chat'], activeModel: id === 'media' ? '' : 'chat'
    })),
    activeProviderId: 'one',
    enabledProviderIds: ['one', 'two', 'media']
  }
  let rejectSave = false
  let costsSaved = 0
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => {
      if (rejectSave) throw new Error('write denied')
      config = updated
    },
    saveCostSettings: async () => { costsSaved++ }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.selectProvider('media')
  await state.toggleEnabled('one')
  assert.equal(config.activeProviderId, 'two')
  assert.equal(state.selectedProviderId, 'media')
  assert.equal(state.isEnabled('one'), false)
  await state.toggleEnabled('two')
  assert.equal(state.statusMsg, zh.keepOneEnabled)
  assert.deepEqual(config.enabledProviderIds, ['two', 'media'])
  state.startEdit()
  state.editDraft.name = 'unsaved'
  rejectSave = true
  await state.toggleEnabled('media')
  assert.match(state.statusMsg, /write denied/)
  assert.equal(state.isEnabled('media'), true)
  assert.equal(state.editDraft.name, 'unsaved')
  rejectSave = false
  await state.toggleEnabled('media')
  assert.equal(state.isEnabled('media'), false)
  assert.equal(config.providers[2].name, 'media')
  assert.equal(costsSaved, 0)
  await state.saveEdit()
  assert.equal(config.providers[2].name, 'unsaved')
  assert.deepEqual(config.enabledProviderIds, ['two'])
  assert.equal(costsSaved, 1)
})

test('an embedded use-template request opens the unified model editor at mount', async t => {
  const fixture = rendererFixture(t)
  const template = getRecommendedProviderTemplate()
  const { state } = fixture.mount(ProviderPanel, { useTemplate: template.id }, [i18n()])
  await flush()
  assert.equal(state.editing, true)
  assert.deepEqual(state.modelNames, template.models.map(model => model.id))
  assert.equal(state.newModelName, '')
})

test('the last media-only provider stays enabled and a rejected save preserves the edit draft', async t => {
  const fixture = rendererFixture(t)
  const config = {
    providers: [{
      id: 'media', name: 'Media', apiKey: '', baseUrl: 'https://example.net/v1',
      models: ['gpt-image-1'], activeModel: ''
    }],
    activeProviderId: 'media',
    enabledProviderIds: ['media']
  }
  let writes = 0
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async () => { writes++; return { success: false } },
    saveCostSettings: async () => { throw new Error('no costs should be written') }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  await state.toggleEnabled('media')
  assert.equal(writes, 0)
  assert.equal(state.statusMsg, zh.keepOneEnabled)
  assert.deepEqual(state.enabledProviderIds, ['media'])
  state.startEdit()
  state.newModelName = 'sora-2'
  await state.saveEdit()
  assert.equal(writes, 1)
  assert.equal(state.editing, true)
  assert.deepEqual(state.editDraft.models, ['gpt-image-1', 'sora-2'])
  assert.deepEqual(state.selectedProvider.models, ['gpt-image-1'])
})

test('editing a provider name never turns learned prices into global overrides for the same model', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const providers = ['one', 'two'].map((id, i) => ({
    id, name: id, baseUrl: 'https://vendor.test/v1', apiKey: 'test', models: ['chat'], activeModel: 'chat',
    modelContextWindows: { chat: 8192 },
    modelCalibrations: { chat: { pricingSource: 'catalog', pricing: { inputPerMillion: i + 1, outputPerMillion: 4 },
      contextSource: 'rejection', contextWindow: 8192 } }
  }))
  let config = { providers, enabledProviderIds: ['one', 'two'], activeProviderId: 'one' }
  let costs = { modelPricing: [], budgetLimit: null }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => costs,
    saveProviders: async updated => { config = updated },
    saveCostSettings: async updated => { costs = updated }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  assert.ok(state.overviewModels[0].fields.some(row => row.value === '接口纠正'))
  assert.ok(state.overviewModels[0].fields.some(row => row.value === '供应商目录'))
  state.startEdit()
  state.editDraft.name = 'renamed'
  await state.saveEdit()
  assert.deepEqual(costs.modelPricing, [])
  assert.deepEqual(state.providers.map(row => row.modelPricing.chat.inputPerMillion), [1, 2])
  await state.loadSettings()
  assert.deepEqual(state.providers.map(row => row.modelPricing.chat.inputPerMillion), [1, 2])
})

const zhSettings = messages['zh-CN'].settings

function plugin (overrides = {}) {
  return {
    id: 'demo-chat', name: 'Demo Chat', version: '1.0.0', description: 'Demo provider',
    kind: 'provider', capabilities: ['provider.chat'], luaApiVersion: 1, enabled: true,
    source: 'manual', config: {}, dir: '/plugins/demo-chat', ...overrides
  }
}

test('provider panel lists chat provider plugins as protocol choices and preserves plugin:<id>', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const demo = plugin()
  const disabled = plugin({ id: 'disabled-chat', name: 'Disabled Chat', enabled: false })
  const nonChat = [
    plugin({ id: 'some-tool', name: 'Some Tool', kind: 'tool' }),
    plugin({ id: 'embeddings', name: 'Embeddings', capabilities: ['provider.embeddings'] })
  ]
  let listResult = { plugins: [demo, disabled, ...nonChat] }
  let changed = null
  let unsubscribed = false
  const fetches = []
  let config = {
    providers: [
      {
        id: 'plugin-provider', name: 'Plugin Provider', baseUrl: 'https://plugin.example/v1', apiKey: '',
        apiProtocol: 'plugin:demo-chat', models: ['chat'], activeModel: 'chat'
      },
      {
        id: 'missing-provider', name: 'Missing Provider', baseUrl: 'https://missing.example/v1', apiKey: '',
        apiProtocol: 'plugin:gone', models: ['chat'], activeModel: 'chat'
      }
    ],
    activeProviderId: 'plugin-provider',
    enabledProviderIds: ['plugin-provider', 'missing-provider']
  }
  const savedConfigs = []
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    saveProviders: async updated => { config = updated; savedConfigs.push(structuredClone(updated)) },
    saveCostSettings: async () => {},
    fetchProviderModels: async input => { fetches.push(input); return { models: ['chat', 'new-model'] } },
    detectProviderProtocol: async () => { throw new Error('an explicit plugin protocol must not be probed') },
    plugins: {
      list: async () => structuredClone(listResult),
      onChanged: listener => { changed = listener; return () => { unsubscribed = true } }
    }
  }
  const mounted = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  await flush()
  const { state } = mounted

  assert.deepEqual(state.chatProviderPlugins.map(item => item.id), ['demo-chat', 'disabled-chat'])
  assert.deepEqual(state.protocolPluginOptions.map(option => option.value), ['plugin:demo-chat', 'plugin:disabled-chat'])
  assert.equal(
    state.protocolPluginOptions[0].label,
    zhSettings.provider.apiProtocolPluginOption.replace('{name}', 'Demo Chat')
  )
  assert.equal(
    state.protocolPluginOptions[1].label,
    `${zhSettings.provider.apiProtocolPluginOption.replace('{name}', 'Disabled Chat')} · ${zhSettings.plugins.disabled}`
  )
  assert.equal(state.protocolDisplayName('plugin:demo-chat'), zhSettings.provider.apiProtocolPluginLabel.replace('{name}', 'Demo Chat'))
  assert.equal(state.protocolDisplayName('plugin:gone'), 'plugin:gone')
  assert.equal(state.selectedProvider.id, 'plugin-provider')
  assert.equal(
    state.providerProtocolLabel(state.selectedProvider),
    zhSettings.provider.apiProtocolPluginLabel.replace('{name}', 'Demo Chat')
  )

  // A saved provider pointing at a missing plugin keeps an explicit option.
  state.selectProvider('missing-provider')
  state.startEdit()
  await flush()
  assert.equal(state.selectedMissingPluginProtocol, 'plugin:gone')
  assert.equal(state.protocolHintText, zhSettings.provider.apiProtocolPluginHint)
  state.cancelEdit()

  // Plugin protocols can fetch remote models without an API key and survive save.
  state.selectProvider('plugin-provider')
  state.startEdit()
  await flush()
  assert.equal(state.protocolHintText, zhSettings.provider.apiProtocolPluginHint)
  assert.equal(state.canFetchRemoteModels, true)
  await state.fetchRemoteModels()
  await flush()
  assert.equal(fetches.length, 1)
  assert.equal(fetches[0].apiProtocol, 'plugin:demo-chat')
  assert.equal(fetches[0].apiKey, '')
  state.editDraft.name = 'Renamed Plugin Provider'
  await state.saveEdit()
  const saved = savedConfigs.at(-1).providers.find(row => row.id === 'plugin-provider')
  assert.equal(saved.apiProtocol, 'plugin:demo-chat')

  // plugins:changed triggers a fresh plugin list.
  const second = plugin({ id: 'second-chat', name: 'Second Chat' })
  listResult = { plugins: [demo, disabled, second] }
  assert.equal(typeof changed, 'function')
  changed({ id: 'second-chat' })
  await flush()
  await flush()
  assert.equal(state.chatProviderPlugins.some(item => item.id === 'second-chat'), true)

  mounted.app.unmount()
  assert.equal(unsubscribed, true)
})

test('provider panel hints when no provider plugins are installed and keeps missing plugin options selectable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    plugins: {
      list: async () => ({ plugins: [plugin({ id: 'tool-only', kind: 'tool' })] }),
      onChanged: () => () => {}
    }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  await flush()
  assert.equal(state.chatProviderPlugins.length, 0)
  assert.equal(state.protocolPluginOptions.length, 0)
  state.startAdd()
  await flush()
  assert.equal(state.protocolHintText, zhSettings.provider.apiProtocolPluginDisabled)
  state.editDraft.apiProtocol = 'openai-chat'
  await flush()
  assert.equal(state.protocolHintText, zhSettings.provider.apiProtocolHint)
  state.editDraft.apiProtocol = 'plugin:demo-chat'
  await flush()
  assert.equal(state.protocolHintText, zhSettings.provider.apiProtocolPluginHint)
  assert.equal(state.selectedMissingPluginProtocol, 'plugin:demo-chat')
})

test('opening the connection editor refreshes provider plugins and ignores older list responses', async t => {
  const fixture = rendererFixture(t)
  const initial = Promise.withResolvers()
  const installed = plugin({ id: 'new-plugin', name: 'MaaSWan 统一网关' })
  let calls = 0
  const list = t.mock.fn(async () => ++calls === 1 ? initial.promise : { plugins: [installed] })
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    plugins: { list }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  assert.equal(list.mock.callCount(), 1)
  state.startAdd()
  await flush()
  assert.equal(list.mock.callCount(), 2)
  assert.deepEqual(state.protocolPluginOptions.map(option => option.value), ['plugin:new-plugin'])

  initial.resolve({ plugins: [] })
  await flush()
  assert.deepEqual(state.protocolPluginOptions.map(option => option.value), ['plugin:new-plugin'])
})

test('protocol detection can detect an installed plugin protocol and show its name', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const probes = []
  const config = {
    providers: [{
      id: 'auto', name: 'Auto', baseUrl: 'https://auto.example/v1', apiKey: 'key', apiProtocol: '',
      models: ['chat'], activeModel: 'chat'
    }],
    activeProviderId: 'auto',
    enabledProviderIds: ['auto']
  }
  fixture.window.electronAPI = {
    getProviders: async () => config,
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    detectProviderProtocol: async input => { probes.push(input); return { protocol: 'plugin:demo-chat', probes: [] } },
    plugins: {
      list: async () => ({ plugins: [plugin()] }),
      onChanged: () => () => {}
    }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  await flush()
  state.startEdit()
  await flush()
  await state.runDetection('manual')
  assert.deepEqual(probes, [{ baseUrl: 'https://auto.example/v1', apiKey: 'key', model: 'chat' }])
  assert.equal(state.editDraft.detectedApiProtocol, 'plugin:demo-chat')
  assert.ok(state.detectionStatusMessage.includes(zhSettings.provider.apiProtocolPluginLabel.replace('{name}', 'Demo Chat')))
})

test('provider panel source renders plugin protocol options, hints and i18n keys', () => {
  const source = readFileSync(new URL('../src/renderer/components/settings/ProviderPanel.vue', import.meta.url), 'utf8')
  for (const key of [
    'settings.provider.apiProtocolPluginOption',
    'settings.provider.apiProtocolPluginLabel',
    'settings.provider.apiProtocolPluginHint',
    'settings.provider.apiProtocolPluginDisabled',
    'settings.provider.apiProtocolPluginMissing',
    'settings.provider.apiProtocolPluginUnavailable',
    'settings.provider.apiProtocolPlugin',
    'settings.plugins.disabled'
  ]) {
    assert.ok(source.includes(key), `missing ${key}`)
  }
  assert.ok(source.includes('electronAPI?.plugins'))
  assert.ok(source.includes('api?.list'))
  assert.ok(source.includes('plugins?.onChanged'))
  assert.ok(source.includes('apiProtocol: draft.apiProtocol || draft.detectedApiProtocol'))
  assert.ok(source.includes('<optgroup'))
  assert.ok(source.includes('selectedMissingPluginProtocol'))
})
