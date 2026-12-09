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
  state.generationModelName = 'vendor-narration'
  state.generationModelKind = 'audioGeneration'
  state.addGenerationModel()
  assert.ok(state.generationModelRows.some(row => row.model === 'vendor-narration'))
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
  const chips = () => state.generationModelRows.map(({ model, videoReferenceInput }) => [model, videoReferenceInput])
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
  assert.deepEqual(state.draftModelSettingsRows.map(row => row.model), ['chat', 'vision-only'])
  assert.equal(state.editDraft.modelCapabilities['vision-only'].visionUnderstanding, true)
  state.setModelCapability('vision-only', 'visionUnderstanding', false)
  state.setModelCapability('chat', 'visionUnderstanding', true)
  assert.deepEqual(state.languageOptions, ['chat'])
  assert.deepEqual(state.generationModelRows, [])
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
