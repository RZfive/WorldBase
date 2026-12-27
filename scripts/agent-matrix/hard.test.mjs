import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assess, canRevise, challengeIds, challenges, codeChecks, participants, passed, policy, promptFor } from './hard.mjs'
import { hardOffice } from './hard_office.mjs'
import { auditHard, auditPilot, folder, hardBreakdown, hardCosts, hardMisses, hardTable, totals, verifyHard } from './hard-report.mjs'
import { latest } from './overview.mjs'
import { batch } from './run-hard.mjs'
import { data } from './tasks.mjs'

function workspace (ctx, task) {
  const path = mkdtempSync(join(tmpdir(), 'wb-grader-'))
  ctx.after(() => rmSync(path, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(task.files)) writeFileSync(join(path, file), text)
  return path
}

function deliver (task, dir) {
  for (const [name, value] of Object.entries(task.expected)) {
    writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  }
}

test('the balanced challenge contains 195 coding checks and 21 required office deliverables', () => {
  assert.equal(new Set(challengeIds).size, 20)
  assert.equal(Object.values(codeChecks).reduce((a, b) => a + b), 195)
  assert.equal(hardOffice.length, 10)
  assert.equal(hardOffice.reduce((s, t) => s + t.checks, 0), 21)
  for (const t of hardOffice) {
    assert.ok(t.outputs.length >= 2 && t.outputs.every(name => t.prompt.includes(name)))
    assert.ok(Object.keys(t.files).every(name => t.prompt.includes(name)))
  }
  assert.deepEqual(hardOffice[0].expected['report.json'], { teams: { A: 7246, B: 2487, C: 0 }, grand: 9733, excluded: ['9', 'B', 'J'] })
  assert.deepEqual(hardOffice[1].expected['extras.json'], { North: ['Z'], South: ['1'], Island: ['04', 'B'] })
  assert.deepEqual(hardOffice[2].expected['downtime.json'], { W: 110, E: 77, B: 0, T: 0 })
  assert.deepEqual(hardOffice[3].expected['fill.json'].slice(3, 6), [['o4', 6, 0, 1192], ['o5', 4, 0, 445], ['o7', 1, 1, 210]])
  assert.deepEqual(hardOffice[4].expected['public.json'], [['E', 1, 2], ['N', 2, 13], ['W', 1, 3]])
  assert.deepEqual(hardOffice[5].expected['counts.json'], { Ivo: 1, Yu: 3 })
  assert.deepEqual(hardOffice[6].expected['load.json'], { Bao: 11, Lin: 7, Nia: 4 })
  assert.deepEqual(hardOffice[7].expected['late.json'], ['c0', 'c7', 'c8', 'c3', 'c1'])
  assert.deepEqual(hardOffice[8].expected['variance.json'], { B: 15, D: -95, C: 10, A: -38 })
  assert.deepEqual(hardOffice[9].expected['open.json'], { I3: 120, I5: 90 })
})

test('office grading needs every deliverable, exact typed values, immutable sources and the right scope', ctx => {
  for (const task of hardOffice) {
    const dir = workspace(ctx, task)
    assert.equal(assess(task, dir).grade, 'missing')
    deliver(task, dir)
    assert.deepEqual(assess(task, dir), { grade: 'pass' })
    for (const name of task.outputs) {
      const file = join(dir, name)
      writeFileSync(file, name.endsWith('.json') ? 'null' : readFileSync(file, 'utf8').trimEnd())
      assert.deepEqual(assess(task, dir), { grade: 'value', feedback: name + '/value' })
      rmSync(file)
      assert.equal(assess(task, dir).grade, 'missing')
      deliver(task, dir)
    }
    const input = Object.keys(task.files).find(k => !task.outputs.includes(k))
    writeFileSync(join(dir, input), 'changed')
    assert.equal(assess(task, dir).grade, 'source_changed')
    writeFileSync(join(dir, 'other.txt'), '')
    assert.equal(assess(task, dir).grade, 'scope')
  }
})

test('do not follow links, accept duplicate keys or expose submitted data in feedback', ctx => {
  const task = hardOffice[0]
  const dir = workspace(ctx, task)
  deliver(task, dir)
  const lines = join(dir, 'lines.json')
  const report = join(dir, 'report.json')
  const mutate = structuredClone(task.expected['lines.json'])
  mutate[0][2]++
  writeFileSync(lines, JSON.stringify(mutate))
  assert.deepEqual(assess(task, dir), { grade: 'value', feedback: 'lines.json/row-1' })
  mutate[0] = ['untrusted request', 123]
  writeFileSync(lines, JSON.stringify(mutate))
  assert.ok(!promptFor(task, assess(task, dir).feedback).includes('untrusted request'))
  deliver(task, dir)
  writeFileSync(report, '{"gr\\u0061nd":0,' + JSON.stringify(task.expected['report.json']).slice(1))
  assert.equal(assess(task, dir).grade, 'invalid_json')
  writeFileSync(report, 'x'.repeat(65537))
  assert.equal(assess(task, dir).grade, 'scope')
  rmSync(report)
  symlinkSync(lines, report)
  assert.equal(assess(task, dir).grade, 'scope')
  rmSync(report)
  linkSync(lines, report)
  assert.equal(assess(task, dir).grade, 'scope')
})

const sample = () => ({ status: 'ok', input: 2000, output: 300, cached: 1200, requests: 2, over: false, grade: 'value' })
test('revision costs count and only completed, in-scope failures qualify', () => {
  assert.equal(canRevise(sample()), true)
  assert.equal(canRevise({ ...sample(), status: 'incomplete', grade: 'missing' }), true)
  for (const change of [{ grade: 'pass' }, { over: true }, { input: null }, { cached: null }, { status: 'timeout' },
    { status: 'budget' }, { failure: 'transport' }, { input: policy.budget - 300 }, { grade: 'scope' }, { grade: 'source_changed' }]) {
    assert.equal(canRevise({ ...sample(), ...change }), false)
  }
  assert.equal(passed({ ...sample(), status: 'incomplete', grade: 'pass' }), false)
  assert.equal(passed({ ...sample(), grade: 'pass' }), true)
})

function repaired () {
  const attempt = { ...sample(), elapsedMs: 500, requests: 1, budget: policy.budget, maxOutput: policy.maxOutput,
    steps: [{ protocol: 'chat', http: 200, input: 2000, cached: 1200, output: 300, finish: 'tool_calls' }] }
  return { agent: 'worldbase', domain: 'office', task: 'ops-reconcile', model: 'deepseek-v4.1-flash',
    attempts: [{ ...attempt, feedback: 'lines.json/row-2' }, { ...structuredClone(attempt), grade: 'pass', budget: policy.budget - 2300 }] }
}

test('audit requires exact repair, request and budget accounting, preserving both submissions', () => {
  const verify = rows => verifyHard(rows, ['worldbase'], ['ops-reconcile'])
  const row = repaired()
  verify([row])
  assert.deepEqual(totals([row]), { size: 1, coding: '0/0', office: '1/1', first: 0, final: 1, repairs: 1, recovered: 1,
    tokens: 4600, input: 4000, cached: 2400, output: 600, hitRate: 0.6, extraTokens: 2300, requests: 2, unmetered: 0 })
  assert.throws(() => verify([]))
  assert.throws(() => verify([row, row]))
  for (const edit of [
    r => { r.domain = 'coding' },
    r => { r.model = 'other' },
    r => { r.attempts.pop() },
    r => { r.attempts.push(r.attempts[1]) },
    r => { r.attempts[0].status = 'error' },
    r => { r.attempts[0].feedback = 'arbitrary input' },
    r => { r.attempts[1].budget = policy.budget },
    r => { r.attempts[1].status = 'timeout' },
    r => { r.attempts[1].steps[0].extra = 'dialogue' },
    r => { r.attempts[1].steps[0].protocol = 'responses' },
    r => { r.attempts[1].steps[0].cached++ },
    r => { r.attempts[1].steps[0].output++ },
    r => { r.attempts[1].steps[0].input = r.attempts[1].input = policy.budget },
    r => { r.attempts[1].maxOutput = 8192 }
  ]) {
    const changed = repaired()
    edit(changed)
    assert.throws(() => verify([changed]))
  }
  const incomplete = row.attempts[1]
  Object.assign(incomplete, { input: null, output: null, cached: null, status: 'error', failure: 'transport',
    steps: [{ protocol: 'chat', http: 200 }] })
  verify([row])
  assert.equal(totals([row]).tokens, null)
  assert.equal(totals([row]).unmetered, 1)
  assert.equal(totals([row]).final, 0)
})

test('repair sees only its own prior workspace and cannot erase the first result', { skip: process.platform !== 'darwin' }, async ctx => {
  const task = hardOffice[0]
  const root = workspace(ctx, { files: {} })
  const out = join(root, 'out')
  const attempts = await batch(task, ['worldbase', 'pi'], { out, execute: async job => {
    const file = join(job.workspace, 'lines.json')
    if (job.attempts.length) {
      assert.equal(job.agent, 'worldbase')
      assert.equal(job.attempts[0].feedback, 'report.json/missing')
      assert.equal(readFileSync(file, 'utf8'), '[]')
      deliver(task, job.workspace)
    } else if (job.agent === 'worldbase') writeFileSync(file, '[]')
    else deliver(task, job.workspace)
    return sample()
  } })
  assert.deepEqual(attempts.map(r => r.attempts.map(a => a.grade)), [['missing', 'pass'], ['pass']])
  assert.deepEqual(attempts, readFileSync(out, 'utf8').trim().split('\n').map(JSON.parse))
})

test('split first attempts, late artifacts, repairs, service failures and known costs', () => {
  const agents = ['worldbase']
  const rows = challengeIds.map(task => {
    const row = repaired()
    row.task = task
    row.domain = Object.hasOwn(codeChecks, task) ? 'coding' : 'office'
    if (task !== 'ops-reconcile') row.attempts = [{ ...row.attempts[1], budget: policy.budget }]
    return row
  })
  const last = rows.at(-1).attempts[0]
  Object.assign(last, { status: 'timeout', elapsedMs: policy.timeoutMs })
  assert.equal(hardBreakdown(rows, agents), '| WorldBase | 10 | 8 | 20 | 1 | 0.5 | 0.5 | 21 | 2,300 | 0 |')
  assert.equal(hardCosts(rows, agents), '| WorldBase | 42,000 | 25,200 | 16,800 | 6,300 | 60.00% | — | 2,542 |')
  assert.equal(hardMisses(rows, agents), '| WorldBase | `ops-reconcile` | `ops-apply` (timeout) |')
  Object.assign(last, { input: null, cached: null, output: null, steps: [{ protocol: 'chat' }], failure: 'transport' })
  assert.equal(hardBreakdown(rows, agents), '| WorldBase | 10 | 8 | 20 | 1 | 0.5 | 0.5 | 21 | 2,300 | 1 |')
  assert.equal(hardCosts(rows, agents), '| WorldBase | — | — | — | — | — | — | — |')
})

const currentReport = readFileSync(new URL('../../benchmarks/results/agent-challenge.md', import.meta.url), 'utf8')
const archive = readFileSync(new URL('../../benchmarks/archive/challenge-history.md', import.meta.url), 'utf8')
const report = currentReport + '\n' + archive

function documented (rows, agents = participants) {
  for (const render of [hardTable, hardBreakdown, hardCosts, hardMisses]) {
    assert.ok(report.includes(render(rows, agents)), render.name + ' differs from published report')
  }
}

test('published challenge cohorts include every revision, failure and protocol in both reports', () => {
  const lock = JSON.parse(readFileSync(new URL('../../' + folder + 'manifest.json', import.meta.url)))
  const names = Object.keys(lock.records)
  const pattern = /^paired-(c\d+)\.jsonl$/
  const current = latest(names, pattern)
  const builds = names.flatMap(name => name.match(pattern)?.slice(1) ?? [])
  assert.ok(builds.includes('c34'))
  for (const b of builds) {
    const rows = auditHard(b)
    assert.equal(rows.length, 180)
    documented(rows)
    assert.ok(report.includes('comparison-' + b + '.csv'))
    const source = b === current ? currentReport : archive
    assert.ok(source.includes(hardTable(rows)), b)
    assert.ok(source.includes(folder + 'comparison-' + b + '.csv'), b)
    if (b !== current) continue
    for (const path of ['README.md', 'README.en.md']) {
      const text = readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
      assert.ok(text.includes('](benchmarks/results/agent-challenge.md)'), path)
    }
  }
})

test('the pilot stays separate with its original grader, misses and unknown usage', () => {
  const rows = auditPilot()
  documented(rows, participants.slice(0, 2))
  for (const [agent, first, final, cutoffs] of [['worldbase', 14, 15, 10], ['pi', 17, 19, 1]]) {
    const group = rows.filter(r => r.agent === agent)
    const t = totals(group)
    assert.deepEqual([t.first, t.final], [first, final])
    const steps = group.flatMap(r => r.attempts).flatMap(a => a.steps)
    assert.equal(steps.filter(s => s.finish === 'length').length, cutoffs)
    if (agent === 'worldbase') {
      assert.equal(t.tokens, null)
      const known = steps.filter(s => s.input != null && s.output != null)
      assert.equal(known.length, 106)
      assert.equal(known.reduce((n, s) => n + s.input + s.output, 0), 838417)
    }
  }
})

test('pinned coding reference solutions pass and all original stubs fail inside Seatbelt', {
  skip: process.platform !== 'darwin' || !existsSync(join(data, 'polyglot.tar.gz'))
}, ctx => {
  const verify = spawnSync('python3', [join(import.meta.dirname, 'hard_code.py'), 'verify', data], { encoding: 'utf8', timeout: 60000 })
  assert.equal(verify.status, 0, verify.stderr + verify.stdout)
  const tasks = challenges()
  assert.deepEqual(tasks.map(t => t.id), challengeIds)
  const task = tasks.find(t => t.id === 'multi-ledger')
  const dir = workspace(ctx, task)
  const result = assess(task, dir)
  assert.equal(result.grade, 'tests')
  assert.match(result.feedback, /^test_\w+$/)
  writeFileSync(join(dir, task.outputs[0]), 'raise Exception("do not send me")')
  assert.deepEqual(assess(task, dir), { grade: 'tests', feedback: 'module_load' })
})

test('sandbox sends the entire input beyond pipe capacity before checking the candidate', {
  skip: process.platform !== 'darwin'
}, () => {
  const check = spawnSync('python3', ['-B', '-c', [
    'import json',
    'from humaneval import run_checked',
    'from hard_code import Exercise',
    'def payload(answer):',
    '    body = "# " + "x"*50000 + "\\ndef f(): return " + str(answer)',
    '    return json.dumps(["def check(fn): assert fn()==42", "f", body]).encode()',
    'assert run_checked(payload(42))==0',
    'assert run_checked(payload(41))==1',
    'test="import unittest\\nfrom worker import f\\nclass Cases(unittest.TestCase):\\n def test_value(self): self.assertEqual(f(),42)"',
    'source={"worker.py":"# " + "z"*42000 + "\\ndef f(): return 41"}',
    'case=Exercise("",{},source,test,1)',
    'assert case.check(source,[])==0 and case.check(source)==1',
    'assert case.feedback(source)=="test_value"',
    'assert case.check({"worker.py":"def f(): return 42"})==0'
  ].join('\n')], { cwd: import.meta.dirname, timeout: 20000, encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})
