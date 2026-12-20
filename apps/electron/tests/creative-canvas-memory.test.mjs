import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import './register-ts-hooks.mjs'
import { canvasHostKey, studioPageActiveKey } from '@worldbase/creative-canvas/host-ui'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const component = name => loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/' + name + '.vue', import.meta.url))
const [Studio, Detail, Viewport] = await Promise.all(['ImageStudio', 'StudioTaskDetail', 'CreativeCanvasViewport'].map(component))
const host = services => app => app.provide(canvasHostKey, { ui: {}, services })
const request = {
  mode: 'edit', providerId: 'local', model: 'edit', size: '1024x1024', prompt: 'A boat', tags: ['sea'], folder: 'Gallery',
  inputImages: ['data:image/png;base64,AA==', 'data:image/png;base64,AQ=='],
}

test('successful edits release archived originals while failed and incompletely saved edits remain usable', async t => {
  const { mount } = rendererFixture(t)
  const sent = []
  const entry = { id: 'saved', fullUrl: 'studio-img://i/saved/full', sourceImageFileNames: ['a.png', 'b.png'] }
  const { state } = mount(Studio, {}, [host({
    getImageLibraryData: async () => null,
    generateStudioImage: async payload => {
      sent.push(structuredClone(payload))
      if (payload.prompt === 'fail') return { ok: false, error: 'Offline' }
      if (payload.prompt === 'partial') return { ok: true, entries: [entry, { id: 'other', sourceImageFileNames: ['a.png'] }] }
      return { ok: true, entries: [entry] }
    },
  })])
  for (const prompt of ['fail', 'partial', request.prompt]) state.enqueueTask({ ...request, prompt })
  await flush()
  const [success, partial, failed] = state.tasks
  assert.deepEqual(sent.at(-1), request)
  assert.equal(success.status, 'success')
  assert.equal(success.request.inputImages, undefined)
  assert.equal(success.inputPreview, undefined)
  assert.deepEqual(success.entries, [entry])
  for (const task of [partial, failed]) {
    assert.deepEqual(task.request.inputImages, request.inputImages)
    assert.equal(task.inputPreview, request.inputImages[0])
  }
  assert.equal(failed.status, 'error')
})

test('task detail releases inputs on close or deactivation and ignores an older read', async t => {
  const { mount } = rendererFixture(t)
  const pending = Promise.withResolvers()
  const active = ref(true)
  const edit = id => ({ id, status: 'success', request: { mode: 'edit' }, entries: [{ id }] })
  const { props, state } = mount(Detail, { task: edit('first'), canUseAsInput: false }, [
    app => app.provide(studioPageActiveKey, active),
    host({ getImageLibraryData: async id => id === 'first' ? pending.promise : { dataUrl: 'result', sourceDataUrls: [id] } }),
  ])
  props.task = edit('second')
  await flush()
  pending.resolve({ dataUrl: 'result', sourceDataUrls: ['stale'] })
  await flush()
  assert.deepEqual(state.inputImages, ['second'])
  active.value = false
  await flush()
  assert.deepEqual(state.inputImages, [])
  active.value = true
  await flush()
  assert.deepEqual(state.inputImages, ['second'])
  props.task = null
  await flush()
  assert.deepEqual(state.inputImages, [])
})

function viewport (t, count) {
  const { mount, window } = rendererFixture(t)
  window.location = { href: 'https://example.invalid/' }
  const timers = new Map()
  let timer = 0
  window.setTimeout = callback => { timers.set(++timer, callback); return timer }
  window.clearTimeout = id => timers.delete(id)
  const original = globalThis.Image
  globalThis.Image = class {
    naturalWidth = 4096
    naturalHeight = 2160
    removeAttribute (name) { delete this[name] }
  }
  t.after(() => {
    if (original) globalThis.Image = original
    else delete globalThis.Image
  })
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: String(i), kind: 'image', src: 'blob:node-' + i, width: 120, height: 90,
  }))
  const { state, props, app } = mount(Viewport, { nodes, edges: [], selectedIds: [], selectedId: null }, [host({})])
  function frame (start, length) {
    const items = props.nodes.slice(start, start + length).map(node => ({ node, rect: node }))
    const visible = state.prepareVisualThumbs(items)
    state.evictThumbs(visible)
  }
  return { state, props, app, frame, timers }
}

test('panning over 2,000 slow images only retains the current four decodes and cannot revive stale loads', t => {
  const { state, frame, app, timers } = viewport(t, 2000)
  frame(0, 20)
  const old = state.thumbs.get('blob:node-0').image
  const late = old.onload
  for (let i = 1; i < 100; i++) frame(i * 20, 20)
  assert.equal(state.thumbs.size, 4)
  assert.equal(timers.size, 4)
  assert.ok(state.thumbs.has('blob:node-1980'))
  assert.equal(old.src, undefined)
  assert.equal(old.onload, null)
  frame(0, 20)
  late()
  const current = state.thumbs.get('blob:node-0')
  assert.equal(current.state, 'loading')
  timers.get(current.timer)()
  frame(0, 20)
  assert.equal(current.state, 'error')
  assert.equal(state.thumbs.get('blob:node-4').state, 'loading')
  app.unmount()
  assert.equal(timers.size, 0)
  assert.equal(state.thumbs.size, 0)
  assert.equal(state.thumbBytes, 0)
})

test('large visible thumbnails stay pinned, offscreen pixels and textures are evicted, and only current dimensions survive', t => {
  const { state, frame, props } = viewport(t, 3)
  frame(0, 3)
  for (const { image } of state.thumbs.values()) image.onload()
  const destroy = t.mock.fn()
  state.pixiTextures.set('blob:node-0', { destroy })
  frame(0, 3)
  assert.equal(state.thumbs.size, 3)
  frame(2, 1)
  assert.deepEqual([...state.thumbs.keys()], ['blob:node-2'])
  assert.deepEqual(destroy.mock.calls.map(call => call.arguments), [[true]])
  assert.equal(state.pixiTextures.size, 0)
  assert.deepEqual(state.mediaSizes.get('blob:node-0'), { width: 4096, height: 2160 })
  props.nodes = props.nodes.slice(2)
  frame(0, 1)
  assert.deepEqual([...state.mediaSizes.keys()], ['blob:node-2'])
  props.nodes = []
  frame(0, 0)
  assert.equal(state.mediaSizes.size, 0)
  assert.equal(state.thumbs.size, 0)
  assert.equal(state.thumbBytes, 0)
})
