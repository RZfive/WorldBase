import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const component = name => loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/' + name + '.vue', import.meta.url))
const [Studio, Workbench] = await Promise.all([component('ImageStudio'), component('CreativeCanvasWorkbench')])

function recoveryFixture (t, services, images = []) {
  const { window, mount } = rendererFixture(t)
  const values = new Map()
  window.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const host = app => app.provide(canvasHostKey, { ui: {}, services })
  const studio = mount(Studio, {}, [host]).state
  studio.tasks = images
  const canvas = mount(Workbench, {
    providers: null, tasks: studio.tasks, tasksLoaded: true, imageSettingsOpen: false, isTaskDismissed: studio.isTaskDismissed,
  }, [host]).state
  // The fixture mounts setup scripts without child views. Wire up the template ref.
  studio.canvasWorkbench = canvas
  canvas.newProject('Harbour')
  return { studio, canvas }
}

const image = (id, error) => ({
  id, status: 'error', error, entries: [], label: 'Boat', createdAt: 1,
  request: { model: 'gpt-image-1', providerId: 'service', mode: 'edit', inputImages: ['data:image/png;base64,AA=='], prompt: 'Boat', size: '1920x1080', aspectRatio: '16:9' },
})
const result = { ok: true, entries: [{ id: 'still', fullUrl: 'studio-img://i/still/full' }] }
const speech = { id: 'voice', title: 'Narration', status: 'error', error: 'Invalid voice', canRetry: true, repair: 'voice' }
const asset = {
  id: 'voice', title: 'Narration', src: 'creative-audio://asset/voice',
  generation: { providerId: 'service', model: 'tts-1', voice: 'alloy', text: 'We sail.' },
}

function failedVideo (canvas, node = canvas.addNode('video', {
  prompt: 'Departure', video: { mode: 'text', duration: 7, motion: 'Track', ratio: '9:16', seed: 12, generateAudio: true },
})) {
  const target = { nodeId: node.id, projectId: canvas.activeProject.id, title: node.title }
  const old = { ...target, id: 'old', status: 'error', error: 'Invalid duration', repair: 'duration' }
  Object.assign(node, { jobId: old.id, status: old.status, error: old.error })
  canvas.videoJobs = [old]
  const accepted = {
    ...target, id: 'new', status: 'queued',
    generation: { prompt: 'Departure', settings: { mode: 'text', duration: 4, ratio: '16:9' } },
  }
  return { node, old, accepted }
}

test('image repair ignores a stale diagnosis, changes only the rejected dimensions and updates the bound node', async t => {
  const pending = Promise.withResolvers()
  const generate = t.mock.fn(() => pending.promise)
  const task = image('img', 'Invalid size')
  const { studio, canvas } = recoveryFixture(t, { generateStudioImage: generate }, [task])
  const node = canvas.addNode('image', { jobId: task.id, status: task.status, error: task.error })
  const failure = studio.lookupFailure('image', task.id)
  const expected = { ...task.request, size: '1536x1024', aspectRatio: '3:2' }
  studio.tasks[0].error = 'HTTP 401'
  await studio.retryFailure(failure, false)
  assert.equal(generate.mock.callCount(), 0)
  studio.tasks[0].error = 'Invalid size'
  await studio.retryFailure(studio.lookupFailure('image', task.id), true)
  await flush()
  assert.deepEqual(generate.mock.calls.map(call => call.arguments), [[expected]])
  assert.deepEqual([node.status, node.error], ['running', undefined])
  pending.resolve(result)
  await flush()
  assert.deepEqual([node.jobId, node.status, node.assetId, node.src], ['img', 'success', 'still', result.entries[0].fullUrl])
  assert.equal(studio.lookupFailure('image', task.id), undefined)
})

test('double-clicking batch retry starts each transient failure once, even with shared IDs across media', async t => {
  const generate = t.mock.fn(async () => result)
  const video = t.mock.fn(async () => ({ id: 'next', status: 'queued' }))
  const audio = t.mock.fn(async id => ({ ...asset, id }))
  const { studio, canvas } = recoveryFixture(t, {
    generateStudioImage: generate, retryCreativeCanvasVideo: video, retryCreativeCanvasAudio: audio,
  }, [image('same', 'Network error'), image('auth', 'HTTP 401'), image('bad', 'Invalid size')])
  const failed = { id: 'same', status: 'error', error: 'HTTP 503' }
  canvas.videoJobs = [
    failed, { ...failed, id: 'remote', remoteId: 'already-rendering' }, { ...failed, id: 'hidden' },
    { ...failed, id: 'repair', repair: 'duration' }, { ...failed, id: 'delivery', error: 'Download failed: timeout' },
  ]
  canvas.audioJobs = [{ ...failed, canRetry: true }, { ...failed, id: 'expired', canRetry: false }]
  studio.dismissMediaTask(studio.lookupFailure('video', 'hidden'))
  studio.retryFailedQueue()
  studio.retryFailedQueue()
  await flush()
  assert.deepEqual(generate.mock.calls.map(call => call.arguments), [[studio.tasks[0].request]])
  for (const service of [video, audio]) assert.deepEqual(service.mock.calls.map(call => call.arguments), [['same', undefined]])
  assert.deepEqual(studio.tasks.map(task => task.status), ['success', 'error', 'error'])
  assert.equal(studio.pendingRetries.size, 0)
})

test('speech repair propagates a retry failure and then replaces the same job and bound voice on success', async t => {
  const retry = t.mock.fn(async () => asset)
  retry.mock.mockImplementationOnce(async () => { throw new Error('Network error') })
  const { studio, canvas } = recoveryFixture(t, { retryCreativeCanvasAudio: retry })
  canvas.audioJobs = [speech]
  const node = canvas.addNode('audio', { jobId: speech.id, voice: 'invalid', status: 'error', error: speech.error })
  const run = () => studio.retryFailure(studio.lookupFailure('audio', speech.id), true)
  const first = run()
  assert.deepEqual([node.status, node.error], ['running', undefined])
  await assert.rejects(first, /Network error/)
  assert.deepEqual([node.status, node.error, node.voice], ['error', 'Network error', 'invalid'])
  await run()
  assert.deepEqual(retry.mock.calls.map(call => call.arguments), [['voice', 'voice'], ['voice', 'voice']])
  assert.deepEqual([node.jobId, node.status, node.error, node.src, node.voice], ['voice', 'success', undefined, asset.src, 'alloy'])
  assert.deepEqual(studio.visibleMediaTasks(canvas.mediaTasks).map(task => [task.id, task.status]), [['voice', 'success']])
})

test('video repair dismisses the failed job only after acceptance and ignores late results from the old job', async t => {
  const retry = t.mock.fn(async () => accepted)
  retry.mock.mockImplementationOnce(async () => { throw new Error('Rejected') })
  const { studio, canvas } = recoveryFixture(t, { retryCreativeCanvasVideo: retry })
  const { node, old, accepted } = failedVideo(canvas)
  const expected = { ...node.video, duration: 4 }
  const failure = studio.lookupFailure('video', old.id)
  await assert.rejects(studio.retryFailure(failure, true), /Rejected/)
  assert.equal(node.jobId, old.id)
  assert.ok(studio.lookupFailure('video', old.id))
  await studio.retryFailure(failure, true)
  assert.deepEqual(retry.mock.calls.map(call => call.arguments), [['old', 'duration'], ['old', 'duration']])
  assert.deepEqual([node.jobId, node.status, node.error], ['new', 'queued', undefined])
  assert.deepEqual(node.video, expected)
  assert.equal(studio.lookupFailure('video', old.id), undefined)
  canvas.applyVideoJobs([{ ...accepted, status: 'success', src: 'new.mp4' }, { ...old, status: 'success', src: 'old.mp4' }])
  assert.deepEqual([node.status, node.src, node.error], ['success', 'new.mp4', undefined])
})

test('editing a failed guide step detaches it from an in-flight retry and any later polling updates', async t => {
  const pending = Promise.withResolvers()
  const { studio, canvas } = recoveryFixture(t, { retryCreativeCanvasVideo: () => pending.promise })
  const draft = { prompt: 'Departure', why: 'Introduce the boat', check: 'Check the horizon' }
  canvas.startGuide()
  canvas.applyGuide({
    title: 'Harbour', concept: 'Journey', edit: 'Cut on motion',
    shots: [{ title: 'Pier', duration: 7, image: draft, video: { ...draft, motion: 'Track' } }],
  }, 'Sailing', { mode: 'text', count: 1, aspect: '16:9', fixedDurations: false, narration: false })
  const step = canvas.activeProject.guide.steps[0]
  const { node, accepted } = failedVideo(canvas, canvas.activeProject.nodes.find(n => n.id === step.nodeId))
  assert.equal(node.id, step.nodeId)
  const retry = studio.retryFailure(studio.lookupFailure('video', 'old'), true)
  canvas.updateGuideStep(step, { prompt: 'Return to shore', motion: 'Pan' })
  pending.resolve(accepted)
  await retry
  canvas.applyVideoJobs([{ ...accepted, status: 'success', src: 'old-draft.mp4' }])
  assert.ok(canvas.videoJobs.some(job => job.id === accepted.id))
  assert.deepEqual([node.prompt, node.video.motion, node.video.duration], ['Return to shore', 'Pan', 7])
  assert.deepEqual([node.jobId, node.status, node.error, node.src], Array(4).fill(undefined))
})

test('an in-flight repair cannot overwrite a newer voice or duration on the same node', async t => {
  const video = Promise.withResolvers(), audio = Promise.withResolvers()
  const { canvas } = recoveryFixture(t, {
    retryCreativeCanvasVideo: () => video.promise, retryCreativeCanvasAudio: () => audio.promise,
  })
  const { node, accepted } = failedVideo(canvas)
  canvas.audioJobs = [speech]
  const narration = canvas.addNode('audio', { jobId: speech.id, voice: 'invalid', status: 'error', error: speech.error })
  const retries = Promise.all([canvas.retryVideoTask('old', true), canvas.retryAudioTask('voice', true)])
  node.video.duration = 12
  narration.voice = 'nova'
  video.resolve(accepted)
  audio.resolve(asset)
  await retries
  assert.deepEqual([node.video.duration, narration.voice], [12, 'nova'])
})

test('quick diagnosis does not retry, expose the prompt or attach advice to a different failure', async t => {
  const { recoveryKey } = await import('../../../packages/creative-canvas/src/ui/studio-recovery.ts')
  const Recovery = await component('StudioTaskRecovery')
  const pending = Promise.withResolvers()
  const ask = t.mock.fn(() => pending.promise)
  const retry = t.mock.fn()
  const { state, props } = rendererFixture(t).mount(Recovery, { jobId: 'one', kind: 'image' }, [
    app => app.provide(canvasHostKey, { ui: {}, services: { requestCanvasText: ask, generateStudioImage: retry } }),
    app => app.provide(recoveryKey, {
      lookup: (kind, id) => ({ ...image(id, id === 'one' ? 'Invalid size' : 'HTTP 401'), kind }),
      pending: () => false, languageModel: () => ({ value: 'test::model', model: 'model', providerId: 'test' }),
      retry,
    }),
  ])
  const first = state.analyze()
  await state.analyze()
  assert.equal(ask.mock.callCount(), 1)
  assert.doesNotMatch(ask.mock.calls[0].arguments[0].input, /Boat|gpt-image|base64/)
  props.jobId = 'two'
  await flush()
  pending.resolve({ ok: true, text: 'Check image size.' })
  await first
  assert.equal(state.advice, '')
  assert.equal(state.cause, 'credentials')
  assert.equal(retry.mock.callCount(), 0)
})

test('video draft fix corrects only unsupported settings without submitting a generation', async t => {
  const Settings = await component('CreativeCanvasVideoSettings')
  const submit = t.mock.fn()
  const draft = { mode: 'text', resolution: '1080p', duration: 18, ratio: '9:16', seed: 3 }
  const value = 'ark::seedance-2-0-fast'
  const { state } = rendererFixture(t).mount(Settings, {
    form: { prompt: 'Still harbour', model: value, settings: draft, referenceIds: [], videoReferenceIds: [] },
    nodes: [], busy: false, models: [{ value, providerId: 'ark', videoAdapter: 'ark', model: 'seedance-2-0-fast' }],
    onSubmit: submit,
  }, [app => app.provide(canvasHostKey, { ui: {}, services: {} })])
  assert.ok(state.repair)
  state.repairDraft()
  await flush()
  assert.equal(state.repair, undefined)
  assert.equal(state.submitIssue, '')
  assert.equal(state.settings.resolution, '720p')
  assert.equal(state.settings.seed, undefined)
  assert.equal(state.settings.ratio, '9:16')
  assert.equal(state.settings.duration, 15)
  assert.equal(state.draft.prompt, 'Still harbour')
  assert.equal(draft.duration, 18)
  assert.equal(submit.mock.callCount(), 0)
})
