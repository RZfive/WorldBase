import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { BotStreams } from '../electron/main-process/bot-streams.ts'
import { BotRun } from '../src/main/long-term-goals/bot-run.ts'
import { waitWithAbort } from '../src/main/ai-harness/abort-utils.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'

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

function nativeStream (run, emitFrames) {
  const engine = new RustHarnessEngine({
    services: { getMainWindow: () => null },
    client: {
      start: async () => {},
      getAvailableTools: () => [],
      async chatStream (_session, _conversation, _text, _options, frame) { emitFrames(frame) }
    }
  })
  return run.stream(engine.chatStream([{ role: 'user', content: 'Check pages' }], undefined, { abortSignal: run.signal }))
}

test('Bot streams accept native resets, recoverable failures on distinct targets and long runs of productive calls', async () => {
  const run = new BotRun()
  const events = await Array.fromAsync(nativeStream(run, frame => {
    for (let i = 0; i < 5; i++) frame({ kind: 'reset' })
    for (let i = 0; i < 512; i++) {
      const call = { name: 'read_workspace_file', call_id: 'file-' + i }
      frame({ ...call, kind: 'tool_call', args: { path: i + '.txt' } })
      frame({ ...call, kind: 'tool_result', isError: i < 6, content: i < 6 ? 'no such file' : 'value ' + i })
    }
    frame({ kind: 'assistant_message', content: 'Completed' })
    frame({ kind: 'done', stopReason: 'stop' })
  }))
  assert.equal(events.filter(event => event.type === 'reset').length, 5)
  assert.equal(events.filter(event => event.type === 'tool_end').length, 512)
  assert.equal(events.at(-1).message.content, 'Completed')
  assert.equal(run.signal.aborted, false)
})

test('native loop errors abort the run only, keep a safe last diagnostic and discard it after recovery', async () => {
  for (const recovered of [true, false]) {
    const parent = new AbortController()
    const run = new BotRun(parent.signal)
    const stream = nativeStream(run, frame => {
      frame({ kind: 'tool_call', name: 'run_shell_command', args: { command: 'private input' }, call_id: 'cmd-1' })
      frame({ kind: 'tool_result', name: 'run_shell_command', call_id: 'cmd-1', isError: true,
        content: JSON.stringify({ exitCode: 127, stderr: 'command not found private output token=credential' }) })
      if (recovered) frame({ kind: 'tool_result', name: 'read_workspace_file', content: 'found' })
      frame({ kind: 'error', message: '[TOOL_LOOP] no new evidence' })
    })
    await assert.rejects(Array.fromAsync(stream), /\[TOOL_LOOP\] no new evidence/)
    assert.equal(parent.signal.aborted, false)
    assert.equal(run.signal.aborted, true)
    const message = run.signal.reason.message
    assert.equal(message.includes('run_shell_command (command not found)'), !recovered)
    assert.doesNotMatch(message, /private|credential/)
  }
})

test('blocked is a failed response, distinct from a tool loop or user cancellation', async () => {
  const run = new BotRun()
  const events = nativeStream(run, frame => frame({ kind: 'done', stopReason: 'blocked' }))
  await assert.rejects(Array.fromAsync(events), error => error.message && !error.message.includes('[TOOL_LOOP]'))
  assert.equal(run.signal.aborted, false)
})

test('recoverable errors do not accumulate across successful steps', async () => {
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
