import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { audit, compare, table } from './compiled-finish-report.mjs'
import { longRuns } from './compiled-finish.mjs'

test('the completion gate uses the single passing test at every position in a long project log', () => {
  const { totals } = audit()
  assert.deepEqual(totals, [
    { passed: 6, visible: 4, done: 4, refused: 2, bounded: 8 },
    { passed: 6, visible: 6, done: 6, refused: 2, bounded: 8 },
  ])
  const doc = readFileSync(new URL('../../benchmarks/datasets/agent-compiled.md', import.meta.url), 'utf8')
  assert.ok(doc.includes(table(totals)))
})

test('long-log checks fail on missing, altered or mislabeled conditions', () => {
  const { rows: [a, b] } = audit()
  for (const mutate of [
    r => r.pop(), r => { r[1].mode = 'first' }, r => { r[2].calls++ },
    r => { r[3].seen = true }, r => { r[5].bounded = false }, r => { r[7].test = true },
    r => { r[4].done = 'false' }, r => { r[0].extra = true },
  ]) {
    const altered = structuredClone(b)
    mutate(altered)
    assert.throws(() => compare(a, altered))
  }
})

test('actual verified edits retain the middle Go and Rust pass in the model-visible receipt', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
    !['go', 'cargo'].every(c => process.env.PATH.split(':').some(dir => existsSync(join(dir, c)))),
}, async () => {
  const middle = audit().rows[1].filter(r => r.mode === 'middle')
  assert.deepEqual(await longRuns({ sample: true }), middle)
})
