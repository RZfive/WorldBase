import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { checked, cases, languages, folder, captured } from './run-poly.mjs'
import { hash, digest, rounds, names } from './blind.mjs'
import { audit, decode } from './blind-audit.mjs'
import { byTask, csv, summary, paired, release } from './blind-report.mjs'

const read = key => readFileSync(new URL(key, folder))

export function polyRecords () {
  const spec = checked()
  const registry = JSON.parse(read('captures.json'))
  assert.deepEqual(Object.keys(registry).sort(), ['files', 'plan'])
  assert.equal(registry.plan, digest(spec))
  assert.deepEqual(Object.keys(registry.files), rounds.map(r => 'round-' + r + '.jsonl'))
  const rows = rounds.flatMap(n => {
    const file = 'round-' + n + '.jsonl'
    const buf = read(file)
    assert.equal(hash(buf), registry.files[file])
    const lines = decode(buf.toString())
    assert.ok(lines.every(r => r.round === n))
    return lines
  })
  return audit(rows, spec)
}

export function polyStats (rows) {
  const all = cases()
  const result = {}
  for (const repo of ['all', ...Object.keys(languages)]) {
    const set = rows.filter(r => repo === 'all' || all[r.task].repo === repo)
    const stats = Object.fromEntries(names.map(k => [k, summary(set.filter(r => r.agent === k))]))
    const comparisons = Object.fromEntries(names.slice(1).map(k => [k, paired(set, k)]))
    result[repo] = { stats, comparisons }
  }
  return result
}

export function details (rows) {
  const all = cases()
  return byTask(rows, Object.keys(all), r => languages[all[r.task].repo])
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { publish: { type: 'boolean' }, tasks: { type: 'boolean' },
    csv: { type: 'boolean' }, json: { type: 'boolean' } } })
  const spec = checked()
  const rows = values.publish ? release(folder, spec, captured(spec), polyRecords, polyStats) : polyRecords()
  const results = polyStats(rows)
  assert.deepEqual(JSON.parse(read('metrics.json')), results)
  assert.equal(read('jobs.csv').toString(), csv(rows))
  if (values.json) console.log(JSON.stringify(results, null, 2))
  else if (values.csv) process.stdout.write(csv(rows))
  else if (values.tasks) for (const row of details(rows)) console.log(...row)
  else for (const [repo, g] of Object.entries(results)) for (const [client, s] of Object.entries(g.stats)) {
    console.log(repo, client, s.first, s.final, '/', s.n, 'stable', s.stableFirst[3], s.stableFinal[3],
      'tokens', s.tokens, 'cached', s.cached, '/', s.input, 'interruptions', s.interrupted)
  }
}
