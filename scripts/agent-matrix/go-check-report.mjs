// Validate both complete offline runs without Go, the CLI or the archive.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-go-2026-12-26/', import.meta.url)
const read = path => readFileSync(new URL(path, dir))
const sha = value => createHash('sha256').update(value).digest('hex')
const sources = ['go-check.mjs', 'go_checks.py', 'compiled-cli.mjs', 'hard_code.py', 'public_cases.py',
  'humaneval.py', 'tasks.mjs', 'agents.mjs', 'relay.mjs']
const builds = ['c71', 'c72', 'c73']
const modules = ('alphametics beer-song book-store bottle-song bowling connect dnd-character dominoes ' +
  'error-handling food-chain forth hexadecimal kindergarten-garden matrix octal paasio palindrome-products ' +
  'pig-latin poker pov protein-translation react robot-simulator say scale-generator simple-linked-list ' +
  'sublist transpose tree-building trinary two-bucket variable-length-quantity word-search wordy zebra-puzzle').split(' ')
const oracle = ['name', 'mode', 'source', 'vet', 'expected', 'passed', 'failed', 'skipped', 'exit', 'built']

export function compareRuns (a, ...other) {
  assert.ok(other.length)
  const jobs = modules.flatMap(n => ['starter', 'reference'].map(m => [n, m]))
  return [a, ...other].map(rows => {
    assert.equal(rows.length, jobs.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), [...oracle, 'testPassed', 'accepted', 'reported', 'matched', 'over4096'])
      assert.deepEqual([r.name, r.mode], jobs[i])
      for (const field of oracle) assert.equal(a[i][field], r[field])
      assert.match(r.source, /^[a-z0-9_]+\.go$/)
      for (const key of ['passed', 'failed', 'skipped', 'reported']) assert.ok(Number.isSafeInteger(r[key]) && r[key] >= 0)
      for (const key of ['matched', 'accepted', 'over4096']) assert.equal(typeof r[key], 'boolean')
      assert.ok(!r.matched || (r.reported > 0 && r.expected !== null))
      assert.equal(r.testPassed, r.exit == null ? null : r.exit === 0)
      if (r.mode === 'reference') {
        assert.deepEqual([r.vet, r.exit, r.expected, r.failed, r.built], [0, 0, null, 0, r.name === 'bottle-song' ? 1 : 0])
        assert.ok(r.passed > 0)
      } else if (r.vet === 1) {
        assert.deepEqual([r.exit, r.expected, r.passed, r.failed, r.skipped, r.built], [null, null, 0, 0, 0, null])
      } else {
        assert.deepEqual([r.vet, r.exit, r.built], [0, 1, null])
        assert.ok(r.failed > 0 && Number.isSafeInteger(r.expected) && r.expected > 0)
      }
    }
    const n = f => rows.filter(f).length
    const sum = key => rows.reduce((s, r) => s + r[key], 0)
    return {
      records: rows.length, correct: n(r => r.accepted === (r.built === 0)),
      vet: n(r => r.vet === 1), vetWithSite: n(r => r.vet === 1 && r.reported),
      panics: n(r => r.expected !== null), located: n(r => r.matched),
      otherPanicSites: rows.reduce((s, r) => s + (r.expected === null ? 0 : r.reported - Number(r.matched)), 0),
      referenceTests: n(r => r.testPassed), accepted: n(r => r.accepted),
      testPassEvents: sum('passed'), testFailEvents: sum('failed'), skipped: sum('skipped'), over: n(r => r.over4096),
    }
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, JSON.parse(read('../agent-python-2026-12-26/manifest.json')).config.archive)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const f of sources) assert.equal(sha(readFileSync(new URL(f, import.meta.url))), manifest.sources[f], f)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], releases.binaries[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, totals: compareRuns(...rows) }
}

export function table (totals) {
  return [
    '| 版本 | 骨架崩溃行匹配 | 静态检查失败且有位置 | 参考实现单测通过 | 参考实现全流程通过 | 与独立结果一致 |',
    '|---|---:|---:|---:|---:|---:|',
    ...totals.map((r, i) => '| ' + builds[i].toUpperCase() + ' | ' + r.located + '/' + r.panics + ' | ' +
      r.vetWithSite + '/' + r.vet + ' | ' + r.referenceTests + '/35 | ' + r.accepted + '/35 | ' +
      r.correct + '/' + r.records + ' |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
