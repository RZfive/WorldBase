import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { generateCreativeMediaFromHarness } from '../electron/main-process/creative-media-host.ts'
import { DEFAULT_ARK_AGENT_PLAN_SPEAKER } from '../src/shared/creative-canvas-audio.ts'

const ark = { id: 'ark', name: 'Ark', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'test-key', models: ['doubao-seedance-1-0-pro', 'doubao-seedance-2-0'] }
const speech = { id: 'speech', name: 'Speech', baseUrl: 'https://example.org/v1', apiKey: 'test-key', models: ['tts-1'] }
const disabled = { ...speech, id: 'disabled' }

function fixture () {
  const reads = []
  const videos = []
  const audio = []
  const operations = {
    providers: { activeProviderId: 'ark', enabledProviderIds: ['ark', 'speech'], providers: [disabled, ark, speech] },
    readLibraryImage: async id => {
      reads.push(id)
      return id === 'missing' ? undefined : `data:image/png;base64,${Buffer.from(id).toString('base64')}`
    },
    submitVideo: async request => {
      videos.push(request)
      return { id: request.id, status: 'queued' }
    },
    generateAudio: async request => {
      audio.push(request)
      return { id: request.id, title: request.title, src: `creative-audio://asset/${request.id}` }
    },
  }
  return { operations, reads, videos, audio }
}

test('Harness video uses the Studio queue, preserves ordered library refs and selects a compatible model', async () => {
  const { operations, reads, videos } = fixture()
  const result = await generateCreativeMediaFromHarness({
    kind: 'video', prompt: 'A dolly across the courtyard.', ratio: '16:9', duration: 7, referenceImageIds: ['library-b', 'library-a'],
  }, operations)
  const [request] = videos
  assert.deepEqual(result, { kind: 'video', status: 'queued', jobId: request.id })
  assert.deepEqual(reads, ['library-b', 'library-a'])
  assert.deepEqual(request.referenceImageDataUrls, reads.map(id => `data:image/png;base64,${Buffer.from(id).toString('base64')}`))
  assert.equal(request.projectId, 'quick')
  assert.equal(request.model, 'doubao-seedance-2-0')
  assert.equal(request.ratio, '16:9')
  assert.equal(request.duration, 7)
  assert.equal(request.sourceDataUrl, undefined)
})

test('Harness speech returns an asset from the same configured speech service', async () => {
  const { operations, audio } = fixture()
  const result = await generateCreativeMediaFromHarness({ kind: 'audio', prompt: '  Scene one.  ', voice: 'nova' }, operations)
  assert.equal(audio[0].providerId, 'speech')
  assert.equal(audio[0].text, 'Scene one.')
  assert.equal(audio[0].voice, 'nova')
  assert.deepEqual(result, { kind: 'audio', status: 'success', assetId: audio[0].id })
})

test('chat uses Studio speech defaults for OpenAI, Ark and custom speech models', async () => {
  const { operations, audio } = fixture()
  const request = { kind: 'audio', prompt: 'A line' }
  await generateCreativeMediaFromHarness(request, operations)
  assert.equal(audio[0].voice, 'alloy')
  operations.providers.providers = [{
    ...speech, baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    models: ['seed-tts-2.0'], audioAdapter: 'ark-agent-plan'
  }]
  await generateCreativeMediaFromHarness(request, operations)
  await generateCreativeMediaFromHarness({ ...request, voice: 'nova' }, operations)
  assert.deepEqual(audio.slice(1).map(item => item.voice), [DEFAULT_ARK_AGENT_PLAN_SPEAKER, DEFAULT_ARK_AGENT_PLAN_SPEAKER])
  operations.providers.providers = [{
    ...speech, models: ['custom'], modelCapabilities: { custom: { audioGeneration: true } }
  }]
  await generateCreativeMediaFromHarness(request, operations)
  assert.equal(audio[3].voice, '')
  await assert.rejects(generateCreativeMediaFromHarness({ ...request, voice: 'unknown' }, operations), /supported Studio voice/)
})

test('Harness media rejects extra fields, disabled providers, raw paths and missing or mixed video inputs', async () => {
  const { operations, reads, videos, audio } = fixture()
  const video = { kind: 'video', prompt: 'A shot' }
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, url: 'https://example.org' }, operations), /Unsupported/)
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, firstFrameId: '../file' }, operations), /not URLs or paths/)
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, firstFrameId: 'library-a', referenceImageIds: ['library-b'] }, operations), /first frame/)
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, lastFrameId: 'library-b' }, operations), /first frame/)
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, referenceImageIds: ['library-a', 'library-a'] }, operations), /unique/)
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, resolution: '4k' }, operations), /Invalid video/)
  await assert.rejects(generateCreativeMediaFromHarness({ kind: 'audio', prompt: 'A line', providerId: 'disabled' }, operations), /enabled provider/)
  await assert.rejects(generateCreativeMediaFromHarness({ ...video, firstFrameId: 'missing' }, operations), /missing or not a supported/)
  assert.deepEqual(reads, ['missing'])
  assert.deepEqual(videos, [])
  assert.deepEqual(audio, [])
})
