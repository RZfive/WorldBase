// A fixed number of whole repeats. The published paired comparison is run 1;
// each subsequent run is a new set of workspaces, including prior successes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { challengeIds, passed, policy } from './hard.mjs'
import { auditHard, folder, sourceDigest, totals, verifyHard } from './hard-report.mjs'
import { model } from './relay.mjs'

const root = new URL('../../' + folder, import.meta.url)
const agents = ['worldbase', 'pi']
export const repetitions = 3
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function config (build) {
  assert.match(build, /^c[1-9]\d*$/)
  const lock = JSON.parse(readFileSync(new URL('manifest.json', root)))
  const binary = lock.binaries[build]
  assert.match(binary, /^[a-f0-9]{64}$/)
  assert.deepEqual(lock.policy, policy)
  assert.deepEqual(lock.ids, challengeIds)
  assert.deepEqual(lock.sources, sourceDigest())
  return { build, binary, model, repetitions, agents, ids: challengeIds, policy, sources: lock.sources,
    report: digest(readFileSync(import.meta.filename)) }
}

function grouped (runs) {
  assert.equal(runs.length, repetitions)
  for (const rows of runs) verifyHard(rows, agents)
  return agents.map(agent => {
    const jobs = runs.map(rows => rows.filter(r => r.agent === agent))
    const perTask = challengeIds.map(task => {
      const attempts = jobs.map(items => items.find(r => r.task === task).attempts)
      const first = attempts.map(group => Number(passed(group[0])))
      const final = attempts.map(group => Number(passed(group.at(-1))))
      return { task, first, final }
    })
    return { agent, perTask, perRun: jobs.map(totals), all: totals(jobs.flat()) }
  })
}

const fraction = n => n + '/' + (repetitions * challengeIds.length)
export function table (runs) {
  return grouped(runs).map(({ agent, perTask, perRun, all }) => {
    const stable = key => perTask.filter(t => t[key].every(Boolean)).length + '/' + perTask.length
    return '| ' + [agent === 'worldbase' ? 'WorldBase' : 'Pi', ...perRun.map(t => t.first + ' → ' + t.final),
      fraction(all.first), fraction(all.final), stable('first'), stable('final'),
      all.repairs ? all.recovered + '/' + all.repairs : '—', all.tokens?.toLocaleString('en-US') ?? '—',
      all.hitRate == null ? '—' : (100 * all.hitRate).toFixed(2) + '%'].join(' | ') + ' |'
  }).join('\n')
}

export function csv (runs) {
  return ['agent,task,first_1,first_2,first_3,final_1,final_2,final_3', ...grouped(runs).flatMap(({ agent, perTask }) =>
    perTask.map(t => [agent, t.task, ...t.first, ...t.final].join(',')))].join('\n') + '\n'
}

export function audit (build) {
  const expected = config(build)
  const path = new URL('stability-' + build + '/', root)
  const { records, ...pin } = JSON.parse(readFileSync(new URL('manifest.json', path)))
  assert.deepEqual(pin, expected)
  const first = auditHard(build).filter(r => agents.includes(r.agent))
  const raw = ['../paired-' + build + '.jsonl', 'repeat-2.jsonl', 'repeat-3.jsonl']
  const files = raw.map(name => readFileSync(new URL(name, path)))
  assert.deepEqual(files.map(digest), records)
  const runs = files.map(bytes => bytes.toString().trim().split('\n').map(JSON.parse))
  assert.deepEqual(first, runs[0])
  assert.equal(readFileSync(new URL('counts.csv', path), 'utf8'), csv(runs))
  return runs
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit(process.argv[2])
  if (process.argv[3] === '--csv') process.stdout.write(csv(rows))
  else console.log(table(rows))
}
