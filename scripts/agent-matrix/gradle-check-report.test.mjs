import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { audit, compareRuns, compareSupplement, compareRepeat, table } from './gradle-check-report.mjs'
import { runJava } from './gradle-check.mjs'

test('the Gradle archive scores 846 primary observations and keeps the 18 JVM controls separate', () => {
  const { totals, supplement, rows, temurin } = audit()
  const total = (run, field) => Object.values(run).reduce((s, r) => s + r[field], 0)
  assert.deepEqual(totals.map(run => total(run, 'records')), [282, 282, 282])
  assert.deepEqual(totals.map(run => total(run, 'falsePass')), [142, 3, 0])
  for (const run of totals) {
    assert.equal(total(run, 'rejectedPass'), 0)
    assert.equal(total(run, 'unreadable'), 0)
    assert.equal(run.expanded.skipped, 0)
  }
  assert.deepEqual(totals.map(run => run.reference.accepted), [46, 46, 45])
  assert.deepEqual(totals.map(run => run.expanded.accepted), [46, 46, 46])
  for (const [i, run] of supplement.entries()) {
    assert.equal(total(run, 'records'), 6)
    assert.equal(run.reference.accepted, 1)
    assert.equal(run.expanded.accepted, 1)
    assert.equal(run.expanded.executed, 13)
    const main = rows[i].filter(r => r.name === 'mazy-mice')
    assert.equal(main.length, 6)
    assert.deepEqual(main.filter(r => ['reference', 'expanded'].includes(r.mode))
      .map(r => r.failures + r.errors), [1, 6])
    assert.ok(temurin[i].every(r => r.name === 'mazy-mice'))
  }
  const report = readFileSync(new URL('../../benchmarks/datasets/agent-compiled.md', import.meta.url), 'utf8')
  assert.ok(report.includes(table(totals)))
})

test('Gradle comparisons bind project, mode, counts and task status, including repetitions', () => {
  const { rows, temurin } = audit()
  for (const change of [
    r => r.pop(), r => { r[2] = r[1] }, r => { r[4].failures++ }, r => { r[1].skipped-- },
    r => { r[2].task = 'ran' }, r => { r[3].task = 'NO-SOURCE' }, r => { r[0].accepted = true },
    r => { r[5].skipped = 1 }, r => { r[2].codes = [0, 1] }, r => { r[0].output = 'private' },
  ]) {
    const copy = structuredClone(rows[2])
    change(copy)
    assert.throws(() => compareRuns(...rows.slice(0, 2), copy))
  }
  assert.throws(() => compareSupplement(...temurin.slice(0, 2), temurin[2].slice(0, 5)))
  assert.throws(() => compareRepeat(temurin, temurin.slice(0, 2)))
  const other = structuredClone(rows)
  const failed = other[2].find(r => r.codes?.[1] === 1 && r.task)
  failed.task = failed.task === 'FAILED' ? 'ran' : 'FAILED'
  compareRepeat(rows, other)
  const ok = other[2].find(r => r.accepted)
  ok.task = 'FAILED'
  assert.throws(() => compareRepeat(rows, other))
})

test('a fresh root JUnit report prevents an all-disabled suite from passing with a successful task', {
  skip: process.platform !== 'darwin' || process.env.WORLDBASE_BENCH_GRADLE !== '1',
}, async () => {
  const actual = await runJava({ only: 'ledger' })
  const expected = audit().rows[2].filter(r => r.name === 'ledger')
  assert.deepEqual(actual, expected)
  assert.deepEqual(actual.map(r => r.accepted), [false, false, false, false, false, true])
  assert.deepEqual(actual.map(r => r.tests - r.skipped), [0, 0, 0, 0, 0, 11])
})
