import assert from 'node:assert/strict'
import test from 'node:test'
import { createI18n } from 'vue-i18n'
import './register-ts-hooks.mjs'
import { messages } from '../src/locales/index.ts'
import { getRecommendedProviderTemplate } from '../src/shared/provider-templates.ts'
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
  state.editorSection = 'video'
  await flush()
  await state.fetchRemoteModels()

  assert.equal(state.remoteModelsError, zh.catalogAuthRequired)
  assert.deepEqual(state.remoteModels, [])
  assert.equal(state.remoteModelsPlaceholder, zh.configuredModelsPlaceholder)
  assert.deepEqual(state.remoteModelOptions.map(option => option.value), state.editDraft.models)
  const model = state.remoteModelOptions[0].value
  state.selectedRemoteModels = [model]
  state.addSelectedRemoteModels()
  assert.deepEqual(state.videoModelRows.map(row => row.model), [model])
  assert.equal(state.statusMsg, '已分配 1 个已配置的模型')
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
  state.generationModelNames.audioGeneration = 'vendor-narration'
  state.addGenerationModel('audioGeneration')
  assert.ok(state.audioModelRows.some(row => row.model === 'vendor-narration'))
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

test('provider overview and editor share model sections and retain the active tab', async t => {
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

  const sections = state.modelSections.map(({ id, label, count }) => [id, label, count])
  assert.deepEqual(sections, [
    ['language', '对话', 2], ['image', '图片生成', 3], ['embedding', 'Embedding', 1], ['video', '视频', 1], ['audio', '音频', 1]
  ])
  assert.deepEqual(state.overviewModels.map(({ name, isDefault }) => [name, isDefault]), [['chat', true], ['dual-use', false]])
  state.editorSection = 'embedding'
  assert.deepEqual(state.overviewModels[0].fields.map(field => field.value), ['1,536', 'dot'])
  state.editorSection = 'video'
  assert.equal(state.overviewProtocol.value, 'New API')
  assert.deepEqual(state.overviewModels.map(model => model.name), ['video-model'])
  state.editorSection = 'image'
  assert.deepEqual(state.overviewModels.map(model => model.name), ['image-model', 'image-editor', 'dual-use'])
  assert.ok(state.overviewModels.find(model => model.name === 'image-editor').tags.includes(zh.imageEditing))

  state.startEdit()

  assert.deepEqual(state.languageOptions, ['chat', 'dual-use'])
  assert.deepEqual(state.chatModelRows.map(row => row.model), ['chat', 'dual-use'])
  assert.deepEqual(state.imageModelRows.map(row => row.model), ['image-model', 'image-editor', 'dual-use'])
  assert.deepEqual(state.modelSections.map(({ id, label, count }) => [id, label, count]), sections)
  assert.deepEqual(state.videoModelRows.map(row => row.model), ['video-model'])
  assert.deepEqual(state.audioModelRows.map(row => row.model), ['tts-1'])
  assert.deepEqual(state.embeddingModelRows.map(row => row.id), ['embed'])
  assert.equal(state.editorSection, 'image')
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
  state.editorSection = 'audio'
  await flush()

  assert.equal(state.draftAudioAdapter, 'ark-agent-plan')
  assert.equal(state.audioAdapterLabels['ark-agent-plan'], '火山方舟 Agent Plan TTS')
})

test('switching the active model tab clears selection and adds catalog models to that tab', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    fetchProviderModels: async () => ({ models: ['new-image-model'] }),
    detectProviderProtocol: async () => { throw new Error('protocol detection is not part of this test') }
  }
  const { state } = fixture.mount(ProviderPanel, {}, [i18n()])
  await flush()
  state.startAdd()
  Object.assign(state.editDraft, { name: 'Vendor', baseUrl: 'https://example.net/v1', apiKey: 'placeholder-key' })
  await flush()
  await state.fetchRemoteModels()
  await flush()
  state.selectedRemoteModels = ['new-image-model']

  state.editorSection = 'image'
  await flush()

  assert.deepEqual(state.selectedRemoteModels, [], 'a prior tab selection cannot be applied to a different service')
  assert.deepEqual(state.remoteModels, ['new-image-model'])
  assert.deepEqual(state.remoteModelOptions.map(option => option.value), ['new-image-model'])
  state.selectedRemoteModels = ['new-image-model']
  state.addSelectedRemoteModels()

  assert.deepEqual(state.imageModelRows.map(row => row.model), ['new-image-model'])
  assert.deepEqual(state.chatModelRows, [])
  assert.deepEqual(state.languageOptions, [])
  assert.deepEqual(state.remoteModelOptions, [])
})

test('a single catalog can assign a model to every section and save independent protocols and budget', async t => {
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
    fetchProviderModels: async () => { catalogRequests += 1; return { models: [model] } }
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
  for (const section of ['video', 'embedding', 'audio', 'image', 'language']) {
    state.editorSection = section
    assert.deepEqual(state.remoteModelOptions.map(option => option.value), [model])
    state.selectedRemoteModels = [model]
    state.addSelectedRemoteModels()
    assert.deepEqual(state.remoteModelOptions, [])
  }
  assert.equal(catalogRequests, 1)
  assert.deepEqual(state.editDraft.models, [model])
  assert.deepEqual(state.languageOptions, [model])

  state.removeModelFromService(0, 'language')
  assert.deepEqual(state.languageOptions, [])
  assert.deepEqual(state.imageModelRows.map(row => row.model), [model])
  state.setModelCapability(model, 'languageModel', true)
  state.removeModelFromService(0, 'audioGeneration')
  assert.deepEqual(state.audioModelRows, [])
  assert.deepEqual(state.videoModelRows.map(row => row.model), [model])
  assert.deepEqual(state.languageOptions, [model])
  await state.saveEdit()
  assert.equal(cost.budgetLimit, 25.5)
  await state.loadSettings()
  state.startEdit()
  assert.equal(state.editDraft.apiProtocol, 'openai-responses')
  assert.equal(state.editDraft.videoAdapter, 'new-api')
  assert.equal(state.editDraft.audioAdapter, 'openai-speech')
  assert.deepEqual(state.embeddingModelRows.map(row => row.id), [model])
  assert.deepEqual(state.imageModelRows.map(row => row.model), [model])
  state.removeModelFromService(0, 'imageGeneration')
  assert.deepEqual(state.imageModelRows, [])
  assert.deepEqual(state.languageOptions, [model])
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
  state.newEmbeddingModelInput = 'text-embedding-3-small'
  state.newEmbeddingDimensionsInput = '1536'
  state.addEmbeddingModel()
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
  const chips = () => [...state.videoModelRows, ...state.audioModelRows].map(({ model, videoReferenceInput }) => [model, videoReferenceInput])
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
  assert.deepEqual(state.chatModelRows.map(row => row.model), ['chat', 'vision-only'])
  assert.equal(state.editDraft.modelCapabilities['vision-only'].visionUnderstanding, true)
  state.setModelCapability('vision-only', 'visionUnderstanding', false)
  state.setModelCapability('chat', 'visionUnderstanding', true)
  assert.deepEqual(state.languageOptions, ['chat'])
  assert.deepEqual(state.videoModelRows, [])
  assert.deepEqual(state.audioModelRows, [])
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
