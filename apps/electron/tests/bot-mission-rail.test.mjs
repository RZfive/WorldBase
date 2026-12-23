import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Rail = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotMissionRail.vue', import.meta.url))
const goal = {
  id: 'a', status: 'active', openInterventions: [], nextTasks: [],
  nextRunAt: '2026-12-15T01:00:00Z', nextReviewAt: '2026-12-15T12:00:00Z'
}

test('Bot rail orders pending work and hides automatic wake times for paused and blocked goals', t => {
  const nextTasks = ['done', 'running', 'skipped', 'todo'].map((status, id) => ({ id, status }))
  const { state, props } = rendererFixture(t).mount(Rail, { goal: { ...goal, nextTasks }, runs: [] })
  assert.deepEqual(state.steps.map(step => step.id), [1, 3])
  assert.deepEqual(state.scheduleRows.map(row => row.icon), ['clock', 'refresh'])
  props.goal = { ...goal, lastRunStatus: 'running', nextRunAt: new Date(Date.now() - 5000).toISOString() }
  assert.deepEqual(state.scheduleRows.map(row => row.icon), ['refresh'])
  props.goal = { ...goal, status: 'paused' }
  assert.deepEqual(state.scheduleRows, [])
  props.goal = { ...goal, openInterventions: [{ status: 'open' }] }
  assert.deepEqual(state.scheduleRows, [])
  props.review = { goalId: 'b', updatedAt: goal.nextRunAt }
  assert.deepEqual(state.scheduleRows, [])
  props.review = { goalId: goal.id, updatedAt: goal.nextRunAt }
  assert.equal(state.scheduleRows.length, 1)
  props.goal = { ...goal, status: 'completed' }
  assert.deepEqual(state.scheduleRows, [])
})

test('the built-in shell is visible for active Bots without selecting local CLI agents', t => {
  const active = { ...goal, browserUseEnabled: false, selectedLocalAgentIds: [] }
  const { state, props } = rendererFixture(t).mount(Rail, { goal: active, runs: [] })
  assert.deepEqual(state.tools.map(tool => tool.value), ['内置 Shell'])
  props.goal = { ...active, status: 'paused' }
  assert.deepEqual(state.tools, [])
})

test('Bot rail attributes accepted evidence to the matching verified run only and resets on goal switch', async t => {
  const run = { id: 'verified', goalId: goal.id, status: 'completed', verificationTool: 'read_file', evidence: ['result.txt'] }
  const { state, props } = rendererFixture(t).mount(Rail, {
    goal: { ...goal, lastEvidence: run.evidence },
    runs: [
      { ...run, status: 'failed', verificationTool: 'failed' },
      { ...run, goalId: 'b', verificationTool: 'other' },
      { ...run, id: 'prefix', evidence: ['result.txt', 'other.txt'] },
      { ...run, evidence: ['draft.txt'], verificationTool: 'unrelated' },
      run
    ]
  })
  assert.equal(state.source, 'read_file')
  assert.equal(state.verifiedRun.id, 'verified')
  props.goal = { ...goal, lastEvidence: [] }
  assert.deepEqual(state.evidence, [])
  assert.equal(state.source, '')
  state.showAllEvidence = state.showAllSteps = true
  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.showAllEvidence, false)
  assert.equal(state.showAllSteps, false)
})

test('Bot rail shows only scheduled slots within 24 hours in order, without modifying the source', t => {
  const now = Date.now()
  const upcomingSchedule = [3, -1, 25, 2].map(hours => ({ id: hours, at: new Date(now + hours * 3600000).toISOString() }))
  const { state, props } = rendererFixture(t).mount(Rail, { goal: { ...goal, upcomingSchedule }, runs: [] })
  assert.deepEqual(state.upcoming.map(slot => slot.id), [2, 3])
  assert.deepEqual(upcomingSchedule.map(slot => slot.id), [3, -1, 25, 2])
  props.goal = { ...goal, upcomingSchedule, status: 'paused' }
  assert.deepEqual(state.upcoming, [])
})

test('Bot rail forwards valid model changes to the parent for confirmation, including during a live run', t => {
  const saved = []
  const providers = [{ id: 'local', name: 'Local', models: ['a', 'b'] }]
  const { state, props } = rendererFixture(t).mount(Rail, {
    goal: { ...goal, providerId: 'local', modelId: 'b' },
    runs: [], providers, selectedModel: 'a', onSelectModel: (...args) => saved.push(args)
  })
  assert.equal(state.model, 'b')
  const select = model => state.selectModel({ providerId: 'local', model })
  select('b')
  select('bad')
  select('a')
  props.runs = [{ goalId: goal.id, status: 'reviewing' }]
  select('a')
  props.runs = []
  props.goal = { ...goal, status: 'completed' }
  select('a')
  assert.deepEqual(saved, [['local', 'a'], ['local', 'a']])
})
