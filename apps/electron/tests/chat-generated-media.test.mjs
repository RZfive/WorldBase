import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { reactive } from 'vue'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { buildRenderSegments } from '../src/renderer/components/chat/message-segments.ts'
import { chatMediaKey, createChatMedia } from '../src/renderer/plugins/chat-media.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Card = await loadSetupComponent(new URL('../src/renderer/components/chat/blocks/GeneratedMediaBlock.vue', import.meta.url))

function receipt (name, result) {
  const event = toolRunEventFromFrame({ kind: 'tool_result', callId: 'call', name, content: JSON.stringify(result) })
  return { name, id: 'call', status: event.error ? 'failed' : 'completed', progress: [], media: event.media }
}

function fixture (t, services = {}) {
  const { mount } = rendererFixture(t)
  const media = createChatMedia(services, t.mock.fn(), () => 'Error')
  t.after(() => media.imageQueue.stop())
  const card = run => mount(Card, { run, streaming: true }, [app => app.provide(chatMediaKey, media)])
  return { card, media }
}

test('generated media stays visible between work groups even if the assistant has no text', () => {
  const tool = (id, toolRun) => ({ kind: 'tool', id, toolRun })
  const blocks = [
    tool('before', { name: 'read_document' }),
    tool('result', receipt('generate_audio', { kind: 'audio', status: 'success', assetId: 'voice-1' })),
    tool('after', { name: 'write_document' })
  ]
  for (const roomReply of [false, true]) {
    assert.deepEqual(buildRenderSegments(blocks, { roomReply }).map(s => s.type), ['group', 'single', 'group'])
  }
  blocks[1].toolRun = { name: 'generate_video', status: 'running' }
  assert.equal(buildRenderSegments(blocks)[1].type, 'single')
  blocks[1].toolRun.status = 'completed'
  assert.equal(buildRenderSegments(blocks).length, 1, 'a legacy tool without receipts retains its original history row')
})

test('a live image batch starts without opening Studio, preserves partial failures and restores images after clearing finished rows', async t => {
  const queueId = 'studio-queue-one'
  const entries = [{ id: 'a', queueId }, { id: 'b', queueId }]
  const pending = []
  const result = Promise.withResolvers()
  const generateStudioImage = t.mock.fn(() => result.promise)
  const { card, media } = fixture(t, {
    generateStudioImage,
    drainPendingStudioImageTasks: async () => pending.splice(0),
    queryImageLibrary: async query => {
      assert.equal(query.search, queueId)
      return { items: [{ id: 'unrelated', queueId: 'elsewhere' }, ...entries] }
    },
  })
  await media.imageQueue.start()
  const run = reactive({ name: 'generate_image', id: 'call', status: 'running', progress: [] })
  const { state } = card(run)
  pending.push({ _queueId: queueId, prompt: 'Boat', providerId: 'p', model: 'm', mode: 'generate', n: 2 })
  Object.assign(run, receipt(run.name, {
    tasks: [{ index: 0, _queueId: queueId }], errors: [{ index: 1, error: 'Missing input' }]
  }))
  await flush()
  assert.equal(state.rows[0].status, 'running')
  assert.equal(state.rows[1].label, 'Missing input')
  result.resolve({ ok: true, entries })
  await flush()
  const check = () => assert.deepEqual(state.rows.map(row => row.src || row.label),
    ['studio-img://i/a/full', 'studio-img://i/b/full', 'Missing input'])
  check()
  media.imageQueue.clearFinished([])
  await flush()
  check()
  assert.equal(generateStudioImage.mock.callCount(), 1)
})

test('chat follows image failures and manual retries without replacing the message', async t => {
  const queueId = 'studio-queue-retry'
  let calls = 0
  const { card, media } = fixture(t, {
    generateStudioImage: async () => ++calls === 1 ? { ok: false, error: 'Busy' } : { ok: true, entries: [{ id: 'asset' }] },
  })
  await media.imageQueue.start()
  media.imageQueue.enqueue({ _queueId: queueId, prompt: 'Lake', mode: 'generate' }, true)
  const { state } = card(receipt('generate_image', { tasks: [{ _queueId: queueId }] }))
  await flush()
  assert.equal(state.rows[0].label, 'Busy')
  media.imageQueue.retryTask(queueId)
  await flush()
  assert.equal(state.rows[0].src, 'studio-img://i/asset/full')
})

test('video cards share polling, observe terminal job states and unsubscribe on unmount', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let done = false
  const listCreativeCanvasVideos = t.mock.fn(async () => [
    { id: 'one', status: done ? 'success' : 'running', src: 'https://ignored.invalid' },
    { id: 'two', status: 'error', error: 'Video failed' },
    { id: 'three', status: 'running' },
  ])
  const { card } = fixture(t, { listCreativeCanvasVideos })
  const video = jobId => card(receipt('generate_video', { kind: 'video', jobId, status: 'queued' }))
  const one = video('one'), two = video('two'), three = video('three')
  assert.equal(one.state.rows[0].status, 'queued')
  t.mock.timers.tick(1)
  await flush()
  assert.equal(listCreativeCanvasVideos.mock.callCount(), 1)
  assert.equal(one.state.rows[0].status, 'running')
  assert.equal(two.state.rows[0].label, 'Video failed')
  three.app.unmount()
  done = true
  t.mock.timers.tick(2500)
  await flush()
  assert.equal(one.state.rows[0].src, 'creative-video://asset/one')
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(listCreativeCanvasVideos.mock.callCount(), 2)
})

test('speech and legacy images use local asset URLs only and show load errors inline', t => {
  const { card } = fixture(t)
  const { state } = card(receipt('generate_audio', { kind: 'audio', status: 'success', assetId: 'voice' }))
  assert.equal(state.rows[0].src, 'creative-audio://asset/voice')
  state.loadFailures.add(state.rows[0].src)
  assert.equal(state.rows[0].status, 'error')
  assert.ok(state.rows[0].label)
  const image = card(receipt('generate_image', { images: [{ id: 'older' }] }))
  assert.equal(image.state.rows[0].src, 'studio-img://i/older/full')
  for (const id of ['../other', 'https://invalid.example', 'data:image/png;base64,AA']) {
    const fake = card({ name: 'generate_audio', status: 'completed', media: [{ kind: 'audio', status: 'success', id }] })
    assert.equal(fake.state.rows[0].status, 'error')
    assert.equal(fake.state.rows[0].src, '')
  }
})

test('the lightbox only reads the full Studio file on download and keeps its format', async t => {
  const { mount, window } = rendererFixture(t)
  const url = 'studio-img://i/example/full'
  const Lightbox = await loadSetupComponent(new URL('../src/renderer/components/chat/media/ImageLightbox.vue', import.meta.url))
  const dataUrl = 'data:image/webp;base64,AAAA'
  const getImageLibraryData = t.mock.fn(async () => ({ dataUrl }))
  const saveImageToFile = t.mock.fn()
  window.electronAPI = { getImageLibraryData, saveImageToFile }
  const { state } = mount(Lightbox, { images: [{ url }] })
  assert.equal(getImageLibraryData.mock.callCount(), 0)
  await state.downloadImage(url)
  assert.deepEqual(getImageLibraryData.mock.calls[0].arguments, ['example'])
  assert.equal(saveImageToFile.mock.calls[0].arguments[0], dataUrl)
  assert.match(saveImageToFile.mock.calls[0].arguments[1], /\.webp$/)
})
