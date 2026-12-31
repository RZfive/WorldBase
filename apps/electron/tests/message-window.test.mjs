import assert from 'node:assert/strict'
import test from 'node:test'
import { reactive } from 'vue'
import './register-ts-hooks.mjs'
import { RowHeights } from '../src/renderer/components/chat/messages/message-window.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const MessageList = await loadSetupComponent(new URL('../src/renderer/components/chat/messages/MessageList.vue', import.meta.url))
const history = (count) => Array.from({length: count}, (_, index) => ({
  id: 'row-' + index,
  role: index % 2 ? 'assistant' : 'user',
  content: 'Message ' + index
}))

test('prefix sums seek exact row boundaries and incorporate fractional height changes', () => {
  const sizes = Array.from({length: 10003}, (_, index) => 50.25 + index % 137)
  const heights = new RowHeights(sizes)
  for (let index = 1; index < sizes.length; index += 17) {
    sizes[index] += 26.5
    assert.equal(heights.measure(index, sizes[index]), 26.5)
  }
  let offset = 0
  for (const [index, height] of sizes.entries()) {
    assert.equal(heights.top(index), offset)
    assert.equal(heights.rowAt(offset), index)
    assert.equal(heights.rowAt(offset + height - .25), index)
    offset += height
  }
  assert.equal(heights.rowAt(-1), 0)
  assert.equal(heights.rowAt(offset), sizes.length - 1)
})

function mount (t, count, extra = {}) {
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(MessageList, {
    messages: history(count), isLoading: false, filePreview: { active: false }, ...extra
  })
  const state = mounted.state
  state.messagesContainer = {
    clientHeight: 600, clientWidth: 800, scrollTop: 0, scrollHeight: count * 112.5, contains: () => true,
    querySelectorAll: () => []
  }
  state.historyOrigin = { offsetTop: 0 }
  state.syncViewportState()
  return { ...mounted, fixture }
}

test('export actions follow the last finished assistant output across messages and live blocks', t => {
  const messages = reactive(history(4))
  const { state, props } = mount(t, messages.length, { messages })
  assert.deepEqual(state.latestExport, { messageIndex: 3, blockIndex: 0 })
  messages.push(
    { role: 'assistant', speakerKind: 'human', content: 'Peer' },
    { role: 'user', content: 'Next question' },
    { role: 'assistant', content: '', blocks: [{ id: 'draft', kind: 'content', content: 'Working' }] }
  )
  props.isLoading = true
  assert.deepEqual(state.latestExport, { messageIndex: 3, blockIndex: 0 })
  const blocks = messages.at(-1).blocks
  blocks.push({ id: 'result', kind: 'content', content: 'Answer' })
  assert.deepEqual(state.latestExport, { messageIndex: 6, blockIndex: 0 })
  props.isLoading = false
  assert.deepEqual(state.latestExport, { messageIndex: 6, blockIndex: 1 })
  blocks.push({ id: 'gap', kind: 'content', content: '\n\u200b' }, { id: 'error', kind: 'error', message: 'Failed' })
  messages.push({ role: 'assistant', content: '', blocks: [{ id: 'error-only', kind: 'error', message: 'Failed' }] })
  assert.deepEqual(state.latestExport, { messageIndex: 6, blockIndex: 1 })
})

test('long histories keep bounded message components when seeking, selecting, editing and returning to the tail', async t => {
  const { state, fixture, props } = mount(t, 5000)
  const rows = () => state.mountedHistory.rows
  assert.equal(state.renderedMessages.length, 5000)
  assert.ok(rows().length < 50)
  assert.equal(rows().at(-1).index, 4999)
  state.handleWheel({deltaY:-1})
  state.messagesContainer.scrollTop = 225000
  state.handleScroll()
  const middle = rows()
  assert.ok(middle.some(row => row.index === 2000))
  assert.ok(middle.length < 50)
  assert.ok(middle[0].space > 0)
  assert.ok(state.mountedHistory.after > 0)
  assert.equal(state.latestExport.messageIndex, 4999)
  state.messagesContainer.scrollTop += 10
  state.handleScroll()
  assert.equal(rows(), middle, 'small scroll events leave the mounted range untouched')
  const node = index => ({ nodeType: 1, closest: () => ({dataset:{messageIndex:String(index)}}) })
  fixture.window.getSelection = () => ({ isCollapsed: false, anchorNode: node(2001), focusNode: node(2002) })
  props.editingMessageId = 'row-2005'
  state.messagesContainer.scrollTop = 0
  state.handleScroll()
  assert.equal(rows()[0].index, 0)
  assert.deepEqual(rows().slice(-3).map(row => row.index), [2001,2002,2005])
  assert.ok(rows().length < 50)
  props.editingMessageId = null
  fixture.window.getSelection = () => null
  state.scrollToBottom()
  await flush()
  assert.equal(rows().at(-1).index, 4999)
  assert.ok(rows().length < 50)
  assert.equal(state.autoStickEnabled, true)
})

test('streaming follows message growth without scrolling through the floating dock clearance', async t => {
  const { state, props, fixture } = mount(t, 20)
  await flush()
  const viewport = state.messagesContainer
  const bottom = viewport.scrollHeight - viewport.clientHeight
  viewport.scrollTop = bottom
  state.dockClearance = { offsetHeight: 140 }
  viewport.scrollHeight += 140
  props.messages = history(20)
  await flush()
  assert.equal(viewport.scrollTop, bottom, 'a tool update with no new text leaves the transcript in place')
  assert.equal(state.atBottom, true)
  viewport.scrollHeight += 36
  props.messages = history(21)
  await flush()
  assert.equal(viewport.scrollTop, bottom + 36)
  fixture.window.matchMedia = () => ({ matches: true })
  state.returnToBottom()
  await flush()
  assert.equal(viewport.scrollTop, bottom + 36 + 140, 'an explicit jump reveals the covered lines')
  props.messages = history(21)
  await flush()
  assert.equal(viewport.scrollTop, bottom + 36 + 140, 'streaming does not undo a manual scroll')
})

test('resize corrections preserve an off-bottom reader and ignore changes below the viewport', async t => {
  const { state } = mount(t, 500)
  let measure
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor (fn) { measure = fn }
    observe () {}
    disconnect () {}
  }
  t.after(() => { globalThis.ResizeObserver = original })
  state.handleWheel({deltaY:-1})
  state.messagesContainer.scrollTop = 22500
  state.handleScroll()
  const entry = (index, height) => ({
    target: {dataset:{ messageIndex: String(index) }, isConnected: true},
    borderBoxSize: [{blockSize:height}]
  })
  const before = entry(198, 300)
  const after = entry(202, 512)
  state.vMeasureRow.mounted(before.target, {value:true})
  measure([before, after])
  assert.equal(state.messagesContainer.scrollTop, 22500 + 300 - 90)
  assert.equal(state.autoStickEnabled, false)
  measure([before, after])
  assert.equal(state.messagesContainer.scrollTop, 22710, 'same measurements never accumulate drift')
})

test('active authorization and password rows stay mounted away from the viewport until resolved', async t => {
  const { state, props } = mount(t, 500, { messages: reactive(history(500)) })
  await flush()
  props.messages[497].blocks = [{id: 'auth', kind: 'auth_request', status: 'pending'}]
  props.messages[499].blocks = [{id: 'sudo', kind: 'sudo_password_request', status: 'pending'}]
  state.handleWheel({deltaY:-1})
  state.messagesContainer.scrollTop = 0
  state.handleScroll()
  const tail = () => state.mountedHistory.rows.filter(row => row.index > 490).map(row => row.index)
  assert.deepEqual(tail(), [497, 499])
  props.messages[497].blocks[0].status = 'approved'
  props.messages[499].blocks[0].status = 'canceled'
  await flush()
  assert.deepEqual(tail(), [])
})

test('a reader stays put when an append turns an existing short history into a window', async t => {
  const { state, props } = mount(t, 120)
  await flush()
  state.handleWheel({deltaY:-1})
  state.messagesContainer.scrollTop = 3200
  state.handleScroll()
  props.messages = history(121)
  await flush()
  let measure
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor (fn) { measure = fn }
    observe () {}
    disconnect () {}
  }
  t.after(() => { globalThis.ResizeObserver = original })
  const entries = state.mountedHistory.rows.map(({index}) => ({
    target: {dataset:{ messageIndex: String(index) }, isConnected: true},
    borderBoxSize: [{blockSize:160}]
  }))
  state.vMeasureRow.mounted(entries[0].target, {value:true})
  measure(entries)
  assert.equal(state.messagesContainer.scrollTop, 3200)
  assert.ok(state.mountedHistory.rows.some(row => row.index === 20))
  assert.ok(state.mountedHistory.rows.length < 50)
})

test('jumps mount the target before seeking and leave the full navigation index available', async t => {
  const { state } = mount(t, 500)
  const styles = globalThis.getComputedStyle
  globalThis.getComputedStyle = () => ({ scrollPaddingTop: '54px' })
  t.after(() => { globalThis.getComputedStyle = styles })
  state.messagesContainer.querySelector = selector => selector === '[data-message-index="22"]' &&
    state.mountedHistory.rows.some(row => row.index === 22) ? { offsetTop: 2475 } : null
  state.jumpToMessageIndex({messageIndex:22})
  await flush()
  assert.equal(state.messagesContainer.scrollTop, 2421)
  assert.equal(state.highlightedMessageKey, 'row-22')
  assert.equal(state.questionEntries.length, 250)
  assert.ok(state.mountedHistory.rows.length < 50)
})

test('large group histories expose the latest batch, then complete indexes without mounting the rest', async t => {
  const { state, fixture } = mount(t, 1000, {groupMode:true})
  assert.equal(state.mountedHistory.rows.length, 36)
  for (const [, callback] of [...fixture.frames]) callback()
  for (const [, callback] of [...fixture.idleCallbacks]) callback()
  await flush()
  assert.equal(state.renderedMessages.length, 1000)
  assert.ok(state.mountedHistory.rows.length < 50)
  assert.equal(state.mountedHistory.rows.at(-1).index, 999)
})
