import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MAX_VIDEO_REFERENCE_IMAGES, MAX_VIDEO_REFERENCE_VIDEOS } from '@worldbase/creative-canvas/contracts/creative-canvas-video'
import './register-ts-hooks.mjs'

const {
  CreativeCanvasVideoService,
  creativeCanvasVideoPollDelayMs,
  registerCreativeCanvasVideoIpc,
  registerCreativeCanvasVideoProtocol
} = await import('../electron/main-process/creative-canvas-video.ts')

const MODEL = 'doubao-seedance-1-0-pro-250528'
const LEGACY_FAST_MODEL = 'doubao-seedance-1-0-pro-fast-251015'
const MODERN_MODEL = 'doubao-seedance-2-0-260128'
const FAST_MODEL = 'doubao-seedance-2-0-fast-260128'
const NEW_MODEL = 'doubao-seedance-2-5-260628'
const ENDPOINT_MODEL = 'ep-video-test'
const API_KEY = 'ark-secret-key-that-must-never-leak'
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])
const MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32
])
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9])
const JPEG_URL = `data:image/jpeg;base64,${JPEG.toString('base64')}`

function providers (baseUrl = 'https://ark.cn-beijing.volces.com/api/v3') {
  return {
    activeProviderId: 'ark-primary',
    enabledProviderIds: ['ark-primary'],
    providers: [{
      id: 'ark-primary',
      name: 'Ark',
      baseUrl,
      apiKey: API_KEY,
      models: [MODEL, LEGACY_FAST_MODEL, MODERN_MODEL, FAST_MODEL, NEW_MODEL, ENDPOINT_MODEL],
      activeModel: MODEL
    }]
  }
}

function videoReferenceProviders (capability = true) {
  const config = providers()
  config.providers[0].modelCapabilities = {
    [MODERN_MODEL]: { videoGeneration: true, ...(capability === undefined ? {} : { videoReferenceInput: capability }) },
    [NEW_MODEL]: { videoGeneration: true, ...(capability === undefined ? {} : { videoReferenceInput: capability }) }
  }
  return config
}

function request (overrides = {}) {
  return {
    id: 'job-1',
    projectId: 'project-1',
    nodeId: 'node-1',
    providerId: 'ark-primary',
    model: MODEL,
    prompt: 'The camera slowly pushes toward the subject.',
    sourceDataUrl: PNG_URL,
    duration: 5,
    ...overrides
  }
}

function service (userDataPath, fetchImpl, overrides = {}) {
  return new CreativeCanvasVideoService({
    userDataPath,
    getProviders: () => providers(),
    fetch: fetchImpl,
    autoSchedule: false,
    now: () => Date.parse('2026-12-06T00:00:00.000Z'),
    logger: { warn () {}, error () {} },
    ...overrides
  })
}

async function tempUserData (context) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-creative-video-'))
  context?.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

function storagePath (userData, ...parts) {
  return path.join(userData, 'creative-canvas-video', ...parts)
}

function postBodies (calls) {
  return calls.filter(call => call.init.method === 'POST').map(call => JSON.parse(call.init.body))
}

function imageContent (role, url) {
  return { type: 'image_url', image_url: { url }, role }
}

async function waitFor (predicate, timeoutMs = 2_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for test condition.')
}

function json (body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function successfulFetch (calls, options = {}) {
  let polls = 0
  return async (url, init = {}) => {
    const value = String(url)
    calls.push({ url: value, init })
    if (options.submitError) return options.submitError
    if (value.endsWith('/contents/generations/tasks') && init.method === 'POST') {
      return json({ id: 'task-123' })
    }
    if (value.endsWith('/contents/generations/tasks/task-123')) {
      polls += 1
      if (polls < (options.runningPolls ?? 1)) return json({ status: 'running' })
      if (options.failTask) {
        return json({ status: 'failed', error: { message: options.failTask } })
      }
      return json({
        status: 'succeeded',
        content: { video_url: 'https://cdn.example.com/generated/video.mp4' }
      })
    }
    if (value === 'https://cdn.example.com/generated/video.mp4') {
      return new Response(MP4, {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(MP4.byteLength)
        }
      })
    }
    throw new Error(`Unexpected fetch URL: ${value}`)
  }
}

test('poll pacing is exponential and bounded', () => {
  const delays = Array.from({ length: 8 }, (_, index) => creativeCanvasVideoPollDelayMs(index + 1, 2_000, 30_000))
  assert.deepEqual(delays, [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000])
})

test('video jobs retain their project folder after restart', async context => {
  const userData = await tempUserData(context)
  const video = service(userData, successfulFetch([]))
  const submitted = await video.submit(request({ folder: 'Project Aurora' }))

  assert.equal(submitted.folder, 'Project Aurora')
  const persisted = JSON.parse(await fs.readFile(storagePath(userData, 'jobs', 'job-1.json'), 'utf8'))
  assert.equal(persisted.folder, 'Project Aurora')

  const restored = await service(userData, successfulFetch([])).list()
  assert.equal(restored[0].folder, 'Project Aurora')
})

test('disabling a provider stops new submissions and retries without losing an accepted video', async context => {
  const userData = await tempUserData(context)
  const config = providers()
  const calls = []
  const video = service(userData, successfulFetch(calls), { getProviders: () => config })
  await video.submit(request())
  await video.processJobNow('job-1')
  config.providers.push({ ...config.providers[0], id: 'other' })
  config.activeProviderId = 'other'
  config.enabledProviderIds = ['other']
  await assert.rejects(video.submit(request({ id: 'job-2' })), /disabled/)
  await video.processJobNow('job-1')
  await video.processJobNow('job-1')
  assert.equal((await video.list())[0].status, 'success')
  await assert.rejects(video.retry('job-1'), /disabled/)
  assert.equal(postBodies(calls).length, 1)
})

test('New API uses the video-generation route, restores its task and downloads a signed result without the API key', async context => {
  const userData = await tempUserData(context)
  const baseUrl = 'https://gateway.example.test/proxy/v1'
  const config = providers(baseUrl + '/')
  config.providers[0].videoAdapter = 'openai-compatible'
  config.providers[0].modelCapabilities = { [ENDPOINT_MODEL]: { videoGeneration: true, videoAdapter: 'new-api' } }
  config.providers[0].apiProtocol = 'anthropic'
  const endpoint = `${baseUrl}/video/generations`
  const cdnUrl = 'https://cdn.example.com/generated.mp4?signature=fixture'
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, init })
    if (url === endpoint) return json({ task_id: 'task-new-api', status: 'queued' }, 202)
    if (url === `${endpoint}/task-new-api`) {
      return json({ code: 'success', data: { task_id: 'task-new-api', status: 'SUCCESS', result_url: cdnUrl } })
    }
    assert.equal(url, cdnUrl)
    return new Response(MP4, { headers: { 'Content-Type': 'video/mp4' } })
  }
  const video = service(userData, fetcher, { getProviders: () => config })
  await video.submit(request({ model: ENDPOINT_MODEL, duration: 7, ratio: '9:16', resolution: '720p', seed: 0 }))
  await video.processJobNow('job-1')

  const resumed = service(userData, fetcher, { getProviders: () => config })
  assert.equal((await resumed.list())[0].remoteId, 'task-new-api')
  await resumed.processJobNow('job-1')
  const [job] = await resumed.list()
  assert.equal(job.status, 'success')
  assert.equal(job.src, 'creative-video://asset/job-1')
  assert.deepEqual(await fs.readFile(storagePath(userData, 'assets', 'job-1.mp4')), MP4)
  assert.deepEqual(calls.map(({ url, init }) => [init.method, url]), [
    ['POST', endpoint], ['GET', `${endpoint}/task-new-api`], ['GET', cdnUrl]
  ])
  assert.deepEqual(postBodies(calls), [{
    model: ENDPOINT_MODEL, prompt: request().prompt, image: PNG_URL, duration: 7,
    width: 720, height: 1280, seed: 0, response_format: 'url'
  }])
  assert.deepEqual(calls.map(({ init }) => new Headers(init.headers).get('authorization')), [`Bearer ${API_KEY}`, `Bearer ${API_KEY}`, null])
})

test('OpenAI-compatible video uses multipart and downloads authenticated content across a CDN redirect', async context => {
  const userData = await tempUserData(context)
  const config = providers('https://api.example.test')
  config.providers[0].videoAdapter = 'openai-compatible'
  const endpoint = 'https://api.example.test/v1/videos'
  const cdnUrl = 'https://cdn.example.com/openai-video.mp4'
  const calls = []
  const video = service(userData, async (url, init) => {
    calls.push({ url, init })
    if (url === endpoint) return json({ id: 'video_123', status: 'queued' })
    if (url === `${endpoint}/video_123`) return json({ id: 'video_123', status: 'completed' })
    if (url === `${endpoint}/video_123/content`) return new Response(null, { status: 302, headers: { Location: cdnUrl } })
    assert.equal(url, cdnUrl)
    assert.match(new Headers(init.headers).get('accept'), /application\/octet-stream/)
    return new Response(MP4, { headers: { 'Content-Type': 'application/octet-stream' } })
  }, { getProviders: () => config })

  await assert.rejects(video.submit(request()), /4, 8 or 12 seconds/)
  await assert.rejects(video.submit(request({ duration: 8, lastFrameDataUrl: JPEG_URL })), /single first-frame image/)
  assert.equal(calls.length, 0)
  await video.submit(request({ model: ENDPOINT_MODEL, duration: 8, ratio: '16:9' }))
  for (let attempt = 0; attempt < 2; attempt += 1) await video.processJobNow('job-1')
  const [job] = await video.list()
  assert.equal(job.status, 'success')
  assert.equal(job.mime, 'video/mp4')
  assert.deepEqual(calls.map(call => call.url), [endpoint, `${endpoint}/video_123`, `${endpoint}/video_123/content`, cdnUrl])
  const { body, headers } = calls[0].init
  assert.ok(body instanceof FormData)
  assert.equal(body.get('model'), ENDPOINT_MODEL)
  assert.equal(body.get('prompt'), request().prompt)
  assert.equal(body.get('seconds'), '8')
  assert.equal(body.get('size'), '1280x720')
  assert.equal(body.get('input_reference').type, 'image/png')
  assert.deepEqual(Buffer.from(await body.get('input_reference').arrayBuffer()), PNG)
  assert.equal(new Headers(headers).get('content-type'), null)
  assert.deepEqual(calls.map(({ init }) => new Headers(init.headers).get('authorization')), Array(3).fill(`Bearer ${API_KEY}`).concat(null))
})

function happyWanProviders (baseUrl = 'https://api.maaswan.cn/v1') {
  const config = providers(baseUrl)
  const provider = config.providers[0]
  provider.videoAdapter = 'openai-compatible'
  provider.models.push('happywan', 'happywan-prime')
  provider.modelCapabilities = {
    happywan: { videoGeneration: true },
    'happywan-prime': { videoGeneration: true }
  }
  return config
}

for (const { baseUrl, input, images, expected } of [
  {
    baseUrl: 'https://maaswan.cn',
    input: request({ model: 'happywan', duration: undefined, sourceDataUrl: undefined }),
    images: [],
    expected: { duration: 4, resolution: '720P', ratio: '16:9' }
  },
  {
    baseUrl: 'https://api.maaswan.cn/v1',
    input: request({
      model: 'happywan-prime', duration: 5, resolution: '1080p', ratio: '9:16',
      generateAudio: false, lastFrameDataUrl: JPEG_URL
    }),
    images: [imageContent('first_frame', PNG_URL), imageContent('last_frame', JPEG_URL)],
    expected: { duration: 5, resolution: '1080P', ratio: '9:16', generate_audio: false }
  },
  {
    baseUrl: 'https://www.maaswan.cn/v1',
    input: request({
      model: 'happywan', duration: 30, sourceDataUrl: undefined, referenceImageDataUrls: [PNG_URL, JPEG_URL]
    }),
    images: [imageContent('reference_image', PNG_URL), imageContent('reference_image', JPEG_URL)],
    expected: { duration: 30, resolution: '720P', ratio: '16:9' }
  }
]) {
  test(`MaaSWan ${input.model} with ${images.length} images submits JSON once, polls and downloads output.video_url without cross-origin credentials`, async context => {
    const userData = await tempUserData(context)
    const config = happyWanProviders(baseUrl)
    const endpoint = `${new URL(baseUrl).origin}/v1/videos`
    const cdnUrl = 'https://cdn.example.test/clip.mp4?signature=fixture'
    const calls = []
    const video = service(userData, async (url, init) => {
      calls.push({ url, init })
      if (url === endpoint) return json({ id: 'video_123' }, 202)
      if (url === `${endpoint}/video_123`) {
        if (calls.length === 2) return json({ status: 'running' })
        return json({ status: 'succeeded', output: { video_url: cdnUrl } })
      }
      return new Response(MP4, { headers: { 'Content-Type': 'video/mp4' } })
    }, { getProviders: () => config })

    await video.submit(input)
    await video.processJobNow(input.id)
    assert.equal((await video.list())[0].remoteId, 'video_123')
    await video.processJobNow(input.id)
    assert.equal((await video.list())[0].status, 'running')
    await video.processJobNow(input.id)

    assert.deepEqual(calls.map(({ url, init }) => [init.method, url]), [
      ['POST', endpoint], ['GET', `${endpoint}/video_123`], ['GET', `${endpoint}/video_123`], ['GET', cdnUrl]
    ])
    assert.deepEqual(calls.map(({ init }) => new Headers(init.headers).get('authorization')), [
      `Bearer ${API_KEY}`, `Bearer ${API_KEY}`, `Bearer ${API_KEY}`, null
    ])
    assert.equal(new Headers(calls[0].init.headers).get('content-type'), 'application/json')
    assert.deepEqual(postBodies(calls), [{
      model: input.model,
      content: [{ type: 'text', text: input.prompt }, ...images],
      ...expected
    }])
    const [job] = await video.list()
    assert.equal(job.status, 'success')
    assert.equal(job.src, 'creative-video://asset/job-1')
  })
}

test('MaaSWan does not resubmit a rejected JSON request as multipart', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, async (url, init) => {
    calls.push({ url, init })
    return json({ error: { message: "invalid character '-' in numeric literal" } }, 400)
  }, { getProviders: happyWanProviders })
  await video.submit(request({ model: 'happywan', duration: 4 }))
  await video.processJobNow('job-1')
  await video.processJobNow('job-1')
  assert.equal(calls.length, 1)
  assert.equal(postBodies(calls)[0].model, 'happywan')
  assert.equal((await video.list())[0].status, 'error')
})

for (const [scenario, output] of [
  ['missing', undefined],
  ['unsafe', { video_url: 'http://cdn.example.test/clip.mp4' }]
]) {
  test(`MaaSWan fails with ${scenario} output.video_url without trying /content`, async context => {
    const userData = await tempUserData(context)
    const calls = []
    const video = service(userData, async (url, init) => {
      calls.push([init.method, url])
      if (init.method === 'POST') return json({ id: 'video_123' }, 202)
      return json({ status: 'succeeded', output })
    }, { getProviders: happyWanProviders })
    await video.submit(request({ model: 'happywan', duration: 4 }))
    await video.processJobNow('job-1')
    await video.processJobNow('job-1')
    assert.deepEqual(calls, [
      ['POST', 'https://api.maaswan.cn/v1/videos'], ['GET', 'https://api.maaswan.cn/v1/videos/video_123']
    ])
    assert.equal((await video.list())[0].status, 'error')
  })
}

for (const [host, model] of [['notmaaswan.cn', 'happywan'], ['api.maaswan.cn', ENDPOINT_MODEL]]) {
  test(`OpenAI-compatible video keeps multipart for ${model} at ${host}`, async context => {
    const userData = await tempUserData(context)
    const config = happyWanProviders(`https://${host}`)
    const calls = []
    const video = service(userData, async (url, init) => {
      calls.push(init)
      return json({ id: 'video_123' }, 202)
    }, { getProviders: () => config })
    await video.submit(request({ model, duration: 4 }))
    await video.processJobNow('job-1')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].body instanceof FormData)
    assert.equal(calls[0].body.get('model'), model)
  })
}

test('a temporary video download 404 re-polls for a fresh URL and saves the completed video locally', async context => {
  const userData = await tempUserData(context)
  let polls = 0
  const downloads = []
  const video = service(userData, async (url, init = {}) => {
    if (String(url).endsWith('/contents/generations/tasks') && init.method === 'POST') return json({ id: 'task-123' })
    if (String(url).endsWith('/contents/generations/tasks/task-123')) {
      polls += 1
      return json({ status: 'succeeded', content: { video_url: `https://cdn.example.com/video-${polls}.mp4` } })
    }
    downloads.push(String(url))
    if (polls === 1) return new Response('not ready', { status: 404 })
    return new Response(MP4, { headers: { 'Content-Type': 'video/mp4' } })
  })

  await video.submit(request({ sourceDataUrl: undefined }))
  await video.processJobNow('job-1')
  await video.processJobNow('job-1')
  const deferred = (await video.list())[0]
  assert.equal(deferred.status, 'running')
  assert.equal(deferred.error, undefined)
  assert.equal(JSON.parse(await fs.readFile(storagePath(userData, 'jobs', 'job-1.json'), 'utf8')).phase, 'polling')
  assert.deepEqual(downloads, ['https://cdn.example.com/video-1.mp4'])

  await video.processJobNow('job-1')
  const completed = (await video.list())[0]
  assert.equal(completed.status, 'success')
  assert.equal(completed.src, 'creative-video://asset/job-1')
  assert.deepEqual(downloads, ['https://cdn.example.com/video-1.mp4', 'https://cdn.example.com/video-2.mp4'])
  assert.deepEqual(await fs.readFile(storagePath(userData, 'assets', 'job-1.mp4')), MP4)
})

test('OpenAI-compatible video downloads a provider-supplied direct video URL', async context => {
  const userData = await tempUserData(context)
  const config = providers('https://api.example.test')
  config.providers[0].videoAdapter = 'openai-compatible'
  const endpoint = 'https://api.example.test/v1/videos'
  const videoUrl = 'https://cdn.example.com/openai-result.mp4'
  const calls = []
  const video = service(userData, async (url, init) => {
    calls.push(String(url))
    if (url === endpoint) return json({ id: 'video_456', status: 'queued' })
    if (url === `${endpoint}/video_456`) return json({ id: 'video_456', status: 'completed', video_url: videoUrl })
    assert.equal(url, videoUrl)
    return new Response(MP4, { headers: { 'Content-Type': 'video/mp4' } })
  }, { getProviders: () => config })

  await video.submit(request({ id: 'openai-direct', model: ENDPOINT_MODEL, duration: 8, sourceDataUrl: undefined }))
  await video.processJobNow('openai-direct')
  await video.processJobNow('openai-direct')
  const [job] = await video.list()
  assert.equal(job.status, 'success')
  assert.deepEqual(calls, [endpoint, `${endpoint}/video_456`, videoUrl])
  assert.deepEqual(await fs.readFile(storagePath(userData, 'assets', 'openai-direct.mp4')), MP4)
})

test('New API reads gateway-hosted video artifacts and will not poll a different provider URL after a settings change', async context => {
  const userData = await tempUserData(context)
  const baseUrl = 'http://127.0.0.1:3000/v1'
  const config = providers(baseUrl)
  const provider = config.providers[0]
  provider.videoAdapter = 'new-api'
  const calls = []
  const video = service(userData, async (url, init) => {
    calls.push(url)
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${API_KEY}`)
    if (init.method === 'POST') {
      assert.equal(url, `${baseUrl}/video/generations`)
      return json({ code: 'success', data: { task_id: 'task-plugin' } })
    }
    if (url.endsWith('/generations/task-plugin')) return json({ task_id: 'task-plugin', status: 'completed' })
    if (url.endsWith('/task-plugin/artifacts')) return json({ artifacts: [{ type: 'video', content_url: '/v1/tasks/task-plugin/artifacts/result/content' }] })
    assert.equal(url, `${baseUrl}/tasks/task-plugin/artifacts/result/content`)
    return new Response(MP4, { headers: { 'Content-Type': 'video/mp4' } })
  }, { getProviders: () => config })
  await video.submit(request({ sourceDataUrl: undefined }))
  await video.processJobNow('job-1')
  await video.processJobNow('job-1')
  assert.equal((await video.list())[0].status, 'success')
  assert.equal(calls.length, 4)

  await video.submit(request({ id: 'different-url', sourceDataUrl: undefined }))
  await video.processJobNow('different-url')
  provider.baseUrl = 'https://new-provider.example/v1'
  await video.processJobNow('different-url')
  const failed = (await video.list()).find(job => job.id === 'different-url')
  assert.equal(failed.status, 'error')
  assert.match(failed.error, /provider URL or protocol changed/)
  assert.equal(calls.length, 5)
})

test('submit persists and returns immediately without waiting for Ark', async () => {
  const userData = await tempUserData()
  try {
    const calls = []
    const video = service(userData, successfulFetch(calls))
    const job = await video.submit(request())

    assert.deepEqual(job, {
      id: 'job-1',
      projectId: 'project-1',
      nodeId: 'node-1',
      providerId: 'ark-primary',
      model: MODEL,
      generation: { prompt: request().prompt, settings: { mode: 'frames', duration: 5 } },
      status: 'queued'
    })
    assert.equal(calls.length, 0)

    const storedText = await fs.readFile(
      path.join(userData, 'creative-canvas-video/jobs/job-1.json'),
      'utf8'
    )
    const stored = JSON.parse(storedText)
    assert.equal(stored.remoteId, undefined)
    assert.equal(stored.sourceFile, 'job-1.png')
    assert.equal(storedText.includes('sourceDataUrl'), false)
    assert.equal((await fs.stat(path.join(userData, 'creative-canvas-video/sources/job-1.png'))).isFile(), true)
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('Ark receives structured text-only, first-frame, and frame-pair requests', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls), { randomId: () => 'text-retry' })
  const text = request({
    id: 'text', model: MODERN_MODEL, sourceDataUrl: undefined,
    duration: 4, ratio: '9:16', resolution: '720p', generateAudio: false
  })
  const firstFrame = request({ id: 'first', model: MODERN_MODEL })
  const frames = request({
    id: 'frames', lastFrameDataUrl: JPEG_URL,
    duration: 12, ratio: '16:9', resolution: '1080p', seed: 0
  })
  for (const input of [text, firstFrame, frames]) await video.submit(input)

  assert.deepEqual((await fs.readdir(storagePath(userData, 'sources'))).sort(), [
    'first.png', 'frames.last.jpg', 'frames.png'
  ])
  assert.deepEqual(await fs.readFile(storagePath(userData, 'sources', 'frames.last.jpg')), JPEG)
  const framesJson = await fs.readFile(storagePath(userData, 'jobs', 'frames.json'), 'utf8')
  assert.doesNotMatch(framesJson, /data:image|DataUrl/)

  const resumed = service(userData, successfulFetch(calls), { randomId: () => 'text-retry' })
  await resumed.list()
  for (const input of [text, firstFrame, frames]) await resumed.processJobNow(input.id)
  const textContent = { type: 'text', text: text.prompt }
  assert.deepEqual(postBodies(calls), [
    { model: MODERN_MODEL, content: [textContent], duration: 4, ratio: '9:16', resolution: '720p', generate_audio: false },
    { model: MODERN_MODEL, content: [textContent, imageContent('first_frame', PNG_URL)], duration: 5 },
    {
      model: MODEL,
      content: [textContent, imageContent('first_frame', PNG_URL), imageContent('last_frame', JPEG_URL)],
      duration: 12, ratio: '16:9', resolution: '1080p', seed: 0
    }
  ])

  await resumed.processJobNow('text')
  assert.equal((await resumed.retry('text')).id, 'text-retry')
  await resumed.processJobNow('text-retry')
  assert.deepEqual(postBodies(calls).at(-1), postBodies(calls)[0])
  assert.equal((await fs.readdir(storagePath(userData, 'sources'))).length, 3)
})

test('Seedance 2.5 receives ordered reference images at its model-specific limit', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls))
  const images = Array.from({ length: MAX_VIDEO_REFERENCE_IMAGES }, (_, index) => Buffer.concat([PNG, Buffer.from([index])]))
  const references = images.map(bytes => `data:image/png;base64,${bytes.toString('base64')}`)
  const input = request({
    model: NEW_MODEL, sourceDataUrl: undefined, referenceImageDataUrls: references, generateAudio: true
  })
  await video.submit(input)
  const metadata = await fs.readFile(storagePath(userData, 'jobs', 'job-1.json'), 'utf8')
  assert.doesNotMatch(metadata, /data:image|DataUrl/)
  for (const [index, bytes] of images.entries()) {
    assert.deepEqual(await fs.readFile(storagePath(userData, 'sources', `job-1.ref-${index + 1}.png`)), bytes)
  }
  await video.processJobNow('job-1')
  assert.deepEqual(postBodies(calls), [{
    model: NEW_MODEL,
    content: [{ type: 'text', text: input.prompt }, ...references.map(url => imageContent('reference_image', url))],
    duration: 5,
    generate_audio: true
  }])
})

test('completed same-provider video references are persisted and sent as Ark video_url inputs', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls), { getProviders: videoReferenceProviders })
  await video.submit(request({ id: 'source-video', model: MODERN_MODEL }))
  for (let attempt = 0; attempt < 3; attempt += 1) await video.processJobNow('source-video')
  assert.equal((await video.list()).find(job => job.id === 'source-video')?.status, 'success')

  await video.submit(request({
    id: 'referenced-video', model: NEW_MODEL, sourceDataUrl: undefined,
    referenceVideoJobIds: ['source-video'], referenceImageDataUrls: [PNG_URL],
    duration: -1, referenceTaskType: 'edit', ratio: 'adaptive', resolution: '720p'
  }))
  const persisted = JSON.parse(await fs.readFile(storagePath(userData, 'jobs', 'referenced-video.json'), 'utf8'))
  assert.equal(persisted.version, 3)
  assert.deepEqual(persisted.referenceVideoSources.map(source => source.jobId), ['source-video'])

  const resumed = service(userData, successfulFetch(calls), { getProviders: videoReferenceProviders })
  assert.equal((await resumed.list()).find(job => job.id === 'referenced-video')?.status, 'queued')
  await resumed.processJobNow('referenced-video')
  const body = postBodies(calls).at(-1)
  assert.equal(body.model, NEW_MODEL)
  assert.deepEqual(body.content, [
    { type: 'text', text: request().prompt },
    imageContent('reference_image', PNG_URL),
    { type: 'video_url', video_url: { url: 'https://cdn.example.com/generated/video.mp4' }, role: 'reference_video' }
  ])
  assert.equal(body.omni_reference_task_type, 'edit')
  assert.equal(body.duration, -1)
  assert.equal(body.ratio, 'adaptive')
  assert.equal(body.resolution, '720p')
})

test('reference input limits follow Seedance model families', async context => {
  const userData = await tempUserData(context)
  const video = service(userData, successfulFetch([]), { getProviders: videoReferenceProviders })
  await assert.rejects(video.submit(request({
    id: 'too-many-seedance-2-videos', model: MODERN_MODEL, sourceDataUrl: undefined,
    referenceVideoJobIds: ['ref-1', 'ref-2', 'ref-3', 'ref-4']
  })), /accepts at most 3 reference videos/)
  await assert.rejects(video.submit(request({
    id: 'too-many-seedance-2-5-videos', model: NEW_MODEL, sourceDataUrl: undefined,
    referenceVideoJobIds: Array.from({ length: MAX_VIDEO_REFERENCE_VIDEOS + 1 }, (_, index) => `ref-${index}`)
  })), /unique completed video job IDs/)
  await assert.rejects(video.submit(request({
    id: 'four-seedance-2-5-videos', model: NEW_MODEL, sourceDataUrl: undefined,
    referenceVideoJobIds: ['ref-1', 'ref-2', 'ref-3', 'ref-4']
  })), /not a completed, remotely available Ark video/)
  await assert.rejects(video.submit(request({
    id: 'too-many-seedance-2-images', model: MODERN_MODEL, sourceDataUrl: undefined,
    referenceImageDataUrls: Array.from({ length: 10 }, () => PNG_URL)
  })), /accepts at most 9 reference images/)
  await video.submit(request({
    id: 'many-seedance-2-5-images', model: NEW_MODEL, sourceDataUrl: undefined,
    referenceImageDataUrls: Array.from({ length: 10 }, () => PNG_URL)
  }))
})

test('video references require an explicitly enabled capability and the same provider', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const target = request({
    id: 'target-video', model: MODERN_MODEL, sourceDataUrl: undefined,
    referenceVideoJobIds: ['source-video']
  })
  await assert.rejects(
    service(userData, successfulFetch(calls), { getProviders: () => providers() }).submit(target),
    /not enabled for video-reference input/
  )
  await assert.rejects(
    service(userData, successfulFetch(calls), { getProviders: () => videoReferenceProviders(false) }).submit(target),
    /not enabled for video-reference input/
  )
  assert.equal(calls.length, 0)

  const base = videoReferenceProviders()
  const second = { ...base.providers[0], id: 'ark-secondary', name: 'Ark Secondary' }
  const crossProviderConfig = { ...base, providers: [...base.providers, second], enabledProviderIds: [...base.enabledProviderIds, second.id] }
  const video = service(userData, successfulFetch(calls), { getProviders: () => crossProviderConfig })
  await video.submit(request({ id: 'source-video', model: MODERN_MODEL }))
  for (let attempt = 0; attempt < 3; attempt += 1) await video.processJobNow('source-video')
  await assert.rejects(
    video.submit({ ...target, providerId: 'ark-secondary' }),
    /must be generated by the selected provider/
  )
})

test('a pre-update first-frame job keeps its legacy duration through restart and retry', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls), { randomId: () => 'legacy-retry' })
  const input = request({ model: MODERN_MODEL })
  await fs.mkdir(storagePath(userData, 'jobs'), { recursive: true })
  await fs.mkdir(storagePath(userData, 'sources'), { recursive: true })
  await fs.writeFile(storagePath(userData, 'sources', 'job-1.png'), PNG)
  await fs.writeFile(storagePath(userData, 'jobs', 'job-1.json'), JSON.stringify({
    version: 1,
    id: 'job-1', projectId: 'project-1', nodeId: 'node-1', providerId: 'ark-primary',
    model: MODERN_MODEL, prompt: input.prompt, duration: 5,
    status: 'queued', phase: 'accepted', pollAttempts: 0,
    createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z', deadlineAt: '2026-12-06T00:30:00.000Z',
    sourceFile: 'job-1.png', sourceMime: 'image/png', sourceSha256: createHash('sha256').update(PNG).digest('hex')
  }))

  const [stored] = await video.list()
  assert.equal(stored.status, 'queued')
  assert.deepEqual(await video.submit(input), stored)
  await video.processJobNow('job-1')
  await video.processJobNow('job-1')
  await video.retry('job-1')
  await video.processJobNow('legacy-retry')
  const expected = {
    model: MODERN_MODEL,
    content: [{ type: 'text', text: `${input.prompt} --duration 5` }, imageContent('first_frame', PNG_URL)]
  }
  assert.deepEqual(postBodies(calls), [expected, expected])
})

test('resume submits once, polls with the persisted task id, downloads, and exposes a video URL', async () => {
  const userData = await tempUserData()
  try {
    const calls = []
    const first = service(userData, successfulFetch(calls))
    await first.submit(request())

    const resumed = service(userData, successfulFetch(calls))
    assert.deepEqual(await resumed.list(), [{
      id: 'job-1',
      projectId: 'project-1',
      nodeId: 'node-1',
      providerId: 'ark-primary',
      model: MODEL,
      generation: { prompt: request().prompt, settings: { mode: 'frames', duration: 5 } },
      status: 'queued'
    }])
    await resumed.processJobNow('job-1')
    assert.equal(calls.filter(call => call.init.method === 'POST').length, 1)

    const afterSubmit = JSON.parse(await fs.readFile(
      path.join(userData, 'creative-canvas-video/jobs/job-1.json'),
      'utf8'
    ))
    assert.equal(afterSubmit.remoteId, 'task-123')
    assert.equal(afterSubmit.phase, 'polling')

    await resumed.processJobNow('job-1')
    assert.equal(calls.filter(call => call.url.includes('/contents/generations/tasks/task-123')).length, 1)
    await resumed.processJobNow('job-1')

    const jobs = await resumed.list()
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'success')
    assert.equal(jobs[0].src, 'creative-video://asset/job-1')
    assert.equal((await fs.stat(path.join(userData, 'creative-canvas-video/assets/job-1.mp4'))).isFile(), true)

    const post = calls.find(call => call.init.method === 'POST')
    assert.equal(new Headers(post.init.headers).get('authorization'), `Bearer ${API_KEY}`)
    const body = JSON.parse(post.init.body)
    assert.equal(body.model, MODEL)
    assert.equal(body.content[0].type, 'text')
    assert.match(body.content[0].text, /--duration 5$/)
    assert.equal(body.content[1].role, 'first_frame')
    assert.match(body.content[1].image_url.url, /^data:image\/png;base64,/)

    const download = calls.find(call => call.url === 'https://cdn.example.com/generated/video.mp4')
    assert.equal(new Headers(download.init.headers).get('authorization'), null)
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('ambiguous recovered submission is failed without a duplicate Ark POST', async () => {
  const userData = await tempUserData()
  try {
    const calls = []
    const first = service(userData, successfulFetch(calls))
    await first.submit(request())
    const jobPath = path.join(userData, 'creative-canvas-video/jobs/job-1.json')
    const stored = JSON.parse(await fs.readFile(jobPath, 'utf8'))
    stored.phase = 'submitting'
    stored.submissionStartedAt = '2026-12-06T00:00:01.000Z'
    await fs.writeFile(jobPath, JSON.stringify(stored))

    const resumed = service(userData, successfulFetch(calls))
    const jobs = await resumed.list()
    assert.equal(calls.length, 0)
    assert.equal(jobs[0].status, 'error')
    assert.match(jobs[0].error, /not resubmitted automatically/i)
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('auto scheduling resumes to completion and the overall timeout is bounded', async () => {
  const userData = await tempUserData()
  try {
    const calls = []
    const video = service(userData, successfulFetch(calls), {
      autoSchedule: true,
      initialPollDelayMs: 1,
      maxPollDelayMs: 2,
      overallTimeoutMs: 1_000
    })
    await video.submit(request())
    assert.equal(calls.length, 0)
    await waitFor(async () => {
      const jobs = await video.list()
      return jobs[0]?.status === 'success'
    })
    const completed = (await video.list())[0]
    assert.equal(completed.status, 'success')
    assert.equal(completed.src, 'creative-video://asset/job-1')
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }

  const timeoutUserData = await tempUserData()
  try {
    const start = Date.parse('2026-12-06T00:00:00.000Z')
    const accepted = service(timeoutUserData, successfulFetch([]), {
      now: () => start
    })
    await accepted.submit(request())
    const resumed = service(timeoutUserData, successfulFetch([]), {
      now: () => start + (31 * 60_000)
    })
    const timedOut = (await resumed.list())[0]
    assert.equal(timedOut.status, 'error')
    assert.match(timedOut.error, /overall time limit/)
  } finally {
    await fs.rm(timeoutUserData, { recursive: true, force: true })
  }
})

test('provider, source URL, prompt, duration, and image-type validation is strict', async () => {
  const userData = await tempUserData()
  try {
    const video = service(userData, successfulFetch([]))
    await assert.rejects(
      video.submit(request({ sourceDataUrl: 'https://example.com/frame.png' })),
      /base64 PNG, JPEG, or WebP data URL/
    )
    await assert.rejects(
      video.submit(request({ prompt: 'x'.repeat(2_001) })),
      /at most 2000 characters/
    )
    await assert.rejects(
      video.submit(request({ duration: 31 })),
      /duration must be -1 or an integer/
    )
    await assert.rejects(
      service(userData, successfulFetch([]), {
        getProviders: () => providers('https://example.com/api/v3')
      }).submit(request()),
      /Select a video protocol for the model in provider settings/
    )
    await assert.rejects(
      video.submit(request({
        sourceDataUrl: `data:image/jpeg;base64,${PNG.toString('base64')}`
      })),
      /bytes do not match/
    )
    await assert.rejects(
      video.submit(request({ model: 'unconfigured-seedance-model' })),
      /not configured on this provider/
    )
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('malformed modes, images, and render options fail before accepting a job', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls))
  const text = { model: MODERN_MODEL, sourceDataUrl: undefined }
  const invalidCases = [
    [{ referenceImageDataUrls: [PNG_URL] }, /cannot be mixed/],
    [{ ...text, lastFrameDataUrl: JPEG_URL, referenceImageDataUrls: [PNG_URL] }, /cannot be mixed/],
    [{ ...text, lastFrameDataUrl: JPEG_URL }, /requires a first-frame image/],
    [{ ...text, referenceImageDataUrls: [] }, /array of 1-/],
    [{ ...text, referenceImageDataUrls: PNG_URL }, /array of 1-/],
    [{ ...text, referenceImageDataUrls: Array(MAX_VIDEO_REFERENCE_IMAGES + 1).fill(PNG_URL) }, /array of 1-/],
    [{ ...text, referenceImageDataUrls: [PNG_URL, undefined] }, /reference image 2 must be a base64 data URL/],
    [{ ...text, referenceImageDataUrls: [PNG_URL, 'https://example.com/image.jpg'] }, /reference image 2 must be a base64 PNG/],
    [{ lastFrameDataUrl: 'data:image/png;base64,abc' }, /last-frame image has invalid base64 padding/],
    [{ lastFrameDataUrl: `data:image/png;base64,${JPEG.toString('base64')}` }, /last-frame image bytes do not match/],
    [{ sourceDataUrl: null }, /first-frame image must be a base64 data URL/],
    [{ prompt: PNG_URL }, /rather than embedding them in the video prompt/],
    [{ ratio: '16/9' }, /Invalid video ratio/],
    [{ resolution: '4k' }, /Invalid video resolution/],
    [{ seed: 1.5 }, /seed must be an integer/],
    [{ seed: 0x100000000 }, /seed must be an integer/],
    [{ generateAudio: 'false' }, /generateAudio must be a boolean/]
  ]
  for (const [invalid, error] of invalidCases) await assert.rejects(video.submit(request(invalid)), error)
  assert.equal(calls.length, 0)
  assert.deepEqual(await fs.readdir(userData), [])
})

test('image size limits apply to single sources and the combined request', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls))
  const paddedPng = Buffer.alloc(16 * 1024 * 1024)
  PNG.copy(paddedPng)
  const large = `data:image/png;base64,${paddedPng.toString('base64')}`
  await assert.rejects(
    video.submit(request({ lastFrameDataUrl: `${large}${'A'.repeat(7 * 1024 * 1024)}` })),
    /last-frame image exceeds the 20 MiB/
  )
  await assert.rejects(
    video.submit(request({ model: MODERN_MODEL, sourceDataUrl: undefined, referenceImageDataUrls: [large, large, large] })),
    /combined 45 MiB/
  )
  assert.equal(calls.length, 0)
  assert.deepEqual(await fs.readdir(userData), [])
})

test('known model restrictions return actionable errors instead of dropping options', async context => {
  const userData = await tempUserData(context)
  const video = service(userData, successfulFetch([]))
  const unsupported = [
    [{ sourceDataUrl: undefined, referenceImageDataUrls: [PNG_URL] }, /does not support reference images/],
    [{ model: LEGACY_FAST_MODEL, lastFrameDataUrl: JPEG_URL }, /does not support a last-frame image/],
    [{ generateAudio: false }, /does not support generateAudio/],
    [{ sourceDataUrl: undefined, ratio: 'adaptive' }, /does not support adaptive ratio for text-to-video/],
    [{ seed: 0x80000000 }, /seed from -1 to 2147483647/],
    [{ model: MODERN_MODEL, seed: 0 }, /does not support specifying a seed/],
    [{ model: FAST_MODEL, resolution: '1080p' }, /Choose 480p or 720p/],
    [{ model: NEW_MODEL, ratio: '16:9' }, /only supports adaptive ratio/],
    [{ duration: 13 }, /accepts a duration up to 12 seconds/]
  ]
  for (const [invalid, error] of unsupported) await assert.rejects(video.submit(request(invalid)), error)
  assert.deepEqual(await fs.readdir(userData), [])
})

test('failed tasks become serializable errors and redact the provider key and echoed source URLs', async () => {
  const userData = await tempUserData()
  try {
    let calls = 0
    const video = service(userData, async (url, init = {}) => {
      calls += 1
      if (String(url).endsWith('/contents/generations/tasks') && init.method === 'POST') {
        return json({ error: { message: `invalid key ${API_KEY} while processing ${PNG_URL}` } }, 400)
      }
      throw new Error('unexpected request')
    })
    await video.submit(request())
    await video.processJobNow('job-1')
    const jobs = await video.list()
    assert.equal(calls, 1)
    assert.equal(jobs[0].status, 'error')
    assert.match(jobs[0].error, /Ark video submission failed/)
    assert.equal(jobs[0].error.includes(API_KEY), false)
    assert.doesNotMatch(jobs[0].error, /data:image/)
    assert.doesNotMatch(await fs.readFile(storagePath(userData, 'jobs', 'job-1.json'), 'utf8'), /data:image/)
    assert.deepEqual(JSON.parse(JSON.stringify(jobs[0])), jobs[0])

    const failedUserData = await tempUserData()
    try {
      const calls = []
      const failed = service(failedUserData, successfulFetch(calls, { failTask: 'provider rejected the render' }))
      await failed.submit(request())
      await failed.processJobNow('job-1')
      await failed.processJobNow('job-1')
      const failedJob = (await failed.list())[0]
      assert.equal(failedJob.status, 'error')
      assert.match(failedJob.error, /Seedance task failed/)
      assert.match(failedJob.error, /provider rejected the render/)
    } finally {
      await fs.rm(failedUserData, { recursive: true, force: true })
    }
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('a metered response keeps video repair manual across restart and changes only the rejected parameter', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const rejected = service(userData, successfulFetch(calls, { submitError: json({
    usage: { credits: 1 }, error: { param: 'resolution', message: 'Unsupported value' }
  }, 400) }))
  const input = request({ model: ENDPOINT_MODEL, duration: 7, ratio: '9:16', resolution: '1080p', seed: 42, generateAudio: true, folder: 'Movie' })
  await rejected.submit(input)
  await rejected.processJobNow(input.id)
  const resumed = service(userData, successfulFetch(calls), { randomId: () => 'fixed' })
  const [failed] = await resumed.list()
  assert.equal(failed.repair, 'resolution')
  await assert.rejects(resumed.retry(input.id, 'ratio'), /does not match/)
  await assert.rejects(resumed.retry(input.id, { resolution: '480p' }), /does not match/)
  await assert.rejects(resumed.retry(input.id, null), /does not match/)
  const changed = service(userData, successfulFetch(calls), { getProviders: () => providers('https://ark.cn-shanghai.volces.com/api/v3') })
  await assert.rejects(changed.retry(input.id, 'resolution'), /provider URL/)
  assert.equal(calls.length, 1)
  const submission = resumed.retry(input.id, 'resolution')
  await assert.rejects(resumed.retry(input.id, 'resolution'), /already in progress/)
  const fixed = await submission
  assert.equal(fixed.status, 'queued')
  assert.equal(fixed.id, 'fixed')
  assert.equal(fixed.repair, undefined)
  assert.equal(fixed.folder, 'Movie')
  assert.equal(fixed.providerId, input.providerId)
  assert.equal(fixed.model, input.model)
  assert.deepEqual(fixed.generation.settings, { ...failed.generation.settings, resolution: '720p' })
  assert.deepEqual((await resumed.list()).find(item => item.id === input.id), failed)
  await resumed.processJobNow(fixed.id)
  const [first, second] = postBodies(calls)
  assert.deepEqual(second, { ...first, resolution: '720p' })
})

test('video repair stays manual with a task ID and requires an unambiguous rejection and a different compatible setting', async context => {
  const userData = await tempUserData(context)
  const cases = [
    ['Invalid duration', 'duration', { duration: 5 }],
    ['参数错误，宽高比不支持', 'ratio', { ratio: undefined }],
    ['The seed is out of range', 'seed', { seed: undefined }],
    ['generate_audio is not supported', 'generateAudio', { generate_audio: undefined }],
    ['Invalid duration and resolution'],
    ['Invalid resolution on input image'],
    ['Invalid resolution', undefined, undefined, 401],
    ['Invalid resolution', undefined, undefined, 503],
    ['Resolution processing timed out'],
    ['Unsupported resolution', undefined, undefined, 400, { resolution: '720p' }],
    ['Invalid seed', undefined, undefined, 400, { seed: undefined }],
  ]
  for (const [index, [message, repair, patch, status = 400, changes]] of cases.entries()) {
    const input = request({ id: 'failed-' + index, model: ENDPOINT_MODEL, duration: 7, ratio: '9:16', resolution: '1080p',
      seed: 0, generateAudio: true, ...changes })
    const sent = []
    const video = service(userData, async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return sent.length === 1 ? json({ task_id: 'unknown', error: { message } }, status) : json({ id: 'task-' + index })
    }, { randomId: () => 'fixed-' + index })
    await video.submit(input)
    await video.processJobNow(input.id)
    const failed = (await video.list()).find(job => job.id === input.id)
    assert.equal(failed.repair, repair, message)
    assert.equal(sent.length, 1)
    if (repair) {
      const fixed = await video.retry(input.id, repair)
      await video.processJobNow(fixed.id)
      assert.deepEqual(sent[1], JSON.parse(JSON.stringify({ ...sent[0], ...patch })))
    } else {
      await assert.rejects(video.retry(input.id, 'resolution'), /does not match/)
      assert.equal(sent.length, 1)
    }
  }
})

test('a terminal parameter rejection while polling offers a repair but a plain video retry keeps the request', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls, { failTask: 'invalid seed' }), { randomId: () => 'plain' })
  await video.submit(request({ model: ENDPOINT_MODEL, seed: 12 }))
  await video.processJobNow('job-1')
  await video.processJobNow('job-1')
  assert.equal((await video.list())[0].repair, 'seed')
  const retry = await video.retry('job-1')
  await video.processJobNow(retry.id)
  assert.deepEqual(postBodies(calls)[1], postBodies(calls)[0])
})

test('one rejected video is corrected on the same job, then learned after download with idempotency across restarts', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const accept = successfulFetch(calls)
  const rejected = service(userData, async (url, init) => {
    if (calls.length) return accept(url, init)
    calls.push({ url, init })
    return json({ error: { param: 'resolution', message: 'Unsupported value' } }, 422)
  })
  const input = request({ model: ENDPOINT_MODEL, resolution: '1080p', ratio: '9:16', duration: 8, seed: 5 })
  await rejected.submit(input)
  await rejected.processJobNow(input.id)
  const [first, corrected] = postBodies(calls)
  assert.deepEqual(corrected, { ...first, resolution: '720p' })
  const running = (await rejected.list())[0]
  assert.equal(running.id, input.id)
  assert.equal(running.status, 'running')
  assert.equal(running.autoRepair, 'resolution')
  assert.equal(running.generation.settings.resolution, '720p')
  const record = await fs.readFile(storagePath(userData, 'jobs', input.id + '.json'), 'utf8')
  assert.equal(record.includes(API_KEY), false)
  assert.match(JSON.parse(record).repairDigest, /^[a-f0-9]{64}$/)
  assert.equal('repairDigest' in running, false)
  await assert.rejects(fs.stat(storagePath(userData, 'confirmed-repairs-v1.json')), { code: 'ENOENT' })
  const restored = service(userData, accept)
  assert.deepEqual(await restored.submit(input), running)
  await assert.rejects(restored.submit({ ...input, resolution: '720p' }), /already in use/)
  await restored.processJobNow(input.id)
  assert.equal((await restored.list())[0].status, 'success')
  assert.match(await fs.readFile(storagePath(userData, 'confirmed-repairs-v1.json'), 'utf8'), /^\["[a-f0-9]{64}"\]$/)
  const config = providers()
  const next = service(userData, accept, { getProviders: () => config })
  for (const [id, patch] of [
    ['same', { prompt: 'A new shot' }], ['other-mode', { sourceDataUrl: undefined }],
    ['other-model', { model: MODERN_MODEL, seed: undefined }], ['other-value', { resolution: '480p' }],
  ]) {
    await next.submit({ ...input, ...patch, id })
    await next.processJobNow(id)
  }
  config.providers[0].apiKey = 'other-account-key'
  await next.submit({ ...input, id: 'other-account' })
  await next.processJobNow('other-account')
  assert.deepEqual(postBodies(calls).map(body => body.resolution), ['1080p', '720p', '720p', '1080p', '1080p', '480p', '1080p'])
})

test('a different account polling a corrected video never inherits the submitting account’s settings', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const accept = successfulFetch(calls)
  const submitted = service(userData, async (url, init) => {
    if (calls.length) return accept(url, init)
    calls.push({ url, init })
    return json({ error: { message: 'Invalid duration' } }, 400)
  })
  const input = request({ model: ENDPOINT_MODEL, duration: 9 })
  await submitted.submit(input)
  await submitted.processJobNow(input.id)
  const config = providers()
  config.providers[0].apiKey = 'other-account-key'
  const newAccount = service(userData, accept, { getProviders: () => config })
  await newAccount.processJobNow(input.id)
  assert.equal((await newAccount.list())[0].status, 'success')
  await assert.rejects(fs.stat(storagePath(userData, 'confirmed-repairs-v1.json')), { code: 'ENOENT' })
  await newAccount.submit({ ...input, id: 'next' })
  await newAccount.processJobNow('next')
  assert.deepEqual(postBodies(calls).map(body => body.duration), [9, 5, 9])
})

test('a validation retry only shortens video, lowers resolution or omits a seed, never replays ambiguous or billable attempts', async context => {
  const userData = await tempUserData(context)
  const cases = [
    ['Invalid duration', { duration: 7 }, { duration: 5 }],
    ['Invalid duration', { duration: 4 }],
    ['Invalid resolution', { resolution: '480p' }],
    ['Unsupported ratio', { ratio: '9:16' }],
    ['Unsupported generate_audio', { generateAudio: false }],
    ['Unsupported seed', { seed: 0 }, { seed: undefined }],
    ['Unsupported seed', { seed: 0 }, undefined, { usage: { credits: 1 } }],
    ['Invalid seed', { seed: 0 }, undefined, { id: 'remote' }],
    ['Invalid seed', { seed: 0 }, undefined, { error: { message: 'Invalid seed', task_id: 'remote' } }],
    ['Invalid seed', { seed: 0 }, undefined, {}, { 'x-job-id': 'remote' }],
    ['Invalid seed, quota exceeded', { seed: 0 }],
  ]
  for (const [i, [message, fields, changed, meta, headers]] of cases.entries()) {
    const sent = []
    const local = service(userData, async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({ error: { message }, ...meta }, { status: 400, headers })
    })
    const input = request({ id: 'attempt-' + i, model: ENDPOINT_MODEL, ...fields })
    await local.submit(input)
    await local.processJobNow(input.id)
    const failed = (await local.list()).find(job => job.id === input.id)
    assert.equal(failed.status, 'error')
    assert.equal(sent.length, changed ? 2 : 1, message)
    if (changed) assert.deepEqual(sent[1], JSON.parse(JSON.stringify({ ...sent[0], ...changed })))
  }
  await assert.rejects(fs.stat(storagePath(userData, 'confirmed-repairs-v1.json')), { code: 'ENOENT' })
})

test('retry creates a fresh local job id and copies the persisted first frame', async () => {
  const userData = await tempUserData()
  try {
    const calls = []
    const video = service(userData, successfulFetch(calls), {
      randomId: () => 'job-retry-1'
    })
    await video.submit(request())
    await video.processJobNow('job-1')
    await video.processJobNow('job-1')
    await video.processJobNow('job-1')

    const retried = await video.retry('job-1')
    assert.equal(retried.id, 'job-retry-1')
    assert.equal(retried.status, 'queued')
    assert.equal(retried.projectId, 'project-1')
    assert.equal(retried.nodeId, 'node-1')
    assert.equal((await fs.stat(path.join(userData, 'creative-canvas-video/sources/job-retry-1.png'))).isFile(), true)
    assert.equal((await video.list()).length, 2)
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('idempotency, restart, and retry preserve ordered inputs and every render setting', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const fetch = successfulFetch(calls)
  const original = service(userData, fetch)
  const input = request({
    model: ENDPOINT_MODEL, sourceDataUrl: undefined, referenceImageDataUrls: [PNG_URL, JPEG_URL],
    duration: 7, ratio: '21:9', resolution: '720p', seed: 0, generateAudio: false
  })
  const results = await Promise.all([original.submit(input), original.submit(input)])
  assert.deepEqual(results[0], results[1])

  const resumed = service(userData, fetch, { randomId: () => 'reference-retry' })
  assert.deepEqual(await resumed.submit(input), results[0])
  const changes = [
    { projectId: 'another-project' }, { nodeId: 'another-node' }, { model: MODERN_MODEL, seed: undefined },
    { prompt: 'Different motion' }, { duration: 8 }, { ratio: '4:3' }, { resolution: '480p' },
    { seed: -1 }, { generateAudio: true }, { generateAudio: undefined },
    { referenceImageDataUrls: [JPEG_URL, PNG_URL] }, { referenceImageDataUrls: [PNG_URL, PNG_URL] },
    { referenceImageDataUrls: undefined, sourceDataUrl: PNG_URL, lastFrameDataUrl: JPEG_URL }
  ]
  for (const changed of changes) {
    await assert.rejects(resumed.submit({ ...input, ...changed }), /id is already in use for a different request/)
  }
  await resumed.processJobNow('job-1')
  assert.equal(postBodies(calls).length, 1)

  const polling = service(userData, fetch, { randomId: () => 'reference-retry' })
  assert.equal((await polling.list())[0].remoteId, 'task-123')
  await polling.processJobNow('job-1')
  assert.equal((await polling.list())[0].status, 'success')
  assert.equal(postBodies(calls).length, 1)
  const retry = await polling.retry('job-1')
  assert.equal(retry.id, 'reference-retry')
  assert.equal(retry.status, 'queued')
  assert.deepEqual(await fs.readFile(storagePath(userData, 'sources', 'reference-retry.ref-1.png')), PNG)
  assert.deepEqual(await fs.readFile(storagePath(userData, 'sources', 'reference-retry.ref-2.jpg')), JPEG)
  await polling.processJobNow(retry.id)
  const expected = {
    model: ENDPOINT_MODEL,
    content: [{ type: 'text', text: input.prompt }, imageContent('reference_image', PNG_URL), imageContent('reference_image', JPEG_URL)],
    duration: 7, ratio: '21:9', resolution: '720p', seed: 0, generate_audio: false
  }
  assert.deepEqual(postBodies(calls), [expected, expected])
})

test('restart and retry reject missing, tampered, and unsafe persisted inputs', async context => {
  const userData = await tempUserData(context)
  const calls = []
  const video = service(userData, successfulFetch(calls))
  const frameIds = ['tampered', 'unsafe-path', 'foreign-file', 'invalid-layout']
  for (const id of frameIds) await video.submit(request({ id, lastFrameDataUrl: JPEG_URL }))
  const references = request({ id: 'missing', model: MODERN_MODEL, sourceDataUrl: undefined, referenceImageDataUrls: [PNG_URL, JPEG_URL] })
  await video.submit(references)

  await fs.unlink(storagePath(userData, 'sources', 'missing.ref-2.jpg'))
  const changedJpeg = Buffer.from(JPEG)
  changedJpeg[3] = 0xe1
  await fs.writeFile(storagePath(userData, 'sources', 'tampered.last.jpg'), changedJpeg)
  const edits = [
    ['unsafe-path', sources => { sources[1].fileName = '../outside.jpg' }],
    ['foreign-file', sources => { sources[1].fileName = 'tampered.last.jpg' }],
    ['invalid-layout', sources => sources.reverse()]
  ]
  for (const [id, edit] of edits) {
    const jobPath = storagePath(userData, 'jobs', `${id}.json`)
    const job = JSON.parse(await fs.readFile(jobPath, 'utf8'))
    edit(job.sources)
    await fs.writeFile(jobPath, JSON.stringify(job))
  }

  const resumed = service(userData, successfulFetch(calls), { randomId: () => 'unused-retry' })
  const jobs = await resumed.list()
  assert.deepEqual(jobs.map(job => job.id).sort(), ['missing', 'tampered'])
  assert.match(jobs.find(job => job.id === 'missing').error, /reference image 2 is missing/)
  await resumed.processJobNow('tampered')
  const tampered = (await resumed.list()).find(job => job.id === 'tampered')
  assert.equal(tampered.status, 'error')
  assert.match(tampered.error, /last-frame image failed its integrity check/)
  await assert.rejects(resumed.retry('tampered'), /last-frame image failed its integrity check/)
  await assert.rejects(resumed.retry('missing'), /reference image 2 is missing/)
  assert.equal(calls.length, 0)
})

test('protocol serves full and byte-range video responses', async () => {
  const userData = await tempUserData()
  try {
    const calls = []
    const video = service(userData, successfulFetch(calls))
    await video.submit(request())
    await video.processJobNow('job-1')
    await video.processJobNow('job-1')
    await video.processJobNow('job-1')

    let handler
    let scheme
    await registerCreativeCanvasVideoProtocol({
      userDataPath: userData,
      protocol: {
        handle (registeredScheme, registeredHandler) {
          scheme = registeredScheme
          handler = registeredHandler
        }
      }
    })
    assert.equal(scheme, 'creative-video')

    const ranged = await handler({
      method: 'GET',
      url: 'creative-video://asset/job-1',
      headers: new Headers({ Range: 'bytes=4-11' })
    })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get('content-type'), 'video/mp4')
    assert.equal(ranged.headers.get('accept-ranges'), 'bytes')
    assert.equal(ranged.headers.get('content-range'), `bytes 4-11/${MP4.byteLength}`)
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), MP4.subarray(4, 12))

    const full = await handler({
      method: 'GET',
      url: 'creative-video://asset/job-1',
      headers: new Headers()
    })
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('content-length'), String(MP4.byteLength))
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), MP4)

    const invalid = await handler({
      method: 'GET',
      url: 'creative-video://asset/job-1',
      headers: new Headers({ Range: 'bytes=999-' })
    })
    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers.get('content-range'), `bytes */${MP4.byteLength}`)
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('IPC registration exposes exactly the three video channels', async () => {
  const userData = await tempUserData()
  try {
    const handlers = new Map()
    const calls = []
    await registerCreativeCanvasVideoIpc({
      userDataPath: userData,
      getProviders: () => providers(),
      ipcMain: {
        handle (channel, listener) {
          handlers.set(channel, listener)
        }
      },
      fetch: successfulFetch(calls),
      autoSchedule: false,
      now: () => Date.parse('2026-12-06T00:00:00.000Z'),
      logger: { warn () {}, error () {} }
    })
    assert.deepEqual([...handlers.keys()].sort(), [
      'creative-canvas:video:list',
      'creative-canvas:video:retry',
      'creative-canvas:video:submit'
    ])
    const submitted = await handlers.get('creative-canvas:video:submit')({}, request())
    assert.equal(submitted.status, 'queued')
    assert.equal(calls.length, 0)
    assert.deepEqual(await handlers.get('creative-canvas:video:list')({}), [submitted])
    await assert.rejects(
      handlers.get('creative-canvas:video:retry')({}, 'job-1'),
      /still active/
    )
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})

test('a verified zero-priced chat model can resolve a multi-field rejection but cannot supply custom changes or see the job', async t => {
  const { mainState } = await import('../electron/main-process/state.ts')
  const previous = { settingsStore: mainState.settingsStore, rustHarness: mainState.rustHarness, rustHarnessEngine: mainState.rustHarnessEngine }
  t.after(() => Object.assign(mainState, previous))
  const userData = await tempUserData(t)
  const pricing = { inputPerMillion: 0, outputPerMillion: 0 }
  const chat = { id: 'available', activeModel: 'chat', models: ['chat'], apiKey: 'chatkey', baseUrl: 'https://chat.test/v1',
    modelCalibrations: { chat: { pricingSource: 'catalog', pricing } } }
  mainState.settingsStore = {
    getProviders: () => ({ activeProviderId: chat.id, providers: [chat], enabledProviderIds: [chat.id] }),
    getCostSettings: () => ({ modelPricing: [], budgetLimit: null })
  }
  let live = pricing
  mainState.rustHarness = { isAvailable: () => true, fetchProviderCatalog: async () => ({ catalog: { data: [{ id: 'chat', pricing: live }] } }) }
  let answer = 'resolution'
  const calls = []
  mainState.rustHarnessEngine = {
    chat: async (messages, options) => {
      calls.push({ messages, options })
      return { content: answer }
    }
  }
  for (const [id, response, rate, expected] of [
    ['safe', 'resolution', pricing, 2],
    ['uncertain', 'stop', pricing, 1],
    ['arbitrary', '{"resolution":"4k"}', pricing, 1],
    ['paid', 'resolution', { ...pricing, outputPerMillion: 1 }, 1],
    ['hidden', 'resolution', { ...pricing, request: 0.01 }, 1],
    ['unknown', 'resolution', undefined, 1]
  ]) {
    answer = response
    live = rate
    const sent = []
    const local = service(userData, async (_url, init) => {
      sent.push(JSON.parse(init.body))
      if (sent.length === 1) return json({ error: { message: 'Unsupported resolution for duration at 1080p. PRIVATE_MARKER' } }, 422)
      return json({ id: 'accepted' })
    })
    const input = request({ id, model: ENDPOINT_MODEL, resolution: '1080p', duration: 8 })
    await local.submit(input)
    await local.processJobNow(id)
    assert.equal(sent.length, expected, id)
    if (expected === 2) assert.deepEqual(sent[1], { ...sent[0], resolution: '720p' })
  }
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].options.allowedToolNames, ['__repair_no_tools__'])
  assert.equal(calls[0].options.sideChat, true)
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_MARKER|ark-secret|The camera|data:image/)
})
