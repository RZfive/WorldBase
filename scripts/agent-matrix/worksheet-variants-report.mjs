import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-workbooks-2026-12-26/', import.meta.url)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFileSync(new URL(name, dir))
const parse = bytes => bytes.toString().trim().split('\n').map(s => JSON.parse(s))
const sources = [
  'worksheet-variants.mjs', 'worksheet_variants.py', 'worksheet-check.mjs', 'worksheet_samples.py',
  'sheets.py', 'offline-cli.mjs', 'agents.mjs', 'relay.mjs', 'tasks.mjs'
]
const builds = ['c66', 'c67']
const observed = ['cells', 'values', 'formulas', 'expressions', 'extras', 'whitespace', 'differentDates', 'other']
const full = ['cells', 'equal', 'whitespace', 'padding', 'dates', 'other', 'missing', 'extra', 'emptyExtra', 'formulas', 'matching', 'extraFormulas']
const success = r => r.full.equal === r.full.cells && r.full.formulas === r.full.matching &&
  r.full.extra === 0 && r.full.extraFormulas === 0
const matched = r => r.sample.cells === r.sample.values && r.sample.expressions === r.sample.formulas && !r.sample.extras

function counts (fields, r) {
  assert.deepEqual(Object.keys(r), fields)
  for (const n of Object.values(r)) assert.ok(Number.isSafeInteger(n) && n >= 0)
}

export function inspect (rows) {
  assert.equal(rows.length, 600)
  const duplicates = new Map()
  const byKey = new Map()
  for (const [i, r] of rows.entries()) {
    assert.deepEqual(Object.keys(r), ['key', 'variant', 'input', 'sheets', 'windows', 'index', 'matrices', 'sample', 'full'])
    assert.match(r.key, /^[a-zA-Z0-9_-]{1,32}$/)
    assert.equal(r.variant, Math.floor(i / 200) + 1)
    assert.match(r.input, /^[0-9a-f]{64}$/)
    assert.ok(Number.isSafeInteger(r.sheets) && r.sheets > 0 && Number.isSafeInteger(r.windows) &&
      r.windows >= 0 && r.windows <= r.sheets * 3 && r.windows % 3 === 0)
    assert.ok([0, 1].includes(r.index) && [0, 1].includes(r.matrices) && r.matrices <= r.index)
    const f = r.full, s = r.sample
    counts(full, f)
    counts(observed, s)
    assert.equal(f.cells, f.equal + f.whitespace + f.padding + f.dates + f.other + f.missing)
    assert.ok(f.emptyExtra <= f.extra && f.matching <= f.formulas && f.formulas <= f.cells)
    assert.equal(s.cells, r.windows * 20)
    assert.equal(s.cells, s.values + s.whitespace + s.differentDates + s.other)
    assert.ok(s.expressions <= s.formulas && s.formulas + s.extras <= s.cells)
    const group = byKey.get(r.key) ?? []
    group.push(r)
    byKey.set(r.key, group)
    const same = duplicates.get(r.input) ?? []
    same.push(r)
    duplicates.set(r.input, same)
  }
  assert.equal(byKey.size, 200)
  for (const group of byKey.values()) assert.deepEqual(group.map(r => r.variant), [1, 2, 3])
  assert.equal(duplicates.size, 599)
  for (const same of duplicates.values()) {
    for (const row of same.slice(1)) {
      assert.deepEqual(row.full, same[0].full)
      assert.deepEqual(row.sample, same[0].sample)
    }
  }
  const total = key => rows.reduce((a, r) => a + r[key], 0)
  const sum = (key, fields) => Object.fromEntries(fields.map(field => [field, rows.reduce((n, r) => n + r[key][field], 0)]))
  return {
    books: rows.length, sheets: total('sheets'), windows: total('windows'), directory: total('index'),
    sample: sum('sample', observed), full: sum('full', full), sampled: rows.filter(matched).length,
    exact: rows.filter(success).length, exactUnique: [...duplicates.values()].filter(xs => xs.every(success)).length,
    across: [...byKey.values()].filter(group => group.every(success)).length,
    groups: [1, 2, 3].map(v => rows.filter(r => r.variant === v && success(r)).length)
  }
}

export function compareRuns (before, after) {
  const totals = [inspect(before), inspect(after)]
  const pair = rows => rows.map(r => [r.variant, r.key, r.input, r.sheets, r.windows, r.sample.cells,
    r.sample.formulas, r.full.cells, r.full.formulas])
  assert.deepEqual(pair(before), pair(after))
  const changed = (left, right) => left.flatMap((r, i) => success(r) && !success(right[i]) ? [r.key + '/' + r.variant] : [])
  return { totals, gains: changed(after, before), losses: changed(before, after) }
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  const archive = JSON.parse(read('../agent-worksheets-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.sha256, archive.sha256)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const name of sources) assert.equal(hash(readFileSync(new URL(name, import.meta.url))), manifest.sources[name], name)
  const rows = builds.map(b => {
    const content = read(b + '.jsonl')
    assert.equal(manifest.binaries[b], release.binaries[b.toUpperCase()])
    assert.equal(manifest.records[b], hash(content))
    return parse(content)
  })
  const original = read('../agent-worksheets-2026-12-26/c62.jsonl')
  assert.equal(hash(original), archive.records.c62)
  const legacy = rows[0].slice(0, 200).map(({ variant, full, sample, ...other }) => ({ ...other, ...sample }))
  assert.deepEqual(legacy, parse(original))
  return { rows, ...compareRuns(...rows) }
}

export function table (totals) {
  const format = n => n.toLocaleString('en-US')
  return totals.map(({ full: f, sampled, exact, exactUnique, across }, i) => '| ' +
    [builds[i].toUpperCase(), format(f.equal) + '/' + format(f.cells), format(f.matching) + '/' + format(f.formulas),
      f.extra, sampled + '/600', exact + '/600', exactUnique + '/599', across + '/200'].join(' | ') + ' |').join('\n')
}

if (process.argv[1] === import.meta.filename) {
  const { totals, gains, losses } = audit()
  console.log(table(totals))
  console.log(JSON.stringify({ gains, losses }))
}
