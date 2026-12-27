// Reproduce the same monthly reports both ways and check the drafts,
// including the values calculated in an independent, sandboxed workbook.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
export const archive = join(data, 'uci-bikes.zip')

export function operations ({ sheet, values }, bulk) {
  const last = values.length + 6
  const specs = bulk
    ? [{ op: 'xlsx_set_range', sheet, range: 'B7:I' + last, values }]
    : values.flatMap((row, i) => row.map((value, j) => ({
        op: 'xlsx_set_cell', sheet, address: 'BCDEFGHI'[j] + (7 + i), value,
      })))
  return [...specs, { op: 'xlsx_fill_formula', sheet, range: 'J7:J' + last, formula: 'SUM(E7:F7)' }]
}

async function run (root, input, bulk) {
  const { month, sheet, source, values } = input
  const original = readFileSync(join(root, month + '.xlsx'))
  assert.equal(sha(original), source)
  const ops = operations(input, bulk)
  const cleanup = []
  const path = 'daily.xlsx'
  try {
    const result = await replay({ after: f => cleanup.push(f) }, {
      id: month, nativeTool: 'doc_parse,doc_draft', files: { [path]: original },
      prompt: 'Inspect daily.xlsx. Stage a draft containing the requested monthly data and totals. Leave the original intact.',
    }, dir => [
      ['doc_parse', { path }],
      ['doc_draft', { kind: 'xlsx', file_path: join(dir, path), ops }],
      finish,
    ])
    assert.ok(result.report.done && result.code === 0, month)
    assert.ok(readFileSync(join(result.workspace, path)).equals(original))
    const last = result.requests.at(-1).messages.findLast(m => m.role === 'tool').content
    assert.ok(last.startsWith('{'), last.slice(0, 140))
    const info = JSON.parse(last)
    assert.equal(info.success, true)
    assert.equal(info.changes.counts.total, 9 * values.length)
    assert.ok(info.changes.truncated && info.changes.items.length <= 12)
    assert.deepEqual(info.changes.formula_fills, { total: 1, truncated: false,
      ranges: [{ sheet, range: ops.at(-1).range }], recalculated: false })
    if (bulk) {
      const api = result.requests[0].tools.find(t => t.function.name === 'doc_draft').function.parameters
      assert.ok(api.properties.ops.items.properties.op.enum.includes('xlsx_set_range'))
      assert.deepEqual(info.changes.value_ranges, { total: 1, truncated: false,
        ranges: [{ sheet, range: ops[0].range }] })
    } else assert.equal(info.changes.value_ranges, undefined)
    const folder = join(result.workspace, '.worldbase', 'document-drafts')
    const files = readdirSync(folder).filter(x => x.endsWith('.xlsx'))
    assert.equal(files.length, 1)
    writeFileSync(join(root, month + '-draft.xlsx'), readFileSync(join(folder, files[0])), { flag: 'wx' })
    return { month, source, operations: ops.length, bytes: Buffer.byteLength(JSON.stringify(ops)) }
  } finally { for (const f of cleanup) f() }
}

export async function runMonths ({ bulk, sample = false, emit = () => {} } = {}) {
  assert.equal(typeof bulk, 'boolean')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const root = mkdtempSync('/private/tmp/wb-months-')
  const invoke = mode => execFileSync('/usr/bin/python3',
    ['-B', join(import.meta.dirname, 'bike_months.py'), mode, root, archive, ...(sample ? ['--sample'] : [])],
    { encoding: 'utf8', timeout: 90000, maxBuffer: 1024 * 1024 })
  try {
    const inputs = invoke('prepare').trim().split('\n').map(s => JSON.parse(s))
    assert.equal(inputs.length, sample ? 2 : 24)
    const edits = []
    for (const input of inputs) edits.push(await run(root, input, bulk))
    const reports = JSON.parse(invoke('check'))
    assert.equal(reports.length, edits.length)
    return reports.map((report, i) => {
      assert.equal(report.month, edits[i].month)
      const item = { ...edits[i], ...report, formulas: report.rows, checked: report.rows * 2 }
      emit(item)
      return item
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  await runMonths({ bulk: process.argv.includes('--bulk'), sample: process.argv.includes('--sample'),
    emit: r => console.log(JSON.stringify(r)) })
}
