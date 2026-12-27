import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { audit, dir, panel, verify } from './ark-report.mjs'
import { auditExtra, dir as extraDir, results, verifyExtra } from './ark-extra-report.mjs'
import { extraPlan } from './run-ark-extra.mjs'
import { plan } from './run-ark.mjs'
import { ark } from './ark-plan.mjs'
import { participants } from './hard.mjs'

const binaries = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', dir))).binaries
function sample (base, suite, builder) {
  const runs = JSON.parse(readFileSync(new URL('manifest.json', base))).runs
  const r = runs.find(r => r.suite === suite && r.agents.length === 1 && r.agents[0] === 'worldbase')
  const spec = builder(r.suite, r.agents, r.build, binaries[r.build.toUpperCase()])
  const rows = readFileSync(new URL(r.file, base), 'utf8').trim().split('\n').map(JSON.parse)
  return { spec, rows }
}

test('Ark listings bind every metered request and distinguish same exercises across builds and rounds', () => {
  const main = audit()
  const extra = auditExtra()
  const first = panel(main.groups['repository-c88-1'])
  assert.equal(first.find(r => r.agent === 'worldbase').first, 5)
  assert.equal(first.find(r => r.agent === 'pi').final, 4)
  assert.equal(first.find(r => r.agent === 'codex').requests, 84)
  assert.equal(panel(main.groups['challenge-c47-1'])[0].final, 19)
  assert.equal(panel(main.groups['depth-c47-1'])[0].first, 6)
  assert.equal(results(extra.groups['xlsx-c91-1'])[0].final, 4)
  assert.equal(results(extra.groups['json-c91-1'])[0].cells, 216)
  for (const { registry } of [main, extra]) assert.deepEqual(registry.provider, ark)
})

test('Ark rejects altered snapshots, missing rows, duplicate jobs and extra response fields', () => {
  for (const [base, suite, builder, checker] of [
    [dir, 'repository', plan, verify], [extraDir, 'xlsx', extraPlan, verifyExtra]
  ]) {
    const { spec, rows } = sample(base, suite, builder)
    assert.equal(checker(spec, rows).records.length, spec.order.length)
    assert.throws(() => checker(spec, rows.slice(1)))
    assert.throws(() => checker(spec, [...rows, rows[0]]))
    for (const change of [
      r => { r.model = ark.logical }, r => { r.build = 'c10' },
      r => { r.trace[0].served = 'other' }, r => { r.trace[0].path = '/responses' },
      r => { r.trace[0].content = 'not allowed' }, r => { r.trace.pop() },
      r => { (r.attempts?.[0] ?? r).input++ }, r => { (r.attempts?.[0] ?? r).steps[0].cached = 99999999 }
    ]) {
      const copy = structuredClone(rows)
      change(copy[0])
      assert.throws(() => checker(spec, copy))
    }
  }
})

test('Ark workbook checks require all four recalculations, an unmodified plan and separate native runs', () => {
  const { spec, rows } = sample(extraDir, 'json', extraPlan)
  const first = rows.find(r => r.grade === 'pass')
  first.scores[3]--
  assert.throws(() => verifyExtra(spec, rows))
  first.scores[3]++
  first.mode = 'xlsx'
  assert.throws(() => verifyExtra(spec, rows))
  first.mode = 'json'
  spec.limits = { ...spec.limits, requests: 12 }
  assert.throws(() => verifyExtra(spec, rows))
  assert.throws(() => extraPlan('xlsx', ['pi'], 'c91', spec.binary))
})

test('standard and public repository plans cover every agent once per task and retain the original budgets', () => {
  for (const [suite, n, requests] of [['standard', 100, 10], ['django', 6, 24], ['pytest', 4, 24], ['maintenance', 5, 10]]) {
    const p = extraPlan(suite, participants, 'c91', binaries.C91)
    assert.equal(p.order.length, participants.length * n)
    assert.equal(p.limits.requests, requests)
    assert.equal(p.limits.budget, suite === 'standard' ? 60000 : null)
    assert.equal(new Set(p.order.map(t => t.task)).size, n)
    assert.equal(new Set(p.order.map(t => t.task + '/' + t.agent)).size, p.order.length)
    assert.equal(p.order[participants.length].agent, participants[1])
  }
})
