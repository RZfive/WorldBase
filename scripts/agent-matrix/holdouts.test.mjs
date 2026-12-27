import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dir, schedule } from './blind.mjs'
import { folder as polyDir, order as multilingual } from './run-poly.mjs'
import { folder as packets, order as reports } from './run-reports.mjs'
import { compareRows, releases, checkAll, executionSummary } from './holdouts.mjs'

const sample = () => {
  const row = r => ({ ...r, aborted: false, attempts: [{ input: 50, output: 16, cached: 40,
    requests: 1, elapsedMs: 1700, steps: [{ input: 50, output: 16, cached: 40 }], status: 'ok', grade: 'pass' }],
  sizes: [], trace: [{}] })
  return { primary: schedule().map(row), multilingual: multilingual().map(row), reports: reports().map(row) }
}

test('the three-way CSV is aligned by cohort, task and round and has no empty slots for metered runs', () => {
  const sets = sample()
  const csv = compareRows(sets)
  const [header, ...rows] = csv.trim().split('\n')
  assert.equal(rows.length, 117)
  assert.deepEqual(['primary', 'multilingual', 'reports'].map(name =>
    rows.filter(r => r.startsWith(name + ',')).length), [72, 27, 18])
  assert.equal(header.split(',').length, 40)
  assert.ok(rows.every(r => r.split(',').length === 40 && !r.includes(',,')))
  assert.ok(rows[0].includes('1,1,1,1,0,1,50,40,10,16,66,1700'))
  for (const v of Object.values(sets)) v.reverse()
  assert.equal(compareRows(sets), csv)
  sets.reports.push(sets.reports[1])
  assert.throws(() => compareRows(sets), /Repeated job/)
  sets.reports.splice(-2)
  assert.throws(() => compareRows(sets), /Missing pair/)
})

test('an interrupted start stays in the same pair with blank resource fields', () => {
  const sets = sample()
  const slot = sets.primary[0]
  assert.equal(slot.agent, 'worldbase')
  Object.assign(slot, { attempts: [], aborted: true, trace: [] })
  const columns = compareRows(sets).split('\n')[1].split(',')
  assert.deepEqual(columns.slice(4, 16), ['1', '0', '0', '0', '1', '0', '', '', '', '', '', ''])
})

test('concurrency uses half-open job intervals and checks for missing response IDs separately', () => {
  const ts = n => new Date(n).toISOString()
  const job = (a, b) => ({ started: ts(a), finished: ts(b), revision: { checked: ts(0) },
    trace: [{ served: 'model' }, {}], attempts: [{}] })
  const result = executionSummary([job(3, 5), job(1, 3), job(2, 4)])
  assert.deepEqual(result, { jobs: 3, submissions: 3, requests: 6, named: 3, peak: 2, age: 3,
    started: ts(1), finished: ts(5) })
  assert.throws(() => executionSummary([job(4, 3)]))
})

test('all released summaries, bilingual README tables, paired rows and file digests agree', {
  skip: ![dir, polyDir, packets].every(f => existsSync(new URL('captures.json', f)))
}, () => {
  const data = checkAll(releases())
  assert.equal(data.groups['合计'].stats.worldbase.n, 99)
  assert.equal(data.categories['全部仓库'].stats.opencode.n, 51)
})

test('the standalone Python recount is reproducible and rejects damaged raw or paired data', {
  skip: !existsSync('/usr/bin/python3') || ![dir, polyDir, packets].every(f => existsSync(new URL('captures.json', f)))
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-1214-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const python = (...args) => spawnSync('/usr/bin/python3', ['-I', '-O', ...args], { cwd: root, encoding: 'utf8' })
  const run = (...args) => {
    const result = python(...args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const original = fileURLToPath(new URL('./verify_holdouts.py', import.meta.url))
  const src = 'worldbase-1214-audit/scripts/agent-matrix/verify_holdouts.py'
  const stdout = run(original, '--zip', 'first.zip')
  assert.match(stdout, /351 jobs, 396 submissions, 2730 requests, 117 matched rows/)
  assert.match(stdout, /Combined\s+worldbase\s+91\/99\s+93\/99\s+29\/33\s+30\/33\s+18,142,127\s+86.94%/)
  assert.match(stdout, /Reports\s+worldbase\s+16\/18\s+18\/18\s+4\/6\s+6\/6/)
  assert.notEqual(python(original, '--zip', 'first.zip').status, 0)
  run('-m', 'zipfile', '-e', 'first.zip', '.')
  assert.equal(run(src, '--zip', 'second.zip'), stdout)
  assert.deepEqual(readFileSync(join(root, 'first.zip')), readFileSync(join(root, 'second.zip')))
  for (const file of ['agent-blind-2026-12-27/round-1.jsonl', 'agent-poly-2026-12-27/plan.json',
    'agent-reports-2026-12-27/captures.json', 'agent-holdouts-2026-12-27.csv']) {
    const path = join(root, 'worldbase-1214-audit', 'docs', 'evals', file)
    const intact = readFileSync(path)
    writeFileSync(path, Buffer.concat([intact, Buffer.from('\n')]))
    const result = python(src)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Verification failed/)
    writeFileSync(path, intact)
  }
  assert.equal(run(src), stdout)
})
