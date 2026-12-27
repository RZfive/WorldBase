// Reproduce the project-level comparison using only counts and source digests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-unittest-2026-12-26/', import.meta.url)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = f => readFileSync(new URL(f, dir))
export const sources = [
  'unittest-check.mjs', 'unittest_checks.py', 'hard_code.py', 'public_cases.py', 'humaneval.py',
  'python-project-tools.mjs', 'offline-cli.mjs', 'project-tools.mjs', 'tasks.mjs', 'agents.mjs', 'relay.mjs'
]
const common = {
  'book-store': 20, bowling: 31, connect: 10, dominoes: 13, forth: 54, 'go-counting': 11,
  react: 14, 'sgf-parsing': 23, 'dot-dsl': 12, poker: 37, 'rest-api': 9, 'scale-generator': 17, 'two-bucket': 9, zipper: 14
}
const added = {
  'beer-song': 8, 'bottle-song': 7, 'food-chain': 10, 'grade-school': 20, hangman: 7, 'list-ops': 24,
  'phone-number': 21, 'pig-latin': 22, pov: 15, proverb: 8, 'robot-name': 4, 'simple-linked-list': 20,
  transpose: 12, 'tree-building': 13, 'variable-length-quantity': 26, wordy: 25, 'zebra-puzzle': 2
}
const jobs = Object.entries({ ...common, ...added }).flatMap(([name, count]) =>
  ['starter', 'reference'].map(mode => ({ name, count, mode })))
const builds = ['c69', 'c70']
const fixed = ['name', 'mode', 'count', 'passed', 'failed', 'imports', 'expectedSites']

function totals (rows) {
  const n = f => rows.filter(f).length
  const sum = k => rows.reduce((s, r) => s + r[k], 0)
  return {
    records: rows.length, correct: n(r => r.accepted === (r.mode === 'reference')),
    unsupported: n(r => !r.supported), evidence: rows.length - sum('imports'), summary: n(r => r.summary),
    expectedSites: sum('expectedSites'), matchedSites: sum('matchedSites'), extra: sum('reportedSites') - sum('matchedSites'),
    external: sum('externalSites'), imports: n(r => r.importLocated), over: n(r => r.over4096)
  }
}

export function compareRuns (a, b) {
  for (const rows of [a, b]) {
    assert.equal(rows.length, jobs.length)
    for (const [i, row] of rows.entries()) {
      const { name, mode, count } = jobs[i]
      assert.deepEqual(Object.keys(row), [
        'name', 'mode', 'count', 'passed', 'failed', 'imports', 'supported', 'accepted', 'summary', 'over4096',
        'importLocated', 'externalSites', 'expectedSites', 'reportedSites', 'matchedSites'
      ])
      assert.deepEqual([row.name, row.mode, row.count], [name, mode, count])
      for (const k of ['passed', 'failed', 'imports', 'externalSites', 'expectedSites', 'reportedSites', 'matchedSites']) {
        assert.ok(Number.isSafeInteger(row[k]) && row[k] >= 0)
      }
      for (const k of ['supported', 'summary', 'over4096', 'importLocated']) assert.equal(typeof row[k], 'boolean')
      assert.ok(row.supported ? typeof row.accepted === 'boolean' : row.accepted === null)
      assert.equal(row.imports, name === 'go-counting' && mode === 'starter' ? 1 : 0)
      assert.equal(row.passed + row.failed, row.imports ? 0 : count)
      if (mode === 'reference') assert.equal(row.passed, count)
      else assert.ok(row.imports || row.failed)
      assert.ok(!row.summary || row.supported && !row.imports)
      assert.ok(!row.importLocated || row.supported && row.imports)
      assert.ok(row.matchedSites <= row.expectedSites && row.matchedSites <= row.reportedSites && row.expectedSites <= row.failed)
      for (const k of fixed) assert.equal(row[k], a[i][k], k)
    }
  }
  return [a, b].map(rows => ({
    all: totals(rows), common: totals(rows.filter(r => Object.hasOwn(common, r.name))),
    additional: totals(rows.filter(r => Object.hasOwn(added, r.name)))
  }))
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const corpus = JSON.parse(read('../agent-python-2026-12-26/manifest.json'))
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, corpus.config.archive)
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
    '| 版本 | 通过或失败判对 | 保留运行数的摘要 | 14 个已用项目的定位 | 17 个新增项目的定位 | 全部定位 | 标准错误超过 4 KiB |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...totals.map(({ all: r, common: p, additional: q }, i) =>
      '| ' + builds[i].toUpperCase() + ' | ' + r.correct + '/' + r.records + ' | ' + r.summary + '/' + r.evidence +
      ' | ' + p.matchedSites + '/' + p.expectedSites + ' | ' + q.matchedSites + '/' + q.expectedSites +
      ' | ' + r.matchedSites + '/' + r.expectedSites + ' | ' + r.over + '/' + r.records + ' |')
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
