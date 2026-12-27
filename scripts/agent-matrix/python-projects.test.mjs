import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { data } from './tasks.mjs'
import { model } from './relay.mjs'
import { attempt } from './run-python.mjs'
import { check, counts, evaluate, fixtures, grade, proofs, schedule, settings, signals, table } from './python-projects.mjs'

const skip = process.platform !== 'darwin' || !existsSync(join(data, 'polyglot.tar.gz'))
const cli = skip || !process.env.WORLDBASE_BENCH_BIN

test('comparable results never use the extra six verification runs', () => {
  const jobs = schedule()
  assert.equal(jobs.length, 60)
  assert.deepEqual(jobs.slice(9, 11).map(j => j.mode), ['verify', 'verify'])
  for (const name of Object.keys(counts)) {
    const files = jobs.filter(j => j.task === name && j.mode === 'files')
    assert.equal(new Set(files.map(j => j.agent)).size, 9)
  }
  const rows = jobs.map(j => ({
    ...j, model, budget: null, status: 'ok', elapsedMs: 10, maxOutput: settings.maxOutput,
    grade: 'pass', full: true, examples: true, hidden: true, checks: j.mode === 'files' ? [] : ['failed', 'passed'],
    input: 1000000, cached: 700000, output: 20000, requests: 1, over: false,
    steps: [{ protocol: j.agent === 'codex' ? 'responses' : j.agent === 'gemini' ? 'gemini-to-chat' : 'chat',
      http: 200, input: 1000000, cached: 700000, output: 20000 }]
  }))
  check(rows.slice(0, 2), true)
  assert.throws(() => check(rows.slice(1), true))
  assert.throws(() => check(rows.slice(0, 59)))
  assert.equal(table(rows).split('\n').length, 10)
  rows[9].checks = ['failed']
  assert.match(table(rows), /unchecked.*6\/6 \| 6\/6 \| 5\/6/)
  rows[0].hidden = false
  assert.throws(() => check(rows))
  rows[0].grade = 'tests'
  assert.match(table(rows), /hidden.*6\/6 \| 5\/6 \| 5\/6/)
})

test('only count a receipt for the expected module with the right number of tests', () => {
  const task = { tests: 'cart_test.py', visible: 9 }
  const call = { role: 'assistant', tool_calls: [{ id: 'v', function: { name: 'coding_verify' } }] }
  const content = JSON.stringify({ passed: true, outcomes: [{ kind: 'test', passed: true, program: 'python3',
    args: ['-B', '-m', 'unittest', 'cart_test'], exitCode: 0, stderr: 'Ran 9 tests in 0.012s\n\nOK\n' }] })
  const reply = { role: 'tool', tool_call_id: 'v', content }
  const read = (...messages) => signals({ messages }, task)
  assert.deepEqual(read(call, reply), ['passed'])
  assert.deepEqual(read(call, { ...reply, tool_call_id: 'w' }), [])
  assert.deepEqual(read(call, reply, { role: 'assistant' }), [])
  for (const invalid of [content.replace('9 tests', '6 tests'), content.replace('OK', 'OK (skipped=1)'), content.replace('cart_test', 'other')]) {
    assert.deepEqual(read(call, { ...reply, content: invalid }), ['unavailable'])
  }
})

test('the six references pass 98 tests including 31 withheld methods, while the starters fail', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-py-split-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const reference = proofs()
  let visible = 0
  for (const task of fixtures()) {
    const dir = mkdtempSync(join(root, task.name + '-'))
    for (const [file, value] of Object.entries(task.files)) writeFileSync(join(dir, file), value)
    assert.equal(grade(task, dir).grade, 'unchanged')
    assert.equal(evaluate(task, task.files[task.file]).grade, 'tests')
    visible += task.visible
    assert.ok(!Object.values(task.files).includes(reference[task.name]))
    writeFileSync(join(dir, task.file), reference[task.name])
    assert.deepEqual(grade(task, dir), { grade: 'pass', examples: true, hidden: true, full: true }, task.name)
    writeFileSync(join(dir, task.tests), '')
    assert.equal(grade(task, dir).grade, 'source_changed')
    writeFileSync(join(dir, 'extra.txt'), 'changed')
    assert.equal(grade(task, dir).grade, 'scope')
  }
  assert.equal(visible, 67)
  assert.equal(Object.values(counts).reduce((a, b) => a + b), 98)
})

function scripted (calls) {
  let next = 0
  return async () => {
    const [name, args] = calls[next++] ?? ['finish_task', { status: 'blocked', task_summary: 'Unexpected extra step.' }]
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'c' + next, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
    const usage = { prompt_tokens: 450, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 330 } }
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
    return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
}

test('all six real C48 project commands pass inside the isolated CLI, with a failing first run on the first starter', { skip: cli }, async () => {
  const verify = ['coding_verify', {}]
  const finish = ['finish_task', { status: 'completed', task_summary: 'Checked.' }]
  const reference = proofs()
  for (const [i, task] of fixtures().entries()) {
    const save = ['write_workspace_file', { file_path: task.file, content: reference[task.name] }]
    const run = (mode, calls) => attempt(task, { task: task.name, mode, agent: 'worldbase' }, 'offline', scripted(calls))
    const calls = [save, verify, finish]
    if (!i) calls.unshift(verify)
    const result = await run('verify', calls)
    assert.equal(result.status, 'ok', JSON.stringify(result))
    assert.equal(result.grade, 'pass', task.name)
    assert.equal(result.requests, calls.length)
    assert.deepEqual(result.checks, i ? ['passed'] : ['failed', 'passed'])
    if (!i) {
      const control = await run('files', [save, finish])
      assert.equal(control.grade, 'pass')
      assert.equal(control.status, 'ok')
      assert.deepEqual(control.checks, [])
    }
  }
})
