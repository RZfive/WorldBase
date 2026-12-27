import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const root = new URL('../../docs/evals/agent-worksheets-2026-12-26/', import.meta.url)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c61', 'c62']
const totals = ['sheets', 'windows', 'index', 'matrices', 'cells', 'values', 'formulas', 'expressions',
  'extras', 'whitespace', 'differentDates', 'other']

export function summary (left, right) {
  // Include all files in the same order without filtering on comparison results.
  assert.equal(left.length, 200)
  assert.equal(right.length, 200)
  assert.equal(new Set(left.map(r => r.key)).size, 200)
  const pair = r => [r.key, r.input, r.sheets, r.windows, r.cells, r.formulas]
  assert.deepEqual(left.map(pair), right.map(pair))
  return [left, right].map(rows => {
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), ['key', 'input', ...totals])
      assert.match(row.key, /^[a-zA-Z0-9_-]{1,30}$/)
      assert.match(row.input, /^[a-f0-9]{64}$/)
      for (const field of totals) assert.ok(Number.isSafeInteger(row[field]) && row[field] >= 0)
      assert.ok(row.sheets > 0 && row.matrices <= row.index && row.index <= 1)
      assert.equal(row.windows % 3, 0)
      assert.ok(row.windows <= row.sheets * 3)
      assert.equal(row.cells, 20 * row.windows)
      assert.equal(row.values + row.whitespace + row.differentDates + row.other, row.cells)
      assert.ok(row.expressions <= row.formulas && row.formulas + row.extras <= row.cells)
    }
    const s = Object.fromEntries(totals.map(k => [k, rows.reduce((n, r) => n + r[k], 0)]))
    assert.deepEqual([s.sheets, s.windows, s.cells, s.formulas], [284, 849, 16980, 810])
    return { ...s, exactBooks: rows.filter(r => r.values === r.cells && r.expressions === r.formulas && !r.extras).length }
  })
}

const format = n => n.toLocaleString('en-US')
export function table (counts) {
  return counts.map((s, i) => '| ' + [builds[i].toUpperCase(), s.index + '/200', s.matrices + '/200',
    format(s.values) + '/' + format(s.cells), s.expressions + '/' + s.formulas, s.extras,
    s.exactBooks + '/200'].join(' | ') + ' |').join('\n')
}

export function audit () {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  const history = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  assert.deepEqual(Object.keys(manifest.sources), ['worksheet_samples.py', 'worksheet-check.mjs', 'sheets.py',
    'offline-cli.mjs', 'agents.mjs', 'relay.mjs'])
  for (const [name, digest] of Object.entries(manifest.sources)) {
    assert.equal(hash(readFileSync(new URL(name, import.meta.url))), digest, name)
  }
  const rows = builds.map(id => {
    const bytes = readFileSync(new URL(id + '.jsonl', root))
    assert.equal(manifest.records[id], hash(bytes))
    assert.equal(manifest.cli[id], history.binaries[id.toUpperCase()])
    return bytes.toString().trim().split('\n').map(JSON.parse)
  })
  return { rows, counts: summary(...rows) }
}

if (process.argv[1] === import.meta.filename) {
  const { counts } = audit()
  console.log(table(counts))
}
