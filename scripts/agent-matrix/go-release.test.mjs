import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { auditFlash, checkFlash, csv, dir, results, table } from './go-1214-report.mjs'
import { makePlan } from './run-go-1214.mjs'

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
const pretty = n => n.toLocaleString('en-US')

test('1214 tables, machine-readable submissions and README figures agree with the ledger', () => {
  const { groups, gaps } = auditFlash()
  const report = read('benchmarks/results/agent-go-1214.md')
  assert.equal(csv(groups), read('docs/evals/agent-go-1214-2026-12-27.csv'))
  for (const group of Object.values(groups)) assert.ok(report.includes(table(group)))
  const runs = Object.values(groups).flat()
  assert.equal(runs.length, 560)
  assert.equal(runs.flatMap(r => r.attempts).reduce((n, a) => n + a.steps.length, 0), 2275)
  const complex = groups['challenge-c93-1-locked']
  const clients = results(complex)
  assert.equal(clients.length, 6)
  const formulas = results(groups['json-c93-1-locked'])
  assert.equal(formulas.length, 13)
  assert.equal(formulas.filter(c => c.final === 8).length, 11)
  assert.equal(formulas.find(c => c.agent === 'worldbase').cells, 216)
  assert.equal(gaps.length, 1)
  const lost = gaps[0]
  assert.equal(lost.agent, 'gemini')
  const repeat = complex.find(r => r.agent === lost.agent && r.task === lost.task)
  assert.equal(repeat.attempts.length, 1)
  assert.equal(repeat.attempts[0].status, 'timeout')
  const known = lost.attempts.flatMap(a => a.steps)
    .filter(s => Number.isInteger(s.input) && Number.isInteger(s.output))
    .reduce((v, s) => v + s.input + s.output, 0)
  assert.equal(known, 78168)
  assert.ok(report.includes(pretty(clients.find(r => r.agent === lost.agent).tokens + known)))
  for (const file of ['README.md', 'README.en.md']) {
    const page = read(file)
    for (const r of clients) {
      const name = r.agent === 'worldbase' ? r.name + ' C93' : r.name
      const figures = [name, r.first + '/' + r.size, r.final + '/' + r.size,
        pretty(r.tokens), (100 * r.hitRate).toFixed(2) + '%']
      assert.ok(page.includes('| ' + figures.join(' | ') + ' |'), file + ' ' + name)
    }
    assert.ok(page.includes(pretty(known)))
  }
})

test('challenge audit rejects a missing provider identifier, an unrecorded retry and a missing meter', () => {
  const { registry } = auditFlash()
  const e = registry.runs.find(r => r.suite === 'challenge' && r.agents.includes('worldbase'))
  const hash = JSON.parse(read('docs/evals/agent-reliability-2026-12-26/manifest.json')).binaries.C93
  const spec = makePlan(e.suite, e.agents, e.build, hash, e.current, e.parallel)
  const rows = readFileSync(new URL(e.file, dir), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(checkFlash(spec, rows).records.length, spec.order.length)
  for (const mutate of [r => { delete r.trace[0].served }, r => { r.trace[0].served = 'deepseek-v4.1-flash-fast' },
    r => { r.attempts[0].steps[0].input = null }, r => { r.revision.canonical = 'unversioned' }]) {
    const altered = structuredClone(rows)
    mutate(altered[0])
    assert.throws(() => checkFlash(spec, altered))
  }
  assert.throws(() => checkFlash(spec, [...rows, rows[0]]))
  assert.throws(() => checkFlash(spec, rows.slice(1)))
})
