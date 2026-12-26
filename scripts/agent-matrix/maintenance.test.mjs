import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { check, config, csv, ids, prompt, py, schedule, settings, table, tasks } from './maintenance.mjs'
import { bindRun, runPair } from './run-maintenance.mjs'
import { data } from './tasks.mjs'
import { model } from './relay.mjs'

const ready = process.platform === 'darwin' && existsSync(join(data, 'maintenance/packages')) &&
  ids.every(id => ['.json', '.tgz'].every(ext => existsSync(join(data, 'maintenance', id + ext))))
const skip = !ready && 'run the documented repository preflight on macOS'
function dir (t) {
  const root = mkdtempSync(join(tmpdir(), 'wb-maint-test-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return root
}

test('every client receives five issues and only eligible attempts earn a second submission', () => {
  const rows = schedule().map(({ task, agent }) => {
    const protocol = agent === 'codex' ? 'responses' : agent === 'gemini' ? 'gemini-to-chat' : 'chat'
    const usage = { input: 80000, cached: 15000, output: 18000 }
    const r = { status: 'ok', grade: 'pass', ...usage, steps: [{ ...usage, protocol, http: 200 }],
      budget: null, requests: 1, elapsedMs: 4100, over: false, maxOutput: 32768 }
    return { task, agent, model, domain: 'coding', attempts: [r] }
  })
  assert.equal(rows.length, 45)
  assert.deepEqual(config().checks, [60, 16, 89, 22, 46])
  assert.equal(settings.budget, null)
  assert.ok(!ids.includes('pytest-dev__pytest-10081'))
  assert.equal(new Set(rows.map(r => r.agent + '/' + r.task)).size, rows.length)
  const win = rows[0].attempts[0]
  const miss = { ...win, grade: 'tests' }
  const extra = { ...win, grade: 'scope' }
  const timed = { ...win, status: 'timeout', elapsedMs: settings.timeoutMs }
  const unknown = { ...timed, failure: 'transport', steps: [{ protocol: 'chat' }], input: null, cached: null, output: null }
  const capped = { ...win, status: 'budget', over: true, requests: 10, steps: Array(10).fill(win.steps[0]),
    input: win.input * 10, output: win.output * 10, cached: win.cached * 10 }
  for (const pair of [[miss, win], [miss, miss], [miss, extra], [extra], [capped, win], [unknown]]) {
    check([{ ...rows[0], attempts: pair }], true)
  }
  for (const bad of [[miss], [win, win], [extra, win], [miss, miss, win], [unknown, win], [timed, win],
    [{ ...win, grade: 'grader_error' }], [{ ...win, requests: 2 }], [{ ...win, feedback: 'secret' }]]) {
    assert.throws(() => check([{ ...rows[0], attempts: bad }], true))
  }
  rows[0].attempts = [miss, win]
  assert.match(table(rows), /WorldBase . 2 . 1 . 1 . 1 . 1 . 4\/5 . 5\/5 . 1 . 6 . 588,000/)
  assert.equal(csv(rows).trimEnd().split('\n').length, 47)
  rows[0].attempts = [unknown]
  assert.match(table(rows), /WorldBase . × timeout . 1 . 1 . 1 . 1 . 4\/5 . 4\/5 . 0 . 5 . — . —/)
  assert.throws(() => check(rows.slice(1)))
  assert.throws(() => check(rows.slice(1), true))
})

test('do not resume a repository evaluation on a different binary', t => {
  const root = dir(t)
  const binary = join(root, 'binary')
  const out = join(root, 'records')
  writeFileSync(binary, 'first')
  const identity = bindRun(out, binary, false)
  assert.equal(bindRun(out, binary, true), identity)
  writeFileSync(binary, 'second')
  assert.throws(() => bindRun(out, binary, true))
})

test('each public issue reproduces on its original tree, prior tests stay green, all fixes pass', { skip }, () => {
  const lines = py('verify').split('\n')
  assert.equal(lines.length, ids.length)
  assert.deepEqual(lines.map(s => Number(s.split(' ').at(-1))), config().checks)
  for (const task of tasks()) {
    assert.deepEqual(Object.keys(task).sort(), ['domain', 'id', 'issue', 'repo', 'root'])
    assert.ok(prompt(task).includes(task.issue))
    assert.ok(!prompt(task, { grade: 'tests', feedback: 'SENSITIVE_VALUE' }).includes('SENSITIVE_VALUE'))
  }
})

test('independent test copy runs the submitted bytes and refuses extra files, links and edited tests', { skip }, t => {
  const root = dir(t)
  const id = ids[0]
  py('unpack', id, root)
  const grade = () => py('grade', id, root)
  assert.equal(grade(), 'unchanged')
  const apply = 'from maintenance import *; apply_patch(Path(sys.argv[1]), check_data(Path(sys.argv[2]),sys.argv[3])["patch"])'
  const result = spawnSync('/usr/bin/python3', ['-B', '-c', apply, root, join(data, 'maintenance'), id], {
    cwd: import.meta.dirname, encoding: 'utf8', env: { LANG: 'en_US.UTF-8' }
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(grade(), 'pass')
  const file = join(root, 'src/flask/blueprints.py')
  const original = readFileSync(file)
  appendFileSync(file, '\nraise RuntimeError()\n')
  assert.equal(grade(), 'tests')
  writeFileSync(file, original)
  const entry = join(root, 'extra')
  symlinkSync(file, entry)
  assert.equal(grade(), 'scope')
  rmSync(entry)
  writeFileSync(entry, '')
  assert.equal(grade(), 'scope')
  rmSync(entry)
  appendFileSync(join(root, 'tests/test_blueprints.py'), '\n')
  assert.equal(grade(), 'scope')
})

test('a claim with no repository change scores zero after both allowed submissions', {
  skip: skip || !process.env.WORLDBASE_BENCH_BIN
}, async t => {
  const out = join(dir(t), 'trial.jsonl')
  let requests = 0
  const send = async (_, options) => {
    const body = JSON.parse(options.body)
    assert.equal(body.model, model)
    assert.equal(body.max_tokens, settings.maxOutput)
    assert.equal(JSON.stringify(body.messages).includes('No source changes were found.'), requests++ === 1)
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'finish', type: 'function',
      function: { name: 'finish_task', arguments: JSON.stringify({ task_summary: 'Completed.' }) } }] }
    const usage = { prompt_tokens: 100, completion_tokens: 11, prompt_tokens_details: { cached_tokens: 0 } }
    const frames = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
    return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  const rows = await runPair(tasks()[0], ['worldbase'], { out, apiKey: 'offline', send })
  assert.equal(requests, 2)
  check(rows, true)
  assert.deepEqual(rows[0].attempts.map(r => r.grade), ['unchanged', 'unchanged'])
  assert.equal(readFileSync(out, 'utf8'), JSON.stringify(rows[0]) + '\n')
})
