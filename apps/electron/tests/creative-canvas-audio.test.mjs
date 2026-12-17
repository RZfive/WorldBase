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
    audioAdapter: 'openai-speech',
    models: ['seed-tts-2.0'],
    modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true, audioAdapter: 'ark-agent-plan' } }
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
  assert.deepEqual((await failed.list()).jobs, [{ id, title: 'Voice-over', status: 'error', providerId: request.providerId, error: 'Speech generation failed (HTTP 401).' }])
  const invalid = createStudioAudioService(folder, () => [provider], async () => new Response('This is not MP3'))
  await assert.rejects(invalid.generate(request), /did not return an MP3/)
  assert.deepEqual(await invalid.list(), {
    assets: [], runningIds: [], jobs: [{ id, title: 'Voice-over', status: 'error', providerId: request.providerId, error: 'The speech provider did not return an MP3 file.' }]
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

test('a metered speech response keeps repair manual, uses a fresh key on the same provider, and never exposes the failed request', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const config = { ...provider }
  const attempts = []
  const service = createStudioAudioService(folder, () => [config], async (_url, options) => {
    attempts.push({ auth: new Headers(options.headers).get('authorization'), body: JSON.parse(options.body) })
    return attempts.length === 1 ? Response.json({ usage: { tokens: 2 }, error: {
      param: 'voice', message: `Invalid value. ${request.text} ${provider.apiKey}`
    } }, { status: 422 }) : new Response(bytes)
  })
  await assert.rejects(service.generate({ ...request, voice: 'wrong', folder: 'Movie' }), /HTTP 422/)
  const job = (await service.list()).jobs[0]
  assert.equal(job.canRetry, true)
  assert.equal(job.repair, 'voice')
  assert.equal(JSON.stringify(job).includes(request.text), false)
  assert.equal(JSON.stringify(job).includes(provider.apiKey), false)
  assert.deepEqual(await fs.readdir(folder), [])
  await assert.rejects(createStudioAudioService(folder, () => [config]).retry(id), /not available/)
  await assert.rejects(service.retry(id, 'duration'), /does not match/)
  await assert.rejects(service.retry(id, { voice: 'nova' }), /does not match/)
  config.baseUrl = 'https://different.example.com/v1'
  await assert.rejects(service.retry(id, 'voice'), /provider URL/)
  assert.equal(attempts.length, 1)
  config.baseUrl = provider.baseUrl
  config.apiKey = 'rotated-key'
  const retry = service.retry(id, 'voice')
  await assert.rejects(service.retry(id, 'voice'), /not available/)
  const asset = await retry
  assert.equal(asset.id, id)
  assert.equal(asset.folder, 'Movie')
  assert.equal(attempts.length, 2)
  assert.equal(attempts[1].auth, 'Bearer rotated-key')
  assert.deepEqual(attempts[1].body, { ...attempts[0].body, voice: 'alloy' })
  assert.deepEqual((await service.list()).jobs, [{ id, title: request.title, status: 'success' }])
  await assert.rejects(service.retry(id), /not available/)
})

test('transient speech failures allow an unchanged retry, never an invented repair or an automatic submission', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const attempts = []
  const service = createStudioAudioService(folder, () => [provider], async (_url, options) => {
    attempts.push(options.body)
    return attempts.length === 1 ? new Response('Invalid voice', { status: 429 }) : new Response(bytes)
  })
  await assert.rejects(service.generate(request), /HTTP 429/)
  const job = (await service.list()).jobs[0]
  assert.equal(job.canRetry, true)
  assert.equal(job.repair, undefined)
  await assert.rejects(service.retry(id, 'voice'), /does not match/)
  assert.equal(attempts.length, 1)
  await service.retry(id)
  assert.deepEqual(attempts, [attempts[0], attempts[0]])
})

test('speech defaults are only suggested when the rejected speaker can actually change', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const ark = { ...provider, audioAdapter: 'ark-agent-plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    models: ['seed-tts-2.0'], modelCapabilities: { 'seed-tts-2.0': { audioGeneration: true } } }
  const speakers = []
  const service = createStudioAudioService(folder, () => [ark], async (_url, options) => {
    speakers.push(JSON.parse(options.body).req_params.speaker)
    return Response.json({ code: 55_000_000, message: `speaker resource mismatch ${request.text}` })
  })
  await assert.rejects(service.generate({ ...request, model: ark.models[0] }), /speaker resource mismatch \[redacted\]/)
  assert.equal((await service.list()).jobs[0].repair, 'voice')
  await assert.rejects(service.retry(id, 'voice'), /speaker resource mismatch/)
  assert.deepEqual(speakers, ['alloy', DEFAULT_ARK_AGENT_PLAN_SPEAKER])
  assert.equal((await service.list()).jobs[0].repair, undefined)
  await assert.rejects(service.retry(id, 'voice'), /not available/)
})

test('speech ignores unrelated errors and omits a rejected optional voice field for an unknown model', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const model = 'custom-tts'
  const gateway = { ...provider, audioAdapter: 'new-api', models: [model], modelCapabilities: { [model]: { audioGeneration: true } } }
  const sent = []
  const service = createStudioAudioService(folder, () => [gateway], async (_url, options) => {
    sent.push(JSON.parse(options.body))
    if (sent.length === 1) return Response.json({ error: { param: 'input', message: 'Invalid voice.' } }, { status: 400 })
    if (sent.length === 2) return Response.json({ error: { param: 'voice', code: 'unsupported_parameter' } }, { status: 400 })
    return new Response(bytes)
  })
  await assert.rejects(service.generate({ ...request, model }), /HTTP 400/)
  assert.equal((await service.list()).jobs[0].canRetry, undefined)
  const asset = await service.generate({ ...request, model })
  assert.equal(asset.autoRepair, 'voice')
  assert.equal((await service.list()).jobs[0].autoRepair, 'voice')
  assert.equal(asset.generation.voice, '')
  assert.equal('voice' in sent[2], false)
})

test('an unaccepted voice is corrected once, then reused only for the matching speech account, provider, model and original voice', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const bad = 'private-custom-voice'
  const config = { ...provider, models: [...provider.models, 'tts-1'] }
  const sent = []
  function service () {
    return createStudioAudioService(folder, () => [config], async (_url, options) => {
      sent.push(JSON.parse(options.body))
      if (sent.length === 1) return Response.json({ error: { param: 'voice', message: 'Invalid value' } }, { status: 422 })
      return new Response(bytes)
    })
  }
  const first = service()
  const original = { ...request, voice: bad }
  const asset = await first.generate(original)
  assert.equal(asset.id, id)
  assert.equal(asset.autoRepair, 'voice')
  assert.equal(asset.generation.voice, 'alloy')
  assert.deepEqual(sent[1], { ...sent[0], voice: 'alloy' })
  assert.deepEqual((await first.list()).jobs.map(job => [job.id, job.status, job.autoRepair]), [[id, 'success', 'voice']])
  const cache = await fs.readFile(path.join(folder, 'confirmed-repairs-v1.json'), 'utf8')
  assert.match(cache, /^\["[a-f0-9]{64}"\]$/)
  const restored = service()
  assert.deepEqual(await restored.generate(original), asset)
  assert.equal(sent.length, 2)
  const nextId = n => id.slice(0, -1) + n
  await restored.generate({ ...original, id: nextId(2), text: 'Another line.' })
  await restored.generate({ ...original, id: nextId(3), voice: 'new-voice' })
  await restored.generate({ ...original, id: nextId(4), model: 'tts-1' })
  config.baseUrl = 'https://other.example.com/v1'
  await restored.generate({ ...original, id: nextId(5) })
  config.baseUrl = provider.baseUrl
  config.id = 'another'
  await restored.generate({ ...original, id: nextId(6), providerId: config.id })
  config.id = provider.id
  config.apiKey = 'other-key'
  const otherAccount = await restored.generate({ ...original, id: nextId(7) })
  assert.equal(otherAccount.autoRepair, undefined)
  config.apiKey = provider.apiKey
  await restored.generate({ ...original, id: nextId(8) })
  assert.deepEqual(sent.map(data => data.voice), [bad, 'alloy', 'alloy', 'new-voice', bad, bad, bad, bad, 'alloy'])
  assert.doesNotMatch(JSON.stringify(await restored.list()), /fixture-key|other-key/)
})

test('no automatic speech replay after an ambiguous or failed correction, and no learning without a valid asset', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-speech-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const sent = []
  let evidence = {}
  const service = createStudioAudioService(folder, () => [provider], async (_url, options) => {
    sent.push(JSON.parse(options.body).voice)
    return Response.json({ error: { param: 'voice', message: 'Invalid voice' }, ...evidence }, { status: 400 })
  })
  const input = { ...request, voice: 'bad' }
  await assert.rejects(service.generate(input), /HTTP 400/)
  assert.deepEqual(sent, ['bad', 'alloy'])
  evidence = { task_id: 'already-started' }
  await assert.rejects(service.generate(input), /HTTP 400/)
  assert.deepEqual(sent, ['bad', 'alloy', 'bad'])
  assert.deepEqual(await fs.readdir(folder), [])
})
