// The two test variants share projects. Score them separately.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-rust-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const sources = ['rust-check.mjs', 'rust_checks.py', 'compiled-cli.mjs', 'hard_code.py', 'public_cases.py',
  'humaneval.py', 'tasks.mjs', 'agents.mjs', 'relay.mjs']
const projects = ('accumulate acronym alphametics book-store bowling dot-dsl fizzy forth grade-school luhn-from ' +
  'nucleotide-codons ocr-numbers parallel-letter-frequency pig-latin poker react robot-name say scale-generator ' +
  'two-bucket variable-length-quantity word-count wordy').split(' ')
const variants = ['original', 'expanded']
const builds = ['c73', 'c74']
const facts = ['name', 'mode', 'variant', 'codes', 'passed', 'failed', 'ignored', 'positions']

function summary (rows) {
  const n = predicate => rows.filter(predicate).length
  const sum = fn => rows.reduce((s, r) => s + fn(r), 0)
  return {
    records: rows.length, readable: n(r => r.readable),
    correct: n(r => r.accepted === r.codes.every(c => c === 0)),
    projectsWithSites: n(r => r.positions.length > 0),
    expected: sum(r => r.positions.length), reported: sum(r => r.reported), matched: sum(r => r.matched),
    over: n(r => r.over), accepted: n(r => r.accepted), passed: sum(r => r.passed), failed: sum(r => r.failed),
    ignored: sum(r => r.ignored),
  }
}

export function compareRuns (a, b) {
  const jobs = projects.flatMap(name => variants.flatMap(v => ['starter', 'reference'].map(m => [name, m, v])))
  return [a, b].map(rows => {
    assert.equal(rows.length, jobs.length)
    for (const [i, row] of rows.entries()) {
      assert.deepEqual(Object.keys(row), [...facts, 'readable', 'accepted', 'reported', 'matched', 'over'])
      assert.deepEqual([row.name, row.mode, row.variant], jobs[i])
      for (const k of facts) assert.deepEqual(row[k], a[i][k])
      assert.ok(Array.isArray(row.codes) && row.codes.length >= 1 && row.codes.length <= 4)
      assert.ok(row.codes.slice(0, -1).every(c => c === 0))
      assert.ok(row.codes.at(-1) === 101 || (row.codes.length === 4 && row.codes[3] === 0))
      for (const k of ['passed', 'failed', 'ignored', 'reported', 'matched']) assert.ok(Number.isSafeInteger(row[k]) && row[k] >= 0)
      assert.ok(typeof row.readable === 'boolean' && typeof row.over === 'boolean')
      assert.ok(row.readable ? typeof row.accepted === 'boolean' : row.accepted === null)
      if (row.codes.length < 3) assert.equal(row.failed + row.passed + row.ignored, 0)
      if (row.variant === 'expanded') assert.equal(row.ignored, 0)
      assert.ok(Array.isArray(row.positions))
      assert.deepEqual(row.positions, [...new Set(row.positions)].sort())
      assert.ok(row.positions.every(p => /^[1-9]\d*:[1-9]\d*$/.test(p)))
      assert.ok(row.positions.length <= row.failed)
      assert.ok(row.matched <= row.reported && row.matched <= row.positions.length)
      if (row.mode === 'reference') assert.equal(row.positions.length, 0)
    }
    return Object.fromEntries(variants.map(v => [v, summary(rows.filter(r => r.variant === v))]))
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
    '| 版本 | 测试文件 | 有定位目标的骨架 | 正确文件、行与列 | 测试标准输出超过 4 KiB | 与独立结果一致 |',
    '|---|---|---:|---:|---:|---:|',
    ...totals.flatMap((run, i) => variants.map(v => {
      const r = run[v]
      return '| ' + builds[i].toUpperCase() + ' | ' + (v === 'original' ? '原样' : '展开') + ' | ' +
        r.projectsWithSites + '/23 | ' + r.matched + '/' + r.expected + ' | ' + r.over + '/' + r.records + ' | ' +
        r.correct + '/' + r.records + ' |'
    })),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
