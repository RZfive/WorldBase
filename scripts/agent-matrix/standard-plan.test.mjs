import assert from 'node:assert/strict'
import test from 'node:test'
import { audit, check, jobs, plan } from './standard-plan.mjs'
import { records, trials } from './reliability.mjs'

test('C59 reuses all six hundred-task packs in the prior order, including the 26 repeats', () => {
  const p = plan()
  assert.equal(audit(), Object.hasOwn(trials, 'release-c59') ? 'complete' : 'pending')
  assert.equal(p.model, 'deepseek-v4.1-flash')
  assert.deepEqual(p.limits, { maxOutput: 8192, budget: 60000, timeoutMs: 180000, requests: 10, attempts: 1 })
  assert.equal(p.starts, 252)
  for (const { pack } of p.packs) {
    const rows = records(pack + '-c47')
    assert.deepEqual(rows.map(({ task, agent, repeat }) => ({ task, agent, repeat })), jobs(pack))
  }
  const roster = p.packs.flatMap(({ pack }) => jobs(pack))
  for (const agent of ['worldbase', 'pi']) {
    for (const repeat of [1, 2]) {
      const batch = roster.filter(j => j.repeat === repeat && j.agent === agent)
      assert.equal(batch.length, repeat === 1 ? 100 : 26)
    }
  }
})

test('a changed participant, source, model, task list or output limit invalidates the registration', () => {
  for (const change of [p => { p.pi.version = 'later' }, p => { p.binary = '' },
    p => { p.model = 'other' }, p => { p.limits.maxOutput++ },
    p => { p.packs[0].tasks.pop() }, p => { delete p.sources['run.mjs'] }]) {
    const pin = structuredClone(plan())
    change(pin)
    assert.throws(() => check(pin))
  }
})
