// Read the complete release without invoking a model, workbook library or CLI.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { captured, checked, folder, ids } from './run-reports.mjs'
import { digest, hash, names, rounds } from './blind.mjs'
import { audit, decode } from './blind-audit.mjs'
import { byTask, csv, paired, release, summary } from './blind-report.mjs'

const read = file => readFileSync(new URL(file, folder))
export function reportRecords () {
  const spec = checked()
  const registry = JSON.parse(read('captures.json'))
  const files = {}
  const rows = rounds.flatMap(n => {
    const file = 'round-' + n + '.jsonl'
    const buf = read(file)
    files[file] = hash(buf)
    const lines = decode(buf.toString())
    assert.ok(lines.every(r => r.round === n))
    return lines
  })
  assert.deepEqual(registry, { plan: digest(spec), files })
  return audit(rows, spec)
}

export function reportStats (rows) {
  const stats = Object.fromEntries(names.map(k => [k, summary(rows.filter(r => r.agent === k))]))
  const comparisons = Object.fromEntries(names.slice(1).map(k => [k, paired(rows, k)]))
  return { stats, comparisons }
}

export function reportDetails (rows) {
  return byTask(rows, ids, () => 'FinQA')
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { publish: { type: 'boolean' }, tasks: { type: 'boolean' },
    csv: { type: 'boolean' }, json: { type: 'boolean' } } })
  const spec = checked()
  const rows = values.publish ? release(folder, spec, captured(spec), reportRecords, reportStats) : reportRecords()
  const data = reportStats(rows)
  assert.deepEqual(JSON.parse(read('metrics.json')), data)
  assert.equal(read('jobs.csv').toString(), csv(rows))
  if (values.json) console.log(JSON.stringify(data, null, 2))
  else if (values.csv) process.stdout.write(csv(rows))
  else if (values.tasks) for (const row of reportDetails(rows)) console.log(...row)
  else for (const [client, s] of Object.entries(data.stats)) {
    console.log(client, s.first, s.final, '/', s.n, 'stable', s.stableFirst[3], s.stableFinal[3],
      'tokens', s.tokens, 'cached', s.cached, '/', s.input, 'interruptions', s.interrupted)
  }
}
