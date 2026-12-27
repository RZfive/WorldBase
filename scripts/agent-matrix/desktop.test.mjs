import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { desktopSummary, project } from './desktop.mjs'
import { requestBody } from './run-desktop.mjs'

test('desktop runs accept the declared model and file tools only, retaining stream usage', () => {
  const input = () => ({ model: 'deepseek-v4.1-flash', messages: [], stream: true, max_completion_tokens: 24576,
    tools: [{ type: 'function', function: { name: 'read_workspace_file' } }] })
  const body = requestBody(input())
  assert.equal(body.max_tokens, 8192)
  assert.equal(body.max_completion_tokens, undefined)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(requestBody({ ...input(), stream: false, tools: undefined }).stream_options, undefined)
  assert.throws(() => requestBody({ ...input(), model: 'different' }))
  assert.throws(() => requestBody({ ...input(), tools: [{ type: 'function', function: { name: 'shell' } }] }))
  assert.throws(() => requestBody({ ...input(), messages: null }))
})

const ids = ['reconcile', 'correction', 'segmented_read', 'project_conventions', 'tour_handover',
  'steering', 'beyond_preview', 'stocktake', 'project_patch', 'dispatch_changes', 'local_ledger']
const counts = [1, 2, 1, 1, 2, 1, 1, 1, 2, 3, 2]
const sample = i => ({
  case: ids[i], trial: 1, model: 'deepseek-v4.1-flash', suite: 'workspace_v3', protocol: 'openai-chat',
  requested_effort: null, passed: true, scores: Array(counts[i]).fill('pass'), elapsed_ms: 100,
  steered: ids[i] === 'steering', limit_exceeded: false, provider_requests: counts[i],
  turn_offsets: Array.from({ length: counts[i] }, (_, t) => t),
  trace: Array.from({ length: counts[i] }, () => ({
    kind: 'main', status: 'completed', input: 1000, output: 500, cached_input: 600, messages: 'omit'
  })),
  results: [{ file: 'omit' }]
})
const cohort = () => ids.map((_, i) => project(sample(i)))

test('published desktop numbers cover every intermediate and final delivery', () => {
  const file = 'agent-desktop-c30-2026-12-26.jsonl'
  const rows = readFileSync(new URL('../../docs/evals/' + file, import.meta.url), 'utf8').trim().split('\n').map(JSON.parse)
  const { total, table } = desktopSummary(rows)
  assert.deepEqual(total, { passed: 11, turns: 17, requests: 65, unmetered: 0, input: 279320, output: 16565, cached: 230912 })
  const report = readFileSync(new URL('../../benchmarks/results/agent-reliability.md', import.meta.url), 'utf8')
  assert.ok(report.includes(table) && report.includes(file))
})

test('desktop aggregation preserves every required turn and excludes unreported background usage', () => {
  const rows = cohort()
  assert.ok(!JSON.stringify(rows).includes('omit'))
  rows[1].steps.push({ kind: 'checkpoint', status: 'incomplete', input: null, output: null, cached: null })
  rows[1].passed = false
  rows[1].scores[0] = 'wrong_artifact'
  assert.deepEqual(desktopSummary(rows).total,
    { passed: 10, turns: 16, requests: 18, unmetered: 1, input: 17000, output: 8500, cached: 10200 })
  rows[1].passed = true
  assert.throws(() => desktopSummary(rows))
})

test('desktop checks reject missing work, replay scores, extraneous text and broken totals', () => {
  assert.throws(() => project({ ...sample(0), model: 'replay' }))
  assert.throws(() => project({ ...sample(0), provider_requests: 3 }))
  assert.throws(() => desktopSummary(cohort().slice(1)))
  for (const edit of [
    rows => { rows[0].task = rows[1].task },
    rows => { rows[5].steered = false },
    rows => { rows[0].scores = ['pass', 'pass'] },
    rows => { rows[1].offsets = [0, 0] },
    rows => { rows[0].steps[0].cached = 1001 },
    rows => { rows[1].steps[0].input = null },
    rows => { rows[0].notes = 'omit' },
    rows => { rows[0].steps[0].content = 'omit' },
    rows => { rows[0].limitExceeded = true }
  ]) {
    const rows = cohort()
    edit(rows)
    assert.throws(() => desktopSummary(rows))
  }
})

test('every published c47 desktop turn and its outcome is reproducible', () => {
  const file = 'agent-desktop-c47-2026-12-26.jsonl'
  const rows = readFileSync(new URL('../../docs/evals/' + file, import.meta.url), 'utf8').trim().split('\n').map(JSON.parse)
  const { total, table } = desktopSummary(rows)
  const report = readFileSync(new URL('../../benchmarks/results/agent-reliability.md', import.meta.url), 'utf8')
  assert.equal(rows.length, 11)
  assert.ok(report.includes(table) && report.includes(file))
  assert.ok(report.includes('C47 通过 **' + total.passed + '/11 组、' + total.turns + '/17 个交付节点**'))
})
