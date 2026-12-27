import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { office } from './blind-office.mjs'
import { schedule, dir, key, limits, names, rounds, ids, prompt, grade, prepare, revise, tableGrade, digest, sealed } from './blind.mjs'
import { audit, auditOne, first, final, published } from './blind-audit.mjs'
import { go } from './go-1214.mjs'
import { shape } from './run-blind.mjs'

test('24 held-out tasks, three fresh rounds, unique participation and balanced launch positions', () => {
  const jobs = schedule()
  assert.equal(jobs.length, 216)
  assert.equal(new Set(jobs.map(key)).size, 216)
  for (const id of ids) {
    for (const agent of names) {
      const records = jobs.filter(j => j.agent === agent && j.task === id)
      assert.deepEqual(records.map(j => j.round), rounds)
      assert.deepEqual(records.map(j => j.position).sort(), [1, 2, 3])
    }
  }
  for (const r of rounds) for (const n of [0, 1, 2]) {
    const lane = jobs.filter(j => j.round === r && j.lane === n)
    assert.equal(lane.length, 24)
    for (const client of names) assert.equal(lane.filter(x => x.agent === client).length, 8)
    for (let i = 0; i < 24; i += 3) assert.equal(new Set(lane.slice(i, i + 3).map(j => j.task)).size, 1)
  }
})

test('independent concrete delivery checks for all eight business cases', () => {
  const targets = [
    [8, 'B\tC\t1\t1', { moved: 15, cost: 31, short: ['F'], gap: 2 }],
    [5, 'A\t15\t2', { points: 42, rejected: ['J4'], awards: ['A', 'B', 'D'] }],
    [3, 'C\t15\t15\t40', { route: 'CBD', back: 165, points: 32 }],
    [8, 'A\t0\t8\t0', { ready: 88, waiting: 34, blocked: ['B', 'D', 'E', 'F'] }],
    [4, 'Q03\tM\tBC\t32', { total: 76, delivery: 7, days: 4, quotes: ['Q03', 'Q09', 'Q10', 'Q12'] }],
    [3, 'M1\tnorth\t118\t410', { north: 180, south: 243, weighted: 1521 }],
    [2, 'Y\t37\t2\t2', { duration: 39, loss: 11, redo: ['Z'] }],
    [4, 'K1\tP03+P06\t2\t6', { spare: 36, deferred: ['P05', 'P07', 'P10', 'P08'], loaded: 6 }]
  ]
  for (const [i, t] of office().entries()) {
    const table = t.expected['detail.tsv']
    const [count, opening, summary] = targets[i]
    assert.equal(table.trim().split('\n').length, count + 1)
    assert.equal(table.split('\n')[1], opening)
    assert.deepEqual(JSON.parse(t.expected['summary.json']), summary)
    assert.ok(!prompt(t).includes(t.id))
    assert.equal(tableGrade(t.expected, table, JSON.stringify(summary)), 'pass')
    const duplicate = JSON.stringify(summary).replace('{', '{"' + Object.keys(summary)[0] + '":-1,')
    assert.equal(tableGrade(t.expected, table, duplicate), 'tests')
    assert.equal(tableGrade(t.expected, table.replace(opening, 'broken'), JSON.stringify(summary)), 'tests')
    const ws = mkdtempSync(join(tmpdir(), 'wb-office-'))
    try {
      prepare(t, ws)
      assert.equal(grade(t, ws), 'missing')
      writeFileSync(join(ws, 'detail.tsv'), '\uFEFF' + table.replaceAll('\n', '\r\n'))
      writeFileSync(join(ws, 'summary.json'), JSON.stringify(summary))
      assert.equal(grade(t, ws), 'pass')
      writeFileSync(join(ws, Object.keys(t.files)[0]), 'changed')
      assert.equal(grade(t, ws), 'scope')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  }
})

test('SQL workspaces reject changed inputs, symlink outputs and side files before execution', () => {
  const t = { domain: 'sql', files: { 'schema.txt': 'abc' } }
  const ws = mkdtempSync(join(tmpdir(), 'wb-sql-'))
  try {
    prepare(t, ws)
    assert.equal(grade(t, ws), 'missing')
    symlinkSync(join(ws, 'schema.txt'), join(ws, 'answer.sql'))
    assert.equal(grade(t, ws), 'scope')
    rmSync(join(ws, 'answer.sql'))
    writeFileSync(join(ws, 'other'), '')
    assert.equal(grade(t, ws), 'scope')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('Verified, Spider and original business cases have disjoint identities, immutable checks and no earlier issue IDs', () => {
  const json = name => JSON.parse(readFileSync(new URL(name, import.meta.url)))
  const previous = ['maintenance', 'pytest', 'django'].flatMap(s => Object.keys(json(s + '.lock.json').cases))
  const fresh = Object.values(json('blind-repo.lock.json').projects)
  const issues = fresh.flatMap(p => Object.entries(p.cases))
  assert.equal(issues.length, 8)
  assert.equal(fresh.flatMap(p => Object.keys(p.excluded)).length, 6)
  assert.equal(issues.reduce((s, [, v]) => s + v.tests, 0), 309)
  assert.equal(issues.reduce((s, [, v]) => s + v.fixed, 0), 10)
  for (const [id, c] of issues) {
    assert.ok(!previous.includes(id))
    assert.equal(c.fixed + c.prior, c.tests)
    assert.match(c.names, /^[a-f0-9]{64}$/)
  }
  const sql = Object.values(json('blind-sql.lock.json').cases)
  assert.equal(new Set(sql.map(t => t.db)).size, 8)
  for (const t of sql) {
    assert.equal(t.turns[0], null)
    assert.equal(t.expected.length, 3)
    assert.ok(t.expected[0].count > 0)
    assert.ok(new Set(t.expected.map(r => r.digest)).size >= 2)
  }
})

function sample () {
  const order = schedule()
  const spec = { order, rounds }
  const job = order[0]
  const step = { protocol: 'chat', http: 200, input: 128, cached: 32, output: 44 }
  const attempt = { ...limits, steps: [step], input: 128, cached: 32, output: 44, requests: 1,
    elapsedMs: 1000, status: 'ok', over: false, grade: 'pass' }
  delete attempt.attempts
  delete attempt.timeoutMs
  const checked = '2026-12-27T04:00:00.000Z'
  const revision = { model: go.model, release: go.release, canonical: go.canonical, checked }
  const sizes = [shape(JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }))]
  const trace = [{ agent: job.agent, served: go.model, path: '/chat/completions', http: 200 }]
  const row = { ...job, plan: digest(spec), attempts: [attempt], sizes, trace,
    started: checked, finished: checked, revision, aborted: false }
  return { spec, job, row }
}

test('audit rejects swapped clients, overreported cache, missing revisions, repeated jobs and skipped starts', () => {
  const { spec, job, row } = sample()
  assert.ok(first(row) && final(row))
  auditOne(row, job, spec)
  assert.throws(() => audit([row, row], spec, true))
  assert.throws(() => audit([row], spec))
  for (const mutate of [
    r => { r.agent = 'pi' }, r => { r.plan = 'other' }, r => { r.attempts[0].cached++ },
    r => { r.trace[0].served += '-other' }, r => { r.sizes[0].sharedBytes = 20 },
    r => { r.revision.canonical = 'unknown' }, r => { r.attempts[0].grade = 'tests' },
    r => { r.sizes[0].body = 'unwanted' }, r => { r.attempts[0].response = 'unwanted' }
  ]) {
    const copy = structuredClone(row)
    mutate(copy)
    assert.throws(() => auditOne(copy, job, spec))
  }
  const one = row.attempts[0]
  assert.ok(!revise(one))
  assert.ok(!revise({ ...one, grade: 'scope' }))
  assert.ok(revise({ ...one, grade: 'tests' }))
  assert.ok(!revise({ ...one, grade: 'tests', failure: 'transport' }))
  assert.ok(!revise({ ...one, grade: 'tests', status: 'timeout' }))
  row.attempts.unshift({ ...one, grade: 'tests' })
  row.trace.push(row.trace[0])
  row.sizes.push(row.sizes[0])
  auditOne(row, job, spec)
  assert.ok(!first(row) && final(row))
})

test('prefix measurements distinguish consecutive payloads without persisting file contents', () => {
  const hidden = 'sample confidential contents'
  const raw = JSON.stringify({ messages: [{ role: 'tool', content: hidden }], tools: [] })
  const m = shape(raw, Buffer.from(raw))
  assert.equal(m.sharedBytes, Buffer.byteLength(raw))
  assert.ok(m.largestTool > hidden.length)
  assert.ok(!JSON.stringify(m).includes(hidden))
})

test('sealed source set and every released capture round-trip through the offline auditor', () => {
  if (existsSync(new URL('plan.json', dir))) assert.equal(sealed().order.length, 216)
  if (existsSync(new URL('captures.json', dir))) assert.equal(published().length, 216)
})
