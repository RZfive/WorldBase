import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Lightbox = await loadSetupComponent(new URL('../src/renderer/components/chat/media/ImageLightbox.vue', import.meta.url))
const url = 'studio-img://preview/e07fa7e2-d5c8-4f71-be79-34d6093360a8.jpg/full'
const images = [0, 1].map(partIndex => ({ url, messageIndex: 3, blockIndex: 2, partIndex }))

test('same source at different positions stays navigable and reselecting a thumbnail preserves zoom', async t => {
  const { mount } = rendererFixture(t)
  const { state } = mount(Lightbox, { images })
  const buttons = images.map(() => ({ scrollIntoView: t.mock.fn() }))
  state.strip = { children: buttons }
  state.open(3, 2, 1)
  await flush()
  assert.equal(buttons[1].scrollIntoView.mock.callCount(), 1)
  state.natural = { width: 1200, height: 800 }
  state.zoom = 2
  state.selectImage(1)
  await flush()
  assert.equal(state.loaded, true)
  assert.equal(state.zoom, 2)
  state.handleKeydown({ key: 'ArrowLeft', preventDefault () {}, stopPropagation () {} })
  await flush()
  assert.equal(state.index, 0)
  assert.equal(buttons[0].scrollIntoView.mock.callCount(), 1)
  assert.equal(state.zoom, 1)
  assert.equal(state.loaded, false)
  state.failed = true
  state.selectImage(1)
  await flush()
  assert.equal(state.failed, false)
})

test('a long screenshot fits the window, reads from the top at fitted width and zooms around the viewport centre', async t => {
  const { mount } = rendererFixture(t)
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = class { observe () {} disconnect () {} }
  t.after(() => { globalThis.ResizeObserver = original })
  const { state } = mount(Lightbox, { images })
  state.open(3, 2, 0)
  await flush()
  state.pane = {
    clientWidth: 800, clientHeight: 600, scrollTop: 0, scrollLeft: 0,
    get scrollWidth () { return Math.max(this.clientWidth, parseFloat(state.imageStyle.width)) },
    get scrollHeight () { return Math.max(this.clientHeight, parseFloat(state.imageStyle.height)) }
  }
  state.imageElement = { naturalWidth: 1600, naturalHeight: 12000 }
  state.onImageLoad({ target: state.imageElement })
  assert.equal(state.zoom, 0.05)
  state.fitImage('width')
  assert.equal(state.zoom, 0.5)
  assert.equal(state.pane.scrollTop, 0)
  state.pane.scrollTop = 300
  await state.zoomAt(1)
  assert.equal(state.pane.scrollTop, 900)
  assert.equal(state.pane.scrollLeft, 400)
  state.fitImage('window')
  assert.equal(state.pane.scrollTop, 0)
  assert.equal(state.pane.scrollLeft, 0)
})

test('downloading a tool screenshot passes the preview URL and matching extension to the host', async t => {
  const { mount, window } = rendererFixture(t)
  const saveImageToFile = t.mock.fn()
  window.electronAPI = { saveImageToFile }
  const { state } = mount(Lightbox, { images })
  await state.downloadImage(url)
  const [source, name] = saveImageToFile.mock.calls[0].arguments
  assert.equal(source, url)
  assert.match(name, /\.jpg$/)
})
