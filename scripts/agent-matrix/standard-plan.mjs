// Predeclare all WorldBase/Pi jobs, including the second 26-task pass.
// This checker reads only release manifests and runner source. It never
// starts a client or treats an unrun plan as a measured release.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { snapshot } from './client-versions.mjs'
import { cohort, config, digest } from './opencode-repeat.mjs'
import { dir, records, trials, verify } from './reliability.mjs'

const build = 'c59'
const root = new URL('../../' + dir, import.meta.url)
const read = file => JSON.parse(readFileSync(new URL(file, root)))

export function jobs (pack) {
  const [ids, repeats, participants] = trials[pack + '-c30']
  assert.deepEqual(participants, ['worldbase', 'pi'])
  const all = []
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const [i, task] of ids.entries()) {
      const offset = (i + repeat - 1) % participants.length
      for (const agent of [...participants.slice(offset), ...participants.slice(0, offset)]) {
        all.push({ task, agent, repeat })
      }
    }
  }
  return all
}

export function plan () {
  const { model, standard } = config()
  const { binaries, archives, releaseArchives } = read('manifest.json')
  const binary = binaries[build.toUpperCase()]
  assert.match(binary, /^[a-f0-9]{64}$/)
  const { ids, sources, ...limits } = standard
  const additional = ['contracts.py', 'release.py', 'workflow.py', 'mbpp.py', 'sheets.py', 'extra_sheets.py',
    'native.mjs', 'crosschecks.mjs', 'native_check.py', 'gemini-wire.mjs', 'standard-plan.mjs']
  const files = Object.fromEntries(additional.map(name => [name, digest(readFileSync(new URL(name, import.meta.url)))]))
  const packs = cohort.map(pack => {
    const [tasks, repeats, agents] = trials[pack + '-c30']
    return { pack, tasks, repeats, agents }
  })
  const schedule = cohort.flatMap(jobs)
  assert.deepEqual(packs.flatMap(p => p.tasks), ids)
  assert.equal(schedule.length, 252)
  assert.equal(new Set(schedule.map(j => [j.task, j.agent, j.repeat].join('/'))).size, 252)
  return { model, build, binary, pi: snapshot().clients.pi, limits, packs,
    starts: schedule.length, order: digest(JSON.stringify(schedule)),
    datasets: { ...archives, ...releaseArchives }, sources: { ...sources, ...files } }
}

export function check (pin) {
  assert.deepEqual(pin, plan())
  const names = cohort.map(pack => pack + '-' + build)
  const published = names.filter(name => Object.hasOwn(trials, name))
  if (!published.length) return 'pending'
  assert.deepEqual(published, names)
  for (const { pack, tasks, repeats, agents } of pin.packs) {
    const name = pack + '-' + build
    assert.deepEqual(trials[name], [tasks, repeats, agents])
    const rows = records(name)
    verify(name, rows)
    assert.deepEqual(rows.map(({ task, agent, repeat }) => ({ task, agent, repeat })), jobs(pack))
    for (const row of rows) {
      assert.equal(row.model, pin.model)
      assert.equal(row.maxOutput, pin.limits.maxOutput)
      assert.equal(row.budget, pin.limits.budget)
      assert.ok(row.requests <= pin.limits.requests)
    }
  }
  return 'complete'
}

export const audit = () => check(read('pre-standard-' + build + '.json'))

if (process.argv[1] === import.meta.filename) {
  const status = audit()
  console.log(build, plan().starts, status)
}
