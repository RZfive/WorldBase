import assert from 'node:assert/strict'
import test from 'node:test'
import { computed } from 'vue'
import {
  acknowledgeSteering, beginSteering, clearConversationSteering, clearSteeringQueue,
  confirmSteering, dismissSteering, finishSteering, steeringItems
} from '../src/renderer/components/chat/panel/steering-queue.ts'

test.afterEach(clearSteeringQueue)

test('a queued RPC is not delivery, and a delivery arriving before its RPC cannot reappear', () => {
  const labels = computed(() => steeringItems('chat', 'stream').map(entry => entry.status))
  const first = beginSteering('chat', 'stream', '  请调整方向  ')
  const second = beginSteering('chat', 'stream', '请调整方向')
  assert.deepEqual(labels.value, ['submitting', 'submitting'])
  assert.equal(acknowledgeSteering(first, true), true)
  dismissSteering(first)
  assert.deepEqual(labels.value, ['queued', 'submitting'])
  confirmSteering('stream', '请调整方向')
  assert.deepEqual(steeringItems('chat', 'stream'), [second])
  confirmSteering('stream', '请调整方向')
  assert.deepEqual(labels.value, [])
  assert.equal(acknowledgeSteering(second, true), false)
  assert.deepEqual(labels.value, [])
})

test('stopped, rejected and late submissions are recoverable only in their original chat', () => {
  const rejected = beginSteering('a', 'old', 'rejected')
  const queued = beginSteering('a', 'old', 'same')
  const submitting = beginSteering('a', 'old', 'not yet acknowledged')
  const elsewhere = beginSteering('b', 'other', 'same')
  acknowledgeSteering(rejected, false)
  acknowledgeSteering(queued, true)
  acknowledgeSteering(elsewhere, true)
  finishSteering('old')
  const retry = beginSteering('a', 'new', 'same')
  confirmSteering('old', 'same')
  assert.equal(acknowledgeSteering(submitting, true), false)
  assert.deepEqual(steeringItems('a', 'new').map(entry => entry.status), ['failed', 'failed', 'failed', 'submitting'])
  assert.deepEqual(steeringItems('b', 'other'), [elsewhere])
  dismissSteering(rejected)
  dismissSteering(queued)
  dismissSteering(submitting)
  assert.deepEqual(steeringItems('a'), [retry])
  clearConversationSteering('a')
  assert.equal(acknowledgeSteering(retry, true), false)
  assert.deepEqual(steeringItems('a'), [])
  assert.deepEqual(steeringItems('b'), [elsewhere])
})

test('a composer without a conversation id is isolated by session', () => {
  const entry = beginSteering(null, 'one', 'limited to its stream')
  assert.deepEqual(steeringItems(undefined, 'one'), [entry])
  assert.deepEqual(steeringItems(null, 'two'), [])
  assert.deepEqual(steeringItems('one', 'one'), [])
  assert.deepEqual(steeringItems(null), [])
  clearSteeringQueue()
  assert.equal(acknowledgeSteering(entry, false), false)
})
