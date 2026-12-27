import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { audit, compare, table } from './unicode-report.mjs'
import { runUnicode, vectors } from './unicode-check.mjs'
import { data } from './tasks.mjs'

const lock = JSON.parse(readFileSync(new URL('unicode.lock.json', import.meta.url)))
const local = lock.every(x => existsSync(join(data, 'unicode16', basename(x.path))))

test('the published Unicode comparison separates runnable batches and four adverse conditions', () => {
  const { totals } = audit()
  const doc = readFileSync(new URL('../../benchmarks/datasets/agent-projects.md', import.meta.url), 'utf8')
  assert.ok(doc.includes(table(totals)))
  for (const [i, result] of totals.entries()) {
    const n = i ? 23 : 0
    assert.deepEqual(result.runtime, {
      count: 23, rows: 23396, done: n, accepted: n, correct: n, bounded: 23, summaries: 23,
    })
    for (const key of ['broken', 'skip', 'todo', 'oversize']) {
      assert.deepEqual(result[key], {
        count: 4, rows: 4431, done: 0, accepted: 0, correct: 4, bounded: 4, summaries: key === 'oversize' ? 0 : 4,
      })
    }
  }
})

test('the batch audit rejects a missing group, a changed input or a changed expectation', () => {
  const { rows: [a, b] } = audit()
  for (const change of [
    r => r.pop(), r => { r[4] = r[0] }, r => { r[9].start++ },
    r => { r[10].source = '0'.repeat(64) }, r => { r[1].failed-- },
    r => { r[2].skipped = 0 }, r => { r[3].todo = null }, r => { r[4].over = false },
    r => { r[0].accepted = false }, r => { r[37].done = 0 }, r => { r[8].path = 'extra' },
  ]) {
    const copy = structuredClone(b)
    change(copy)
    assert.throws(() => compare(a, copy))
  }
})

test('the pinned public files supply all vectors and each code point is decoded', { skip: !local }, () => {
  assert.deepEqual(lock.map(x => vectors(x).length), [1093, 19965, 1826, 512])
  assert.throws(() => vectors({ ...lock[0], sha256: '0'.repeat(64) }))
})

test('real CLI distinguishes the full grapheme run from errors, skips, todos and an oversized log', {
  skip: !local || process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
    process.version !== 'v22.18.0' || process.versions.icu !== '77.1',
}, async () => {
  const rows = await runUnicode({ sample: true })
  assert.deepEqual(rows, audit().rows[1].filter(r => r.name === 'grapheme'))
})
