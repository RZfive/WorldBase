// Standard-library-only projects, no package marker or pytest plugin.
// Independent locations come from Python exception frames inside Seatbelt.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

export function cases (sample) {
  const child = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'unittest_checks.py'), data,
    ...(sample ? ['--sample'] : [])], { encoding: 'utf8', timeout: 120000, maxBuffer: 8000000 })
  assert.equal(child.status, 0, child.stderr.slice(-250))
  const items = JSON.parse(child.stdout)
  assert.equal(items.length, sample ? 2 : 62)
  return items
}

export function inspect (item, workspace, raw) {
  const { name, mode, count, events } = item
  const countOf = kind => events.filter(([flag]) => flag === kind).length
  const expected = new Set(events.filter(([flag, loc]) => flag === 'fail' && loc).map(([, [f, line]]) => f + ':' + line))
  const row = {
    name, mode, count, passed: countOf('pass'), failed: countOf('fail'), imports: countOf('import'),
    supported: false, accepted: null, summary: false, over4096: false,
    importLocated: false, externalSites: 0,
    expectedSites: expected.size, reportedSites: 0, matchedSites: 0
  }
  assert.equal(events.length, row.passed + row.failed + row.imports)
  let receipt
  try { receipt = JSON.parse(raw) } catch {
    assert.ok(raw.length >= 20000)
    return row
  }
  const test = receipt.outcomes[0]
  if (!test) {
    assert.equal(receipt.reason, 'no_supported_verification_profile')
    return row
  }
  assert.equal(test.program, 'python3')
  assert.deepEqual(test.args, ['-B', '-m', 'unittest', name.replaceAll('-', '_') + '_test'])
  assert.ok(!test.timedOut && !test.cancelled && test.exitCode === (row.failed || row.imports ? 1 : 0))
  row.supported = true
  row.accepted = test.passed
  assert.equal(receipt.passed, row.accepted)
  const seen = test.stderr.match(/^Ran (\d+) tests? in [0-9.]+s$/m)
  row.summary = Boolean(seen && Number(seen[1]) === count && !row.imports)
  row.over4096 = Buffer.byteLength(test.stderr) > 4096
  const positions = new Set(), other = new Set()
  for (const { file, line } of receipt.diagnostics) {
    if (!file || !line) continue
    const path = isAbsolute(file) ? relative(workspace, file) : file
    if (!Object.hasOwn(item.files, path)) {
      other.add(path + ':' + line)
    } else if (row.imports) {
      const site = events[0][1]
      if (site && path === site[0] && line === site[1]) row.importLocated = true
      else positions.add(path + ':' + line)
    } else positions.add(path + ':' + line)
  }
  row.externalSites = other.size
  row.reportedSites = positions.size
  row.matchedSites = [...positions].filter(p => expected.has(p)).length
  return row
}

async function one (t, item) {
  const task = { id: item.name, files: item.files, prompt: 'Run the project checks once. Do not change files.', pythonChecks: true }
  const { workspace, requests } = await replay(t, task, () => [
    ['coding_verify', {}], ['finish_task', { status: 'partial', task_summary: 'End of diagnostic observation.' }]
  ])
  for (const [path, text] of Object.entries(item.files)) assert.equal(readFileSync(join(workspace, path), 'utf8'), text)
  return inspect(item, workspace, requests[1].messages.at(-1).content)
}

export async function runSuites ({ sample, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const rows = []
  for (const item of cases(sample)) {
    const hooks = []
    try {
      const row = await one({ after: f => hooks.push(f) }, item)
      observe(row)
      rows.push(row)
    } finally { for (const f of hooks) f() }
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  await runSuites({ sample: process.argv.includes('--sample'), observe: row => console.log(JSON.stringify(row)) })
}
