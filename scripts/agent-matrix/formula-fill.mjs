// Offline product check. Scripted formulas are supplied to the native CLI,
// never to an LLM. Compare the actual draft via an independent XLSX reader.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { engine, grade, ids, py, source, tasks } from './formulas.mjs'
import { finish, replay } from './offline-cli.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
function fixture (program, input = null) {
  const result = spawnSync('/usr/bin/python3', ['-B', '-c', program], {
    input: JSON.stringify(input), cwd: import.meta.dirname, timeout: 15000,
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' }, encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr.slice(-300))
  return JSON.parse(result.stdout)
}

function draftBytes (workspace) {
  const dir = join(workspace, '.worldbase', 'document-drafts')
  const files = readdirSync(dir).filter(n => n.endsWith('.xlsx'))
  assert.equal(files.length, 1)
  return readFileSync(join(dir, files[0]))
}

export async function checkMatrix (context) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const driver = 'import runpy; runpy.run_path("formula_fill_matrix.py", run_name="__main__")'
  const { xlsx, ops } = fixture(driver)
  const bytes = Buffer.from(xlsx, 'base64')
  const path = 'matrix.xlsx'
  const result = await replay(context, {
    id: 'formula-matrix', nativeTool: 'doc_parse,doc_draft', files: { [path]: bytes },
    prompt: 'Read matrix.xlsx. Fill the requested formulas in an Excel draft. Keep the original.'
  }, dir => [
    ['doc_parse', { path }],
    ['doc_draft', { kind: 'xlsx', file_path: join(dir, path), ops }],
    finish
  ])
  assert.ok(result.report.done && result.code === 0)
  assert.ok(readFileSync(join(result.workspace, path)).equals(bytes))
  const receipts = result.requests.at(-1).messages.filter(m => m.role === 'tool')
  const info = JSON.parse(receipts.at(-1).content)
  assert.equal(info.success, true)
  assert.equal(info.changes.counts.total, 2000)
  assert.equal(info.changes.truncated, true)
  assert.ok(info.changes.items.length <= 12)
  assert.deepEqual(info.changes.formula_fills, {
    total: 8, truncated: false, recalculated: false, ranges: ops.map(({ sheet, range }) => ({ sheet, range }))
  })
  return fixture(driver, draftBytes(result.workspace).toString('base64'))
}

export function operations (task, expected, fill) {
  const cells = Object.entries(expected)
  assert.equal(cells.length, task.cells)
  assert.equal(cells[0][0] + ':' + cells.at(-1)[0], task.target)
  if (fill) return [{ op: 'xlsx_fill_formula', sheet: 'Data', range: task.target, formula: cells[0][1].slice(1) }]
  return cells.map(([address, f]) => ({ op: 'xlsx_set_cell', sheet: 'Data', address, formula: f.slice(1) }))
}

async function checkOne (context, task, expected, fill) {
  const [path, bytes] = source(task, 'xlsx')
  const ops = operations(task, expected, fill)
  const result = await replay(context, {
    id: task.id, nativeTool: 'doc_parse,doc_draft', files: { [path]: bytes },
    prompt: 'Read sales.xlsx and prepare a draft with formulas on Data in ' + task.target + '. Preserve the original.'
  }, dir => [
    ['doc_parse', { path }],
    ['doc_draft', { kind: 'xlsx', file_path: join(dir, path), ops }],
    finish
  ])
  assert.ok(result.report.done && result.code === 0)
  const receipts = result.requests.at(-1).messages.filter(m => m.role === 'tool')
  const receipt = JSON.parse(receipts.at(-1).content)
  assert.equal(receipt.success, true)
  assert.equal(receipt.changes.counts.total, task.cells)
  assert.ok(!receipt.dataLossRisk)
  if (fill) assert.deepEqual(receipt.changes.formula_fills, {
    total: 1, truncated: false, recalculated: false, ranges: [{ sheet: 'Data', range: task.target }]
  })
  const draft = draftBytes(result.workspace)
  const saved = fixture(`
import json,sys
from base64 import b64decode
from formula_check import extract
t, before, after = json.load(sys.stdin)
print(json.dumps(extract(t, b64decode(before), b64decode(after))))
`, [task.id, bytes.toString('base64'), draft.toString('base64')])
  assert.deepEqual(saved, expected, task.id)
  const verdict = grade(task, 'xlsx', result.workspace)
  assert.equal(verdict.grade, 'pass', task.id)
  return { id: task.id, input: sha(task.json), reference: sha(JSON.stringify(expected)), cells: task.cells,
    operations: ops.length, bytes: Buffer.byteLength(JSON.stringify(ops)), scores: verdict.scores }
}

export async function checkFills ({ fill, sample = false, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  assert.deepEqual(py('engine'), engine)
  const references = fixture(`
from formula_check import TASKS, reference
import json
print(json.dumps({k:reference(k) for k in TASKS}))
`)
  assert.deepEqual(Object.keys(references).sort(), [...ids].sort())
  const rows = []
  for (const task of tasks()) {
    if (sample && task.id !== '18385') continue
    const cleanups = []
    try {
      const row = await checkOne({ after: f => cleanups.push(f) }, task, references[task.id], fill)
      rows.push(row)
      observe(row)
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { fill: { type: 'boolean' }, sample: { type: 'boolean' } } })
  await checkFills({ ...values, observe: r => console.log(JSON.stringify(r)) })
}
