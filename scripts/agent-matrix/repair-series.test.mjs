import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { audit as prior } from './maintenance.mjs'
import { builds, check, config, directory, labels, report, rounds, schedule } from './repair-series.mjs'

test('three complete repair rounds alternate the two versions and control clients', () => {
  const jobs = schedule()
  const { records, ...registered } = JSON.parse(readFileSync(new URL('../../' + directory + 'manifest.json', import.meta.url)))
  assert.deepEqual(registered, config())
  assert.equal(jobs.length, 60)
  assert.equal(rounds, 3)
  for (let n = 0; n < jobs.length; n += 2) {
    const pair = jobs.slice(n, n + 2)
    assert.equal(pair[0].task, pair[1].task)
    assert.equal(pair[0].build, pair[1].build)
    assert.equal(pair.filter(r => builds.includes(r.label) && r.label === r.build).length, 1)
    assert.equal(pair.filter(r => ['pi', 'opencode'].includes(r.agent)).length, 1)
  }
  for (const label of labels) {
    for (let i = 1; i <= rounds; i++) {
      const group = jobs.filter(r => r.label === label && r.round === i)
      assert.equal(new Set(group.map(r => r.task)).size, 5)
    }
  }
})

test('reject an incomplete pair, a swapped client, a modified step and a missing retry', () => {
  // Shape checks only. These in-memory examples never enter a publication.
  const original = prior()
  const rows = schedule().map(j => original.find(r => r.agent === j.agent && r.task === j.task))
  check(rows.slice(0, 2), true)
  assert.throws(() => check(rows.slice(0, 1), true))
  assert.throws(() => check(rows.slice(0, -2)))
  assert.throws(() => check([rows[1], rows[0], ...rows.slice(2)]))
  const edited = structuredClone(rows)
  edited[0].attempts[0].steps[0].input++
  assert.throws(() => check(edited))
  const short = structuredClone(rows)
  short.find(r => r.attempts.length > 1).attempts.pop()
  assert.throws(() => check(short))
  assert.deepEqual(report(rows).map(r => r.overall.size), [15, 15, 15, 15])
})

test('the published series report agrees with all 60 planned observations', async () => {
  const { readFileSync } = await import('node:fs')
  const doc = readFileSync(new URL('../../benchmarks/results/agent-maintenance.md', import.meta.url), 'utf8')
  const report = await import('./repair-series.mjs')
  const rows = report.audit()
  assert.equal(rows.length, 60)
  assert.ok(doc.includes(report.table(rows)))
  assert.ok(doc.includes(report.cases(rows)))
})
