import assert from 'node:assert/strict'
import test from 'node:test'
import { briefResults } from '../src/main/ai/companion-brief.ts'
import { briefContextRequest, briefInput, readBrief } from '../src/renderer/components/companion/work-brief.ts'
import { collectWork } from '../src/renderer/components/companion/activity.ts'

const now = new Date().toISOString()
const empty = { conversations: [], handoffs: [], reports: [], bots: [], incomplete: false }
const owner = 'wb-companion-private'
const daily = { id: 'daily', reportId: 'run-1' }
const scheduler = {
  listTasks: () => [{ id: daily.id, title: 'Daily', lastReportId: daily.reportId }],
  getReport: id => ({
    id, taskId: daily.id, status: 'completed', prompt: 'private-prompt', summary: 'Short version',
    outputText: 'Six packages passed. token=private-key ' + 'A'.repeat(950) + ' Keep the old link?',
    thinkingText: 'private-thinking', resultText: 'Shorter', progress: [{ detail: 'private-details' }]
  })
}
const goals = { listGoals: () => [], getSnapshot: () => ({ runs: [] }) }

test('brief keeps precise deliverables with a bounded ending and strips sensitive or hidden task data', () => {
  const result = briefResults({ reports: [daily], bots: [] }, scheduler, goals)
  assert.equal(result.incomplete, false)
  assert.match(result.reports[0].result, /^Six packages passed/)
  assert.match(result.reports[0].result, /Keep the old link\?$/)
  assert.ok(result.reports[0].result.length <= 800)
  assert.doesNotMatch(JSON.stringify(result), /private-|Short version|Shorter/)
  for (const changes of [{ hidden: true }, { lastReportId: 'stale' }, { title: '[LongTermGoal] Hidden' }]) {
    const invisible = { ...scheduler, listTasks: () => [{ ...scheduler.listTasks()[0], ...changes }] }
    assert.deepEqual(briefResults({ reports: [daily], bots: [] }, invisible, goals).reports, [])
  }
  for (const changes of [{ id: 'another' }, { taskId: 'foreign' }, { status: 'running' }]) {
    const wrong = { ...scheduler, getReport: id => ({ ...scheduler.getReport(id), ...changes }) }
    assert.deepEqual(briefResults({ reports: [daily], bots: [] }, wrong, goals).reports, [])
  }
})

test('recent Bot results are available after reading a notification and do not cross a target change', () => {
  const bot = { id: 'release', title: 'Release', lastRunAt: now, lastRunStatus: 'completed' }
  const run = { goalId: bot.id, scheduledReportId: 'receipt', startedAt: now, status: 'completed',
    resultText: 'Product is ready', thinkingText: 'private-thinking' }
  const data = { listGoals: () => [bot], getSnapshot: () => ({ runs: [{ ...run, goalId: 'foreign', resultText: 'private' }, run] }) }
  const snapshot = briefResults({ reports: [], bots: [] }, scheduler, data)
  assert.equal(snapshot.bots.length, 1)
  assert.equal(snapshot.bots[0].result, 'Product is ready')
  assert.doesNotMatch(JSON.stringify(snapshot), /private/)
  assert.deepEqual(briefResults({ reports: [], bots: [{ id: bot.id, reportId: 'wrong' }] }, scheduler, data).bots, [])
  const updated = { ...data, listGoals: () => [{ ...bot, targetChangedAt: now }] }
  assert.deepEqual(briefResults({ reports: [], bots: [] }, scheduler, updated).bots, [])
  const missing = briefResults({ reports: [daily], bots: [] }, { ...scheduler, getReport () { throw new Error() } }, data)
  assert.equal(missing.incomplete, true)
  assert.equal(missing.bots.length, 1)
})

test('the request uses precise local references while the provider only sees selected answer and result excerpts', () => {
  const task = { taskId: 'private-handoff', sourceId: owner, conversationId: 'private-destination',
    targetTitle: 'Compare', sourceTitle: 'Companion', createdAt: now, status: 'completed' }
  const rows = collectWork([], [task, { ...task, taskId: 'private-other', sourceId: 'other' }], [
    { id: daily.reportId, taskId: daily.id, taskTitle: 'Daily', startedAt: now, status: 'completed' }
  ])
  const refs = briefContextRequest(owner, rows)
  assert.deepEqual(refs.handoffs, [{ taskId: task.taskId, conversationId: task.conversationId }])
  assert.deepEqual(refs.reports, [daily])
  const context = { ...empty, ...briefResults(refs, scheduler, goals), handoffs: [{ taskId: task.taskId, result: 'Version is 2.1.3' }] }
  const input = briefInput(rows, 'en-US', {}, context)
  assert.doesNotMatch(input.request.selection, /private-|run-1/)
  assert.match(input.request.selection, /Six packages passed/)
  assert.match(input.request.selection, /Version is 2.1.3/)
  assert.equal(input.rows.filter(row => row.result === 'Version is 2.1.3').length, 1)
  assert.ok(rows.every(row => !row.result))
  const changed = briefInput(rows, 'en-US', {}, { ...context, reports: [{ ...daily, result: 'Updated' }] })
  assert.notEqual(input.key, changed.key)
})

test('findings and source-backed decisions survive with zero unread records and drop resolved or invented ones', () => {
  const context = { ...empty, conversations: [{ id: 'private-source', title: 'Release', updatedAt: now,
    turns: [{ user: 'Check', assistant: 'Decide whether to include Linux.' },
      { user: 'Linux included', assistant: 'Please confirm the release date.' }] }] }
  const { request, rows } = briefInput([], 'en-US', {}, context)
  assert.match(request.selection, /Please confirm the release date/)
  assert.doesNotMatch(request.selection, /private-source/)
  const answer = JSON.stringify({ recent: 'Package review', conclusions: 'Linux included.', actions: [
    { number: 1, text: 'Decide Linux support', quote: 'Decide whether to include Linux' },
    { number: 1, text: 'Approve rollout', quote: 'Approve the rollout' },
    { number: 1, text: 'Set a release date', quote: 'confirm the release date' }
  ] })
  const brief = readBrief(answer, rows)
  assert.equal(brief.conclusions, 'Linux included.')
  assert.equal(brief.actions.length, 1)
  assert.equal(brief.actions[0].text, 'Set a release date')
  assert.equal(brief.actions[0].row.target.id, 'private-source')
})
