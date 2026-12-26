import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { checkMeter } from './hard-report.mjs'
import { passed } from './hard.mjs'
import { model } from './relay.mjs'
import { agents, audit, digest, table, validate } from './retest.mjs'
import { settings } from './unseen.mjs'

const root = new URL('../../docs/evals/agent-unseen-2026-12-26/', import.meta.url)
const doc = new URL('../../docs/agent-unseen.md', import.meta.url)

test('all released paired retests reproduce the documented denominators, regressions and metered totals', () => {
  const builds = readdirSync(root).filter(file => /^c\d+\.jsonl$/.test(file)).map(file => file.split('.')[0])
  assert.ok(builds.includes('c44'))
  for (const build of builds) {
    const rows = audit(build)
    assert.equal(rows.length, 24)
    for (const agent of agents) {
      const group = rows.filter(r => r.agent === agent)
      assert.equal(group.length, 12)
      assert.equal(new Set(group.map(r => r.task)).size, 12)
    }
    assert.ok(readFileSync(doc, 'utf8').includes(table(build)), build)
    assert.throws(() => validate(rows.slice(1)))
    assert.throws(() => validate(rows.map((r, n) => n ? r : { ...r, agent: 'replaced' })))
    assert.throws(() => validate(rows.map((r, n) => n ? r : { ...r, input: r.input + 100 })))
  }
})

test('the extra diagnostic success cannot replace an unsuccessful paired delivery', () => {
  const bytes = readFileSync(new URL('diagnose-c44.jsonl', root))
  assert.equal(digest(bytes), 'facc2c387e44bd3dd11e9e2e77896cad97b8472cd23218cfe6e314ce400c1e89')
  const extra = bytes.toString().trim().split('\n').map(JSON.parse)
  assert.deepEqual(extra.map(r => r.task), ['book-177-6', 'js-rest-api'])
  assert.deepEqual(extra.map(passed), [false, true])
  assert.deepEqual(extra[0].files, ['value', 'value', 'value'])
  assert.equal(extra[1].requests, 5)
  const original = audit('c44')
  for (const { task, model: used, agent, domain, files, ...meter } of extra) {
    assert.equal(used, model)
    assert.equal(agent, 'worldbase')
    assert.equal(domain, files ? 'office' : 'coding')
    checkMeter(agent, meter, settings.budget)
    const prior = original.filter(r => r.task === task && r.agent === agent)
    assert.equal(prior.length, 1)
    assert.equal(passed(prior[0]), false)
  }
})
