import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { BotStreams } from '../electron/main-process/bot-streams.ts'
import { BotRun } from '../src/main/long-term-goals/bot-run.ts'
import { waitWithAbort } from '../src/main/ai-harness/abort-utils.ts'

function sender (id) {
  const events = []
  return Object.assign(new EventEmitter(), {
    id, events, isDestroyed: () => false,
    send: (...args) => events.push(args)
  })
}

test('stream cancellation is scoped to the window and stream and detaches all listeners', async () => {
  const streams = new BotStreams()
  const one = sender(1)
  const two = sender(2)
  const release = Promise.withResolvers()
  const forward = []
  const wait = (send, signal) => {
    forward.push(send)
    return waitWithAbort(signal, () => release.promise)
  }
  const first = streams.run(one, 'same', wait)
  const other = streams.run(two, 'same', wait)
  const separate = streams.run(one, 'another', wait)
  await assert.rejects(streams.run(one, 'same', wait), /already active/)
  forward[0]({ type: 'token', content: 'before' })
  assert.equal(streams.stop(two, 'another'), false)
  assert.equal(streams.stop(one, 'same'), true)
  forward[0]({ type: 'token', content: 'late' })
  assert.equal(streams.stop(one, 'same'), false)
  await assert.rejects(first, /Bot run cancelled/)
  assert.deepEqual(one.events, [['longTermGoals:stream-event:same', { type: 'token', content: 'before' }]])
  two.emit('render-process-gone')
  await assert.rejects(other, /Bot run cancelled/)
  release.resolve('done')
  assert.equal(await separate, 'done')
  assert.equal(streams.stop(one, 'another'), false)
  assert.deepEqual(one.eventNames(), [])
  assert.deepEqual(two.eventNames(), [])
})

test('a closed window stops a request even without a renderer stream ID', async () => {
  const streams = new BotStreams()
  const window = sender(3)
  const result = streams.run(window, undefined, (send, signal) => {
    assert.equal(send, undefined)
    return waitWithAbort(signal, () => new Promise(() => {}))
  })
  window.emit('destroyed')
  await assert.rejects(result, /Bot run cancelled/)
  assert.deepEqual(window.eventNames(), [])
})

test('changing tool names, endless provider resets and endless successful tool calls are bounded', async () => {
  for (const [limit, event] of [
    [5, i => ({ type: 'tool_end', name: 'broken' + i, error: 'unavailable' })],
    [3, () => ({ type: 'reset' })],
    [129, i => ({ type: 'tool_start', name: 'tool-' + i })]
  ]) {
    const run = new BotRun()
    let emitted = 0
    async function * events () {
      while (emitted < limit + 2) yield event(++emitted)
    }
    await assert.rejects(Array.fromAsync(run.stream(events())), /TOOL_LOOP/)
    assert.equal(emitted, limit)
    assert.equal(run.signal.aborted, true)
  }
})

test('a recovered command resets its failure count and a completed call resets provider retries', async () => {
  const run = new BotRun()
  async function * events () {
    for (let i = 0; i < 4; i++) {
      yield { type: 'reset' }
      yield { type: 'reset' }
      yield { type: 'tool_end', name: 'run_shell_command', error: 'bad option' }
      yield { type: 'tool_end', name: 'run_shell_command' }
    }
  }
  assert.equal((await Array.fromAsync(run.stream(events()))).length, 16)
  assert.equal(run.signal.aborted, false)
})
