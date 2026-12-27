// Compare every populated cell and formula with the independent reference,
// plus the original three windows per nonempty sheet. No prompts or workbook
// content are recorded in the report.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { data } from './tasks.mjs'
import { replay, finish } from './offline-cli.mjs'
import { compare } from './worksheet-check.mjs'

const digest = x => createHash('sha256').update(x).digest('hex')
const same = (a, b) => a === b || (typeof a === 'number' && typeof b === 'number' &&
  Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(b)))
const date = v => typeof v === 'string' && /^-?(?:\d{4}-\d\d-\d\d|\d+:\d\d:\d\d)/.test(v)
const blank = v => typeof v === 'string' && /^[ \t\r\n]*$/.test(v)

function address (r, c) {
  let column = ''
  while (c > 0) {
    column = String.fromCharCode(65 + ((c - 1) % 26)) + column
    c = Math.floor((c - 1) / 26)
  }
  return column + r
}

export function populated (tabs, reference) {
  assert.equal(tabs.length, reference.length)
  const stats = { cells: 0, equal: 0, whitespace: 0, padding: 0, dates: 0, other: 0, missing: 0,
    extra: 0, emptyExtra: 0, formulas: 0, matching: 0, extraFormulas: 0 }
  for (const [i, tab] of tabs.entries()) {
    const stored = new Map()
    if (tab.sparse) {
      for (const [id, v] of tab.rows) {
        assert.ok(!stored.has(id))
        if (v !== null) stored.set(id, v)
      }
    } else {
      for (const [y, row] of tab.rows.entries()) {
        for (const [x, v] of row.entries()) {
          if (v !== null) stored.set(address(tab.startRow + y, tab.startColumn + x), v)
        }
      }
    }
    const formulas = new Map(Object.entries(tab.formulas ?? {}))
    for (const [row, col, expected, formula] of reference[i]) {
      const id = address(row, col)
      const got = stored.get(id)
      stats.cells++
      if (!stored.has(id)) stats.missing++
      else if (same(got, expected)) stats.equal++
      else if (blank(got) && blank(expected)) stats.whitespace++
      else if (typeof got === 'string' && typeof expected === 'string' && expected.trim() === got.trim()) stats.padding++
      else if (date(got) || date(expected)) stats.dates++
      else stats.other++
      stored.delete(id)
      if (formula !== null) {
        stats.formulas++
        if (formula === formulas.get(id)) stats.matching++
        formulas.delete(id)
      }
    }
    stats.extra += stored.size
    for (const v of stored.values()) if (v === '') stats.emptyExtra++
    stats.extraFormulas += formulas.size
  }
  return stats
}

function get (tab, r, c, sparse) {
  return tab.sparse ? (sparse.get(address(r, c)) ?? null) : (tab.rows[r - tab.startRow]?.[c - tab.startColumn] ?? null)
}

async function inspect (context, file, spec, reference) {
  const { key, input, variant, cases, sheets } = spec
  assert.equal(digest(file), input)
  const path = 'input.xlsx'
  const select = cases.filter(group => group.length).map(group => ({ batch: group.map(({ sheet, range }) =>
    ['doc_parse', { path, sheet, range }]) }))
  const result = await replay(context, {
    id: key + '/' + variant, files: { [path]: file }, nativeTool: 'doc_parse',
    prompt: 'Inspect the worksheets in input.xlsx. Read the requested cells. No edits.'
  }, () => [['doc_parse', { path }], ...select, finish])
  assert.ok(result.report.done && result.code === 0)
  assert.equal(digest(readFileSync(join(result.workspace, path))), input)
  const receipts = result.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))
  const first = receipts.shift()
  const directory = first.sheets?.length === sheets.length && first.sheets.every((tab, i) => tab.name === sheets[i])
  const matrix = directory && first.sheets.every(tab => Array.isArray(tab.rows))
  const folder = join(result.workspace, '.worldbase', 'document-artifacts')
  const records = readdirSync(folder).filter(s => s.endsWith('.json'))
  assert.equal(records.length, 1)
  const artifact = JSON.parse(readFileSync(join(folder, records[0])))
  assert.equal(artifact.id, first.artifact_id)
  const tabs = artifact.parsed.sheets
  assert.deepEqual(tabs.map(t => t.name), sheets)
  const lookup = new Map(tabs.map(tab => [tab.name, [tab, tab.sparse ? new Map(tab.rows) : null]]))
  const samples = cases.flat()
  assert.equal(receipts.length, samples.length)
  const selected = samples.map((w, n) => {
    const result = receipts[n]
    assert.ok(result.complete && result.next_range === null && result.range === w.range)
    assert.equal(result.sheets.length, 1)
    const [tab] = result.sheets
    assert.equal(tab.name, w.sheet)
    assert.equal(tab.sparse, false)
    assert.deepEqual([tab.startRow, tab.startColumn, tab.rows.length], [w.startRow, w.startColumn, 4])
    const [source, sparse] = lookup.get(w.sheet)
    const ids = new Set()
    for (const [y, row] of tab.rows.entries()) {
      assert.equal(row.length, 5)
      for (const [x, v] of row.entries()) {
        const r = y + w.startRow
        const c = x + w.startColumn
        const id = address(r, c)
        ids.add(id)
        assert.equal(v, get(source, r, c, sparse), key + '/' + id + ' inconsistent value')
        assert.equal(tab.formulas[id], source.formulas[id], key + '/' + id + ' inconsistent formula')
      }
    }
    assert.ok(Object.keys(tab.formulas).every(id => ids.has(id)))
    assert.ok(Object.entries(tab.date_serials ?? {}).every(([id, v]) => ids.has(id) && Number.isFinite(v)))
    return tab
  })
  return { key, variant, input, sheets: sheets.length, windows: samples.length,
    index: Number(directory), matrices: Number(matrix), sample: compare(samples, selected), full: populated(tabs, reference) }
}

export async function run ({ variants = [1, 2, 3], sample, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const rows = []
  for (const v of variants) {
    assert.ok([1, 2, 3].includes(v))
    const folder = mkdtempSync('/private/tmp/wb-input-sheets-')
    try {
      const limit = sample ? 5 : 200
      const p = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'worksheet_variants.py'),
        join(data, 'ss.tar.gz'), folder, String(v), String(limit)], { encoding: 'utf8', timeout: 240000, maxBuffer: 8000000 })
      assert.equal(p.status, 0, 'Reference preparation requires the pinned archive and openpyxl 3.1.5')
      const cases = p.stdout.trim().split('\n').map(s => JSON.parse(s))
      assert.equal(cases.length, limit)
      for (let i = 0; i < limit; i += 2) {
        const batch = await Promise.all(cases.slice(i, i + 2).map(async (spec, j) => {
          const hooks = []
          try {
            const base = join(folder, String(i + j))
            const reference = JSON.parse(readFileSync(base + '.json'))
            return await inspect({ after: fn => hooks.push(fn) }, readFileSync(base + '.xlsx'), spec, reference)
          } finally { for (const fn of hooks) fn() }
        }))
        for (const row of batch) { observe(row); rows.push(row) }
      }
    } finally { rmSync(folder, { recursive: true, force: true }) }
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { variant: { type: 'string' }, sample: { type: 'boolean' } } })
  const variants = values.variant ? [Number(values.variant)] : [1, 2, 3]
  await run({ variants, sample: values.sample, observe: row => console.log(JSON.stringify(row)) })
}
