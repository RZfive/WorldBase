import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, nextTick, ref } from 'vue'
import { createThreadMemory } from '../src/renderer/components/chat/panel/thread-memory.ts'

function fixture (t, initial, patch) {
  const calls = []
  const ctx = {
    id: ref(initial), eligible: ref(true), streaming: ref(false), navigation: ref(0),
    reserve: async () => true,
    request: async (id, mode) => {
      calls.push([id, mode])
      return mode ?? 'normal'
    },
    ...patch
  }
  const scope = effectScope()
  t.after(() => scope.stop())
  return { ctx, calls, state: scope.run(() => createThreadMemory(ctx)) }
}

test('an empty conversation can be protected before sending and writes exactly once', async t => {
  const wait = Promise.withResolvers()
  const { ctx, state, calls } = fixture(t, null, {
    reserve: async () => { ctx.id.value = 'draft'; return wait.promise }
  })
  assert.equal(state.mode, 'normal')
  const first = state.select('off')
  assert.equal(state.changing, true)
  assert.equal(state.blocked, true)
  await state.select('readOnly')
  assert.deepEqual(calls, [])
  wait.resolve(true)
  await first
  assert.deepEqual(calls, [['draft', 'off']])
  assert.equal(state.mode, 'off')
  assert.equal(state.changing, false)
  ctx.id.value = null
  assert.equal(state.mode, 'normal')
})

test('a late read cannot replace the active conversation or an ineligible chat', async t => {
  const first = Promise.withResolvers()
  const { ctx, state } = fixture(t, 'one', {
    request: id => id === 'one' ? first.promise : Promise.resolve('readOnly')
  })
  assert.equal(state.loading, true)
  ctx.id.value = 'two'
  await nextTick()
  assert.equal(state.mode, 'readOnly')
  ctx.eligible.value = false
  first.resolve('off')
  await nextTick()
  assert.equal(state.available, false)
  assert.equal(state.mode, undefined)
})

test('changing chats during draft persistence, active streams and ineligible work never write', async t => {
  const wait = Promise.withResolvers()
  const { ctx, state, calls } = fixture(t, 'a', { reserve: () => wait.promise })
  await nextTick()
  const update = state.select('off')
  ctx.id.value = 'b'
  ctx.navigation.value++
  wait.resolve(true)
  await update
  await nextTick()
  assert.equal(state.mode, 'normal')
  ctx.streaming.value = true
  await state.select('readOnly')
  ctx.streaming.value = false
  ctx.eligible.value = false
  await state.select('off')
  assert.ok(calls.every(([, mode]) => !mode))
})

test('a failed save never indicates a more private mode and the user can retry', async t => {
  let writable = false
  const { state } = fixture(t, 'chat', {
    request: async (_, mode) => {
      if (mode && !writable) throw new Error('offline')
      return mode ?? 'normal'
    }
  })
  await nextTick()
  await state.select('off')
  assert.equal(state.mode, 'normal')
  assert.equal(state.failed, true)
  writable = true
  await state.select('off')
  assert.equal(state.failed, false)
  assert.equal(state.mode, 'off')
})

test('review is only requested on demand and never crosses chats or privacy modes', async t => {
  const a = Promise.withResolvers()
  const requests = []
  const sample = { useMemory: true, updateMemory: true, recent: [{ category: 'workflow', summary: 'verify build', revision: 3 }] }
  const { state, ctx } = fixture(t, 'a', {
    review: async id => { requests.push(id); return id === 'a' ? a.promise : sample }
  })
  await nextTick()
  assert.deepEqual(requests, [])
  state.open = true
  await nextTick()
  assert.deepEqual(requests, ['a'])
  ctx.id.value = 'b'
  a.resolve(sample)
  await nextTick()
  await nextTick()
  assert.equal(state.review, undefined)
  state.open = true
  await nextTick()
  await nextTick()
  assert.equal(state.review.recent[0].revision, 3)
  ctx.streaming.value = true
  assert.equal(state.review, undefined)
  ctx.streaming.value = false
  state.open = false
  await nextTick()
  assert.equal(state.review, undefined)
  const before = requests.length
  ctx.request = async () => 'off'
  await state.select('off')
  state.open = true
  await nextTick()
  assert.equal(state.review, undefined)
  assert.equal(requests.length, before)
})
