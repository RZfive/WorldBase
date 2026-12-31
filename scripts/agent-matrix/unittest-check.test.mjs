import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { finish } from './offline-cli.mjs'
import { replayVerification as replay } from './verification-replay.mjs'
import { data } from './tasks.mjs'
import { audit, compareRuns, table } from './unittest-check-report.mjs'
import { inspect } from './unittest-check.mjs'
import { runSuites } from './verification-fixtures.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN
const base = 'import unittest, sys\nfrom step import step\n'
const save = n => ['write_workspace_file', { file_path: 'step.py', content: 'def step(n):\n    return n + ' + n + '\n' }]
const verify = ['coding_verify', {}]
const partial = ['finish_task', { status: 'partial', task_summary: 'Unconfirmed test run.' }]
const step = '    def test_one(self):\n        self.assertEqual(step(1), 2)\n'
const expected = '    @unittest.expectedFailure\n    def test_negative(self): self.assertEqual(step(3), 9)\n'
const disabled = '    @unittest.skip("offline")\n    def test_unused(self): self.fail()\n'

async function simulate (t, body, commands, n = 0) {
  const source = base + (n ? 'print("u" * ' + n + ', file=sys.stderr)\n' : '') +
    'class Steps(unittest.TestCase):\n' + body
  const task = { id: 'check-unittest', files: { 'test_step.py': source }, requireVerification: true, pythonChecks: true,
    prompt: 'Implement increment in step.py and run the project tests. Keep the tests intact.' }
  const result = await replay(t, task, () => commands)
  assert.equal(readFileSync(join(result.workspace, 'test_step.py'), 'utf8'), source)
  assert.equal(readFileSync(join(result.workspace, 'step.py'), 'utf8'), save(1)[1].content)
  return result
}
const receipt = (result, i = 2) => JSON.parse(result.requests[i].messages.at(-1).content)

test('unittest can report a late failure and a real fix after noisy stderr', { skip }, async t => {
  const result = await simulate(t, step, [save(2), verify, finish, save(1), verify, finish], 30000)
  assert.ok(result.report.done && result.code === 0)
  const failed = receipt(result)
  assert.equal(failed.passed, false)
  assert.equal(failed.diagnostics.length, 1)
  assert.equal(failed.diagnostics[0].line, 6)
  assert.equal(failed.diagnostics[0].file, 'test_step.py')
  assert.ok(Buffer.byteLength(failed.outcomes[0].stderr) <= 4096)
  assert.match(failed.outcomes[0].stderr, /FAILED \(failures=1\)/)
  const passed = receipt(result, 5)
  assert.ok(passed.passed)
  assert.match(passed.outcomes[0].stderr, /Ran 1 test in [0-9.]+s\n\nOK\n/)
})

test('unittest validates the final result after the 1 MiB private log cap', { skip }, async t => {
  const result = await simulate(t, step + disabled + expected, [save(1), verify, finish], 1100000)
  assert.ok(result.report.done && result.code === 0)
  const checks = receipt(result)
  assert.ok(checks.passed)
  const log = checks.outcomes[0].stderr
  assert.ok(Buffer.byteLength(log) <= 4096)
  assert.match(log, /Ran 3 tests in [0-9.]+s\n\nOK \(skipped=1, expected failures=1\)/)
})

test('unittest with only expected failures or skipped cases cannot finish', { skip }, async t => {
  for (const body of [expected, disabled, expected + disabled]) {
    const result = await simulate(t, body, [save(1), verify, finish, partial])
    assert.ok(!result.report.done && result.code !== 0)
    assert.equal(result.report.stop_reason, 'partial')
    const check = receipt(result)
    assert.equal(check.outcomes[0].exitCode, 0)
    assert.ok(!check.passed)
    assert.equal(check.diagnostics[0].code, 'unittest_no_coverage')
  }
})


test('unittest location counts cover the original and additional suites and exclude the separate import error', () => {
  const { totals } = audit()
  const shared = { records: 62, correct: 62, unsupported: 0, evidence: 61, expectedSites: 481, extra: 0, imports: 1 }
  assert.deepEqual(totals.map(t => t.all), [
    { ...shared, summary: 52, matchedSites: 398, over: 23, external: 1 },
    { ...shared, summary: 61, matchedSites: 481, over: 0, external: 0 }
  ])
  assert.deepEqual(totals.map(t => [t.common.matchedSites, t.additional.matchedSites]), [[178, 220], [249, 232]])
  assert.match(table(totals), /481\/481/)
})

test('unittest records reject missing projects, impossible site counts and raw exception text', () => {
  const { rows } = audit()
  for (const mutate of [
    b => b.pop(),
    b => b.reverse(),
    b => { b[8] = b[0] },
    b => { b[1].count-- },
    b => { b[12].matchedSites++ },
    b => { b[4].accepted = null },
    b => { b[10].summary = true },
    b => { b[5].expectedSites = 1 },
    b => { b[9].importLocated = true },
    b => { b[0].externalSites = -1 },
    b => { b[0].traceback = [] }
  ]) {
    const b = structuredClone(rows[1])
    mutate(b)
    assert.throws(() => compareRuns(rows[0], b))
  }
})

test('the observer counts one project location per file and line and scores terminal output independently', () => {
  const root = process.cwd()
  const item = { name: 'math', mode: 'starter', count: 2, files: { 'math_test.py': '' },
    events: [['fail', ['math_test.py', 2]], ['fail', ['math_test.py', 2]]] }
  const raw = JSON.stringify({ passed: false, outcomes: [{
    program: 'python3', args: ['-B', '-m', 'unittest', 'math_test'], exitCode: 1, passed: false, stderr: 'Ran 2 tests in 0.1s\n'
  }], diagnostics: [
    { file: join(root, 'math_test.py'), line: 2 }, { file: 'math_test.py', line: 2 },
    { file: 'external.py', line: 9 }, { file: 'math_test.py', line: 6 }
  ] })
  const result = inspect(item, root, raw)
  assert.deepEqual([result.matchedSites, result.reportedSites, result.externalSites, result.summary], [1, 2, 1, true])
  const clipped = inspect(item, root, 'x'.repeat(30000))
  assert.equal(clipped.accepted, null)
  assert.equal(clipped.supported, false)
})

test('Forth reproduces all 54 original locations and the passing reference with unittest', {
  skip: skip || !existsSync(join(data, 'polyglot.tar.gz'))
}, async () => {
  const actual = await runSuites({ sample: true })
  assert.deepEqual(actual, audit().rows[1].filter(r => r.name === 'forth'))
})
