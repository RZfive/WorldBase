// Offline XLSX transport and parser check. A script supplies every tool call.
// Only counts, input IDs and digests leave the isolated test directories.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const same = (a, b) => a === b || (typeof a === 'number' && typeof b === 'number' &&
  Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(b)))

function address (row, col) {
  let label = ''
  for (; col > 0; col = Math.floor((col - 1) / 26)) label = String.fromCharCode(65 + (col - 1) % 26) + label
  return label + row
}

function lookup (tab) {
  if (!tab) return () => undefined
  if (tab.sparse) {
    const cells = new Map(tab.rows)
    return (r, c, id) => cells.get(id) ?? null
  }
  return (r, c) => tab.rows[r - tab.startRow]?.[c - tab.startColumn] ?? null
}

export function compare (cases, tabs) {
  // Overlapping windows count repeatedly. The counts are observations,
  // not a claim about the number of distinct coordinates or problems.
  assert.equal(tabs.length, cases.length)
  const count = { cells: 0, values: 0, formulas: 0, expressions: 0, extras: 0,
    whitespace: 0, differentDates: 0, other: 0 }
  for (const [i, check] of cases.entries()) {
    const tab = tabs[i]
    const get = lookup(tab)
    const formulas = tab?.formulas ?? {}
    for (const [y, row] of check.rows.entries()) {
      for (const [x, want] of row.entries()) {
        const r = check.startRow + y, c = check.startColumn + x
        const id = address(r, c)
        const value = get(r, c, id)
        count.cells++
        if (tab && same(value, want)) count.values++
        else if (value === '' && typeof want === 'string' && /^[ \t\r\n]+$/.test(want)) count.whitespace++
        else if (Object.hasOwn(tab?.date_serials ?? {}, id)) count.differentDates++
        else count.other++
        if (Object.hasOwn(check.formulas, id)) {
          count.formulas++
          if (formulas[id] === check.formulas[id]) count.expressions++
        } else if (Object.hasOwn(formulas, id)) count.extras++
      }
    }
  }
  return count
}

function decoded (message) {
  try { return JSON.parse(message?.content) } catch { return null }
}

async function checkOne (context, file, spec, ranges) {
  const { key, sheets, cases } = spec
  const path = 'input.xlsx'
  const select = cases.filter(tab => tab.length)
  const batches = ranges ? select.map(tab => ({ batch: tab.map(({ sheet, range }) =>
    ['doc_parse', { path, sheet, range }]) })) : []
  const result = await replay(context, {
    id: key, files: { [path]: file }, nativeTool: 'doc_parse',
    prompt: 'Inspect the worksheets in input.xlsx. Read the requested cells. No edits.'
  }, () => [['doc_parse', { path }], ...batches, finish])
  assert.ok(result.report.done && result.code === 0)
  assert.ok(file.equals(readFileSync(join(result.workspace, path))), 'Input changed')
  const receipts = result.requests.at(-1).messages.filter(m => m.role === 'tool')
  const first = decoded(receipts.shift())
  const directory = Array.isArray(first?.sheets) && first.sheets.length === sheets.length &&
    first.sheets.every((tab, i) => tab.name === sheets[i])
  const matrix = directory && first.sheets.every(tab => Array.isArray(tab.rows))
  const artifactDir = join(result.workspace, '.worldbase', 'document-artifacts')
  const files = readdirSync(artifactDir).filter(name => name.endsWith('.json'))
  assert.equal(files.length, 1, key)
  const artifact = JSON.parse(readFileSync(join(artifactDir, files[0])))
  if (directory) assert.equal(artifact.id, first.artifact_id)
  const full = artifact.parsed.sheets
  const windows = cases.flat()
  const imported = compare(windows, windows.map(w => full.find(tab => tab.name === w.sheet)))
  const row = { key, input: sha(file), sheets: sheets.length, windows: windows.length,
    index: Number(directory), matrices: Number(matrix), ...imported }
  if (!ranges) return row

  assert.equal(receipts.length, windows.length)
  const recovered = windows.map((w, j) => {
    const response = decoded(receipts[j])
    assert.equal(response?.range, w.range, key)
    assert.equal(response.complete, true, key)
    assert.equal(response.next_range, null)
    assert.equal(response.sheets.length, 1)
    const tab = response.sheets[0]
    assert.equal(tab.name, w.sheet)
    assert.equal(tab.startRow, w.startRow)
    assert.equal(tab.startColumn, w.startColumn)
    assert.equal(tab.sparse, false)
    assert.equal(tab.rows.length, 4)
    assert.ok(tab.rows.every(row => row.length === 5))
    const addresses = new Set(w.rows.flatMap((row, y) => row.map((_, x) => address(w.startRow + y, w.startColumn + x))))
    for (const map of [tab.formulas, tab.date_serials ?? {}]) {
      assert.ok(Object.keys(map).every(k => addresses.has(k)), 'Out-of-range metadata')
    }
    const importedTab = full.find(sheet => sheet.name === w.sheet)
    const get = lookup(importedTab)
    for (const [y, row] of tab.rows.entries()) {
      for (const [x, value] of row.entries()) {
        const r = w.startRow + y, c = w.startColumn + x
        const id = address(r, c)
        assert.equal(value, get(r, c, id), key + '/' + id + ' value differs between selection and full import')
        assert.equal(tab.formulas[id], importedTab.formulas[id], key + '/' + id + ' formula differs')
        if (Object.hasOwn(tab.date_serials ?? {}, id)) assert.ok(Number.isFinite(tab.date_serials[id]))
      }
    }
    return tab
  })
  const scoped = compare(windows, recovered)
  for (const key of ['cells', 'values', 'formulas', 'expressions', 'extras', 'whitespace']) {
    assert.equal(scoped[key], imported[key], key)
  }
  return { ...row, ...scoped }
}

export async function runWorksheets ({ limit, ranges, observe = () => {} }) {
  assert.ok([5, 200].includes(limit))
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN, 'Set WORLDBASE_BENCH_BIN to the CLI under test')
  const base = mkdtempSync('/private/tmp/wb-sheet-inputs-')
  const rows = []
  try {
    const result = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'worksheet_samples.py'),
      join(data, 'ss.tar.gz'), base, String(limit)], { encoding: 'utf8', timeout: 180000, maxBuffer: 4000000 })
    assert.equal(result.status, 0, 'Check the SpreadsheetBench input archive and openpyxl 3.1.5')
    const all = result.stdout.trim().split('\n').map(JSON.parse)
    assert.equal(all.length, limit)
    for (const [i, spec] of all.entries()) {
      const cleanups = []
      try {
        const row = await checkOne({ after: f => cleanups.push(f) },
          readFileSync(join(base, i + '.xlsx')), spec, ranges)
        rows.push(row)
        observe(row)
      } finally {
        for (const cleanup of cleanups) cleanup()
      }
    }
    return rows
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { ranges: { type: 'boolean' }, sample: { type: 'boolean' } } })
  await runWorksheets({ limit: values.sample ? 5 : 200, ranges: values.ranges === true,
    observe: row => console.log(JSON.stringify(row)) })
}
