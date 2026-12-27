import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { populated, run } from './worksheet-variants.mjs'
import { audit, compareRuns, table } from './worksheet-variants-report.mjs'

test('all three inputs per workbook are scored independently before grouping and deduplication', () => {
  const { totals, gains, losses } = audit()
  for (const [i, t] of totals.entries()) {
    assert.deepEqual([t.books, t.sheets, t.directory, t.windows, t.sample.cells, t.sample.formulas],
      [600, 852, 600, 2547, 50940, 2410])
    assert.deepEqual([t.full.cells, t.full.formulas, t.full.matching, t.full.extraFormulas, t.full.extra],
      [1182204, 73917, 73917, 0, 10])
    assert.equal(t.full.whitespace, i === 0 ? 2964 : 0)
    assert.equal(t.full.dates, 243)
    assert.equal(t.full.equal, i === 0 ? 1178997 : 1181961)
    assert.deepEqual(t.groups, i === 0 ? [193, 193, 193] : [196, 196, 196])
    assert.equal(t.exact, i === 0 ? 579 : 588)
    assert.equal(t.exactUnique, t.exact - 1)
    assert.equal(t.sampled, i === 0 ? 588 : 594)
    assert.equal(t.across, i === 0 ? 193 : 196)
  }
  assert.match(table(totals), /588\/600/)
  assert.deepEqual(gains.sort(), ['524-2', '99-24', '275-49'].flatMap(key => [1, 2, 3].map(v => key + '/' + v)).sort())
  assert.deepEqual(losses, [])
})

test('the complete comparison rejects omissions, invalid counters, repeated keys, reordering and altered digests', () => {
  const { rows } = audit()
  for (const change of [
    a => a.pop(),
    a => a.splice(0, 2, a[1], a[0]),
    a => { a[400].variant = 1 },
    a => { a[0].key = a[1].key },
    a => { a[0].input = 'a'.repeat(64) },
    a => { a[0].full.equal-- },
    a => { a[0].full.matching = a[0].full.formulas + 1 },
    a => { a[0].sample.extras = -1 },
    a => { a[0].full.data = 'must not contain original values' }
  ]) {
    const copy = structuredClone(rows[1])
    change(copy)
    assert.throws(() => compareRuns(rows[0], copy))
  }
})

test('full-sheet checks score extra data, types and mismatched formulas even when a selected window agrees', () => {
  const reference = [[[2, 27, '  ', null], [2, 28, true, null], [2, 29, 2, '1+1'], [3, 27, 2, null], [4, 27, 3, null]]]
  const sparse = { sparse: true, rows: [['AA2', ''], ['AB2', 1], ['AC2', 2], ['AA3', 2 + 1e-12], ['AA5', '']],
    formulas: { AC2: '2', AA5: '""' } }
  const dense = { startRow: 2, startColumn: 27, rows: [['', 1, 2], [2 + 1e-12], [null], ['']], formulas: sparse.formulas }
  for (const tab of [sparse, dense]) {
    assert.deepEqual(populated([tab], reference), {
      cells: 5, equal: 2, whitespace: 1, padding: 0, dates: 0, other: 1, missing: 1, extra: 1, emptyExtra: 1,
      formulas: 1, matching: 0, extraFormulas: 1
    })
  }
})

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(join(data, 'ss.tar.gz'))
test('the CLI can independently repeat all-cell and window checks for the five largest second inputs', { skip }, async () => {
  const { rows } = audit()
  const current = await run({ variants: [2], sample: true })
  assert.deepEqual(current, rows[1].slice(200, 205))
})
