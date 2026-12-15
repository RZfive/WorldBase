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

test('message list renders the complete selected conversation without virtual row ranges', async t => {
  const fixture = rendererFixture(t)
  const messages = history('complete', 1200)
  const mounted = fixture.mount(MessageList, props(messages))
  assert.equal(mounted.props.messages.length, 1200)
  assert.equal(mounted.state.virtualRows, undefined)
  assert.equal(mounted.state.messageOffsets, undefined)
  assert.equal(mounted.state.minimapRows, undefined)
  mounted.state.messagesContainer = viewport()
  mounted.state.syncViewportState()
  mounted.state.messagesContainer.scrollTop = 5000
  mounted.state.handleScroll()
  assert.equal(mounted.state.scrollTop, 5000)
  await flush()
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
  assert.equal(mounted.state.virtualRows, undefined)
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

test('sticky scrolling follows appended messages without height estimation or anchor compensation', async t => {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, props(history('stream', 3)))
  const element = viewport()
  mounted.state.messagesContainer = element
  mounted.state.syncViewportState()
  mounted.state.autoStickEnabled = true
  mounted.props.messages = history('stream', 6)
  await flush()
  assert.equal(mounted.state.autoStickEnabled, true)
  assert.equal(mounted.state.measuredMessageHeights, undefined)
  assert.equal(mounted.state.pendingAnchorDelta, undefined)
})
