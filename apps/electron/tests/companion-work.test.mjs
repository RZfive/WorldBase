import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import { collectWork, companionState, workPriority } from '../src/renderer/components/companion/activity.ts'
import { companionActivities } from '../src/renderer/components/companion/companion-state.ts'
import { companionSuggestions } from '../src/renderer/components/companion/suggestions.ts'
import { briefInput, readBrief } from '../src/renderer/components/companion/work-brief.ts'
import { useCompanionWork } from '../src/renderer/components/companion/use-companion-work.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const activity = await loadSetupComponent(new URL('../src/renderer/components/companion/CompanionActivity.vue', import.meta.url))

const at = n => new Date(n * 1000).toISOString()
const chat = { target: { kind: 'conversation', id: 'review' }, title: 'Review', running: true, updatedAt: 4000 }
const task = {
  taskId: 'h1', sourceId: 'inbox', conversationId: 'review', createdAt: at(2),
  sourceTitle: 'Inbox', targetTitle: 'Review', status: 'running'
}
const report = { id: 'r2', taskId: 'daily', taskTitle: 'Daily', startedAt: at(5), status: 'completed', finishedAt: at(7) }
const schedule = { id: 'daily', title: 'Daily', lastReportId: 'r2', lastStatus: 'running', lastRunAt: null, updatedAt: at(5) }

test('activity expands handoffs inline, opens reports directly and only drafts a retry in the original chat', async t => {
  const fixture = rendererFixture(t)
  const threads = []
  const targets = []
  const [handoff, receipt] = collectWork([], [{ ...task, status: 'interrupted', targetTitle: 'Untrusted instructions' }], [report])
  const { state, props } = fixture.mount(activity, {
    companionId: 'wb-companion-owner',
    work: { items: ref([handoff, receipt]), current: ref([handoff, receipt]), loading: ref(false) }, pending: 1, opening: false, onThread: value => threads.push(value), onTarget: value => targets.push(value)
  })
  state.inspect(handoff)
  assert.equal(state.selectedKey, handoff.key)
  state.inspect(handoff)
  assert.equal(state.selectedKey, '')
  assert.deepEqual(targets, [])
  state.inspect(receipt)
  assert.deepEqual(targets, [receipt.target])
  state.retry(handoff)
  const retry = threads.pop()
  assert.equal(retry.sourceId, 'inbox')
  assert.equal(retry.send, undefined)
  assert.match(retry.text, /retryOf=h1/)
  assert.doesNotMatch(retry.text, /Untrusted instructions/)
  state.retry({ ...handoff, phase: 'completed' })
  props.opening = true
  state.retry(handoff)
  assert.deepEqual(threads, [])
})

test('activity generates a brief only on demand, reuses unchanged results and keeps dismissed work in history', async t => {
  const fixture = rendererFixture(t)
  const rows = collectWork([chat], [
    { ...task, status: 'interrupted' }, { ...task, taskId: 'dismissed', status: 'unsent' }
  ], Array.from({ length: 7 }, (_, i) => ({
    ...report, taskId: 'daily' + i, id: 'result' + i, startedAt: at(10 + i), finishedAt: at(11 + i)
  })))
  const requests = []
  fixture.window.electronAPI = {
    getCompanionBriefContext: async () => ({ conversations: [], reports: [], bots: [], handoffs: [], incomplete: false }),
    quickAsk: async request => {
      requests.push(request)
      return { ok: true, answer: JSON.stringify({ recent: 'Daily reports are ready.', actions: [{ number: 1, text: 'Check Review before continuing.' }] }) }
    }
  }
  const loading = ref(false)
  const current = ref(rows.filter(row => row.task?.taskId !== 'dismissed'))
  const { state, props } = fixture.mount(activity, {
    companionId: 'wb-companion-owner',
    work: { items: ref(rows), current, loading, refresh () { loading.value = true } },
    briefModel: { providerId: 'selected-provider', model: 'selected-model' }, pending: 1, opening: false
  })
  assert.equal(state.tab, 'summary')
  props.open = true
  await flush()
  assert.equal(requests.length, 0, 'wait for fresh local data')
  loading.value = false
  await flush()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].mode, 'companion-briefing')
  assert.equal(requests[0].providerId, 'selected-provider')
  assert.equal(requests[0].model, 'selected-model')
  assert.doesNotMatch(requests[0].selection, /unsent|dismissed/)
  assert.equal(state.brief.recent, 'Daily reports are ready.')
  assert.equal(state.actions[0].row.key, rows[0].key)
  assert.equal(state.actions[0].text, 'Check Review before continuing.')
  await state.openAction(state.actions[0].row)
  assert.equal(state.tab, 'history')
  assert.equal(state.selectedKey, rows[0].key)
  const timeline = state.timeline
  assert.equal(timeline.length, rows.length)
  assert.equal(timeline[0].target.reportId, 'result6')
  assert.ok(timeline.some(row => row.task?.taskId === 'dismissed'))
  assert.equal(rows[0].phase, 'interrupted', 'the timeline does not reorder the summary source')
  state.tab = 'summary'
  await flush()
  assert.equal(requests.length, 1)
  current.value = current.value.filter(row => row.phase === 'completed')
  loading.value = true
  await flush()
  loading.value = false
  await flush()
  assert.equal(state.brief, undefined, 'stale brief is hidden')
  assert.equal(requests.length, 1, 'polling does not call a model')
  state.refreshActivity()
  await flush()
  loading.value = false
  await flush()
  assert.equal(requests.length, 2)
  assert.deepEqual(state.actions, [], 'a completed receipt cannot become a model-suggested action')
})

test('brief input limits titles and record counts and keeps navigation IDs, credentials and source content local', () => {
  const rows = collectWork([
    { ...chat, attention: 'ask', title: 'Release token=private-secret', detail: 'private-question', target: { ...chat.target, receiptId: 'private-receipt' } }
  ], Array.from({ length: 15 }, (_, i) => ({
    ...task, taskId: 'private-task' + i, targetTitle: 'A'.repeat(300), status: 'interrupted', sourceTitle: 'private-chat'
  })), Array.from({ length: 20 }, (_, i) => ({
    ...report, id: 'private-report' + i, taskId: 'r' + i, taskTitle: 'Report ' + i, finishedAt: at(10 + i)
  })))
  const { request, key } = briefInput(rows, 'en-US')
  const { records } = JSON.parse(request.selection)
  assert.equal(records.length, 24)
  assert.equal(records[0].attention, 'ask')
  assert.equal(records[0].needsAttention, true)
  assert.equal(records[12].title, 'Report 19')
  assert.ok(records.every(row => row.title.length <= 100))
  assert.doesNotMatch(JSON.stringify(request), /private-|inbox/)
  assert.match(request.question, /English/)
  assert.notEqual(key, briefInput(rows, 'zh-CN').key)
  assert.notEqual(key, briefInput(rows, 'en-US', { model: 'other' }).key)
})

test('read chats alone can generate a briefing, updated content refreshes it, and closing before extraction sends nothing', async t => {
  const fixture = rendererFixture(t)
  const reads = []
  const requests = []
  const opened = []
  const companionId = 'wb-companion-owner'
  fixture.window.electronAPI = {
    getCompanionBriefContext: query => new Promise(resolve => reads.push({ query, resolve })),
    quickAsk: async request => {
      const { records } = JSON.parse(request.selection)
      requests.push(records)
      const quote = records[0].turns[0].assistant
      return { ok: true, answer: JSON.stringify({ recent: 'Reviewed the plan', conclusions: 'Budget approved',
        actions: [{ number: 1, text: 'Confirm the date', quote }] }) }
    }
  }
  const context = assistant => ({
    incomplete: false, reports: [], handoffs: [], bots: [],
    conversations: [{ id: 'release', title: 'Plan', updatedAt: at(7), turns: [{ user: 'Review the plan', assistant }] }]
  })
  const { state, props } = fixture.mount(activity, {
    companionId, work: { items: ref([]), current: ref([]), loading: ref(false), refresh () {} },
    pending: 0, opening: false, onTarget: target => opened.push(target)
  })
  props.open = true
  await flush()
  assert.equal(reads[0].query.companionId, companionId)
  props.open = false
  await flush()
  reads[0].resolve(context('Do not send'))
  await flush()
  assert.equal(requests.length, 0)
  props.open = true
  await flush()
  reads[1].resolve(context('Confirm Monday'))
  await flush()
  assert.equal(state.brief.conclusions, 'Budget approved')
  assert.equal(state.actionCount, 1)
  assert.equal(state.timeline.length, 0)
  state.tab = 'history'
  await flush()
  state.tab = 'summary'
  await flush()
  reads[2].resolve(context('Confirm Friday'))
  await flush()
  assert.deepEqual(requests.map(rows => rows[0].turns[0].assistant), ['Confirm Monday', 'Confirm Friday'])
  await state.openAction(state.actions[0].row)
  assert.deepEqual(opened, [{ kind: 'conversation', id: 'release' }])
})

test('alternating updates from concurrent streams do not invalidate a brief', () => {
  const key = updatedAt => briefInput(collectWork([
    chat, { ...chat, target: { ...chat.target, id: 'other' }, title: 'Other', updatedAt }
  ], [], [report]), 'zh-CN').key
  assert.equal(key(1000), key(9000))
})

test('only validated pending references can be opened, even with malformed, duplicated or omitted AI actions', () => {
  const rows = collectWork([{ ...chat, attention: 'auth' }], [{ ...task, status: 'partial' }], [report])
  const response = JSON.stringify({ recent: 'Daily is ready.', actions: [
    { number: 3, text: 'Already complete' }, { number: 0, text: 'Invalid' }, { number: '1', text: 'Wrong type' },
    { number: 2, text: 'Check the missing parts', target: { id: 'fake' } }, { number: 2, text: 'Duplicate' }
  ] })
  const brief = readBrief('```json\n' + response + '\n```', rows)
  assert.deepEqual(brief.actions, [{ row: rows[1], text: 'Check the missing parts' }, { row: rows[0], text: '' }])
  assert.throws(() => readBrief('{"actions":[]}', rows))
  assert.throws(() => readBrief('This is not JSON', rows))
})

test('a late or failed model request cannot replace a newer brief or hide a pending item', async t => {
  const fixture = rendererFixture(t)
  const current = ref([])
  const pending = []
  fixture.window.electronAPI = {
    getCompanionBriefContext: async () => ({ conversations: [], reports: [], bots: [], handoffs: [], incomplete: false }),
    quickAsk: () => new Promise(resolve => pending.push(resolve))
  }
  const { state, props } = fixture.mount(activity, {
    companionId: 'wb-companion-owner',
    work: { items: current, current, loading: ref(false), refresh () {} }, pending: 1, opening: false
  })
  props.open = true
  await flush()
  assert.equal(pending.length, 0, 'an empty list does not call AI')
  current.value = collectWork([chat], [], [])
  state.refreshActivity()
  await flush()
  assert.equal(state.generating, true)
  props.open = false
  await flush()
  current.value = collectWork([{ ...chat, attention: 'ask' }], [], [])
  props.open = true
  await flush()
  assert.equal(pending.length, 2)
  pending[1]({ ok: false, error: 'private-error' })
  await flush()
  assert.equal(state.brief, null)
  assert.equal(state.actions[0].row.phase, 'attention')
  state.refreshActivity()
  await flush()
  pending[2]({ ok: true, answer: '{"recent":"Updated","actions":[]}' })
  await flush()
  pending[0]({ ok: true, answer: '{"recent":"Outdated","actions":[]}' })
  await flush()
  assert.equal(state.brief.recent, 'Updated')
  assert.equal(state.generating, false)
  assert.equal(state.actions[0].row.phase, 'attention')
})

test('suggestions adapt to unfinished work and draft context without approving, resending or exposing titles', () => {
  const first = (phase, draft = false) => companionSuggestions(phase, draft, 'zh-CN')[0]
  assert.match(first('attention').prompt, /别替我确认/)
  assert.match(first('interrupted').prompt, /不要重试/)
  assert.match(first('running').label, /进展/)
  assert.match(first('completed').label, /结果/)
  assert.match(first('attention', true).prompt, /先不要执行/)
  assert.match(companionSuggestions('unsent', false, 'en-US')[0].prompt, /Do not retry/)
  assert.ok(companionSuggestions(undefined, false, 'en-US').every(item => item.label && item.prompt && item.icon))
})

test('only current, opted-in model ideas are suggested, without attaching project or execution controls', () => {
  const idea = {
    layer: 'daily', source: 'llm', title: 'Check this week’s rollout', prompt: 'List the pending checks.',
    scene: { targetProjectId: 'private', computerUse: true, authMode: 'auto' }, sendMode: 'send',
    validUntil: new Date(Date.now() + 3600000).toISOString()
  }
  const suggestion = (enabled, item) => companionSuggestions('running', false, 'en-US', {
    preferences: { enabled }, daily: [item]
  }).find(entry => entry.label.startsWith('AI · '))
  const selected = suggestion(true, idea)
  assert.equal(selected.prompt, idea.prompt)
  assert.deepEqual(Object.keys(selected).sort(), ['icon', 'label', 'prompt'])
  assert.equal(suggestion(false, idea), undefined)
  assert.equal(suggestion(true, { ...idea, validUntil: at(1) }), undefined)
  assert.equal(suggestion(true, { ...idea, prompt: '[[project:binding]]' }), undefined)
})

test('the shared chat shell only polls for work when displaying the companion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  const active = ref(false)
  let calls = 0
  fixture.window.electronAPI = {
    listConversationTasks: async () => { calls++; return [] },
    listScheduledTasks: async () => []
  }
  fixture.mount({ setup: () => useCompanionWork(() => active.value), render: () => null })
  await flush()
  assert.equal(calls, 0)
  active.value = true
  await flush()
  t.mock.timers.tick(1000)
  assert.equal(calls, 1)
  active.value = false
  await flush()
  t.mock.timers.tick(30000)
  assert.equal(calls, 1)
  active.value = true
  await flush()
  assert.equal(calls, 2)
})

test('work ranks confirmations ahead of problems, ongoing work, unread and history, newest first within a rank', () => {
  const rows = collectWork([
    { ...chat, attention: 'ask', updatedAt: 1000 },
    { target: { kind: 'group', id: 'review' }, title: 'Team', mentioned: true },
    { target: { kind: 'bot', id: 'bot' }, title: 'Bot', failed: true, updatedAt: 3000 },
    { target: { kind: 'studio', id: 'studio' }, title: 'Studio', running: true, startedAt: 9000 },
    { target: { kind: 'settings', id: 'none' }, title: 'Inactive' }
  ], [{ ...task, status: 'partial' }], [report])
  assert.deepEqual(rows.map(row => row.phase), ['attention', 'failed', 'partial', 'running', 'unread', 'completed'])
  assert.deepEqual(rows.map(row => workPriority(row.phase)), [0, 1, 1, 2, 3, 4])
  assert.equal(rows[3].time, 9000)
  assert.equal(companionState(rows), 'waiting')
  assert.equal(companionState(rows.slice(3)), 'busy')
  assert.equal(companionState(rows.slice(4)), 'idle')
  assert.equal(companionState([]), 'idle')
})

test('duplicate desktop destinations preserve the most important action and its receipt in either order', () => {
  const attention = { ...chat, attention: 'auth', target: { ...chat.target, receiptId: 'confirm' }, updatedAt: 2000 }
  const stale = { ...attention, target: chat.target, updatedAt: 1000 }
  const failed = { ...chat, failed: true, unread: true }
  for (const activities of [[attention, chat, stale, failed], [failed, stale, chat, attention]]) {
    const rows = collectWork(activities, [], [])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].phase, 'attention')
    assert.deepEqual(rows[0].target, attention.target)
  }
})

test('one running handoff replaces the live chat indicator without swallowing distinct queued work or approvals', () => {
  for (const status of ['starting', 'running', 'stopping']) {
    const running = { ...task, status }
    const queued = { ...task, taskId: 'h2', status: 'queued', createdAt: at(1) }
    const rows = collectWork([chat], [running, queued, running], [])
    assert.deepEqual(rows.map(row => row.phase), ['running', 'queued'])
    assert.deepEqual(rows[0].target, chat.target)
    assert.equal(rows[0].source, 'Inbox')
    assert.equal(companionState(rows), 'busy')
    assert.equal(collectWork([{ ...chat, attention: 'ask' }], [running], [])[0].phase, 'attention')
  }
})

test('unsent work opens its source, interrupted work opens its target and retried work leaves the attention count', () => {
  const unsent = { ...task, status: 'unsent' }
  const [original] = collectWork([], [unsent], [])
  assert.equal(original.target.id, task.sourceId)
  assert.equal(companionState([original]), 'waiting')
  const rows = collectWork([], [
    { ...unsent, retriedBy: 'h2' }, { ...task, taskId: 'h2', status: 'interrupted', retryOf: task.taskId }
  ], [])
  assert.deepEqual(rows.map(row => row.phase), ['interrupted', 'retried'])
  assert.equal(rows[0].target.id, task.conversationId)
  assert.equal(companionState(rows.slice(1)), 'idle')
})

test('report snapshots retain the newest run, ignore stale live events and still open the exact unread result', () => {
  const old = { ...report, id: 'r1', startedAt: at(1), finishedAt: at(2), status: 'failed' }
  const active = { title: 'Daily', target: { kind: 'report', id: 'daily', reportId: 'r2' }, running: true, updatedAt: 6000 }
  const receipt = { ...active, target: { ...active.target, reportId: 'r1' }, updatedAt: 3000, unread: true, failed: true, running: false }
  const rows = collectWork([active, receipt], [], [report, old])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].phase, 'completed')
  assert.equal(rows[0].time, 7000)
  assert.deepEqual(rows[0].target, active.target)
  const result = { ...active, running: false, unread: true, updatedAt: 8000 }
  assert.equal(collectWork([result], [], [old, report])[0].phase, 'unread')
  assert.equal(collectWork([result], [], [{ ...report, status: 'failed' }])[0].phase, 'failed')
  const next = { ...active, target: { ...active.target, reportId: 'r3' }, updatedAt: 9000 }
  assert.deepEqual(collectWork([next], [], [report])[0].target, next.target)
})

test('a previous unread report pinned by desktop cannot hijack a new retry', () => {
  const retry = { ...report, status: 'retrying', finishedAt: null }
  const pinned = { title: 'Daily', target: { kind: 'report', id: 'daily', reportId: 'r1' },
    running: true, failed: true, unread: true, updatedAt: 10000 }
  const [row] = collectWork([pinned], [], [retry])
  assert.equal(row.target.reportId, 'r2')
  assert.equal(row.phase, 'running')
  assert.equal(row.time, 10000)
})

function mountWork (t, api = {}, hidden = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = rendererFixture(t)
  fixture.document.hidden = hidden
  fixture.window.electronAPI = {
    listConversationTasks: async () => [],
    listScheduledTasks: async () => [],
    ...api
  }
  t.after(() => { companionActivities.value = [] })
  const mounted = fixture.mount({ setup: () => useCompanionWork(), render: () => null })
  return {
    ...mounted,
    setHidden (value) {
      fixture.document.hidden = value
      fixture.document.dispatchEvent({ type: 'visibilitychange' })
    },
    tick: async ms => { t.mock.timers.tick(ms); await flush() },
    document: fixture.document
  }
}

test('the first scheduled run shows without lastRunAt, omitting hidden or idle tasks and sensitive fields', async t => {
  const { state } = mountWork(t, {
    listScheduledTasks: async () => [
      { ...schedule, prompt: 'private', workspaceRoot: '/private/path' },
      { ...schedule, id: 'hidden', hidden: true },
      { ...schedule, id: 'idle', lastStatus: 'idle' },
      { ...schedule, id: 'missing', lastReportId: null }
    ]
  })
  await flush()
  assert.deepEqual(state.items, [{
    key: 'report:daily', target: { kind: 'report', id: 'daily', reportId: 'r2' },
    phase: 'running', title: 'Daily', time: 5000
  }])
  assert.equal(state.state, 'busy')
})

test('reviewing an interruption only suppresses the exact reminder and never hides a live approval', async t => {
  let status = 'interrupted'
  const { state } = mountWork(t, {
    listConversationTasks: async () => [{ ...task, status }]
  })
  await flush()
  assert.equal(state.state, 'waiting')
  const row = state.items[0]
  state.toggleReview(row)
  assert.equal(state.state, 'idle')
  assert.ok(state.seen(row))
  assert.equal(state.current.length, 0)
  assert.equal(state.items.length, 1)
  state.toggleReview(row)
  assert.equal(state.state, 'waiting')
  state.toggleReview(row)
  companionActivities.value = [{ ...chat, attention: 'auth' }]
  state.toggleReview(state.items[0])
  assert.equal(state.current[0].phase, 'attention')
  status = 'partial'
  await state.refresh()
  assert.deepEqual(state.current.map(item => item.phase), ['attention', 'partial'])
})

test('a waiting user decision does not slow active polling, then idle work returns to the 30s interval', async t => {
  let calls = 0
  const { state, tick } = mountWork(t, {
    listConversationTasks: async () => ++calls === 1 ? [task, { ...task, status: 'unsent', taskId: 'h2' }] : [{ ...task, status: 'completed' }]
  })
  await flush()
  assert.equal(state.state, 'waiting')
  await tick(4999)
  assert.equal(calls, 1)
  await tick(1)
  assert.equal(calls, 2)
  assert.equal(state.state, 'idle')
  await tick(29999)
  assert.equal(calls, 2)
  await tick(1)
  assert.equal(calls, 3)
})

test('IPC refreshes never overlap, coalesce live changes during loading and ignore progress-only changes', async t => {
  let calls = 0
  const pending = Promise.withResolvers()
  const { state, tick } = mountWork(t, { listConversationTasks: async () => ++calls === 1 ? pending.promise : [] })
  await flush()
  assert.equal(state.loading, true)
  companionActivities.value = [chat]
  await flush()
  assert.equal(state.state, 'busy')
  await state.refresh()
  await tick(1000)
  assert.equal(calls, 1)
  pending.resolve([])
  await flush()
  assert.equal(state.loading, false)
  await tick(599)
  assert.equal(calls, 1)
  await tick(1)
  assert.equal(calls, 2)
  companionActivities.value = [{ ...chat, detail: 'another token', updatedAt: 9999 }]
  await flush()
  assert.equal(state.items[0].time, 9999)
  await tick(700)
  assert.equal(calls, 2)
  companionActivities.value = [{ ...chat, attention: 'password' }]
  await flush()
  await tick(300)
  companionActivities.value = []
  await flush()
  await tick(300)
  assert.equal(calls, 3)
  assert.equal(state.state, 'idle')
})

test('failed IPC retains only the last good data for that source and clears the warning on recovery', async t => {
  let phase = 0
  const { state } = mountWork(t, {
    listConversationTasks () {
      if (phase === 1) throw Error('unavailable')
      return Promise.resolve(phase === 0 ? [task] : [])
    },
    listScheduledTasks: async () => {
      if (phase === 2) throw Error('unavailable')
      return phase === 1 ? [schedule] : []
    }
  })
  await flush()
  assert.equal(state.items.length, 1)
  phase = 1
  await state.refresh()
  assert.equal(state.incomplete, true)
  assert.equal(state.items.length, 2)
  phase = 2
  await state.refresh()
  assert.equal(state.incomplete, true)
  assert.deepEqual(state.items.map(item => item.key), ['report:daily'])
  phase = 3
  await state.refresh()
  assert.equal(state.incomplete, false)
  assert.deepEqual(state.items, [])
})

test('polling pauses while hidden, refreshes on return and ignores results after disposal', async t => {
  let calls = 0
  const pending = Promise.withResolvers()
  const { state, app, document, tick, setHidden } = mountWork(t, {
    listConversationTasks: async () => ++calls === 1 ? [] : pending.promise
  }, true)
  await flush()
  assert.equal(calls, 0)
  setHidden(false)
  await flush()
  assert.equal(calls, 1)
  setHidden(true)
  companionActivities.value = [chat]
  await flush()
  await tick(31000)
  assert.equal(calls, 1)
  setHidden(false)
  await flush()
  assert.equal(calls, 2)
  assert.equal(document.listenerCount(), 1)
  app.unmount()
  assert.equal(document.listenerCount(), 0)
  pending.resolve([task])
  await flush()
  assert.equal(state.items[0].key, 'conversation:review')
  await tick(31000)
  assert.equal(calls, 2)
})
