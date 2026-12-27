import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { finish, replay } from './offline-cli.mjs'
import { checkGeometry, runLayout } from './worksheet-layout.mjs'
import { audit, compareRuns, table } from './worksheet-layout-report.mjs'

test('layout checks share the 200 frozen inputs and require an exact match per window', () => {
  const { totals } = audit()
  const common = { sheets: 284, hidden: 16, windows: 355, withMerges: 94, offPageAnchors: 54,
    withRows: 14, withColumns: 24, defaultRows: 1 }
  assert.deepEqual(totals[0], { ...common, directory: 0, classified: 0, covered: 0, exact: 0 })
  assert.deepEqual(totals[1], { ...common, directory: 284, classified: 355, covered: 355, exact: 355 })
  assert.match(table(totals), /355\/355/)
})

test('the layout comparison rejects altered samples, impossible counts, extra payloads and ordering errors', () => {
  const { rows } = audit()
  for (const change of [
    a => a.pop(),
    a => a.reverse(),
    a => { a[1].key = a[0].key },
    a => { a[0].input = 'f'.repeat(64) },
    a => { a[17].exact++ },
    a => { a[33].covered-- },
    a => { a[111].hidden = -1 },
    a => { a[10].withRows++ },
    a => { a[14].values = [] }
  ]) {
    const b = structuredClone(rows[1])
    change(b)
    assert.throws(() => compareRuns(rows[0], b))
  }
})

test('a missing off-page merge, wrong address, hidden flag or truncated layout cannot pass', () => {
  const expected = { merged_ranges: ['Z1:AB3'], hidden_rows: ['2:2'], hidden_columns: ['AA:AA'],
    hidden_row_count: 1, hidden_column_count: 1 }
  const sheet = 'Budget'
  const visibility = 'hidden'
  const spec = { key: 'x', input: 'y', groups: [{ sheet, visibility, cases: [
    { range: 'AA2:AB3', start: [2, 27], shape: [2, 2], visibility, ...expected }
  ] }] }
  const receipt = [{ sheets: [{ name: sheet, visibility }] },
    { complete: true, next_range: null, range: 'AA2:AB3', sheets: [{ name: sheet, visibility, startRow: 2,
      startColumn: 27, rows: [[null, null], [null, null]], layout: {
        ...expected, available: true, complete: true, merge_count: 1
      } }] }]
  const ok = checkGeometry(spec, receipt)
  assert.equal(ok.offPageAnchors, 1)
  assert.equal(ok.exact, 1)
  for (const patch of [
    { merged_ranges: [] }, { merged_ranges: ['AA2:AB3'] }, { complete: false },
    { hidden_columns: ['AB:AB'] }, { hidden_row_count: 0 }, { hidden_rows: [] }, { available: false }
  ]) {
    const changed = structuredClone(receipt)
    Object.assign(changed[1].sheets[0].layout, patch)
    assert.equal(checkGeometry(spec, changed).exact, 0)
  }
  receipt[1].sheets[0].visibility = 'visible'
  assert.equal(checkGeometry(spec, receipt).exact, 0)
  receipt[1].sheets[0].startColumn = 26
  assert.throws(() => checkGeometry(spec, receipt))
})

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(join(data, 'ss.tar.gz'))
test('the largest five public workbooks reproduce layout receipts through the CLI', { skip }, async () => {
  assert.deepEqual(await runLayout({ sample: true }), audit().rows[1].slice(0, 5))
})

function fixture () {
  const file = spawnSync('/usr/bin/python3', ['-B', '-c', `
from io import BytesIO
import openpyxl
import sys
wb = openpyxl.Workbook()
wb.active['A1'] = 'other-sheet-secret'
ws = wb.create_sheet('Budget')
ws.sheet_state = 'veryHidden'
ws['B2'] = 'anchor-secret'
ws.merge_cells('B2:D4')
ws['C5'] = 'stored-even-if-hidden'
ws.row_dimensions[5].hidden = True
ws.column_dimensions['C'].hidden = True
ws.merge_cells('A3000:B3000')
ws.row_dimensions[3000].hidden = True
buf = BytesIO()
wb.save(buf)
sys.stdout.buffer.write(buf.getvalue())
`])
  assert.equal(file.status, 0)
  return file.stdout
}

async function readRanges (t, steps) {
  const files = { 'book.xlsx': fixture() }
  const result = await replay(t, { files, nativeTool: 'doc_parse', prompt: 'Inspect the requested ranges.' },
    () => [...steps.map(step => ['doc_parse', { path: 'book.xlsx', ...step }]), finish])
  assert.ok(result.report.done && result.code === 0)
  assert.deepEqual(readFileSync(join(result.workspace, 'book.xlsx')), files['book.xlsx'])
  return result.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))
}

test('CLI layout is optional, keeps hidden values and does not pull in off-page contents', { skip }, async t => {
  const area = { sheet: 'Budget', range: 'C3:E6' }
  const [index, page, normal] = await readRanges(t, [{ sheet_start: 1 }, { ...area, include_layout: true }, area])
  assert.deepEqual(index.sheets.map(s => s.visibility), ['visible', 'veryHidden'])
  assert.doesNotMatch(JSON.stringify([index, page, normal]), /secret/)
  const [tab] = page.sheets
  assert.equal(tab.visibility, 'veryHidden')
  assert.equal(tab.rows[2][0], 'stored-even-if-hidden')
  assert.deepEqual(tab.layout, {
    available: true, complete: true, merged_ranges: ['B2:D4'], merge_count: 1,
    hidden_columns: ['C:C'], hidden_column_count: 1, hidden_rows: ['5:5'], hidden_row_count: 1
  })
  delete tab.layout
  assert.deepEqual(page, normal)
})

test('CLI layout and page completeness are independent on a tall worksheet', { skip }, async t => {
  const [page] = await readRanges(t, [{ sheet: 'Budget', range: 'A1:B5000', include_layout: true }])
  assert.equal(page.complete, false)
  assert.equal(page.range, 'A1:B2048')
  assert.equal(page.next_range, 'A2049:B5000')
  const [tab] = page.sheets
  assert.ok(tab.layout.complete)
  assert.deepEqual(tab.layout.merged_ranges, ['B2:D4'])
  assert.deepEqual(tab.layout.hidden_rows, ['5:5'])
  const [next] = await readRanges(t, [{ sheet: 'Budget', range: page.next_range, include_layout: true }])
  assert.equal(next.range, 'A2049:B4096')
  assert.deepEqual(next.sheets[0].layout.hidden_rows, ['3000:3000'])
  assert.deepEqual(next.sheets[0].layout.merged_ranges, ['A3000:B3000'])
})
