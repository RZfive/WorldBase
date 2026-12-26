import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, shallowRef, nextTick } from 'vue'
import './register-ts-hooks.mjs'
import { fixture, info, makeTask, options, reviewed, root, taskId } from './team-fixture.mjs'
import { TeamJournal, publicText } from '../src/main/teams/journal.ts'
import { runOptions, teamTurn, teamCounts, avatarState, quietWorker, attemptsAt, createTeamProjection, currentAssignments, tasksForRun, reduceTask, requestedDemoCount } from '../src/shared/team.ts'
import { appendSubagentDraft, applySubagentUpdate } from '../src/renderer/components/chat/subagent-progress.ts'
import { bindTeamSessions, useTeamPage } from '../src/renderer/components/workspace/team-archive.ts'
import { teamWorkspaceWidth, workspaceWidths } from '../src/renderer/components/workspace/workspace-width.ts'
import { normalizeSubagentOptions } from '../src/shared/subagents.ts'
import { subagentIdentities } from '../src/renderer/components/subagents/identity.ts'
import { matchingGroups, matrixRows, teamPages } from '../src/renderer/components/workspace/team-window.ts'
import { teamLink, connectionHistory, groupMembers, progressStripes } from '../src/renderer/components/workspace/team-connections.ts'
import { botBlueprint, comparisonPair, delivered } from '../src/renderer/components/workspace/team-deliveries.ts'
import { publicEvents, timelineLanes, isIssue } from '../src/renderer/components/workspace/team-timeline.ts'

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

test('team mode is per turn, bounded, never derived from untrusted surfaces or an executor mentioned in text', () => {
  const prefs = { mode: 'auto', maxParallel: 3 }
  const turn = { ...options, maxParallel: 6, executors: [{ kind: 'codex', model: 'gpt-5.4' }, {kind: 'codex'}, { kind: 'unknown' }], proposals: true }
  for (const text of ['按放羊的方式做', '开启分级协作', '放羊了，修复测试', '/team check the docs']) {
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

test('only a direct invitation preselects local members, with manual overrides, limits and approval intact', () => {
  const prefs = { mode: 'auto', maxParallel: 2, sharedMaxParallel: 5 }
  const claude = { mode: 'team', maxParallel: 2, executors: [{ kind: 'claude' }], proposals: false }
  for (const text of ['加入claudecode演示一下', '请让 Claude Code 也参与', '把 Claude-code 加进来', 'Claude Code 也加入',
    '请用 claude code 并发执行任务', '让 Claude Code 帮我看看', '这次加入 Claude Code 做演示，不要写文件',
    '演示控制4个claudecode并发的演示', '给我演示一下控制本机的 4 路 Claude Code 并发执行任务',
    '帮我调用 4 个 Claude Code 并发', '请同时启动四个本地 Claude Code', '调度 ４ 个 Claude Code 并发运行',
    '运行 4 个 Claude Code，分别执行不同任务', '演示4个claudecode同时工作', '并发执行四个 Claude Code 任务',
    '演示一下让四个 Claude Code 同时工作', '4个claudecode一起跑', 'Run 4 Claude Code agents in parallel',
    '加上本机的 Claude Code CLI 一起跑', '/team 请用 Claude_Code 并行处理', 'Invite Claude Code to the team', 'use claude code to check the tests']) {
    assert.deepEqual(teamTurn(prefs, undefined, text, true), claude, text)
    assert.equal(teamTurn(prefs, undefined, text, false).executors.length, 0)
    assert.equal(teamTurn({ ...prefs, mode: 'off' }, undefined, text, true).mode, 'off')
    for (const mode of ['team', 'off', 'auto']) {
      const manual = { ...claude, mode, executors: [] }
      assert.deepEqual(teamTurn(prefs, manual, text, true), manual)
    }
  }
  assert.deepEqual(teamTurn(prefs, undefined, '请加入 Claude Code、Codex 和 OpenCode 一起做', true).executors,
    [{kind:'claude'}, {kind:'codex'}, {kind:'opencode'}])
  assert.deepEqual(teamTurn(prefs, undefined, '并发调度 2 个 Codex、两位本机的 OpenCode 和 1 个 Codex', true).executors,
    [{kind:'codex'}, {kind:'opencode'}])
  for (const text of ['不要加入claudecode', '请别让 Claude Code 参与', '看看 Claude Code 的文档', '怎么加入claudecode',
    'Claude Code 没有加入办公室', '加入 Claude Code 的说明', '请解释“加入claudecode演示一下”', '> 加入claudecode演示一下',
    '请检查以下文字\n加入 Claude Code', 'use Claude Code docs', 'Do not use Claude Code', 'Use codex-tools',
    'Claude Code 也没有加入办公室', 'Claude Code 也有类似功能', '使用 Claude Code 时为什么没反应',
    '加入 Claude Code 后遇到问题', '我之前用了 Claude Code', '用 Claude Code 这个词写文案',
    '不需要加入 Claude Code', 'Use Claude Code as an example', 'Use Claude CodeX',
    '如何控制4个claudecode并发', '演示控制4个claudecode并发的原理', '演示控制4个claudecode并发的演示还是失败了',
    '演示控制4个claudecode并发，不要实际执行', '演示一下控制4个 Claude Code，只做说明', '控制 4 个 Claude Code 的并发数',
    '演示控制4个claudecode并发，不要真的调用', '启动4个Claude Code失败', '运行 Claude Code --version',
    '“演示控制4个claudecode并发的演示”', '请翻译以下内容\n演示控制4个claudecode并发的演示',
    '启动 0 个 Claude Code', '演示控制4个claudecoder并发', '给我演示一下控制4个 Claude Code 并发的示例代码',
    'Use Claude Code?', '加入claudecoder', '/team 介绍 Claude Code', '', '继续']) {
    assert.deepEqual(teamTurn(prefs, undefined, text, true).executors, [], text)
  }
})

test('only explicit counted local demos constrain the native batch', () => {
  const demo = '演示控制4个claudecode并发的演示'
  assert.equal(requestedDemoCount(demo, ['claude']), 4)
  assert.equal(requestedDemoCount(demo + '\n用自己的能力', ['claude']), 4)
  assert.equal(requestedDemoCount('请演示一下控制本机的 ４ 路 Claude Code 并发执行任务'), 4)
  assert.equal(requestedDemoCount('演示一下让四个 Claude Code 同时工作'), 4)
  assert.equal(requestedDemoCount('演示三十六个 Codex 并行执行'), 36)
  assert.equal(requestedDemoCount('演示调用 512 个 OpenCode 并发'), 512)
  for (const kinds of [[], ['codex'], ['claude', 'codex']]) assert.equal(requestedDemoCount(demo, kinds), undefined)
  for (const text of ['加入claudecode演示一下', '用自己的能力', '调用4个Claude Code审查项目并演示结果',
    '演示调度4个Claude Code和2个Codex执行', demo + '\n检查这个文件', demo + '，不要执行']) {
    assert.equal(requestedDemoCount(text), undefined, text)
  }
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
  assert.deepEqual(progressStripes(tasks, 0, true).map(({ tone, weight }) => [tone, weight]), [['dispatch', 511], ['approval', 1]])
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
