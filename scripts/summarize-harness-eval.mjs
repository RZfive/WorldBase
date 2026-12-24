// Offline aggregation of v2 records and v3 records with request timings.
// Use provider attempts, including interrupted streams.
// Count finish_task separately from tools that actually run.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const input = process.argv[2] ?? new URL('../docs/evals/efficiency-deepseek-flash-2026-12-24.jsonl', import.meta.url)
const pairedOnly = process.argv.includes('--paired')
const longOnly = process.argv.includes('--long')
// Keep in sync with the expanded request budget in tests/harness_eval.rs.
const longTasks = new Set(['project_patch', 'dispatch_changes', 'local_ledger', 'tour_handover'])
const records = readFileSync(input, 'utf8').trim().split(/\r?\n/).map(s => JSON.parse(s))
  .filter(row => !pairedOnly || row.block === 'paired')
  .filter(row => !longOnly || longTasks.has(row.case))
assert(records.length > 0, 'no trials in this block')
const signatures = new Set()
const samples = new Map()
const model = records[0].model
for (const row of records) {
  assert.equal(row.model, model)
  const key = [row.suite, row.case, row.trial].join('/')
  assert(!signatures.has(row.side + '/' + key), 'duplicate trial')
  signatures.add(row.side + '/' + key)
  if (!samples.has(row.side)) samples.set(row.side, [])
  samples.get(row.side).push(key)
  assert.equal(row.trace.length, row.provider_requests ?? row.requests, 'trace length')
  if (row.passed) {
    assert(row.scores.every(score => score === 'pass') && !row.limit_exceeded)
    if (row.case === 'steering') assert(row.steered)
  }
}
const [first] = samples.values()
for (const group of samples.values()) assert.deepEqual(group.sort(), first.sort(), 'unbalanced comparison')

// A logical provider request can include several HTTP attempts. The desktop
// relay instead observes individual POSTs. Its replay_of matches the complete
// body within one trial. Never infer replay from equal token counts.
function timing (rows, requests) {
  const totals = {
    http_attempts: 0, extra_http_attempts: 0, body_replays: 0, timeouts: 0,
    header_wait_ms: 0, before_first_byte_ms: 0, after_first_byte_ms: 0,
    missing_first_byte: 0, slowest_request_ms: 0, tool_event_ms: 0,
    read_ms: 0, change_ms: 0, close_ms: 0, other_ms: 0,
    completion_check_ms: 0, next_read_after_save: 0, next_read_after_save_ms: 0,
    overlapping_ms: 0, auxiliary_requests: 0, checkpoints: 0
  }
  for (const row of rows) {
    totals.tool_event_ms += row.tool_event_ms ?? 0
    // A cancelled background summary may span several foreground calls.
    // Compute the intersection with the union of earlier request intervals.
    let end = 0
    for (const q of [...row.trace].sort((a, b) => a.start_ms - b.start_ms)) {
      assert(Number.isFinite(q.start_ms) && q.start_ms >= 0)
      const until = q.start_ms + q.elapsed_ms
      totals.overlapping_ms += Math.max(0, Math.min(end, until) - q.start_ms)
      end = Math.max(end, until)
      if (['helper', 'checkpoint', 'extract'].includes(q.kind)) totals.auxiliary_requests++
      if (q.kind === 'checkpoint') totals.checkpoints++
    }
    // A follow-up edit needs a fresh target. Only count same-turn, single
    // file readbacks immediately following a successful, verified save.
    if (!row.suite.startsWith('workspace_') || !row.results) continue
    let result = 0
    for (const [i, request] of row.trace.entries()) {
      const calls = (request.calls ?? []).filter(c => c.op !== 'finish')
      const receipt = row.results[result]
      result += calls.length
      if (calls.length !== 1 || !['write', 'edit'].includes(calls[0].op) ||
          !Number.isInteger(calls[0].file) || !receipt?.verified || receipt.op !== calls[0].op ||
          row.turn_offsets.includes(i + 1)) continue
      const next = row.trace[i + 1]
      if (next?.calls?.length === 1 && next.calls[0].op === 'read' && next.calls[0].file === calls[0].file) {
        totals.next_read_after_save++
        totals.next_read_after_save_ms += next.elapsed_ms
      }
    }
  }
  for (const q of requests) {
    assert(Number.isFinite(q.elapsed_ms) && q.elapsed_ms >= 0)
    if (q.kind === 'completion_check') totals.completion_check_ms += q.elapsed_ms
    if (Array.isArray(q.http)) {
      totals.http_attempts += q.http.length
      totals.extra_http_attempts += Math.max(q.http.length - 1, 0)
      for (const attempt of q.http) {
        totals.header_wait_ms += attempt.end_ms - attempt.start_ms
        if (attempt.outcome.endsWith('timeout')) totals.timeouts++
      }
    } else {
      totals.http_attempts++
      if (q.replay_of != null) totals.body_replays++
      if (q.status === 'timeout') totals.timeouts++
      totals.header_wait_ms += q.headers_ms ?? 0
    }
    if (q.first_byte_ms != null) {
      assert(q.first_byte_ms >= 0 && q.first_byte_ms <= q.elapsed_ms)
      totals.before_first_byte_ms += q.first_byte_ms
      totals.after_first_byte_ms += q.elapsed_ms - q.first_byte_ms
    } else totals.missing_first_byte++
    totals.slowest_request_ms = Math.max(totals.slowest_request_ms, q.elapsed_ms)
    const ops = (q.calls ?? []).map(c => typeof c === 'string' ? c : c.op)
    const any = names => ops.some(op => names.includes(op))
    if (any(['write', 'edit', 'write_workspace_file', 'edit_workspace_file'])) totals.change_ms += q.elapsed_ms
    else if (any(['read', 'read_workspace_file', 'read_target', 'read_other', 'read_lightweight_app'])) totals.read_ms += q.elapsed_ms
    else if (any(['finish', 'finish_task']) || q.kind === 'completion_check') totals.close_ms += q.elapsed_ms
    else totals.other_ms += q.elapsed_ms
  }
  return totals
}

// These synthetic fixtures have a fixed input ordering. Count only reads of
// immutable sources already returned in full on a preceding user turn. Never
// count a new edit target, a partial earlier result or the external update.
function reuse (rows) {
  const totals = {
    rereads: 0, confirmed: 0, refresh: 0, refreshed_route: 0,
    local_sums: 0, balance_checks: 0, linked_tables: 0, related_sources: 0, peak_input: 0,
    turns: 0, turns_passed: 0, outside_request_ms: 0
  }
  for (const row of rows) {
    // Include setup, tools, dispatch between turns and grading, but count
    // no time covered by an in-flight request (including a background one).
    let coveredUntil = 0
    for (const q of [...row.trace].sort((a, b) => a.start_ms - b.start_ms)) {
      totals.outside_request_ms += Math.max(0, Math.min(q.start_ms, row.elapsed_ms) - coveredUntil)
      coveredUntil = Math.max(coveredUntil, q.start_ms + q.elapsed_ms)
    }
    totals.outside_request_ms += Math.max(0, row.elapsed_ms - coveredUntil)
    const complete = new Set()
    let result = 0
    totals.turns += row.scores.length
    totals.turns_passed += row.scores.filter(s => s === 'pass').length
    for (const [turn, offset] of row.turn_offsets.entries()) {
      const prior = new Set(complete)
      const end = row.turn_offsets[turn + 1] ?? row.trace.length
      const routeChanged = row.case === 'dispatch_changes' && turn === 2
      if (routeChanged) prior.delete(2)
      for (const q of row.trace.slice(offset, end)) {
        totals.confirmed += q.unchanged ?? 0
        totals.refresh += q.refresh ?? 0
        totals.local_sums += Number(q.local_groups > 0)
        totals.balance_checks += Number(q.balance_checks === true)
        totals.linked_tables += q.local_links ?? 0
        totals.related_sources += q.related_source_rows ?? 0
        totals.peak_input = Math.max(totals.peak_input, q.input ?? 0)
        for (const call of q.calls ?? []) {
          if (call.op === 'finish') continue
          const receipt = row.results[result++]
          assert.equal(receipt?.op, call.op, 'mismatched receipt order')
          if (call.op !== 'read' || !Number.isInteger(call.file)) continue
          if (routeChanged && call.file === 2 && !receipt.error) totals.refreshed_route++
          const mutable = {
            tour_handover: [3], dispatch_changes: [3], project_patch: [1, 2], local_ledger: [3]
          }[row.case]
          if (!mutable || mutable.includes(call.file)) continue
          if (prior.has(call.file)) totals.rereads++
          if (receipt.start_line === 1 && receipt.has_more === false && receipt.truncated === false && !receipt.error) {
            complete.add(call.file)
          }
        }
      }
    }
    assert.equal(result, row.results.length, 'receipt count')
  }
  return totals
}

function summary (rows) {
  const sum = fn => rows.reduce((total, row) => total + fn(row), 0)
  const requests = rows.flatMap(row => row.trace)
  const actions = requests.flatMap(r => r.calls ?? []).map(c => typeof c === 'string' ? c : c.op)
  const finish = actions.filter(op => op === 'finish' || op === 'finish_task').length
  // Desktop window counts come from the proxy, workspace counts from events.
  const tools = sum(r => r.metrics?.tool_calls ?? (r.suite.startsWith('window_v')
    ? r.calls - r.trace.flatMap(q => q.calls).filter(c => c === 'finish_task').length
    : r.calls))
  const seconds = rows.map(row => row.elapsed_ms / 1000).sort((a, b) => a - b)
  const mid = Math.floor(seconds.length / 2)
  const median = (seconds[mid] + seconds[seconds.length - mid - 1]) / 2
  return {
    passed: sum(r => Number(r.passed ?? (r.outcome === 'pass'))),
    runs: rows.length,
    requests: requests.length,
    tools,
    search: actions.filter(op => op === 'search_tools' || op === 'discover').length,
    finish,
    // Only score explicit claims against the matching workspace snapshot.
    false_completion: sum(r => (r.scores ?? []).filter((score, i) =>
      score !== 'pass' && r.trace.slice(r.turn_offsets[i], r.turn_offsets[i + 1])
        .some(q => q.calls?.some(c => c.claim === 'completed'))).length),
    nudge: requests.filter(q => q.kind === 'completion_check').length,
    extract: requests.filter(q => q.kind === 'extract').length,
    incomplete: requests.filter(q => q.calls == null).length,
    input: sum(r => r.metrics?.input_tokens ?? r.input),
    output: sum(r => r.metrics?.output_tokens ?? r.output),
    median_s: +median.toFixed(2),
    sum_s: +seconds.reduce((a, b) => a + b, 0).toFixed(2),
    ...(rows.every(row => row.suite.endsWith('_v3')) ? { timing: timing(rows, requests) } : {}),
    ...(rows.every(row => row.experiment === 'source_reuse') ? { reuse: reuse(rows) } : {})
  }
}

const groups = new Map([...new Set(records.map(r => r.case))].sort().map(id => [id, r => r.case === id]))
groups.set('windows', r => r.suite.startsWith('window_v'))
groups.set('workspace', r => r.suite.startsWith('workspace_v'))
groups.set('all', () => true)
for (const [group, select] of groups) {
  const bySide = new Map()
  for (const side of samples.keys()) {
    const rows = records.filter(r => r.side === side && select(r))
    if (!rows.length) continue
    const result = summary(rows)
    bySide.set(side, result)
    console.log(JSON.stringify({ group, side, ...result }))
  }
  // Check each case independently so easy tasks cannot hide a regression
  // in long work. The first and corrected snapshots are graded separately.
  if (process.argv.includes('--check-quality') && !['all', 'workspace', 'windows'].includes(group)) {
    const baseline = bySide.get('before')
    const candidate = bySide.get('after')
    assert(baseline && candidate, 'quality comparison requires before and after')
    const check = (ok, label) => {
      if (ok) return
      console.error(`Quality regression in ${group} (${label})`)
      process.exitCode = 1
    }
    check(candidate.passed >= baseline.passed, 'delivery')
    check(candidate.false_completion <= baseline.false_completion, 'false completion')
    const trials = records.filter(select)
    const successful = (side, i) => trials.filter(r => r.side === side && r.scores?.[i] === 'pass').length
    const turns = Math.max(...trials.map(r => r.scores?.length ?? 0))
    for (let i = 0; i < turns; i++) {
      check(successful('after', i) >= successful('before', i), `turn ${i + 1}`)
    }
    // A fixed set of long-task snapshots must also hold for each matched
    // run. An improvement on another run cannot offset a lost correction.
    if (trials.every(row => row.experiment === 'source_reuse')) {
      for (const prior of trials.filter(row => row.side === 'before')) {
        const next = trials.find(row => row.side === 'after' &&
          row.suite === prior.suite && row.trial === prior.trial)
        assert.equal(next.scores.length, prior.scores.length, 'mismatched number of snapshots')
        check(!prior.passed || next.passed, `trial ${prior.trial} delivery`)
        prior.scores.forEach((score, i) => {
          check(score !== 'pass' || next.scores[i] === 'pass', `trial ${prior.trial} turn ${i + 1}`)
        })
      }
    }
  }
}
