import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkFills, checkMatrix, operations } from './formula-fill.mjs'
import { audit, summary, table } from './formula-fill-report.mjs'
import { data } from './tasks.mjs'

test('native formula copies keep every original target and all four recalculations', () => {
  const { totals } = audit()
  assert.deepEqual(totals, [
    { cells: 54, operations: 54, bytes: 6819, correct: 216, passed: 8 },
    { cells: 54, operations: 8, bytes: 1165, correct: 216, passed: 8 }
  ])
  const report = new URL('../../benchmarks/results/agent-worksheets.md', import.meta.url)
  assert.ok(readFileSync(report, 'utf8').includes(table(totals)))
})

test('formula reports reject a change of input or template, double-counting and bad variant scores', () => {
  const { rows: [a, b] } = audit()
  assert.throws(() => summary(a, b.slice(0, 7)))
  for (const change of [{ reference: 'd'.repeat(64) }, { input: 'a'.repeat(64) }, { operations: 2 },
    { scores: [4, 4, 4, 5] }, { scores: [4, 4, 4] }, { bytes: 0 }, { extra: true }]) {
    assert.throws(() => summary(a, [{ ...b[0], ...change }, ...b.slice(1)]))
  }
  const [, less] = summary(a, [{ ...b[0], scores: [4, 4, 4, 3] }, ...b.slice(1)])
  assert.equal(less.correct, 215)
  assert.equal(less.passed, 7)
})

test('only the top-left expression reaches the fill operation', () => {
  const task = { cells: 2, target: 'B4:B5' }
  const formulas = { B4: '=IF(A4="A5",1,0)', B5: '=IF(A5="A5",1,0)' }
  assert.equal(operations(task, formulas, false).length, 2)
  assert.deepEqual(operations(task, formulas, true), [
    { op: 'xlsx_fill_formula', sheet: 'Data', range: task.target, formula: 'IF(A4="A5",1,0)' }
  ])
})

const cli = process.platform === 'darwin' && !!process.env.WORLDBASE_BENCH_BIN
test('2,000 formulas in eight rectangles agree with the openpyxl translator', { skip: !cli }, async t => {
  assert.deepEqual(await checkMatrix(t), { rectangles: 8, formulas: 2000 })
})
test('the native 19-cell fill preserves workbook layout and recalculates on four sets of inputs', {
  skip: !cli || process.env.WORLDBASE_BENCH_CALC !== '1' || !existsSync(join(data, 'ss.tar.gz'))
}, async () => {
  const rows = await checkFills({ fill: true, sample: true })
  assert.deepEqual(rows, audit().rows[1].filter(r => r.id === '18385'))
})
