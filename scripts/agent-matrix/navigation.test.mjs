import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { model } from './relay.mjs'
import { signals } from './run-navigation.mjs'
import { builds, check, config, directory, groups, schedule, select, signalsTable, table } from './navigation.mjs'

test('the two request limits use the same five tasks, two builds and controls, with fresh pairs', () => {
  const jobs = schedule()
  const { records, ...published } = JSON.parse(readFileSync(new URL('../../' + directory + 'manifest.json', import.meta.url)))
  assert.deepEqual(config(), published)
  assert.deepEqual(published.limits.map(l => l.requests), [10, 24])
  assert.equal(jobs.length, 40)
  for (let i = 0; i < jobs.length; i += 2) {
    const [a, b] = jobs.slice(i, i + 2)
    for (const key of ['task', 'build', 'group']) assert.equal(a[key], b[key])
    assert.notEqual(a.agent, b.agent)
    assert.ok([a.agent, b.agent].includes('worldbase'))
  }
  for (const group of groups) {
    for (const key of [...builds, 'pi', 'opencode']) {
      const block = jobs.filter(j => j.group === group && j.label === key)
      assert.equal(new Set(block.map(j => j.task)).size, 5)
    }
  }
})

test('navigation observations count each fresh indication once and ignore file bodies and replayed context', () => {
  const none = { plan: false, definition: false, clipped: false, changes: false }
  const reply = { role: 'assistant', content: '' }
  const note = { role: 'user', content: '[WB_LOCAL_REQUEST_ANNOTATIONS] caption\n' +
      JSON.stringify({ tool_result_annotations: [{ fields: { inspection_review: { estimated_remaining_including_next: 9 } } }] }) }
  const result = o => ({ role: 'tool', content: JSON.stringify(o) })
  const hint = { start_line: 12, max_lines: 6 }
  const one = result({ output_mode: 'content', matches: [{ read_definition: hint }] })
  const two = result({ output_mode: 'content', outputTruncated: true, files_with_context: [{ read_definition_by_line: { 12: hint } }] })
  assert.deepEqual(signals([note, one]), none)
  assert.deepEqual(signals([reply, one, one, note]), { ...none, plan: true, definition: true })
  assert.deepEqual(signals([reply, one, note, reply, two]), { ...none, definition: true, clipped: true })
  assert.deepEqual(signals([reply, result({ change_review: { read_ranges: [hint] } })]), { ...none, changes: true })
  assert.deepEqual(signals([reply, result({ content: note.content }), { role: 'tool', content: '{}\n' + one.content }]), none)
})

test('usage, attempt order, scope of counters and peer selection are checked independently', () => {
  const jobs = schedule()
  const observed = []
  const rows = jobs.map(({ task, agent }, position) => {
    if (agent === 'worldbase') observed.push({ position, plan: 0, definition: 0, clipped: 0, changes: 0 })
    const step = { protocol: 'chat', http: 200, input: 300, cached: 100, output: 70 }
    const attempt = { status: 'ok', elapsedMs: 9, budget: null, requests: 1, steps: [step], over: false,
      maxOutput: 32768, input: 300, cached: 100, output: 70, grade: 'pass' }
    return { task, agent, model, domain: 'coding', attempts: [attempt] }
  })
  const checked = check(rows, observed)
  assert.equal(table(checked).split('\n').length, 8)
  assert.equal(signalsTable(checked).split('\n').length, 4)
  for (const group of groups) for (const build of builds) {
    assert.equal(select(checked, group, build).length, 15)
  }
  check(rows.slice(0, 2), observed.slice(0, 1), true)
  assert.throws(() => check(rows.slice(0, -1), observed, true))
  assert.throws(() => check(rows, observed.toReversed()))
  assert.throws(() => check(rows, [{ ...observed[0], plan: 2 }, ...observed.slice(1)]))
  assert.throws(() => check(rows, [{ ...observed[0], text: 'must not appear' }, ...observed.slice(1)]))
  rows[0].attempts[0].steps[0].cached++
  assert.throws(() => check(rows, observed))
})
