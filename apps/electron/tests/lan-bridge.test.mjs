import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import './register-ts-hooks.mjs'
import {
  LAN_HOST_REQUESTS,
  ONLINE_GROUP_IPC_ROUTES,
  ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD,
  answerLanHostRequest,
  createLanApiAuthToken,
  createLanStarter,
  createViewedGroupMemory,
  isLanHostRequest,
  lanAgentOf,
  lanStartProblems,
  onlineGroupIpcListeners,
  onlineGroupIpcRoute,
  onlineGroupsMethod,
  onlineGroupsParams
} from '../electron/main-process/lan-bridge.ts'
import { RustHarnessClient, requestTimeoutMs } from '../electron/main-process/rust-harness-client.ts'

const CLIENT_OPTIONS = {
  // Only ever used as strings: nothing in these tests starts a real harness or
  // touches a data directory.
  workspace: process.cwd(),
  dataDir: path.join(process.cwd(), 'lan-bridge-test-data-that-is-never-made')
}

const eventFrame = (extra) => ({
  streamId: 'host:event',
  seq: 1,
  ts: new Date().toISOString(),
  kind: 'host_event',
  ...extra
})

const turn = () => new Promise(resolve => setImmediate(resolve))

/** A harness process that never runs: it records what is written to it and answers by `answer`. */
function fakeHarnessProcess (answer) {
  const writes = []
  const child = Object.assign(new PassThrough(), {
    stdin: {
      writable: true,
      write (message, callback) {
        const request = JSON.parse(message)
        writes.push(request)
        callback?.()
        queueMicrotask(() => answer(request))
      }
    },
    // What the client reads the answers from.
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null,
    kill () {
      this.killed = true
      return true
    }
  })
  return { child, writes }
}

/** Answers a request on the client's line, as the harness would. */
const replyWith = client => request => client.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }))

// ---------------------------------------------------------------------------
// The table: the calls the window makes
// ---------------------------------------------------------------------------

test('every call the window makes is one RPC with the same arguments in the same order', async () => {
  const calls = []
  const listeners = new Map(onlineGroupIpcListeners(async (method, params) => {
    calls.push({ method, params })
    // Whatever the harness answers goes back to the window as it is.
    return method === 'onlineGroups.setViewedGroup' ? null : { answered: method }
  }).map(entry => [entry.channel, entry.listener]))

  const input = {
    name: 'design',
    icon: 'data:image/png;base64,AAAA',
    description: 'weekly review',
    invitePeerIds: ['peer-a', 'peer-b'],
    joinPolicy: 'open',
    nested: { deep: [1, { ok: true }] }
  }
  // What a reactive object is as far as this side can tell: a proxy around a plain one.
  const reactive = new Proxy(input, {})
  const files = [{ name: 'notes.txt', dataBase64: 'bm90ZXM=' }]
  const event = { sender: 'a window' }
  const cases = [
    ['onlineGroups:state', [], 'onlineGroups.state', []],
    ['onlineGroups:getGroup', ['group-1'], 'onlineGroups.getGroup', ['group-1']],
    ['onlineGroups:saveIdentity', [{ displayName: 'Ada' }], 'onlineGroups.saveIdentity', [{ displayName: 'Ada' }]],
    // Nothing sent changes nothing: `null` is passed on, not replaced.
    ['onlineGroups:saveIdentity', [null], 'onlineGroups.saveIdentity', [null]],
    ['onlineGroups:refresh', [], 'onlineGroups.refresh', []],
    ['onlineGroups:trustPeer', ['peer-1'], 'onlineGroups.trustPeer', ['peer-1']],
    ['onlineGroups:trustPeer', [''], 'onlineGroups.trustPeer', ['']],
    ['onlineGroups:acknowledge-peer', ['peer-1'], 'onlineGroups.acknowledgePeer', ['peer-1']],
    ['onlineGroups:create', [input], 'onlineGroups.create', [input]],
    ['onlineGroups:create', [reactive], 'onlineGroups.create', [reactive]],
    ['onlineGroups:update', ['group-1', { name: 'renamed' }], 'onlineGroups.update', ['group-1', { name: 'renamed' }]],
    ['onlineGroups:invite', ['group-1', ['peer-2'], 'member'], 'onlineGroups.invite', ['group-1', ['peer-2'], 'member']],
    ['onlineGroups:requestJoin', ['peer-9', 'group-7', 'member'], 'onlineGroups.requestJoin', ['peer-9', 'group-7', 'member']],
    ['onlineGroups:setMemberAccessRole', ['group-1', 'peer-2', 'admin'], 'onlineGroups.setMemberAccessRole', ['group-1', 'peer-2', 'admin']],
    ['onlineGroups:acceptInvitation', ['invitation-1', 'member'], 'onlineGroups.acceptInvitation', ['invitation-1', 'member']],
    ['onlineGroups:declineInvitation', ['invitation-1'], 'onlineGroups.declineInvitation', ['invitation-1']],
    ['onlineGroups:decideJoinRequest', ['request-1', true], 'onlineGroups.decideJoinRequest', ['request-1', true]],
    ['onlineGroups:addAgent', ['group-1', 'agent-1', 'member', 'reviews'], 'onlineGroups.addAgent', ['group-1', 'agent-1', 'member', 'reviews']],
    // The name the owner gives the Agent comes last, after the role note; one
    // that is not given is passed on as nothing, and so takes its place.
    ['onlineGroups:addAgent', ['group-1', 'agent-1', undefined, 'reviews', 'Reviewer'], 'onlineGroups.addAgent', ['group-1', 'agent-1', undefined, 'reviews', 'Reviewer']],
    ['onlineGroups:addAgent', ['group-1', 'agent-1', undefined, undefined, undefined], 'onlineGroups.addAgent', ['group-1', 'agent-1', undefined, undefined, undefined]],
    ['onlineGroups:setViewedGroup', ['group-1'], 'onlineGroups.setViewedGroup', ['group-1']],
    ['onlineGroups:setViewedGroup', [null], 'onlineGroups.setViewedGroup', [null]],
    ['onlineGroups:removeAgent', ['group-1', 'member-1'], 'onlineGroups.removeAgent', ['group-1', 'member-1']],
    ['onlineGroups:sendMessage', ['group-1', 'hello', files], 'onlineGroups.sendMessage', ['group-1', 'hello', files]],
    // The files were left out: the harness is given an empty array where the
    // old handler had a default parameter.
    ['onlineGroups:sendMessage', ['group-1', 'hello'], 'onlineGroups.sendMessage', ['group-1', 'hello', []]],
    ['onlineGroups:setMessageReaction', ['group-1', 'message-1', '👍', true], 'onlineGroups.setMessageReaction', ['group-1', 'message-1', '👍', true]],
    ['onlineGroups:sync', ['group-1'], 'onlineGroups.sync', ['group-1']],
    ['onlineGroups:decideDelegation', ['group-1', 'delegation-1', false], 'onlineGroups.decideDelegation', ['group-1', 'delegation-1', false]],
    ['onlineGroups:runAgentMessage', ['group-1', 'member-1', 'summarize'], 'onlineGroups.runAgentMessage', ['group-1', 'member-1', 'summarize']],
    ['onlineGroups:readAttachment', ['group-1', 'attachment-1'], 'onlineGroups.readAttachment', ['group-1', 'attachment-1']],
    // A path is a string like any other here: the file is read in the harness.
    ['onlineGroups:readFile', ['/Users/example/report.pdf', 'report.pdf', 'application/pdf'], 'onlineGroups.readFile', ['/Users/example/report.pdf', 'report.pdf', 'application/pdf']],
    ['onlineGroups:leave', ['group-1'], 'onlineGroups.leave', ['group-1']],
    ['onlineGroups:delete', ['group-1'], 'onlineGroups.delete', ['group-1']]
  ]

  for (const [channel, args, method, params] of cases) {
    calls.length = 0
    const answer = await listeners.get(channel)(event, ...args)
    assert.deepEqual(calls, [{ method, params }], `${channel} is one call of ${method}`)
    if (method === 'onlineGroups.setViewedGroup') {
      // The RPC answers `null`; the window is answered nothing, as before.
      assert.equal(answer, undefined, channel)
    } else {
      assert.deepEqual(answer, { answered: method }, channel)
    }
  }

  // Passed on, not copied: what the window sent is what goes on the wire.
  calls.length = 0
  await listeners.get('onlineGroups:create')(event, reactive)
  await listeners.get('onlineGroups:sendMessage')(event, 'group-1', 'hello', files)
  await listeners.get('onlineGroups:invite')(event, 'group-1', input.invitePeerIds, 'member')
  assert.equal(calls[0].params[0], reactive)
  assert.equal(calls[1].params[2], files)
  assert.equal(calls[1].params[2][0], files[0])
  assert.equal(calls[2].params[1], input.invitePeerIds)
  assert.deepEqual(calls[0].params[0], input)
})

test('the table holds the 30 calls, each with its own channel, and nothing else answers one', async () => {
  const channels = ONLINE_GROUP_IPC_ROUTES.map(route => route.channel)
  assert.equal(channels.length, 30)
  assert.equal(new Set(channels).size, 30)
  assert.equal(new Set(ONLINE_GROUP_IPC_ROUTES.map(route => route.action)).size, 30)
  assert.equal(onlineGroupsMethod('sendMessage'), 'onlineGroups.sendMessage')
  assert.equal(onlineGroupIpcRoute('onlineGroups:acknowledge-peer')?.action, 'acknowledgePeer')
  assert.equal(onlineGroupIpcRoute('im:listConnectors'), null)

  // `ipc.ts` cannot be loaded here (it needs all of Electron), so its source
  // is read: it must register exactly the table, and no handler of its own.
  const [preload, ipc] = await Promise.all([
    fs.readFile(new URL('../electron/preload.ts', import.meta.url), 'utf8'),
    fs.readFile(new URL('../electron/main-process/ipc.ts', import.meta.url), 'utf8')
  ])
  const invoked = [...new Set([...preload.matchAll(/ipcRenderer\.invoke\('(onlineGroups:[^']+)'/g)].map(match => match[1]))]
  const localOnly = ['onlineGroups:getMessageReminders', 'onlineGroups:saveMessageReminders']
  assert.deepEqual(invoked.sort(), [...channels, ...localOnly].sort())
  const directChannels = [...ipc.matchAll(/ipcMain\.handle\(\s*['"`](onlineGroups:[^'"`]+)['"`]/g)].map(match => match[1])
  assert.deepEqual(directChannels.sort(), localOnly)
  assert.match(ipc, /for \(const \{ channel, listener \} of onlineGroupIpcListeners\(callOnlineGroups\)\)/)
  assert.match(ipc, /ipcMain\.handle\(channel, listener\)/)
})

test('only a missing file argument is filled in, and the array the window passed is left alone', () => {
  const files = [{ name: 'a.txt' }]
  const send = onlineGroupIpcRoute('onlineGroups:sendMessage')
  const args = ['group-1', 'hello']
  assert.deepEqual(onlineGroupsParams(send, args), ['group-1', 'hello', []])
  assert.equal(args.length, 2)
  assert.equal(onlineGroupsParams(send, ['group-1', 'hello', files])[2], files)
  // `null` is a value the window chose to send, not a missing argument.
  assert.deepEqual(onlineGroupsParams(send, ['group-1', 'hello', null]), ['group-1', 'hello', null])
  const create = onlineGroupIpcRoute('onlineGroups:create')
  const input = { name: 'design' }
  assert.equal(onlineGroupsParams(create, [input])[0], input)
  assert.deepEqual(onlineGroupsParams(create, [undefined]), [undefined])
})

// ---------------------------------------------------------------------------
// The starter
// ---------------------------------------------------------------------------

const START_ANSWER = Object.freeze({
  instanceId: 'instance-1',
  channel: { listening: true, port: 19529 },
  lanApi: { listening: true, port: 19527, authToken: 'a-token-that-is-not-for-logs' }
})

/** A harness client that records the starts asked of it. `gate` holds a start in flight while it is a promise. */
function fakeLanClient () {
  const calls = []
  const state = { generation: 3, failNext: false, gate: null }
  const client = {
    get processGeneration () {
      return state.generation
    },
    async call (method, params) {
      calls.push({ method, params })
      if (state.gate) await state.gate
      if (state.failNext) {
        state.failNext = false
        throw new Error('the port is taken')
      }
      return START_ANSWER
    }
  }
  return { client, calls, state }
}

const START_PARAMS = Object.freeze({ dataDir: '/Users/example/online-groups', hostname: 'mac-example', appVersion: '1.7.6' })

test('the online groups are started once per harness process, with exactly the start parameters', async () => {
  const { client, calls } = fakeLanClient()
  const starter = createLanStarter(() => client, () => START_PARAMS)

  const first = await starter.ensure()
  const second = await starter.ensure()

  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { method: 'onlineGroups.start', params: START_PARAMS })
  assert.deepEqual(Object.keys(calls[0].params).sort(), ['appVersion', 'dataDir', 'hostname'])
  // The later call is answered from what the first was told.
  assert.equal(first, START_ANSWER)
  assert.equal(second, START_ANSWER)
})

test('calls that arrive while a start is in flight wait for that one', async () => {
  const { client, calls, state } = fakeLanClient()
  const starter = createLanStarter(() => client, () => START_PARAMS)
  let open
  state.gate = new Promise(resolve => { open = resolve })
  const pending = [starter.ensure(), starter.ensure(), starter.ensure()]
  await turn()
  assert.equal(calls.length, 1, 'one start is asked for, however many are waiting on it')

  open()
  state.gate = null
  const answers = await Promise.all(pending)
  assert.equal(calls.length, 1)
  assert.ok(answers.every(answer => answer === START_ANSWER))
})

test('a harness process that was replaced gets its own start', async () => {
  const { client, calls, state } = fakeLanClient()
  const starter = createLanStarter(() => client, () => START_PARAMS)

  await starter.ensure()
  await starter.ensure()
  assert.equal(calls.length, 1)

  state.generation += 1
  await starter.ensure()
  await starter.ensure()
  assert.equal(calls.length, 2, 'started again for the new process, and once only')
})

test('a start that failed is not kept: the next call asks again', async () => {
  const { client, calls, state } = fakeLanClient()
  const starter = createLanStarter(() => client, () => START_PARAMS)

  state.failNext = true
  await assert.rejects(starter.ensure(), /the port is taken/)
  assert.equal(calls.length, 1)

  // Another caller must not be told it failed, nor wait for a start that is over.
  assert.deepEqual(await starter.ensure(), START_ANSWER)
  assert.equal(calls.length, 2)
  // And from then on it is the start that succeeded that is remembered.
  await starter.ensure()
  assert.equal(calls.length, 2)
})

test('a start in flight fails with the process it was asked of, and the next one is a new start', async () => {
  const { client, calls, state } = fakeLanClient()
  const starter = createLanStarter(() => client, () => START_PARAMS)
  let open
  state.gate = new Promise(resolve => { open = resolve })
  const ofTheOldProcess = starter.ensure()
  await turn()
  assert.equal(calls.length, 1)

  // The process is replaced while the start is still out: the start fails
  // with it, which is what the harness client does to what it was waiting for.
  state.generation += 1
  state.gate = null
  state.failNext = true
  open()
  await assert.rejects(ofTheOldProcess, /the port is taken/)

  assert.deepEqual(await starter.ensure(), START_ANSWER)
  assert.equal(calls.length, 2, 'the new process is started, once')
  await starter.ensure()
  assert.equal(calls.length, 2)
})

test('with no harness client there is nothing to start the groups in', async () => {
  const starter = createLanStarter(() => null, () => START_PARAMS)
  await assert.rejects(starter.ensure(), /^Error: Online group service is not initialized\.$/)
})

// The token of the 19527 interface, which the host makes so that it outlives
// a harness process: a phone keeps it in a cookie, and a token made anew by
// each harness process refuses that cookie until the page is opened again.

test('the token of the 19527 interface is made once per run, in the form the harness makes its own', () => {
  const token = createLanApiAuthToken()
  const first = token()

  // 24 random bytes as 48 lower-case hexadecimal digits.
  assert.match(first, /^[0-9a-f]{48}$/)
  assert.equal(token(), first, 'the same for as long as the application runs')
  assert.notEqual(createLanApiAuthToken()(), first, 'another run of the application is another token')
})

test('every harness process is given the same token with its start, and the other parameters as before', async () => {
  const { client, calls, state } = fakeLanClient()
  // What `services.ts` gives the starter: the parameters are asked for at
  // every start, and the token is read there each time.
  const token = createLanApiAuthToken()
  const starter = createLanStarter(() => client, () => ({ ...START_PARAMS, lanApiAuthToken: token() }))

  await starter.ensure()
  await starter.ensure()
  state.generation += 1
  await starter.ensure()

  // Once in the first process, however many ask; once more in the next.
  assert.equal(calls.length, 2)
  const [first, second] = calls.map(call => call.params)
  assert.match(first.lanApiAuthToken, /^[0-9a-f]{48}$/)
  assert.equal(second.lanApiAuthToken, first.lanApiAuthToken)
  // And nothing else about the start changed.
  assert.deepEqual(second, { ...START_PARAMS, lanApiAuthToken: first.lanApiAuthToken })
  assert.deepEqual(Object.keys(second).sort(), ['appVersion', 'dataDir', 'hostname', 'lanApiAuthToken'])
})

test('the LAN side is logged by its ports, and the token is in no line `services.ts` prints', async () => {
  // `services.ts` cannot be loaded here (it needs all of Electron), so its source is read.
  const source = await fs.readFile(new URL('../electron/main-process/services.ts', import.meta.url), 'utf8')
  const printed = source.split('\n').filter(line => /console\.(log|warn|error|info)\(/.test(line))

  // It is given as above: made once, and read at every start of the groups.
  assert.match(source, /const lanApiAuthToken = createLanApiAuthToken\(\)/)
  assert.match(source, /lanApiAuthToken: lanApiAuthToken\(\)/)

  // The one line that says the LAN side is up says where, by its two ports, and nothing else.
  const [startLine] = printed.filter(line => line.includes('LAN API is on port'))
  assert.ok(startLine, 'the start of the LAN side is still logged')
  assert.deepEqual([...startLine.matchAll(/\$\{([^}]+)\}/g)].map(match => match[1]), ['lan.lanApi.port', 'lan.channel.port'])
  // And nothing printed anywhere in the file has the token in it.
  assert.deepEqual(printed.filter(line => /authToken/i.test(line)), [])
})

// ---------------------------------------------------------------------------
// A start whose listeners are not both up
//
// A port that could not be had does not fail the start, so it is down with
// nothing said unless somebody reads the answer. The answer is read where the
// LAN side is started and at every harness process that becomes ready.
// ---------------------------------------------------------------------------

/** The same answer, with one listener down as the harness says of a port it could not bind. */
const withDown = (answer, listener, error) => ({ ...answer, [listener]: { ...answer[listener], listening: false, error } })

test('nothing is to be said of a start whose two listeners are up', () => {
  assert.deepEqual(lanStartProblems(START_ANSWER), [])
})

test('a channel that is not listening is one line, with its port and its reason', () => {
  assert.deepEqual(lanStartProblems(withDown(START_ANSWER, 'channel', 'address in use')), [
    '[main] The online-group channel is not listening on port 19529: address in use'
  ])
})

test('an interface that is not listening is one line, with its port and its reason', () => {
  assert.deepEqual(lanStartProblems(withDown(START_ANSWER, 'lanApi', 'address in use')), [
    '[main] The LAN API is not listening on port 19527: address in use'
  ])
})

test('two listeners that are not listening are two lines, the channel first, and neither has the token', () => {
  const down = withDown(withDown(START_ANSWER, 'channel', 'address in use'), 'lanApi', 'address in use')
  const lines = lanStartProblems(down)
  assert.deepEqual(lines, [
    '[main] The online-group channel is not listening on port 19529: address in use',
    '[main] The LAN API is not listening on port 19527: address in use'
  ])
  // The answer carries what admits a request from another machine; the lines carry the port and the reason.
  assert.equal(lines.some(line => line.includes(down.lanApi.authToken)), false)
})

test('a listener that is down without the harness saying why is still said of', () => {
  assert.deepEqual(lanStartProblems(withDown(START_ANSWER, 'channel', undefined)), [
    '[main] The online-group channel is not listening on port 19529: no reason was given'
  ])
  assert.deepEqual(lanStartProblems(withDown(START_ANSWER, 'lanApi', '  ')), [
    '[main] The LAN API is not listening on port 19527: no reason was given'
  ])
})

/** The part of `source` from the first `from` to the first `to` after it. */
const between = (source, from, to) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start !== -1 && end !== -1, `both \`${from}\` and \`${to}\` are in the source`)
  return source.slice(start, end)
}

const SERVICES_SOURCE = new URL('../electron/main-process/services.ts', import.meta.url)

test('`services.ts` says of a listener that is not up where the LAN side is started and where a harness becomes ready, and no line it prints has the token in it', async () => {
  // `services.ts` cannot be loaded here (it needs all of Electron), so its source is read.
  const source = await fs.readFile(SERVICES_SOURCE, 'utf8')
  // Both places read what `ensure()` answered the same way.
  const saidBy = /for \(const problem of lanStartProblems\(lan\)\) console\.warn\(problem\)/
  assert.match(between(source, 'const lan = await lanStarter.ensure()', "console.warn('[main] Online groups could not start:'"), saidBy)
  assert.match(between(source, 'onReady: () => {', 'onUnexpectedExit:'), /lanStarter\?\.ensure\(\)\s*\.then\(lan => \{[\s\S]*for \(const problem of lanStartProblems\(lan\)\) console\.warn\(problem\)/)
  // By the function, and not by hand any more.
  assert.doesNotMatch(source, /console\.warn\('\[main\] The (online-group channel|LAN API) is not listening:/)
  // And nothing printed anywhere in the file has the token in it.
  const printed = source.split('\n').filter(line => /console\.(log|warn|error|info)\(/.test(line))
  assert.deepEqual(printed.filter(line => /authToken/i.test(line)), [])
})

// ---------------------------------------------------------------------------
// Which group the window is reading, kept for a harness process that is new
//
// The harness keeps it in its process, and the window says it only when its
// focus changes, so the call is kept here once the harness has answered it and
// sent again to each process that becomes ready.
// ---------------------------------------------------------------------------

test('which group is read is kept from the last call the harness answered, none included, and from no other call', async () => {
  const viewed = createViewedGroupMemory()
  // Nothing to tell a harness process until the window has said it and been answered.
  assert.equal(viewed.params(), null)

  assert.equal(await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-1'], Promise.resolve(null)), null)
  assert.deepEqual(viewed.params(), ['group-1'])
  // The latest is what is kept.
  await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-2'], Promise.resolve(null))
  assert.deepEqual(viewed.params(), ['group-2'])
  // That the window reads no group is said the same way, and kept the same way.
  await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, [null], Promise.resolve(null))
  assert.deepEqual(viewed.params(), [null])
  // No other call says anything about it: it goes through and is answered, and changes nothing.
  const group = { id: 'group-9' }
  assert.equal(await viewed.pass('onlineGroups.getGroup', ['group-9'], Promise.resolve(group)), group)
  assert.deepEqual(viewed.params(), [null])
  // What is kept is what was passed at the time, and stays so.
  const args = ['group-3']
  await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, args, Promise.resolve(null))
  args[0] = 'changed-after-the-call'
  assert.deepEqual(viewed.params(), ['group-3'])
})

test('a call the harness did not answer is not kept, and what was kept stays', async () => {
  const gone = () => Promise.reject(new Error('Rust harness exited (1)'))
  const viewed = createViewedGroupMemory()
  // One that fails before anything was kept keeps nothing, and the failure is the caller's to see.
  await assert.rejects(viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-1'], gone()), /Rust harness exited \(1\)/)
  assert.equal(viewed.params(), null)

  await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-1'], Promise.resolve(null))
  await assert.rejects(viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-2'], gone()), /Rust harness exited \(1\)/)
  // The process was told `group-1`, and never `group-2`.
  assert.deepEqual(viewed.params(), ['group-1'])
})

test('`services.ts` keeps which group is read only from a call the harness answered, and tells a new harness of it once its online groups are started', async () => {
  const source = await fs.readFile(SERVICES_SOURCE, 'utf8')
  // Every call of the window goes through what keeps it, around the call itself.
  assert.match(source, /return await viewedGroup\.pass\(method, args, mainState\.rustHarness!\.call\(method, args\)\)/)
  const onReady = between(source, 'onReady: () => {', 'onUnexpectedExit:')
  // Inside what is done with the answer of `ensure()`, so that the groups are started in the process first.
  assert.match(onReady, /lanStarter\?\.ensure\(\)\s*\.then\(lan => \{[\s\S]*?mainState\.rustHarness!\.callRunning\(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, viewed\)/)
  // Only to the process that is up, and not waited for: a failure is said of and nothing else.
  assert.match(onReady, /void mainState\.rustHarness!\.callRunning\(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, viewed\)\s*\.catch\(error => console\.warn\(/)
  // And not at all until the window has said it once.
  assert.match(onReady, /const viewed = viewedGroup\.params\(\)\s+if \(viewed !== null\) \{/)
})

// ---------------------------------------------------------------------------
// The requests the LAN services make of this host
// ---------------------------------------------------------------------------

test('the requests of the LAN services are told apart by name', () => {
  for (const kind of Object.values(LAN_HOST_REQUESTS)) {
    assert.equal(isLanHostRequest(kind), true, kind)
  }
  assert.deepEqual(Object.values(LAN_HOST_REQUESTS), [
    'onlineGroups.runAgent',
    'onlineGroups.resolveAgent',
    'lanApi.ai.chat',
    'lanApi.ai.tools',
    'lanApi.ai.configure',
    'lanApi.ai.settings.get',
    'lanApi.ai.settings.save',
    'lanApi.system.status',
    'lanApi.im.handle'
  ])
  // A kind nobody has asked for yet is still one of theirs.
  assert.equal(isLanHostRequest('lanApi.projects.list'), true)
  for (const kind of ['chat.send', 'onlineGroups.start', 'onlineGroups.runAgentMessage', 'tool.execute', 'ask_user', 'lanApi', 'lanApiX.ai.chat', '']) {
    assert.equal(isLanHostRequest(kind), false, kind)
  }
})

/** Operations that record what they were asked and answer something recognizable. */
function recordingOperations () {
  const log = []
  const tools = [{ name: 'read_file', description: 'Reads a file' }]
  const status = { platform: 'darwin', ok: true }
  const reply = { status: 200, body: { ok: true } }
  const operations = {
    async runGroupAgent (input) {
      log.push(['runGroupAgent', input])
      return `the reply of ${input.agentId}`
    },
    async resolveAgent (agentId) {
      log.push(['resolveAgent', agentId])
      return agentId === 'agent-1' ? { id: agentId, name: 'Reviewer', icon: '', description: 'reads carefully', providerId: 'local-cli' } : null
    },
    async aiChat (messages) {
      log.push(['aiChat', messages])
      return { role: 'assistant', content: 'a chat answer' }
    },
    async aiTools () {
      log.push(['aiTools'])
      return tools
    },
    aiConfigure (config) {
      log.push(['aiConfigure', config])
    },
    aiSettingsGet () {
      log.push(['aiSettingsGet'])
      return { apiKey: 'key-1', baseUrl: 'https://example.test/v1', model: 'model-1' }
    },
    aiSettingsSave (config) {
      log.push(['aiSettingsSave', config])
    },
    async systemStatus () {
      log.push(['systemStatus'])
      return status
    },
    async imHandle (request) {
      log.push(['imHandle', request])
      return reply
    }
  }
  return { operations, log, tools, status, reply }
}

test('each request names one operation, and its answer is put in the shape the harness expects', async () => {
  const { operations, log, tools, status, reply } = recordingOperations()
  const answer = (kind, payload) => answerLanHostRequest(kind, payload, operations)

  const run = { agentId: 'agent-1', task: 'summarize the thread', context: 'You are in group A.', groupName: 'design', groupId: 'group-1' }
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.runAgent, run), { text: 'the reply of agent-1' })
  assert.deepEqual(log.pop()[1], run, 'the Agent is run with what the harness sent')

  const generatedAttachment = { name: 'group-image.png', mimeType: 'image/png', dataBase64: 'YWJj' }
  operations.runGroupAgent = async input => {
    log.push(['runGroupAgent', input])
    return { text: 'I generated the requested image.', attachments: [generatedAttachment] }
  }
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.runAgent, run), {
    text: 'I generated the requested image.',
    attachments: [generatedAttachment]
  })
  assert.deepEqual(log.pop()[1], run)

  operations.runGroupAgent = async () => ({ text: 'SVG result', attachments: [{
    name: 'icon.svg', mimeType: 'image/svg+xml', dataBase64: 'PHN2Zz48L3N2Zz4='
  }] })
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.runAgent, run), {
    text: 'SVG result',
    attachments: [{ name: 'icon.svg', mimeType: 'image/svg+xml', dataBase64: 'PHN2Zz48L3N2Zz4=' }]
  })
  operations.runGroupAgent = async input => {
    log.push(['runGroupAgent', input])
    return `the reply of ${input.agentId}`
  }

  const image = { name: 'diagram.png', mimeType: 'image/png', dataBase64: 'YWJj', attachmentId: 'file-1' }
  await answer(LAN_HOST_REQUESTS.runAgent, { ...run, images: [image, { ...image, mimeType: 'text/plain' }] })
  assert.deepEqual(log.pop()[1].images, [image], 'only bounded, image-typed attachments reach the host')

  assert.deepEqual(await answer(LAN_HOST_REQUESTS.resolveAgent, { agentId: 'agent-1' }), {
    agent: { id: 'agent-1', name: 'Reviewer', icon: '', description: 'reads carefully', providerId: 'local-cli' }
  })
  assert.deepEqual(log.pop(), ['resolveAgent', 'agent-1'])
  // No such Agent on this machine: said so in particular, which is not an error.
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.resolveAgent, { agentId: 'agent-none' }), { agent: null })
  assert.deepEqual(log.pop(), ['resolveAgent', 'agent-none'])

  const messages = [{ role: 'user', content: 'hello' }]
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.aiChat, { messages }), { role: 'assistant', content: 'a chat answer' })
  assert.equal(log.pop()[1], messages)

  // The tool list itself: the `{ tools }` around it is the harness's to add.
  assert.equal(await answer(LAN_HOST_REQUESTS.aiTools, {}), tools)
  assert.deepEqual(log.pop(), ['aiTools'])

  // Only the settings the request carried, each with the value it had.
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.aiConfigure, { apiKey: 'key-2', model: 'model-2', extra: 'ignored' }), { success: true })
  assert.deepEqual(log.pop(), ['aiConfigure', { apiKey: 'key-2', model: 'model-2' }])
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.aiConfigure, { baseUrl: null }), { success: true })
  assert.deepEqual(log.pop(), ['aiConfigure', { baseUrl: null }])
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.aiConfigure, {}), { success: true })
  assert.deepEqual(log.pop(), ['aiConfigure', {}])

  assert.deepEqual(await answer(LAN_HOST_REQUESTS.aiSettingsGet, {}), { apiKey: 'key-1', baseUrl: 'https://example.test/v1', model: 'model-1' })
  assert.deepEqual(log.pop(), ['aiSettingsGet'])

  // A saved setting can only be a string.
  assert.deepEqual(await answer(LAN_HOST_REQUESTS.aiSettingsSave, { apiKey: 'key-3', baseUrl: 7, model: 'model-3' }), { success: true })
  assert.deepEqual(log.pop(), ['aiSettingsSave', { apiKey: 'key-3', model: 'model-3' }])

  assert.equal(await answer(LAN_HOST_REQUESTS.systemStatus, {}), status)
  assert.deepEqual(log.pop(), ['systemStatus'])

  const inbound = { route: 'health', method: 'GET', query: {}, search: '', headers: {}, body: {} }
  assert.equal(await answer(LAN_HOST_REQUESTS.imHandle, inbound), reply)
  assert.equal(log.pop()[1], inbound)
  assert.equal(log.length, 0)
})

test('an operation that answers nothing is sent as `null`, never as `undefined`', async () => {
  const nothing = {
    ...recordingOperations().operations,
    async aiChat () { return undefined },
    aiSettingsGet () { return undefined },
    async resolveAgent () { return undefined }
  }
  // JSON has no `undefined`: what goes on the wire for nothing is `null`.
  assert.equal(await answerLanHostRequest(LAN_HOST_REQUESTS.aiChat, { messages: [] }, nothing), null)
  assert.equal(await answerLanHostRequest(LAN_HOST_REQUESTS.aiSettingsGet, {}, nothing), null)
  assert.deepEqual(await answerLanHostRequest(LAN_HOST_REQUESTS.resolveAgent, { agentId: 'agent-x' }, nothing), { agent: null })
})

test('a request that arrives with no payload, or one that is not an object, still finds its operation', async () => {
  const { operations, log } = recordingOperations()
  assert.deepEqual(await answerLanHostRequest(LAN_HOST_REQUESTS.resolveAgent, undefined, operations), { agent: null })
  assert.deepEqual(log.pop(), ['resolveAgent', ''])
  assert.deepEqual(await answerLanHostRequest(LAN_HOST_REQUESTS.aiConfigure, 'nonsense', operations), { success: true })
  assert.deepEqual(log.pop(), ['aiConfigure', {}])
  assert.deepEqual(await answerLanHostRequest(LAN_HOST_REQUESTS.runAgent, ['not', 'an object'], operations), { text: 'the reply of ' })
  assert.deepEqual(log.pop(), ['runGroupAgent', { agentId: '', task: '', context: undefined, groupName: undefined, groupId: '' }])
})

test('a request that is not one of theirs throws, and nothing is called for it', async () => {
  const { operations, log } = recordingOperations()
  await assert.rejects(
    answerLanHostRequest('chat.send', { text: 'hi' }, operations),
    /^Error: Unsupported LAN host request: chat\.send$/
  )
  await assert.rejects(
    answerLanHostRequest(LAN_HOST_REQUESTS.imHandle, {}, {
      ...operations,
      async imHandle () { throw new Error('no bindings') }
    }),
    /^Error: no bindings$/
  )
  // A failing operation is left to throw: the caller is the one that turns it into `{ error }`.
  await assert.rejects(
    answerLanHostRequest(LAN_HOST_REQUESTS.runAgent, { agentId: 'agent-1', task: 't', groupId: 'g' }, {
      ...operations,
      async runGroupAgent () { throw new Error('the Agent said nothing') }
    }),
    /^Error: the Agent said nothing$/
  )
  assert.equal(log.length, 0)
})

test('an Agent of the store is passed on by the five fields the groups read', () => {
  const agent = {
    id: 'agent-1',
    name: 'Reviewer',
    icon: 'data:image/svg+xml,<svg></svg>',
    description: 'reads carefully',
    providerId: 'local-cli',
    systemPrompt: 'a long prompt of the owner',
    model: 'some-model'
  }
  assert.deepEqual(lanAgentOf(agent), {
    id: 'agent-1',
    name: 'Reviewer',
    icon: 'data:image/svg+xml,<svg></svg>',
    description: 'reads carefully',
    providerId: 'local-cli'
  })
})

// ---------------------------------------------------------------------------
// Timeouts
// ---------------------------------------------------------------------------

test('a request is given as long as the work it asks for takes', () => {
  // Binding two ports, or closing everything down.
  assert.equal(requestTimeoutMs('onlineGroups.start'), 30_000)
  assert.equal(requestTimeoutMs('onlineGroups.stop'), 30_000)
  // The harness waits 21 minutes for the host to run an Agent; this side waits longer.
  assert.equal(requestTimeoutMs('onlineGroups.runAgentMessage'), 22 * 60_000)
  assert.equal(requestTimeoutMs('onlineGroups.sendMessage'), 22 * 60_000)
  assert.equal(requestTimeoutMs('onlineGroups.decideDelegation'), 22 * 60_000)

  // The rest as they were.
  assert.equal(requestTimeoutMs('chat.send'), 300_000)
  assert.equal(requestTimeoutMs('project.dev.start'), 300_000)
  assert.equal(requestTimeoutMs('project.build.start'), 300_000)
  assert.equal(requestTimeoutMs('project.package.build'), 300_000)
  assert.equal(requestTimeoutMs('project.gateway.startAll'), 300_000)
  assert.equal(requestTimeoutMs('project.gateway.stopAll'), 300_000)
  assert.equal(requestTimeoutMs('mcp.refresh'), 300_000)
  assert.equal(requestTimeoutMs('studio.library.export'), 300_000)
  assert.equal(requestTimeoutMs('provider.detectProtocol'), 90_000)
  assert.equal(requestTimeoutMs('initialize'), 15_000)
  assert.equal(requestTimeoutMs('agent.list'), 15_000)
  assert.equal(requestTimeoutMs('host.respond'), 15_000)
})

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

test('a host event goes to onHostEvent under no session, and a failing handler costs nothing that follows', async context => {
  const printed = []
  const originalError = console.error
  console.error = (...parts) => printed.push(parts.map(String).join(' '))
  context.after(() => { console.error = originalError })

  const received = []
  const client = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    onHostEvent: async (event) => {
      received.push(event)
      if (event.event === 'fails-at-once') throw new Error('failed at once')
      if (event.event === 'fails-later') return Promise.reject(new Error('failed later'))
    }
  })
  client.respondHost = async () => {}
  client.handleLine(JSON.stringify({ method: 'event', params: eventFrame({ event: 'onlineGroups.changed', payload: { action: 'message-received', groupId: 'group-1' } }) }))
  client.handleEvent(eventFrame({ event: 'fails-at-once', payload: null }))
  client.handleEvent(eventFrame({ event: 'fails-later', payload: null }))
  client.handleEvent(eventFrame({ event: 'onlineGroups.changed', payload: { action: 'group-left', groupId: 'group-1' } }))
  // A request of a tool, under a stream no session owns, right behind them.
  client.handleEvent({
    streamId: 'document-stream',
    seq: 2,
    ts: new Date().toISOString(),
    kind: 'host_request',
    requestId: 'behind-the-events',
    requestKind: 'document.openOriginal',
    payload: { artifactId: 'artifact-1' }
  })
  await turn()

  assert.deepEqual(received, [
    { event: 'onlineGroups.changed', payload: { action: 'message-received', groupId: 'group-1' } },
    { event: 'fails-at-once', payload: null },
    { event: 'fails-later', payload: null },
    { event: 'onlineGroups.changed', payload: { action: 'group-left', groupId: 'group-1' } }
  ])
  // Parked for no session, and given to no session's handler.
  assert.equal(client.backlog.size, 0)
  assert.equal(client.handlers.size, 0)
  assert.equal(client.hasSession('host:event'), false)

  assert.equal(printed.length, 2)
  assert.ok(printed[0].startsWith('[rust-harness] Host event handler failed:'), printed[0])
  assert.match(printed[0], /failed at once/)
  assert.ok(printed[1].startsWith('[rust-harness] Host event handler failed:'), printed[1])
  assert.match(printed[1], /failed later/)
})

test('a host event with no handler for it is dropped in silence', async () => {
  const client = new RustHarnessClient({ ...CLIENT_OPTIONS, onEvent: () => {} })
  const responses = []
  client.respondHost = async (requestId, result) => responses.push({ requestId, result })
  client.onHostRequest = async () => ({ handled: true })

  assert.doesNotThrow(() => {
    client.handleEvent(eventFrame({ event: 'onlineGroups.changed', payload: { action: 'group-deleted', groupId: 'group-1' } }))
    // An event with no name of its own is not one anybody waits for either.
    client.handleEvent(eventFrame({ payload: 'anything' }))
  })
  await turn()

  assert.equal(client.backlog.size, 0)
  assert.deepEqual(responses, [])
})

test('a host event is handed over before any lookup, whatever stream it says it is on', () => {
  const received = []
  const client = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    onHostEvent: event => received.push(event)
  })
  // A chat session is mapped to a stream of the same id as the host's: the
  // event is not its frame, and must not reach its handler.
  client.streamToSession.set('host:event', 'session-1')
  client.sessionToStream.set('session-1', 'host:event')
  client.handlers.set('session-1', () => { received.push('session handler') })

  client.handleEvent(eventFrame({ event: 'onlineGroups.changed', payload: { action: 'identity' } }))

  assert.deepEqual(received, [{ event: 'onlineGroups.changed', payload: { action: 'identity' } }])
  assert.equal(client.hasSession('session-1'), true, 'the session is left as it was')
})

test('the arguments of a call go out as a positional array, as they came', async () => {
  const client = new RustHarnessClient({ ...CLIENT_OPTIONS, onEvent: () => {} })
  client.start = async () => {}
  const { child, writes } = fakeHarnessProcess(replyWith(client))
  client.child = child
  const files = [{ name: 'notes.txt', dataBase64: 'bm90ZXM=' }]

  const answer = await client.call('onlineGroups.sendMessage', ['group-1', 'hello', files])
  const viaRunning = await client.callRunning('onlineGroups.decideDelegation', ['group-1', 'delegation-1', true])

  assert.deepEqual(answer, { ok: true })
  assert.deepEqual(viaRunning, { ok: true })
  assert.deepEqual(writes[0].params, ['group-1', 'hello', files])
  assert.deepEqual(writes[1].params, ['group-1', 'delegation-1', true])
  assert.ok(Array.isArray(writes[0].params))
  assert.equal(writes[0].method, 'onlineGroups.sendMessage')

  // A start that is asked for with its parameters by name still goes out by name.
  await client.call('onlineGroups.start', { dataDir: '/Users/example/online-groups' })
  assert.deepEqual(writes[2].params, { dataDir: '/Users/example/online-groups' })
  client.dispose()
})

test('a request the harness refused carries its code and what it put beside it', async () => {
  const client = new RustHarnessClient({ ...CLIENT_OPTIONS, onEvent: () => {} })
  client.start = async () => {}
  const refusals = new Map([
    ['1', { code: -32000, message: '在线群组还没有启动。', data: { code: 'not-started' } }],
    ['2', { code: -32602, message: 'onlineGroups.acknowledgePeer: peerId is required' }],
    ['3', { message: 'no code here' }],
    ['4', {}]
  ])
  const { child } = fakeHarnessProcess(request => client.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: refusals.get(request.id) })))
  client.child = child

  await assert.rejects(client.call('onlineGroups.state', []), error => {
    assert.equal(error.message, '在线群组还没有启动。')
    assert.equal(error.code, -32000)
    assert.deepEqual(error.data, { code: 'not-started' })
    return true
  })
  await assert.rejects(client.call('onlineGroups.acknowledgePeer', []), error => {
    assert.equal(error.message, 'onlineGroups.acknowledgePeer: peerId is required')
    assert.equal(error.code, -32602)
    assert.equal(error.data, undefined)
    return true
  })
  await assert.rejects(client.call('onlineGroups.getGroup', ['group-1']), error => {
    assert.equal(error.message, 'no code here')
    assert.equal(error.code, undefined)
    assert.equal(error.data, undefined)
    return true
  })
  // No message is not no error: the words are this side's, as before.
  await assert.rejects(client.call('onlineGroups.getGroup', ['group-1']), error => {
    assert.equal(error.message, 'Rust harness request failed')
    assert.equal(error.code, undefined)
    return true
  })
  assert.equal(client.pending.size, 0)
  client.dispose()
})

test('an error the harness could not correlate fails every request in flight, code and all', async () => {
  const client = new RustHarnessClient({ ...CLIENT_OPTIONS, onEvent: () => {} })
  client.start = async () => {}
  let written = 0
  const { child } = fakeHarnessProcess(() => {
    written += 1
    if (written === 2) {
      queueMicrotask(() => client.handleLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'invalid json', data: { line: 4 } } })))
    }
  })
  client.child = child

  const pending = [client.call('onlineGroups.state', []), client.call('onlineGroups.refresh', [])]
  const failures = await Promise.allSettled(pending)
  assert.ok(failures.every(failure => failure.status === 'rejected'))
  for (const failure of failures) {
    assert.match(failure.reason.message, /uncorrelated JSON-RPC request \(-32700\): invalid json/)
    assert.equal(failure.reason.code, -32700)
    assert.deepEqual(failure.reason.data, { line: 4 })
  }
  assert.equal(client.pending.size, 0)
  client.dispose()
})

test('the client counts harness processes, and tells the host each time one is ready', async context => {
  // No process is started: `spawn` is replaced for the length of the test.
  // The client's own import of it is a live binding, so it sees the replacement.
  const processes = []
  const originalSpawn = childProcess.spawn
  const originalBinary = process.env.WORLDBASE_RUST_HARNESS
  childProcess.spawn = () => {
    const process_ = fakeHarnessProcess(request => client.handleLine(JSON.stringify(
      failNextInitialize
        ? { jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'initialize failed' } }
        : { jsonrpc: '2.0', id: request.id, result: { availableTools: [] } }
    )))
    processes.push(process_)
    return process_.child
  }
  // Any file that exists: the fake never runs it.
  process.env.WORLDBASE_RUST_HARNESS = process.execPath
  let failNextInitialize = false
  syncBuiltinESMExports()
  context.after(() => {
    client.dispose()
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    if (originalBinary === undefined) delete process.env.WORLDBASE_RUST_HARNESS
    else process.env.WORLDBASE_RUST_HARNESS = originalBinary
  })

  const toldAt = []
  const client = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    onReady: () => { toldAt.push(client.processGeneration) }
  })
  assert.equal(client.processGeneration, 0)
  assert.equal(client.isRunning(), false)

  await client.start()
  assert.equal(processes.length, 1)
  assert.equal(client.processGeneration, 1)
  assert.equal(client.isRunning(), true)
  // Told after the count changed: what the host does on being told reads it.
  assert.deepEqual(toldAt, [1])

  // The same process is not started again, and the host is not told twice.
  await client.start()
  await client.start()
  assert.equal(processes.length, 1)
  assert.deepEqual(toldAt, [1])

  // The process is replaced in place: a new one, told of again, counted up.
  client.handleExit(new Error('Rust harness exited (1)'))
  assert.equal(client.isRunning(), false)
  assert.equal(client.processGeneration, 1, 'the count does not go back down')
  await client.start()
  assert.equal(processes.length, 2)
  assert.equal(client.processGeneration, 2)
  assert.deepEqual(toldAt, [1, 2])

  // A process that never finishes its handshake is not one that became ready.
  client.handleExit(new Error('Rust harness exited (2)'))
  failNextInitialize = true
  await assert.rejects(client.start(), /initialize failed/)
  assert.equal(client.processGeneration, 2)
  assert.deepEqual(toldAt, [1, 2])
  assert.equal(client.isRunning(), false)

  // And the next one is.
  failNextInitialize = false
  await client.start()
  assert.equal(processes.length, 4)
  assert.equal(client.processGeneration, 3)
  assert.deepEqual(toldAt, [1, 2, 3])
})

test('what the host does on being told cannot fail the start of a harness', async context => {
  const printed = []
  const originalError = console.error
  console.error = (...parts) => printed.push(parts.map(String).join(' '))
  const originalSpawn = childProcess.spawn
  const originalBinary = process.env.WORLDBASE_RUST_HARNESS
  // Any file that exists: the fake never runs it.
  process.env.WORLDBASE_RUST_HARNESS = process.execPath
  // Each harness answers the client that started it.
  const clients = []
  childProcess.spawn = () => {
    const owner = clients.at(-1)
    return fakeHarnessProcess(request => owner.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }))).child
  }
  syncBuiltinESMExports()
  context.after(() => {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    console.error = originalError
    if (originalBinary === undefined) delete process.env.WORLDBASE_RUST_HARNESS
    else process.env.WORLDBASE_RUST_HARNESS = originalBinary
  })

  const failingLater = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    onReady: async () => { throw new Error('the listeners could not be started') }
  })
  clients.push(failingLater)
  await failingLater.start()
  // A rejection nobody awaits would have taken the whole process down.
  await turn()
  assert.equal(failingLater.processGeneration, 1)
  assert.equal(printed.length, 1)
  assert.match(printed[0], /^\[rust-harness\] Ready callback failed: Error: the listeners could not be started/)
  failingLater.dispose()

  const failingAtOnce = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    onReady: () => { throw new Error('at once') }
  })
  clients.push(failingAtOnce)
  await failingAtOnce.start()
  assert.equal(failingAtOnce.processGeneration, 1)
  assert.equal(printed.length, 2)
  assert.match(printed[1], /^\[rust-harness\] Ready callback failed: Error: at once$/)
  failingAtOnce.dispose()
})

test('a replaced harness gets its online groups started again, by the starter told of it', async context => {
  const originalSpawn = childProcess.spawn
  const originalBinary = process.env.WORLDBASE_RUST_HARNESS
  // Any file that exists: the fake never runs it.
  process.env.WORLDBASE_RUST_HARNESS = process.execPath
  const asked = []
  childProcess.spawn = () => fakeHarnessProcess(request => {
    const answer = request.method === 'onlineGroups.start'
      ? { instanceId: 'instance-1', channel: { listening: true, port: 19529 }, lanApi: { listening: false, port: 19527, authToken: '', error: 'address in use' } }
      : {}
    asked.push(request.method)
    client.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer }))
  }).child
  syncBuiltinESMExports()
  context.after(() => {
    client.dispose()
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    if (originalBinary === undefined) delete process.env.WORLDBASE_RUST_HARNESS
    else process.env.WORLDBASE_RUST_HARNESS = originalBinary
  })

  // What `services.ts` does: the starter is asked of on every start of a harness.
  const told = []
  const client = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    onReady: () => { told.push(starter.ensure()) }
  })
  const starter = createLanStarter(() => client, () => START_PARAMS)
  // Only the starts are counted here: what else the client asks a harness on
  // its way up (its settings, for one) is not this test's business.
  const starts = () => asked.filter(method => method === 'onlineGroups.start')

  // The first start brings the harness up itself, and the harness tells of
  // being ready on the way: that is one start, which both are answered by.
  const first = await starter.ensure()
  assert.equal(first.lanApi.listening, false)
  assert.equal(first.lanApi.error, 'address in use')
  // A port that could not be had does not make it a failure of the start.
  assert.equal(first.channel.listening, true)
  assert.equal(starts().length, 1)
  assert.equal(told.length, 1)
  assert.equal(await told[0], first)

  // Calls of the window afterwards, all in the first process: no start in addition.
  assert.equal(await starter.ensure(), first)
  assert.equal(await starter.ensure(), first)
  assert.equal(starts().length, 1)

  // The process dies, and is brought back the way a call of the window does.
  client.handleExit(new Error('Rust harness exited (1)'))
  await client.start()
  await turn()
  assert.equal(starts().length, 2)
  assert.equal(told.length, 2)
  const afterRestart = await told[1]
  assert.notEqual(afterRestart, first)
  assert.equal(afterRestart.lanApi.listening, false)
  // And a call of the window in the new process is answered from that start.
  assert.equal(await starter.ensure(), afterRestart)
  assert.equal(starts().length, 2)
})

test('a start the harness was asked for dies with that harness, before its successor is counted', async context => {
  const originalSpawn = childProcess.spawn
  const originalBinary = process.env.WORLDBASE_RUST_HARNESS
  // Any file that exists: the fake never runs it.
  process.env.WORLDBASE_RUST_HARNESS = process.execPath
  // `onlineGroups.start` is never answered by the harness: the test answers it.
  const unanswered = []
  childProcess.spawn = () => fakeHarnessProcess(request => {
    if (request.method === 'onlineGroups.start') {
      unanswered.push(request)
      return
    }
    client.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }))
  }).child
  syncBuiltinESMExports()
  context.after(() => {
    client.dispose()
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    if (originalBinary === undefined) delete process.env.WORLDBASE_RUST_HARNESS
    else process.env.WORLDBASE_RUST_HARNESS = originalBinary
  })

  const client = new RustHarnessClient({ ...CLIENT_OPTIONS, onEvent: () => {} })
  const starter = createLanStarter(() => client, () => START_PARAMS)
  const inFlight = starter.ensure()
  await turn()
  assert.equal(unanswered.length, 1)
  assert.equal(client.processGeneration, 1)

  // The process exits with the start still out. This is what the starter
  // counts on: nothing asked of a process outlives it.
  client.handleExit(new Error('Rust harness exited (1)'))
  await assert.rejects(inFlight, /Rust harness exited \(1\)/)
  assert.equal(client.pending.size, 0)

  // The harness is back. It is not told of being ready here (no `onReady`),
  // so it is the next call that starts the groups again, in the new process.
  await client.start()
  assert.equal(client.processGeneration, 2)
  const again = starter.ensure()
  await turn()
  assert.equal(unanswered.length, 2, 'asked again, of the new process')
  assert.notEqual(unanswered[1].id, unanswered[0].id)
  client.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: unanswered[1].id,
    result: { instanceId: 'instance-1', channel: { listening: true, port: 19529 }, lanApi: { listening: true, port: 19527, authToken: '' } }
  }))
  const answer = await again
  assert.equal(answer.instanceId, 'instance-1')
  // And that is the start remembered for this process.
  assert.equal(await starter.ensure(), answer)
  assert.equal(unanswered.length, 2)
})

// What `onReady` of the client does once the groups are started in a harness
// process that is new, put together the way `services.ts` has it: a listener
// that did not come is said of, and the process is told of the group the window
// is reading, which the process before kept and took with it.

test('a replaced harness is told again of the group the window is reading, after its online groups are started', async context => {
  const originalSpawn = childProcess.spawn
  const originalBinary = process.env.WORLDBASE_RUST_HARNESS
  // Any file that exists: the fake never runs it.
  process.env.WORLDBASE_RUST_HARNESS = process.execPath
  // What each process answers `onlineGroups.start` with: the second comes up without its interface.
  const startAnswers = [START_ANSWER, withDown(START_ANSWER, 'lanApi', 'address in use'), START_ANSWER]
  // Each process in turn, with what it was asked and whether its groups were started in it.
  const processes = []
  // While set, the next `onlineGroups.setViewedGroup` is never answered, as if the process went away first.
  let holdNext = false
  let client
  childProcess.spawn = () => {
    const own = { index: processes.length, started: false, writes: [] }
    const made = fakeHarnessProcess(request => {
      own.writes.push(request)
      let reply = { result: {} }
      if (request.method === 'onlineGroups.start') {
        own.started = true
        reply = { result: startAnswers[own.index] }
      } else if (request.method === ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD) {
        if (holdNext) {
          holdNext = false
          return
        }
        // As the harness refuses it until the groups are started in the process.
        reply = own.started ? { result: null } : { error: { code: -32000, message: '在线群组还没有启动。' } }
      }
      client.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }))
    })
    processes.push(own)
    return made.child
  }
  syncBuiltinESMExports()
  context.after(() => {
    client.dispose()
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    if (originalBinary === undefined) delete process.env.WORLDBASE_RUST_HARNESS
    else process.env.WORLDBASE_RUST_HARNESS = originalBinary
  })

  const said = []
  const viewed = createViewedGroupMemory()
  let starter
  client = new RustHarnessClient({
    ...CLIENT_OPTIONS,
    onEvent: () => {},
    // As `services.ts`: not waited for by the host.
    onReady: () => {
      void starter.ensure()
        .then(lan => {
          for (const problem of lanStartProblems(lan)) said.push(problem)
          const params = viewed.params()
          if (params !== null) {
            void client.callRunning(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, params)
              .catch(error => said.push(`could not be told: ${error.message}`))
          }
        })
        .catch(error => said.push(`could not start: ${error.message}`))
    }
  })
  starter = createLanStarter(() => client, () => START_PARAMS)
  /** What one process was asked, and what it was told each time. */
  const askedOf = index => processes[index].writes
  const viewsOf = index => askedOf(index).filter(request => request.method === ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD)

  // Up, as the application starts it. The window has said nothing, so nothing is told and nothing is said.
  await starter.ensure()
  await turn()
  assert.equal(processes.length, 1)
  assert.deepEqual(viewsOf(0), [])
  assert.deepEqual(said, [])

  // The window opens a group, the way every call of it goes: kept once the harness has answered.
  await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-1'], client.call(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-1']))
  assert.deepEqual(viewed.params(), ['group-1'])

  // It opens another, and the process goes away before the answer: it was never told.
  holdNext = true
  const neverAnswered = viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-2'], client.call(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, ['group-2']))
  await turn()
  client.handleExit(new Error('Rust harness exited (1)'))
  await assert.rejects(neverAnswered, /Rust harness exited \(1\)/)
  assert.deepEqual(viewed.params(), ['group-1'])

  // Back, the way a call of the window brings it. Told of `group-1` and only of that, and after the start.
  await client.start()
  await turn()
  assert.equal(processes.length, 2)
  const askedOfTheNew = askedOf(1)
  const startAt = askedOfTheNew.findIndex(request => request.method === 'onlineGroups.start')
  const toldAt = askedOfTheNew.findIndex(request => request.method === ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD)
  assert.ok(startAt !== -1 && toldAt > startAt, `start at ${startAt}, told at ${toldAt}`)
  assert.deepEqual(askedOfTheNew[toldAt].params, ['group-1'])
  assert.deepEqual(viewsOf(1).map(request => request.params), [['group-1']])
  // The interface that did not come back with it is said of, and nothing else is.
  assert.deepEqual(said, ['[main] The LAN API is not listening on port 19527: address in use'])
  assert.equal(client.pending.size, 0)

  // The window says it reads no group, and the process is replaced once more: that is what the next one is told.
  await viewed.pass(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, [null], client.call(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, [null]))
  client.handleExit(new Error('Rust harness exited (1)'))
  await client.start()
  await turn()
  assert.equal(processes.length, 3)
  assert.deepEqual(viewsOf(2).map(request => request.params), [[null]])
  assert.ok(askedOf(2).findIndex(request => request.method === ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD) > askedOf(2).findIndex(request => request.method === 'onlineGroups.start'))
  // Both listeners came this time, so nothing more was said.
  assert.deepEqual(said, ['[main] The LAN API is not listening on port 19527: address in use'])
})
