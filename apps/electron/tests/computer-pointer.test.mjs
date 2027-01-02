import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { transform } from 'esbuild'
import { computerPointerHtml } from '../electron/main-process/computer-pointer-view.ts'

const source = await readFile(new URL('../electron/main-process/computer-pointer.ts', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'ts', format: 'cjs' })
const bounds = { x: -1440, y: 60, width: 1440, height: 900 }
const move = {
  phase: 'move', id: 'a', kind: 'double_click', x: 1440, y: 900,
  width: 2880, height: 1800, scope: 'primary_display'
}
const finish = { phase: 'finish', id: 'a', completed: true }

function fixture (t, execute) {
  const calls = []
  const windows = []
  class BrowserWindow extends EventEmitter {
    constructor (options) {
      super()
      windows.push(this)
      this.options = options
      this.webContents = Object.assign(new EventEmitter(), {
        getURL: () => this.url,
        setWindowOpenHandler () {},
        setZoomFactor () {},
        executeJavaScript: script => {
          calls.push(script)
          return execute?.(script)
        }
      })
    }
    async loadURL (url) { this.url = url }
    getContentBounds () { return this.options }
    setIgnoreMouseEvents (value) { this.ignoresInput = value }
    setAlwaysOnTop () {}
    setVisibleOnAllWorkspaces () {}
    setMenu () {}
    setBounds () {}
    showInactive () { calls.push('showInactive') }
    hide () { calls.push('hide') }
    isDestroyed () { return this.destroyed }
    destroy () { this.destroyed = true; this.emit('closed') }
  }
  const screen = {
    getPrimaryDisplay: () => ({ bounds }),
    getAllDisplays: () => [{ bounds }, { bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]
  }
  const module = {}
  new Function('require', 'module', code)(() => ({ BrowserWindow, screen, computerPointerHtml }), module)
  const controller = new AbortController()
  t.after(() => controller.abort())
  return {
    calls, windows, controller,
    send: async payload => (await module.exports.showComputerPointer('root', payload, controller.signal)).shown
  }
}

test('pointer scales native coordinates once, lands at the edge, and reuses only a completed position', async t => {
  const { send, calls, windows } = fixture(t)
  assert.ok(await send(move))
  const [win] = windows
  assert.equal(win.options.focusable, false)
  assert.equal(win.ignoresInput, true)
  assert.equal(win.options.webPreferences.sandbox, true)
  assert.equal(await send({ ...finish, id: 'older' }), false)
  assert.deepEqual(calls, ['showInactive', 'window.movePointer(...[600,378,720,450])'])
  assert.ok(await send(finish))
  assert.deepEqual(calls.slice(-3), ['window.pulsePointer("double_click")', 'hide', 'window.clearPointer()'])
  assert.ok(await send({ ...move, id: 'b', x: 2879, y: 1799 }))
  assert.equal(calls.at(-1), 'window.movePointer(...[720,450,1439,899])')
  assert.equal(await send({ ...finish, id: 'b', completed: false }), false)
  assert.deepEqual(calls.slice(-2), ['hide', 'window.clearPointer()'])
  assert.ok(await send({ ...move, id: 'c', x: 0, y: 0 }))
  assert.equal(calls.at(-1), 'window.movePointer(...[720,450,0,0])')
  assert.equal(windows.length, 1)
})

test('invalid or non-pointing actions never create windows, X11 uses the entire desktop', async t => {
  const { send, calls, windows } = fixture(t)
  for (const patch of [
    { kind: 'type' }, { scope: 'unknown' }, { id: '' }, { x: -1 }, { x: 2880 },
    { y: 1800 }, { width: 0 }, { height: Infinity }, { x: NaN }, { y: '2' }
  ]) assert.equal(await send({ ...move, ...patch }), false)
  assert.equal(windows.length, 0)
  assert.ok(await send({ ...move, scope: 'x11_root', kind: 'scroll' }))
  assert.equal(calls.at(-1), 'window.movePointer(...[1560,468,1680,540])')
  assert.ok(await send(finish))
  assert.equal(calls.at(-3), 'window.pulsePointer("scroll")')
})

test('abort settles a pending renderer call and destroys the transparent window', async t => {
  const { send, windows, calls, controller } = fixture(t, () => new Promise(() => {}))
  const moving = send(move)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  assert.equal(await moving, false)
  assert.equal(windows[0].destroyed, true)
  assert.equal(await send(finish), false)
  assert.equal(calls.length, 2)
})
