import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { archive, operations, runMonths } from './bike-months.mjs'
import { audit, compare, table } from './bike-months-report.mjs'

test('both monthly report runs agree on values, formulas, totals, revisions and recalculation', () => {
  const { totals } = audit()
  assert.deepEqual(totals.map(t => t.operations), [5872, 48])
  assert.deepEqual(totals.map(t => t.bytes), [454638, 49116])
  const report = new URL('../../benchmarks/results/agent-worksheets.md', import.meta.url)
  assert.ok(readFileSync(report, 'utf8').includes(table(totals)))
  const values = [['001', true, 1.2, null, 0, '=3', 'a', 'b']]
  const input = { sheet: 'Daily', values }
  assert.equal(operations(input, false).length, 9)
  assert.deepEqual(operations(input, true), [
    { op: 'xlsx_set_range', sheet: 'Daily', range: 'B7:I7', values },
    { op: 'xlsx_fill_formula', sheet: 'Daily', range: 'J7:J7', formula: 'SUM(E7:F7)' }
  ])
})

test('month checks reject changed templates, missing days, mismatched totals and wrong request sizes', () => {
  const { rows: [a, b] } = audit()
  for (const [field, value] of Object.entries({
    month: '2011-02', source: a[1].source, rows: 30, total: 0, values: 247, formulas: 30,
    checked: 61, operations: 1, bytes: a[0].bytes
  })) {
    assert.throws(() => compare(a, [{ ...b[0], [field]: value }, ...b.slice(1)]))
  }
  assert.throws(() => compare(a.slice(1), b.slice(1)))
})

test('real monthly drafts preserve literal text, types and protected layout including February 29', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
    process.env.WORLDBASE_BENCH_CALC !== '1' || !existsSync(archive), timeout: 180000
}, async () => {
  const { rows: [, b] } = audit()
  assert.deepEqual(await runMonths({ bulk: true, sample: true }), [b[0], b[13]])
})
