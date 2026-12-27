// Compare worksheet visibility and the layout of small, requested pages.
// Only counts and public file digests are retained. No model is contacted.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const sha = x => createHash('sha256').update(x).digest('hex')
const parse = fields => ['doc_parse', { path: 'input.xlsx', ...fields }]

export function checkGeometry (spec, receipts) {
  const { input, key, groups } = spec
  const [first, ...result] = receipts
  assert.deepEqual(first.sheets.map(s => s.name), groups.map(g => g.sheet))
  const cases = groups.flatMap(g => g.cases.map(check => [g.sheet, check]))
  assert.equal(result.length, cases.length)
  const counts = { key, input, sheets: groups.length, hidden: groups.filter(g => g.visibility !== 'visible').length,
    directory: 0, windows: cases.length, classified: 0, covered: 0, withMerges: 0, offPageAnchors: 0,
    withRows: 0, withColumns: 0, defaultRows: 0, exact: 0 }
  for (const [i, group] of groups.entries()) {
    if (group.visibility === first.sheets[i].visibility) counts.directory++
  }
  for (const [i, [sheet, check]] of cases.entries()) {
    const receipt = result[i]
    assert.ok(receipt.complete && receipt.next_range === null && receipt.sheets.length === 1)
    assert.equal(receipt.range, check.range)
    const [tab] = receipt.sheets
    assert.equal(tab.name, sheet)
    assert.deepEqual([tab.startRow, tab.startColumn], check.start)
    assert.equal(tab.rows.length, check.shape[0])
    assert.ok(tab.rows.every(row => row.length === check.shape[1]))
    if (check.default_probe) counts.defaultRows++
    if (tab.visibility === check.visibility) counts.classified++
    if (check.merged_ranges.length) counts.withMerges++
    if (check.hidden_row_count) counts.withRows++
    if (check.hidden_column_count) counts.withColumns++
    const addresses = new Set()
    for (const [y, r] of tab.rows.entries()) {
      for (const [x] of r.entries()) {
        let c = x + tab.startColumn, label = ''
        while (c > 0) {
          label = String.fromCharCode(65 + ((c - 1) % 26)) + label
          c = Math.floor((c - 1) / 26)
        }
        addresses.add(label + (y + tab.startRow))
      }
    }
    if (check.merged_ranges.some(a => !addresses.has(a.split(':')[0]))) counts.offPageAnchors++
    const layout = tab.layout
    if (!layout?.available || !layout.complete) continue
    counts.covered++
    if (tab.visibility === check.visibility &&
        layout.merge_count === check.merged_ranges.length &&
        layout.hidden_row_count === check.hidden_row_count && layout.hidden_column_count === check.hidden_column_count &&
        ['merged_ranges', 'hidden_rows', 'hidden_columns'].every(k =>
          Array.isArray(layout[k]) && JSON.stringify(layout[k].slice().sort()) === JSON.stringify(check[k].slice().sort()))) {
      counts.exact++
    }
  }
  return counts
}

async function one (t, file, spec, baseline) {
  assert.equal(sha(file), spec.input)
  const steps = [parse({ sheet_start: 1 })]
  for (const { sheet, cases } of spec.groups) {
    steps.push({ batch: cases.map(item => parse({ sheet, range: item.range, ...(!baseline && { include_layout: true }) })) })
  }
  const task = { id: spec.key, files: { 'input.xlsx': file }, nativeTool: 'doc_parse',
    prompt: 'Inspect the workbook directory and requested ranges. Do not change the workbook.' }
  const result = await replay(t, task, () => [...steps, finish])
  assert.ok(result.report.done && result.code === 0)
  assert.equal(sha(readFileSync(join(result.workspace, 'input.xlsx'))), spec.input)
  const receipts = result.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))
  return checkGeometry(spec, receipts)
}

export async function runLayout ({ sample, baseline, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const dir = mkdtempSync('/private/tmp/wb-worksheet-geometry-')
  try {
    const n = sample ? 5 : 200
    const ref = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'worksheet_layout.py'),
      join(data, 'ss.tar.gz'), dir, String(n)], { encoding: 'utf8', timeout: 180000, maxBuffer: 4000000 })
    assert.equal(ref.status, 0)
    const specs = ref.stdout.trim().split('\n').map(s => JSON.parse(s))
    assert.equal(specs.length, n)
    const rows = []
    for (const [i, spec] of specs.entries()) {
      const hooks = []
      try {
        const row = await one({ after: f => hooks.push(f) }, readFileSync(join(dir, i + '.xlsx')), spec, baseline)
        rows.push(row)
        observe(row)
      } finally { for (const f of hooks) f() }
    }
    return rows
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { sample: { type: 'boolean' }, baseline: { type: 'boolean' } } })
  await runLayout({ ...values, observe: r => console.log(JSON.stringify(r)) })
}
