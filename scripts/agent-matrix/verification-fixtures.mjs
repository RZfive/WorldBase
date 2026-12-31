// Current native verification exercises. The historical comparison drivers
// are hash-pinned. Reuse their inputs, grading and expected rows unchanged.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { suite } from './node-project-check.mjs'
import { finish } from './offline-cli.mjs'
import { counts, fixtures } from './projects.mjs'
import { checkPackages, examples, filesFor, modes, score } from './pytest-check.mjs'
import { data } from './tasks.mjs'
import { cases, inspect } from './unittest-check.mjs'
import { replayVerification } from './verification-replay.mjs'

const verify = ['coding_verify', {}]
const partial = ['finish_task', { status: 'partial', task_summary: 'End of diagnostic observation.' }]

async function collect (items, run) {
  const rows = []
  for (const item of items) {
    const cleanups = []
    try {
      rows.push(await run({ after: fn => cleanups.push(fn) }, item))
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  }
  return rows
}

export function checkNode ({ sample }) {
  return collect(fixtures().slice(0, sample ? 1 : undefined), nodeCase)
}

async function nodeCase (context, fixture) {
  const { task, proof, spec } = fixture
  const name = task.name
  const file = name + '.mjs'
  const test = name + '.test.mjs'
  const files = { [test]: suite(name, spec) }
  const save = content => ['write_workspace_file', { file_path: file, content }]
  const config = { id: name, files, requireVerification: true, projectChecks: true,
    prompt: 'Implement ' + file + ' and verify the result with the project tests. Do not modify tests.' }
  const steps = [save(task.files[task.file]), verify, finish, save(proof), verify, finish]
  const { requests, report, code, workspace } = await replayVerification(context, config, () => steps)
  assert.equal(readFileSync(join(workspace, test), 'utf8'), files[test])
  assert.equal(readFileSync(join(workspace, file), 'utf8'), proof)
  const first = JSON.parse(requests[2].messages.at(-1).content)
  const final = JSON.parse(requests[5].messages.at(-1).content)
  assert.ok(!first.passed)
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

export function runSuites ({ sample }) {
  return collect(cases(sample), async (t, item) => {
    const task = { id: item.name, files: item.files, prompt: 'Run the project checks once. Do not change files.', pythonChecks: true }
    const { workspace, requests } = await replayVerification(t, task, () => [verify, partial])
    return inspect(item, workspace, requests[1].messages.at(-1).content)
  })
}

// The verifier has its own HOME. Keep the pinned offline wheels inside the
// disposable workspace, never add the host's HOME to the sandbox profile.
export function environment (workspace) {
  checkPackages()
  const lib = join(data, 'maintenance/pytest-packages')
  cpSync(lib, join(workspace, '.venv/lib'), { recursive: true, filter: path => {
    if (path.split('/').some(part => part === '__pycache__' || part === 'bin')) return false
    const stat = lstatSync(path)
    assert.ok(stat.isDirectory() || stat.isFile(), 'Expected regular pytest package files')
    return true
  } })
  const bin = join(workspace, '.venv/bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'pytest'), '#!/bin/sh\nexport PYTHONPATH="$PWD/.venv/lib" PYTEST_DISABLE_PLUGIN_AUTOLOAD=1\nexec python3 -B -m pytest "$@"\n', { flag: 'wx', mode: 0o700 })
  writeFileSync(join(bin, 'python'), '#!/bin/sh\nexec python3 -B "$@"\n', { flag: 'wx', mode: 0o700 })
}

// A verification snapshot must not copy any project-generated files back.
// Obtain independent counts from the same hook in a second native sandbox.
function observePytest (client, files) {
  const parent = mkdtempSync('/private/tmp/wb-py-reference-')
  const probe = join(parent, 'work')
  const home = join(parent, 'home')
  try {
    mkdirSync(probe)
    mkdirSync(home)
    environment(probe)
    for (const [file, text] of Object.entries(files)) writeFileSync(join(probe, file), text, { flag: 'wx' })
    const run = spawnSync(client, ['sandbox-run', '--root', probe, '--profile', 'workspace', '--',
      join(probe, '.venv/bin/pytest'), '-vv'], {
      cwd: probe, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: home },
      encoding: 'utf8', maxBuffer: 5000000, timeout: 30000
    })
    assert.ifError(run.error)
    const output = join(probe, 'observations.json')
    const meta = lstatSync(output, { throwIfNoEntry: false })
    assert.ok(meta?.isFile() && meta.nlink === 1 && meta.size <= 5000000, run.stderr.slice(-500))
    const observations = JSON.parse(readFileSync(output, 'utf8'))
    assert.equal(run.status, observations.exit)
    return observations
  } finally { rmSync(parent, { recursive: true, force: true }) }
}

export async function runFixture (t, id, files) {
  const task = { id, files, pythonChecks: true, prompt: 'Run the standard project checks once. Do not change the project.' }
  const { requests, workspace, client } = await replayVerification(t, task, dir => {
    environment(dir)
    return [verify, partial]
  })
  assert.equal(lstatSync(join(workspace, 'observations.json'), { throwIfNoEntry: false }), undefined)
  const raw = requests[1].messages.at(-1).content
  return { raw, receipt: JSON.parse(raw), independent: observePytest(client, files) }
}

export function runPytest ({ sample }) {
  const { inputs, hook } = examples()
  const items = (sample ? inputs.slice(0, 1) : inputs).flatMap(item => modes.map(mode => ({ item, mode })))
  return collect(items, async (t, { item, mode }) =>
    score(item, mode, await runFixture(t, item.name + '-' + mode, filesFor(item, hook, mode))))
}
