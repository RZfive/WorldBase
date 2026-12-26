import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { participants } from './hard.mjs'
import { model } from './relay.mjs'
import { completedPrefix, runPair } from './run-unseen.mjs'
import { config, csv, stats, table, verify } from './unseen-report.mjs'
import { data } from './tasks.mjs'
import { checkJS, graders, gradeSubmission, ids, inputs, instructions, jsChecks, schedule, settings } from './unseen.mjs'

const ready = ['ss.tar.gz', 'polyglot.tar.gz'].every(f => existsSync(join(data, f)))
const needFiles = !ready && 'prepare the two pinned public archives first'
const skip = needFiles || (process.platform !== 'darwin' && 'requires Seatbelt')
let fixtures
const tasks = () => (fixtures ??= inputs())

function create (ctx, files) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-unseen-'))
  ctx.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}

test('new cohort predeclares one attempt and rotates all clients without losing failed starts', () => {
  const plan = schedule()
  assert.equal(settings.attempts, 1)
  assert.equal(Object.values(jsChecks).reduce((a, b) => a + b, 0), 104)
  assert.equal(new Set(plan.map(x => x.agent + '/' + x.task)).size, 108)
  for (const [i, task] of ids.entries()) {
    const agents = plan.filter(r => r.task === task).map(r => r.agent)
    assert.deepEqual(agents, participants.slice(i % 9).concat(participants.slice(0, i % 9)))
  }
  assert.throws(() => schedule(['pi', 'pi']))
  assert.throws(() => schedule(['other']))
  const row = { ...plan[0], model, budget: settings.budget, maxOutput: settings.maxOutput,
    requests: 3, status: 'timeout', grade: 'tests' }
  assert.equal(completedPrefix([row], plan), 1)
  for (const change of [{ agent: 'pi' }, { grade: 'grader_error' }, { requests: 0 }, { model: 'different' }]) {
    assert.throws(() => completedPrefix([{ ...row, ...change }], plan))
  }
  assert.throws(() => completedPrefix([row, row], plan))
})

test('audit checks every client, workbook component, protocol, budget and usage', () => {
  const rows = schedule().map(({ task, agent }) => {
    const protocol = agent === 'codex' ? 'responses' : agent === 'gemini' ? 'gemini-to-chat' : 'chat'
    const usage = { input: 500, output: 200, cached: 300 }
    const definition = task.startsWith('js-') ? { domain: 'coding' } : { domain: 'office', files: ['pass', 'pass', 'pass'] }
    return { agent, task, model, ...definition, ...usage, budget: 180000, maxOutput: 16384, requests: 1,
      status: 'ok', over: false, elapsedMs: 5000, grade: 'pass', steps: [{ protocol, http: 200, ...usage }] }
  })
  assert.ok(config().sources['unseen.py'])
  verify(rows)
  assert.ok(table(rows).includes('| WorldBase | 6/6 | 6/6 | 18/18 | 12/12 | 8,400 | 60.00% |'))
  assert.equal(csv(rows).trim().split('\n').length, 109)
  for (const change of [
    a => a.pop(), a => a.reverse(), a => { a[0].agent = 'pi' }, a => { a[9].files[0] = 'missing' },
    a => { a[8].model = 'other' }, a => { a[0].grade = 'value' }, a => { a[1].steps[0].protocol = 'responses' },
    a => { a[1].budget-- }, a => { a[3].input++ }, a => { a[4].submission = 'secret' }
  ]) {
    const sample = structuredClone(rows)
    change(sample)
    assert.throws(() => verify(sample))
  }
  const failure = rows.find(r => r.domain === 'office' && r.agent === 'worldbase')
  failure.files[1] = 'missing'
  failure.grade = 'missing'
  verify(rows)
  assert.equal(stats(rows, 'worldbase').count, 11)
  assert.equal(stats(rows, 'worldbase').files, 17)
  Object.assign(failure, { status: 'error', failure: 'transport', input: null, cached: null, output: null, steps: [{ protocol: 'chat' }] })
  assert.ok(table(rows).includes('| WorldBase | 6/6 | 5/6 | 17/18 | 11/12 | — | — |'))
})

test('all three workbook variants must be correct and source files remain immutable', { skip: needFiles }, ctx => {
  const office = tasks().filter(t => t.domain === 'office')
  assert.equal(office.length, 6)
  for (const task of office) {
    const dir = create(ctx, task.files)
    assert.deepEqual(gradeSubmission(task, dir), { grade: 'missing', files: ['missing', 'missing', 'missing'] })
    assert.equal(new Set(Object.values(task.files)).size, 3)
    for (const file of task.outputs) writeFileSync(join(dir, file), JSON.stringify(task.expected[file]))
    assert.deepEqual(gradeSubmission(task, dir), { grade: 'pass', files: ['pass', 'pass', 'pass'] })
    const second = join(dir, 'result2.json')
    writeFileSync(second, '[true]')
    assert.deepEqual(gradeSubmission(task, dir), { grade: 'value', files: ['pass', 'value', 'pass'] })
    writeFileSync(second, '[]\n[]')
    assert.deepEqual(gradeSubmission(task, dir), { grade: 'invalid_json', files: ['pass', 'invalid_json', 'pass'] })
    rmSync(second)
    assert.deepEqual(gradeSubmission(task, dir), { grade: 'missing', files: ['pass', 'missing', 'pass'] })
    writeFileSync(join(dir, 'input1.json'), '[]')
    assert.equal(gradeSubmission(task, dir).grade, 'source_changed')
    linkSync(join(dir, 'result1.json'), second)
    assert.equal(gradeSubmission(task, dir).grade, 'scope')
  }
})

test('isolated reference modules pass, original skeletons fail and there is no suite in the workspace', { skip }, ctx => {
  const checks = graders()
  for (const t of tasks().filter(t => t.domain === 'coding')) {
    const key = t.id.slice(3)
    const file = t.outputs[0]
    const dir = create(ctx, t.files)
    assert.equal(Object.keys(t.files).length, 2)
    assert.ok(!instructions(t).includes('xtest'))
    assert.ok(!Object.values(t.files).includes(checks[key].spec))
    assert.equal(gradeSubmission(t, dir, checks).grade, 'tests')
    writeFileSync(join(dir, file), checks[key].proof)
    assert.equal(gradeSubmission(t, dir, checks).grade, 'pass')
    writeFileSync(join(dir, file), Buffer.from([0xff]))
    assert.equal(gradeSubmission(t, dir, checks).grade, 'scope')
    rmSync(join(dir, file))
    assert.equal(gradeSubmission(t, dir, checks).grade, 'missing')
    writeFileSync(join(dir, 'INSTRUCTIONS.md'), 'changed')
    assert.equal(gradeSubmission(t, dir, checks).grade, 'source_changed')
  }
  const q = checks.rectangles
  for (const prefix of ['process.exit(0)', 'import fs from "node:fs"', 'throw Error()', 'while (true) {}']) {
    assert.equal(checkJS('rectangles', prefix + ';\n' + q.proof, q), 'tests')
  }
  assert.equal(checkJS('rectangles', q.proof, { ...q, spec: q.spec.replace(/xtest\(/g, 'void (') }), 'tests')
})

test('an offline completion signal cannot pass a three-file job with no deliveries', {
  skip: skip || !process.env.WORLDBASE_BENCH_BIN
}, async ctx => {
  const out = join(create(ctx, {}), 'tests.jsonl')
  const send = async () => {
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'a', type: 'function',
      function: { name: 'finish_task', arguments: '{"task_summary":"Complete."}' } }] }
    const events = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } } }]
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  const [row] = await runPair(tasks()[1], ['worldbase'], { out, apiKey: 'offline', send })
  assert.equal(row.grade, 'missing')
  assert.deepEqual(row.files, ['missing', 'missing', 'missing'])
  assert.ok(row.requests > 0)
  assert.equal(row.input, row.requests * 100)
  assert.deepEqual(JSON.parse(readFileSync(out)), JSON.parse(JSON.stringify(row)))
})
