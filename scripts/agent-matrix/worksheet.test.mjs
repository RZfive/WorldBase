import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { compare, runWorksheets } from './worksheet-check.mjs'
import { audit, summary, table } from './worksheet-report.mjs'

test('workbook reader records pair all inputs and include the regressions', () => {
  const { rows, counts } = audit()
  const extract = s => [s.index, s.matrices, s.cells, s.values, s.formulas, s.expressions,
    s.extras, s.exactBooks, s.whitespace, s.differentDates, s.other]
  assert.deepEqual(counts.map(extract), [
    [184, 184, 16980, 16892, 810, 784, 0, 186, 0, 0, 88],
    [200, 187, 16980, 16962, 810, 810, 0, 196, 12, 6, 0]
  ])
  const exact = r => r.values === r.cells && r.formulas === r.expressions && r.extras === 0
  const [old, current] = rows.map(list => new Set(list.filter(exact).map(row => row.key)))
  assert.deepEqual([...old].filter(k => !current.has(k)).sort(), ['275-49', '47766', '99-24'])
  assert.equal([...current].filter(k => !old.has(k)).length, 13)
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
  assert.ok(read('benchmarks/results/agent-worksheets.md').includes(table(counts)))
  for (const path of ['README.md', 'README.en.md', 'benchmarks/datasets/README.md']) {
    assert.ok(read(path).includes('results/agent-worksheets.md'), path)
  }
})

test('reject changed inputs, impossible totals, duplicates, reordered or missing worksheets', () => {
  const { rows: [old, current] } = audit()
  assert.throws(() => summary(old, current.slice(1)))
  assert.throws(() => summary(old, [...current].reverse()))
  const duplicate = [...old.slice(0, -1), old[0]]
  assert.throws(() => summary(duplicate, duplicate))
  for (const change of [{ input: '0'.repeat(64) }, { extras: -1 }, { values: 123456 },
    { formulas: 123456 }, { matrices: 2 }, { windows: 2 }, { extra: 'data' }]) {
    const rows = [{ ...current[0], ...change }, ...current.slice(1)]
    assert.throws(() => summary(old, rows))
  }
})

test('compare dense and sparse ranges by absolute coordinates and distinguish formula from cached result', () => {
  const area = { startRow: 12, startColumn: 26, rows: [[null, 1, '1', '', true], [' ', 2, 3, 4, 5]],
    formulas: { AA12: '1', AB13: 'A1+1' } }
  const tab = { ...area, rows: [[null, 1.00000000002, '1', '', true], [' ', 2, 3, 4, 5]] }
  const ok = { cells: 10, values: 10, formulas: 2, expressions: 2, extras: 0, whitespace: 0, differentDates: 0, other: 0 }
  assert.deepEqual(compare([area], [tab]), ok)
  const sparse = { sparse: true, formulas: { AA12: '1', AB13: 'A1+2', Z12: 'A2' }, date_serials: { AB13: 3 },
    rows: [['AA12', 1], ['AB12', 1], ['AC12', ''], ['AD12', 1], ['Z13', ''], ['AA13', 2],
      ['AB13', '1900-01-03'], ['AC13', 4], ['AD13', 5.0001]] }
  assert.deepEqual(compare([area], [sparse]), { ...ok, values: 5, expressions: 1, extras: 1,
    whitespace: 1, differentDates: 1, other: 3 })
  assert.deepEqual(compare([area], [null]), { ...ok, values: 0, expressions: 0, other: 10 })
})

test('public XLSX files replay ranges through the CLI with full import as a cross-check', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(join(data, 'ss.tar.gz'))
}, async () => {
  const rows = await runWorksheets({ limit: 5, ranges: true })
  assert.deepEqual(rows, audit().rows[1].slice(0, 5))
})
