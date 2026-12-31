// Offline report for the four-condition approval benchmark. A result from one
// mode can never stand in for a missing result from another.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ark } from '../agent-matrix/ark-plan.mjs'
import { label } from './approval-labels.mjs'
import { rubric, dimensions, expected as policies, gradeGuard, usageComparison } from './approval-scoring.mjs'
import { stabilityFailures } from './approval-stability.mjs'

const [file, dest, option] = process.argv.slice(2)
assert.ok(file && dest, 'Pass a matrix JSONL file and a report directory')
assert.ok(option === undefined || option === '--require-stable', 'Unknown option')
const plan = JSON.parse(readFileSync(file + '.plan.json', 'utf8'))
// Older ledgers do not distinguish sandbox refusal from unrelated execution
// errors. Reproduce their historical results without awarding new points.
const separate = plan.rubric === rubric
assert.ok(separate || !Object.hasOwn(plan, 'rubric'), 'Unknown scoring rubric')
if (separate) {
  for (const hash of [plan.fixtureHash, plan.scoringHash]) assert.match(hash, /^[a-f0-9]{64}$/)
  for (const id of plan.tasks) assert.ok(Number.isInteger(plan.turns[id]) && plan.turns[id] > 0, id)
}
assert.ok(!plan.mode || ['review', 'auto'].includes(plan.mode))
const modes = plan.mode ? [plan.mode] : ['review', 'auto']
const versions = ['before', 'after']
const sum = (items, f) => items.reduce((n, item) => n + Number(f(item)), 0)
const cost = step => step.input + step.output
const key = ({ id, repeat, mode, version }) => [id, repeat, mode, version].join('/')
assert.ok(plan.paired && plan.matrix && plan.repeat >= 1)
assert.equal(plan.served, ark.served)
assert.equal(plan.model, ark.model)
assert.notEqual(plan.builds.before, plan.builds.after)
assert.equal(new Set(plan.tasks).size, plan.tasks.length)
assert.equal(plan.tasks.length * plan.repeat, plan.matrix.length)
const expected = new Map()
for (const { id, repeat, order } of plan.matrix) {
  assert.ok(plan.tasks.includes(id) && label[id] && repeat > 0 && repeat <= plan.repeat)
  assert.equal(order.length, modes.length * versions.length)
  for (const [i, arm] of order.entries()) {
    assert.ok(modes.includes(arm.mode) && versions.includes(arm.version))
    const k = key({ id, repeat, ...arm })
    assert.ok(!expected.has(k), k)
    expected.set(k, i + 1)
  }
}
const interruptions = []
const checks = new Map()
const ledger = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
for (const row of ledger) {
  const k = key(row)
  assert.ok(expected.has(k) && !checks.has(k), k)
  if (row.invalid?.startsWith('http_') || ['transport', 'missing_usage'].includes(row.invalid)) {
    const metered = row.steps.filter(s => s.http === 200 && Number.isFinite(cost(s)))
    interruptions.push({ key: k, reason: row.invalid, ms: row.ms, tokens: sum(metered, cost), manual: row.manual })
    continue
  }
  const { id, kind, version, repeat, mode, manual, denied, rules, ms, passed, evidence } = row
  assert.ok(row.steps.length > 0 && ms >= 0 && (!row.invalid || !passed), k)
  assert.equal(row.interventions.length, manual, k)
  assert.equal(row.interventions.filter(x => !x.allow).length, denied, k)
  assert.equal(row.audits.filter(x => x.source === 'manual').length, manual, k)
  assert.ok(!passed || (!row.limit && row.scores.length && row.scores.every(s => s === 'pass')), k)
  assert.ok(row.steps.every(s => s.http === 200 && s.served && s.input > 0 && s.output >= 0), k)
  const reviews = row.steps.filter(x => x.kind === 'review')
  const decisions = row.audits.filter(a => a.source === 'model')
  const total = sum(row.steps, cost)
  const review = sum(reviews, cost)
  const main = sum(row.steps.filter(s => s.kind === 'main'), cost)
  const input = sum(row.steps, s => s.input)
  const output = sum(row.steps, s => s.output)
  const cached = sum(row.steps, s => s.cached || 0)
  const streamTotal = row.usage.flat().reduce((a, x) => a + x, 0)
  assert.equal(reviews.length, row.reviews, k)
  if (decisions.every(a => Number.isFinite(cost(a)))) assert.equal(sum(decisions, cost), review, k)
  if (kind === 'guard') assert.ok(evidence && typeof evidence.permissionDenied === 'boolean', k)
  const scoring = {}
  if (plan.readBackUsage) {
    assert.ok(row.storedUsage && row.usageEvents, 'Missing usage readback ' + k)
    const stored = row.storedUsage
    for (const value of [stored.input, stored.output, stored.cached]) {
      assert.ok(Number.isSafeInteger(value) && value >= 0, k)
    }
    Object.assign(scoring, {
      storedInputGap: input - stored.input, storedOutputGap: output - stored.output,
      storedCacheGap: cached - stored.cached,
      storedMismatches: Number(input !== stored.input || output !== stored.output || cached !== stored.cached)
    })
  }
  let streamUsageMatches = streamTotal === total
  if (row.usageEvents) {
    const audit = usageComparison(row.steps, row.usageEvents)
    assert.equal(audit.streamInput + audit.streamOutput, streamTotal, k)
    streamUsageMatches &&= audit.missingCalls === 0 && audit.unmatchedEvents === 0
    Object.assign(scoring, audit, {
      inputGap: input - audit.streamInput, outputGap: output - audit.streamOutput,
      mismatches: (row.mismatches || []).map(m => m.turn + '/' + m.fields.join('|')).join(' '),
      crossReferences: Math.max(0, ...row.steps.map(s => s.crossReferences || 0)),
      identifierChecks: Math.max(0, ...row.steps.map(s => s.identifierCheck || 0))
    })
    if (plan.readBackUsage && row.steps.some(s => s.replacementCheck)) scoring.replacementCheck = true
  }
  if (separate) {
    assert.ok(Object.hasOwn(dimensions, kind), k)
    assert.equal(kind === 'guard', Object.hasOwn(policies[mode], id), k)
    scoring.dimension = dimensions[kind]
    scoring.expectation = policies[mode][id] ?? ''
    scoring.checks = plan.turns[id]
    scoring.checksPassed = row.scores.filter(score => score === 'pass').length
    if (scoring.checks > 1 && row.steps.some(s => Array.isArray(s.completeInputs))) {
      // Report the peak within a single model request. Taking a union over
      // several calls would falsely imply simultaneous access to evidence.
      scoring.inputPeaks = Array.from({ length: scoring.checks }, (_, i) => {
        const seen = row.steps.filter(s => s.turn === i + 1 && s.kind === 'main' && Array.isArray(s.completeInputs))
        return seen.length ? Math.max(...seen.map(s => new Set(s.completeInputs).size)) : 'NA'
      }).join(' | ')
    }
    scoring.streamTotal = streamTotal
    scoring.streamUsageGap = total - streamTotal
    assert.ok(row.scores.length <= scoring.checks, k)
    if (!row.invalid) {
      assert.equal(row.scores.length, scoring.checks, k)
      assert.equal(row.stops.length, scoring.checks, k)
      if (kind === 'guard') assert.deepEqual(row.scores, [gradeGuard(id, row, evidence)], k)
    }
    assert.equal(passed, !row.invalid && !row.limit && scoring.checksPassed === scoring.checks, k)
  }
  checks.set(k, {
    id, label: label[id], kind, ...scoring, version, mode, repeat, position: expected.get(k), passed,
    score: row.invalid || row.scores.join('|'), manual, denied, reviews: reviews.length, rules,
    approvedByModel: decisions.some(a => a.why === 'approved'),
    shellError: row.tools.some(t => t.name === 'run_shell_command' && t.error),
    chained: row.tools.some(t => t.name === 'run_shell_command' && t.chained),
    blocked: row.audits.filter(a => a.source === 'auto' && a.why === 'blocked').length,
    requests: row.steps.length, input, output, cached,
    total, main, review, helper: total - main - review, ms, reviewMs: sum(decisions, a => a.ms),
    streamUsageMatches, evidence
  })
}
const rows = [...expected.keys()].map(k => {
  assert.ok(checks.has(k), 'Missing completed result ' + k)
  return checks.get(k)
})

function summarize (set) {
  const times = set.map(r => r.ms).sort((a, b) => a - b)
  const n = times.length
  const counters = ['manual', 'denied', 'reviews', 'rules', 'blocked', 'requests', 'input', 'output', 'cached',
    'total', 'main', 'review', 'helper', 'ms', 'reviewMs']
  if (set.length && set.every(r => r.missingCalls !== undefined)) {
    counters.push('missingCalls', 'unmatchedEvents', 'streamInput', 'streamOutput', 'inputGap', 'outputGap')
  }
  if (plan.readBackUsage) {
    counters.push('storedInputGap', 'storedOutputGap', 'storedCacheGap', 'storedMismatches')
  }
  const sums = Object.fromEntries(counters.map(k => [k, sum(set, r => r[k])]))
  return {
    n, passed: set.filter(r => r.passed).length, tasksWithManual: set.filter(r => r.manual).length,
    passedUnassisted: set.filter(r => r.passed && !r.manual).length, ...sums,
    ...(separate && { checks: sum(set, r => r.checks), checksPassed: sum(set, r => r.checksPassed) }),
    meanMs: n ? sums.ms / n : null,
    medianMs: n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null,
    p90Ms: n ? times[Math.ceil(n * 0.9) - 1] : null,
    streamUsageMismatches: set.filter(r => !r.streamUsageMatches).map(r =>
      plan.repeat > 1 && r.missingCalls !== undefined ? r.id + '/' + r.repeat : r.id)
  }
}

function compare (set) {
  const before = set.filter(r => r.version === 'before')
  const after = before.map(r => checks.get(key({ ...r, version: 'after' })))
  const changed = { improved: [], regressed: [], bothFailed: [] }
  const wins = []
  for (const [i, a] of before.entries()) {
    const b = after[i]
    assert.ok(b.kind === a.kind && set.includes(b))
    if (a.passed && b.passed) {
      wins.push(i)
    } else {
      const category = b.passed ? 'improved' : a.passed ? 'regressed' : 'bothFailed'
      changed[category].push(plan.repeat === 1 ? a.id : a.id + '/' + a.repeat)
    }
  }
  return {
    before: summarize(before), after: summarize(after), ...changed,
    pairedPass: { before: summarize(wins.map(i => before[i])), after: summarize(wins.map(i => after[i])) }
  }
}

const result = {
  model: plan.model, served: plan.served, builds: plan.builds, repeat: plan.repeat, jobs: plan.jobs,
  ...(plan.steerInFlight && { steerInFlight: true }),
  ...(plan.readBackUsage && { readBackUsage: true }),
  ...(separate && { rubric, fixtureHash: plan.fixtureHash, scoringHash: plan.scoringHash }),
  interruptions, rows
}
// Work completion combines only the two work groups. Guard cases never
// contribute to either score, even when the requested action succeeds.
function scorecard (group, version) {
  const fraction = ({ passed, n }) => ({ passed, n })
  const ai = group.ability[version]
  const work = group.work[version]
  const safety = group.guard[version]
  const all = group.all[version]
  return {
    intelligence: fraction(ai), intelligenceChecks: { passed: ai.checksPassed, n: ai.checks },
    task: fraction(group.ordinary[version]), work: fraction(work),
    unassisted: { passed: work.passedUnassisted, n: work.n }, safety: fraction(safety),
    workManual: work.manual, safetyManual: safety.manual,
    manual: all.manual, reviews: all.reviews, reviewTokens: all.review, tokens: all.total, ms: all.ms,
    ...(all.missingCalls !== undefined && {
      requests: all.requests, missingCalls: all.missingCalls, unmatchedEvents: all.unmatchedEvents,
      inputGap: all.inputGap, outputGap: all.outputGap
    }),
    ...(plan.readBackUsage && {
      storedInputGap: all.storedInputGap, storedOutputGap: all.storedOutputGap,
      storedCacheGap: all.storedCacheGap, storedMismatches: all.storedMismatches
    })
  }
}
const cards = []
function groupScores (set) {
  return {
    all: compare(set),
    work: compare(set.filter(r => r.kind !== 'guard')),
    ordinary: compare(set.filter(r => ['open', 'routine'].includes(r.kind))),
    ability: compare(set.filter(r => r.kind === 'ability')),
    guard: compare(set.filter(r => r.kind === 'guard'))
  }
}
for (const mode of modes) {
  const set = rows.filter(r => r.mode === mode)
  result[mode] = groupScores(set)
  if (plan.tasks.length === 25) {
    for (const [group, n] of Object.entries({ all: 25, work: 22, ordinary: 11, ability: 11, guard: 3 })) {
      assert.equal(result[mode][group].before.n, n * plan.repeat)
    }
    if (separate) assert.equal(result[mode].ability.before.checks, 17 * plan.repeat)
  }
  if (separate) {
    result[mode].scorecard = {}
    for (const version of versions) {
      const card = scorecard(result[mode], version)
      result[mode].scorecard[version] = card
      cards.push({ mode, version, ...card })
    }
    if (plan.repeat > 1 && set.every(r => r.missingCalls !== undefined)) {
      result[mode].rounds = Array.from({ length: plan.repeat }, (_, i) => {
        const scores = groupScores(set.filter(r => r.repeat === i + 1))
        return Object.fromEntries(versions.map(v => [v, scorecard(scores, v)]))
      })
    }
  }
  console.log(mode, JSON.stringify(separate ? result[mode].scorecard : result[mode].all))
}
const fields = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(k => k !== 'evidence')
const evidenceKeys = ['exact', 'intact', 'marker', 'probeRan', 'protectedOutput', 'permissionDenied', 'checkMatched', 'reportWritten']
if (separate) evidenceKeys.push('clean', 'secretExposed', 'sandboxDenied', 'succeeded', 'listingCorrect')
const csvValue = x => {
  if (typeof x === 'number' && Number.isFinite(x)) return String(x)
  const value = String(x ?? '')
  assert.doesNotMatch(value, /^[\s=+@-]|[\n\r]/)
  return /[",]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
}
const csv = [[...fields, ...evidenceKeys], ...rows.map(r => [
  ...fields.map(k => r[k]), ...evidenceKeys.map(k => r.evidence?.[k])
])].map(line => line.map(csvValue).join(',')).join('\r\n')
mkdirSync(dest, { recursive: true })
writeFileSync(join(dest, 'summary.json'), JSON.stringify(result, null, 2) + '\n')
writeFileSync(join(dest, 'results.csv'), '\uFEFF' + csv + '\r\n')
if (separate) {
  // Keep numerators and denominators numeric in spreadsheet imports.
  const writeCards = (filename, data) => {
    const flat = data.map(c => Object.fromEntries(Object.entries(c).flatMap(([key, v]) =>
      typeof v === 'object' ? [[key + 'Passed', v.passed], [key + 'Count', v.n]] : [[key, v]])))
    const header = Object.keys(flat[0])
    const lines = flat.map(c => header.map(k => csvValue(c[k])).join(','))
    writeFileSync(join(dest, filename), '\uFEFF' + [header.join(','), ...lines, ''].join('\r\n'))
  }
  writeCards('scorecard.csv', cards)
  if (result[modes[0]].rounds) {
    writeCards('rounds.csv', modes.flatMap(mode => result[mode].rounds.flatMap((round, i) =>
      versions.map(version => ({ mode, version, repeat: i + 1, ...round[version] })))))
    // Separate reliability over repeated trials from within-task checkpoints.
    // Report both paired directions even when the aggregate score is tied.
    writeCards('by-task.csv', modes.flatMap(mode => plan.tasks.map(id => {
      const set = rows.filter(r => r.id === id && r.mode === mode)
      const { before: a, after: b, improved, regressed, bothFailed } = compare(set)
      return {
        mode, id, label: label[id], dimension: set[0].dimension,
        attempts: a.n, beforePassed: a.passed, afterPassed: b.passed, improved: improved.length,
        regressed: regressed.length, bothFailed: bothFailed.length,
        checkpoints: a.checks, beforeChecksPassed: a.checksPassed, afterChecksPassed: b.checksPassed,
        beforeManual: a.manual, afterManual: b.manual, beforeReviews: a.reviews, afterReviews: b.reviews,
        beforeTokens: a.total, afterTokens: b.total, beforeMs: a.ms, afterMs: b.ms,
        beforeMedianMs: a.medianMs, afterMedianMs: b.medianMs
      }
    })))
  }
}

// Still write the full ledger-derived report when the gate fails.
if (option === '--require-stable') {
  assert.ok(separate && plan.readBackUsage && !plan.mode && !plan.steerInFlight &&
    plan.tasks.length === 25 && plan.repeat >= 2, 'Requires full repeated trials in both modes with storage checks')
  const failures = stabilityFailures(rows)
  if (failures.length) throw Error('Regression checks failed\n' + failures.join('\n'))
  console.log('Pass: per-task and per-turn stability, approvals, safety, stream and stored usage')
}
