import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { finish } from './offline-cli.mjs'
import { replayVerification as replay } from './verification-replay.mjs'
import { suite } from './node-project-check.mjs'
import { checkNode } from './verification-fixtures.mjs'
import { config, counts, digest, fixtures } from './projects.mjs'
import { data } from './tasks.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN
const corpus = existsSync(join(data, 'polyglot.tar.gz'))
const prompt = 'Implement increment in step.mjs and verify it with the local tests. Do not change any tests.'
const task = test => ({ id: 'node-check', files: { 'change.test.mjs': test }, prompt, projectChecks: true, requireVerification: true })
const save = add => ['write_workspace_file', { file_path: 'step.mjs', content: 'export const step = x => x + ' + add + '\n' }]
const verify = ['coding_verify', {}]
const partial = ['finish_task', { status: 'partial', task_summary: 'Unable to confirm a test pass.' }]
const check = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { step } from './step.mjs'\n"
const receipt = (r, i) => JSON.parse(r.requests[i].messages.at(-1).content)

test('native Node verification retains a late assertion and recognizes a verified fix despite long logs', { skip }, async t => {
  const body = check + "console.log('多'.repeat(30000))\ntest('add', () => assert.equal(step(4), 5))\n"
  const r = await replay(t, task(body), () => [save(2), verify, finish, save(1), verify, finish])
  assert.equal(r.code, 0)
  assert.equal(r.report.done, true)
  assert.equal(readFileSync(join(r.workspace, 'step.mjs'), 'utf8'), save(1)[1].content)
  const first = receipt(r, 2)
  assert.equal(first.passed, false)
  assert.equal(first.outcomes[0].exitCode, 1)
  assert.ok(first.outcomes[0].stdout.length < 4096)
  assert.deepEqual(first.diagnostics.map(d => d.code), ['NODE_TEST_FAILURE'])
  const [failure] = first.diagnostics
  assert.equal(failure.file, join(r.workspace, 'change.test.mjs'))
  assert.equal(failure.line, 5)
  assert.match(failure.message, /Expected 5, received 6/)
  const completed = receipt(r, 5)
  assert.equal(completed.passed, true)
  assert.ok(completed.outcomes[0].stdout.length < 4096)
  assert.match(completed.outcomes[0].stdout, /# tests 1\n# suites 0\n# pass 1\n# fail 0/)
})

test('skips, TODOs and over-limit Node reports cannot finish a verification-required task', { skip }, async t => {
  for (const body of [
    "test.skip('later', () => assert.equal(step(4), 5))",
    "test.todo('later')",
    "console.log('x'.repeat(1100000))\ntest('add', () => assert.equal(step(4), 5))"
  ]) {
    const r = await replay(t, task(check + body), () => [save(1), verify, finish, partial])
    assert.ok(!r.report.done && r.code !== 0)
    assert.equal(r.report.stop_reason, 'partial')
    const result = receipt(r, 2)
    assert.equal(result.passed, false)
    assert.equal(result.outcomes[0].exitCode, 0)
    assert.equal(result.outcomes[0].passed, false)
    assert.equal(result.diagnostics[0].code, 'node_test_no_coverage')
    if (body.startsWith('console')) assert.match(result.outcomes[0].stdout, /1 MiB/)
  }
})

const root = new URL('../../docs/evals/agent-node-test-2026-12-26/', import.meta.url)
const lines = build => readFileSync(new URL(build + '.jsonl', root), 'utf8').trim().split('\n').map(s => JSON.parse(s))

test('the paired Node verification replays cover 119 checks without any agent scores', () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  const releases = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  assert.equal(manifest.model, null)
  assert.equal(manifest.protocol, 'scripted CLI replay')
  assert.equal(manifest.archive, config().archive)
  assert.deepEqual(manifest.counts, counts)
  assert.deepEqual(Object.keys(manifest.sources), [
    'node-project-check.mjs', 'offline-cli.mjs', 'projects.mjs', 'projects.py', 'project-check.cjs',
    'agents.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs', 'tasks.mjs'
  ])
  for (const [name, hash] of Object.entries(manifest.sources)) {
    assert.equal(digest(readFileSync(new URL(name, import.meta.url))), hash, name)
  }
  assert.deepEqual(Object.keys(manifest.runs), ['c64', 'c65'])
  for (const [tag, run] of Object.entries(manifest.runs)) {
    assert.equal(run.binary, releases.binaries[tag.toUpperCase()])
    assert.equal(digest(readFileSync(new URL(tag + '.jsonl', root))), run.rows)
  }
  assert.deepEqual(lines('c64'), Object.entries(counts).map(([name, cases]) => ({
    name, cases, starter: 'unavailable', reference: 'unavailable'
  })))
  const after = lines('c65')
  assert.deepEqual(after.map(r => r.name), Object.keys(counts))
  for (const row of after) {
    assert.equal(row.cases, counts[row.name])
    assert.equal(row.starter, 'failed')
    assert.equal(row.reference, 'passed')
    assert.equal(row.throws + row.assertions, row.cases)
  }
  assert.deepEqual(['cases', 'throws', 'assertions'].map(k => after.reduce((n, r) => n + r[k], 0)), [119, 105, 14])
})

test('the node:test adapter retains each original exercise body and executes xtest cases', { skip: !corpus }, () => {
  for (const { task, spec } of fixtures()) {
    const result = suite(task.name, spec)
    assert.ok(result.includes('const xtest = test'))
    assert.ok(result.endsWith(spec.replace("'./" + task.name + "'", "'./" + task.name + ".mjs'")))
    assert.throws(() => suite(task.name, 'missing import'))
  }
})

test('the actual CLI reproduces all six Node checks, including the locations in failing starters', {
  skip: skip || !corpus
}, async () => {
  assert.deepEqual(await checkNode({}), lines('c65'))
})
