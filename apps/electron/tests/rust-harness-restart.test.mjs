import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { createLanStarter } from '../electron/main-process/lan-bridge.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { createRustHarnessRestarter, restartDelayMs } from '../electron/main-process/rust-harness-restart.ts'

// A harness that goes away on its own is brought back after a pause. Two
// things do it: the client, which tells the host that a process it had not
// stopped is gone (`onUnexpectedExit`), and the restarter, which keeps the
// pauses and the count of tries. Neither starts a harness at once: a reply or
// an event that was still on its way must not find the harness it was too
// late for replaced behind it (`late host and permission replies cannot
// restart an exited Rust harness`, in `rust-harness-host-callbacks.test.mjs`).

const CLIENT_OPTIONS = {
  // Only ever used as strings: nothing in these tests starts a real harness or
  // touches a data directory.
  workspace: process.cwd(),
  dataDir: path.join(process.cwd(), 'rust-harness-restart-test-data-that-is-never-made')
}

const turn = () => new Promise(resolve => setImmediate(resolve))

/**
 * For the length of one test no process is started: `spawn` is replaced, and
 * every process it answers with is a fake. A fake keeps what is written to it
 * in `writes`, and answers the client that started it with what `answer`
 * gives: the result of the reply, as a value or as a promise. An `answer`
 * that throws is refused with its message, and one that never settles leaves
 * the request out.
 */
function fakeHarness (context, answer = () => ({})) {
  const processes = []
  const originalSpawn = childProcess.spawn
  const originalBinary = process.env.WORLDBASE_RUST_HARNESS
  // Any file that exists: the fake never runs it.
  process.env.WORLDBASE_RUST_HARNESS = process.execPath
  // The client last made by `client`: each process answers the one that was
  // current when it was started.
  let current = null
  childProcess.spawn = () => {
    const owner = current
    const child = Object.assign(new PassThrough(), {
      stdin: {
        writable: true,
        write (message, callback) {
          const request = JSON.parse(message)
          child.writes.push(request)
          callback?.()
          queueMicrotask(async () => {
            let reply
            try {
              reply = { jsonrpc: '2.0', id: request.id, result: await answer(request, child) }
            } catch (error) {
              reply = { jsonrpc: '2.0', id: request.id, error: { code: -32603, message: error.message } }
            }
            owner?.handleLine(JSON.stringify(reply))
          })
          return true
        }
      },
      // What the client reads the answers from.
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      writes: [],
      killed: false,
      exitCode: null,
      kill () {
        this.killed = true
        return true
      }
    })
    processes.push(child)
    return child
  }
  syncBuiltinESMExports()
  context.after(() => {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    if (originalBinary === undefined) delete process.env.WORLDBASE_RUST_HARNESS
    else process.env.WORLDBASE_RUST_HARNESS = originalBinary
  })
  return {
    /** Every process started, in order. */
    processes,
    /** A harness client whose processes are the fakes from here. It is stopped when the test is over. */
    client (options) {
      const client = new RustHarnessClient({ ...CLIENT_OPTIONS, onEvent: () => {}, ...options })
      current = client
      context.after(() => client.dispose())
      return client
    },
    /**
     * The process goes away as one that crashed does: nothing here killed it,
     * and its streams closed with `code`, or with `signal` when there is none.
     */
    exit (child, code = 1, signal = null) {
      child.exitCode = code
      child.signalCode = signal
      child.emit('close', code, signal)
    }
  }
}

/**
 * Timers that wait for the test. Each is due a delay from when it was set,
 * and runs when the clock is taken past it.
 */
function fakeTimers () {
  let now = 0
  let nextId = 1
  const waiting = new Map()
  return {
    set (callback, delay) {
      const id = nextId++
      waiting.set(id, { due: now + delay, callback })
      return id
    },
    clear (id) {
      waiting.delete(id)
    },
    /** What is still to wait, in milliseconds, in the order it was set. */
    left () {
      return [...waiting.values()].map(timer => timer.due - now)
    },
    async advance (milliseconds) {
      const until = now + milliseconds
      for (;;) {
        const next = [...waiting.entries()]
          .filter(([, timer]) => timer.due <= until)
          .sort((one, other) => one[1].due - other[1].due || one[0] - other[0])[0]
        if (!next) break
        waiting.delete(next[0])
        now = next[1].due
        await next[1].callback()
      }
      now = until
    }
  }
}

/**
 * A restarter on timers that the test moves. `start` is what brings the
 * harness up, and it is given the restarter: a harness that comes up tells of
 * being ready on its way, which is `ready` here.
 */
function fakeRestarter (start = () => {}) {
  const timers = fakeTimers()
  const state = { quitting: false, starts: 0, warnings: [] }
  const restarter = createRustHarnessRestarter({
    start: async () => {
      state.starts += 1
      await start(restarter)
    },
    isQuitting: () => state.quitting,
    setTimer: timers.set,
    clearTimer: timers.clear,
    warn: message => state.warnings.push(message)
  })
  return { restarter, timers, state }
}

const wentAway = (process) => new Error(`Rust harness exited (${process})`)

// ---------------------------------------------------------------------------
// The client: what is an exit on its own, and what is not
// ---------------------------------------------------------------------------

test('a harness that became ready and then went away on its own is told of once, as the process it was', async context => {
  let release = () => {}
  const harness = fakeHarness(context, request => request.method === 'held.until.said'
    ? new Promise(resolve => { release = resolve })
    : {})
  const exits = []
  const frames = []
  let readies = 0
  const client = harness.client({
    onReady: () => { readies += 1 },
    onUnexpectedExit: (error, processGeneration) => {
      exits.push({
        error,
        processGeneration,
        // What the client is like at the moment the host is told.
        clientState: {
          running: client.isRunning(),
          waiting: client.pending.size,
          sessions: client.handlers.size,
          framesSoFar: frames.length
        }
      })
    }
  })
  await client.start()
  // A chat session of the first process, and a request it is still waiting on.
  client.handlers.set('session-1', frame => frames.push(frame))
  client.streamToSession.set('stream-1', 'session-1')
  client.sessionToStream.set('session-1', 'stream-1')
  const refused = assert.rejects(client.call('held.until.said'), /Rust harness exited \(1\)/)
  await turn()
  assert.equal(client.pending.size, 1)

  harness.exit(harness.processes[0])
  await refused

  assert.equal(exits.length, 1)
  assert.equal(exits[0].error.message, 'Rust harness exited (1)')
  assert.equal(exits[0].processGeneration, 1, 'the process that went away, by its count')
  // Told last of all: the request is refused, the session has its error, and nothing is left of the process.
  assert.deepEqual(exits[0].clientState, { running: false, waiting: 0, sessions: 0, framesSoFar: 1 })
  assert.equal(frames[0].kind, 'error')
  assert.equal(frames[0].message, 'Rust harness exited (1)')
  assert.equal(readies, 1, 'ready once, for the start: an exit is not a harness becoming ready')

  // That process is gone for good: its `close` once more, or an `error` behind it, tells nothing more.
  harness.processes[0].emit('close', 1, null)
  harness.processes[0].emit('error', new Error('too late'))
  assert.equal(exits.length, 1)

  // The next process is another one, and when it goes away it is told of by its own count.
  await client.start()
  assert.equal(client.processGeneration, 2)
  harness.exit(harness.processes[1], null, 'SIGKILL')
  assert.equal(exits.length, 2)
  assert.equal(exits[1].error.message, 'Rust harness exited (SIGKILL)')
  assert.equal(exits[1].processGeneration, 2)
})

test('a harness the host stopped is not told of as gone on its own, not even when it closes late behind its successor', async context => {
  const harness = fakeHarness(context)
  const exits = []
  const client = harness.client({
    onUnexpectedExit: (error, processGeneration) => exits.push({ error, processGeneration })
  })
  await client.start()
  const stopped = harness.processes[0]
  client.dispose()
  // The process is gone a moment after it was stopped, as a killed one is.
  harness.exit(stopped)
  stopped.emit('error', new Error('kill ESRCH'))
  assert.deepEqual(exits, [])

  // Another is started after it, and the one stopped before closes only now, behind it.
  await client.start()
  assert.equal(client.processGeneration, 2)
  harness.exit(stopped)
  assert.deepEqual(exits, [])
  assert.equal(client.isRunning(), true, 'its successor is left running')
})

test('a harness that never became ready is a start that failed, not one that went away on its own', async context => {
  let refuseHandshake = true
  let holdHandshake = false
  const harness = fakeHarness(context, request => {
    if (request.method !== 'initialize') return {}
    if (refuseHandshake) throw new Error('initialize failed')
    if (holdHandshake) return new Promise(() => {})
    return {}
  })
  const exits = []
  let readies = 0
  const client = harness.client({
    onReady: () => { readies += 1 },
    onUnexpectedExit: (error, processGeneration) => exits.push({ error, processGeneration })
  })

  // The handshake refused: the host stopped the process, and the caller gets the error.
  await assert.rejects(client.start(), /initialize failed/)
  assert.equal(harness.processes[0].killed, true)
  assert.equal(client.processGeneration, 0)
  assert.equal(readies, 0)
  assert.deepEqual(exits, [])

  // The process gone while its handshake is still out: the same, with the exit for the error.
  refuseHandshake = false
  holdHandshake = true
  const failedStart = client.start()
  harness.exit(harness.processes[1])
  await assert.rejects(failedStart, /Rust harness exited \(1\)/)
  assert.equal(client.processGeneration, 0)
  assert.equal(readies, 0)
  assert.equal(client.isRunning(), false)
  assert.deepEqual(exits, [])
})

test('a process replaced since tells nothing when it closes late, and takes nothing of its successor with it', async context => {
  let refuseHandshake = true
  let release = () => {}
  const harness = fakeHarness(context, request => {
    if (request.method === 'initialize' && refuseHandshake) throw new Error('initialize failed')
    if (request.method === 'held.until.said') return new Promise(resolve => { release = resolve })
    return {}
  })
  const exits = []
  let readies = 0
  const client = harness.client({
    onReady: () => { readies += 1 },
    onUnexpectedExit: (error, processGeneration) => exits.push({ error, processGeneration })
  })
  /**
   * A session of whichever process is up, and a request it is still waiting
   * on. Waits only for the request to be out: the request comes in a box,
   * since a promise returned from an async function is waited for by whoever
   * awaits the function, and this one is answered later.
   */
  const out = async () => {
    client.handlers.set('session-1', () => {})
    const answered = client.call('held.until.said')
    await turn()
    return { answered }
  }
  const successorIntact = (generation) => {
    assert.equal(client.isRunning(), true, 'the successor is running')
    assert.equal(client.processGeneration, generation)
    assert.equal(client.handlers.size, 1, 'its session is still there')
    assert.equal(client.pending.size, 1, 'and its request is still out')
  }

  // One whose handshake failed is stopped by the host, and its close is still to come.
  await assert.rejects(client.start(), /initialize failed/)
  const failed = harness.processes[0]
  refuseHandshake = false
  await client.start()
  const { answered: firstAnswer } = await out()
  // The close of the failed one arrives now, behind its successor.
  harness.exit(failed)
  assert.deepEqual(exits, [])
  assert.equal(readies, 1)
  successorIntact(1)
  release({ ok: 'first' })
  assert.deepEqual(await firstAnswer, { ok: 'first' })

  // One that was ready goes away by an `error`, and the `close` behind it is late.
  harness.processes[1].emit('error', new Error('kill EPERM'))
  assert.deepEqual(exits, [{ error: new Error('kill EPERM'), processGeneration: 1 }])
  await client.start()
  const { answered: secondAnswer } = await out()
  harness.exit(harness.processes[1])
  assert.equal(exits.length, 1, 'the late close tells nothing more')
  assert.equal(readies, 2)
  successorIntact(2)
  release({ ok: 'second' })
  assert.deepEqual(await secondAnswer, { ok: 'second' })
})

test('what the host does on being told of an exit cannot fail the exit', async context => {
  const printed = []
  const originalError = console.error
  console.error = (...parts) => printed.push(parts.map(String).join(' '))
  context.after(() => { console.error = originalError })

  const harness = fakeHarness(context)
  const failingAtOnce = harness.client({
    onUnexpectedExit: () => { throw new Error('at once') }
  })
  await failingAtOnce.start()
  harness.exit(harness.processes[0])
  // The client is as if the harness had never been started, and is started again all the same.
  assert.equal(failingAtOnce.isRunning(), false)
  await failingAtOnce.start()
  assert.equal(failingAtOnce.processGeneration, 2)
  assert.equal(printed.length, 1)
  assert.match(printed[0], /^\[rust-harness\] Unexpected exit callback failed: Error: at once$/)

  const failingLater = harness.client({
    onUnexpectedExit: async () => { throw new Error('later') }
  })
  await failingLater.start()
  harness.exit(harness.processes[2])
  // A rejection nobody awaits would have taken the whole process down.
  await turn()
  assert.equal(printed.length, 2)
  assert.match(printed[1], /^\[rust-harness\] Unexpected exit callback failed: Error: later$/)
  assert.equal(failingLater.processGeneration, 1)
})

// ---------------------------------------------------------------------------
// The restarter: the pauses
// ---------------------------------------------------------------------------

test('the pause before a try doubles from 2 seconds to 30, and after five tries there are no more', async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 40].map(restartDelayMs), [2000, 4000, 8000, 16000, 30000, 30000, 30000])

  // A harness that cannot be started at all.
  const { restarter, timers, state } = fakeRestarter(async () => {
    throw new Error('Rust harness binary not found.')
  })
  restarter.exited(wentAway(1), 1)
  const waits = []
  for (let count = 0; count < 5; count++) {
    assert.equal(timers.left().length, 1, 'one pause waited at a time')
    waits.push(timers.left()[0])
    await timers.advance(timers.left()[0])
  }
  assert.deepEqual(waits, [2000, 4000, 8000, 16000, 30000])
  assert.equal(state.starts, 5)

  // Nothing is waited for any more, however long goes by.
  assert.deepEqual(timers.left(), [])
  await timers.advance(10 * 60_000)
  assert.equal(state.starts, 5)
  // One line when the harness went away, one when the tries are given up with the reason of the last, and none for a try between.
  assert.equal(state.warnings.length, 2)
  assert.match(state.warnings[0], /^\[main\] The Rust harness went away on its own \(process 1: Rust harness exited \(1\)\); bringing it back in 2 seconds \(try 1 of 5\)\.$/)
  assert.match(state.warnings[1], /^\[main\] The Rust harness could not be started on try 5 \(Rust harness binary not found\.\); no more tries: 5 have been made without the harness staying up for a minute\. It will be started by the next thing that needs it\.$/)
})

test('a try whose harness goes away inside the minute counts as spent, and the fifth of them is the last', async () => {
  const { restarter, timers, state } = fakeRestarter(restarter => restarter.ready())
  for (let count = 1; count <= 4; count++) {
    restarter.exited(wentAway(count), count)
    await timers.advance(timers.left()[0])
    // Up again by the try, with the minute it has to stay up counted from here.
    assert.deepEqual(timers.left(), [60000])
    await timers.advance(1000)
  }
  assert.equal(state.starts, 4)

  // The fifth try brings a harness up as well, and it goes away inside the minute too.
  restarter.exited(wentAway(5), 5)
  await timers.advance(timers.left()[0])
  assert.deepEqual(timers.left(), [60000])
  restarter.exited(wentAway(6), 6)
  assert.deepEqual(timers.left(), [], 'no sixth try')
  assert.equal(state.starts, 5)
  await timers.advance(10 * 60_000)
  assert.equal(state.starts, 5)
  // One line for each of the six exits, and the last is the one that gives up.
  assert.equal(state.warnings.length, 6)
  assert.match(state.warnings.at(-1), /^\[main\] The Rust harness went away on its own \(process 6: Rust harness exited \(6\)\); no more tries: 5 have been made without the harness staying up for a minute\. It will be started by the next thing that needs it\.$/)
})

test('a harness that stays up for a minute starts the tries over', async () => {
  const { restarter, timers, state } = fakeRestarter(restarter => restarter.ready())
  restarter.exited(wentAway(1), 1)
  await timers.advance(2000)
  await timers.advance(59_000)
  restarter.exited(wentAway(2), 2)
  // Not a minute yet: the second pause is waited.
  assert.deepEqual(timers.left(), [4000])
  assert.match(state.warnings.at(-1), /bringing it back in 4 seconds \(try 2 of 5\)\.$/)

  await timers.advance(4000)
  // The minute is counted from this harness, not from the one before it.
  assert.deepEqual(timers.left(), [60000])
  await timers.advance(60_000)
  assert.deepEqual(timers.left(), [])
  // A minute up, and then gone: an accident on its own, answered with the first pause.
  restarter.exited(wentAway(3), 3)
  assert.deepEqual(timers.left(), [2000])
  assert.match(state.warnings.at(-1), /bringing it back in 2 seconds \(try 1 of 5\)\.$/)
})

test('a harness that goes away again inside the minute does not start the tries over', async () => {
  const { restarter, timers, state } = fakeRestarter(restarter => restarter.ready())
  restarter.exited(wentAway(1), 1)
  await timers.advance(2000)
  assert.deepEqual(timers.left(), [60000])
  // Half a minute up, then gone again.
  await timers.advance(30_000)
  restarter.exited(wentAway(2), 2)
  assert.deepEqual(timers.left(), [4000], 'the second pause, not the first')
  assert.match(state.warnings.at(-1), /bringing it back in 4 seconds \(try 2 of 5\)\.$/)
})

test('nothing is brought back once the application has begun to quit', async () => {
  // Quitting has begun before the harness goes away: nothing is waited for, and nothing is said.
  const before = fakeRestarter()
  before.state.quitting = true
  before.restarter.exited(wentAway(1), 1)
  assert.deepEqual(before.timers.left(), [])
  assert.deepEqual(before.state.warnings, [])

  // And it begins while a try is waiting: quitting is asked about when the
  // timer fires, and not only when it was set.
  const during = fakeRestarter()
  during.restarter.exited(wentAway(2), 2)
  assert.deepEqual(during.timers.left(), [2000])
  during.state.quitting = true
  await during.timers.advance(2000)
  assert.equal(during.state.starts, 0)
  assert.deepEqual(during.timers.left(), [])
})

test('a harness brought up by something else while a try is waiting is not started again', async () => {
  const { restarter, timers, state } = fakeRestarter()
  restarter.exited(wentAway(1), 1)
  assert.deepEqual(timers.left(), [2000])
  // A call of the window brought the harness up before the try was due, and it says so.
  restarter.ready()
  // The try is dropped, and nothing else is waited for: no try was made, so
  // there are none to start over.
  assert.deepEqual(timers.left(), [])
  await timers.advance(60_000)
  assert.equal(state.starts, 0)

  // The same once a try has been made: then the minute is what is waited for.
  restarter.exited(wentAway(2), 2)
  await timers.advance(2000)
  restarter.exited(wentAway(3), 3)
  assert.deepEqual(timers.left(), [4000])
  restarter.ready()
  assert.deepEqual(timers.left(), [60000])
  await timers.advance(4000)
  assert.equal(state.starts, 1)
})

test('stop drops what was waiting, and nothing is brought back after it', async () => {
  const { restarter, timers, state } = fakeRestarter()
  restarter.exited(wentAway(1), 1)
  assert.deepEqual(timers.left(), [2000])
  restarter.stop()
  assert.deepEqual(timers.left(), [])
  await timers.advance(10 * 60_000)
  restarter.exited(wentAway(2), 2)
  restarter.ready()
  await timers.advance(10 * 60_000)
  assert.equal(state.starts, 0)
  assert.deepEqual(timers.left(), [])
  assert.equal(state.warnings.length, 1)
})

// ---------------------------------------------------------------------------
// Both together, as `services.ts` joins them
// ---------------------------------------------------------------------------

const START_PARAMS = Object.freeze({ dataDir: '/Users/example/online-groups', hostname: 'mac-example', appVersion: '1.7.6' })
const START_ANSWER = Object.freeze({
  instanceId: 'instance-1',
  channel: { listening: true, port: 19529 },
  lanApi: { listening: true, port: 19527, authToken: '' }
})

/**
 * The client, the restarter and the starter of the online groups, put
 * together the way `services.ts` puts them: the client tells the restarter
 * when a harness goes away on its own and when one becomes ready, the
 * restarter brings the harness up by the client's own start (there it is
 * `startSelectedRustHarness`, which is the same start), and on a harness
 * becoming ready the groups are started in it.
 */
function wired (context) {
  const harness = fakeHarness(context, request => request.method === 'onlineGroups.start' ? START_ANSWER : {})
  const timers = fakeTimers()
  const state = { quitting: false, warnings: [] }
  const told = []
  let restarter
  let starter
  const client = harness.client({
    onReady: () => {
      restarter.ready()
      told.push(starter.ensure())
    },
    onUnexpectedExit: (error, generation) => restarter.exited(error, generation)
  })
  starter = createLanStarter(() => client, () => START_PARAMS)
  restarter = createRustHarnessRestarter({
    start: () => client.start(),
    isQuitting: () => state.quitting,
    setTimer: timers.set,
    clearTimer: timers.clear,
    warn: message => state.warnings.push(message)
  })
  /** The starts of the groups a process was asked for. */
  const startsOf = child => child.writes.filter(request => request.method === 'onlineGroups.start')
  return { harness, client, starter, timers, state, told, startsOf }
}

test('a harness that went away on its own is brought back after the pause, by nothing sooner, and with its online groups', async context => {
  const { harness, client, starter, timers, state, told, startsOf } = wired(context)

  // Up, as the application starts it. A harness that starts as it should leaves no timer behind.
  await starter.ensure()
  assert.equal(harness.processes.length, 1)
  assert.deepEqual(timers.left(), [])

  harness.exit(harness.processes[0])
  assert.deepEqual(timers.left(), [2000], 'one pause of 2 seconds')
  assert.equal(state.warnings.length, 1)
  assert.match(state.warnings[0], /^\[main\] The Rust harness went away on its own \(process 1: Rust harness exited \(1\)\); bringing it back in 2 seconds \(try 1 of 5\)\.$/)

  // Nothing brings it back at once, and nothing does before the pause is over.
  assert.equal(harness.processes.length, 1)
  await timers.advance(1999)
  assert.equal(harness.processes.length, 1)

  await timers.advance(1)
  assert.equal(harness.processes.length, 2)
  assert.equal(client.processGeneration, 2)
  assert.equal(client.isRunning(), true)
  await Promise.all(told)
  // On its way up it said so, and the groups were started in it again, with the parameters of the first time.
  assert.equal(told.length, 2)
  assert.deepEqual(startsOf(harness.processes[1]).map(request => request.params), [START_PARAMS])
  // The line that promised the try is the only one: the try itself adds none.
  assert.equal(state.warnings.length, 1)
  // What is waited for now is the minute the new process has to stay up.
  assert.deepEqual(timers.left(), [60000])

  // A minute up, and then gone: an accident on its own, answered with the first pause again.
  await timers.advance(60_000)
  harness.exit(harness.processes[1])
  assert.deepEqual(timers.left(), [2000])
  assert.match(state.warnings.at(-1), /\(process 2: Rust harness exited \(1\)\); bringing it back in 2 seconds \(try 1 of 5\)\.$/)
})

test('a harness brought up by a call while a try was waiting is not started a second time when the timer fires', async context => {
  const { harness, client, starter, timers, state, told } = wired(context)
  await starter.ensure()
  harness.exit(harness.processes[0])
  assert.deepEqual(timers.left(), [2000])

  // In the meantime something asks the harness, as a call of the window does: that brings it up itself.
  assert.deepEqual(await client.call('onlineGroups.state', []), {})
  assert.equal(harness.processes.length, 2)
  await Promise.all(told)

  // The try that was waiting is dropped, since the harness is up. No try was
  // made, so there is no minute to count either.
  assert.deepEqual(timers.left(), [])
  await timers.advance(2000)
  assert.equal(harness.processes.length, 2, 'one harness, and no second one')
  assert.equal(state.warnings.length, 1)
})

test('`services.ts` joins the client, the restarter and the quitting of the application as the tests above assume', async () => {
  // `services.ts` cannot be loaded here (it needs all of Electron), so its source is read.
  const source = await fs.readFile(new URL('../electron/main-process/services.ts', import.meta.url), 'utf8')
  // An exit the host did not ask for is the restarter's to answer, and a harness that became ready is told of too.
  assert.match(source, /onUnexpectedExit: \(error, generation\) => harnessRestarter\.exited\(error, generation\)/)
  const onReady = source.slice(source.indexOf('onReady: () => {'), source.indexOf('onUnexpectedExit:'))
  assert.match(onReady, /harnessRestarter\.ready\(\)/)
  // Brought up by the way anything else brings it up.
  assert.match(source, /start: \(\) => startSelectedRustHarness\(\)/)
  // And never once the application has begun to quit: asked of the flag of the quit cleanup, and dropped for good on `before-quit`.
  assert.match(source, /isQuitting: \(\) => mainState\.isQuitCleanupRunning \|\| mainState\.hasFinishedQuitCleanup/)
  assert.match(source, /app\.once\('before-quit', \(\) => harnessRestarter\.stop\(\)\)/)
})
