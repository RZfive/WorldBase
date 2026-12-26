// The Rust integration suite exercises chat.send across turns. It has a
// different contract from the one-shot CLI comparison and a separate ledger.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const turns = {
  reconcile: 1, correction: 2, segmented_read: 1, project_conventions: 1,
  tour_handover: 2, steering: 1, beyond_preview: 1, stocktake: 1,
  project_patch: 2, dispatch_changes: 3, local_ledger: 2
}
const long = new Set(['tour_handover', 'project_patch', 'dispatch_changes', 'local_ledger'])
const grades = new Set(['pass', 'wrong_artifact', 'changed_input', 'extra_artifact', 'missing_artifact',
  'missing_or_invalid_project', 'invalid_constant', 'wrong_price', 'missing_steer', 'stale_write',
  'event_loss', 'unexpected_request', 'run_error', 'abnormal_stop', 'timeout'])
const statuses = new Set(['completed', 'incomplete', 'send_error', 'stream_error'])
const kinds = new Set(['main', 'checkpoint', 'completion_check', 'extract', 'helper'])
const count = n => Number.isSafeInteger(n) && n >= 0

// Copy only fixed classifications and numbers. A background request may
// stop before a usage frame arrives. Do not assign it a zero token count.
export function project (raw) {
  assert.equal(raw.suite, 'workspace_v3')
  assert.equal(raw.trial, 1)
  assert.equal(raw.model, 'deepseek-v4.1-flash')
  assert.equal(raw.protocol, 'openai-chat')
  assert.equal(raw.requested_effort, null)
  assert.equal(raw.provider_requests, raw.trace.length)
  const steps = raw.trace.map(step => ({
    kind: step.kind, status: step.status, input: step.input ?? null,
    output: step.output ?? null, cached: step.cached_input ?? null
  }))
  return { task: raw.case, model: raw.model, protocol: raw.protocol, passed: raw.passed,
    scores: raw.scores, offsets: raw.turn_offsets, steered: raw.steered, limitExceeded: raw.limit_exceeded,
    elapsedMs: raw.elapsed_ms, steps }
}

// Rebuild each task score from the intermediate states. A later revision
// cannot erase a failed first delivery, even if the final file is correct.
export function desktopSummary (rows) {
  const remaining = new Set(Object.keys(turns))
  const lines = []
  const total = { passed: 0, turns: 0, requests: 0, unmetered: 0, input: 0, output: 0, cached: 0 }
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['elapsedMs', 'limitExceeded', 'model', 'offsets', 'passed',
      'protocol', 'scores', 'steered', 'steps', 'task'])
    assert.ok(remaining.delete(r.task))
    assert.equal(r.model, 'deepseek-v4.1-flash')
    assert.equal(r.protocol, 'openai-chat')
    assert.equal(typeof r.limitExceeded, 'boolean')
    assert.equal(typeof r.steered, 'boolean')
    assert.ok(count(r.elapsedMs))
    assert.ok(Array.isArray(r.steps) && r.steps.length > 0 && r.steps.length <= (long.has(r.task) ? 24 : 12))
    assert.ok(Array.isArray(r.scores) && r.scores.length > 0 && r.scores.length <= turns[r.task])
    assert.ok(r.scores.every(code => grades.has(code)))
    assert.ok(Array.isArray(r.offsets) && r.offsets.length === r.scores.length && r.offsets[0] === 0)
    assert.ok(r.offsets.every((n, i) => count(n) && n < r.steps.length && (!i || n > r.offsets[i - 1])))
    const passes = r.scores.filter(s => s === 'pass').length
    const passed = passes === turns[r.task] && !r.limitExceeded
    assert.equal(passed, r.passed)
    if (passed && r.task === 'steering') assert.equal(r.steered, true)
    total.passed += Number(passed)
    total.turns += passes
    let tokens = 0
    let unknown = 0
    for (const step of r.steps) {
      assert.deepEqual(Object.keys(step).sort(), ['cached', 'input', 'kind', 'output', 'status'])
      assert.ok(kinds.has(step.kind) && statuses.has(step.status))
      total.requests++
      if (step.status !== 'completed') {
        assert.deepEqual([step.input, step.output, step.cached], [null, null, null])
        total.unmetered++
        unknown++
        continue
      }
      assert.ok([step.input, step.output, step.cached].every(count))
      assert.ok(step.input > 0 && step.cached <= step.input)
      tokens += step.input + step.output
      for (const k of ['input', 'output', 'cached']) total[k] += step[k]
    }
    lines.push('| ' + [r.task, passes + '/' + turns[r.task], passed ? '通过' : '未通过',
      r.steps.length, unknown, tokens.toLocaleString('en-US')].join(' | ') + ' |')
  }
  assert.equal(remaining.size, 0)
  return { total, table: lines.join('\n') }
}

if (process.argv[1] === import.meta.filename) {
  const converting = process.argv[2] === '--project'
  const text = readFileSync(converting ? 0 : process.argv[2], 'utf8')
  const rows = converting
    ? text.split(/\r?\n/).filter(s => s.startsWith('harness_eval ')).map(s => project(JSON.parse(s.slice(13))))
    : text.trim().split(/\r?\n/).map(JSON.parse)
  const { total, table } = desktopSummary(rows)
  if (converting) for (const row of rows) console.log(JSON.stringify(row))
  else {
    console.log(table)
    console.log(total)
  }
}
