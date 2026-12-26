import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { auditRows, counts, evaluate, fixtures, grade, modes, schedule, settings, table } from './projects.mjs'
import { verificationSignals } from './project-tools.mjs'
import { attempt } from './run-projects.mjs'
import { model } from './relay.mjs'
import { data } from './tasks.mjs'

const skip = process.platform !== 'darwin' || !existsSync(join(data, 'polyglot.tar.gz'))
const cli = skip || !process.env.WORLDBASE_BENCH_BIN

test('the same tasks rotate tool conditions and incomplete records cannot count as wins', () => {
  const jobs = schedule()
  assert.deepEqual(jobs.slice(0, 4).map(t => t.mode), ['files', 'verify', 'verify', 'files'])
  assert.equal(jobs.length, 12)
  const rows = jobs.map(t => ({
    ...t, model, agent: 'worldbase', budget: null, status: 'ok', elapsedMs: 45, maxOutput: settings.maxOutput,
    grade: 'pass', full: true, examples: true, checks: t.mode === 'files' ? [] : ['failed', 'passed'],
    input: 1000000, cached: 700000, output: 20000, requests: 1, over: false,
    steps: [{ protocol: 'chat', http: 200, input: 1000000, cached: 700000, output: 20000 }]
  }))
  assert.equal(modes.length, 2)
  auditRows(rows.slice(0, 2), true)
  assert.throws(() => auditRows(rows.slice(1), true))
  assert.throws(() => auditRows(rows.slice(0, 4)))
  assert.match(table(rows), /6\/6 \| 6\/6 \| 12 \| 6 \| 6,120,000 \| 70.00%/)
  rows[1].checks = ['failed']
  assert.match(table(rows), /unchecked.*6\/6 \| 5\/6/)
  rows[1].full = false
  assert.throws(() => auditRows(rows))
  rows[1].grade = 'tests'
  assert.match(table(rows), /tests.*6\/6 \| 5\/6/)
})

test('the metering hook only recognizes the latest matching test evidence', () => {
  const call = { role: 'assistant', tool_calls: [{ id: 'v', function: { name: 'coding_verify' } }] }
  const content = JSON.stringify({ passed: true, outcomes: [{ kind: 'test', args: ['run', 'test'], exitCode: 0, stdout: 'Examples passed: 8\n' }] })
  const reply = { role: 'tool', tool_call_id: 'v', content }
  const check = (...messages) => verificationSignals({ messages }, 8)
  assert.deepEqual(check(call, reply), ['passed'])
  assert.deepEqual(check(call, { ...reply, role: 'user' }), [])
  assert.deepEqual(check(call, { ...reply, tool_call_id: 'other' }), [])
  assert.deepEqual(check(call, reply, { role: 'assistant' }), [])
  assert.deepEqual(check(call, { ...reply, content: content.replace('8', '9') }), ['unavailable'])
})

test('the 119 original checks pass on proofs and fail on stubs, including the disjoint held-out cases', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-projects-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let visible = 0
  for (const fixture of fixtures()) {
    const { task, proof, spec } = fixture
    const path = join(root, task.name + '-')
    const work = mkdtempSync(path)
    for (const [file, contents] of Object.entries(task.files)) writeFileSync(join(work, file), contents)
    assert.equal(grade(fixture, work).grade, 'unchanged')
    assert.equal(evaluate(task, task.files[task.file], spec, counts[task.name]), false)
    assert.ok(!Object.values(task.files).includes(proof))
    assert.ok(!Object.values(task.files).includes(spec))
    visible += task.visible
    writeFileSync(join(work, task.file), proof)
    assert.deepEqual(grade(fixture, work), { grade: 'pass', examples: true, full: true })
    writeFileSync(join(work, 'package.json'), '{}')
    assert.equal(grade(fixture, work).grade, 'source_changed')
    writeFileSync(join(work, 'extra.txt'), 'new')
    assert.equal(grade(fixture, work).grade, 'scope')
  }
  assert.equal(visible, 82)
  assert.equal(Object.values(counts).reduce((a, b) => a + b), 119)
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

test('real local projects run visible tests inside the CLI sandbox and independently pass the full suite', { skip: cli }, async () => {
  const verify = ['coding_verify', {}]
  const finish = ['finish_task', { status: 'completed', task_summary: 'Checked.' }]
  const cases = fixtures()
  for (const f of cases) {
    const save = ['write_workspace_file', { file_path: f.task.file, content: f.proof }]
    const calls = [save, verify, finish]
    if (f === cases[0]) calls.unshift(verify)
    const result = await attempt(f, 'verify', 'offline', scripted(calls))
    assert.equal(result.status, 'ok', JSON.stringify(result))
    assert.equal(result.grade, 'pass', f.task.name)
    assert.equal(result.requests, calls.length)
    assert.deepEqual(result.checks, f === cases[0] ? ['failed', 'passed'] : ['passed'])
    if (f === cases[0]) {
      const control = await attempt(f, 'files', 'offline', scripted([save, finish]))
      assert.equal(control.grade, 'pass')
      assert.equal(control.status, 'ok')
      assert.deepEqual(control.checks, [])
    }
  }
})

test('a locally successful implementation can still miss a separate input', { skip }, () => {
  const task = { name: 'utility' }
  const submission = 'export function back(n) { return n === 0 ? 0 : n - 1 }'
  const example = "import { back } from './utility'; test('ordinary', () => expect(back(8)).toEqual(7))\n"
  const heldOut = "xtest('negative result', () => expect(back(0)).toEqual(-1))\n"
  assert.equal(evaluate(task, submission, example, 1), true)
  assert.equal(evaluate(task, submission, example + heldOut, 2), false)
  assert.equal(evaluate(task, 'export const back = n => n - 1', example + heldOut, 2), true)
})
