// Scripted no-manifest verification. The supplied reference comes from the
// pinned exercise archive. No model is asked to solve any exercise here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { counts, fixtures } from './projects.mjs'

export function suite (name, spec) {
  const source = "'./" + name + "'"
  assert.equal(spec.split(source).length, 2)
  return [
    "import { test, describe } from 'node:test'",
    "import assert from 'node:assert/strict'",
    'const xtest = test',
    'const expect = value => ({',
    '  toEqual: target => assert.deepStrictEqual(value, target),',
    '  toBe: target => assert.strictEqual(value, target),',
    '  toThrow: error => assert.throws(value, e => e instanceof Error && e.message === error.message)',
    '})',
    spec.replace(source, "'./" + name + ".mjs'")
  ].join('\n')
}

const partial = ['finish_task', { status: 'partial', task_summary: 'Cannot verify locally.' }]
const verify = ['coding_verify', {}]

async function one (context, fixture, baseline) {
  const { task, proof, spec } = fixture
  const name = task.name
  const file = name + '.mjs'
  const test = name + '.test.mjs'
  const files = { [test]: suite(name, spec) }
  const save = content => ['write_workspace_file', { file_path: file, content }]
  const config = { id: name, files, requireVerification: true, projectChecks: true,
    prompt: 'Implement ' + file + ' and verify the result with the project tests. Do not modify tests.' }
  const steps = [save(task.files[task.file]), verify, finish, save(proof), verify, finish]
  if (baseline) steps.push(partial)
  const { requests, report, code, workspace } = await replay(context, config, () => steps)
  assert.equal(readFileSync(join(workspace, test), 'utf8'), files[test])
  assert.equal(readFileSync(join(workspace, file), 'utf8'), proof)
  const first = JSON.parse(requests[2].messages.at(-1).content)
  const final = JSON.parse(requests[5].messages.at(-1).content)
  assert.ok(!first.passed)
  if (baseline) {
    for (const r of [first, final]) {
      assert.equal(r.reason, 'no_supported_verification_profile')
      assert.equal(r.outcomes.length, 0)
    }
    assert.ok(!report.done && code !== 0)
    return { name, cases: counts[name], starter: 'unavailable', reference: 'unavailable' }
  }
  for (const r of [first, final]) {
    assert.equal(r.outcomes.length, 1, name + ' ' + r.reason)
    const command = r.outcomes[0]
    assert.equal(command.program, 'node')
    assert.deepEqual(command.args, ['--test', '--test-reporter=tap', test])
    assert.equal(command.kind, 'test')
    assert.ok(!command.timedOut && !command.cancelled)
  }
  const diagnostics = first.diagnostics
  assert.equal(diagnostics.length, counts[name], name)
  let throws = 0
  const starter = task.files[task.file].split('\n')
  const tests = files[test].split('\n')
  for (const d of diagnostics) {
    assert.equal(d.code, 'NODE_TEST_FAILURE')
    assert.ok(Number.isSafeInteger(d.line) && d.line > 0 && Number.isSafeInteger(d.column) && d.column > 0)
    if (d.file === join(workspace, file)) {
      const source = starter[d.line - 1]
      assert.match(source, /throw new Error\(/)
      assert.equal(source.slice(d.column - 1, d.column + 2), 'new')
      throws++
    } else {
      assert.equal(d.file, join(workspace, test))
      assert.match(tests[d.line - 1], /assert\.|expect\(/)
    }
  }
  assert.ok(first.outcomes[0].stdout.split(/\r?\n/).includes('# fail ' + counts[name]))
  assert.ok(first.outcomes[0].stdout.length <= 4096)
  assert.equal(first.outcomes[0].exitCode, 1)
  assert.equal(first.outcomes[0].passed, false)
  assert.equal(final.outcomes[0].exitCode, 0)
  assert.equal(final.outcomes[0].passed, true)
  assert.ok(final.passed && report.done && code === 0)
  const text = final.outcomes[0].stdout.split(/\r?\n/)
  for (const label of ['pass', 'tests']) assert.ok(text.includes('# ' + label + ' ' + counts[name]), name)
  for (const label of ['fail', 'cancelled', 'skipped', 'todo']) assert.ok(text.includes('# ' + label + ' 0'), name)
  return { name, cases: counts[name], starter: 'failed', reference: 'passed', throws, assertions: diagnostics.length - throws }
}

export async function checkNode ({ baseline, sample, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const results = []
  for (const item of fixtures().slice(0, sample ? 1 : undefined)) {
    const cleanups = []
    try {
      const row = await one({ after: f => cleanups.push(f) }, item, baseline)
      results.push(row)
      observe(row)
    } finally {
      for (const f of cleanups) f()
    }
  }
  return results
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { baseline: { type: 'boolean' }, sample: { type: 'boolean' } } })
  await checkNode({ ...values, observe: row => console.log(JSON.stringify(row)) })
}
