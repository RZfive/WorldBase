import test from 'node:test'
import assert from 'node:assert/strict'
import { ref, shallowRef, watchEffect } from 'vue'
import { useThinkingWindow } from '../src/renderer/components/chat/blocks/thinking-window.ts'

test('collapsed thoughts do not split or render incoming text', () => {
  const source = ref('draft')
  let splits = 0
  const rendered = []
  const { visible } = useThinkingWindow(() => {
    splits++
    return [source.value]
  }, text => {
    rendered.push(text)
    return text
  })
  const expanded = ref(false)
  const stop = watchEffect(() => {
    if (expanded.value) assert.equal(visible.value.segments[0].html, source.value)
  }, { flush: 'sync' })
  for (let n = 0; n < 100; n++) source.value += '!'
  assert.equal(splits, 0)
  assert.deepEqual(rendered, [])
  expanded.value = true
  assert.equal(splits, 1)
  assert.deepEqual(rendered, [source.value])
  expanded.value = false
  source.value += ' another update'
  assert.equal(splits, 1)
  expanded.value = true
  assert.equal(splits, 2)
  stop()
})

test('scroll and resize reuse rows and only render newly visible Markdown', () => {
  const text = Array.from({ length: 10_000 }, (_, index) => String(index))
  const rendered = []
  const { visible, scrollTop, viewportHeight, setHeight } = useThinkingWindow(() => text, value => {
    rendered.push(value)
    return value
  })
  viewportHeight.value = 100
  const initial = visible.value
  assert.deepEqual(rendered, ['0', '1', '2'])
  scrollTop.value = 60
  assert.equal(visible.value, initial)
  setHeight(0, 200)
  assert.deepEqual(visible.value.segments, initial.segments)
  assert.equal(rendered.length, 3)
  scrollTop.value = 180
  assert.equal(visible.value.segments.at(-1).index, 3)
  assert.deepEqual(rendered, ['0', '1', '2', '3'])

  scrollTop.value = 200 + 9_998 * 236 + 1
  const last = visible.value
  assert.equal(last.segments.at(-1).index, 9_999)
  assert.equal(last.bottom, 0)
  assert.equal(last.top, 200 + 9_996 * 236)
  assert.equal(rendered.length, 7)
})

test('appending, editing and shortening an open thought do not invalidate stable rows', () => {
  const source = shallowRef(['first', 'second'])
  const calls = []
  const { visible, setHeight, scrollTop } = useThinkingWindow(() => source.value, text => {
    calls.push(text)
    return '<p>' + text + '</p>'
  })
  const initial = visible.value
  setHeight(0, 420)
  source.value = ['first', 'second!', 'third']
  assert.equal(visible.value.segments[0], initial.segments[0])
  assert.equal(visible.value.segments[1].html, '<p>second!</p>')
  assert.deepEqual(calls, ['first', 'second', 'second!', 'third'])
  source.value = [...source.value, 'fourth']
  assert.equal(visible.value.bottom, 236)
  assert.equal(calls.length, 4)
  scrollTop.value = 800
  assert.equal(visible.value.segments.at(-1).text, 'fourth')
  source.value = ['replacement']
  assert.equal(visible.value.top, 0)
  assert.equal(visible.value.bottom, 0)
  assert.equal(visible.value.segments[0].html, '<p>replacement</p>')
})
