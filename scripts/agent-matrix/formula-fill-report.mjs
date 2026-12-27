import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { config, ids } from './formulas.mjs'

const read = file => readFileSync(new URL(file, import.meta.url))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const base = '../../docs/evals/agent-fill-2026-12-26/'
const builds = ['c62', 'c63']

export function signatures () {
  const history = JSON.parse(read(base + '../agent-reliability-2026-12-26/manifest.json'))
  const original = JSON.parse(read(base + '../agent-formulas-2026-12-26/manifest.json'))
  assert.deepEqual(original.config, config())
  const sources = ['formula-fill.mjs', 'formula_fill_matrix.py', 'offline-cli.mjs']
  return {
    mode: 'scripted, no model', protocol: sha(JSON.stringify(original.config)),
    cli: Object.fromEntries(builds.map(id => [id, history.binaries[id.toUpperCase()]])),
    sources: Object.fromEntries(sources.map(file => [file, sha(read(file))])),
    records: Object.fromEntries(builds.map(id => [id, sha(read(base + id + '.jsonl'))]))
  }
}

export function summary (before, after) {
  for (const rows of [before, after]) assert.deepEqual(rows.map(r => r.id), ids)
  const fields = ['id', 'input', 'reference', 'cells', 'operations', 'bytes', 'scores']
  const cells = config().cells
  const paired = r => [r.id, r.input, r.reference, r.cells]
  assert.deepEqual(before.map(paired), after.map(paired))
  return [before, after].map((rows, version) => {
    const s = { cells: 0, operations: 0, bytes: 0, correct: 0, passed: 0 }
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), fields)
      for (const digest of [r.input, r.reference]) assert.match(digest, /^[a-f0-9]{64}$/)
      assert.equal(r.cells, cells[i])
      assert.equal(r.operations, version === 0 ? cells[i] : 1)
      assert.ok(Number.isSafeInteger(r.bytes) && r.bytes > 0)
      assert.ok(Array.isArray(r.scores) && r.scores.length === 4)
      for (const n of r.scores) {
        assert.ok(Number.isInteger(n) && n >= 0 && n <= r.cells)
        s.correct += n
      }
      if (r.scores.every(n => n === r.cells)) s.passed++
      for (const key of ['operations', 'cells', 'bytes']) s[key] += r[key]
    }
    return s
  })
}

export function table (totals) {
  return totals.map((r, i) => '| ' + [builds[i].toUpperCase(), i ? 'xlsx_fill_formula' : 'xlsx_set_cell',
    r.operations, r.bytes.toLocaleString('en-US'), r.cells, r.correct + '/' + (4 * r.cells), r.passed + '/8'].join(' | ') + ' |').join('\n')
}

export function audit () {
  assert.deepEqual(JSON.parse(read(base + 'manifest.json')), signatures())
  const rows = builds.map(id => read(base + id + '.jsonl').toString().trim().split('\n').map(JSON.parse))
  return { rows, totals: summary(...rows) }
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
