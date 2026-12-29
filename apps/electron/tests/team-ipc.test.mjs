import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { transform } from 'esbuild'
import './register-ts-hooks.mjs'
import { offerTeamReview, answerTeamReview, teamReviewRows } from '../src/main/teams/phone.ts'
import { BotTeamHost } from '../src/main/teams/bot.ts'
import { isBotWorkspaceId } from '../src/shared/bot-workspace.ts'
import { TeamProcesses } from '../src/main/teams/processes.ts'
import { TeamJournal } from '../src/main/teams/journal.ts'
import { TeamFollowups } from '../src/main/teams/followups.ts'
import { TeamFiles } from '../src/main/teams/files.ts'
import { onRendererGone } from '../src/main/renderer-lifetime.ts'
import { fixture, makeTask, info, payload, root } from './team-fixture.mjs'

const require = createRequire(import.meta.url)
async function load (name, stubs) {
  const url = new URL('../electron/main-process/ai/' + name + '.ts', import.meta.url)
  const { code } = await transform(await fs.readFile(url, 'utf8'), { loader: 'ts', format: 'cjs', target: 'node22' })
  const mod = {}
  new Function('require', 'module', code)(id => id.startsWith('node:') ? require(id) : stubs, mod)
  return mod.exports
}

function windowFixture (id) {
  const messages = []
  const sender = Object.assign(new EventEmitter(), { id, mainFrame: {}, send (...args) { messages.push(args) }, isDestroyed: () => false })
  return { messages, event: { sender, senderFrame: sender.mainFrame }, window: { webContents: sender, isDestroyed: () => false } }
}

test('only the current main frame can reclaim detached work, no control while stopped, no private events broadcast', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-managed-ipc-'))
  const activeChatSessions = new Map()
  const handlers = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) }
  const owner = windowFixture(17)
  const next = windowFixture(27)
  const last = windowFixture(37)
  const mainState = { mainWindow: owner.window }
  const { registerTeamRuns } = await load('team-runs', {
    ipcMain, activeChatSessions, mainState, app: { getPath: () => directory },
    TeamProcesses, TeamFollowups, TeamJournal, TeamFiles, BotTeamHost, isBotWorkspaceId, onRendererGone
  })
  const api = registerTeamRuns(event => {
    if (event.sender !== mainState.mainWindow.webContents || event.sender.mainFrame !== event.senderFrame) throw new Error('untrusted')
  })
  t.after(async () => {
    api.journal.close()
    await fs.rm(directory, { recursive: true, force: true })
  })
  const session = api.journal.start(info)
  const host = { senderId: 17, isGroup: false, conversationId: info.conversationId, abortController: new AbortController() }
  activeChatSessions.set(info.sessionId, host)
  session.observe({ streamId: root, seq: 1, kind: 'subagent_update', task: makeTask(), callId: 'batch' })
  const entry = { conversationId: info.conversationId, rootId: root }
  const attach = event => handlers.get('team:attach')(event, entry)
  assert.throws(() => attach(next.event))
  assert.throws(() => handlers.get('team:inbox')(next.event))
  assert.throws(() => handlers.get('team:acknowledge')({ ...owner.event, senderFrame: {} }, entry))
  assert.equal(handlers.get('team:inbox')(owner.event)[0].rootId, root)
  assert.equal(handlers.get('team:acknowledge')(owner.event, { ...entry, lastOrder: 1 }), false)
  assert.equal(attach(owner.event), null)
  api.journal.detach(session)
  mainState.mainWindow = next.window
  assert.throws(() => attach({ ...next.event, senderFrame: {} }))
  assert.equal(handlers.get('team:attach')(next.event, { ...entry, conversationId: 'other' }), null)
  host.isGroup = true
  assert.equal(attach(next.event), null)
  host.isGroup = false
  assert.equal(attach(next.event), info.sessionId)
  assert.equal(session.detached, false)
  assert.equal(host.senderId, next.event.sender.id)
  assert.equal(attach(next.event), null)
  assert.equal(handlers.get('team:read')(next.event, entry).run.sessionId, info.sessionId)
  next.event.sender.emit('did-navigate')
  assert.equal(session.detached, true)
  mainState.mainWindow = last.window
  assert.equal(attach(last.event), info.sessionId)
  await delay(155)
  assert.deepEqual(last.messages, [['team:changed', entry]])
  assert.deepEqual(owner.messages, [])
  host.abortController.abort()
  last.event.sender.emit('render-process-gone')
  assert.equal(attach(last.event), null)
  await mainState.shutdownTeams()
  assert.equal(handlers.get('team:read')(last.event, entry).run.status, 'interrupted')
  const [item] = handlers.get('team:inbox')(last.event)
  assert.equal(item.pending, true)
  assert.equal(handlers.get('team:acknowledge')(last.event, item), true)
  assert.equal(handlers.get('team:inbox')(last.event)[0].pending, false)
  await api.remove(info.conversationId)
  assert.deepEqual(handlers.get('team:inbox')(last.event), [])
  assert.equal(handlers.get('team:read')(last.event, entry), null)
  assert.deepEqual(handlers.get('team:active')(last.event), [])
  assert.equal(session.closed, true)
})

const phoneAccess = { shareTeam: true, teamTurnConsent: true }

test('cancelling a Bot run retracts its pending team transfer and rejects a late answer', async t => {
  const ipcMain = new EventEmitter()
  const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain, offerTeamReview })
  const { event, messages } = windowFixture(17)
  const job = await fixture(t)
  const host = new BotTeamHost({
    ...job, preferences: () => ({ mode: 'auto' }), registry: () => job.registry, sender: () => 17,
    authorize: (...args) => requestRoomWorkspaceApproval(event.sender, ...args),
    translate: key => key, stop () {}, purge () {}
  })
  const goal = { id: 'atlas', title: 'Atlas', teamEnabled: true, selectedLocalAgentIds: ['local_cli_codex'], authMode: 'strict' }
  const controller = new AbortController()
  const { teamSession, localTeam } = host.prepare(goal, job.workspace, undefined, controller.signal).openTeam('daily')
  const task = makeTask(1, root, 'codex', ['note.md'])
  teamSession.observe({
    streamId: root, seq: 1, kind: 'subagent_update', callId: 'wave', task: { ...task, phase: 'awaitingApproval', status: 'queued' }
  })
  const pending = localTeam.handle('subagent.prepare', task.taskId, payload(task), new AbortController().signal)
  for (let i = 0; !messages.length && i < 100; i++) await delay(10)
  const [channel, request] = messages[0]
  assert.equal(channel, 'auth:request')
  assert.equal(request.conversationId, 'bot:atlas')
  assert.equal(request.sessionId, 'daily')
  controller.abort()
  ipcMain.emit('auth:response', event, { requestId: request.requestId, approved: true })
  assert.equal((await pending).approved, false)
  assert.deepEqual(messages.at(-1), ['auth:resolved', { requestId: request.requestId, approved: false }])
  assert.equal(ipcMain.listenerCount('auth:response'), 0)
  assert.deepEqual(teamReviewRows(phoneAccess), [])
  assert.deepEqual(await job.invoked(), [])
  host.shutdown()
})

test('desktop and phone race for one consent, revoke the losing action, and never expose ordinary approvals', async () => {
  const ipcMain = new EventEmitter()
  const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain, offerTeamReview })
  for (const step of ['phone', 'deny', 'desktop', 'cancel', 'navigation', 'ordinary', 'oversized']) {
    const { event, messages } = windowFixture(7)
    const controller = new AbortController()
    let mobile = false
    const approval = {
      purpose: step === 'ordinary' ? 'room_workspace' : 'team_package',
      title: 'One transfer', detail: 'Desktop detail',
      ...(step === 'ordinary' ? {} : { phoneReview: step === 'oversized' ? 'x'.repeat(65537) : 'One file', fromPhone: () => { mobile = true } })
    }
    const resolved = requestRoomWorkspaceApproval(event.sender, 'stream', 'chat', approval, controller.signal)
    const request = messages[0][1]
    assert.equal('phoneReview' in request || 'fromPhone' in request, false)
    const rows = teamReviewRows(phoneAccess)
    if (['ordinary', 'oversized'].includes(step)) {
      assert.equal(rows.length, 0)
      controller.abort()
      assert.equal(await resolved, false)
      continue
    }
    for (const legacy of [{}, { shareTeam: true }, { teamTurnConsent: true }, { shareTeam: true, teamTurnConsent: 'true' }]) {
      assert.deepEqual(teamReviewRows(legacy), [])
    }
    const [row] = rows
    assert.equal(row.review, 'One file')
    assert.notEqual(row.id, request.requestId)
    const answer = action => answerTeamReview({ id: row.id, kind: 'team', action })
    assert.equal(answer('steer'), false)
    assert.equal(answerTeamReview({ ...row, action: 'approve', text: 'changed' }), false)
    if (step === 'cancel') controller.abort()
    if (step === 'navigation') event.sender.emit('did-navigate')
    if (step === 'desktop') ipcMain.emit('auth:response', event, { requestId: request.requestId, approved: true })
    assert.equal(answer(step === 'deny' ? 'deny' : 'approve'), step === 'phone' || step === 'deny')
    assert.equal(answer('approve'), false)
    assert.deepEqual(teamReviewRows(phoneAccess), [])
    ipcMain.emit('auth:response', event, { requestId: request.requestId, approved: false })
    assert.equal(await resolved, step === 'desktop' || step === 'phone')
    assert.equal(mobile, step === 'phone' || step === 'deny')
    assert.equal(messages.filter(m => m[0] === 'auth:resolved').length, 1)
    assert.equal(ipcMain.listenerCount('auth:response'), 0)
  }
})

test('a late review can close the only open card but cannot grant a later file or expose a private path to the phone', async t => {
  const ipcMain = new EventEmitter()
  const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain, offerTeamReview })
  const { event, messages } = windowFixture(17)
  const job = await fixture(t, (approval, signal) =>
    requestRoomWorkspaceApproval(event.sender, info.sessionId, info.conversationId, approval, signal))
  const task = { ...makeTask(1, root, 'claude'), prompt: 'Check the file at ' + job.workspace + '/note.md' }
  const pending = job.prepare(task)
  for (let i = 0; i < 100 && !messages.length; i++) await delay(5)
  assert.equal(messages.length, 1)
  assert.ok(messages[0][1].detail.includes(job.workspace))
  assert.deepEqual(teamReviewRows(phoneAccess), [])
  job.host.setAuthMode('review')
  job.send({ ...task, phase: 'reviewApproved' })
  assert.equal((await pending).approved, true)
  assert.equal(messages[1][0], 'auth:resolved')
  assert.equal((await job.prepare(makeTask(2, root, 'codex', ['note.md']))).approved, false)
  assert.equal(messages.length, 2)
  assert.equal(ipcMain.listenerCount('auth:response'), 0)
})

test('a room mode change resolves only the live workspace prompts for that room', async () => {
  const ipcMain = new EventEmitter()
  const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain })
  const { event, messages } = windowFixture(17)
  const pending = new Set()
  const other = new Set()
  const auto = []
  const ask = (id, grants, signal = new AbortController().signal) =>
    requestRoomWorkspaceApproval(event.sender, id, id, { purpose: 'room_workspace', title: id, detail: 'Workspace' },
      signal, grants, () => auto.push(id))
  const cancelled = new AbortController()
  const first = ask('one', pending)
  const second = ask('two', pending)
  const stopped = ask('three', pending, cancelled.signal)
  const rejected = ask('four', pending)
  const unrelated = ask('other', other)
  ipcMain.emit('auth:response', event, { requestId: messages[3][1].requestId, approved: false })
  cancelled.abort()
  assert.equal(pending.size, 2)
  pending.forEach(grant => grant())
  assert.deepEqual(await Promise.all([first, second, stopped, rejected]), [true, true, false, false])
  assert.deepEqual(auto, ['one', 'two'])
  assert.equal(pending.size, 0)
  assert.equal(other.size, 1)
  assert.equal(ipcMain.listenerCount('auth:response'), 1)
  event.sender.emit('did-navigate')
  assert.equal(await unrelated, false)
  assert.equal(other.size, 0)
  assert.equal(messages.filter(([name]) => name === 'auth:resolved').length, 5)
  assert.equal(ipcMain.listenerCount('auth:response'), 0)
})

test('switching to automatic approval resolves the shared card, and reverting to strict never reuses that grant', async t => {
  const ipcMain = new EventEmitter()
  const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain, offerTeamReview })
  const { event, messages } = windowFixture(17)
  const job = await fixture(t, (approval, signal) =>
    requestRoomWorkspaceApproval(event.sender, info.sessionId, info.conversationId, approval, signal))
  const first = makeTask(1, root, 'claude')
  const pending = job.prepare(first)
  for (let i = 0; i < 100 && !messages.length; i++) await delay(5)
  assert.equal(messages.length, 1)
  const [phone] = teamReviewRows(phoneAccess)
  assert.ok(phone)
  job.host.setAuthMode('auto')
  assert.equal((await pending).approved, true)
  assert.equal(messages[1][0], 'auth:resolved')
  assert.equal(messages[1][1].approved, true)
  assert.equal(answerTeamReview({ id: phone.id, kind: 'team', action: 'deny' }), false)
  assert.deepEqual(teamReviewRows(phoneAccess), [])
  assert.equal(ipcMain.listenerCount('auth:response'), 0)
  assert.equal((await job.prepare(makeTask(2, root, 'claude'))).approved, true)
  assert.equal(messages.length, 2)
  job.host.setAuthMode('strict')
  assert.equal((await job.prepare(makeTask(3, root, 'claude'))).approved, false)
  assert.equal(messages.length, 2, 'no second prompt in the same turn')
  assert.equal(job.journal.read(info.conversationId, root, 17).records.filter(r => r.action === 'autoGranted').length, 2)
  assert.deepEqual(await job.invoked(), [])
})

for (const answer of ['approve', 'deny']) {
  test('one phone decision covers parallel workers and later batches: ' + answer, async t => {
    const ipcMain = new EventEmitter()
    const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain, offerTeamReview })
    const { event, messages } = windowFixture(17)
    const job = await fixture(t, (approval, signal) =>
      requestRoomWorkspaceApproval(event.sender, info.sessionId, info.conversationId, approval, signal))
    const tasks = ['claude', 'codex', 'opencode'].map((kind, i) => ({
      ...makeTask(i + 1, root, kind), prompt: 'Check the sample ' + i
    }))
    const pending = tasks.map(task => job.prepare(task))
    for (let i = 0; i < 100 && !messages.length; i++) await delay(5)
    assert.equal(messages.length, 1)
    assert.equal(teamReviewRows(phoneAccess).length, 1)
    job.host.setAuthMode('review')
    for (const task of tasks) job.send({ ...task, phase: 'reviewingApproval' })
    job.send({ ...tasks[0], phase: 'reviewApproved' })
    assert.equal((await pending[0]).approved, true)
    assert.equal(teamReviewRows(phoneAccess).length, 1, 'review approval of one task cannot accept its siblings')
    job.host.setAuthMode('strict')
    job.send({ ...tasks[2], phase: 'reviewApproved' })
    job.host.setAuthMode('review')
    job.send({ ...tasks[0], status: 'running' })
    assert.equal(teamReviewRows(phoneAccess).length, 1, 'unrelated frames must not replay stale review')
    assert.ok(answerTeamReview({ id: teamReviewRows(phoneAccess)[0].id, kind: 'team', action: answer }))
    job.send({ ...tasks[1], phase: 'reviewApproved' })
    const approved = answer === 'approve'
    for (const item of pending.slice(1)) assert.equal((await item).approved, approved)
    job.host.setAuthMode(approved ? 'strict' : 'auto')
    assert.equal((await job.prepare(makeTask(4, root, 'claude', ['note.md']))).approved, approved)
    assert.equal(teamReviewRows(phoneAccess).length, 0)
    assert.equal(messages.length, 2)
    assert.equal(ipcMain.listenerCount('auth:response'), 0)
    const records = job.journal.read(info.conversationId, root, 17).records
    assert.deepEqual(records.filter(r => r.action === 'reviewGranted').map(r => r.owner), [tasks[0].taskId])
    assert.equal(records.filter(r => r.action === (approved ? 'granted' : 'denied')).length, 3)
    assert.ok(records.filter(r => r.action === (approved ? 'granted' : 'denied')).every(r => r.detail.includes('team.fromPhone')))
  })
}

test('a team approval ignores sibling frames and expires on renderer navigation, cancellation or the first valid response', async () => {
  const ipcMain = new EventEmitter()
  const { requestRoomWorkspaceApproval } = await load('room-workspace-approval', { ipcMain })
  const { event, messages } = windowFixture(7)
  const details = { purpose: 'team_package', title: 'One transfer', detail: 'Scope' }
  for (const step of ['reload', 'cancel', 'allow', 'deny']) {
    const controller = new AbortController()
    const result = requestRoomWorkspaceApproval(event.sender, 'stream', 'chat', details, controller.signal)
    const [channel, request] = messages.at(-1)
    assert.equal(channel, 'auth:request')
    const answer = { requestId: request.requestId, approved: true }
    ipcMain.emit('auth:response', windowFixture(8).event, answer)
    ipcMain.emit('auth:response', { ...event, senderFrame: {} }, answer)
    ipcMain.emit('auth:response', event, { ...answer, requestId: 'stale' })
    assert.equal(ipcMain.listenerCount('auth:response'), 1)
    if (step === 'reload') event.sender.emit('did-navigate')
    if (step === 'cancel') controller.abort()
    if (step === 'deny') ipcMain.emit('auth:response', event, { ...answer, approved: false })
    ipcMain.emit('auth:response', event, answer)
    assert.equal(await result, step === 'allow')
    assert.equal(ipcMain.listenerCount('auth:response'), 0)
    assert.equal(event.sender.eventNames().length, 0)
    assert.deepEqual(messages.at(-1), ['auth:resolved', { requestId: answer.requestId, approved: step === 'allow' }])
  }
})
