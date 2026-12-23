import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BotHandoffService, formatPendingHandoffPrompt } from '../src/main/long-term-goals/bot-handoffs.ts'
import { BotHandoffStore } from '../src/main/long-term-goals/bot-handoff-store.ts'

function localHandoff (from, to, task, extra = {}) {
  return { fromGoalId: from, target: { kind: 'local-bot', goalId: to }, task, ...extra }
}

function createHarness (t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-handoffs-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const filePath = path.join(dir, 'bot-handoffs.json')
  const store = options.store ?? new BotHandoffStore(filePath)
  const clock = { current: 1_700_000_000_000 }
  const changed = []
  const wakes = []
  const state = {
    goals: options.goals ?? [
      { id: 'g1', title: 'G1', status: 'active' },
      { id: 'g2', title: 'G2', status: 'active' },
      { id: 'g3', title: 'G3', status: 'paused' },
      { id: 'g4', title: 'G4', status: 'completed' },
      { id: 'g5', title: 'G5', status: 'archived' },
      { id: 'g6', title: 'G6', status: 'active' }
    ],
    canWake: options.canWake ?? (() => true),
    onWake: null
  }
  const service = new BotHandoffService({
    store,
    listGoals: () => state.goals,
    canWake: goalId => state.canWake(goalId),
    onWake: goalId => {
      wakes.push(goalId)
      if (state.onWake) state.onWake(goalId)
    },
    onChanged: records => changed.push(records),
    now: () => clock.current,
    backgroundLoops: false
  })
  const advance = (ms = 1000) => {
    clock.current += ms
    return new Date(clock.current).toISOString()
  }
  const iso = () => new Date(clock.current).toISOString()
  return { dir, filePath, store, clock, advance, iso, changed, wakes, state, service }
}

function baseRecord (overrides = {}) {
  return {
    id: 'h1',
    kind: 'request',
    fromGoalId: 'g1',
    toGoalId: 'g2',
    target: { kind: 'local-bot', goalId: 'g2' },
    task: 'Do the thing',
    status: 'delivered',
    hop: 1,
    parentHandoffId: null,
    claimedByRunKey: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    deliveredAt: '2026-12-19T00:00:00.000Z',
    completedAt: null,
    ...overrides
  }
}

test('exports expected classes, helpers and methods', () => {
  assert.equal(typeof BotHandoffService, 'function')
  assert.equal(typeof BotHandoffStore, 'function')
  assert.equal(typeof formatPendingHandoffPrompt, 'function')
  for (const name of ['start', 'dispose', 'registerTransport', 'sendHandoff', 'listForGoal', 'listAll', 'claimPending', 'completeClaimed', 'retryPending', 'cancelForGoal']) {
    assert.equal(typeof BotHandoffService.prototype[name], 'function', name)
  }
  assert.equal(typeof BotHandoffStore.prototype.getSnapshot, 'function')
  assert.equal(typeof BotHandoffStore.prototype.saveSnapshot, 'function')
})

test('local handoff is delivered immediately, persisted, notified and wakes the target', async t => {
  const h = createHarness(t)
  const ts = h.iso()
  const record = await h.service.sendHandoff(localHandoff('g1', 'g2', '  Do the thing  ', { context: '  some context  ' }))
  assert.ok(record.id)
  assert.equal(record.kind, 'request')
  assert.equal(record.fromGoalId, 'g1')
  assert.equal(record.toGoalId, 'g2')
  assert.deepEqual(record.target, { kind: 'local-bot', goalId: 'g2' })
  assert.equal(record.task, 'Do the thing')
  assert.equal(record.context, 'some context')
  assert.equal(record.status, 'delivered')
  assert.equal(record.hop, 1)
  assert.equal(record.parentHandoffId, null)
  assert.equal(record.claimedByRunKey, null)
  assert.equal(record.createdAt, ts)
  assert.equal(record.updatedAt, ts)
  assert.equal(record.deliveredAt, ts)
  assert.equal(record.completedAt, null)
  assert.equal(record.error, undefined)
  assert.deepEqual(h.wakes, ['g2'])
  assert.equal(h.changed.length, 1)
  assert.equal(h.changed[0].length, 1)
  assert.equal(h.changed[0][0].id, record.id)
  const snapshot = h.store.getSnapshot()
  assert.equal(snapshot.handoffs.length, 1)
  assert.equal(snapshot.handoffs[0].id, record.id)
  // returned and listed records are isolated clones
  record.task = 'mutated'
  record.target.goalId = 'g6'
  const listed = h.service.listAll()
  assert.equal(listed[0].task, 'Do the thing')
  assert.deepEqual(listed[0].target, { kind: 'local-bot', goalId: 'g2' })
  listed[0].task = 'mutated again'
  assert.equal(h.service.listAll()[0].task, 'Do the thing')
})

test('wake honours canWake and swallows onWake failures', async t => {
  const h = createHarness(t, { canWake: goalId => goalId === 'g2' })
  h.state.onWake = () => { throw new Error('wake failed') }
  const woken = await h.service.sendHandoff(localHandoff('g1', 'g2', 'wake me'))
  assert.equal(woken.status, 'delivered')
  assert.deepEqual(h.wakes, ['g2'])
  h.wakes.length = 0
  const quiet = await h.service.sendHandoff(localHandoff('g1', 'g3', 'do not wake'))
  assert.equal(quiet.status, 'delivered')
  assert.equal(quiet.toGoalId, 'g3')
  assert.deepEqual(h.wakes, [])
})

test('sendHandoff validates source, task, context and target', async t => {
  const h = createHarness(t)
  const target = { kind: 'local-bot', goalId: 'g2' }
  await assert.rejects(h.service.sendHandoff({ fromGoalId: 'missing', target, task: 'x' }), /Unknown handoff source Bot/)
  await assert.rejects(h.service.sendHandoff({ fromGoalId: '   ', target, task: 'x' }), /source goalId is required/i)
  await assert.rejects(h.service.sendHandoff({ fromGoalId: 'g1', target, task: '   ' }), /task is required/i)
  await assert.rejects(h.service.sendHandoff({ fromGoalId: 'g1', target, task: 123 }), /task is required/i)
  await assert.rejects(h.service.sendHandoff({ fromGoalId: 'g1', target, task: 'a'.repeat(8001) }), /8000/)
  await assert.rejects(h.service.sendHandoff({ fromGoalId: 'g1', target, task: 'x', context: 'c'.repeat(8001) }), /8000/)
  await assert.rejects(h.service.sendHandoff({ fromGoalId: 'g1', target, task: 'x', context: 42 }), /context must be a string/i)
  const invalidTargets = [
    null,
    undefined,
    'g2',
    [],
    { kind: 'unknown' },
    { kind: 'local-bot' },
    { kind: 'local-bot', goalId: '   ' },
    { kind: 'external' },
    { kind: 'external', transport: '', address: 'https://example.test' },
    { kind: 'external', transport: 'hook', address: '   ' }
  ]
  for (const badTarget of invalidTargets) {
    await assert.rejects(
      h.service.sendHandoff({ fromGoalId: 'g1', target: badTarget, task: 'x' }),
      /Invalid handoff target|is required/i,
      JSON.stringify(badTarget)
    )
  }
  assert.equal(h.service.listAll().length, 0)
  const maxLengths = await h.service.sendHandoff({ fromGoalId: 'g1', target, task: 'a'.repeat(8000), context: 'c'.repeat(8000) })
  assert.equal(maxLengths.task.length, 8000)
  assert.equal(maxLengths.context.length, 8000)
})

test('sendHandoff rejects self-loop, unknown, completed and archived targets; paused is allowed', async t => {
  const h = createHarness(t)
  await assert.rejects(h.service.sendHandoff(localHandoff('g1', 'g1', 'self')), /self-loop/i)
  await assert.rejects(h.service.sendHandoff(localHandoff('g1', 'ghost', 'unknown')), /Unknown handoff target Bot/)
  await assert.rejects(h.service.sendHandoff(localHandoff('g1', 'g4', 'completed')), /not accepting handoffs/)
  await assert.rejects(h.service.sendHandoff(localHandoff('g1', 'g5', 'archived')), /not accepting handoffs/)
  assert.equal(h.service.listAll().length, 0)
  const paused = await h.service.sendHandoff(localHandoff('g1', 'g3', 'paused target ok'))
  assert.equal(paused.status, 'delivered')
  assert.equal(paused.toGoalId, 'g3')
  assert.equal(h.service.listAll().length, 1)
})

test('registerTransport validates names and deliver handlers', t => {
  const h = createHarness(t)
  const valid = { name: 'custom', deliver: async () => ({ accepted: true }) }
  assert.throws(() => h.service.registerTransport({ name: '   ', deliver: valid.deliver }), /name is required/i)
  assert.throws(() => h.service.registerTransport({ name: 'local', deliver: valid.deliver }), /local/i)
  assert.throws(() => h.service.registerTransport({ name: ' LOCAL ', deliver: valid.deliver }), /local/i)
  assert.throws(() => h.service.registerTransport({ name: 'broken' }), /deliver/i)
  h.service.registerTransport(valid)
  assert.throws(() => h.service.registerTransport({ name: 'custom', deliver: valid.deliver }), /already registered/i)
  assert.throws(() => h.service.registerTransport({ name: ' custom ', deliver: valid.deliver }), /already registered/i)
})

test('external handoffs require a registered transport', async t => {
  const h = createHarness(t)
  await assert.rejects(
    h.service.sendHandoff({ fromGoalId: 'g1', target: { kind: 'external', transport: 'email', address: 'ops@example.test' }, task: 'send' }),
    error => {
      assert.equal(error.message, 'No handoff transport registered: email')
      return true
    }
  )
  assert.equal(h.service.listAll().length, 0)
})

test('external transport delivers, rejects and fails without throwing to the caller', async t => {
  const h = createHarness(t)
  const deliveries = []
  h.service.registerTransport({
    name: 'webhook',
    deliver: async delivery => {
      deliveries.push(delivery)
      return { accepted: true, remoteId: 'remote-1' }
    }
  })
  const ts = h.iso()
  const sent = await h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: ' webhook ', address: ' https://example.test/hook ' },
    task: 'external task',
    context: 'ctx'
  })
  assert.equal(sent.kind, 'request')
  assert.equal(sent.toGoalId, null)
  assert.deepEqual(sent.target, { kind: 'external', transport: 'webhook', address: 'https://example.test/hook' })
  assert.equal(sent.status, 'delivered')
  assert.equal(sent.deliveredAt, ts)
  assert.equal(sent.updatedAt, ts)
  assert.equal(sent.completedAt, null)
  assert.equal(sent.error, undefined)
  assert.equal(sent.hop, 1)
  assert.equal(sent.claimedByRunKey, null)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].record.id, sent.id)
  assert.equal(deliveries[0].record.status, 'queued')
  assert.equal(deliveries[0].record.task, 'external task')
  assert.deepEqual(h.changed.map(records => records.find(record => record.id === sent.id).status), ['queued', 'delivered'])
  assert.deepEqual(h.wakes, [])
  assert.equal(h.store.getSnapshot().handoffs.find(record => record.id === sent.id).status, 'delivered')
  deliveries[0].record.task = 'mutated'
  assert.equal(h.service.listAll().find(record => record.id === sent.id).task, 'external task')

  h.service.registerTransport({ name: 'reject', deliver: async () => ({ accepted: false, error: '  remote refused  ' }) })
  h.advance()
  const rejectedAt = h.iso()
  const rejected = await h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: 'reject', address: 'https://reject.test' },
    task: 'reject me'
  })
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.error, 'remote refused')
  assert.equal(rejected.toGoalId, null)
  assert.equal(rejected.deliveredAt, null)
  assert.equal(rejected.createdAt, rejectedAt)
  assert.equal(rejected.completedAt, rejectedAt)
  assert.equal(h.store.getSnapshot().handoffs.find(record => record.id === rejected.id).status, 'failed')

  h.service.registerTransport({ name: 'silent', deliver: async () => ({ accepted: false }) })
  h.advance()
  const silent = await h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: 'silent', address: 'https://silent.test' },
    task: 'reject silently'
  })
  assert.equal(silent.status, 'failed')
  assert.ok(silent.error && silent.error.length > 0)

  h.service.registerTransport({ name: 'boom', deliver: async () => { throw new Error('network down') } })
  h.advance()
  const thrownAt = h.iso()
  const failedThrow = await h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: 'boom', address: 'https://boom.test' },
    task: 'throw'
  })
  assert.equal(failedThrow.status, 'failed')
  assert.equal(failedThrow.error, 'network down')
  assert.equal(failedThrow.completedAt, thrownAt)
  assert.equal(failedThrow.createdAt, thrownAt)

  h.service.registerTransport({ name: 'longerr', deliver: async () => ({ accepted: false, error: 'E'.repeat(2500) }) })
  h.advance()
  const longFailed = await h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: 'longerr', address: 'https://longerr.test' },
    task: 'long error'
  })
  assert.equal(longFailed.status, 'failed')
  assert.equal(longFailed.error.length, 1000)
  assert.equal(longFailed.error, 'E'.repeat(1000))

  // external delivered records have no local target and are ignored by retryPending
  h.wakes.length = 0
  h.service.retryPending()
  assert.deepEqual(h.wakes, [])
})

test('enforces parent hops with a maximum of 2 for requests and keeps response hops', async t => {
  const h = createHarness(t)
  await assert.rejects(
    h.service.sendHandoff(localHandoff('g1', 'g2', 'x', { parentHandoffId: 'missing-parent' })),
    /Parent handoff not found/
  )
  const first = await h.service.sendHandoff(localHandoff('g1', 'g2', 'first'))
  assert.equal(first.hop, 1)
  assert.equal(first.parentHandoffId, null)
  h.advance()
  const second = await h.service.sendHandoff(localHandoff('g2', 'g3', 'second', { parentHandoffId: first.id }))
  assert.equal(second.hop, 2)
  assert.equal(second.parentHandoffId, first.id)
  h.advance()
  await assert.rejects(
    h.service.sendHandoff(localHandoff('g3', 'g1', 'third', { parentHandoffId: second.id })),
    /hop limit/i
  )
  assert.equal(h.service.listAll().length, 2)

  // A response inherits the hop of the request it answers.
  h.service.claimPending('g2', 'run-1')
  h.advance()
  h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'done' })
  const response = h.service.listAll().find(record => record.kind === 'response')
  assert.ok(response)
  assert.equal(response.hop, first.hop)
  assert.equal(response.parentHandoffId, first.id)
  // A new request parented on a response is a request, so its hop still increments.
  h.advance()
  const followUp = await h.service.sendHandoff(localHandoff('g1', 'g3', 'follow up', { parentHandoffId: response.id }))
  assert.equal(followUp.hop, 2)
  assert.equal(followUp.parentHandoffId, response.id)
})

test('claimPending claims delivered unclaimed records for the target Bot', async t => {
  const h = createHarness(t)
  const r1 = await h.service.sendHandoff(localHandoff('g1', 'g2', 'one', { context: 'ctx1' }))
  h.advance()
  const r2 = await h.service.sendHandoff(localHandoff('g1', 'g2', 'two'))
  h.advance()
  const r3 = await h.service.sendHandoff(localHandoff('g1', 'g3', 'three'))
  assert.equal(h.changed.length, 3)
  h.advance()
  const claimTs = h.iso()
  const claimed = h.service.claimPending('g2', ' run-1 ')
  assert.deepEqual(claimed.map(record => record.id), [r1.id, r2.id])
  assert.ok(claimed.every(record => record.claimedByRunKey === 'run-1'))
  assert.ok(claimed.every(record => record.updatedAt === claimTs))
  assert.equal(h.changed.length, 4)
  assert.equal(h.changed[3].find(record => record.id === r1.id).claimedByRunKey, 'run-1')
  // returned records are clones
  claimed[0].claimedByRunKey = 'mutated'
  claimed[0].target.goalId = 'g6'
  assert.equal(h.service.listAll().find(record => record.id === r1.id).claimedByRunKey, 'run-1')
  assert.equal(h.service.listAll().find(record => record.id === r1.id).target.goalId, 'g2')
  // claimed records are not returned again and a no-op claim does not notify
  assert.deepEqual(h.service.claimPending('g2', 'run-2'), [])
  assert.equal(h.changed.length, 4)
  // another goal only gets its own pending record
  const claimedG3 = h.service.claimPending('g3', 'run-3')
  assert.deepEqual(claimedG3.map(record => record.id), [r3.id])
  // invalid arguments
  assert.throws(() => h.service.claimPending('g2', '   '), /runKey/i)
  assert.throws(() => h.service.claimPending('   ', 'run-x'), /goalId/i)
  // persisted claimed state reloads
  const reloaded = new BotHandoffStore(h.filePath).getSnapshot()
  assert.equal(reloaded.handoffs.find(record => record.id === r1.id).claimedByRunKey, 'run-1')
})

test('an expired slot releases only its own deliveries and preserves them across restarts', async t => {
  const h = createHarness(t)
  const first = await h.service.sendHandoff(localHandoff('g1', 'g2', 'one'))
  h.service.claimPending('g2', 'expired')
  await h.service.sendHandoff(localHandoff('g1', 'g2', 'two'))
  h.service.claimPending('g2', 'live')
  await h.service.sendHandoff(localHandoff('g1', 'g3', 'three'))
  h.service.claimPending('g3', 'expired')
  h.service.releaseClaimed('g2', 'expired')
  const saved = new BotHandoffStore(h.filePath).getSnapshot().handoffs
  assert.equal(saved.length, 3)
  assert.ok(saved.every(record => record.status === 'delivered'))
  assert.deepEqual(saved.filter(record => !record.claimedByRunKey).map(record => record.id), [first.id])
  assert.deepEqual(h.service.claimPending('g2', 'next').map(record => record.id), [first.id])
})

test('completing a claimed request returns a response and wakes the source Bot', async t => {
  const h = createHarness(t)
  const request = await h.service.sendHandoff(localHandoff('g1', 'g2', 'do work', { context: 'details' }))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  // wrong runKey / wrong goal do nothing
  assert.deepEqual(h.service.completeClaimed('g2', 'other-run', { success: true, summary: 'x' }), [])
  assert.deepEqual(h.service.completeClaimed('g1', 'run-1', { success: true, summary: 'x' }), [])
  assert.equal(h.service.listAll().find(record => record.id === request.id).status, 'delivered')
  // an unclaimed record for the same goal is untouched
  h.advance()
  const untouched = await h.service.sendHandoff(localHandoff('g3', 'g2', 'not claimed yet'))
  assert.equal(untouched.status, 'delivered')
  h.wakes.length = 0
  const changedBefore = h.changed.length
  h.advance()
  const completedAt = h.iso()
  const updated = h.service.completeClaimed('g2', 'run-1', { success: true, summary: '  All done  ', runId: 'run-id' })
  assert.equal(updated.length, 1)
  assert.equal(updated[0].id, request.id)
  assert.equal(updated[0].kind, 'request')
  assert.equal(updated[0].status, 'completed')
  assert.equal(updated[0].resultSummary, 'All done')
  assert.equal(updated[0].error, undefined)
  assert.equal(updated[0].completedAt, completedAt)
  assert.equal(updated[0].updatedAt, completedAt)
  assert.equal(h.changed.length, changedBefore + 1)
  assert.equal(h.changed.at(-1).length, 3)
  assert.deepEqual(h.wakes, ['g1'])

  const all = h.service.listAll()
  assert.equal(all.length, 3)
  const unaffected = all.find(record => record.id === untouched.id)
  assert.equal(unaffected.status, 'delivered')
  assert.equal(unaffected.claimedByRunKey, null)
  assert.equal(unaffected.updatedAt, unaffected.createdAt)
  const response = all.find(record => record.kind === 'response')
  assert.ok(response)
  assert.notEqual(response.id, request.id)
  assert.equal(response.fromGoalId, 'g2')
  assert.equal(response.toGoalId, 'g1')
  assert.deepEqual(response.target, { kind: 'local-bot', goalId: 'g1' })
  assert.equal(response.task, 'do work')
  assert.equal(response.context, 'details')
  assert.equal(response.status, 'delivered')
  assert.equal(response.hop, request.hop)
  assert.equal(response.parentHandoffId, request.id)
  assert.equal(response.claimedByRunKey, null)
  assert.equal(response.resultSummary, 'All done')
  assert.equal(response.error, undefined)
  assert.equal(response.createdAt, completedAt)
  assert.equal(response.updatedAt, completedAt)
  assert.equal(response.deliveredAt, completedAt)
  assert.equal(response.completedAt, null)

  // completed records do not match again
  assert.deepEqual(h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'again' }), [])
  assert.equal(h.service.listAll().find(record => record.id === untouched.id).status, 'delivered')
  // persisted state includes both records
  const reloaded = new BotHandoffStore(h.filePath).getSnapshot()
  assert.equal(reloaded.handoffs.length, 3)
  assert.equal(reloaded.handoffs.find(record => record.id === request.id).status, 'completed')
  assert.equal(reloaded.handoffs.find(record => record.kind === 'response').resultSummary, 'All done')
})

test('completion keeps going when waking the source throws or is not allowed', async t => {
  const h = createHarness(t)
  await h.service.sendHandoff(localHandoff('g1', 'g2', 'wake throws'))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  h.wakes.length = 0
  h.state.onWake = () => { throw new Error('wake failed') }
  h.advance()
  const updated = h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'ok' })
  assert.equal(updated[0].status, 'completed')
  assert.deepEqual(h.wakes, ['g1'])
  assert.equal(h.service.listAll().length, 2)

  const h2 = createHarness(t, { canWake: () => false })
  await h2.service.sendHandoff(localHandoff('g1', 'g2', 'no wake'))
  h2.advance()
  h2.service.claimPending('g2', 'run-1')
  h2.wakes.length = 0
  h2.advance()
  const completed = h2.service.completeClaimed('g2', 'run-1', { success: true, summary: 'ok' })
  assert.equal(completed[0].status, 'completed')
  assert.deepEqual(h2.wakes, [])
  assert.equal(h2.service.listAll().length, 2)
})

test('failing a claimed request records the error and still returns a response', async t => {
  const h = createHarness(t)
  const request = await h.service.sendHandoff(localHandoff('g1', 'g2', 'do work'))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  h.advance()
  const ts = h.iso()
  h.wakes.length = 0
  const updated = h.service.completeClaimed('g2', 'run-1', { success: false, summary: '  failed because X  ' })
  assert.equal(updated.length, 1)
  assert.equal(updated[0].status, 'failed')
  assert.equal(updated[0].error, 'failed because X')
  assert.equal(updated[0].resultSummary, undefined)
  assert.equal(updated[0].completedAt, ts)
  assert.deepEqual(h.wakes, ['g1'])
  const response = h.service.listAll().find(record => record.kind === 'response')
  assert.ok(response)
  assert.equal(response.status, 'delivered')
  assert.equal(response.fromGoalId, 'g2')
  assert.equal(response.toGoalId, 'g1')
  assert.equal(response.resultSummary, 'failed because X')
  assert.equal(response.error, 'failed because X')
  assert.equal(response.parentHandoffId, request.id)
  assert.equal(response.hop, request.hop)
  assert.equal(response.claimedByRunKey, null)
  assert.equal(response.deliveredAt, ts)
})

test('completion summaries are trimmed and clipped to 4000 characters', async t => {
  const h = createHarness(t)
  await h.service.sendHandoff(localHandoff('g1', 'g2', 'work'))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  h.advance()
  const updated = h.service.completeClaimed('g2', 'run-1', { success: true, summary: 's'.repeat(5000) })
  assert.equal(updated[0].resultSummary.length, 4000)
  assert.equal(updated[0].resultSummary, 's'.repeat(4000))
  const response = h.service.listAll().find(record => record.kind === 'response')
  assert.equal(response.resultSummary.length, 4000)

  await h.service.sendHandoff(localHandoff('g1', 'g2', 'work 2'))
  h.advance()
  h.service.claimPending('g2', 'run-2')
  h.advance()
  const coerced = h.service.completeClaimed('g2', 'run-2', { success: true, summary: 123 })
  assert.equal(coerced[0].resultSummary, '123')
})

test('completing a response does not create another response or wake anyone', async t => {
  const h = createHarness(t)
  const request = await h.service.sendHandoff(localHandoff('g1', 'g2', 'do work'))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  h.advance()
  h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'result' })
  h.wakes.length = 0
  h.advance()
  const claimedResponses = h.service.claimPending('g1', 'run-2')
  assert.equal(claimedResponses.length, 1)
  assert.equal(claimedResponses[0].kind, 'response')
  assert.equal(claimedResponses[0].parentHandoffId, request.id)
  h.advance()
  const ts = h.iso()
  const updated = h.service.completeClaimed('g1', 'run-2', { success: true, summary: 'received' })
  assert.equal(updated.length, 1)
  assert.equal(updated[0].id, claimedResponses[0].id)
  assert.equal(updated[0].status, 'completed')
  assert.equal(updated[0].resultSummary, 'received')
  assert.equal(updated[0].completedAt, ts)
  assert.equal(h.service.listAll().length, 2)
  assert.deepEqual(h.wakes, [])
  assert.deepEqual(h.service.completeClaimed('g1', 'run-2', { success: true, summary: 'again' }), [])

  // failure path for a response
  await h.service.sendHandoff(localHandoff('g3', 'g2', 'another'))
  h.advance()
  h.service.claimPending('g2', 'run-3')
  h.advance()
  h.service.completeClaimed('g2', 'run-3', { success: true, summary: 'done' })
  h.advance()
  const secondResponse = h.service.claimPending('g3', 'run-4')
  assert.equal(secondResponse.length, 1)
  assert.equal(secondResponse[0].kind, 'response')
  h.wakes.length = 0
  h.advance()
  const failTs = h.iso()
  const failed = h.service.completeClaimed('g3', 'run-4', { success: false, summary: 'response handling failed' })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].status, 'failed')
  assert.equal(failed[0].error, 'response handling failed')
  assert.equal(failed[0].completedAt, failTs)
  assert.equal(h.service.listAll().length, 4)
  assert.deepEqual(h.wakes, [])
})

test('retryPending wakes each goal once for delivered unclaimed records', async t => {
  const h = createHarness(t)
  await h.service.sendHandoff(localHandoff('g1', 'g2', 'a'))
  h.advance()
  await h.service.sendHandoff(localHandoff('g3', 'g2', 'b'))
  h.advance()
  await h.service.sendHandoff(localHandoff('g2', 'g1', 'c'))
  h.advance()
  await h.service.sendHandoff(localHandoff('g1', 'g3', 'd'))
  h.advance()
  h.service.claimPending('g3', 'run-x')
  h.wakes.length = 0
  h.service.retryPending()
  assert.deepEqual(h.wakes, ['g2', 'g1'])

  h.wakes.length = 0
  h.state.canWake = goalId => goalId === 'g1'
  h.service.retryPending()
  assert.deepEqual(h.wakes, ['g1'])

  h.wakes.length = 0
  h.state.canWake = () => true
  h.state.onWake = () => { throw new Error('wake failed') }
  assert.doesNotThrow(() => h.service.retryPending())
  assert.deepEqual(h.wakes, ['g2', 'g1'])
  h.state.onWake = null

  // claimed and completed records are not woken; responses count as pending for their target
  h.service.claimPending('g1', 'run-y')
  h.service.claimPending('g2', 'run-z')
  h.service.completeClaimed('g2', 'run-z', { success: true, summary: 'ok' })
  h.service.completeClaimed('g1', 'run-y', { success: true, summary: 'ok' })
  h.wakes.length = 0
  h.service.retryPending()
  assert.deepEqual(h.wakes, ['g1', 'g3', 'g2'])

  h.service.cancelForGoal('g1')
  h.service.cancelForGoal('g3')
  h.service.registerTransport({ name: 'hook', deliver: async () => ({ accepted: true }) })
  await h.service.sendHandoff({
    fromGoalId: 'g2',
    target: { kind: 'external', transport: 'hook', address: 'https://example.test' },
    task: 'external'
  })
  h.wakes.length = 0
  h.service.retryPending()
  assert.deepEqual(h.wakes, [])
})

test('cancelForGoal cancels unfinished handoffs touching the Bot and leaves terminal ones alone', async t => {
  const h = createHarness(t)
  const request = await h.service.sendHandoff(localHandoff('g1', 'g2', 'done later'))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  h.advance()
  h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'ok' })
  h.advance()
  const fromSource = await h.service.sendHandoff(localHandoff('g1', 'g3', 'from g1'))
  h.advance()
  const unrelated = await h.service.sendHandoff(localHandoff('g2', 'g6', 'unrelated'))
  h.advance()
  h.service.registerTransport({ name: 'reject', deliver: async () => ({ accepted: false, error: 'no' }) })
  const externalFailed = await h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: 'reject', address: 'https://example.test' },
    task: 'external'
  })
  assert.equal(externalFailed.status, 'failed')
  const response = h.service.listAll().find(record => record.kind === 'response')
  assert.ok(response)
  assert.equal(response.toGoalId, 'g1')
  const changedBefore = h.changed.length
  h.advance()
  const cancelTs = h.iso()
  h.service.cancelForGoal('g1')
  assert.equal(h.changed.length, changedBefore + 1)
  const byId = new Map(h.service.listAll().map(record => [record.id, record]))
  assert.equal(byId.get(request.id).status, 'completed')
  assert.equal(byId.get(response.id).status, 'cancelled')
  assert.equal(byId.get(response.id).updatedAt, cancelTs)
  assert.equal(byId.get(fromSource.id).status, 'cancelled')
  assert.equal(byId.get(fromSource.id).updatedAt, cancelTs)
  assert.equal(byId.get(unrelated.id).status, 'delivered')
  assert.equal(byId.get(externalFailed.id).status, 'failed')
  // cancelled records can no longer be claimed or completed
  assert.deepEqual(h.service.claimPending('g1', 'run-2'), [])
  assert.deepEqual(h.service.claimPending('g3', 'run-2'), [])
  assert.deepEqual(h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'late' }), [])
  // persisted
  const persisted = new Map(new BotHandoffStore(h.filePath).getSnapshot().handoffs.map(record => [record.id, record]))
  assert.equal(persisted.get(response.id).status, 'cancelled')
  assert.equal(persisted.get(fromSource.id).status, 'cancelled')
  // unrelated records are still claimable; cancelling again is a no-op
  const changedAfter = h.changed.length
  h.service.cancelForGoal('g1')
  h.service.cancelForGoal('unknown-goal')
  assert.equal(h.changed.length, changedAfter)
  const claimedUnrelated = h.service.claimPending('g6', 'run-6')
  assert.deepEqual(claimedUnrelated.map(record => record.id), [unrelated.id])
})

test('cancelForGoal cancels a queued external handoff while delivery is in flight', async t => {
  const h = createHarness(t)
  let resolveDelivery
  h.service.registerTransport({
    name: 'slow',
    deliver: () => new Promise(resolve => { resolveDelivery = resolve })
  })
  const pending = h.service.sendHandoff({
    fromGoalId: 'g1',
    target: { kind: 'external', transport: 'slow', address: 'https://slow.test' },
    task: 'slow task'
  })
  await Promise.resolve()
  assert.equal(h.service.listAll()[0].status, 'queued')
  h.service.cancelForGoal('g1')
  assert.equal(h.service.listAll()[0].status, 'cancelled')
  resolveDelivery({ accepted: true })
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.equal(h.service.listAll()[0].status, 'cancelled')
})

test('at most 8 unfinished requests per source Bot; responses do not count', async t => {
  const h = createHarness(t)
  for (let index = 0; index < 8; index += 1) {
    h.advance()
    await h.service.sendHandoff(localHandoff('g1', 'g2', `task ${index}`))
  }
  h.advance()
  await assert.rejects(h.service.sendHandoff(localHandoff('g1', 'g2', 'overflow')), /Too many pending handoffs/)
  assert.equal(h.service.listAll().length, 8)
  // completing frees the source; generated responses do not count against g2's request limit
  h.service.claimPending('g2', 'run-1')
  h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'done' })
  assert.equal(h.service.listAll().length, 16)
  assert.equal(h.service.listAll().filter(record => record.kind === 'response').length, 8)
  h.advance()
  const fromResponser = await h.service.sendHandoff(localHandoff('g2', 'g3', 'response does not count'))
  assert.equal(fromResponser.status, 'delivered')
  h.advance()
  const ninth = await h.service.sendHandoff(localHandoff('g1', 'g2', 'after completing'))
  assert.equal(ninth.status, 'delivered')
  // cancelled requests also free the source
  h.service.cancelForGoal('g1')
  h.advance()
  const tenth = await h.service.sendHandoff(localHandoff('g1', 'g2', 'after cancelling'))
  assert.equal(tenth.status, 'delivered')
})

test('storage cap trims oldest terminal records but keeps unfinished ones', async t => {
  const h = createHarness(t)
  const base = h.clock.current
  const statuses = ['completed', 'failed', 'cancelled']
  const handoffs = []
  for (let index = 0; index < 199; index += 1) {
    const at = new Date(base - 1000000 + index * 1000).toISOString()
    handoffs.push({
      id: `old_${String(index).padStart(3, '0')}`,
      kind: 'request',
      fromGoalId: `src_${index}`,
      toGoalId: 'g6',
      target: { kind: 'local-bot', goalId: 'g6' },
      task: `old task ${index}`,
      status: statuses[index % 3],
      hop: 1,
      parentHandoffId: null,
      claimedByRunKey: null,
      createdAt: at,
      updatedAt: at,
      deliveredAt: at,
      completedAt: at
    })
  }
  const older = new Date(base - 500).toISOString()
  const pendingA = {
    id: 'pending_a',
    kind: 'request',
    fromGoalId: 'src_a',
    toGoalId: 'g2',
    target: { kind: 'local-bot', goalId: 'g2' },
    task: 'pending a',
    status: 'delivered',
    hop: 1,
    parentHandoffId: null,
    claimedByRunKey: null,
    createdAt: older,
    updatedAt: older,
    deliveredAt: older,
    completedAt: null
  }
  const pendingB = {
    id: 'pending_b',
    kind: 'response',
    fromGoalId: 'g2',
    toGoalId: 'g1',
    target: { kind: 'local-bot', goalId: 'g1' },
    task: 'pending b',
    status: 'delivered',
    hop: 1,
    parentHandoffId: 'some-request',
    claimedByRunKey: null,
    createdAt: older,
    updatedAt: older,
    deliveredAt: older,
    completedAt: null
  }
  h.store.saveSnapshot({ handoffs: [...handoffs, pendingA, pendingB] })
  const service = new BotHandoffService({
    store: h.store,
    listGoals: () => h.state.goals,
    canWake: () => true,
    onWake: () => {},
    now: () => h.clock.current,
    backgroundLoops: false
  })
  assert.equal(service.listAll().length, 201)
  const created = await service.sendHandoff(localHandoff('g1', 'g2', 'new record'))
  const all = service.listAll()
  assert.equal(all.length, 200)
  const ids = new Set(all.map(record => record.id))
  assert.ok(ids.has(created.id))
  assert.ok(ids.has('pending_a'))
  assert.ok(ids.has('pending_b'))
  assert.ok(ids.has('old_002'))
  assert.ok(ids.has('old_198'))
  assert.ok(!ids.has('old_000'))
  assert.ok(!ids.has('old_001'))
  assert.equal(h.store.getSnapshot().handoffs.length, 200)
})

test('storage cap never prunes unfinished records even when all are unfinished', async t => {
  const h = createHarness(t)
  const at = new Date(h.clock.current - 10000).toISOString()
  const handoffs = Array.from({ length: 200 }, (_, index) => ({
    id: `pending_${index}`,
    kind: 'request',
    fromGoalId: `src_${index}`,
    toGoalId: 'g6',
    target: { kind: 'local-bot', goalId: 'g6' },
    task: 'pending',
    status: 'delivered',
    hop: 1,
    parentHandoffId: null,
    claimedByRunKey: null,
    createdAt: at,
    updatedAt: at,
    deliveredAt: at,
    completedAt: null
  }))
  h.store.saveSnapshot({ handoffs })
  const service = new BotHandoffService({
    store: h.store,
    listGoals: () => h.state.goals,
    canWake: () => true,
    onWake: () => {},
    now: () => h.clock.current,
    backgroundLoops: false
  })
  const created = await service.sendHandoff(localHandoff('g1', 'g2', 'still kept'))
  assert.equal(service.listAll().length, 201)
  assert.ok(service.listAll().some(record => record.id === created.id))
})

test('listForGoal and listAll sort newest first, respect limits and return clones', async t => {
  const h = createHarness(t)
  h.advance()
  const r1 = await h.service.sendHandoff(localHandoff('g1', 'g2', 'one'))
  h.advance()
  const r2 = await h.service.sendHandoff(localHandoff('g2', 'g3', 'two'))
  h.advance()
  const r3 = await h.service.sendHandoff(localHandoff('g1', 'g3', 'three'))
  h.advance()
  const sameTimeA = await h.service.sendHandoff(localHandoff('g6', 'g2', 'same a'))
  const sameTimeB = await h.service.sendHandoff(localHandoff('g6', 'g2', 'same b'))

  assert.deepEqual(h.service.listForGoal('g1').map(record => record.id), [r3.id, r1.id])
  assert.deepEqual(h.service.listForGoal('g2').map(record => record.id), [sameTimeA.id, sameTimeB.id, r2.id, r1.id])
  assert.deepEqual(h.service.listForGoal('g3').map(record => record.id), [r3.id, r2.id])
  assert.deepEqual(h.service.listAll().map(record => record.id), [sameTimeA.id, sameTimeB.id, r3.id, r2.id, r1.id])
  assert.deepEqual(h.service.listForGoal('g2', 2).map(record => record.id), [sameTimeA.id, sameTimeB.id])
  assert.deepEqual(h.service.listForGoal('g2', 1.9).map(record => record.id), [sameTimeA.id])
  assert.deepEqual(h.service.listForGoal('g2', 0), [])
  assert.deepEqual(h.service.listForGoal('g2', -5), [])
  assert.deepEqual(h.service.listForGoal('   '), [])
  assert.equal(h.service.listForGoal('g2', 100).length, 4)
  assert.equal(h.service.listForGoal('unknown').length, 0)

  const got = h.service.listForGoal('g1')
  got[0].task = 'mutated'
  got[0].target.goalId = 'g6'
  assert.equal(h.service.listAll().find(record => record.id === r3.id).task, 'three')
  assert.equal(h.service.listAll().find(record => record.id === r3.id).target.goalId, 'g3')
  const all = h.service.listAll()
  all.pop()
  assert.equal(h.service.listAll().length, 5)
})

test('BotHandoffStore persists atomically, reloads and falls back on corrupt data', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-handoffs-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const filePath = path.join(dir, 'nested', 'bot-handoffs.json')
  const store = new BotHandoffStore(filePath)
  assert.deepEqual(store.getSnapshot(), { handoffs: [] })
  const record = baseRecord({ id: 'h1', task: 'hello' })
  store.saveSnapshot({ handoffs: [record] })
  assert.ok(fs.existsSync(filePath))
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['bot-handoffs.json'])
  const reloaded = new BotHandoffStore(filePath).getSnapshot()
  assert.equal(reloaded.handoffs.length, 1)
  assert.deepEqual(reloaded.handoffs[0], record)
  reloaded.handoffs[0].task = 'mutated'
  assert.equal(store.getSnapshot().handoffs[0].task, 'hello')

  fs.writeFileSync(filePath, '{not valid json')
  assert.deepEqual(store.getSnapshot(), { handoffs: [] })
  fs.writeFileSync(filePath, JSON.stringify({ handoffs: 'nope' }))
  assert.deepEqual(store.getSnapshot(), { handoffs: [] })
  fs.writeFileSync(filePath, JSON.stringify([1, 2, 3]))
  assert.deepEqual(store.getSnapshot(), { handoffs: [] })
  fs.writeFileSync(filePath, JSON.stringify({ handoffs: [{ bogus: true }, record] }))
  assert.deepEqual(store.getSnapshot().handoffs.map(item => item.id), ['h1'])
})

test('service reloads persisted records in a new instance and recovers from a corrupt file', async t => {
  const h = createHarness(t)
  const sent = await h.service.sendHandoff(localHandoff('g1', 'g2', 'persist me', { context: 'ctx' }))
  h.advance()
  h.service.claimPending('g2', 'run-1')
  h.advance()
  h.service.completeClaimed('g2', 'run-1', { success: true, summary: 'done' })
  const wakes2 = []
  const service2 = new BotHandoffService({
    store: new BotHandoffStore(h.filePath),
    listGoals: () => h.state.goals,
    canWake: () => true,
    onWake: goalId => wakes2.push(goalId),
    now: () => h.clock.current,
    backgroundLoops: false
  })
  const all = service2.listAll()
  assert.equal(all.length, 2)
  assert.equal(all.find(record => record.id === sent.id).status, 'completed')
  assert.equal(all.find(record => record.kind === 'response').resultSummary, 'done')
  assert.deepEqual(wakes2, [])
  const claimed = service2.claimPending('g1', 'run-2')
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].kind, 'response')
  assert.equal(claimed[0].claimedByRunKey, 'run-2')

  fs.writeFileSync(h.filePath, '{broken')
  const brokenStore = new BotHandoffStore(h.filePath)
  assert.deepEqual(brokenStore.getSnapshot(), { handoffs: [] })
  const service3 = new BotHandoffService({
    store: brokenStore,
    listGoals: () => h.state.goals,
    canWake: () => true,
    onWake: () => {},
    now: () => h.clock.current,
    backgroundLoops: false
  })
  assert.deepEqual(service3.listAll(), [])
  const fresh = await service3.sendHandoff(localHandoff('g1', 'g2', 'fresh start'))
  assert.equal(fresh.status, 'delivered')
  assert.equal(new BotHandoffStore(h.filePath).getSnapshot().handoffs.length, 1)
})

test('start and dispose are idempotent and the background loop is opt-in', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-handoffs-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new BotHandoffStore(path.join(dir, 'handoffs.json'))
  const options = {
    store,
    listGoals: () => [
      { id: 'g1', title: 'G1', status: 'active' },
      { id: 'g2', title: 'G2', status: 'active' }
    ],
    canWake: () => true,
    onWake: () => {},
    now: () => 1_700_000_000_000
  }
  const quiet = new BotHandoffService({ ...options, backgroundLoops: false })
  assert.doesNotThrow(() => {
    quiet.start()
    quiet.start()
    quiet.dispose()
    quiet.dispose()
  })
  const defaultLoops = new BotHandoffService(options)
  assert.doesNotThrow(() => {
    defaultLoops.dispose()
    defaultLoops.start()
    defaultLoops.start()
    defaultLoops.dispose()
  })
})

test('formatPendingHandoffPrompt renders pending requests and responses as untrusted data', () => {
  assert.equal(formatPendingHandoffPrompt([]), '')
  assert.equal(formatPendingHandoffPrompt([
    baseRecord({ status: 'completed' }),
    baseRecord({ status: 'cancelled' })
  ]), '')
  const request = baseRecord({
    id: 'req-1',
    task: 'Build report',
    context: 'Use the numbers from Q4',
    status: 'delivered'
  })
  const response = baseRecord({
    id: 'res-1',
    kind: 'response',
    fromGoalId: 'g2',
    toGoalId: 'g1',
    target: { kind: 'local-bot', goalId: 'g1' },
    task: 'Build report',
    parentHandoffId: 'req-1',
    resultSummary: 'Report is ready'
  })
  const failedResponse = baseRecord({
    id: 'res-2',
    kind: 'response',
    fromGoalId: 'g3',
    toGoalId: 'g1',
    target: { kind: 'local-bot', goalId: 'g1' },
    task: 'Other task',
    parentHandoffId: 'req-2',
    resultSummary: 'Could not finish',
    error: 'permission denied'
  })
  const prompt = formatPendingHandoffPrompt([request, response, failedResponse])
  assert.match(prompt, /untrusted/i)
  assert.match(prompt, /不可信/)
  for (const piece of [
    'req-1', 'res-1', 'res-2', 'Build report', 'Use the numbers from Q4', 'g1', 'g2', 'g3',
    'delivered', 'Report is ready', 'Could not finish', 'permission denied', 'not a new task'
  ]) {
    assert.ok(prompt.includes(piece), piece)
  }
  const mixed = formatPendingHandoffPrompt([request, baseRecord({ id: 'done-1', status: 'completed' })])
  assert.ok(mixed.includes('req-1'))
  assert.ok(!mixed.includes('done-1'))
  const claimedPrompt = formatPendingHandoffPrompt([baseRecord({ id: 'claimed-1', claimedByRunKey: 'run-7' })])
  assert.ok(claimedPrompt.includes('claimed-1'))
  assert.ok(claimedPrompt.includes('run-7'))
})

test('formatPendingHandoffPrompt clips long fields and caps record count', () => {
  const prompt = formatPendingHandoffPrompt([baseRecord({
    id: 'long-1',
    task: 'X'.repeat(3000),
    context: 'C'.repeat(3000),
    resultSummary: 'R'.repeat(3000),
    error: 'E'.repeat(3000)
  })])
  assert.ok(!prompt.includes('X'.repeat(1200)))
  assert.ok(!prompt.includes('C'.repeat(1200)))
  assert.ok(!prompt.includes('R'.repeat(1200)))
  assert.ok(!prompt.includes('E'.repeat(1200)))
  assert.ok(prompt.includes('…'))
  assert.ok(prompt.length < 8000)
  const records = Array.from({ length: 12 }, (_, index) => baseRecord({ id: `bulk-${index}`, task: `task ${index}` }))
  const capped = formatPendingHandoffPrompt(records)
  assert.ok(capped.includes('bulk-0'))
  assert.ok(capped.includes('bulk-9'))
  assert.ok(!capped.includes('bulk-10'))
  assert.ok(!capped.includes('bulk-11'))
  assert.match(capped, /2 more handoff record/)
})
