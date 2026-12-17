import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { ipcMain } from 'electron'
import { waitForToolAuthorization } from '../src/main/ai-host/agent/tools/user-auth.ts'

function harness (t, legacyMode) {
  const events = new EventEmitter()
  for (const method of ['on', 'removeListener']) ipcMain[method] = events[method].bind(events)
  const controller = new AbortController()
  const calls = []
  const notifications = []
  const sender = Object.assign(new EventEmitter(), {
    send: (event, data) => calls.push({ event, ...data }),
    isDestroyed: () => false
  })
  const win = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const request = { requestId: 'ask', conversationId: 'c', sessionId: 's', title: 'Approval', detail: 'notes.md' }
  let update
  const result = waitForToolAuthorization({
    win, signal: controller.signal, request: { ...request, reviewStatus: 'reviewing' },
    mode: legacyMode,
    onStatus: listener => { update = listener },
    onWaiting: pending => notifications.push(pending)
  })
  const answer = (approved, source = sender, requestId = 'ask') => {
    events.emit('auth:response', { sender: source }, { requestId, approved })
  }
  t.after(() => {
    controller.abort()
    assert.equal(events.listenerCount('auth:response'), 0)
    assert.equal(sender.listenerCount('destroyed'), 0)
    assert.equal(win.listenerCount('closed'), 0)
    assert.equal(calls.filter(call => call.event === 'auth:resolved').length, 1)
    delete ipcMain.on
    delete ipcMain.removeListener
  })
  return { result, answer, update, calls, notifications, win, controller }
}

test('the harness can complete a review without a manual response', async t => {
  const { result, calls, update, notifications } = harness(t)
  assert.equal(calls[0].reviewStatus, 'reviewing')
  update({ approved: true })
  assert.equal(await result, true)
  assert.deepEqual(calls[1], { event: 'auth:resolved', requestId: 'ask', approved: true })
  assert.deepEqual(notifications, [])
})

test('the same card follows Rust status updates and checks both window and request ID', async t => {
  const { calls, result, answer, update, notifications } = harness(t)
  assert.deepEqual(notifications, [])
  update({ reviewStatus: 'manual' })
  update({ reviewStatus: 'manual' })
  assert.deepEqual(calls.map(x => [x.requestId, x.reviewStatus]), [['ask', 'reviewing'], ['ask', 'manual']])
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0](), true)
  answer(false, {})
  answer(false, undefined, 'other')
  answer(true)
  assert.equal(await result, true)
  assert.equal(notifications[0](), false)
})

test('switching back to strict clears the review indicator', async t => {
  const { calls, result, update } = harness(t)
  update({})
  assert.equal(calls.length, 2)
  assert.equal(calls.at(-1).reviewStatus, undefined)
  update({ approved: false })
  assert.equal(await result, false)
})

for (const [name, stop] of [
  ['user denial', h => h.answer(false)],
  ['session cancellation', h => h.controller.abort()],
  ['window close', h => h.win.emit('closed')],
  ['renderer destruction', h => h.win.webContents.emit('destroyed')]
]) {
  test(name + ' closes the card once, including late status events', async t => {
    const h = harness(t)
    stop(h)
    h.update({ approved: true })
    assert.equal(await h.result, false)
    assert.equal(h.calls.at(-1).approved, false)
  })
}

test('a host-only request stays manual in review mode', async t => {
  const { calls, result, answer } = harness(t, () => 'review')
  assert.equal(calls[0].reviewStatus, 'manual')
  answer(false)
  assert.equal(await result, false)
})

test('an old host-only confirmation still follows explicit auto approval', async t => {
  let mode = 'strict'
  const h = harness(t, () => mode)
  assert.equal(h.calls[0].reviewStatus, undefined)
  mode = 'auto'
  assert.equal(await h.result, true)
})
