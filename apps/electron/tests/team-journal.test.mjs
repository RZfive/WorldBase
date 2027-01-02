import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, reactive, shallowRef, nextTick } from 'vue'
import './register-ts-hooks.mjs'
import { fixture, info, makeTask, options, reviewed, root, taskId } from './team-fixture.mjs'
import { TeamJournal, publicText, sensitiveMaterialLine } from '../src/main/teams/journal.ts'
import { runOptions, teamTurn, teamCounts, avatarState, quietWorker, attemptsAt, createTeamProjection, currentAssignments, tasksForRun, reduceTask } from '../src/shared/team.ts'
import { appendSubagentDraft, applySubagentUpdate } from '../src/renderer/components/chat/subagent-progress.ts'
import { bindTeamSessions, useTeamPage } from '../src/renderer/components/workspace/team-archive.ts'
import { teamWorkspaceWidth, workspaceWidths } from '../src/renderer/components/workspace/workspace-width.ts'
import { normalizeSubagentOptions } from '../src/shared/subagents.ts'
import { subagentIdentities } from '../src/renderer/components/subagents/identity.ts'
import { matchingGroups, matrixRows, teamPages } from '../src/renderer/components/workspace/team-window.ts'
import { teamLink, connectionHistory, groupMembers, progressStripes } from '../src/renderer/components/workspace/team-connections.ts'
import { botBlueprint, comparisonPair, delivered } from '../src/renderer/components/workspace/team-deliveries.ts'
import { publicEvents, timelineLanes, isIssue, isDecision, eventSignal } from '../src/renderer/components/workspace/team-timeline.ts'
import { materialIssue, workerActivity } from '../src/renderer/components/subagents/activity.ts'
import { useTeamView } from '../src/renderer/components/workspace/team-view.ts'

test('a fresh team has room for legible links, respecting host bounds and manual splits', () => {
  assert.equal(teamWorkspaceWidth(480, true, false), 732)
  assert.equal(teamWorkspaceWidth(480, false, false), 480)
  assert.equal(teamWorkspaceWidth(480, true, true), 480)
  assert.equal(teamWorkspaceWidth(613, true, false), 613)
  assert.equal(workspaceWidths(teamWorkspaceWidth(480, true, false), 810).width, 450)
})

test('two-result comparison uses the exact attempt; Bot seed is a public outline only', () => {
  const group = { ...makeTask(1), status: 'completed', result: 'not-forwarded', activity: [] }
  const other = { ...makeTask(2), status: 'completed', result: 'another result', activity: [] }
  const child = { ...makeTask(3, group.taskId), description: 'private-child', status: 'failed', error: 'error', activity: [] }
  const retry = { ...child, taskId: taskId(4, group.taskId), assignment: { ...child.assignment, attempt: 2 } }
  assert.deepEqual(comparisonPair([child, group, other]), [group.taskId, other.taskId])
  assert.deepEqual(comparisonPair([group, child, other, retry]), [child.taskId, retry.taskId])
  assert.equal(delivered(group), true)
  assert.equal(delivered({ ...retry, status: 'running' }), false)
  const blueprint = botBlueprint('Goal', [group, child, other, retry], label => label)
  assert.match(blueprint, /Goal\n1. Inspect 1/)
  assert.match(blueprint, /team.criteria · Before and after/)
  assert.doesNotMatch(blueprint, /Check the text|not-forwarded|another result|:subagent:|private-child/)
})

test('inbox keeps old issues across projects, marks only seen cursors and never includes reports or bindings', async t => {
  const { journal, send, session } = await fixture(t)
  const first = { ...makeTask(), phase: 'awaitingApproval' }
  send(first)
  const [pending] = journal.inbox()
  assert.equal(pending.pending, true)
  assert.equal(pending.project, 'project')
  assert.equal(journal.acknowledge(pending), false)
  session.finish('partial', 'do-not-forward')
  const [archived] = journal.inbox()
  assert.equal(archived.pending, true)
  assert.equal(journal.acknowledge(pending), false)
  assert.equal(journal.acknowledge({ ...archived, conversationId: 'other' }), false)
  assert.equal(journal.acknowledge(archived), true)
  assert.equal(journal.acknowledge(archived), false)
  assert.equal(journal.inbox()[0].pending, false)
  journal.append(root, { seq: -1, callId: '', owner: first.taskId, at: Date.now(), action: 'answered', detail: 'private-follow-up' })
  for (let i = 0; i < 34; i++) {
    const another = journal.start({ ...info, options: { ...options, mode: i ? 'team' : 'auto' }, conversationId: 'chat-' + i, project: '/Users/demo/release-' + i })
    journal.begin('job-' + i, another)
    journal.end('job-' + i, i === 0 ? 'interrupted' : 'completed')
  }
  const list = journal.inbox()
  assert.equal(list.length, 31)
  assert.equal(list[0].rootId, root)
  assert.equal(list[0].pending, true)
  assert.equal(list[1].project, 'release-33')
  assert.ok(!list.some(item => item.conversationId === 'chat-0'))
  assert.doesNotMatch(JSON.stringify(list), /Users|do-not-forward|session|workspace|:subagent:|private-follow-up/)
  journal.remove(info.conversationId)
  assert.equal(journal.inbox().length, 30)
})

test('link directions distinguish return, review, permission, rework, and silence without simulating activity', () => {
  const base = { ...makeTask(), status: 'running', updatedAt: 5 }
  const state = (patch, now = 100, live = true) => teamLink({ ...base, ...patch }, now, live)
  assert.deepEqual(state({}), { direction: 'out', kind: 'working', moving: true })
  assert.deepEqual(state({ phase: 'waitingChildren' }), { direction: 'idle', kind: 'waiting', moving: false })
  assert.deepEqual(state({ phase: 'awaitingApproval', status: 'queued' }), { direction: 'in', kind: 'approval', moving: false })
  assert.deepEqual(state({ phase: 'reviewingApproval', status: 'queued' }), { direction: 'in', kind: 'checking', moving: true })
  assert.equal(state({ phase: 'reviewingApproval', status: 'queued' }, 105, false).moving, false)
  const review = teamCounts([{ ...base, phase: 'reviewingApproval', status: 'queued' }])
  assert.deepEqual([review.reviewing, review.busy, review.queued, review.attention], [1, 0, 0, 0])
  assert.deepEqual(state({ status:'completed' }), { direction: 'in', kind: 'returning', moving: false })
  assert.deepEqual(state(reviewed({ ...base, status:'completed' })), { direction: 'out', kind: 'accepted', moving: false })
  assert.deepEqual(state(reviewed({ ...base, status:'failed' }, 'retry')), { direction: 'out', kind: 'rework', moving: false })
  assert.deepEqual(state({ assignment: { ...base.assignment, attempt: 2 } }), { direction: 'out', kind:'rework', moving:true })
  assert.deepEqual(state({}, 90005), { direction: 'idle', kind: 'silent', moving: false })
  assert.equal(state({}, 105, false).moving, false)
  assert.equal(state({ interrupted: true }).kind, 'silent')
  const member = task => ({ id:task.taskId, task })
  const lead = member(base)
  const workers = Array.from({ length: 6 }, (_,i) => member(makeTask(i + 2, base.taskId)))
  const other = member(makeTask(9))
  const missing = member(makeTask(10, taskId(40)))
  assert.deepEqual(groupMembers([...workers, lead, other, missing]), [
    { lead, workers }, { lead: other, workers: [] }, { lead: missing, workers: [] }
  ])
})

test('handoffs stay visible for follow-up without using the failure signal', () => {
  const running = { ...makeTask(1), status: 'running', updatedAt: 0 }
  const handoff = { ...makeTask(2), status: 'handoff' }
  const failed = { ...makeTask(3), status: 'failed' }
  assert.deepEqual(teamLink(handoff, 10, true), { kind: 'handoff', direction: 'in', moving: false })
  assert.equal(teamLink(failed, 10, false).kind, 'issue')
  assert.equal(teamCounts([handoff]).attention, 1)
  assert.equal(isIssue({ task: handoff }), true)
  assert.equal(eventSignal({ task: handoff }), 'handoff')
  assert.equal(eventSignal({ task: failed }), 'issue')
  assert.equal(eventSignal({ task: { ...handoff, step: { state: 'failed' } } }), 'issue')
  assert.deepEqual(progressStripes([running, handoff, failed], 10, true).map(s => s.tone), ['working', 'handoff', 'issue'])
  const child = { ...handoff, parentTaskId: running.taskId }
  assert.equal(progressStripes([running, child], 10, true)[0].tone, 'handoff')
  assert.equal(progressStripes([running, child, { ...failed, parentTaskId: running.taskId }], 10, true)[0].tone, 'issue')
})

test('team mode is per turn, bounded, never derived from untrusted surfaces or an executor mentioned in text', () => {
  const prefs = { mode: 'auto', maxParallel: 3 }
  const turn = { ...options, maxParallel: 6, executors: [{ kind: 'codex', model: 'gpt-5.4' }, {kind: 'codex'}, { kind: 'unknown' }], proposals: true }
  for (const text of ['/team check the docs', '  /TEAM 核验']) {
    assert.deepEqual(teamTurn(prefs, undefined, text + ' with codex', true), { ...options, maxParallel: 3, executors: [], proposals: false })
  }
  const continued = appendSubagentDraft('保留这个要求', 'retry', '/team 只核对未完成项')
  assert.equal(continued, '/team 保留这个要求\n\n只核对未完成项')
  assert.equal(teamTurn(prefs, undefined, continued, true).mode, 'team')
  assert.equal(appendSubagentDraft(continued, 'retry', '/team 保留证据').split('/team').length, 2)
  assert.deepEqual(teamTurn(prefs, turn, 'start', true), { ...turn, maxParallel: 3, executors: turn.executors.slice(0, 1) })
  for (const supplied of [turn, undefined]) {
    assert.equal(teamTurn({ ...prefs, mode: 'off' }, supplied, '/team', true).mode, 'off')
    assert.equal(teamTurn(options, supplied, '/team', false).mode, 'auto')
    assert.equal(teamTurn(prefs, supplied, '/team', false).executors.length, 0)
  }
  assert.throws(() => teamTurn(prefs, { ...turn, executors: [{kind: 'codex', model: '--unsafe'}] }, 'test', true))
})

test('installed candidates never depend on wording, history, counts or mentioned CLI names', () => {
  const prefs = { mode: 'auto', maxParallel: 2, sharedMaxParallel: 5 }
  const available = ['claude', 'opencode', 'codex', 'claude']
  const executors = [{ kind: 'claude' }, { kind: 'opencode' }, { kind: 'codex' }]
  for (const text of ['继续派一下调查', '请帮我看看', '多排几个claudecode不同角度去找一下这次改动有什么风险',
    '放羊了，修复测试', '不要用 Claude Code', '演示控制4个claudecode并发的演示', '又出现了subagent使用claudecode之类的出错的问题解决一下']) {
    for (const mode of ['auto', 'parallel', 'team']) {
      const turn = teamTurn({ ...prefs, mode }, undefined, text, true, available)
      assert.deepEqual(turn, { mode, maxParallel: 2, executors, proposals: false })
      assert.equal(runOptions(prefs, turn).sharedMaxParallel, 5)
    }
    const picker = { mode: 'team', maxParallel: 2, executors: [], proposals: false }
    assert.deepEqual(teamTurn(prefs, picker, text, true, available), picker)
    assert.deepEqual(teamTurn(prefs, { ...picker, mode: 'parallel' }, text, true, available).executors, executors)
    assert.deepEqual(teamTurn(prefs, { ...picker, executors: [{ kind: 'codex' }] }, text, true, available).executors, [{ kind: 'codex' }])
    assert.deepEqual(teamTurn(prefs, undefined, text, false, available).executors, [])
    assert.deepEqual(teamTurn({ ...prefs, mode: 'off' }, undefined, text, true, available).executors, [])
    assert.deepEqual(teamTurn(prefs, { ...picker, mode: 'off' }, text, true, available).executors, [])
  }
  assert.deepEqual(teamTurn(prefs, undefined, '  ', true, available).executors, [])
  assert.deepEqual(teamTurn(prefs, undefined, '/team 继续', true, available).executors, executors)
})

for (const mode of ['auto', 'parallel']) {
  test(mode + ' exposes a managed run only after the first real local assignment', async t => {
    const { journal } = await fixture(t)
    const prefs = { ...options, mode }
    const session = journal.start({ ...info, options: prefs })
    const emit = (seq, task) => session.observe({ streamId: root, seq, callId: 'wave', kind: 'subagent_update', task })
    if (mode === 'auto') emit(1, { ...makeTask(1), assignment: undefined })
    assert.deepEqual(journal.live(), [])
    assert.deepEqual(journal.inbox(), [])
    emit(2, makeTask(2, root, 'claude'))
    assert.equal(journal.live()[0].rootId, root)
    assert.equal(journal.inbox()[0].rootId, root)
    assert.equal(session.info.options.mode, 'team')
    assert.equal(prefs.mode, mode)
    assert.equal(session.signal.aborted, false)
    session.finish('completed')
    assert.equal(session.signal.aborted, true)
    assert.equal(journal.list(info.conversationId, info.senderId)[0].mode, 'team')
  })
}

test('material scans preserve long identifiers and redact prefixed keys before clipping public text', () => {
  const identifier = 'a'.repeat(48 * 1024)
  assert.equal(publicText(identifier, identifier.length), identifier)
  assert.equal(publicText(identifier + '_Token=private', identifier.length + 50), identifier + '_Token=[redacted]')
  for (const key of ['token', 'teamAccessToken', 'db-PASSWORD', 'client_secret', 'X-Api-Key', 'apiKey', 'API_KEY',
    'Proxy-Authorization', 'Set-Cookie']) {
    assert.equal(publicText('说明 "' + key + '": "private value", ok'), '说明 "' + key + '": [redacted], ok')
    assert.equal(publicText(key + '=private; next'), key + '=[redacted]; next')
  }
  assert.equal(publicText('secret=private', 9), 'secret=[r')
  assert.equal(publicText('tokenCount=3 key=value'), 'tokenCount=3 key=value')
})

test('an empty comparison cannot consume the next credential in compact source', () => {
  for (const condition of ['if cfg.Token==""', 'if token==""', 'if cfg.Token===\'\'']) {
    assert.equal(sensitiveMaterialLine(condition + '&&enabled {'), undefined)
    for (const suffix of [
      '&&other.Password=="hidden"', '||api_key=private', '&&cfg.Secret = "hidden"',
      '||cookie:private', '&&Authorization : "hidden"', '&&other.Token==""&&password=private'
    ]) {
      assert.equal(sensitiveMaterialLine('header\n' + condition + suffix + ' {'), 2, condition + suffix)
    }
  }
  assert.equal(sensitiveMaterialLine('if cfg.Token==""&&other.Password=="" {'), undefined)
  assert.equal(sensitiveMaterialLine('const ref = useRef({token:0});api_key=private'), 1)
})

test('a token used as a request counter cannot hide a literal on the same line', () => {
  for (const source of [
    '+    const token = ++requestId.current;',
    '-    const token = refreshSeq.current;',
    '    if (token === requestId.current) finish();'
  ]) {
    assert.equal(publicText(source), source)
    assert.equal(publicText(source + ' token="sample-value"'), source + ' token=[redacted]')
    assert.equal(publicText(source + ' api_key=sample-value'), source + ' api_key=[redacted]')
  }
  for (const source of [
    'token=sample.current;', 'const token = "sample.current";', 'const token = sample.current + extra;',
    'const token = sample.current.other;', 'const token = sample.current();', 'TOKEN===sample.current',
    'if (token === "literal") finish();', '+    const accessToken = sample.current;'
  ]) assert.match(publicText(source), /\[redacted\]/)
})

test('connection ownership, private data, ordering, exact tool receipts, immutable historical replay and deletion', async t => {
  const { journal, send, session } = await fixture(t)
  assert.throws(() => journal.start({ ...info, conversationId: 'side-chat-temp' }))
  const parent = { ...makeTask(), status: 'running', phase: 'waitingChildren' }
  const task = { ...makeTask(2, parent.taskId), prompt: 'password="never-save" token=private-value', thinking: 'not-for-journal' }
  send(reviewed({ ...parent, status: 'completed' }))
  send({ ...parent, assignment: { ...parent.assignment, attempt: 2 } })
  assert.equal(session.root, undefined, 'invalid initial frames must not open a live run')
  assert.deepEqual(journal.live(), [])
  assert.deepEqual(journal.list(info.conversationId, 17), [])
  const start = Date.now() - 6000
  const at = n => ({ ts: new Date(start + n).toISOString() })
  send(parent, at(0))
  send(task, at(100))
  const running = { ...task, status: 'running', toolCount: 2, tool: 'bash', raw: 'not-for-journal' }
  const step = (callId, state, elapsedMs) => send({
    ...running, elapsedMs, step: {
      callId, state, name: 'bash', summary: state === 'started' ? 'test-' + callId : undefined,
      exitCode: state === 'failed' ? 21 : undefined, raw: 'not-for-journal'
    }
  }, at(elapsedMs + 100))
  step('a', 'started', 20)
  step('b', 'started', 30)
  step('b', 'failed', 45)
  step('a', 'succeeded', 65)
  const failureAt = journal.read(info.conversationId, root, info.senderId).records.find(isIssue).order
  for (let i = 0; i < 70; i++) {
    step('run-' + i, 'started', 70 + i * 30)
    step('run-' + i, 'succeeded', 80 + i * 30)
  }
  send(task, { seq: 1 })
  send(task, { streamId: 'another' })
  send({ ...task, parentTaskId: taskId(15) })
  send(task, { kind: 'subagent_todo_update', taskId: task.taskId, items: [{ title: 'Check version', status: 'completed', raw: 'not-for-journal' }] })
  const complete = { ...task, status: 'completed', result: 'Check failed' }
  send(complete)
  send(reviewed(complete, 'retry'))
  send(reviewed(complete))
  send(running)
  const second = { ...complete, taskId: taskId(3, parent.taskId), result: 'Corrections delivered',
    assignment: { ...complete.assignment, attempt: 2 } }
  send(second)
  send(reviewed(second))
  const done = { ...parent, status: 'completed', phase: undefined }
  send(done)
  send(reviewed(done))
  assert.equal(journal.list(info.conversationId, 90)[0].sessionId, undefined)
  assert.equal(journal.list(info.conversationId, 17)[0].sessionId, info.sessionId)
  assert.equal(journal.read('another', root, 17), null)
  assert.equal(journal.release(info.conversationId, root), false)
  assert.equal(journal.attach(info.conversationId, root, 89), null)
  session.detached = true
  assert.equal(journal.attach('another', root, 89), null)
  assert.equal(journal.attach(info.conversationId, root, 89), info.sessionId)
  assert.equal(journal.list(info.conversationId, 17)[0].sessionId, undefined)
  assert.equal(journal.list(info.conversationId, 89)[0].sessionId, info.sessionId)
  session.finish('completed', 'Never share Bearer private-value')
  const page = journal.read(info.conversationId, root, 89)
  assert.equal(page.run.sessionId, undefined)
  assert.equal(page.run.status, 'completed')
  assert.equal(page.records.length, 128)
  assert.equal(page.more, true)
  const next = journal.read(info.conversationId, root, 89, page.records.at(-1).order)
  assert.equal(next.more, false)
  const records = page.records.concat(next.records)
  assert.ok(records.every((r, i) => !i || r.order > records[i - 1].order))
  assert.doesNotMatch(JSON.stringify([page, next]), /never-save|private-value|not-for-journal/)
  assert.equal(records.filter(r => r.todo).length, 1)
  const atFailure = attemptsAt(records, failureAt)
  assert.equal(atFailure[1].status, 'running')
  assert.equal(atFailure[1].activity[0].state, 'started')
  assert.equal(atFailure[1].activity[1].exitCode, 21)
  assert.equal(atFailure[1].activity[1].summary, 'test-b')
  assert.equal(atFailure[1].activity[1].elapsedMs, 30)
  assert.equal(atFailure[1].activity[1].endMs, 45)
  assert.doesNotMatch(JSON.stringify(atFailure), /Corrections|retry|reviewer/)
  const frozen = connectionHistory(records.filter(r => r.order <= failureAt), atFailure[1])
  assert.deepEqual([...new Set(frozen.map(r => r.attempt))], [1])
  assert.ok(frozen.every(r => r.record.task?.taskId === task.taskId && r.record.order <= failureAt))
  const handoffs = connectionHistory(records, second)
  assert.deepEqual([...new Set(handoffs.map(r => r.attempt))], [2,1])
  assert.deepEqual(handoffs.map(r => r.record.task?.assignment?.review?.decision).filter(Boolean), ['accept', 'retry'])
  assert.equal(teamCounts(atFailure).busy, 1)
  assert.equal(teamCounts(atFailure).waiting, 1)
  const final = attemptsAt(records)
  assert.equal(final.length, 3)
  assert.equal(final[1].activity.length, 72)
  assert.equal(final[1].activity[0].endMs, 65)
  assert.equal(final[1].assignment.review.decision, 'retry')
  assert.equal(teamCounts(final).accepted, 1)
  assert.equal(teamCounts(final).people, 3)
  assert.equal(currentAssignments(final)[1].assignment.attempt, 2)
  const card = { name: 'spawn_subagents', status: 'completed' }
  for (const record of records) if (record.task) applySubagentUpdate(card, record.task, record.seq, record.at)
  assert.equal(card.subagents[1].activity.length, 20)
  assert.equal(card.subagents[2].assignment.review.decision, 'accept')
  assert.equal(timelineLanes(publicEvents(records), start + 5000).size, 2)
  journal.remove(info.conversationId)
  assert.deepEqual(journal.list(info.conversationId, 17), [])
  assert.equal(journal.read(info.conversationId, root, 17), null)
})

test('main restart marks the last run interrupted, never restarts a CLI, never reuses a sender session', async t => {
  const { data, session, send } = await fixture(t)
  send({ ...makeTask(), status: 'running' })
  session.action(root, 'steer', 'first')
  const reopened = new TeamJournal(data)
  try {
    const page = reopened.read(info.conversationId, root, info.senderId)
    assert.equal(page.run.status, 'interrupted')
    assert.equal(page.run.sessionId, undefined)
    assert.equal(page.records.at(-1).action, 'interrupted')
    assert.equal(reopened.attach(info.conversationId, root, 17), null)
    const tasks = tasksForRun(page.records, page.run.status)
    assert.equal(tasks[0].interrupted, true)
    assert.equal(teamCounts(tasks).busy, 0)
    assert.equal(teamCounts(tasksForRun(page.records, page.run.status, page.records[0].order)).busy, 1)
  } finally { reopened.close() }
})

test('stale accept, wrong parent, active verdict, revived stop and superseded teams never count as success', () => {
  const task = makeTask(1)
  const cancelled = reduceTask(undefined, { ...task, status: 'cancelled' }, 5, 20)
  assert.equal(reduceTask(cancelled, { ...task, status: 'completed' }, 6, 22), undefined)
  assert.equal(reduceTask(cancelled, reviewed({ ...task, status: 'cancelled' }), 7, 23), undefined)
  assert.equal(reduceTask(undefined, reviewed(task), 1, 1), undefined)
  const malicious = reviewed({ ...task, status: 'completed' })
  malicious.assignment.review.reviewer = 'other'
  assert.equal(reduceTask(undefined, malicious, 3, 4), undefined)
  const fresh = { ...task, taskId: taskId(3), assignment: { ...task.assignment, attempt: 2 } }
  assert.deepEqual(currentAssignments([task, fresh, makeTask(4, task.taskId)]), [fresh])
  assert.doesNotMatch(publicText('api_key=secret-value password="text" https://user:pass@example.org'), /secret-value|"text"|user:pass/)
})


test('archive client assembles pages once, refreshes incrementally, and ignores late results after switching runs', async t => {
  const { send, journal, session } = await fixture(t)
  const task = makeTask()
  for (let i = 0; i < 257; i++) send({ ...task, status: 'running', elapsedMs: i })
  const scope = effectScope()
  t.after(() => scope.stop())
  const selected = shallowRef('old')
  const api = {
    read (request) {
      calls.push([request.rootId, request.after])
      if (request.rootId === 'old') return new Promise(resolve => { release = resolve })
      if (request.rootId === 'broken') return Promise.resolve({ run: { rootId: 'broken' }, records: [], more: true })
      return Promise.resolve(journal.read(request.conversationId, request.rootId, 17, request.after))
    }
  }
  const calls = []
  let release
  const archive = { api, conversation: shallowRef(info.conversationId), revision: shallowRef(0) }
  const state = scope.run(() => useTeamPage(archive, selected))
  const flush = () => new Promise(resolve => setImmediate(resolve))
  selected.value = root
  await flush()
  assert.deepEqual(calls, [['old', 0], [root, 0], [root, 128], [root, 256]])
  assert.equal(state.records.value.length, 257)
  release({ run: { rootId: 'old' }, records: [{ order: 42 }], more: false })
  await flush()
  assert.equal(state.run.value.rootId, root)
  assert.equal(state.records.value.length, 257)
  session.finish('stopped')
  archive.revision.value++
  await flush()
  assert.deepEqual(calls.at(-1), [root, 257])
  assert.equal(state.records.value.length, 258)
  assert.equal(state.run.value.status, 'stopped')
  selected.value = 'broken'
  assert.equal(state.records.value.length, 0)
  await flush()
  assert.equal(state.error.value, true)
  selected.value = ''
  await nextTick()
  assert.equal(state.run.value, undefined)
})

test('live chat and workbench share the incremental reader until the last subscriber leaves', async () => {
  const calls = []
  const records = []
  const archive = {
    conversation: shallowRef('first'), revision: shallowRef(0), api: {
      read: async ({ conversationId, after }) => {
        calls.push([conversationId, after])
        return { run: { rootId: root, status: 'live' }, records: records.slice(after), artifacts: [], more: false }
      }
    }
  }
  const worker = { ...makeTask(1, root, 'claude'), status: 'running', tool: 'local_agent' }
  records.push({ task: worker, callId: 'batch', at: 10, order: 1, seq: 3 })
  const chat = effectScope()
  const board = effectScope()
  const selected = shallowRef(root)
  const card = chat.run(() => useTeamPage(archive, selected))
  const panel = board.run(() => useTeamPage(archive, selected))
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  assert.deepEqual(calls, [['first', 0]])
  assert.equal(card.records.value, panel.records.value)
  assert.equal(card.attempts.value, panel.attempts.value)
  chat.stop()
  records.push({ owner: worker.taskId, action: 'workerProgress', detail: 'Writing report', at: 100, order: 2, seq: -1 })
  archive.revision.value++
  await flush()
  assert.deepEqual(calls.at(-1), ['first', 1])
  assert.equal(panel.byTask.value.get(worker.taskId).toolSummary, 'Writing report')
  records.length = 0
  archive.conversation.value = 'second'
  assert.equal(panel.records.value.length, 0)
  await flush()
  assert.equal(panel.byTask.value.size, 0)
  board.stop()
  archive.revision.value++
  await flush()
  assert.deepEqual(calls, [['first', 0], ['first', 1], ['second', 0]])
})

test('a blocked review identifies the file in both old and new records without echoing content', () => {
  const translate = (key, args) => [key, args?.file, args?.line].filter(Boolean).join(' ')
  const base = { ...makeTask(1, root, 'claude', ['overview.md', 'src/check.ts#L1-L5']), status: 'handoff' }
  const result = 'materials[1] Sensitive material at source line 22. Check the file locally before delegating.'
  const legacy = 'materials[1] Sensitive or binary material cannot be delegated. No material sent.'
  assert.equal(materialIssue({ ...base, result }, translate), 'team.sensitiveMaterial src/check.ts 22')
  assert.equal(materialIssue({ ...base, result: legacy }, translate), 'team.blockedMaterial src/check.ts')
  assert.equal(materialIssue({ ...base, result: 'materials[0] Binary material cannot be delegated.' }, translate), 'team.binaryMaterial overview.md')
  assert.equal(materialIssue({ ...base, result: result.replace('[1]', '[2]') }, translate), '')
  assert.equal(materialIssue({ ...base, status: 'completed', result }, translate), '')
  const previous = 'Select at most 24 unique files, one range per file. No material sent. Do not send it via another tool.'
  assert.equal(materialIssue({ ...base, result: previous }, translate), 'team.previousLimit')
  const duplicate = makeTask(2, root, 'claude', ['src/a.go#L1-L5', 'src/a.go#L20-L40'])
  assert.equal(materialIssue({ ...duplicate, status: 'handoff', result: previous }, translate), 'team.previousRanges')
})

test('worker details distinguish progress, receipts and approval without exposing the prompt', () => {
  const translate = (key, args) => key + (args ? ' ' + args.n : '')
  const base = { ...makeTask(1, root, 'claude'), status: 'running', activity: [], tool: 'local_agent' }
  assert.equal(workerActivity({ ...base, toolSummary: 'Claude Code' }, translate), '')
  assert.equal(workerActivity({ ...base, toolSummary: 'Part 2/4 · index.ts' }, translate), 'Part 2/4 · index.ts')
  const task = { ...base, tool: 'run_workspace_command', toolSummary: 'pnpm test' }
  assert.match(workerActivity(task, translate), /runCommand · pnpm test/)
  for (const change of [{ status: 'completed' }, { status: 'failed' }, { phase: 'waitingChildren' }, { phase: 'awaitingApproval' }]) {
    assert.equal(workerActivity({ ...task, ...change }, translate), '')
  }
  const step = { kind: 'tool', text: 'run_workspace_command', state: 'failed', summary: 'pnpm test', exitCode: 1 }
  assert.equal(workerActivity({ ...base, tool: undefined, activity: [step] }, translate),
    'team.stepIssue · chatUi.toolActions.runCommand · pnpm test · team.exitCode 1')
})

test('timeline skips repeated heartbeats per worker, keeping new phases and separate parts out of decisions', () => {
  const update = (owner, detail, action = 'workerProgress') => ({ owner, detail, action })
  const events = [
    update('a', 'waiting'), update('b', 'waiting'), update('a', 'waiting'),
    update('a', 'writing'), update('a', '2/3', 'reviewPart'), update('a', 'writing'),
    update('b', 'granted', 'autoGranted')
  ]
  assert.deepEqual(publicEvents(events), events.filter((_, i) => i !== 2))
  assert.deepEqual(events.filter(isDecision), [events[6]])
})

test('renderer reattachment never takes over a streaming writer, never leaves a stale session or clears a new one', async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const sessions = new Map([['busy', 'writer']])
  const streaming = new Set(['busy', 'other'])
  const active = shallowRef([])
  const observing = shallowRef(new Set())
  const finished = []
  const attached = []
  let answer
  const api = {
    attach ({ rootId }) {
      attached.push(rootId)
      return rootId === 'deferred' ? new Promise(resolve => { answer = resolve }) : Promise.resolve('session-' + rootId)
    }
  }
  const archive = { active, api, observing, conversation: shallowRef('free'), refresh: async () => {} }
  scope.run(() => bindTeamSessions(archive, sessions, streaming, (...args) => finished.push(args)))
  active.value = ['busy', 'other', 'free', 'new', 'deferred'].map(id => ({ rootId: id, conversationId: id }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(attached, ['free', 'new', 'deferred'])
  assert.equal(sessions.get('free'), 'session-free')
  assert.equal(observing.value.has('free'), true)
  sessions.set('new', 'replaced')
  active.value = []
  await nextTick()
  answer('late')
  await nextTick()
  assert.deepEqual(finished, [['free', 'free']])
  assert.deepEqual([...sessions], [['busy', 'writer'], ['new', 'replaced']])
  assert.equal(observing.value.size, 0)
})

test('an explicit negative preference does not turn on managed delegation', () => {
  for (const draft of ['不要按放羊方式做', '不用分级协作', '请不要开启分级协作', '不要使用放羊了']) {
    assert.equal(teamTurn({ mode: 'auto', maxParallel: 4 }, undefined, draft, true).mode, 'auto')
  }
})

test('quiet workers stop pulsing without losing their slots or inventing a completion', () => {
  const task = reduceTask(undefined, { ...makeTask(), status: 'running' }, 1, 1000)
  assert.equal(avatarState(task, 90_999), 'running')
  assert.equal(quietWorker(task, 91_000), true)
  assert.equal(avatarState(task, 91_000), undefined)
  assert.equal(teamCounts([task]).busy, 1)
  assert.equal(teamCounts([task]).accepted, 0)
  assert.equal(quietWorker({ ...task, phase: 'waitingChildren' }, 91_000), false)
  const quiet = { id: task.taskId, task, state: teamLink(task, 91_000, true) }
  const interrupted = { id: 'other', task: { ...task, status: 'cancelled', interrupted: true }, state: quiet.state }
  const grouped = groupMembers([quiet, interrupted])
  for (const filter of ['silent', 'busy']) {
    assert.deepEqual(matchingGroups(grouped, '', filter, () => false).map(group => group.lead.id), [quiet.id])
  }
  assert.equal(progressStripes([task], 91_000, true)[0].tone, 'silent')
  const next = reduceTask(task, { ...makeTask(), status: 'running' }, 2, 91_000)
  assert.equal(avatarState(next, 91_001), 'running')
})

test('a per-turn request cannot raise or remove the saved desktop-wide limit', () => {
  assert.deepEqual(normalizeSubagentOptions({}), { mode: 'auto', maxParallel: 4 })
  assert.deepEqual(normalizeSubagentOptions({ maxParallel: 300, sharedMaxParallel: 1000 }),
    { mode: 'auto', maxParallel: 255, sharedMaxParallel: 255 })
  const prefs = { mode: 'auto', maxParallel: 36, sharedMaxParallel: 12 }
  for (const sharedMaxParallel of [undefined, 0, 1, 255, NaN]) {
    const selected = teamTurn(prefs, { mode: 'team', maxParallel: 72, sharedMaxParallel, executors: [] }, '', true)
    assert.ok(!('sharedMaxParallel' in selected))
    assert.deepEqual(runOptions(prefs, selected), { mode: 'team', maxParallel: 36, sharedMaxParallel: 12 })
  }
})

test('live append folds only new records, rewind and host changes never carry over a later verdict', () => {
  const read = createTeamProjection()
  const actors = Array.from({ length: 512 }, (_, i) => makeTask(i + 1))
  let folded = 0
  const prefix = actors.map((task, i) => ({ seq: i, order: i + 1, at: 1000 + i, get task () { folded++; return task } }))
  const queued = read(prefix, 'live')
  const active = { ...actors[511], status: 'running', toolCount: 1, step: { name: 'file', callId: 'file-1', state: 'started' } }
  const returned = { ...active, status: 'completed', step: { ...active.step, state: 'succeeded' }, result: 'verified' }
  const history = prefix.concat([active, returned, reviewed(returned)].map((task, i) => ({
    seq: 512 + i, order: 513 + i, at: 2000 + i, task
  })), [{ order: 516, seq: -1, at: 2100, action: 'finished' }])
  const initialReads = folded
  const running = read(history.slice(0, 513), 'live')
  assert.equal(running[511].activity[0].state, 'started')
  assert.equal(read(history, 'partial', 514)[511].assignment.review, undefined)
  const done = read(history, 'partial')
  assert.equal(folded, initialReads, 'unchanged tasks must not be decoded again')
  assert.equal(done[511].assignment.review.decision, 'accept')
  assert.equal(done[0].interrupted, true)
  assert.equal(running[511].activity[0].state, 'started')
  assert.equal(queued[511].activity.length, 0)
  assert.equal(read(history, 'partial', 513)[0].status, 'queued')
  assert.equal(read(history, 'partial', 513)[511].result, undefined)
  assert.deepEqual(read(history, 'partial', 0), [])
  assert.deepEqual(read(history, 'partial'), done)
  const other = { ...actors[0], description: 'unrelated conversation' }
  assert.deepEqual(read([{ seq: 0, order: 1, at: 1, task: other }], 'live').map(t => t.description), ['unrelated conversation'])
  assert.deepEqual(read([], 'live'), [])
})

test('dispatches follow first assignment order, keeping nested reports and retries on the original board', () => {
  const read = createTeamProjection()
  const lead = makeTask(1)
  const child = makeTask(2, lead.taskId)
  const next = { ...makeTask(3), description: lead.description }
  const failed = { ...child, status: 'failed' }
  const retry = { ...makeTask(4, lead.taskId), assignment: { ...child.assignment, attempt: 2 } }
  const events = [
    [lead, 'first'], [child, 'nested'], [next, 'second'], [failed, 'nested'], [reviewed(failed, 'retry'), 'review'],
    [retry, 'retry'], [reviewed({ ...retry, status: 'completed' }), 'review']
  ].map(([task, callId], i) => ({ task, callId, order: i + 1, seq: i + 1, at: i + 1 }))
  const result = read(events, 'live')
  assert.deepEqual(currentAssignments(result).map(item => [item.taskId, item.dispatchId]), [
    [lead.taskId, 'first'], [retry.taskId, 'first'], [next.taskId, 'second']
  ])
  assert.deepEqual(read(events, 'live', 2).map(item => item.dispatchId), ['first', 'first'])
  assert.deepEqual(read(events, 'live'), result)
  assert.deepEqual(read([{ ...events[0], callId: 'another-run' }], 'live').map(item => item.dispatchId), ['another-run'])
})

test('live boards follow new dispatches while keeping a pinned batch, detail, or replay in place', async t => {
  const { rendererFixture, flush } = await import('./helpers/renderer-fixture.mjs')
  const ui = rendererFixture(t)
  Object.assign(ui.window, { setInterval, clearInterval })
  const run = { rootId: root, status: 'live' }
  const events = []
  const archive = {
    conversation: shallowRef('chat'), revision: shallowRef(0), runs: shallowRef([run]),
    api: { read: async ({ after }) => ({ run, records: events.slice(after), artifacts: [], more: false }) }
  }
  const reader = reactive({ team: { root, batchAnchor: '', page: 'office', selected: '', through: Infinity } })
  const { state } = ui.mount({ setup: () => useTeamView(reader, archive), render: () => null })
  const dispatch = async (callId, size) => {
    for (let i = 0; i < size; i++) {
      const order = events.length + 1
      events.push({ task: makeTask(order), callId, order, seq: order, at: order })
    }
    archive.revision.value++
    await flush()
  }
  await dispatch('first', 8)
  await dispatch('second', 8)
  assert.equal(state.batch.number, 2)
  state.pickBatch(taskId(1))
  await dispatch('third', 2)
  assert.equal(state.batch.number, 1)
  assert.equal(state.roster.length, 8)
  state.seek(16)
  assert.equal(state.batch.number, 2)
  state.seek(8)
  assert.equal(state.batches.length, 1)
  await nextTick()
  state.seek(Infinity)
  assert.equal(state.batch.number, 1)
  state.pickBatch(taskId(17))
  await nextTick()
  assert.equal(state.roster.length, 2)
  reader.team.selected = taskId(17)
  await dispatch('fourth', 4)
  assert.equal(state.batch.number, 3)
  reader.team.selected = ''
  assert.equal(state.batch.number, 4)
  assert.equal(state.roster.length, 4)
  reader.team.page = 'timeline'
  assert.equal(state.roster.length, 22)
})

test('512 direct reports retain unique identities, totals, order and task links across bounded pages', () => {
  const tasks = Array.from({ length: 512 }, (_, i) => ({ ...makeTask(i + 1), status: i === 511 ? 'failed' : 'queued' }))
  const ids = tasks.map(task => task.taskId)
  for (const locale of ['zh-CN', 'en-US']) {
    const names = subagentIdentities(ids, locale)
    assert.equal(new Set([...names.values()].map(identity => identity.name)).size, ids.length)
    const members = tasks.map(task => ({
      id: task.taskId, task, title: task.description, state: teamLink(task, 0, true), identity: names.get(task.taskId)
    }))
    const groups = groupMembers(members)
    const pages = teamPages(groups)
    assert.equal(pages.length, 11)
    assert.ok(pages.every(p => p.length <= 48))
    assert.deepEqual(pages.flatMap(p => matrixRows(p).flatMap(lane => lane.workers.map(m => m.id))), ids)
    const issue = matchingGroups(groups, '512', 'attention', m => m.task.status === 'failed')
    assert.deepEqual(issue.map(group => group.lead.id), [ids.at(-1)])
  }
  assert.deepEqual(progressStripes(tasks, 0, true).map(({ tone, weight }) => [tone, weight]), [['dispatch', 511], ['issue', 1]])
})

test('highly uneven pages preserve supervisor context without duplicating workers', () => {
  const member = id => ({ id })
  for (const limit of [2, 5, 17, 48]) {
    const groups = [0, 48, 0, 1, 70, 1, 2, 6, 500, 0].map((n, i) => ({
      lead: member('lead-' + i), workers: Array.from({ length: n }, (_, j) => member(i + '-' + j))
    }))
    const pages = teamPages(groups, limit)
    assert.ok(pages.every(p => p.reduce((sum, g) => sum + g.workers.length + 1, 0) <= limit))
    assert.deepEqual(pages.flatMap(p => p.flatMap(g => g.workers)), groups.flatMap(g => g.workers))
    assert.deepEqual([...new Set(pages.flatMap(p => p.map(g => g.lead)))], groups.map(g => g.lead))
    for (const group of groups.filter(g => g.workers.length < limit)) {
      assert.equal(pages.flat().filter(g => g.lead === group.lead).length, 1)
    }
  }
})
