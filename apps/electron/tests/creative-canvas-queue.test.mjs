import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { canvasHostKey, createStudioImageQueue } from '@worldbase/creative-canvas/host-ui'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const component = name => loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/' + name + '.vue', import.meta.url))
const [Studio, Workbench] = await Promise.all([component('ImageStudio'), component('CreativeCanvasWorkbench')])
const host = services => app => app.provide(canvasHostKey, { ui: {}, services })
const image = (id, status = 'error') => ({
  id, status, entries: [], createdAt: 1, label: 'A boat',
  request: { providerId: 'service', model: 'edit', mode: 'edit', size: '1024x1024', prompt: 'A boat', tags: ['a'], inputImages: ['data:image/png;base64,AA=='] },
})

function queueFixture (t) {
  const fixture = rendererFixture(t)
  const values = new Map()
  fixture.window.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  }
  const studio = services => fixture.mount(Studio, {}, [host(services)])
  return { ...fixture, studio, values }
}

test('chat requests run before Studio opens and share one scheduler and result list with the mounted view', async t => {
  const { mount, values, window } = queueFixture(t)
  values.set('studio:maxConcurrentTasks', '1')
  const first = Promise.withResolvers()
  const requests = [
    { ...image('').request, mode: 'generate', inputImages: [], _queueId: 'studio-queue-1' },
    { ...image('').request, _queueId: 'studio-queue-2' },
  ]
  let pending = [...requests, requests[0]]
  let notify
  const writes = []
  const services = {
    loadStudioImageTasks: t.mock.fn(async () => []),
    saveStudioImageTasks: async tasks => { writes.push(structuredClone(tasks)) },
    drainPendingStudioImageTasks: async () => pending.splice(0),
    onStudioImageTasksAdded: t.mock.fn(callback => {
      notify = callback
      return () => { notify = undefined }
    }),
    generateStudioImage: t.mock.fn(async request => {
      const { _queueId } = structuredClone(request)
      if (_queueId === 'studio-queue-1') return first.promise
      return { ok: true, entries: [{ id: _queueId + '-image' }] }
    }),
  }
  const imageQueue = createStudioImageQueue(services)
  await Promise.all([imageQueue.start(), imageQueue.start()])
  await flush()
  assert.deepEqual(imageQueue.tasks.value.map(task => [task.id, task.status, task.createdByAgent]), [
    ['studio-queue-2', 'queued', true], ['studio-queue-1', 'running', true],
  ])
  assert.deepEqual(writes.at(-1).map(task => [task.id, task.status]), [
    ['studio-queue-2', 'queued'], ['studio-queue-1', 'running'],
  ])
  const { state, app } = mount(Studio, {}, [app => app.provide(canvasHostKey, { ui: {}, services, imageQueue })])
  assert.equal(state.tasks, imageQueue.tasks.value)
  assert.equal(services.loadStudioImageTasks.mock.callCount(), 1)
  assert.equal(services.onStudioImageTasksAdded.mock.callCount(), 1)
  first.resolve({ ok: true, entries: [{ id: 'result-a' }, { id: 'result-b' }] })
  await flush()
  assert.deepEqual(services.generateStudioImage.mock.calls.map(call => call.arguments[0]), requests)
  assert.deepEqual(state.tasks.map(task => task.status), ['success', 'success'])
  assert.deepEqual(state.tasks[1].entries.map(entry => entry.id), ['result-a', 'result-b'])
  assert.deepEqual(state.libraryEntries.map(entry => entry.id).sort(), ['result-a', 'result-b', 'studio-queue-2-image'])
  assert.deepEqual(writes.at(-1), [])

  app.unmount()
  pending = [requests[1], { ...requests[1], _queueId: 'studio-queue-3' }]
  notify({ count: pending.length })
  await flush()
  assert.equal(services.generateStudioImage.mock.callCount(), 3)
  assert.equal(imageQueue.tasks.value[0].entries[0].id, 'studio-queue-3-image')
  imageQueue.stop()
  assert.equal(notify, undefined)
  assert.equal(window.listenerCount(), 0)
})

test('a live handoff racing startup reconciles old receipt IDs and does not silently resubmit failed work', async t => {
  queueFixture(t)
  const loading = Promise.withResolvers()
  const failed = image('old-renderer-id')
  failed.request._queueId = 'studio-queue-retry'
  let notify
  const generate = t.mock.fn(async () => ({ ok: false, error: 'Offline' }))
  const writes = []
  const queue = createStudioImageQueue({
    loadStudioImageTasks: () => loading.promise,
    onStudioImageTasksAdded: callback => { notify = callback },
    drainPendingStudioImageTasks: async () => [failed.request],
    saveStudioImageTasks: async tasks => { writes.push(structuredClone(tasks)) },
    generateStudioImage: generate,
  })
  const ready = queue.start()
  notify({ count: 1 })
  await flush()
  assert.equal(generate.mock.callCount(), 0)
  loading.resolve([failed])
  await ready
  await flush()
  assert.deepEqual(queue.tasks.value.map(task => [task.id, task.status]), [['studio-queue-retry', 'error']])
  assert.equal(generate.mock.callCount(), 0)
  queue.retryTask('studio-queue-retry')
  await flush()
  assert.equal(generate.mock.callCount(), 1)
  assert.equal(writes.at(-1)[0].error, 'Offline')
  assert.equal(writes.at(-1)[0].id, 'studio-queue-retry')
  queue.removeTask('studio-queue-retry')
  await queue.drainAgentTasks()
  assert.deepEqual(queue.tasks.value, [])
  assert.equal(generate.mock.callCount(), 1)
  queue.stop()
})

test('Studio without a host queue drains its own requests only when the generation API is present', async t => {
  const { studio } = queueFixture(t)
  const drain = t.mock.fn(async () => [{ ...image('').request, _queueId: 'studio-queue-local' }])
  const unavailable = studio({ drainPendingStudioImageTasks: drain })
  await flush()
  assert.equal(drain.mock.callCount(), 0)
  unavailable.app.unmount()
  const { state } = studio({
    drainPendingStudioImageTasks: drain,
    generateStudioImage: async () => ({ ok: true, entries: [{ id: 'local-image' }] }),
  })
  await flush()
  assert.equal(drain.mock.callCount(), 1)
  assert.equal(state.tasks[0].id, 'studio-queue-local')
  assert.equal(state.tasks[0].entries[0].id, 'local-image')
})

test('a chat queue link opens Studio on first mount and can reopen it over a cached task detail', async t => {
  const { mount } = queueFixture(t)
  const { state, props } = mount(Studio, { queueRequest: 1 }, [host({})])
  await flush()
  assert.equal(state.showTaskDropdown, true)
  state.openTaskDetail(image('previous'))
  assert.equal(state.showTaskDropdown, false)
  props.queueRequest = 2
  await flush()
  assert.equal(state.activeTaskId, null)
  assert.equal(state.showTaskDropdown, true)
  state.showTaskDropdown = false
  props.workspaceRoot = 'another-project'
  await flush()
  assert.equal(state.showTaskDropdown, false)
})

test('deleting one failed image writes a cloneable checkpoint even when the previous save failed', async t => {
  const { studio } = queueFixture(t)
  const pending = Promise.withResolvers()
  const writes = []
  const { state } = studio({
    loadStudioImageTasks: async () => [image('keep'), image('a'), image('b')],
    saveStudioImageTasks: async tasks => {
      writes.push(structuredClone(tasks))
      if (writes.length === 1) await pending.promise
    },
  })
  await flush()
  state.removeTask('a')
  state.removeTask('b')
  assert.equal(writes.length, 1)
  pending.reject(new Error('Interrupted checkpoint'))
  await flush()
  assert.deepEqual(writes.map(tasks => tasks.map(task => task.id)), [['b', 'keep'], ['keep']])
  assert.deepEqual(writes[1][0].request, image('keep').request)
  state.removeTask('keep')
  await flush()
  assert.deepEqual(writes.at(-1), [])
})

test('a late startup read cannot resurrect a removal, drop another failure or rerun a removed task after restart', async t => {
  const { studio } = queueFixture(t)
  const loading = Promise.withResolvers()
  const writes = []
  const { state, app } = studio({
    loadStudioImageTasks: () => loading.promise,
    saveStudioImageTasks: async tasks => { writes.push(structuredClone(tasks)) },
  })
  state.tasks = [image('delete')]
  state.removeTask('delete')
  assert.equal(writes.length, 0)
  loading.resolve([image('delete'), image('keep')])
  await flush()
  assert.deepEqual(state.tasks.map(task => task.id), ['keep'])
  assert.deepEqual(writes[0].map(task => task.id), ['keep'])
  app.unmount()

  const generate = t.mock.fn()
  const reopened = studio({
    loadStudioImageTasks: async () => [image('delete', 'queued'), image('keep')],
    saveStudioImageTasks: async tasks => { writes.push(structuredClone(tasks)) },
    generateStudioImage: generate,
  })
  await flush()
  assert.equal(generate.mock.callCount(), 0)
  assert.deepEqual(reopened.state.tasks.map(task => task.id), ['keep'])
  assert.deepEqual(writes[1].map(task => task.id), ['keep'])
})

test('media dismissals survive polling and reopening, clear only finished rows and preserve reusable assets', async t => {
  const { studio, mount } = queueFixture(t)
  const videos = [
    { id: 'same', status: 'error' }, { id: 'take', status: 'success', src: 'creative-video://v/take' },
    { id: 'new', status: 'queued' },
  ]
  const audio = [{ id: 'same', status: 'error' }, { id: 'voice', status: 'success' }]
  const { state, app } = studio({})
  const workbench = mount(Workbench, {
    providers: null, tasks: [], tasksLoaded: true, imageSettingsOpen: false, isTaskDismissed: state.isTaskDismissed,
  }, [host({
    listCreativeCanvasVideos: async () => structuredClone(videos),
    listCreativeCanvasAudio: async () => ({
      assets: [{ id: 'voice', title: 'Voice', src: 'creative-audio://asset/voice' }],
      jobs: structuredClone(audio), runningIds: [],
    }),
  })]).state
  await flush()
  const queue = () => state.visibleMediaTasks(workbench.mediaTasks)
  state.dismissMediaTask(queue().find(job => job.kind === 'video' && job.id === 'same'))
  assert.deepEqual(queue().filter(job => job.id === 'same').map(job => job.kind), ['audio'])
  state.dismissMediaTask(queue().find(job => job.id === 'new'))
  state.tasks = [image('done', 'success'), image('still-failed'), image('busy', 'running')]
  state.removeTask('busy')
  state.clearFinishedQueue(workbench.mediaTasks)
  assert.deepEqual(state.tasks.map(task => task.id), ['still-failed', 'busy'])
  assert.deepEqual(queue().map(job => job.id), ['new', 'same'])
  state.dismissMediaTask(queue().find(job => job.kind === 'audio'))
  await Promise.all([workbench.pollVideo(true), workbench.refreshAudio(true)])
  assert.deepEqual(queue().map(job => job.id), ['new'])
  assert.deepEqual(workbench.quickPreviewAssets.map(item => item.id).sort(), ['new', 'take', 'voice'])
  assert.deepEqual(workbench.assetEntries.map(asset => asset.id).sort(), ['take', 'voice'])
  app.unmount()
  const reopened = studio({})
  assert.deepEqual(reopened.state.visibleMediaTasks(workbench.mediaTasks).map(job => job.id), ['new'])
})

test('other open windows reconcile queue removals without persisting prompts or previews', async t => {
  const { studio, window, values } = queueFixture(t)
  const services = { loadStudioImageTasks: async () => [image('first'), image('second')] }
  const one = studio(services), two = studio(services)
  await flush()
  one.state.removeTask('first')
  two.state.removeTask('second')
  const [[key, data]] = values
  assert.deepEqual(JSON.parse(data).sort(), ['image:first', 'image:second'])
  window.dispatchEvent({ type: 'storage', key })
  assert.deepEqual(one.state.tasks, [])
  assert.deepEqual(two.state.tasks, [])
})
