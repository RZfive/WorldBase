import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { createStudioAudioService, studioSpeechEndpoint, validateSpeechRequest } from '../electron/main-process/creative-canvas-audio.ts'
import { defaultStudioSpeechVoice, DEFAULT_ARK_AGENT_PLAN_SPEAKER, normalizeStudioSpeechVoice } from '../../../packages/creative-canvas/src/contracts/creative-canvas-audio.ts'

const id = '0424ace3-e528-44bd-b395-9d6c39bc9841'
const provider = { id: 'openai', models: ['gpt-4o-mini-tts'], baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture-key' }
const request = { id, providerId: provider.id, model: provider.models[0], title: 'Voice-over', text: 'Start here.', voice: 'alloy' }
const bytes = Buffer.from([73, 68, 51, 4, 0, 0, 0, 1])

test('speech only uses the selected configured provider and supported voice and model', () => {
  assert.equal(studioSpeechEndpoint('https://api.openai.com').href, 'https://api.openai.com/v1/audio/speech')
  assert.equal(studioSpeechEndpoint('http://127.0.0.1:8080/proxy/v1/').pathname, '/proxy/v1/audio/speech')
  assert.throws(() => studioSpeechEndpoint('http://speech.example.com/v1'), /HTTPS/)
  assert.equal(validateSpeechRequest({ ...request, voice: ' ' }, [provider]).voice, '')
  assert.throws(() => validateSpeechRequest({ ...request, voice: '\u0000' }, [provider]), /control characters/)
  assert.throws(() => validateSpeechRequest({ ...request, model: 'tts-1' }, [provider]), /provider/)
  assert.throws(() => validateSpeechRequest({ ...request, text: 'x'.repeat(4097) }, [provider]), /4096/)
})

test('speech defaults only known models and keeps unknown model voices model-specific', () => {
  assert.equal(defaultStudioSpeechVoice('seed-tts-2.0', 'ark-agent-plan'), DEFAULT_ARK_AGENT_PLAN_SPEAKER)
  assert.equal(defaultStudioSpeechVoice('gpt-4o-mini-tts', 'openai-speech'), 'alloy')
  assert.equal(defaultStudioSpeechVoice('vendor/custom-tts', 'new-api'), '')
  assert.equal(normalizeStudioSpeechVoice('alloy', 'seed-tts-2.0', 'ark-agent-plan'), DEFAULT_ARK_AGENT_PLAN_SPEAKER)
  assert.equal(normalizeStudioSpeechVoice(DEFAULT_ARK_AGENT_PLAN_SPEAKER, 'gpt-4o-mini-tts', 'openai-speech'), 'alloy')
  assert.equal(normalizeStudioSpeechVoice('', 'gpt-4o-mini-tts', 'openai-speech'), '')
  assert.equal(normalizeStudioSpeechVoice('speaker_custom', 'vendor/custom-tts', 'new-api'), 'speaker_custom')
})

test('speech accepts a custom voice ID for a configured compatible model', () => {
  const compatible = {
    ...provider,
    audioAdapter: 'new-api',
    apiProtocol: 'anthropic'
  }
  const custom = validateSpeechRequest({ ...request, voice: 'zh_female_custom_model_voice' }, [compatible])
  assert.equal(custom.voice, 'zh_female_custom_model_voice')
})

test('speech allows an empty voice and omits the voice field from the provider request', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  let body
  const service = createStudioAudioService(folder, () => [provider], async (_url, options) => {
    body = JSON.parse(options.body)
    return new Response(bytes)
  })
  const asset = await service.generate({ ...request, voice: '' })

  assert.deepEqual(body, { model: request.model, input: request.text, response_format: 'mp3' })
  assert.equal(asset.generation.voice, '')
  const restored = await createStudioAudioService(folder, () => [provider]).list()
  assert.equal(restored.assets[0].generation.voice, '')
})

test('speech persists a playable asset and supports byte ranges without double submitting', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const calls = []
  const service = createStudioAudioService(folder, () => [provider], async (url, options) => {
    calls.push({ url: String(url), options })
    return new Response(bytes)
  })
  const asset = await service.generate(request)
  assert.deepEqual(asset.generation, { providerId: request.providerId, model: request.model, text: request.text, voice: request.voice })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/speech')
  assert.deepEqual(JSON.parse(calls[0].options.body), { model: request.model, input: request.text, voice: request.voice, response_format: 'mp3' })
  const reloaded = createStudioAudioService(folder, () => [provider], () => { throw new Error('must not resubmit') })
  assert.deepEqual(await reloaded.list(), { assets: [asset], runningIds: [], jobs: [] })
  assert.deepEqual(await reloaded.generate(request), asset)
  const response = await reloaded.serve(new Request(asset.src, { headers: { Range: 'bytes=1-3' } }))
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('Content-Range'), 'bytes 1-3/8')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(1, 4))
  assert.equal((await reloaded.serve(new Request('creative-audio://asset/invalid'))).status, 404)
})

test('canvas speech assets retain their project folder', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const service = createStudioAudioService(folder, () => [provider], async () => new Response(bytes))
  const asset = await service.generate({ ...request, folder: 'Project Aurora' })

  assert.equal(asset.folder, 'Project Aurora')
  const restored = await createStudioAudioService(folder, () => [provider]).list()
  assert.equal(restored.assets[0].folder, 'Project Aurora')
})

test('New API speech uses the configured gateway key independently of the chat protocol', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const gateway = { ...provider, baseUrl: 'http://localhost:3000/proxy/v1', apiProtocol: 'anthropic', audioAdapter: 'new-api' }
  const service = createStudioAudioService(folder, () => [gateway], async (url, options) => {
    assert.equal(String(url), 'http://localhost:3000/proxy/v1/audio/speech')
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${provider.apiKey}`)
    assert.deepEqual(JSON.parse(options.body), { model: request.model, input: request.text, voice: request.voice, response_format: 'mp3' })
    return new Response(bytes)
  })
  const asset = await service.generate(request)
  assert.equal(asset.id, id)
  assert.throws(() => validateSpeechRequest(request, [{ ...gateway, audioAdapter: undefined }]), /Select a speech protocol/)
})

test('Ark Agent Plan TTS uses the Plan endpoint, configured model, and inference API key', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const arkPlan = {
    ...provider,
    id: 'ark-plan',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiProtocol: 'anthropic',
    audioAdapter: 'ark-agent-plan',
    models: ['seed-tts-2.0'],
    modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true } }
  }
  const planRequest = { ...request, providerId: arkPlan.id, model: arkPlan.models[0], voice: 'zh_female_speaker_id' }
  const calls = []
  const service = createStudioAudioService(folder, () => [arkPlan], async (url, options) => {
    calls.push({ url: String(url), options })
    const jsonChunks = [
      JSON.stringify({ code: 0, data: bytes.subarray(0, 4).toString('base64') }),
      JSON.stringify({ code: 0, data: bytes.subarray(4).toString('base64') }),
      JSON.stringify({ code: 20_000_000 })
    ]
    const body = new ReadableStream({
      start (controller) {
        for (const chunk of jsonChunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      }
    })
    return new Response(body, { headers: { 'Content-Type': 'application/json' } })
  })

  const asset = await service.generate(planRequest)
  assert.equal(asset.id, id)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional')
  assert.equal(new Headers(calls[0].options.headers).get('x-api-key'), provider.apiKey)
  assert.equal(new Headers(calls[0].options.headers).get('x-api-resource-id'), 'seed-tts-2.0')
  assert.equal(new Headers(calls[0].options.headers).get('authorization'), null)
  assert.equal(new Headers(calls[0].options.headers).get('x-api-request-id'), null)
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    req_params: {
      text: planRequest.text,
      speaker: planRequest.voice,
      audio_params: { format: 'mp3', sample_rate: 24_000, enable_timestamp: false }
    }
  })
  assert.equal((await service.list()).assets[0].generation.voice, planRequest.voice)
  assert.throws(() => validateSpeechRequest(planRequest, [{ ...arkPlan, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }]), /requires a Volcengine Ark/)
})

test('Ark Agent Plan TTS omits speaker when the user leaves voice blank', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const arkPlan = {
    ...provider,
    id: 'ark-plan',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiProtocol: 'anthropic',
    audioAdapter: 'ark-agent-plan',
    models: ['seed-tts-2.0'],
    modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true } }
  }
  let body
  const jsonChunks = [
    JSON.stringify({ code: 0, data: bytes.toString('base64') }),
    JSON.stringify({ code: 20_000_000 })
  ]
  const service = createStudioAudioService(folder, () => [arkPlan], async (_url, options) => {
    body = JSON.parse(options.body)
    return new Response(new ReadableStream({
      start (controller) {
        for (const chunk of jsonChunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      }
    }))
  })

  const asset = await service.generate({ ...request, providerId: arkPlan.id, model: arkPlan.models[0], voice: '' })
  assert.deepEqual(body, {
    req_params: {
      text: request.text,
      audio_params: { format: 'mp3', sample_rate: 24_000, enable_timestamp: false }
    }
  })
  assert.equal(asset.generation.voice, '')
})

test('Ark Agent Plan HTTP errors expose their trace ID but not provider response bodies', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const arkPlan = {
    ...provider,
    id: 'ark-plan',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiProtocol: 'anthropic',
    audioAdapter: 'ark-agent-plan',
    models: ['seed-tts-2.0'],
    modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true } }
  }
  const planRequest = { ...request, providerId: arkPlan.id, model: arkPlan.models[0], voice: 'zh_female_speaker_id' }
  const service = createStudioAudioService(folder, () => [arkPlan], async () => new Response('provider-private-body', {
    status: 404,
    headers: { 'x-tt-logid': 'trace-123' }
  }))

  await assert.rejects(service.generate(planRequest), { message: 'Ark Agent Plan TTS generation failed (HTTP 404, logid trace-123).' })
  assert.doesNotMatch((await service.list()).jobs[0].error, /provider-private-body/)
})

test('Ark Agent Plan service errors include sanitized provider detail and an account hint', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const arkPlan = {
    ...provider,
    id: 'ark-plan',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    apiKey: 'private-api-key',
    apiProtocol: 'anthropic',
    audioAdapter: 'ark-agent-plan',
    models: ['seed-tts-2.0'],
    modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true } }
  }
  const planRequest = { ...request, providerId: arkPlan.id, model: arkPlan.models[0], voice: DEFAULT_ARK_AGENT_PLAN_SPEAKER }
  const body = new ReadableStream({
    start (controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ code: 55_000_000, message: 'speaker resource mismatch\nprivate-api-key' })))
      controller.close()
    }
  })
  const service = createStudioAudioService(folder, () => [arkPlan], async () => new Response(body, {
    headers: { 'x-tt-logid': 'trace-550' }
  }))

  await assert.rejects(service.generate(planRequest), { message: 'Ark Agent Plan TTS failed (code 55000000: speaker resource mismatch [redacted], logid trace-550).' })

  const noMessageFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(noMessageFolder, { recursive: true, force: true }))
  const noMessage = createStudioAudioService(noMessageFolder, () => [arkPlan], async () => new Response(JSON.stringify({ code: 55_000_000 })))
  await assert.rejects(noMessage.generate(planRequest), /confirm TTS is enabled and the speaker ID exists, is active, and is authorized for seed-tts-2\.0/)
})

test('older title-only speech remains available without inferred generation settings', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  await fs.writeFile(path.join(folder, `${id}.mp3`), bytes)
  await fs.writeFile(path.join(folder, `${id}.title`), 'Legacy clip')
  const service = createStudioAudioService(folder, () => [provider])
  const { assets } = await service.list()
  assert.deepEqual(assets, [{ id, title: 'Legacy clip', src: `creative-audio://asset/${id}` }])
})

test('failed or invalid speech does not stay in the library or expose provider response text', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const failed = createStudioAudioService(folder, () => [provider], async () => new Response('fixture-key', { status: 401 }))
  await assert.rejects(failed.generate(request), { message: 'Speech generation failed (HTTP 401).' })
  assert.deepEqual((await failed.list()).jobs, [{ id, title: 'Voice-over', status: 'error', error: 'Speech generation failed (HTTP 401).' }])
  const invalid = createStudioAudioService(folder, () => [provider], async () => new Response('This is not MP3'))
  await assert.rejects(invalid.generate(request), /did not return an MP3/)
  assert.deepEqual(await invalid.list(), {
    assets: [], runningIds: [], jobs: [{ id, title: 'Voice-over', status: 'error', error: 'The speech provider did not return an MP3 file.' }]
  })
})

test('the same service exposes in-flight speech to the shared queue before it is an asset', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  let respond
  const response = new Promise(resolve => { respond = resolve })
  const service = createStudioAudioService(folder, () => [provider], () => response)
  const generation = service.generate(request)
  assert.deepEqual(await service.list(), { assets: [], runningIds: [id], jobs: [{ id, title: 'Voice-over', status: 'running' }] })
  respond(new Response(bytes))
  const asset = await generation
  assert.deepEqual(await service.list(), { assets: [asset], runningIds: [], jobs: [{ id, title: 'Voice-over', status: 'success' }] })
})
