import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import {
  CreativeCanvasVideoService,
  creativeCanvasVideoPollDelayMs,
  registerCreativeCanvasVideoIpc,
  registerCreativeCanvasVideoProtocol
} from '../electron/main-process/creative-canvas-video.ts'

const MODEL = 'doubao-seedance-1-0-pro-250528'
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

function providers (baseUrl = 'https://ark.cn-beijing.volces.com/api/v3') {
  return {
    activeProviderId: 'ark-primary',
    enabledProviderIds: ['ark-primary'],
    providers: [{
      id: 'ark-primary',
      name: 'Ark',
      baseUrl,
      apiKey: API_KEY,
      models: [MODEL],
      activeModel: MODEL
    }]
  }
}

function request (overrides = {}) {
  return {
    id: 'job-1',
    projectId: 'project-1',
    nodeId: 'node-1',
    providerId: 'ark-primary',
    model: MODEL,
    prompt: 'The camera slowly pushes toward the subject.',
    sourceDataUrl: `data:image/png;base64,${PNG.toString('base64')}`,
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

async function tempUserData () {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-creative-video-'))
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
      video.submit(request({ duration: 13 })),
      /duration must be an integer/
    )
    await assert.rejects(
      service(userData, successfulFetch([]), {
        getProviders: () => providers('https://example.com/api/v3')
      }).submit(request()),
      /not a configured Ark\/Seedance provider/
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

test('failed tasks become serializable errors and redact the provider key', async () => {
  const userData = await tempUserData()
  try {
    let calls = 0
    const video = service(userData, async (url, init = {}) => {
      calls += 1
      if (String(url).endsWith('/contents/generations/tasks') && init.method === 'POST') {
        return json({ error: { message: `invalid key ${API_KEY}` } }, 400)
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
