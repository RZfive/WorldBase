import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { createStudioAudioService, studioSpeechEndpoint, validateSpeechRequest } from '../electron/main-process/creative-canvas-audio.ts'

const id = '0424ace3-e528-44bd-b395-9d6c39bc9841'
const provider = { id: 'openai', models: ['gpt-4o-mini-tts'], baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture-key' }
const request = { id, providerId: provider.id, model: provider.models[0], title: 'Voice-over', text: 'Start here.', voice: 'alloy' }
const bytes = Buffer.from([73, 68, 51, 4, 0, 0, 0, 1])

test('speech only uses the selected configured provider and supported voice and model', () => {
  assert.equal(studioSpeechEndpoint('https://api.openai.com').href, 'https://api.openai.com/v1/audio/speech')
  assert.equal(studioSpeechEndpoint('http://127.0.0.1:8080/proxy/v1/').pathname, '/proxy/v1/audio/speech')
  assert.throws(() => studioSpeechEndpoint('http://speech.example.com/v1'), /HTTPS/)
  assert.throws(() => validateSpeechRequest({ ...request, voice: 'custom' }, [provider]), /voice/)
  assert.throws(() => validateSpeechRequest({ ...request, model: 'tts-1' }, [provider]), /provider/)
  assert.throws(() => validateSpeechRequest({ ...request, text: 'x'.repeat(4097) }, [provider]), /4096/)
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
