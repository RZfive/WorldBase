import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { audit, compare, table } from './method-owners-report.mjs'
import { archive, runOwners } from './method-owners.mjs'

test('the CPython comparison keeps partial comment boundaries separate from exact matches', () => {
  const { totals } = audit()
  const base = { targets: 1029, visible: 315, ambiguous: 308, exact: 1025, miss: 0, range: 4, short: 0, content: 0 }
  assert.deepEqual(totals, [
    { ...base, hints: 0, known: 315, choices: 0, searchBytes: 318424, errorBytes: 29541 },
    { ...base, hints: 1029, known: 1029, choices: 1029, searchBytes: 391793, errorBytes: 59618 },
  ])
  const note = readFileSync(new URL('../../benchmarks/results/agent-search.md', import.meta.url), 'utf8')
  assert.ok(note.includes(table(totals)))
})

test('method accounting rejects a new input, duplicate owner, inflated count or hidden range mismatch', () => {
  const { rows: [a, b] } = audit()
  for (const move of [
    r => r.pop(), r => { r[1] = r[0] }, r => { r[3].sha256 = 'a'.repeat(64) },
    r => { r[4].method = 'changed' }, r => { r[5].targets-- }, r => { r[6].choices++ },
    r => { r[8].hints++ }, r => { r[9].known-- }, r => { r[10].ambiguous = false },
    r => { r[165].range = 0 }, r => { r[172].content = -1 }, r => { r[230].searchBytes = 0 },
    r => { r[305].source = 'unpublished' },
  ]) {
    const copy = structuredClone(b)
    move(copy)
    assert.throws(() => compare(a, copy))
  }
})

test('CPython headers, disambiguation and complete names reach the next CLI requests', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(archive),
}, async () => {
  const results = await runOwners({ sample: true })
  assert.deepEqual(results, audit().rows[1].slice(0, 2))
})
