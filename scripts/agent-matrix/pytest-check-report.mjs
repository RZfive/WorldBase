// Score CLI verification, not model-generated solutions. No model is used.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-pytest-check-2026-12-26/', import.meta.url)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = f => readFileSync(new URL(f, dir))
export const sources = [
  'pytest-check.mjs', 'pytest_checks.py', 'python_projects.py', 'hard_code.py', 'hard_projects.py',
  'public_cases.py', 'humaneval.py', 'python-project-tools.mjs', 'offline-cli.mjs', 'project-tools.mjs',
  'tasks.mjs', 'agents.mjs', 'relay.mjs', 'maintenance.py', 'maintenance_sandbox.py', 'maintenance.lock.json',
  'pytest.lock.json', 'pytest.requirements.txt'
]
const counts = {
  'book-store': 20, bowling: 31, connect: 10, dominoes: 13, forth: 54, 'go-counting': 11,
  react: 14, 'sgf-parsing': 23, 'dot-dsl': 12, poker: 37, 'rest-api': 9, 'scale-generator': 17, 'two-bucket': 9, zipper: 14
}
const modes = ['starter', 'reference', 'collected', 'skipped', 'mixed', 'expected']
const jobs = Object.entries(counts).flatMap(([name, n]) => modes.map(mode => ({ name, n, mode })))
const builds = ['c68', 'c69']
const fixed = ['name', 'mode', 'collected', 'errors', 'passed', 'failed', 'skipped', 'expected', 'exit', 'expectedSites']
const shouldPass = row => ['reference', 'mixed'].includes(row.mode)
const inactive = row => !shouldPass(row) && row.mode !== 'starter'

function inspect (rows) {
  assert.equal(rows.length, jobs.length)
  const count = predicate => rows.filter(predicate).length
  const sum = k => rows.reduce((n, r) => n + r[k], 0)
  for (const [i, r] of rows.entries()) {
    const { name, n, mode } = jobs[i]
    assert.deepEqual(Object.keys(r), [
      'name', 'mode', 'collected', 'errors', 'passed', 'failed', 'skipped', 'expected', 'exit',
      'accepted', 'missing', 'expectedSites', 'reportedSites', 'matchedSites'
    ])
    assert.deepEqual([r.name, r.mode], [name, mode])
    for (const field of [...fixed.slice(2), 'matchedSites', 'reportedSites']) {
      assert.ok(Number.isSafeInteger(r[field]) && r[field] >= 0)
    }
    assert.ok([null, true, false].includes(r.accepted))
    assert.equal(typeof r.missing, 'boolean')
    assert.ok(!r.missing || (r.accepted === false && r.exit === 0))
    assert.ok(r.matchedSites <= r.expectedSites && r.matchedSites <= r.reportedSites && r.expectedSites <= r.failed)
    assert.equal(r.errors, mode === 'starter' && name === 'go-counting' ? 1 : 0)
    assert.equal(r.exit, r.errors ? 2 : r.failed ? 1 : 0)
    assert.equal(r.collected, r.errors ? 0 : n)
    assert.equal(r.passed + r.failed + r.skipped + r.expected, mode === 'collected' ? 0 : r.collected)
    assert.equal(r.skipped, mode === 'skipped' ? n : mode === 'mixed' ? 1 : 0)
    assert.equal(r.expected, mode === 'expected' ? n : 0)
    if (mode === 'starter') assert.ok(r.errors || r.failed)
    else assert.equal(r.failed, 0)
  }
  return {
    records: rows.length, correct: count(r => r.accepted === shouldPass(r)),
    incomplete: count(r => r.accepted === null),
    falsePass: count(r => inactive(r) && r.accepted),
    flagged: count(r => inactive(r) && r.missing),
    valid: count(r => shouldPass(r) && r.accepted),
    starters: count(r => r.mode === 'starter' && r.accepted === false),
    expectedSites: sum('expectedSites'), matchedSites: sum('matchedSites'), extra: sum('reportedSites') - sum('matchedSites')
  }
}

export function compareRuns (a, b) {
  const totals = [inspect(a), inspect(b)]
  for (const [i, row] of a.entries()) {
    for (const k of fixed) assert.equal(row[k], b[i][k], k)
  }
  return totals
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const corpus = JSON.parse(read('../agent-python-2026-12-26/manifest.json'))
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  const packages = JSON.parse(readFileSync(new URL('pytest.lock.json', import.meta.url)))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, corpus.config.archive)
  assert.equal(manifest.dependencies, packages.dependencies)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const f of sources) assert.equal(hash(readFileSync(new URL(f, import.meta.url))), manifest.sources[f], f)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], releases.binaries[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(hash(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, totals: compareRuns(...rows) }
}

export function table (totals) {
  return [
    '| 版本 | 拦住起始代码 | 接受有效结果 | 无普通通过却判成功 | 结果判对 | 匹配的失败位置 | 多报位置 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...totals.map((r, i) => '| ' + builds[i].toUpperCase() + ' | ' + r.starters + '/14 | ' + r.valid +
      '/28 | ' + r.falsePass + '/42 | ' + r.correct + '/' + r.records + ' | ' +
      r.matchedSites + '/' + r.expectedSites + ' | ' + r.extra + ' |')
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
