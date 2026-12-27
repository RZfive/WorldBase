import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runCells } from './worksheet-text.mjs'
import { compare, audit, table } from './worksheet-text-report.mjs'

test('single-cell reads preserve separate values and formulas and reject a stale next page', () => {
  const { totals } = audit()
  assert.deepEqual(totals, [
    { controls: 2, long: 0, pages: 2, chars: 18, formulas: 10, blocked: 0 },
    { controls: 2, long: 8, pages: 25, chars: 217797, formulas: 7044, blocked: 8 },
  ])
  const readme = readFileSync(new URL('../../benchmarks/results/agent-worksheets.md', import.meta.url), 'utf8')
  assert.ok(readme.includes(table(totals)))
})

test('cell results bind the input, scalar counts, page count, version checks and normal controls', () => {
  const { rows: [a, b] } = audit()
  for (const mutate of [
    r => r.shift(), r => { r[1] = r[0] }, r => { r[2].name += '-changed' },
    r => { r[2].source = '0'.repeat(64) }, r => { r[3].source = null },
    r => { r[4].chars++ }, r => { r[5].pages = 0 }, r => { r[6].exact = 1 },
    r => { r[7].protected = false }, r => { r[8].pages = 1 }, r => { r[9].formula-- },
    r => { r[0].pages = 2 }, r => { r[2].content = 'private' },
  ]) {
    const other = structuredClone(b)
    mutate(other)
    assert.throws(() => compare(a, other))
  }
})

test('real XLSX reads preserve short values, combining marks and a long formula with a cached result', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN,
}, async () => {
  const actual = await runCells({ sample: true })
  assert.deepEqual(actual, audit().rows[1].filter(r => ['ordinary', 'unicode', 'combined'].includes(r.name)))
})
