import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { order, cases, checked, folder, languages } from './run-poly.mjs'
import { details, polyRecords, polyStats } from './poly-report.mjs'
import { digest, ids, key, names, rounds, limits, sealed } from './blind.mjs'
import { audit } from './blind-audit.mjs'
import { csv } from './blind-report.mjs'

test('all nine multilingual issues have distinct identities and complete hidden and regression sets', () => {
  const c = cases()
  assert.equal(Object.keys(c).length, 9)
  assert.ok(Object.keys(c).every(id => !ids.includes(id)))
  for (const k of Object.keys(languages)) assert.equal(Object.values(c).filter(v => v.repo === k).length, 3)
  const plus = field => Object.values(c).reduce((s, item) => s + item[field], 0)
  assert.deepEqual(['fixed', 'prior', 'tests'].map(plus), [13, 194, 207])
  for (const item of Object.values(c)) {
    assert.equal(item.tests, item.fixed + item.prior)
    assert.match(item.base, /^[a-f0-9]{40}$/)
    for (const k of ['data', 'archive', 'names']) assert.match(item[k], /^[a-f0-9]{64}$/)
  }
})

test('two cohorts share builds and limits but have independently sealed manifests', () => {
  const spec = checked()
  const parent = sealed()
  assert.equal(spec.parent, digest(parent))
  assert.deepEqual(spec.provider, parent.provider)
  assert.deepEqual(spec.clients, parent.clients)
  assert.deepEqual(spec.limits, limits)
  assert.equal(spec.binary, parent.binary)
  assert.deepEqual(spec.order, order())
  assert.equal(spec.order.length, 81)
  assert.equal(new Set(spec.order.map(key)).size, 81)
  for (const id of Object.keys(cases())) {
    for (const agent of names) {
      const runs = spec.order.filter(j => j.task === id && j.agent === agent)
      assert.deepEqual(runs.map(t => t.position).sort(), rounds)
      assert.deepEqual(runs.map(t => t.round), rounds)
    }
  }
  for (const n of rounds) for (const lane of [0, 1, 2]) {
    const set = spec.order.filter(j => j.lane === lane && j.round === n)
    assert.equal(set.length, 9)
    assert.equal(new Set(set.map(r => cases()[r.task].repo)).size, 3)
  }
  assert.throws(() => audit([], spec))
})

test('repository and combined reporting keep task rounds distinct', () => {
  const rows = order().map(j => {
    const n = j.round === 3 ? 2 : 1
    const attempts = Array.from({ length: n }, (_, i) => ({
      input: 40, output: 10, cached: 20, requests: 1, over: false, status: 'ok', elapsedMs: 1200,
      grade: i === n - 1 ? 'pass' : 'tests', steps: [{ input: 40, output: 10, cached: 20 }]
    }))
    return { ...j, aborted: false, attempts, trace: attempts.map(() => ({})), sizes: [] }
  })
  assert.ok(details(rows).every(line => line.slice(2).every(cell => cell === 'FFR')))
  const d = polyStats(rows)
  assert.equal(d.all.stats.worldbase.tokens, 1800)
  assert.equal(d.all.stats.pi.first, 18)
  assert.equal(d['google/gson'].stats.opencode.final, 9)
  assert.equal(d['fmtlib/fmt'].comparisons.pi.first.both, 6)
  assert.deepEqual(d['gin-gonic/gin'].stats.pi.stableFinal, [0, 0, 0, 3])
  assert.equal(csv(rows).trim().split('\n').length, 109)
})

test('published multilingual counts and CSV are derived from the sealed request records', () => {
  if (!existsSync(new URL('captures.json', folder))) return
  const rows = polyRecords()
  assert.equal(rows.length, 81)
  assert.deepEqual(polyStats(rows), JSON.parse(readFileSync(new URL('metrics.json', folder))))
  assert.equal(csv(rows), readFileSync(new URL('jobs.csv', folder), 'utf8'))
})
