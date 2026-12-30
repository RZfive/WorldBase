import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import { dispatchGuestPointer, interruptibleDelay } from '../src/renderer/components/app/browser-pointer.ts'
import { assertPageAction, assertPageTarget, requirePageTarget } from '../src/shared/page-automation-security.ts'

function pointerFixture () {
  const events = []
  const feedback = []
  const controller = new AbortController()
  const guest = { sendInputEvent: event => { events.push(event) } }
  const request = {
    type: 'drag', durationMs: 0, start: { x: 5, y: 8 }, end: { x: 13, y: 16 }, zoom: 1.5,
    report: (point, phase) => feedback.push({ ...point, phase }),
    assertCurrent () {}, confirmTarget: async () => {}, signal: controller.signal
  }
  return { guest, events, feedback, request, controller }
}

test('drag emits zoom-correct guest coordinates, pressed moves and local pointer feedback', async () => {
  const { guest, events, feedback, request } = pointerFixture()
  await dispatchGuestPointer(guest, request)
  assert.deepEqual(events.map(event => [event.type, event.x, event.y]), [
    ['mouseMove', 8, 12], ['mouseDown', 8, 12], ['mouseMove', 14, 18],
    ['mouseMove', 20, 24], ['mouseUp', 20, 24]
  ])
  assert.ok(events.slice(2, 4).every(event => event.modifiers.includes('leftButtonDown')))
  assert.deepEqual(feedback.map(update => update.phase), ['move', 'down', 'drag', 'drag', 'up'])
  assert.deepEqual(feedback.at(-1), { x: 20, y: 24, phase: 'up' })
})

test('a new overlay or a cancelled target check prevents a stale click', async () => {
  for (const changed of [true, false]) {
    const { guest, events, request, controller } = pointerFixture()
    await assert.rejects(dispatchGuestPointer(guest, {
      ...request, type: 'click', end: undefined,
      confirmTarget: async () => {
        if (changed) throw new Error('overlay')
        controller.abort(new Error('manual takeover'))
      }
    }), /overlay|manual takeover/)
    assert.deepEqual(events.map(event => event.type), ['mouseMove'])
  }
})

test('a takeover during drag releases the button outside the guest and never reaches the destination', async () => {
  const { guest, events, request, controller } = pointerFixture()
  request.report = (_, phase) => { if (phase === 'drag') controller.abort(new Error('manual takeover')) }
  await assert.rejects(dispatchGuestPointer(guest, request), /manual takeover/)
  assert.equal(events.length, 4)
  assert.deepEqual(events.at(-1), { type: 'mouseUp', x: -1, y: -1, button: 'left', clickCount: 1 })
})

test('a takeover interrupts stalled native events and releases a held drag without waiting for IPC', { timeout: 1000 }, async () => {
  for (const stall of ['confirm', 'down', 'drag']) {
    const { guest, events, request, controller, feedback } = pointerFixture()
    const pending = () => {
      queueMicrotask(() => controller.abort(new Error('user takeover')))
      return new Promise(() => {})
    }
    if (stall === 'confirm') request.confirmTarget = pending
    guest.sendInputEvent = event => {
      events.push(event)
      if ((event.type === 'mouseDown' && stall === 'down') ||
          (event.modifiers && stall === 'drag') || event.type === 'mouseUp') return pending()
    }
    await assert.rejects(dispatchGuestPointer(guest, request), /user takeover/)
    if (stall === 'confirm') assert.deepEqual(events.map(event => event.type), ['mouseMove'])
    else assert.deepEqual(events.at(-1), { type: 'mouseUp', x: -1, y: -1, button: 'left', clickCount: 1 })
    assert.ok(!feedback.some(point => point.phase === 'up' || point.phase === 'click'))
  }
})

test('a failed mouseUp attempts one off-target release and preserves the native error', async () => {
  const { guest, events, request } = pointerFixture()
  guest.sendInputEvent = async event => {
    events.push(event)
    if (event.type === 'mouseUp') throw new Error(event.x < 0 ? 'cleanup failed' : 'dispatch failed')
  }
  await assert.rejects(dispatchGuestPointer(guest, request), /dispatch failed/)
  assert.deepEqual(events.slice(-2).map(event => [event.type, event.x, event.y]), [
    ['mouseUp', 20, 24], ['mouseUp', -1, -1]
  ])
})

const vue = await readFile(new URL('../src/renderer/components/app/BrowserWebView.vue', import.meta.url), 'utf8')
function section (start, end) {
  const from = vue.indexOf(start)
  const to = vue.indexOf(end, from)
  assert.ok(from >= 0 && to > from)
  return vue.slice(from, to)
}
const browser = stripTypeScriptTypes([
  section('async function executeInPage<T>', 'const ARTICLE_TEXT_LIMIT'),
  section('const MAX_ACTION_DEPTH', 'function canWebviewGo'),
  section('async function runAutomationAction(', 'function readWebviewUrl')
].join('\n'))

function makeGuest () {
  const controller = new AbortController()
  let actions = 0
  let wake = 0
  const location = new URL('https://fixture.test/')
  const guest = {
    location, window: new EventTarget(), Event,
    document: { querySelectorAll () { return [] }, querySelector () { return null } },
    setTimeout (fn, ms) {
      queueMicrotask(() => controller.abort(new Error('cancelled inside guest')))
      return setTimeout(fn, ms)
    },
    clearTimeout (timer) { wake++; clearTimeout(timer) }
  }
  const host = {
    assertPageAction, assertPageTarget, requirePageTarget, interruptibleDelay,
    getWebContentsId: () => 7, getURL: () => location.href,
    cleanPageExecutionMessage: message => message,
    window: { setTimeout, clearTimeout, location: { origin: 'https://host.test' } },
    webviewRef: { value: { executeJavaScript: async code => {
      actions++
      return runInNewContext(code, guest)
    } } }
  }
  const run = new Function(...Object.keys(host), browser + '\nreturn runAutomationAction')(...Object.values(host))
  return { controller, run, actions: () => actions, wake: () => wake }
}

test('cancelling a pending wait stops the rest of a batch before dispatch', async () => {
  const { run, controller, actions } = makeGuest()
  const work = run({ type: 'batch', actions: [
    { type: 'wait', timeoutMs: 30_000 }, { type: 'click', selector: 'button' }
  ] }, controller.signal)
  controller.abort(new Error('deadline'))
  await assert.rejects(work, /deadline/)
  assert.equal(actions(), 0)
})

test('abort interrupts the pending readiness timer inside a guest and prevents later fields', async () => {
  const { run, controller, actions, wake } = makeGuest()
  await assert.rejects(run({ type: 'batch_input', fields: [
    { selector: '#delayed', text: 'first' }, { selector: '#late', text: 'second' }
  ] }, controller.signal), /cancelled inside guest/)
  assert.equal(wake(), 1)
  assert.equal(actions(), 2, 'one guest dispatch and one cancellation')
})

test('batch progress counts only successful outer steps and is available before cancellation', async () => {
  const { run, controller, actions } = makeGuest()
  const step = { type: 'wait', timeoutMs: 0 }
  const progress = []
  const work = run({ type: 'batch', actions: [
    step, { type: 'batch', actions: [step, step] }, { type: 'click', selector: '#late' }
  ] }, controller.signal, count => {
    progress.push(count)
    if (count === 2) controller.abort(new Error('deadline'))
  })
  await assert.rejects(work, /deadline/)
  assert.deepEqual(progress, [1, 2])
  assert.equal(actions(), 0, 'a cancelled batch must not dispatch the next guest event')
})

test('batch progress excludes a failed step and agrees with the returned count', async () => {
  const { run, controller } = makeGuest()
  const progress = []
  const result = await run({ type: 'batch', actions: [
    { type: 'wait', timeoutMs: 0 }, { type: 'extract', selector: '#missing' }
  ] }, controller.signal, count => progress.push(count))
  assert.equal(result.ok, false)
  assert.equal(result.completed, 1)
  assert.match(result.error, /Element not found/)
  assert.deepEqual(progress, [1])
})
