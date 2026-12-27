import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { folder, checked, grade, ids, inventory, order, tasks } from './run-reports.mjs'
import { digest, key, names, prepare, prompt, rounds, sealed } from './blind.mjs'
import { audit } from './blind-audit.mjs'

test('three sheets per job from 18 distinct public filings with one held-out series per cell', () => {
  const entries = Object.values(inventory.items)
  assert.equal(entries.length, 6)
  const companies = new Set()
  let checks = 0
  for (const bundle of entries) {
    assert.deepEqual(Object.keys(bundle), ['A', 'B', 'C'])
    assert.deepEqual(Object.values(bundle).map(c => c.kind).sort(), ['change', 'combine', 'ratio'])
    for (const item of Object.values(bundle)) {
      companies.add(item.id.split('/')[0])
      checks += item.checks
      assert.match(item.sha256, /^[a-f0-9]{64}$/)
    }
  }
  assert.equal(companies.size, 18)
  assert.equal(checks, 311)
})

test('balanced order, completion and provider of the separate reports panel', () => {
  const rows = order()
  assert.equal(rows.length, 54)
  assert.equal(new Set(rows.map(key)).size, rows.length)
  for (const agent of names) for (const id of ids) {
    const actual = rows.filter(r => r.agent === agent && r.task === id)
    assert.deepEqual(actual.map(r => r.position).sort(), rounds)
    assert.deepEqual(actual.map(r => r.round), rounds)
  }
  for (const lane of [0, 1, 2]) for (const n of rounds) {
    assert.equal(rows.filter(r => r.round === n && r.lane === lane).length, 6)
  }
  if (!existsSync(new URL('plan.json', folder))) return
  const spec = checked()
  const prior = sealed()
  assert.equal(spec.parent, digest(prior))
  assert.equal(spec.binary, prior.binary)
  assert.deepEqual(spec.order, rows)
  assert.deepEqual(spec.provider, prior.provider)
  assert.throws(() => audit([], spec))
})

test('report files reject missing items, changed sources, side files and symlink answers', () => {
  const task = { files: { 'A.json': '[]', 'B.json': '{}', 'C.json': '{}' } }
  const root = mkdtempSync(join(tmpdir(), 'three-sheets-'))
  try {
    for (const [i, expected] of ['missing', 'scope', 'scope', 'scope', 'scope'].entries()) {
      const work = join(root, String(i))
      mkdirSync(work)
      prepare(task, work)
      if (i === 1) symlinkSync(join(work, 'A.json'), join(work, 'formulas.json'))
      if (i === 2) writeFileSync(join(work, 'C.json'), '[]')
      if (i === 3) writeFileSync(join(work, 'notes.txt'), 'answer')
      if (i === 4) writeFileSync(join(work, 'formulas.json'), 'a'.repeat(16385))
      assert.equal(grade(task, work), expected)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

const run = process.platform === 'darwin' && process.env.WORLDBASE_BENCH_CALC &&
  existsSync(new URL('../../.tmp/agent-matrix/fin-office/test.json', import.meta.url))
test('the real input path and sandboxed spreadsheet grader agree on all six reference packets', {
  skip: !run, timeout: 180000
}, () => {
  const data = tasks()
  const root = mkdtempSync(join(tmpdir(), 'report-preflight-'))
  try {
    const spec = existsSync(new URL('plan.json', folder)) && checked()
    if (spec) assert.deepEqual(Object.fromEntries(data.map(t => [t.id, digest({ prompt: prompt(t), files: t.files })])), spec.inputs)
    const proc = spawnSync('/usr/bin/python3', ['-B', '-c', 'from report_check import REFERENCE;import json;print(json.dumps(REFERENCE))'],
      { cwd: import.meta.dirname, encoding: 'utf8' })
    assert.equal(proc.status, 0)
    const reference = JSON.parse(proc.stdout)
    for (const [i, task] of data.entries()) {
      const dir = join(root, String(i))
      mkdirSync(dir)
      prepare(task, dir)
      assert.ok(!prompt(task).includes(task.id))
      const file = join(dir, 'formulas.json')
      const formulas = Object.fromEntries(Object.entries(inventory.items[task.id]).map(([k, c]) =>
        [k, reference[c.id.split('/')[0]]]))
      for (const text of [JSON.stringify({ ...formulas, C: '=0' }), '{"A":"=B2",' + JSON.stringify(formulas).slice(1)]) {
        writeFileSync(file, text)
        assert.equal(grade(task, dir), 'tests')
      }
      writeFileSync(file, JSON.stringify(formulas))
      assert.equal(grade(task, dir), 'pass')
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
