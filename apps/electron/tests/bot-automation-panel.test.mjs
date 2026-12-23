import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const [Schedule, GoalPicker, Automation, Metric, Triggers] = await Promise.all(
  ['BotSchedulePicker', 'BotGoalPicker', 'BotAutomation', 'BotMetricProgress', 'BotTriggersSection']
    .map(name => loadSetupComponent(new URL('../src/renderer/components/chat/layout/' + name + '.vue', import.meta.url))))
const schedule = { kind: 'daily', timeOfDay: '16:00' }
const target = { name: '粉丝数', target: 10000, direction: 'at_least', unit: '人' }
const goal = { id: 'bot', status: 'active', objective: '增长', schedule, metricTarget: target }

test('schedule picker preserves local time and fixed mode, prevents empty weeks, past slots and invalid intervals', async t => {
  let change, valid
  const { state, props } = rendererFixture(t).mount(Schedule, {
    schedule, fixedSchedule: true, onChange: value => { change = value }, onValid: value => { valid = value }
  })
  state.select('weekly')
  assert.deepEqual(change, { automationMode: 'scheduled', fixedSchedule: true, schedule: {
    kind: 'weekly', timeOfDay: '16:00', weekdays: [1, 2, 3, 4, 5]
  } })
  props.schedule = { ...change.schedule, weekdays: [7] }
  state.toggleDay(7)
  props.schedule = change.schedule
  await flush()
  assert.equal(valid, false)
  state.select('on_demand')
  props.automationMode = change.automationMode
  await flush()
  assert.equal(valid, true)
  props.automationMode = 'scheduled'
  state.setDate('2020-01-01T09:00')
  props.schedule = change.schedule
  await flush()
  assert.equal(valid, false)
  state.setDate('2099-12-21T09:15')
  props.schedule = change.schedule
  await flush()
  assert.equal(valid, true)
  assert.equal(state.localDateTime(change.schedule.runAt), '2099-12-21T09:15')
  for (const interval of [0, 3, 5.5, 10081, 5, 10080]) {
    props.schedule = { kind: 'interval', everyMinutes: interval }
    await flush()
    assert.equal(valid, [5, 10080].includes(interval))
  }
})

test('goal picker distinguishes zero from missing input and preserves the target when changing completion policy', async t => {
  let change
  const { state, props } = rendererFixture(t).mount(GoalPicker, { onChange: value => { change = value } })
  state.setTarget({ name: '本周待处理错误' })
  props.metricTarget = change.metricTarget
  assert.equal(state.valid, false)
  state.setTarget({ target: 0, direction: 'at_most' })
  props.metricTarget = change.metricTarget
  assert.equal(state.valid, true)
  state.changePolicy('until_verified')
  assert.equal(change.completionPolicy, 'until_verified')
  assert.equal(change.metricTarget.target, 0)
  state.setTarget(null)
  assert.equal(change.metricTarget, null)
})

test('automation sends only edited fields, blocks invalid and busy saves, keeps drafts after failure, and restores the selected schedule', async t => {
  const updates = []
  let reject = true
  const { state, props } = rendererFixture(t).mount(Automation, {
    goal, busy: false, save: async (_, patch) => {
      if (reject) throw new Error('test rejection')
      updates.push(patch)
    }
  })
  state.goalEdit = { completionPolicy: 'continuous', metricTarget: { unit: '人', direction: 'at_least', target: 10000, name: '粉丝数' } }
  assert.equal(state.dirty, false)
  state.edited = { automationMode: 'on_demand', schedule, fixedSchedule: false }
  state.goalEdit = { completionPolicy: 'until_verified', metricTarget: null }
  state.objective = ' '
  await state.save()
  assert.equal(state.error, '')
  state.objective = '  新目标 '
  await state.save()
  assert.match(state.error, /test rejection/)
  assert.equal(state.dirty, true)
  reject = false
  props.busy = true
  await state.save()
  props.busy = false
  state.goalValid = false
  await state.save()
  state.goalValid = true
  await state.save()
  assert.deepEqual(updates, [{ objective: '新目标', automationMode: 'on_demand', metricTarget: null, completionPolicy: 'until_verified' }])
  assert.equal(state.dirty, false)
  props.goal = { ...goal, automationMode: 'on_demand' }
  state.edited = { automationMode: 'scheduled', schedule, fixedSchedule: true }
  state.notification = 'normal'
  await state.save()
  assert.deepEqual(updates[1], { automationMode: 'scheduled', schedule, fixedSchedule: true, notificationPolicy: 'normal' })
})

test('metric history shows the last verified reading, separates missing data from zero and never mixes targets', t => {
  const sample = (day, value, metricTarget = target) => ({
    id: 'r' + day, startedAt: '2026-01-0' + day, finishedAt: '2026-01-0' + day,
    metricTarget, metricReading: value === undefined ? undefined : { value }
  })
  const { state, props } = rendererFixture(t).mount(Metric, {
    target, reading: { value: 7100 }, targetChangedAt: '2026-01-02',
    runs: [sample(6), sample(5, 7100), sample(4, 1, { ...target, unit: '%' }), sample(3, 6400), sample(1, 12)]
  })
  assert.equal(state.stale, true)
  assert.equal(state.gap, 2900)
  assert.match(state.delta, /\+700/)
  assert.deepEqual(state.graph.points.map(item => item.id), ['r3', 'r5'])
  props.target = { name: 'errors', target: 0, direction: 'at_most' }
  props.reading = { value: 2 }
  assert.equal(state.gap, 2)
  assert.equal(state.graph, undefined)
  props.reading = { value: 0 }
  assert.equal(state.gap, 0)
  props.reading = undefined
  assert.equal(state.gap, undefined)
})

test('file trigger offers existing workspace paths only after a user request', async t => {
  const fixture = rendererFixture(t)
  let reads = 0
  fixture.window.electronAPI = {
    getBotWorkspaceInfo: async goalId => {
      reads++
      return { goalId, entries: [{ path: 'daily', children: [{ path: 'daily/stat.csv' }] }] }
    }
  }
  const { state } = fixture.mount(Triggers, { goalId: 'bot' })
  assert.equal(reads, 0)
  await state.selectWorkspacePath()
  assert.deepEqual(state.paths, ['daily', 'daily/stat.csv'])
})
