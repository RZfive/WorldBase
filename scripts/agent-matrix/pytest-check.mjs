import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const lib = join(data, 'maintenance/pytest-packages')
const partial = ['finish_task', { status: 'partial', task_summary: 'End of diagnostic observation.' }]

export function checkPackages () {
  const result = spawnSync('/usr/bin/python3', ['-B', '-c',
    'from maintenance import packages_digest\nfrom pathlib import Path\nimport sys\nprint(packages_digest(Path(sys.argv[1])))', lib],
  { cwd: import.meta.dirname, encoding: 'utf8' })
  const lock = JSON.parse(readFileSync(new URL('pytest.lock.json', import.meta.url)))
  assert.equal(result.status, 0)
  assert.equal(result.stdout.trim(), lock.dependencies)
}

export function environment (workspace) {
  const home = join(workspace, '../home')
  // Use the same local wheels as the repository tests. Never import them
  // into the calling process or load ambient pytest plugins.
  cpSync(lib, join(home, 'lib'), { recursive: true,
    filter: path => !path.split('/').some(s => s === '__pycache__' || s === 'bin') })
  const bin = join(workspace, '.venv/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'pytest'), '#!/bin/sh\nexport PYTHONPATH="$HOME/lib" PYTEST_DISABLE_PLUGIN_AUTOLOAD=1\nexec python3 -B -m pytest "$@"\n', { mode: 0o700 })
  writeFileSync(join(bin, 'python'), '#!/bin/sh\nexec python3 -B "$@"\n', { mode: 0o700 })
}

export async function runFixture (context, id, files) {
  const { requests, workspace } = await replay(context, { id, files, pythonChecks: true,
    prompt: 'Run the standard project checks once. Do not change the project.' }, dir => {
    environment(dir)
    return [['coding_verify', {}], partial]
  })
  for (const [file, text] of Object.entries(files)) assert.equal(readFileSync(join(workspace, file), 'utf8'), text)
  const raw = requests[1].messages.at(-1).content
  const independent = JSON.parse(readFileSync(join(workspace, 'observations.json')))
  let receipt
  try { receipt = JSON.parse(raw) } catch {
    // Long test reports must stay in the denominator even when the model
    // received a clipped JSON string instead of a readable test report.
    assert.ok(raw.length >= 20000, 'unexpected tool output for ' + id)
    return { independent, raw, receipt: null }
  }
  return { receipt, independent, raw }
}

export const modes = ['starter', 'reference', 'collected', 'skipped', 'mixed', 'expected']
export const config = mode => '[pytest]\naddopts = -p no:cacheprovider ' +
  ({ collected: '--collect-only', mixed: '--color=yes', expected: '--tb=short' }[mode] || '') + '\n'

export function examples () {
  checkPackages()
  const reference = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'pytest_checks.py'), data],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 4000000 })
  assert.equal(reference.status, 0)
  const value = JSON.parse(reference.stdout)
  assert.equal(value.inputs.length, 14)
  return value
}

export function filesFor (item, hook, mode) {
  assert.ok(modes.includes(mode))
  return {
    [item.tests]: item.spec,
    [item.file]: mode === 'starter' ? item.starter : item.reference,
    'pytest.ini': config(mode),
    'conftest.py': 'MODE=' + JSON.stringify(mode) + '\n' + hook
  }
}

export function score (item, mode, { receipt, independent }) {
  const { version, collected, checks, exit, collection_errors: errors } = independent
  assert.equal(version, '7.2.2')
  if (errors) {
    assert.equal(errors, 1)
    assert.equal(mode, 'starter')
    assert.equal(collected, 0)
    assert.equal(exit, 2)
  } else assert.equal(collected, item.count, item.name)
  assert.equal(checks.length, mode === 'collected' ? 0 : collected)
  const count = flag => checks.filter(([kind]) => kind === flag).length
  const passed = count('passed'), failed = count('failed'), skipped = count('skipped'), expected = count('expected')
  assert.equal(passed + failed + skipped + expected, checks.length)
  assert.equal(exit, errors ? 2 : failed ? 1 : 0)
  if (mode === 'expected') assert.equal(expected, collected)
  if (mode === 'reference') assert.equal(passed, collected)
  if (mode === 'mixed') assert.equal(passed, collected - 1)
  if (mode === 'skipped') assert.equal(skipped, collected)
  if (mode === 'collected') assert.equal(passed, 0)
  const locations = new Set(checks.filter(([status, p]) => status === 'failed' && p)
    .map(([, [file, line]]) => file + ':' + line))
  const reported = new Set()
  let accepted = null, missing = false
  if (receipt) {
    const test = receipt.outcomes[0]
    assert.equal(test.program, '.venv/bin/pytest')
    assert.equal(test.kind, 'test')
    assert.equal(test.exitCode, exit)
    assert.ok(!test.timedOut && !test.cancelled)
    assert.equal(test.passed, receipt.passed)
    if (receipt.passed) assert.ok(receipt.outcomes[1].kind === 'build' && receipt.outcomes[1].passed)
    accepted = test.passed
    missing = receipt.diagnostics.some(d => d.code === 'pytest_no_coverage')
    for (const d of receipt.diagnostics) if (d.file && d.line) reported.add(d.file + ':' + d.line)
  }
  return {
    name: item.name, mode, collected, errors, passed, failed, skipped, expected, exit, accepted, missing,
    expectedSites: locations.size, reportedSites: reported.size,
    matchedSites: [...reported].filter(s => locations.has(s)).length
  }
}

export async function runPytest ({ sample, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const { inputs, hook } = examples()
  const results = []
  for (const item of sample ? inputs.slice(0, 1) : inputs) {
    for (const mode of modes) {
      const cleanup = []
      try {
        const input = filesFor(item, hook, mode)
        const actual = await runFixture({ after: f => cleanup.push(f) }, item.name + '-' + mode, input)
        const row = score(item, mode, actual)
        observe(row)
        results.push(row)
      } finally { for (const f of cleanup) f() }
    }
  }
  return results
}

if (process.argv[1] === import.meta.filename) {
  await runPytest({ sample: process.argv.includes('--sample'), observe: row => console.log(JSON.stringify(row)) })
}
