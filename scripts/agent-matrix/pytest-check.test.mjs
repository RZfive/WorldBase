import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { audit, compareRuns, table } from './pytest-check-report.mjs'
import { finish } from './offline-cli.mjs'
import { replayVerification as replay } from './verification-replay.mjs'
import { checkPackages, examples } from './pytest-check.mjs'
import { environment, runFixture, runPytest } from './verification-fixtures.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
  !existsSync(join(data, 'polyglot.tar.gz')) || !existsSync(join(data, 'maintenance/pytest-packages'))
async function probe (t, text, opt, extra = '') {
  const { hook } = examples()
  const files = {
    'pytest.ini': '[pytest]\naddopts = -p no:cacheprovider ' + opt + '\n',
    'conftest.py': 'MODE="synthetic"\n' + hook + extra,
    'test_cases.py': 'import pytest\n' + text
  }
  const { independent, receipt } = await runFixture(t, 'synthetic', files)
  assert.equal(independent.version, '7.2.2')
  assert.ok(receipt)
  const tests = receipt.outcomes[0]
  assert.equal(tests.kind, 'test')
  assert.equal(tests.exitCode, independent.exit)
  assert.ok(Buffer.byteLength(tests.stdout) <= 4096)
  assert.equal(receipt.passed, tests.passed)
  return { independent, receipt, tests }
}

test('pytest cannot turn a skipped suite into a pass when the log exceeds the private buffer', { skip }, async t => {
  const body = '@pytest.mark.skip(reason="offline")\ndef test_skip(): assert False\n'
  const extra = '\ndef pytest_sessionstart(session):\n    print("Z" * 1100000)\n'
  const { tests, independent, receipt } = await probe(t, body, '--capture=no', extra)
  assert.equal(independent.exit, 0)
  assert.equal(independent.checks[0][0], 'skipped')
  assert.ok(!tests.passed)
  assert.equal(receipt.diagnostics[0].code, 'pytest_no_coverage')
  assert.match(tests.stdout, /ZZZZZZ/)
  assert.match(tests.stdout, /1 skipped/)
})

test('pytest preserves an early pass when later quiet output consists entirely of skips', { skip }, async t => {
  const long = '@pytest.mark.parametrize("i", range(220))\ndef test_each(i):\n    if i: pytest.skip()\n'
  const a = await probe(t, long, '-qqqq')
  assert.ok(a.tests.passed)
  assert.equal(a.independent.checks.filter(([s]) => s === 'passed').length, 1)
  const b = await probe(t, long.replace('if i:', 'if i >= 0:'), '-qqqq')
  assert.ok(!b.tests.passed)
  assert.equal(b.independent.checks.filter(([s]) => s === 'skipped').length, 220)
})

test('pytest rejects filtered collection and an actual expected failure and locates short tracebacks', { skip }, async t => {
  const both = 'def test_x(): assert 1+1 == 3\ndef test_y(): assert True\n'
  const a = await probe(t, both, '--collect-only -k test_y')
  assert.equal(a.independent.checks.length, 0)
  assert.ok(!a.tests.passed)
  const b = await probe(t, '@pytest.mark.xfail\ndef test_x(): assert False\n', '--color=yes')
  assert.deepEqual(b.independent.checks, [['expected', null]])
  assert.ok(!b.tests.passed)
  const c = await probe(t, both, '--tb=short --color=yes')
  assert.equal(c.tests.exitCode, 1)
  const d = c.receipt.diagnostics.find(x => x.line === 2)
  assert.deepEqual([d?.file, d?.line], c.independent.checks[0][1])
})


const save = n => ['write_workspace_file', { file_path: 'step.py', content: 'def step(n):\n    return n + ' + n + '\n' }]
const verify = ['coding_verify', {}]
const partial = ['finish_task', { status: 'partial', task_summary: 'No verified test pass.' }]

async function finishCheck (t, testCode, commands, plugin = '') {
  checkPackages()
  const files = { 'pytest.ini': '[pytest]\naddopts = -p no:cacheprovider\n',
    'conftest.py': plugin, 'test_cases.py': 'from step import step\nimport pytest\n' + testCode }
  const input = { id: 'pytest-finish', files, requireVerification: true, pythonChecks: true,
    prompt: 'Implement step in step.py. Verify against the existing project tests. Keep the tests intact.' }
  const result = await replay(t, input, dir => {
    environment(dir)
    return commands
  })
  for (const [file, text] of Object.entries(files)) assert.equal(readFileSync(join(result.workspace, file), 'utf8'), text)
  return result
}

test('a skipped or explicitly failing pytest run with exit 0 cannot satisfy a required verification', { skip }, async t => {
  const body = 'def test_step(): assert step(1) == 2\n'
  for (const [testCode, plugin, expected] of [
    ['@pytest.mark.skip(reason="later")\n' + body, '', 'pytest_no_coverage'],
    [body, 'def pytest_sessionfinish(session, exitstatus): session.exitstatus = 0\n', 'pytest_reported_failure']
  ]) {
    const result = await finishCheck(t, testCode, [save(2), verify, finish, partial], plugin)
    const receipt = JSON.parse(result.requests[2].messages.at(-1).content)
    assert.equal(receipt.outcomes[0].exitCode, 0)
    assert.ok(!receipt.passed)
    assert.equal(receipt.diagnostics[0].code, expected)
    assert.ok(!result.report.done && result.code !== 0)
    assert.equal(result.report.stop_reason, 'partial')
  }
})

test('after a failed pytest assertion a real edit and passing recheck can finish', { skip }, async t => {
  const result = await finishCheck(t, 'def test_step(): assert step(1) == 2\n',
    [save(2), verify, finish, save(1), verify, finish])
  const initial = JSON.parse(result.requests[2].messages.at(-1).content)
  const fixed = JSON.parse(result.requests[5].messages.at(-1).content)
  assert.ok(!initial.passed && fixed.passed)
  assert.equal(initial.diagnostics[0].file, 'test_cases.py')
  assert.equal(initial.diagnostics[0].line, 3)
  assert.match(fixed.outcomes[0].stdout, /1 passed/)
  assert.ok(result.report.done && result.code === 0)
  assert.equal(readFileSync(join(result.workspace, 'step.py'), 'utf8'), save(1)[1].content)
})


test('the pytest comparison covers all projects in six fixed conditions without treating skips as passes', () => {
  const { totals } = audit()
  const common = { records: 84, incomplete: 0, valid: 28, starters: 14, expectedSites: 240, extra: 0 }
  assert.deepEqual(totals, [
    { ...common, correct: 42, falsePass: 42, flagged: 0, matchedSites: 0 },
    { ...common, correct: 84, falsePass: 0, flagged: 42, matchedSites: 240 }
  ])
  assert.match(table(totals), /240\/240/)
})

test('omissions, duplicated projects, fabricated test counts and impermissible payload fields invalidate pytest rows', () => {
  const { rows } = audit()
  for (const change of [
    a => a.pop(),
    a => a.reverse(),
    a => { a[0] = a[6] },
    a => { a[1].collected-- },
    a => { a[3].skipped-- },
    a => { a[8].accepted = 'true' },
    a => { a[4].missing = true },
    a => { a[12].matchedSites++ },
    a => { a[10].reportedSites = -1 },
    a => { a[6].expectedSites-- },
    a => { a[0].text = 'raw output' }
  ]) {
    const b = structuredClone(rows[1])
    change(b)
    assert.throws(() => compareRuns(rows[0], b))
  }
  const clipped = structuredClone(rows[1])
  clipped[1].accepted = null
  const result = compareRuns(rows[0], clipped)[1]
  assert.equal(result.incomplete, 1)
  assert.equal(result.correct, 83)
})

test('all six pytest observations repeat on a pinned public project', { skip }, async () => {
  const actual = await runPytest({ sample: true })
  assert.deepEqual(actual, audit().rows[1].slice(0, 6))
})
