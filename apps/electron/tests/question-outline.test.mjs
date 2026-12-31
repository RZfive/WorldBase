import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Outline = await loadSetupComponent(new URL('../src/renderer/components/chat/messages/QuestionOutline.vue', import.meta.url))
const questions = count => Array.from({ length: count }, (_, index) => ({
  key: `q-${index}`, excerpt: `问题 ${index + 1}`, messageIndex: index * 2
}))

function mountOutline (t, entries) {
  const fixture = rendererFixture(t)
  Object.assign(fixture.window, { innerWidth: 1200, innerHeight: 800 })
  const jumps = []
  const { state } = fixture.mount(Outline, { questions: entries, onJump: payload => jumps.push(payload) })
  const focus = []
  const list = {
    clientHeight: 444, scrollTop: 0, scrollHeight: entries.length * 16 + 16,
    getBoundingClientRect: () => ({ top: 100, left: 916, right: 1000 }),
    querySelector: selector => ({ focus: () => focus.push(selector) })
  }
  state.listRef = list
  state.syncOutlineViewport()
  return { state, list, jumps, focus, fixture }
}

test('compact outlines preview outside the conversation when there is room on the right', t => {
  const { state, list, fixture } = mountOutline(t, [{ ...questions(1)[0], excerpt: '问题'.repeat(60) }])
  list.getBoundingClientRect = () => ({ top: 100, left: 710, right: 740 })
  state.handleFocus(0)
  assert.ok(state.tooltipPosition.left > 740)
  fixture.window.innerWidth = 760
  state.updateTooltipPosition()
  assert.ok(state.tooltipPosition.left + state.tooltipPosition.width < 710)
})

test('short outlines retain all 40 slots and map hover and click to the same scrolled row', async t => {
  const { state, list, jumps, fixture } = mountOutline(t, questions(40))
  assert.equal(state.virtual, false)
  assert.equal(state.renderedRows.length, 40)
  list.scrollTop = 160
  state.handleListScroll()
  state.handlePointerMove({ clientY: 180 })
  state.handlePointerMove({ clientY: 180 })
  assert.equal(fixture.frames.size, 1)
  for (const callback of fixture.frames.values()) callback()
  await flush()
  assert.equal(state.hoveredQuestion.excerpt, '问题 15')
  const row = state.renderedRows[state.hoveredIndex]
  state.selectQuestion(row.question, row.index)
  assert.deepEqual(jumps, [{ messageIndex: 28 }])
  assert.equal(state.tooltipPosition.top, 140)
})

test('ten thousand questions use bounded windows and absolute annotation targets at either edge', async t => {
  let reads = 0
  const entries = new Proxy(questions(10000), {
    get (array, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return array[key]
    }
  })
  const { state, list, jumps } = mountOutline(t, entries)
  const first = state.renderedRows
  assert.ok(first.length <= 48)
  assert.equal(first[0].index, 0)
  list.scrollTop = 16
  state.handleListScroll()
  assert.equal(state.renderedRows, first)

  list.scrollTop = list.scrollHeight - list.clientHeight
  state.handleListScroll()
  const last = state.renderedRows.at(-1)
  assert.equal(last.index, 9999)
  assert.ok(state.renderedRows.length <= 48)
  state.handlePointerMove({ clientY: 528 })
  state.flushPointerPosition()
  await flush()
  assert.equal(state.hoveredQuestion.key, last.question.key)
  assert.equal(state.tooltipPosition.top, 488)
  state.selectQuestion(last.question, last.index, { messageIndex: 19999, id: 'end' })
  assert.deepEqual(jumps, [{ messageIndex: 19999, annotationId: 'end' }])
  assert.ok(reads < 130, `Only visible windows should be read, got ${reads} reads`)
})

test('offscreen keyboard focus survives scrolling and can traverse the gap or jump to the ends', async t => {
  const { state, list, focus } = mountOutline(t, questions(600))
  state.handleFocus(0)
  list.scrollTop = list.scrollHeight - list.clientHeight
  state.handleListScroll()
  assert.equal(state.renderedRows[0].index, 0)
  assert.equal(state.renderedRows.at(-1).index, 599)
  assert.ok(state.renderedRows.length <= 49)
  assert.equal(state.hoveredQuestion, null)

  const navigate = async (index, key) => {
    let prevented = false
    state.handleKeydown({ key, preventDefault () { prevented = true } }, index)
    await flush()
    return prevented
  }
  assert.equal(await navigate(0, 'Tab'), true)
  assert.equal(focus.at(-1), '[data-question-index="1"]')
  state.handleFocus(1)
  assert.equal(await navigate(1, 'End'), true)
  assert.equal(focus.at(-1), '[data-question-index="599"]')
  state.handleFocus(599)
  assert.equal(await navigate(599, 'Tab'), false)
  assert.equal(await navigate(599, 'Home'), true)
  assert.equal(focus.at(-1), '[data-question-index="0"]')
  assert.equal(list.scrollTop, 0)
})
