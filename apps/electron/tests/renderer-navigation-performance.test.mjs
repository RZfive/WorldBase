import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { createComputerUsePermissionState } from '../src/renderer/utils/computer-use-permissions.ts'
import { createStartupPermissionSnapshot } from '../electron/main-process/permissions/startup-snapshot.ts'
import { workspaceWidths } from '../src/renderer/components/workspace/workspace-width.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const granted = { platform: 'darwin', screen: 'granted', accessibility: true, granted: true }
const denied = { ...granted, screen: 'denied', granted: false }

test('native permissions are probed once at startup, never by status IPC reads', () => {
  let probes = 0
  const snapshot = createStartupPermissionSnapshot(() => { probes++; return granted }, denied)
  assert.equal(snapshot.get(), denied)
  assert.equal(probes, 0)
  snapshot.initialize()
  for (let i = 0; i < 1000; i++) {
    snapshot.initialize()
    assert.equal(snapshot.get(), granted)
  }
  assert.equal(probes, 1)
})

test('a failed startup probe does not turn into repeated retries during navigation', () => {
  let probes = 0
  const snapshot = createStartupPermissionSnapshot(() => { probes++; throw new Error('TCC unavailable') }, denied)
  for (let i = 0; i < 100; i++) {
    assert.equal(snapshot.initialize(), denied)
    assert.equal(snapshot.get(), denied)
  }
  assert.equal(probes, 1)
})

test('renderer startup requests share one snapshot, even after focus changes and long idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const fixture = rendererFixture(t)
  let reads = 0
  const state = createComputerUsePermissionState(() => ({ getComputerUsePermissions: async () => { reads++; return granted } }))
  await Promise.all([state.initialize(), state.initialize()])
  for (let i = 0; i < 100; i++) {
    fixture.window.dispatchEvent(new Event('focus'))
    fixture.document.dispatchEvent(new Event('visibilitychange'))
    t.mock.timers.tick(60_000)
    await state.initialize()
  }
  assert.equal(reads, 1)
  assert.equal(state.status.value, granted)
  assert.equal(fixture.window.listenerCount(), 0)
  assert.equal(fixture.document.listenerCount(), 0)
})

test('failed startup IPC stays unknown and does not recheck on button clicks', async () => {
  let reads = 0
  const state = createComputerUsePermissionState(() => ({ getComputerUsePermissions: async () => { reads++; throw new Error('offline') } }))
  assert.equal(await state.initialize(), null)
  assert.equal(await state.initialize(), null)
  assert.equal(state.granted.value, null)
  assert.equal(reads, 1)
})

test('explicit grant opens settings once but never re-probes or mutates the startup snapshot', async () => {
  let reads = 0
  let requests = 0
  const state = createComputerUsePermissionState(() => ({
    getComputerUsePermissions: async () => { reads++; return denied },
    requestComputerUsePermissions: async () => { requests++; return { granted: true } }
  }))
  await state.initialize()
  await Promise.all([state.request(), state.request()])
  assert.equal(requests, 1)
  assert.equal(reads, 1)
  assert.equal(state.status.value, denied)
  assert.equal(state.requesting.value, false)
})

const MessageList = await loadSetupComponent(new URL('../src/renderer/components/chat/messages/MessageList.vue', import.meta.url))
const WorkspacePanel = await loadSetupComponent(new URL('../src/renderer/components/workspace/WorkspacePanel.vue', import.meta.url))
const history = (prefix = 'chat', count = 40) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, role: i % 2 ? 'assistant' : 'user', content: `Message ${i}` }))
const props = (messages = history()) => ({ messages, isLoading: false, filePreview: { active: false } })
const viewport = () => ({ clientHeight: 600, clientWidth: 1000, scrollTop: 0, scrollHeight: 100_000 })

function runCallbacks (queue) {
  for (const [id, callback] of [...queue]) {
    if (queue.delete(id)) callback()
  }
}

function mockMessageStyles (t) {
  const previous = globalThis.getComputedStyle
  globalThis.getComputedStyle = () => ({ scrollPaddingTop: '48px', getPropertyValue: () => '44px' })
  t.after(() => {
    if (previous) globalThis.getComputedStyle = previous
    else delete globalThis.getComputedStyle
  })
}

test('workspace panel setup can run its immediate visibility watcher without TDZ failures', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(WorkspacePanel, {
    visible: true,
    tabs: [],
    activeTabId: null,
    workspaceWidth: 980
  })
  await flush()
  assert.equal(mounted.state.tabsCanScrollLeft, false)
  assert.equal(mounted.state.tabsCanScrollRight, false)
  assert.equal(mounted.state.tabContextMenu, null)
})

test('workspace split fits narrow screens and wide displays without losing the preferred size', () => {
  assert.deepEqual(workspaceWidths(900, 1124), { width: 764, min: 300, max: 764, preferred: 900 })
  assert.equal(workspaceWidths(900, 660).width, 300)
  assert.equal(workspaceWidths(900, 620).width, 260)
  assert.equal(workspaceWidths(1800, 2200).width, 1800)
  assert.equal(workspaceWidths(240, 1124, null, true).width, 260)
  const custom = { minWidth: 420, maxWidth: 920, defaultWidth: 660 }
  assert.deepEqual(workspaceWidths(NaN, 1440, custom), { width: 660, min: 420, max: 920, preferred: 660 })
})

test('workspace resizing starts at the visible divider, restores the split on grow and releases drag on blur', async t => {
  const fixture = rendererFixture(t)
  const widths = []
  const { state } = fixture.mount(WorkspacePanel, {
    visible: true, tabs: [], workspaceWidth: 732, onUpdateWidth: width => widths.push(width)
  })
  await flush()
  state.panelRoot = { parentElement: { clientWidth: 784 } }
  state.bindLayoutObserver()
  assert.equal(state.workspaceWidth, 424)
  state.panelRoot.parentElement.clientWidth = 1124
  state.bindLayoutObserver()
  assert.equal(state.workspaceWidth, 732)
  assert.deepEqual(widths, [])

  state.hostWidth = 784
  fixture.document.body.style.cursor = 'crosshair'
  state.startResize({ clientX: 360, button: 0 })
  fixture.document.dispatchEvent({ type: 'mousemove', clientX: 392 })
  fixture.document.dispatchEvent({ type: 'mousemove', clientX: 995 })
  fixture.document.dispatchEvent({ type: 'mousemove', clientX: 0 })
  fixture.window.dispatchEvent({ type: 'blur' })
  fixture.document.dispatchEvent({ type: 'mousemove', clientX: 500 })
  assert.deepEqual(widths, [392, 300, 424])
  assert.equal(fixture.document.body.style.cursor, 'crosshair')
})

test('message list keeps all logical rows while mounting only the latest window', async t => {
  const fixture = rendererFixture(t)
  const messages = history('complete', 1200)
  const mounted = fixture.mount(MessageList, props(messages))
  assert.equal(mounted.props.messages.length, 1200)
  assert.equal(mounted.state.renderedMessages.length, 1200)
  assert.ok(mounted.state.mountedHistory.rows.length < 50)
  assert.equal(mounted.state.mountedHistory.rows.at(-1).index, 1199)
  assert.ok(mounted.state.mountedHistory.rows[0].space > 0)
  assert.equal(mounted.state.questionEntries.length, 600)
  mounted.state.messagesContainer = viewport()
  mounted.state.syncViewportState()
  mounted.state.messagesContainer.scrollTop = 5000
  mounted.state.handleScroll()
  assert.equal(mounted.state.scrollTop, 5000)
  await flush()
})

test('long group histories mount the latest rows first and restore all older rows in idle batches', async t => {
  const fixture = rendererFixture(t)
  const messages = history('room', 100)
  const mounted = fixture.mount(MessageList, { ...props(messages), groupMode: true })
  const { state } = mounted
  assert.equal(state.renderedMessages.length, 36)
  assert.equal(state.renderedMessages[0].index, 64)
  assert.equal(state.renderedMessages.at(-1).msg.id, 'room-99')
  assert.equal(fixture.idleCallbacks.size, 0)
  runCallbacks(fixture.frames)
  assert.equal(state.renderedMessages.length, 36)
  runCallbacks(fixture.idleCallbacks)
  await flush()
  assert.equal(state.renderedMessages.length, 72)

  mounted.props.messages = history('room', 101)
  await flush()
  assert.equal(state.renderedMessages[0].index, 28)
  assert.equal(state.renderedMessages.at(-1).index, 100)
  runCallbacks(fixture.frames)
  runCallbacks(fixture.idleCallbacks)
  await flush()
  assert.deepEqual(state.renderedMessages.map(row => row.index), Array.from({ length: 101 }, (_, i) => i))
  assert.equal(fixture.frames.size, 0)
})

test('a late room snapshot preserves the reading position while older rows mount', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, { ...props([]), groupMode: true })
  const { state } = mounted
  mounted.props.messages = history('room', 80)
  await flush()
  assert.equal(state.renderedMessages.length, 36)
  state.messagesContainer = { ...viewport(), scrollTop: 172 }
  state.handleWheel({ deltaY: -20 })
  state.messageStream = {
    querySelector: () => ({
      isConnected: true,
      getBoundingClientRect: () => ({ top: state.renderedMessages.length === 36 ? 23 : 1459 })
    })
  }
  runCallbacks(fixture.frames)
  runCallbacks(fixture.idleCallbacks)
  await flush()
  assert.equal(state.messagesContainer.scrollTop, 172 + 1459 - 23)
  assert.equal(state.autoStickEnabled, false)
  assert.equal(state.newMessageCount, 0)
  runCallbacks(fixture.frames)
  assert.equal(fixture.idleCallbacks.size, 1)
  mounted.app.unmount()
  assert.equal(fixture.idleCallbacks.size, 0)
})

test('visible online receipts use absolute message indices while older rows are pending', async t => {
  const fixture = rendererFixture(t)
  mockMessageStyles(t)
  const reads = []
  const messages = history('online', 100).map(message => ({ ...message, online: { messageId: message.id } }))
  const { state } = fixture.mount(MessageList, {
    ...props(messages), groupMode: true, onReadOnlineMessages: ids => reads.push(ids)
  })
  await flush()
  state.messagesContainer = {
    ...viewport(),
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
    closest: () => null,
    querySelectorAll: () => state.renderedMessages.map(({ index }) => ({
      dataset: { messageIndex: String(index) },
      getBoundingClientRect: () => ({ top: (index - 98) * 100, bottom: (index - 97) * 100 })
    }))
  }
  state.reportVisibleOnlineMessages()
  assert.deepEqual(reads, [['online-99']])
})

test('jumping to a quoted message mounts its original index before the next idle batch', async t => {
  const fixture = rendererFixture(t)
  mockMessageStyles(t)
  const { state } = fixture.mount(MessageList, { ...props(history('room', 120)), groupMode: true })
  await flush()
  state.messagesContainer = {
    ...viewport(),
    querySelector: selector => selector === '[data-message-index="7"]' && state.renderedMessages[0].index === 7
      ? { offsetTop: 160 }
      : null
  }
  state.jumpToMessageIndex({ messageIndex: 7 })
  await flush()
  assert.equal(state.highlightedMessageKey, 'room-7')
  assert.equal(state.messagesContainer.scrollTop, 112)
  assert.equal(state.autoStickEnabled, false)
})

test('clearing a group cancels the pending batch even without idle callbacks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t, { idle: false })
  const mounted = fixture.mount(MessageList, { ...props(history('room', 120)), groupMode: true })
  runCallbacks(fixture.frames)
  t.mock.timers.tick(20)
  await flush()
  assert.equal(mounted.state.renderedMessages.length, 72)
  runCallbacks(fixture.frames)
  mounted.props.messages = []
  await flush()
  mounted.props.messages = history('new', 100)
  await flush()
  t.mock.timers.tick(1000)
  assert.equal(mounted.state.renderedMessages.length, 36)
  assert.equal(mounted.state.renderedMessages[0].msg.id, 'new-64')
  mounted.app.unmount()
  assert.equal(fixture.frames.size, 0)
})

test('switching the selected history clears gallery state and keeps the new full message array', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, props(history('first', 20)))
  await mounted.state.openAttachmentLightbox('first.png')
  assert.equal(mounted.state.gallerySnapshot.at(-1).url, 'first.png')
  mounted.props.messages = history('second', 90)
  await flush()
  assert.equal(mounted.state.galleryActive, false)
  assert.equal(mounted.state.gallerySnapshot, null)
  assert.equal(mounted.state.attachmentPreviewUrl, null)
  assert.equal(mounted.props.messages.length, 90)
  assert.equal(mounted.state.mountedHistory.rows.length, 90)
})

test('a refreshed group history keeps the open preview when messages overlap', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, { ...props(history('room', 3)), groupMode: true })
  await mounted.state.openAttachmentLightbox('attachment.png')
  const snapshot = mounted.state.gallerySnapshot
  mounted.props.messages = history('room', 4).reverse()
  await flush()
  assert.equal(mounted.state.galleryActive, true)
  assert.equal(mounted.state.gallerySnapshot, snapshot)
  assert.equal(mounted.state.attachmentPreviewUrl, 'attachment.png')
})

test('clearing history while a preview opens does not restore a stale snapshot', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, props(history('room', 2)))
  const opening = mounted.state.openAttachmentLightbox('attachment.png')
  mounted.props.messages = []
  await opening
  await flush()
  assert.equal(mounted.state.galleryActive, false)
  assert.equal(mounted.state.gallerySnapshot, null)
  assert.equal(mounted.state.attachmentPreviewUrl, null)
})

test('legacy histories at the same array positions do not share a preview', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, props([{ role: 'user', content: 'First' }]))
  await mounted.state.openAttachmentLightbox('first.png')
  mounted.props.messages = [{ role: 'user', content: 'Second' }]
  await flush()
  assert.equal(mounted.state.galleryActive, false)
})

test('short histories follow new messages without placeholder space', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, props(history('stream', 3)))
  const element = viewport()
  mounted.state.messagesContainer = element
  mounted.state.syncViewportState()
  mounted.state.autoStickEnabled = true
  mounted.props.messages = history('stream', 6)
  await flush()
  assert.equal(mounted.state.autoStickEnabled, true)
  assert.equal(mounted.state.windowed, false)
  assert.ok(mounted.state.mountedHistory.rows.every(row => row.space === 0))
  assert.equal(mounted.state.mountedHistory.after, 0)
})

test('replacing history releases removed bubble and thinking state and preserves reordered rows', async t => {
  const fixture = rendererFixture(t)
  const messages = history('room:change', 3)
  const { state, props: input } = fixture.mount(MessageList, props(messages))
  const extra = { id: 'new:reply', role: 'user', content: 'Hello' }
  input.messages = [...messages, extra]
  await flush()
  assert.ok(state.enteringMessageIds.has(extra.id))
  state.played.add('new:reply:0')
  state.played.add('room:change-1:0')
  state.toggleThinking('old-thought')
  input.messages = [extra, messages[0]]
  await flush()
  assert.deepEqual([...state.played], ['new:reply:0'])
  assert.deepEqual([...state.enteringMessageIds], ['new:reply'])
  assert.deepEqual(Object.keys(state.collapsedThinking), [])
  input.messages = []
  await flush()
  assert.equal(state.played.size, 0)
  assert.equal(state.enteringMessageIds.size, 0)
})

test('an unchanged inline image does not reread base64 on each token and can decode a second URL', async () => {
  const { vStableImage } = await import('../src/renderer/components/chat/media/image-stability.ts')
  let reads = 0
  let url = 'data:image/png;base64,' + 'A'.repeat(1024 * 1024)
  const image = Object.assign(new EventTarget(), {
    style: {}, dataset: {}, complete: false, naturalWidth: 0, naturalHeight: 0,
    getAttribute: () => { reads++; return url }
  })
  const vnode = { props: { src: url } }
  vStableImage.mounted(image, { value: false })
  assert.equal(reads, 0, 'fixed-size grids skip base64 measurement')
  vStableImage.updated(image, { oldValue: false, value: true }, vnode, vnode)
  for (let i = 0; i < 1000; i++) vStableImage.updated(image, {}, vnode, vnode)
  assert.equal(reads, 1)
  Object.assign(image, { naturalWidth: 400, naturalHeight: 200 })
  image.dispatchEvent(new Event('load'))
  assert.equal(image.style.aspectRatio, '400 / 200')
  url = 'second-image.png'
  vStableImage.updated(image, {}, { props: { src: url } }, vnode)
  Object.assign(image, { naturalWidth: 120, naturalHeight: 300 })
  image.dispatchEvent(new Event('load'))
  assert.equal(image.style.aspectRatio, '120 / 300')
})
