import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { check, config, grade, ids, prompt, schedule, settings, summary, table } from './formulas.mjs'
import { model } from './relay.mjs'
import { data } from './tasks.mjs'

function sample () {
  const { cells } = config()
  return schedule().map(job => {
    const usage = { input: 8192, cached: 3072, output: 8000 }
    const protocol = job.agent === 'codex' ? 'responses' : job.agent === 'gemini' ? 'gemini-to-chat' : 'chat'
    return { ...job, ...usage, model, status: 'ok', grade: 'pass', budget: null, over: false,
      maxOutput: 32768, steps: [{ protocol, http: 200, ...usage }], requests: 1, elapsedMs: 5100,
      scores: Array(4).fill(cells[ids.indexOf(job.task)]) }
  })
}

test('strict scores keep the thirteen clients and the separate native check distinct', () => {
  const rows = sample()
  check(rows)
  assert.equal(rows.length, 112)
  assert.equal(settings.budget, null)
  assert.equal(table(rows).split('\n').length, 13)
  assert.equal(table(rows, 'xlsx').split('\n').length, 1)
  assert.ok(summary(rows).every(s => s.final === 8 && s.solved === 216 && s.requests === 8))
  rows[0].scores[3]--
  assert.throws(() => check(rows))
  rows[0].grade = 'value'
  const first = summary(rows)[0]
  assert.deepEqual([first.visible, first.original, first.final, first.solved], [8, 8, 7, 215])
  rows[0].scores[3]--
  rows[0].status = 'timeout'
  rows[0].elapsedMs = settings.timeoutMs
  assert.equal(summary(rows)[0].visible, 7)
  assert.equal(summary(rows).at(-1).final, 8)
  assert.throws(() => check([...rows, rows[0]]))
  assert.throws(() => check(rows.slice(1)))
  assert.throws(() => check(rows.map((r, i) => i ? r : { ...r, scores: [4, 4, 4, 5] })))
  assert.throws(() => check(rows.map((r, i) => i ? r : { ...r, formulas: {} })))
  assert.throws(() => check(rows.map((r, i) => i ? r : { ...r, over: true, status: 'budget' })))
})

test('formula hand-off names only the one visible sheet and the full calculation contract', () => {
  const task = { extent: 'A1:B2', target: 'B1:B2', functions: ['SUM'], limit: 2048,
    question: 'Copy column A.', expected: 'PRIVATE_ORACLE', xlsx: 'PRIVATE_BOOK', hidden: 'PRIVATE_INPUT' }
  for (const mode of ['json', 'xlsx']) {
    const instructions = prompt(task, mode)
    assert.match(instructions, mode === 'json' ? /formulas.json/ : /doc_draft/)
    assert.match(instructions, /A1:B2/)
    assert.match(instructions, /B1:B2/)
    assert.match(instructions, /SUM/)
    assert.doesNotMatch(instructions, /PRIVATE_/)
  }
})

test('the grader rejects changed sources, auxiliary files and link traversal before launching a calculator', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-fx-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const task = { json: '[]', xlsx: 'W10=' }
  const source = join(dir, 'sheet.json')
  assert.equal(grade(task, 'json', dir).grade, 'source_changed')
  writeFileSync(source, task.json)
  assert.equal(grade(task, 'json', dir).grade, 'missing')
  symlinkSync(source, join(dir, 'formulas.json'))
  assert.equal(grade(task, 'json', dir).grade, 'scope')
  writeFileSync(join(dir, 'unexpected.txt'), 'extra')
  assert.equal(grade(task, 'json', dir).grade, 'scope')
  const other = mkdtempSync(join(tmpdir(), 'wb-fx-draft-'))
  t.after(() => rmSync(other, { recursive: true, force: true }))
  writeFileSync(join(other, 'sales.xlsx'), task.json)
  symlinkSync(dir, join(other, '.worldbase'))
  assert.equal(grade(task, 'xlsx', other).grade, 'scope')
})

const ready = existsSync(join(data, 'ss.tar.gz')) && process.platform === 'darwin'
test('verify aligned workbook caches, cell types, held-out changes and the formula whitelist offline',
  { skip: !ready && 'download the pinned SpreadsheetBench archive first' }, () => {
    const code = `from pathlib import Path
from formula_calc import safe
from formula_cases import TASKS, variants, coordinates, expected, matches, template
from formula_check import reference, extract, grade
from datetime import datetime, timedelta
from io import BytesIO
from openpyxl.writer.excel import ExcelWriter
from zipfile import ZipFile, ZIP_DEFLATED
import base64, json, sys
for k in TASKS:
    sets=variants(sys.argv[1], k)
    assert len({tuple(expected(k,s)) for s in sets}) == 4
    original=template(k,sets[0])
    formulas=reference(k)
    assert all(safe(k,v) for v in formulas.values())
    assert not safe(k,'='+coordinates(k)[0])
    # Workbook.save updates docProps/core.xml with the wall clock. Construct
    # a fixture like the draft editor, retaining every unrelated part.
    original.properties.modified = datetime(2026, 1, 1)
    def pack():
        io=BytesIO()
        ExcelWriter(original, ZipFile(io, "w", ZIP_DEFLATED)).save()
        return io.getvalue()
    data=pack()
    for cell, formula in formulas.items():
        original.active[cell]=formula
    assert extract(k,data,pack())==formulas
    original.properties.modified += timedelta(seconds=1)
    try:
        extract(k,data,pack())
        raise AssertionError("modified package metadata")
    except ValueError as e:
        assert str(e) == "changed package part"
    original.properties.modified -= timedelta(seconds=1)
    original["Kept"]["B3"]="=6"
    try:
        extract(k,data,pack())
        raise AssertionError("unrelated edit")
    except ValueError:
        pass
assert not matches(True,1) and not matches("1",1) and not matches(None,0)
assert matches(0.15 + 0.15, 0.3)
for v in ('A1','=1','=Other!A1','=NOW()+A1','=INDIRECT("A1")','=OFFSET(A1,1,2)','=A1:Z1',
          '=A1:A999','=A:A','=A1+XFE22','=[book]Data!A1','=HYPERLINK(A1)','=SUM(A1:B10)',
          '=SUM(A1;A2)','=A1+'+'1'*2100,'=SUM(A1','=A1+name','=A1%\\n','=A1+SUM({1,2})'):
    assert not safe("52233",v),v
for v in ('=SUM($B$3:$E$5)','=SUMIF(B2:E2,A7,B3:E3)','=A1*1.05','=IF(A1="","",A1)'):
    assert safe("52233",v),v
for v, reason in [('{"B7":"=A1","B7":"=A2"}','json'),('[]','coverage'),('{"a":1}','coverage'),
                  (json.dumps({c:"=1" for c in coordinates("52233")}),'formula')]:
    assert grade("52233",sys.argv[1],{"file":base64.b64encode(v.encode())})["grade"]==reason
`
    const result = spawnSync('/usr/bin/python3', ['-B', '-c', code, join(data, 'ss.tar.gz')], {
      cwd: import.meta.dirname, encoding: 'utf8', timeout: 40000
    })
    assert.equal(result.status, 0, result.stderr)
  })
