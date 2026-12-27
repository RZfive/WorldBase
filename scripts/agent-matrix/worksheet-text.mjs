// Exercise one oversized cell without treating a fragment as a whole row.
// The original data, formula and workbook bytes are checked after every read.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const path = 'book.xlsx'
const start = { sheet: 'Records 核对', range: 'C7', include_layout: true }

async function read (bytes, input) {
  const done = []
  try {
    const run = await replay({ after: fn => done.push(fn) }, {
      id: 'worksheet-text', nativeTool: 'doc_parse', files: { [path]: bytes },
      prompt: 'Read the requested cell exactly, keeping formulas separate. Do not edit the file.',
    }, () => [['doc_parse', { path, ...input }], finish])
    const text = run.requests[1].messages.findLast(m => m.role === 'tool').content
    assert.ok(readFileSync(join(run.workspace, path)).equals(bytes))
    assert.ok([...text].length <= 30000 && !text.includes('outside-selection'))
    if (text.includes('The first row exceeds the response limit.')) return null
    if (text.includes('Workbook changed during pagination.')) return 'stale'
    const result = JSON.parse(text)
    assert.equal(result.kind, 'xlsx')
    assert.equal(result.range, 'C7')
    assert.equal(result.sheets[0].name, start.sheet)
    assert.deepEqual(result.sheets[0].layout.hidden_rows, ['7:7'])
    return result
  } finally { for (const fn of done) fn() }
}

async function check (root, { name, value, formula }) {
  const bytes = readFileSync(join(root, name + '.xlsx'))
  const base = { name, source: sha(JSON.stringify([value, formula])), chars: [...value].length,
    formula: [...(formula ?? '')].length }
  let current = await read(bytes, start)
  if (current === null) return { ...base, pages: 0, exact: false, protected: false }
  if (current.view !== 'cell_text') {
    const tab = current.sheets[0]
    assert.ok(current.complete && !current.next)
    assert.deepEqual(tab.rows, [[value]])
    assert.deepEqual(tab.formulas, formula ? { C7: formula } : {})
    return { ...base, pages: 1, exact: true, protected: false }
  }
  let pages = 0, offset = 0, full = '', expression = ''
  let protectedPage = false
  for (;;) {
    assert.ok(++pages < 20)
    const tab = current.sheets[0]
    assert.equal(current.view, 'cell_text')
    assert.equal(current.cell_start, offset)
    assert.ok(Number.isSafeInteger(current.cell_end) && current.cell_end > offset)
    assert.ok(current.partial && !tab.rows && !tab.formulas && current.next_range === null)
    const { cell } = tab
    assert.equal(cell.address, 'C7')
    assert.equal(cell.value_chars, base.chars)
    assert.equal(cell.value_fragment, [...value].slice(offset, current.cell_end).join(''))
    full += cell.value_fragment
    if (formula !== null) {
      assert.equal(cell.formula_chars, base.formula)
      assert.equal(cell.formula_fragment, [...formula].slice(offset, current.cell_end).join(''))
      expression += cell.formula_fragment
    } else {
      assert.equal(cell.formula_fragment, undefined)
    }
    offset = current.cell_end
    if (current.complete) {
      assert.equal(offset, Math.max(base.chars, base.formula))
      assert.ok(!current.next)
      break
    }
    assert.deepEqual(current.next, { ...start, cell_start: offset, workbook_version: sha(bytes) })
    if (pages === 1) {
      const replaced = readFileSync(join(root, 'ordinary.xlsx'))
      assert.equal(await read(replaced, current.next), 'stale')
      protectedPage = true
    }
    current = await read(bytes, current.next)
  }
  assert.equal(full, value)
  assert.equal(expression, formula ?? '')
  return { ...base, pages, exact: true, protected: protectedPage }
}

export async function runCells ({ sample = false, emit = () => {} } = {}) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const root = mkdtempSync('/private/tmp/wb-cell-')
  try {
    const input = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'worksheet_text.py'), root],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000 })
    const specs = input.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(specs.length, 10)
    const rows = []
    for (const spec of specs) {
      if (sample && !['ordinary', 'unicode', 'combined'].includes(spec.name)) continue
      const row = await check(root, spec)
      rows.push(row)
      emit(row)
    }
    return rows
  } finally { rmSync(root, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  await runCells({ sample: process.argv.includes('--sample'), emit: r => console.log(JSON.stringify(r)) })
}
