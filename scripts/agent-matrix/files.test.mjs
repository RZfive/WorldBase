import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { data } from './tasks.mjs'
import { model } from './relay.mjs'
import { check, config, csv, fixtures, grade, ids, schedule, settings, table } from './files.mjs'
import { bindRun, runPair } from './run-files.mjs'

const darwin = process.platform === 'darwin'
const ready = darwin && [0, 100].every(i => existsSync(join(data, 'bcb-hard-' + i + '.json')))
const skip = !ready && 'requires the pinned file tasks and macOS'
const dir = ctx => {
  const path = mkdtempSync(join(tmpdir(), 'wb-file-fixture-'))
  ctx.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('a separately built binary is allowed but cannot replace another in a resumed file run', t => {
  const root = dir(t)
  const binary = join(root, 'cli')
  const out = join(root, 'rows.jsonl')
  writeFileSync(binary, 'first')
  const expected = bindRun(out, binary, false)
  assert.equal(bindRun(out, binary, true), expected)
  assert.throws(() => bindRun(out, binary, false))
  writeFileSync(binary, 'second')
  assert.throws(() => bindRun(out, binary, true))
  assert.notEqual(bindRun(join(root, 'other.jsonl'), binary, false), expected)
})

test('same single start, no aggregate token cap, complete versioned file fixture and metering', () => {
  const rows = schedule().map(({ task, agent }) => {
    const protocol = agent === 'codex' ? 'responses' : agent === 'gemini' ? 'gemini-to-chat' : 'chat'
    const usage = { input: 220000, cached: 100000, output: 23000 }
    return { task, agent, model, domain: 'coding', grade: 'pass', ...usage, requests: 1, budget: null, maxOutput: 32768,
      over: false, status: 'ok', elapsedMs: 100, steps: [{ ...usage, http: 200, protocol }] }
  })
  assert.equal(new Set(rows.map(r => r.task + '/' + r.agent)).size, 99)
  assert.equal(settings.attempts, 1)
  assert.ok(!ids.includes('bcb-971'))
  assert.deepEqual(config().excluded, ['bcb-971'])
  check(rows.slice(0, 17), true)
  assert.equal(csv(rows).trimEnd().split('\n').length, 100)
  assert.match(table(rows), /^. WorldBase . 11\/11 . 11 . 11 . 2,673,000 . 45.45%/)
  for (const change of [{ task: 'bcb-971' }, { agent: 'kimi' }, { grade: 'grader_error' }, { model: 'other' },
    { budget: 180000 }, { feedback: 'diagnostic' }, { output: 0 }]) {
    assert.throws(() => check([{ ...rows[0], ...change }], true))
  }
  assert.throws(() => check(rows.slice(1)))
  assert.throws(() => check([...rows, rows[0]], true))
  Object.assign(rows[0], { failure: 'transport', status: 'timeout', elapsedMs: settings.timeoutMs,
    input: null, output: null, cached: null, steps: [{ protocol: 'chat' }] })
  assert.match(table(rows), /^. WorldBase . 10\/11 . 11 . 11 . — . — . 19 \(timeout\)/)
})

test('each child can use a fresh directory but cannot read or overwrite a sibling fixture', { skip: !darwin }, t => {
  const outside = join(dir(t), 'sibling.txt')
  writeFileSync(outside, 'original')
  const code = [
    'from file_sandbox import judge',
    'import sys',
    'p=repr(sys.argv[1])',
    'tests="class TestCases(unittest.TestCase):\\n    def test_ok(self): self.assertTrue(True)"',
    'def check(body): return judge(tests,["test_ok"],"import unittest\\nfrom pathlib import Path\\n"+body)',
    'assert check("Path(\\\"ok\\\").write_text(\\\"only here\\\")")==0',
    'assert check("assert not Path(\\\"ok\\\").exists()")==0',
    'assert check(f"Path({p}).read_text()")==1',
    'assert check(f"Path({p}).write_text(\\\"not allowed\\\")")==1',
    'assert check("raise SystemExit(0)")==1'
  ].join('\n')
  const r = spawnSync('python3', ['-B', '-c', code, outside], { cwd: import.meta.dirname, encoding: 'utf8', timeout: 30000 })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(outside, 'utf8'), 'original')
})

test('all reference implementations pass, stubs fail, links and altered scope fail before execution', { skip }, t => {
  const r = spawnSync('python3', [join(import.meta.dirname, 'file_tasks.py'), 'verify', data], { encoding: 'utf8', timeout: 60000 })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(r.stdout.trim().split('\n').length, 11)
  const work = dir(t)
  const task = fixtures()[0]
  assert.equal(grade(task.id, work), 'missing')
  const file = join(work, 'solution.py')
  writeFileSync(file, Buffer.from([0xff]))
  assert.equal(grade(task.id, work), 'scope')
  writeFileSync(file, task.files['solution.py'])
  assert.equal(grade(task.id, work), 'tests')
  symlinkSync(file, join(work, 'other.py'))
  assert.equal(grade(task.id, work), 'scope')
  assert.throws(() => grade('bcb-971', work))
})

test('a completion claim without an implementation does not pass upstream unit tests', {
  skip: skip || !process.env.WORLDBASE_BENCH_BIN
}, async t => {
  const out = join(dir(t), 'trial.jsonl')
  const send = async (_, options) => {
    const request = JSON.parse(options.body)
    assert.equal(request.model, model)
    assert.equal(request.max_tokens, 32768)
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'finish', type: 'function',
      function: { name: 'finish_task', arguments: JSON.stringify({ task_summary: 'Completed.' }) } }] }
    const usage = { prompt_tokens: 100, completion_tokens: 11, prompt_tokens_details: { cached_tokens: 0 } }
    const frames = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
    return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  const rows = await runPair(fixtures()[0], ['worldbase'], { out, apiKey: 'offline', send })
  assert.equal(rows.length, 1)
  assert.equal(readFileSync(out, 'utf8'), JSON.stringify(rows[0]) + '\n')
  assert.equal(rows[0].grade, 'tests')
  check(rows, true)
})
