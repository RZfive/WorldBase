import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { ipcMain } from 'electron'
import { ScheduledTaskPermissions } from '../src/main/scheduler/scheduled-task-permissions.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Card = await loadSetupComponent(new URL('../src/renderer/components/app/ScheduledTaskPermissionCard.vue', import.meta.url))
const operation = {
  scheduleId: 'report', conversationId: 'conv-1', permissionId: 'perm-1', taskName: 'Daily report',
  toolName: 'write_file', argsSummary: 'Report <b>text</b>', deadlineMs: 300_000
}

function harness (t) {
  const events = new EventEmitter()
  for (const key of ['on', 'removeListener']) ipcMain[key] = events[key].bind(events)
  const queue = new ScheduledTaskPermissions()
  const cards = []
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false,
    send: (name, card) => {
      assert.equal(name, 'scheduler:permissionChanged')
      cards.push(card)
      events.emit('card', card)
    }
  })
  const win = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const from = { sender, senderFrame: sender.mainFrame }
  const ask = (overrides = {}, fields = {}, window = win) => queue.handle(window, {
    streamId: 'worldbase-scheduler-report', requestKind: 'scheduler.permission',
    payload: { ...operation, ...overrides }, ...fields
  })
  const close = (overrides = {}) => ask(overrides, { requestKind: 'scheduler.permissionClosed' })
  const answer = (cardId, approved, event = from) => events.emit('scheduler:permissionResponse', event, { cardId, approved })
  t.after(() => {
    assert.equal(events.listenerCount('scheduler:permissionResponse'), 0)
    assert.equal(events.listenerCount('scheduler:permissionListener'), 0)
    assert.deepEqual(sender.eventNames(), [])
    assert.equal(win.listenerCount('closed'), 0)
    delete ipcMain.on
    delete ipcMain.removeListener
  })
  return { ask, close, answer, cards, events, sender, win, from, queue }
}

test('only the original main frame can approve the visible task, once and in order', async t => {
  const { ask, answer, cards, events, from } = harness(t)
  const first = ask({ secret: 'never-forward' })
  const second = ask({ permissionId: 'perm-2', toolName: 'mcp_call' })
  const card = cards.at(-1)
  assert.equal(card.taskName, operation.taskName)
  assert.equal(card.argsSummary, operation.argsSummary)
  assert.equal(card.toolName, operation.toolName)
  assert.equal(card.pendingCount, 2)
  assert.doesNotMatch(JSON.stringify(cards), /never-forward|mcp_call|perm-1|conv-1/)
  events.emit('auth:response', from, { requestId: card.cardId, approved: true })
  answer(card.cardId, true, { sender: {}, senderFrame: from.senderFrame })
  answer(card.cardId, true, { ...from, senderFrame: {} })
  answer('perm-2', true)
  assert.equal(cards.length, 2)
  answer(card.cardId, true)
  assert.equal(cards.at(-1).toolName, 'mcp_call')
  assert.deepEqual(await first, { approved: true })
  answer(card.cardId, true)
  assert.equal(cards.at(-1).pendingCount, 1)
  answer(cards.at(-1).cardId, false)
  assert.deepEqual(await second, { approved: false })
  assert.equal(cards.at(-1), null)
})

test('a Rust close matches the permission, task and conversation and retires queued cards too', async t => {
  const { ask, close, cards, answer } = harness(t)
  const first = ask()
  const second = ask({ permissionId: 'perm-2' })
  const { cardId } = cards.at(-1)
  await close({ conversationId: 'other' })
  assert.equal(cards.at(-1).pendingCount, 2)
  await close({ permissionId: 'perm-2' })
  assert.deepEqual(await second, { approved: false })
  assert.equal(cards.at(-1).cardId, cardId)
  await close()
  answer(cardId, true)
  assert.deepEqual(await first, { approved: false })
  assert.equal(cards.at(-1), null)
})

test('the five-minute ceiling includes queue time and rejects late replies even before timers run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 })
  const { ask, cards, answer } = harness(t)
  const first = ask({ deadlineMs: 600_000 })
  const second = ask({ permissionId: 'perm-2', deadlineMs: 1_000 })
  t.mock.timers.tick(1000)
  assert.deepEqual(await second, { approved: false })
  assert.equal(cards.at(-1).expiresAt, 310_000)
  t.mock.timers.setTime(310_001)
  answer(cards.at(-1).cardId, true)
  assert.deepEqual(await first, { approved: false })
  const third = ask()
  t.mock.timers.tick(300_000)
  assert.deepEqual(await third, { approved: false })
  assert.equal(cards.at(-1), null)
})

test('missing window, bad routing and incomplete requests never present a card', async t => {
  const { ask, cards, sender } = harness(t)
  for (const request of [
    ask({}, {}, null), ask({}, { streamId: 'chat-stream' }),
    ask({ scheduleId: 'other' }), ask({ permissionId: '' }), ask({ deadlineMs: 0 }), ask({ argsSummary: null })
  ]) assert.deepEqual(await request, { approved: false })
  assert.equal(cards.length, 0)
  sender.send = () => { throw new Error('unavailable') }
  assert.deepEqual(await ask(), { approved: false })
})

test('a failure to retire the original card cannot return an approval', async t => {
  const { ask, answer, cards, sender } = harness(t)
  const result = ask()
  sender.send = () => { throw new Error('window no longer receives updates') }
  answer(cards[0].cardId, true)
  assert.deepEqual(await result, { approved: false })
})

for (const stop of ['exit', 'dispose']) {
  test('Rust ' + stop + ' clears native approvals without sending a stale reply to the next process', async t => {
    const { win, cards, answer, queue } = harness(t)
    const replies = []
    const client = new RustHarnessClient({
      workspace: process.cwd(), dataDir: process.cwd(), onEvent () {},
      onHostRequest: request => queue.handle(win, request)
    })
    client.respondHost = async (requestId, result) => { replies.push({ requestId, result }) }
    const frame = {
      kind: 'host_request', requestKind: 'scheduler.permission', requestId: 'host-1',
      streamId: 'worldbase-scheduler-report', payload: operation
    }
    client.handleEvent(frame)
    const staleId = cards.at(-1).cardId
    client.cancelManagedPermissions('other-chat')
    assert.equal(cards.at(-1).cardId, staleId)
    if (stop === 'exit') client.handleExit(new Error('test exit'))
    else client.dispose()
    assert.equal(cards.at(-1), null)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(replies, [])
    client.handleEvent({ ...frame, requestId: 'host-2' })
    const next = cards.at(-1)
    assert.notEqual(next.cardId, staleId)
    answer(staleId, true)
    assert.equal(cards.at(-1).cardId, next.cardId)
    answer(next.cardId, true)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(replies, [{ requestId: 'host-2', result: { approved: true } }])
  })
}

for (const loss of ['closed', 'did-navigate', 'render-process-gone', 'destroyed', 'abort']) {
  test(loss + ' clears pending scheduled approvals', async t => {
    const { ask, cards, sender, win, answer } = harness(t)
    const controller = new AbortController()
    const pending = ask({}, { signal: controller.signal })
    const { cardId } = cards.at(-1)
    if (loss === 'abort') controller.abort()
    else (loss === 'closed' ? win : sender).emit(loss)
    answer(cardId, true)
    assert.deepEqual(await pending, { approved: false })
  })
}

test('the main card recovers startup requests, never auto-approves, and cancels on unmount', async t => {
  const { ask, events, answer, from } = harness(t)
  const fixture = rendererFixture(t)
  const first = ask()
  const second = ask({ permissionId: 'perm-2', toolName: 'run_shell_command' })
  fixture.window.electronAPI = {
    onScheduledTaskPermission (callback) {
      events.on('card', callback)
      events.emit('scheduler:permissionListener', from, true)
      return () => {
        events.off('card', callback)
        events.emit('scheduler:permissionListener', from, false)
      }
    },
    respondScheduledTaskPermission: answer
  }
  const { state, app } = fixture.mount(Card)
  assert.equal(state.current.pendingCount, 2)
  assert.equal(state.current.argsSummary, operation.argsSummary)
  state.respond(true)
  assert.deepEqual(await first, { approved: true })
  assert.equal(state.current.toolName, 'run_shell_command')
  app.unmount()
  assert.deepEqual(await second, { approved: false })
})
