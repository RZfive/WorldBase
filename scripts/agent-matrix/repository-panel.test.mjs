import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { audit as earlier } from './maintenance.mjs'
import { participants } from './hard.mjs'
import { check, config, csv, directory, groups, joinControls, schedule, table } from './repository-panel.mjs'
import { segment } from './run-repository-panel.mjs'

test('the repository panel commits to 15 distinct long repairs and five new short triplets', () => {
  const { records, ...plan } = JSON.parse(readFileSync(new URL('../../' + directory + 'manifest.json', import.meta.url)))
  assert.deepEqual(config(), plan)
  assert.equal(plan.build, 'c54')
  for (const group of groups) {
    const jobs = schedule(group)
    assert.equal(jobs.length, 15)
    const seen = []
    for (let i = 0; i < jobs.length;) {
      const { task, source, agents } = segment(jobs, i)
      assert.ok([1, 2].includes(agents.length))
      for (const agent of agents) seen.push({ task, source, agent })
      i += agents.length
    }
    assert.deepEqual(seen, jobs)
    assert.equal(new Set(seen.map(s => [s.task, s.agent].join('/'))).size, 15)
  }
  assert.deepEqual([...new Set(plan.jobs.paired.map(j => j.agent))], ['worldbase', 'pi', 'opencode'])
  assert.equal(plan.jobs.extended.filter(j => j.agent === 'worldbase').length, 15)
  assert.equal(plan.jobs.extended.filter(j => j.source !== 'original').length, 10)
})

test('panel rows cannot be skipped, reordered, double counted or mixed between limits', () => {
  const start = earlier()
  const short = schedule('paired').map(j => start.find(r => j.task === r.task && j.agent === r.agent))
  check(short, 'paired')
  check(short.slice(0, 2), 'paired', true)
  assert.throws(() => check(short.slice(2), 'paired', true))
  assert.throws(() => check(short.slice(0, 13), 'paired'))
  assert.throws(() => check(short, 'extended'))
  assert.equal(table(short, 'paired').split('\n').length, 3)
  // Synthetic task IDs exercise pair selection only. No network or publication.
  const fake = (agent, task) => ({ ...start.find(r => r.agent === agent && r.attempts.length === 1 &&
    r.attempts[0].status === 'ok' && r.attempts[0].grade === 'pass'), task })
  const long = schedule('extended').map(j => fake(j.agent, j.task))
  check(long, 'extended')
  const others = long.flatMap(r => participants.slice(1).map(agent => fake(agent, r.task)))
  const complete = joinControls(long, others)
  assert.equal(complete.length, 135)
  assert.equal(csv(complete).trim().split('\n').length, 136)
  assert.equal(table(complete, 'extended').split('\n').length, 9)
  assert.throws(() => joinControls(long, [...others.slice(1), others[1]]))
  assert.throws(() => joinControls(long, [...others.slice(1), long[0]]))
  assert.throws(() => joinControls(long, others.slice(1)))
  const corrupted = structuredClone(long)
  corrupted[0].attempts[0].steps[0].input++
  assert.throws(() => check(corrupted, 'extended'))
})
