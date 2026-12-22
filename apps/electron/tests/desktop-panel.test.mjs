import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { activitySections, activityTime } from '../src/renderer/desktop-panel/activity.ts'

const Panel = await loadSetupComponent(new URL('../src/renderer/desktop-panel/DesktopPanel.vue', import.meta.url))
const Settings = await loadSetupComponent(new URL('../src/renderer/components/settings/DesktopNotificationSettings.vue', import.meta.url))

function snapshot (patch = {}) {
  return {
    preferences: { quietUntil: 0, shortcut: '', badge: true, tray: true, background: false, showTitles: false },
    platform: 'darwin', locale: 'zh-CN', theme: 'light', rows: [],
    ...patch
  }
}

async function mountPanel (t, hooks = {}) {
  const fixture = rendererFixture(t)
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    observe () {}
    disconnect () {}
  }
  t.after(() => { globalThis.ResizeObserver = original })
  const callbacks = {}
  fixture.window.matchMedia = () => ({ matches: false, addEventListener () {}, removeEventListener () {} })
  fixture.document.documentElement = { dataset: {}, style: {} }
  fixture.document.hasFocus = () => true
  const api = fixture.window.desktopPanel = {
    getState: async () => snapshot(),
    onVisible (fn) { callbacks.visible = fn; return () => { delete callbacks.visible } },
    onChange (fn) { callbacks.update = fn; return () => { delete callbacks.update } },
    read: t.mock.fn(), send: t.mock.fn(async () => {}), retrySave: t.mock.fn(async () => {}), open: t.mock.fn(), resize: t.mock.fn(),
    ...hooks
  }
  const { state, app } = fixture.mount(Panel)
  state.scroller = { scrollHeight: 100, scrollTop: 0, clientHeight: 100, offsetHeight: 100 }
  state.panel = { offsetHeight: 220 }
  state.content = { offsetHeight: 100 }
  callbacks.visible(true, 'tasks')
  await flush()
  return { app, state, api, callbacks, ...fixture }
}

test('activity preview reserves a place for each group and expands to the full list', () => {
  const rows = [
    ...Array.from({ length: 4 }, () => ({ attention: 'auth', unread: true, running: true })),
    { unread: true }, { mentioned: true }, { running: true }
  ]
  const compact = activitySections(rows, false)
  assert.deepEqual(compact.map(s => [s.key, s.count, s.items.length]), [['attention', 4, 3], ['unread', 2, 1], ['running', 1, 1]])
  assert.deepEqual(activitySections(rows, true).flatMap(s => s.items), rows)
  assert.deepEqual(activitySections([], false), [])
  assert.equal(activityTime({ running: true, startedAt: 1000 }, 3662000, true), '1:01:01')
  assert.equal(activityTime({ unread: true, updatedAt: 1000 }, 301000, false), '5m ago')
})

test('opening or closing a panel retains drafts, keeps IME input, and sends just once', async t => {
  const { app, state, api, callbacks } = await mountPanel(t)
  assert.deepEqual(api.resize.mock.calls[0].arguments, [220])
  state.draft = '你好'
  callbacks.visible(false, 'tasks')
  callbacks.visible(true, 'chat')
  await flush()
  assert.equal(state.draft, '你好')
  assert.deepEqual(api.resize.mock.calls.at(-1).arguments, [480])
  for (const input of [{ isComposing: true }, { shiftKey: true }, { keyCode: 229 }]) {
    state.editorKey({ key: 'Enter', ...input })
  }
  assert.equal(api.send.mock.callCount(), 0)
  const enter = { key: 'Enter', preventDefault () {} }
  state.editorKey(enter)
  state.editorKey(enter)
  assert.equal(api.send.mock.callCount(), 1)
  assert.deepEqual(api.send.mock.calls[0].arguments, ['你好', undefined])
  callbacks.update(snapshot({ quick: { id: 'a', running: true, messages: [{ role: 'user', text: '你好' }] } }))
  await flush()
  assert.equal(state.view, 'thread')
  assert.equal(state.draft, '')
  assert.equal(api.read.mock.callCount(), 0)
  app.unmount()
  assert.deepEqual(callbacks, {})
})

test('a hidden or scrolled-back reply stays unread, visible latest is read once, and follow-ups use the same thread', async t => {
  const { state, api, callbacks, document, window } = await mountPanel(t)
  const messages = [{ role: 'user', text: 'question' }, { role: 'assistant', text: 'reply' }]
  const quick = { id: 'a', turnId: 'turn1', running: false, messages }
  const target = { kind: 'conversation', id: 'a' }
  callbacks.visible(false, 'tasks')
  callbacks.update(snapshot({ quick, rows: [{ target, unread: true }] }))
  callbacks.visible(true, 'tasks')
  await flush()
  assert.equal(api.read.mock.callCount(), 0)
  document.hasFocus = () => false
  state.openItem({ target })
  await flush()
  assert.equal(state.view, 'thread')
  assert.equal(api.read.mock.callCount(), 0)
  document.hasFocus = () => true
  state.scroller.scrollTop = 0
  state.scroller.scrollHeight = 1000
  window.dispatchEvent({ type: 'focus' })
  assert.equal(api.read.mock.callCount(), 0)
  state.scroller.scrollTop = 900
  state.readLatest()
  state.readLatest()
  assert.equal(api.read.mock.callCount(), 1)
  assert.deepEqual(api.read.mock.calls[0].arguments, ['a', 'turn1'])
  state.draft = 'continue'
  await state.send()
  assert.deepEqual(api.send.mock.calls[0].arguments, ['continue', 'a'])
  state.openMain()
  assert.deepEqual(api.open.mock.calls[0].arguments, [{ kind: 'conversation', id: 'a', refresh: true }])
  state.openItem({ target, attention: 'auth' })
  assert.deepEqual(api.open.mock.calls[1].arguments, [target])
})

test('failed sends retain the original draft, and a slow initial snapshot cannot replace newer activity', async t => {
  let resolve
  const { state, callbacks } = await mountPanel(t, {
    getState: () => new Promise(done => { resolve = done }),
    send: async () => { throw new Error('sensitive error') }
  })
  callbacks.update(snapshot({ rows: [{ running: true }] }))
  resolve(snapshot())
  await flush()
  assert.equal(state.sections[0].count, 1)
  state.draft = 'do not drop this'
  await state.send()
  assert.equal(state.draft, 'do not drop this')
  assert.equal(state.view, 'tasks')
  assert.ok(state.error && !state.error.includes('sensitive'))
})

test('a shortcut resumes a running quick chat and retrying a failed round uses its original thread', async t => {
  const { state, api, callbacks } = await mountPanel(t)
  const turn = { role: 'user', text: 'continue here' }
  const quick = { id: 'thread-id', running: true, messages: [turn] }
  state.draft = 'another unsent draft'
  callbacks.visible(false, 'tasks')
  callbacks.update(snapshot({ quick }))
  callbacks.visible(true, 'chat')
  await flush()
  assert.equal(state.showThread, true)
  assert.equal(state.canSend, false)
  assert.equal(state.draft, '')
  callbacks.update(snapshot({ quick: { ...quick, running: false, error: 'Try again' } }))
  await flush()
  assert.equal(state.draft, turn.text)
  assert.equal(state.failedText, turn.text)
  await state.send()
  assert.deepEqual(api.send.mock.calls[0].arguments, [turn.text, quick.id])
  assert.equal(state.draft, '')
  callbacks.update(snapshot({ quick }))
  state.draft = 'my next question'
  callbacks.update(snapshot({ quick: { ...quick, running: false, error: 'Try again' } }))
  assert.equal(state.draft, 'my next question')
  state.navigate('tasks')
  assert.equal(state.draft, 'another unsent draft')
})

test('an unsaved reply stays visible and retrying only writes that turn before read and handoff', async t => {
  const { state, api, callbacks } = await mountPanel(t)
  const messages = [{ role: 'user', text: 'question' }, { role: 'assistant', text: 'reply' }]
  const quick = { id: 'a', turnId: 'turn1', messages, running: false }
  const unsaved = { ...quick, unsaved: true, error: 'Could not save' }
  callbacks.update(snapshot({ quick: unsaved }))
  state.draft = 'other draft'
  await state.send()
  callbacks.visible(false, 'tasks')
  callbacks.visible(true, 'chat')
  await flush()
  assert.equal(state.showThread, true)
  assert.deepEqual(state.quick.messages, messages)
  assert.equal(state.failedText, '')
  state.draft = 'continue'
  await state.send()
  state.openMain()
  await Promise.all([state.retrySave(), state.retrySave()])
  assert.equal(api.retrySave.mock.callCount(), 1)
  assert.deepEqual(api.retrySave.mock.calls[0].arguments, ['a', 'turn1'])
  callbacks.update(snapshot({ quick: { ...unsaved, running: true, error: undefined } }))
  await state.retrySave()
  assert.equal(api.retrySave.mock.callCount(), 1)
  assert.equal(api.send.mock.callCount(), 0)
  assert.equal(api.open.mock.callCount(), 0)
  assert.equal(api.read.mock.callCount(), 0)
  callbacks.update(snapshot({ quick }))
  await flush()
  assert.equal(state.canSend, true)
  assert.equal(state.draft, 'continue')
  assert.deepEqual(api.read.mock.calls[0].arguments, ['a', 'turn1'])
  state.openMain()
  assert.deepEqual(api.open.mock.calls[0].arguments, [{ kind: 'conversation', id: 'a', refresh: true }])
  state.navigate('tasks')
  assert.equal(state.draft, 'other draft')
})

test('settings capture shortcuts, reject plain letters and preserve the previous binding on conflict', async t => {
  const fixture = rendererFixture(t)
  const current = snapshot({ platform: 'win32' })
  const writes = []
  fixture.window.electronAPI = { desktopNotifications: {
    getState: async () => current, onChange: () => () => {},
    configure: async patch => {
      writes.push(patch)
      if (patch.shortcut === 'Alt+Q') throw new Error('conflict')
      return { ...current, preferences: { ...current.preferences, ...patch } }
    }
  } }
  const { state } = fixture.mount(Settings)
  await flush()
  const capture = event => {
    state.recording = true
    state.record({ key: 'q', code: 'KeyQ', preventDefault () {}, stopPropagation () {}, ...event })
  }
  capture({})
  capture({ metaKey: true })
  assert.equal(writes.length, 0)
  capture({ ctrlKey: true, shiftKey: true })
  await flush()
  assert.equal(state.prefs.shortcut, 'Control+Shift+Q')
  capture({ altKey: true })
  await flush()
  assert.equal(state.prefs.shortcut, 'Control+Shift+Q')
  assert.ok(state.error)
  await state.save({ shortcut: '' })
  assert.equal(state.prefs.shortcut, '')
  assert.deepEqual(writes, [{ shortcut: 'Control+Shift+Q' }, { shortcut: 'Alt+Q' }, { shortcut: '' }])
})
