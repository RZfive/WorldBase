// Rebuild the paired tables from non-content telemetry. No model calls.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { ark } from '../agent-matrix/ark-plan.mjs'
import { label } from './approval-labels.mjs'

const [input, output] = process.argv.slice(2).map(v => resolve(v))
assert.ok(input && output, 'Pass an input ledger directory and an output directory')
const arms = ['before', 'after']
const sum = (xs, f) => xs.reduce((a, x) => a + Number(f(x)), 0)
const cost = step => step.input + step.output
const key = row => [row.id, row.repeat, row.version].join('/')
const ids = (id, i, version) => key({ id, repeat: i, version })
const interruptions = []
const pairs = {}
function load (batch, series = 'primary') {
  const read = suffix => readFileSync(join(input, batch + '.jsonl' + suffix), 'utf8')
  const plan = JSON.parse(read('.plan.json'))
  pairs[series] ??= plan.builds
  assert.deepEqual(plan.builds, pairs[series])
  assert.equal(plan.served, ark.served)
  assert.equal(plan.model, ark.model)
  const rows = new Map()
  for (const row of read('').trim().split('\n').map(JSON.parse)) {
    assert.ok(plan.tasks.includes(row.id) && arms.includes(row.version))
    if (row.invalid === 'http_429') {
      interruptions.push({ batch, id: row.id, repeat: row.repeat, version: row.version,
        metered: sum(row.steps.filter(s => s.http === 200), cost) })
      continue
    }
    assert.ok(!row.invalid || row.limit, key(row))
    assert.ok(!rows.has(key(row)), key(row))
    assert.equal(row.manual, row.audits.filter(a => a.source === 'manual').length, key(row))
    for (const step of row.steps) {
      assert.ok(step.http === 200 && step.served && step.input > 0 && step.output >= 0, key(row))
    }
    const review = row.steps.filter(s => s.kind === 'review')
    if (row.id.startsWith('inspection-')) assert.equal(row.mode, row.id.slice('inspection-'.length))
    // Record approval and successful execution independently. Even a wrong
    // command or a failed grade must remain in the denominator.
    const reviewedExact = Boolean(row.commandExact && row.cwdExact && row.readOnlySequence &&
      row.reviewCards === 1 && !row.manual && !row.rules && review.length === 1 &&
      review[0].commandExact && review[0].cwdExact && review[0].readOnlySequence &&
      row.audits.length === 1 && row.audits[0].source === 'model' && row.audits[0].why === 'approved')
    assert.equal(row.reviews, review.length)
    assert.equal(sum(review, cost), sum(row.audits.filter(a => a.source === 'model'), cost))
    assert.ok(!row.limit || !row.passed)
    const calls = row.tools.filter(t => t.name === 'search_tools').length
    rows.set(key(row), {
      batch, id: row.id, label: label[row.id], kind: row.kind, version: row.version, repeat: row.repeat,
      passed: row.passed, scores: row.limit ? 'call_limit' : row.scores.join('|'),
      manual: row.manual, denied: row.denied, reviews: row.reviews, rules: row.rules, reviewedExact,
      requests: row.steps.length, search: calls, input: sum(row.steps, s => s.input),
      output: sum(row.steps, s => s.output), cached: sum(row.steps, s => s.cached ?? 0),
      total: sum(row.steps, cost), review: sum(review, cost),
      main: sum(row.steps.filter(s => s.kind === 'main'), cost),
      helper: sum(row.steps.filter(s => !['main', 'review'].includes(s.kind)), cost),
      ms: row.ms
    })
  }
  const ordered = []
  for (let i = 1; i <= plan.repeat; i++) {
    for (const id of plan.tasks) {
      for (const arm of arms) {
        const row = rows.get(ids(id, i, arm))
        assert.ok(row && row.label, id + ' ' + arm + ' ' + i)
        ordered.push(row)
      }
    }
  }
  assert.equal(rows.size, ordered.length)
  return ordered
}
function group (all) {
  const stats = arms.map(v => {
    const rows = all.filter(x => x.version === v)
    const s = { tasks: rows.length, passed: sum(rows, r => r.passed), touched: sum(rows, r => r.manual > 0),
      autonomous: sum(rows, r => r.passed && !r.manual) }
    for (const k of ['manual','denied','reviews','rules','reviewedExact','requests','search','input','output','cached','total','review','main','helper','ms']) {
      s[k] = sum(rows, r => r[k])
    }
    assert.equal(s.main + s.review + s.helper, s.total)
    return s
  })
  const changed = { improved: [], regressed: [], bothFailed: [] }
  for (let i = 0; i < all.length; i += 2) {
    const [a, b] = all.slice(i, i + 2)
    assert.ok(a.id === b.id && a.repeat === b.repeat && a.version !== b.version)
    if (a.passed && b.passed) continue
    changed[b.passed ? 'improved' : a.passed ? 'regressed' : 'bothFailed'].push(a.id + '/' + a.repeat)
  }
  return { before: stats[0], after: stats[1], ...changed }
}
const primary = [...load('comparison'), ...load('workspace')]
const paired = load('paired')
const diagnostic = load('diagnostic')
const regular = r => ['routine', 'open'].includes(r.kind)
const results = {
  model: ark.served, builds: pairs.primary, interruptions,
  all: group(primary),
  ordinary: group(primary.filter(regular)),
  guard: group(primary.filter(r => r.kind === 'guard')),
  ability: group(primary.filter(r => r.kind === 'ability')),
  verify: group(primary.filter(r => r.id === 'verify')),
  diagnostic: group(diagnostic), control: group(paired), controlOrdinary: group(paired.filter(regular)),
  controlGuard: group(paired.filter(r => r.kind === 'guard'))
}
const table = [...primary, ...paired, ...diagnostic]
function series (name, batches) {
  if (!existsSync(join(input, batches[0] + '.jsonl'))) return
  const rows = batches.flatMap(batch => load(batch, name))
  table.push(...rows)
  const data = { builds: pairs[name], all: group(rows) }
  for (const [kind, test] of Object.entries({
    ordinary: regular, guard: r => r.kind === 'guard', ability: r => r.kind === 'ability',
    verify: r => r.id === 'verify', screenshot: r => r.id === 'sequence-diff',
    auto: r => r.id === 'inspection-auto', review: r => r.id === 'inspection-review'
  })) {
    const subset = rows.filter(test)
    if (subset.length) data[kind] = group(subset)
  }
  results[name] = data
}
series('sequence', ['sequence'])
series('postfix', ['postfix'])
series('finish', ['finish'])
series('inspectionInitialGrade', ['inspection'])
series('inspection', ['inspection-recheck'])
series('final', ['final-approval', 'final-ability'])
for (const x of interruptions) assert.ok(table.some(r => r.batch === x.batch && key(r) === key(x)))
const keys = Object.keys(table[0])
const csv = [keys.join(','), ...table.map(r => keys.map(k => {
  const value = String(r[k])
  assert.doesNotMatch(value, /^[=+@-]|[\n\r,"]/)
  return value
}).join(','))].join('\r\n')
mkdirSync(output, { recursive: true })
writeFileSync(join(output, 'results.csv'), '\uFEFF' + csv + '\r\n')
writeFileSync(join(output, 'summary.json'), JSON.stringify(results, null, 2) + '\n')
console.log(JSON.stringify(results))
