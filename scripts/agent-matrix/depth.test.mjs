import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { depthOffice } from './depth_office.mjs'
import { cases, checkNames, counts, eligible, evaluate, ids, instructions, limits, queue } from './depth.mjs'
import { byRound, checkRows, csv, outcomes, table } from './depth-report.mjs'
import { totals } from './hard-report.mjs'
import { batch } from './run-depth.mjs'
import { data } from './tasks.mjs'
import { model } from './relay.mjs'

function dir (t, task) {
  const root = mkdtempSync(join(tmpdir(), 'depth-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [path, file] of Object.entries(task?.files ?? {})) writeFileSync(join(root, path), file)
  return root
}

function deliver (path, task) {
  for (const [name, expected] of Object.entries(task.expected)) {
    writeFileSync(join(path, name), name.endsWith('.json') ? JSON.stringify(expected) : expected)
  }
}

test('separate schedule, no aggregate token cap and no retries of unmetered jobs', () => {
  assert.equal(ids.length, 8)
  assert.equal(new Set(queue().map(r => r.agent + '/' + r.task)).size, 72)
  assert.equal(queue()[9].agent, 'pi')
  assert.throws(() => queue(['worldbase', 'worldbase']))
  assert.equal(limits.budget, null)
  const large = { ...sample(false), input: 345678 }
  assert.ok(eligible(large))
  for (const changed of [{ status: 'timeout' }, { status: 'error' }, { grade: 'scope' }, { grade: 'source_changed' },
    { failure: 'transport' }, { cached: null }, { over: true }, { grade: 'pass' }]) assert.ok(!eligible({ ...large, ...changed }))
})

test('recompute all office answers independently from the distributed files only', () => {
  const byTask = field => Object.fromEntries(depthOffice.map(t => [t.id, t[field]]))
  const result = spawnSync('python3', [join(import.meta.dirname, 'depth_reference.py')], {
    encoding: 'utf8', input: JSON.stringify(byTask('files')), timeout: 10000
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), byTask('expected'))
})

test('verify all twelve office outputs against fixed totals and layouts', () => {
  const [billing, staff, kits, cohorts] = depthOffice.map(t => t.expected)
  assert.deepEqual(billing, {
    'invoices.json': [['07', 15, 10, 128, 17, 133], ['7', 24, 22, 502, 41, 516], ['K', 18, 18, 153, 10, 160],
      ['k', 5, 0, 0, 0, 0], ['N', 0, 0, 0, 0, 0]],
    'excluded.json': ['C', 'E', 'L', 'M', 'R', 'S', 'T'], 'close.json': { payable: 809, tax: 68, events: 11 }
  })
  assert.deepEqual(staff['gaps.json'], [
    ['A', 0, 11, 1], ['A', 22, 26, 1], ['A', 29, 36, 1], ['A', 38, 42, 1],
    ['B', 10, 16, 2], ['B', 16, 22, 1], ['B', 22, 28, 2], ['B', 29, 30, 1],
    ['B', 33, 34, 1], ['B', 48, 50, 1], ['C', 16, 22, 1]
  ])
  assert.deepEqual(staff['short.json'], { A: 26, B: 34, C: 6 })
  assert.deepEqual(staff['time.json'], { Jin: 34, Kai: 51, Rui: 33, Uma: 46, Una: 8 })
  assert.deepEqual(kits['accepted.json'], ['09', '9', 'Q1', 'A0', 'Q4', 'Q2', 'Q8', 'X'])
  assert.deepEqual(kits['blocked.json'], [['Q5', { pin: 4, wire: 8, lamp: 10, cap: 1 }], ['Q7', { pin: 1, wire: 5, lamp: 3, cap: 1 }], ['Q9', { pin: 2, wire: 3, lamp: 1 }]])
  assert.deepEqual(kits['inventory.json'], { pin: 2, board: 3, case: 2, lamp: 3, wire: 2, cap: 2 })
  assert.deepEqual(cohorts['matrix.json'], [['N', 5, 27, 38], ['S', 13, 22, 17], ['E', 15, 29, 23], ['W', 0, 0, 0]])
  assert.deepEqual(cohorts['status.json'], { off: ['15', 'J', 'T', 'k'], back: ['5', 'B', 'K'] })
  assert.equal(cohorts['brief.md'], '# 区域复核\n\n<!-- keep:Q4 -->\n现有 6 户，合计 78 点。\n重启 3 户，期末停用 4 户。\n\n备忘  归档\n')
})

test('per-file feedback does not leak values or candidate data', t => {
  for (const task of depthOffice) {
    const work = dir(t, task)
    assert.deepEqual(evaluate(task, work), { grade: 'missing', feedback: task.outputs.map(f => f + '/missing') })
    deliver(work, task)
    assert.deepEqual(evaluate(task, work), { grade: 'pass' })
    const [a, b, c] = task.outputs.map(k => join(work, k))
    const rows = JSON.parse(readFileSync(a))
    rows[1] = 'untrusted_input'
    writeFileSync(a, JSON.stringify(rows))
    writeFileSync(b, '{"a":1,"\\u0061":1}')
    rmSync(c)
    const miss = evaluate(task, work)
    assert.deepEqual(miss, { grade: 'missing', feedback: task.outputs.map((name, i) => name + ['/row-2', '/invalid_json', '/missing'][i]) })
    assert.ok(!instructions(task, [miss]).includes('untrusted_input'))
    symlinkSync(a, c)
    assert.equal(evaluate(task, work).grade, 'scope')
    rmSync(c)
    writeFileSync(join(work, Object.keys(task.files)[0]), 'edited')
    assert.equal(evaluate(task, work).grade, 'source_changed')
  }
})

function sample (pass = true) {
  return { status: 'ok', grade: pass ? 'pass' : 'tests', budget: null, input: 72000, output: 24000, cached: 52000,
    elapsedMs: 400000, requests: 1, over: false, maxOutput: 32768,
    ...(pass ? {} : { feedback: ['test_a', 'test_b'] }),
    steps: [{ input: 72000, output: 24000, cached: 52000, protocol: 'chat', http: 200 }] }
}

test('no hidden retries or out-of-order jobs, earned fourth submission and all usage count', () => {
  const agents = ['worldbase']
  const rows = queue(agents).map(r => ({ ...r, domain: counts[r.task] ? 'coding' : 'office', model, attempts: [sample()] }))
  rows[0].attempts = [sample(false), sample(false), sample(false), sample()]
  checkRows(rows.slice(0, 3), agents, true)
  assert.throws(() => checkRows(rows.slice(1), agents, true))
  assert.throws(() => checkRows(rows.slice(0, 3), agents))
  assert.match(table(rows, agents), /7\/8 \| 1\/1 \| 8\/8 \| 3 \|/)
  assert.match(csv(rows, agents), /test_a\|test_b/)
  assert.equal(totals(rows).extraTokens, 3 * 96000)
  assert.equal(totals(rows).tokens, 11 * 96000)
  assert.match(byRound(rows, agents), /7 \| 7 \| 7 \| 8 \| 11 \| 288,000 \| 0 \| 400\.0/)
  assert.match(outcomes(rows, agents), /WorldBase \| 4 \| 1 \| 1/)
  rows[0].attempts[3] = sample(false)
  assert.match(outcomes(rows, agents), /WorldBase \| 4 × tests \|/)
  rows[0].attempts = [{ ...sample(), status: 'timeout', elapsedMs: limits.timeoutMs }]
  assert.match(outcomes(rows, agents), /WorldBase \| 1 × timeout \|/)
  assert.match(byRound(rows, agents), /7 \| 7 \| 7 \| 7 \| 8 \| 0 \| 0 \| 400\.0/)
  for (const changes of [[sample(false)], [sample(), sample()], Array(5).fill(sample(false)),
    [{ ...sample(), input: 1 }], [{ ...sample(), budget: 180000 }], [{ ...sample(), grade: 'grader_error' }],
    [{ ...sample(false), feedback: ['other text'] }, sample()]]) {
    rows[0].attempts = changes
    assert.throws(() => checkRows(rows, agents))
  }
})

test('preserve the previous files across bounded repairs and leave successful peers alone', { skip: process.platform !== 'darwin' }, async t => {
  const out = join(dir(t), 'task.jsonl')
  const task = depthOffice[1]
  const execute = async ({ workspace, agent, attempts }) => {
    if (attempts.length) {
      assert.equal(agent, 'worldbase')
      assert.equal(readFileSync(join(workspace, 'gaps.json'), 'utf8'), String(attempts.length))
    }
    if (agent === 'pi' || attempts.length === 3) deliver(workspace, task)
    else writeFileSync(join(workspace, 'gaps.json'), String(attempts.length + 1))
    return sample()
  }
  const result = await batch(task, ['worldbase', 'pi'], { out, execute })
  assert.deepEqual(result.map(r => r.attempts.map(a => a.grade)), [['missing', 'missing', 'missing', 'pass'], ['pass']])
  assert.deepEqual(result, readFileSync(out, 'utf8').trim().split('\n').map(JSON.parse))
})

test('101 isolated Python checks with references, negative controls and safe feedback',
  { skip: process.platform !== 'darwin' || !existsSync(join(data, 'polyglot.tar.gz')) }, t => {
    const verify = spawnSync('python3', [join(import.meta.dirname, 'depth_code.py'), 'verify', data], { encoding: 'utf8', timeout: 60000 })
    assert.equal(verify.status, 0, verify.stdout + verify.stderr)
    const checks = checkNames()
    assert.equal(Object.values(checks).flat().length, 101)
    const all = cases()
    assert.deepEqual(all.map(t => t.id), ids)
    const task = all.find(v => v.id === 'reservations')
    const work = dir(t, task)
    const miss = evaluate(task, work)
    assert.equal(miss.grade, 'tests')
    assert.equal(miss.feedback.length, 4)
    assert.ok(miss.feedback.every(item => checks[task.id].includes(item)))
    writeFileSync(join(work, 'changes.py'), 'raise Exception("private")')
    assert.deepEqual(evaluate(task, work), { grade: 'tests', feedback: ['module_load'] })
    writeFileSync(join(work, 'SPEC.md'), 'tampered')
    assert.equal(evaluate(task, work).grade, 'source_changed')
  })

test('every published round, per-file outcome and cost matches the recorded attempts', async () => {
  const { audit, folder } = await import('./depth-report.mjs')
  const read = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
  const { records } = JSON.parse(read(folder + 'manifest.json'))
  const builds = Object.keys(records).filter(k => k.endsWith('.jsonl')).map(s => s.split('.')[0])
  assert.ok(builds.includes('c36'))
  const doc = read('benchmarks/results/agent-depth.md')
  for (const build of builds) {
    const rows = audit(build)
    assert.equal(rows.length, 72)
    const section = doc.split('## ' + build.toUpperCase() + ' 的八道多步任务\n')[1].split('\n## ')[0]
    for (const fn of [table, byRound, outcomes]) assert.ok(section.includes(fn(rows)), build + ' ' + fn.name)
    assert.ok(section.includes('/comparison-' + build + '.csv)'))
    assert.ok(section.includes('/' + build + '.jsonl)'))
  }
})
