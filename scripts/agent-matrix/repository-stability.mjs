// The first comparison prompted two further complete repeats. Keep the
// original round separate in the cross-client scorecard.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { audit as firstRound, base, check, clients, manifest } from './extended.mjs'
import { totals } from './hard-report.mjs'
import { passed } from './hard.mjs'
import { digest, ids } from './maintenance.mjs'

export const rounds = 3
export const group = 'paired'
export const agents = clients(group)
const raw = (build, filename) => readFileSync(new URL('repeats-' + build + '/' + filename, base))

export function config (build) {
  const { records, ...registered } = JSON.parse(readFileSync(new URL(group + '-' + build + '.json', base)))
  assert.deepEqual(registered, manifest(build, group))
  firstRound(build, group)
  return {
    rounds, afterRound: 1, first: records, build, binary: registered.binary,
    protocol: digest(JSON.stringify(registered.config)), report: digest(readFileSync(import.meta.filename))
  }
}

export function outcomes (runs) {
  assert.equal(runs.length, rounds)
  for (const rows of runs) check(rows, group)
  return agents.map(agent => {
    const batches = runs.map(rows => rows.filter(row => row.agent === agent))
    const jobs = ids.map(task => {
      const attempts = batches.map(batch => batch.find(r => r.task === task).attempts)
      return { task, first: attempts.map(a => +passed(a[0])), final: attempts.map(a => +passed(a.at(-1))) }
    })
    return { agent, perRound: batches.map(totals), jobs, all: totals(batches.flat()) }
  })
}

export function table (runs) {
  return outcomes(runs).map(({ agent, perRound, jobs, all }) => {
    const steady = field => jobs.filter(j => j[field].every(Boolean)).length + '/' + ids.length
    return '| ' + [agent === 'pi' ? 'Pi' : 'WorldBase', ...perRound.map(t => t.first + ' → ' + t.final),
      all.first + '/' + all.size, all.final + '/' + all.size, steady('first'), steady('final'),
      all.repairs ? all.recovered + '/' + all.repairs : '—',
      all.tokens?.toLocaleString('en-US') ?? '—', all.hitRate == null ? '—' : (100 * all.hitRate).toFixed(2) + '%'
    ].join(' | ') + ' |'
  }).join('\n')
}

export function csv (runs) {
  return ['agent,task,first_1,first_2,first_3,final_1,final_2,final_3', ...outcomes(runs).flatMap(({ agent, jobs }) =>
    jobs.map(r => [agent, r.task, ...r.first, ...r.final].join(',')))].join('\n') + '\n'
}

export function audit (build) {
  const { records, ...info } = JSON.parse(raw(build, 'manifest.json'))
  assert.deepEqual(info, config(build))
  const files = ['round-2.jsonl', 'round-3.jsonl'].map(file => raw(build, file))
  assert.deepEqual(records, files.map(digest))
  const runs = [firstRound(build, group), ...files.map(b => b.toString().trim().split('\n').map(JSON.parse))]
  assert.equal(csv(runs), raw(build, 'counts.csv').toString())
  return runs
}

if (process.argv[1] === import.meta.filename) console.log(table(audit(process.argv[2])))
