import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { enabledGenerationProviders, generationModels, languageModels } from '../src/shared/generation-models.ts'
import { normalizeModelCapabilities } from '../src/main/settings/model-capabilities.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const component = name => loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/' + name + '.vue', import.meta.url))
const [Studio, Quick, Video] = await Promise.all(['ImageStudio', 'CreativeCanvasQuickGenerate', 'CreativeCanvasVideoSettings'].map(component))
const host = services => app => app.provide(canvasHostKey, { ui: {}, services })
const models = ['chat', 'vision', 'gpt-image-1', 'qwen-image-edit', 'dall-e-3', 'sora-2', 'tts-1']
const provider = id => ({ id, name: id, models, activeModel: 'chat', videoAdapter: 'openai-compatible' })
const config = (...ids) => ({ providers: ['a', 'b', 'c'].map(provider), activeProviderId: ids[0], enabledProviderIds: ids })
const values = options => options.map(option => option.value)

test('live updates supersede slow initial reads and only replace unavailable image selections', async t => {
  const pending = Promise.withResolvers()
  let changed
  const { state, app } = rendererFixture(t).mount(Studio, {}, [host({
    getProviders: () => pending.promise,
    onProvidersChanged: listener => { changed = listener; return () => { changed = undefined } },
  })])
  changed(config('b', 'a'))
  pending.resolve(config('c'))
  await flush()
  assert.deepEqual(values(state.modelOptions), ['b::gpt-image-1', 'b::dall-e-3', 'a::gpt-image-1', 'a::dall-e-3'])
  assert.deepEqual(values(state.textModelOptions), ['b::chat', 'b::vision', 'a::chat', 'a::vision'])
  state.prompt = 'keep this draft'
  state.selectedValue = 'b::dall-e-3'
  changed(config('a', 'b'))
  assert.equal(state.selectedValue, 'b::dall-e-3')
  changed(config('a'))
  assert.equal(state.selectedValue, 'a::gpt-image-1')
  state.mode = 'edit'
  assert.deepEqual(values(state.modelOptions), ['a::gpt-image-1', 'a::qwen-image-edit'])
  const restricted = config('a')
  restricted.providers[0].modelCapabilities = { 'gpt-image-1': { imageEditing: false } }
  changed(restricted)
  assert.equal(state.selectedValue, 'a::qwen-image-edit')
  changed(config('removed'))
  assert.equal(state.selectedValue, '')
  assert.equal(state.buildRequestFromForm(), null)
  assert.equal(state.prompt, 'keep this draft')
  app.unmount()
  assert.equal(changed, undefined)
})

test('quick generation switches between drawing, editing, narration and compatible video inputs', async t => {
  const providers = enabledGenerationProviders(config('b'))
  const options = capability => generationModels(providers, capability)
  const videoModels = [...options('videoGeneration'), ...generationModels([{ id: 'ark', name: 'Ark', models: ['seedance-2.0'], videoAdapter: 'ark' }], 'videoGeneration')]
  const { state, props } = rendererFixture(t).mount(Quick, {
    imageModels: options('imageGeneration'), imageEditModels: options('imageEditing'),
    audioModels: options('audioGeneration'), videoModels, references: [], previews: [], loadImageSources: async () => [],
  }, [host({})])
  state.modelValue = 'b::dall-e-3'
  props.references = [{ id: 'frame', title: 'frame' }]
  await flush()
  assert.deepEqual(values(state.modelOptions), ['b::gpt-image-1', 'b::qwen-image-edit'])
  state.modelValue = 'b::qwen-image-edit'
  props.references = []
  await flush()
  assert.equal(state.modelValue, 'b::dall-e-3')
  state.kind = 'audio'
  assert.equal(state.modelValue, 'b::tts-1')
  state.kind = 'video'
  state.modelValue = 'b::sora-2'
  state.video.mode = 'references'
  assert.deepEqual(values(state.modelOptions), ['ark::seedance-2.0'])
  assert.equal(state.modelValue, 'ark::seedance-2.0')
  state.video.mode = 'frames'
  assert.equal(state.modelValue, 'b::sora-2')
  state.lastFrameId = 'frame'
  assert.equal(state.modelValue, 'ark::seedance-2.0')
  props.videoModels = options('videoGeneration')
  assert.equal(state.modelValue, '')
  assert.ok(state.disabledReason)
  state.lastFrameId = ''
  state.video.mode = 'text'
  props.videoModels = generationModels([{ ...provider('c'), models: ['wan-i2v'] }], 'videoGeneration')
  await flush()
  assert.equal(state.video.mode, 'frames')
  assert.equal(state.modelValue, 'c::wan-i2v')
  props.videoModels = generationModels([{ ...provider('c'), models: ['wan-i2v', 'wan-t2v', 'wan-t2v-i2v'] }], 'videoGeneration')
  assert.deepEqual(values(state.modelOptions), ['c::wan-i2v', 'c::wan-t2v-i2v'])
  state.video.mode = 'text'
  assert.deepEqual(values(state.modelOptions), ['c::wan-t2v', 'c::wan-t2v-i2v'])
})

test('open shot drafts keep the prompt and follow mode and provider changes', async t => {
  const { state, props } = rendererFixture(t).mount(Video, {
    form: { prompt: 'pan', model: 'a::sora-2', settings: { mode: 'text', duration: 4 }, referenceIds: [], videoReferenceIds: [] },
    nodes: [], busy: false, models: generationModels([provider('a'), {
      id: 'b', name: 'Ark', models: ['seedance-2.0'], videoAdapter: 'ark', modelCapabilities: { 'seedance-2.0': { videoReferenceInput: true } },
    }], 'videoGeneration'),
  }, [host({})])
  state.draft.settings.mode = 'video-references'
  await flush()
  assert.equal(state.draft.model, 'b::seedance-2.0')
  props.models = generationModels([provider('c')], 'videoGeneration')
  await flush()
  assert.equal(state.draft.model, '')
  assert.ok(state.submitIssue)
  state.draft.settings.mode = 'text'
  await flush()
  assert.equal(state.draft.model, 'c::sora-2')
  assert.equal(state.draft.prompt, 'pan')
})

test('media inference is consistent with persisted Studio capabilities and respects overrides', () => {
  const models = ['vendor/gpt-image-1', 'gemini-2.5-flash-image', 'qwen-image-edit-2511', 'doubao-seedream-4-5', 'veo-3', 'happywan', 'sora-2', 'video-understanding', 'gpt-4o']
  const modelCapabilities = normalizeModelCapabilities({
    'sora-2': { videoGeneration: false, languageModel: true },
    'vendor/gpt-image-1': { imageGeneration: false, imageEditing: false },
  }, models)
  const source = { ...provider('test'), models, modelCapabilities }
  assert.equal(modelCapabilities['gemini-2.5-flash-image'].imageGeneration, true)
  assert.deepEqual(generationModels([source], 'imageEditing').map(option => option.model), [models[1], models[2], models[3]])
  assert.deepEqual(generationModels([source], 'videoGeneration').map(option => option.model), ['veo-3', 'happywan'])
  assert.deepEqual(languageModels(source), [models[0], 'sora-2', 'video-understanding', 'gpt-4o'])
})
