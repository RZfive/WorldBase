import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { ipcMain } from 'electron'
import { ElectronToolRegistry } from '../src/main/ai-harness/electron-tool-registry.ts'
import { activeSurfaceContext } from '../src/main/ai-harness/active-surface.ts'
import { requestSudoPassword, waitForToolAuthorization } from '../src/main/ai-host/agent/tools/user-auth.ts'
import { PermissionEngine } from '../src/main/ai-host/agent/permissions/permission-engine.ts'

function approvalWindow (t) {
  const events = new EventEmitter()
  for (const method of ['on', 'removeListener']) ipcMain[method] = events[method].bind(events)
  const controller = new AbortController()
  const calls = []
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {},
    send: (event, data) => calls.push({ event, ...data }),
    isDestroyed: () => false
  })
  const win = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const answer = (approved, source = sender, requestId = 'ask', senderFrame = sender.mainFrame) => {
    events.emit('auth:response', { sender: source, senderFrame }, { requestId, approved })
  }
  t.after(() => {
    controller.abort()
    delete ipcMain.on
    delete ipcMain.removeListener
    assert.equal(events.listenerCount('auth:response'), 0)
    assert.deepEqual(sender.eventNames(), [])
    assert.equal(win.listenerCount('closed'), 0)
  })
  return { win, controller, calls, answer }
}

function harness (t, legacyMode, overrides = {}) {
  const { win, controller, calls, answer } = approvalWindow(t)
  const notifications = []
  const request = { requestId: 'ask', conversationId: 'c', sessionId: 's', title: 'Approval', detail: 'notes.md' }
  let update
  const result = waitForToolAuthorization({
    win, signal: controller.signal, request: { ...request, reviewStatus: 'reviewing', ...overrides },
    mode: legacyMode,
    onStatus: listener => { update = listener },
    onWaiting: pending => notifications.push(pending)
  })
  t.after(() => {
    assert.equal(calls.filter(call => call.event === 'auth:resolved').length, 1)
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

for (const [label, mode] of [['native', undefined], ['host', () => 'strict']]) {
  test('unanswered ' + label + ' Bot approval expires once and rejects late replies', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const h = harness(t, mode, { conversationId: 'bot:daily', reviewStatus: 'manual' })
    assert.equal(h.calls[0].conversationId, 'bot:daily')
    t.mock.timers.tick(299_999)
    assert.equal(h.notifications[0](), true)
    t.mock.timers.tick(1)
    h.answer(true)
    h.update?.({ approved: true })
    assert.equal(await h.result, false)
    assert.equal(h.notifications[0](), false)
    assert.deepEqual(h.calls.at(-1), { event: 'auth:resolved', requestId: 'ask', approved: false })
  })
}

test('Bot authorization can complete before the deadline and ordinary chats keep waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, undefined, { conversationId: 'bot:active' })
  h.update({ reviewStatus: 'manual' })
  h.answer(true)
  assert.equal(await h.result, true)
  const chat = harness(t, undefined, { reviewStatus: 'manual' })
  t.mock.timers.tick(600_000)
  assert.equal(chat.notifications[0](), true)
  chat.answer(true)
  assert.equal(await chat.result, true)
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
  answer(false, undefined, 'ask', {})
  answer(false, undefined, 'other')
  answer(true)
  assert.equal(await result, true)
  assert.equal(notifications[0](), false)
})

test('changing a handoff reason updates one card without repeating the alert or keeping stale text', async t => {
  const { calls, result, update, notifications } = harness(t, undefined, { reviewStatus: 'manual', reviewReason: 'required' })
  update({ reviewStatus: 'manual', reviewReason: 'timeout' })
  update({ reviewStatus: 'manual', reviewReason: 'timeout' })
  update({ reviewStatus: 'reviewing' })
  update({ reviewStatus: 'manual' })
  assert.deepEqual(calls.map(x => [x.requestId, x.reviewStatus, x.reviewReason]), [
    ['ask', 'manual', 'required'], ['ask', 'manual', 'timeout'],
    ['ask', 'reviewing', undefined], ['ask', 'manual', undefined]
  ])
  assert.equal(notifications.length, 1)
  update({ approved: false })
  assert.equal(await result, false)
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
  ['renderer destruction', h => h.win.webContents.emit('destroyed')],
  ['renderer crash', h => h.win.webContents.emit('render-process-gone')],
  ['page reload', h => h.win.webContents.emit('did-navigate')]
]) {
  test(name + ' closes the card once, including late status events', async t => {
    const h = harness(t)
    stop(h)
    h.update({ approved: true })
    assert.equal(await h.result, false)
    assert.equal(h.calls.at(-1).approved, false)
  })
}

test('reload removes pending prompts and legacy authorization polls without a reply', async t => {
  const h = harness(t, () => 'strict')
  const pending = requestSudoPassword(() => h.win, () => ({}), undefined, 'example')
  const sender = h.win.webContents
  assert.equal(sender.listenerCount('did-navigate'), 1)
  sender.emit('did-navigate-in-page')
  assert.equal(h.notifications[0](), true)
  sender.emit('did-navigate')
  assert.equal(h.notifications[0](), false)
  assert.equal(await h.result, false)
  assert.equal(await pending, null)
})

test('a host-only request stays manual in review mode', async t => {
  const { calls, result, answer } = harness(t, () => 'review')
  assert.equal(calls[0].reviewStatus, 'manual')
  answer(false)
  assert.equal(await result, false)
})

test('active page metadata and a one-time approval do not grant session-wide page access', async t => {
  const { win, controller, calls, answer } = approvalWindow(t)
  const executed = []
  const registry = new ElectronToolRegistry({
    getNativeToolDefinitions: () => [],
    services: {
      getMainWindow: () => win,
      runPageAutomation: async (request, tabId, conversationId) => {
        executed.push([request.action.type, tabId, conversationId])
        return { ok: true, type: request.action.type, pageTarget: { tabId, webContentsId: 22, origin: 'https://example.org' } }
      }
    }
  })
  const context = {
    conversationId: 'c', sessionId: 's', authMode: 'review', abortSignal: controller.signal,
    activeSurface: activeSurfaceContext({ kind: 'browser', appId: 'wsb-news', title: 'News', url: 'https://example.org/news', origin: 'https://example.org' })
  }
  const tool = registry.createRegistrations(context).find(tool => tool.definition.name === 'interact_current_page')
  assert.equal(tool.domain, 'electron_host_override')
  assert.equal(tool.permission, 'allow') // Rust delegates the decision to the host.
  const query = { action: 'find', text: 'News', tab_id: 'news' }
  const invoke = async (args, approved) => {
    const start = calls.length
    const result = tool.handler(args)
    const prompt = calls[start]
    assert.equal(prompt?.event, 'auth:request')
    assert.equal(prompt.reviewStatus, 'manual')
    answer(approved, undefined, prompt.requestId)
    return await result
  }
  assert.equal((await invoke(query, true)).ok, true)
  for (const args of [
    query, { action: 'extract' }, { action: 'wait', timeout_ms: 10 },
    { action: 'wait_for', text: 'loaded' }, { ...query, tab_id: 'other' },
    { ...query, actions: [{ action: 'click', selector: 'button' }] },
    { action: 'batch', actions: [query, { action: 'navigate', url: 'https://example.org' }] }
  ]) assert.match((await invoke(args, false)).error, /Permission denied/)
  assert.deepEqual(executed, [['find', 'news', 'c']])
})

test('Windows elevation waits for the originating renderer in strict mode', async t => {
  const h = harness(t, () => 'strict', { windowsElevation: true })
  assert.equal(h.calls[0].reviewStatus, 'manual')
  h.answer(true, {})
  h.answer(true, undefined, 'other')
  assert.equal(h.calls.length, 1)
  h.answer(true)
  assert.equal(await h.result, true)
})

test('a managed elevation cannot be approved by a review status update', async t => {
  const h = harness(t, undefined, { windowsElevation: true, reviewStatus: 'manual' })
  h.update({ approved: true })
  assert.equal(await h.result, false)
  assert.equal(h.calls.at(-1).approved, false)
})

for (const [name, request, allowed] of [
  ['OS elevation', { windowsElevation: true }, false],
  ['an explicit tool confirmation', { reviewStatus: 'manual' }, true]
]) {
  test('automatic execution resolves ' + name + ' without prompting', async t => {
    const h = harness(t, () => 'auto', request)
    assert.equal(await h.result, allowed)
    assert.deepEqual(h.notifications, [])
    assert.deepEqual(h.calls, [{ event: 'auth:resolved', requestId: 'ask', approved: allowed }])
  })

  test('switching to automatic execution settles ' + name + ' once', async t => {
    let mode = 'strict'
    const h = harness(t, () => mode, request)
    assert.equal(h.calls[0].reviewStatus, 'manual')
    mode = 'auto'
    assert.equal(await h.result, allowed)
    h.answer(!allowed)
    assert.equal(h.calls.at(-1).approved, allowed)
  })
}

test('full access approves ordinary and pending host actions without entering OS credentials', async t => {
  const engine = new PermissionEngine({ getSessionState: () => ({ authMode: 'full' }) })
  const decision = await engine.check('write_active_terminal', { text: 'pwd' })
  // Native-only tools stay with the Rust bridge.
  assert.equal(decision.allowed, false)
  assert.equal((await engine.check('interact_current_page', { action: 'click' })).allowed, true)
  const h = harness(t, () => 'full', { reviewStatus: 'manual' })
  assert.equal(await h.result, true)
  const { win, calls } = approvalWindow(t)
  assert.equal(await requestSudoPassword(() => win, () => ({ authMode: 'full' }), undefined, 'example'), null)
  assert.deepEqual(calls, [])
})

test('automatic execution never requests a sudo credential', async t => {
  const { win, calls } = approvalWindow(t)
  assert.equal(await requestSudoPassword(() => win, () => ({ authMode: 'auto' }), undefined, 'example'), null)
  assert.deepEqual(calls, [])
})

test('a stale click cannot grant OS elevation between the mode switch and next poll', async t => {
  let mode = 'strict'
  const h = harness(t, () => mode, { reviewStatus: 'manual', windowsElevation: true })
  mode = 'auto'
  h.answer(true)
  assert.equal(await h.result, false)
})

test('automatic execution grants tool asks without a window while still enforcing explicit denials and cancellation', async () => {
  const controller = new AbortController()
  const engine = new PermissionEngine({
    getSessionState: () => ({ authMode: 'auto' }),
    getAbortSignal: () => controller.signal
  })
  engine.loadRules([
    { tool: '*', decision: 'ask' },
    { tool: 'save_current_page_as_document', argField: 'file_name', argPattern: '^private', decision: 'deny' },
    { tool: 'read_current_page', decision: 'deny' }
  ])
  const save = file_name => engine.check('save_current_page_as_document', { file_name })
  const result = await save('report.md')
  assert.equal(result.allowed, true)
  assert.equal(result.askedUser, false)
  assert.equal((await save('private-report.md')).allowed, false)
  assert.equal((await engine.check('read_current_page', {})).allowed, false)
  assert.equal((await engine.check('local_write_file', {})).allowed, false)
  controller.abort()
  assert.equal((await save('report.md')).allowed, false)
})

test('a Rust approval satisfies a host ask once without bypassing other host guards', async () => {
  const controller = new AbortController()
  const context = {
    getSessionState: () => ({ authMode: 'review' }),
    getAbortSignal: () => controller.signal,
    getMainWindow: () => null
  }
  const engine = new PermissionEngine(context)
  const page = 'interact_current_page'
  engine.loadRules([
    { tool: '*', decision: 'ask' },
    { tool: page, decision: 'deny', argField: 'action', argPattern: '^click$' }
  ])
  const args = { action: 'find' }
  const reviewed = await engine.check(page, args, true)
  assert.equal(reviewed.allowed, true)
  assert.equal(reviewed.askedUser, false)
  assert.equal((await engine.check(page, args)).allowed, false)
  assert.equal((await engine.check(page, { action: 'click' }, true)).allowed, false)
  assert.equal((await engine.check('local_write_file', {}, true)).allowed, false)
  const child = new PermissionEngine({ ...context, delegated: true })
  assert.equal((await child.check(page, args, true)).allowed, false)
  controller.abort()
  assert.equal((await engine.check(page, args, true)).allowed, false)
})

test('automatic execution grants host tool approvals including read-only page evaluation without a card', async t => {
  const { win, controller, calls } = approvalWindow(t)
  const executed = []
  const registry = new ElectronToolRegistry({
    getNativeToolDefinitions: () => [],
    services: {
      getMainWindow: () => win,
      runPageAutomation: async request => {
        executed.push(request.action.type)
        return { ok: true, type: request.action.type }
      }
    }
  })
  const context = {
    conversationId: 'c', sessionId: 's', authMode: 'auto', abortSignal: controller.signal,
    activeSurface: activeSurfaceContext({ kind: 'browser', appId: 'wsb-news', title: 'News', url: 'https://example.org/news', origin: 'https://example.org' })
  }
  const tool = registry.createRegistrations(context).find(tool => tool.definition.name === 'interact_current_page')
  assert.equal((await tool.handler({ action: 'find', text: 'News', tab_id: 'news' })).ok, true)
  assert.equal((await tool.handler({ action: 'evaluate', script: 'document.title' })).ok, true)
  await assert.rejects(tool.handler({ action: 'evaluate', script: 'document.title = "Changed"' }), /read-only page properties/)
  assert.deepEqual(executed, ['find', 'evaluate'])
  assert.equal(calls.some(call => call.event === 'auth:request'), false)
})

test('an old host-only confirmation still follows explicit auto approval', async t => {
  let mode = 'strict'
  const h = harness(t, () => mode)
  assert.equal(h.calls[0].reviewStatus, undefined)
  mode = 'auto'
  assert.equal(await h.result, true)
  assert.equal(h.notifications[0](), false)
  assert.equal(h.calls.at(-1).approved, true)
})
