import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cases, check, csv, ids, plan, py, rules, table, tasks } from './pytest.mjs'
import { model } from './relay.mjs'
import { runPair } from './run-pytest.mjs'
import { data } from './tasks.mjs'

const ready = process.platform === 'darwin' && existsSync(join(data, 'maintenance/pytest-packages')) &&
  ids.every(id => ['.json', '.tgz'].every(ext => existsSync(join(data, 'maintenance', id + ext))))

test('the four new issues retain all regressions and require six reproduced failures', () => {
  assert.equal(ids.length, 4)
  let defects = 0, prior = 0
  for (const id of ids) {
    const row = cases[id]
    assert.ok(row.fixed > 0)
    defects += row.fixed
    prior += row.tests - row.fixed
    // In each of two revisions a truncated parameter prefix in the skipping regressions expands to two cases.
    assert.equal(row.fixed + row.prior + Number(/-(7432|7490)$/.test(id)), row.tests)
  }
  assert.equal(defects, 6)
  assert.equal(prior, 294)
  assert.equal(new Set(plan.map(j => j.agent + '/' + j.task)).size, 36)
  assert.equal(plan.length, 36)
})

test('the pytest client submission uses the same request and timeout policy as the 24-request comparison', () => {
  const extract = name => {
    const code = readFileSync(new URL(name, import.meta.url), 'utf8')
    return code.slice(code.indexOf('async function submit'), code.indexOf('export async function runPair'))
  }
  const original = extract('run-extended.mjs')
  assert.ok(original.includes('longRelay('))
  assert.equal(extract('run-pytest.mjs'), original)
  assert.deepEqual(rules, { attempts: 2, requests: 24, maxOutput: 32768, budget: null, timeoutMs: 720000 })
})

test('the four-issue ledger binds stages and refuses missing attempts, missing tasks, feedback or hidden extra requests', () => {
  const rows = plan.map(job => {
    const protocol = job.agent === 'codex' ? 'responses' : job.agent === 'gemini' ? 'gemini-to-chat' : 'chat'
    const step = { protocol, http: 200, input: 1024, cached: 512, output: 25 }
    const attempt = { status: 'ok', elapsedMs: 12, budget: null, requests: 1, steps: [step], over: false,
      maxOutput: 32768, input: 1024, cached: 512, output: 25, grade: 'pass' }
    return { ...job, model, domain: 'coding', attempts: [attempt] }
  })
  assert.match(table(rows), /WorldBase.*4\/4/)
  assert.equal(csv(rows).trim().split('\n').length, 37)
  assert.throws(() => check(rows.slice(0, -1)))
  const group = rows[0].attempts
  group.unshift({ ...group[0], grade: 'tests' })
  check(rows)
  assert.throws(() => check(rows.toReversed()))
  group[0].feedback = 'not allowed'
  assert.throws(() => check(rows))
  delete group[0].feedback
  group[0].requests = 2
  assert.throws(() => check(rows))
  group[0].requests = 1
  group.pop()
  assert.throws(() => check(rows))
})

test('a stub edit never passes the real pytest check and only changed module bytes are inspected locally', {
  skip: !ready
}, t => {
  const repo = mkdtempSync(join(tmpdir(), 'wb-pt-scope-'))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const [id] = ids
  py('unpack', id, repo)
  const key = 'src/_pytest/reports.py'
  const path = join(repo, key)
  const patched = readFileSync(path, 'utf8') + '\n# No fix.\n'
  writeFileSync(path, patched)
  assert.equal(py('grade', id, repo), 'tests')
  assert.deepEqual(JSON.parse(py('inspect', id, repo)), { [key]: patched })
  writeFileSync(join(repo, 'testing/test_reports.py'), '')
  assert.equal(py('grade', id, repo), 'scope')
  assert.throws(() => py('inspect', id, repo))
})

test('a second submission sees only the generic grade and has to actually edit the archive', {
  skip: !ready || !process.env.WORLDBASE_BENCH_BIN
}, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'wb-pt-offline-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const out = join(folder, 'trial.jsonl')
  let n = 0
  const send = async (_, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.model, model)
    assert.equal(body.max_tokens, rules.maxOutput)
    const text = JSON.stringify(body.messages)
    assert.ok(text.includes('up to 24 model requests'))
    assert.equal(text.includes('No source changes were found.'), n++ === 1)
    assert.ok(!text.includes('test_chained_exceptions[TestReport]'))
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'stop', type: 'function',
      function: { name: 'finish_task', arguments: JSON.stringify({ task_summary: 'Complete.' }) } }] }
    const usage = { prompt_tokens: 100, completion_tokens: 11, prompt_tokens_details: { cached_tokens: 0 } }
    const frames = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
    return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  const rows = await runPair(tasks()[0], ['worldbase'], { out, apiKey: 'offline', send })
  check(rows, true)
  assert.equal(n, 2)
  assert.deepEqual(rows[0].attempts.map(a => a.grade), ['unchanged', 'unchanged'])
})
