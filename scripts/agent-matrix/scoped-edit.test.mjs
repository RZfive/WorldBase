import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { archive } from './method-owners.mjs'
import { runEdits } from './scoped-edit.mjs'
import { audit, compare, table } from './scoped-edit-report.mjs'

test('after a line shift, both routes produce identical edits to one named method', () => {
  const { totals } = audit()
  assert.deepEqual(totals, [
    { exact: 308, controls: 308, large: 29 },
    { exact: 308, controls: 308, large: 29 },
    { exact: 308, controls: 0, large: 29 },
  ])
  const text = readFileSync(new URL('../../benchmarks/results/agent-search.md', import.meta.url), 'utf8')
  assert.ok(text.includes(table(totals)))
})

test('the three edit runs must share input, target, expected bytes and scope checks', () => {
  const { rows: [a, b, c], owners } = audit()
  for (const change of [
    r => r.pop(), r => { r[0] = r[1] }, r => { r[2].symbol += 'New' },
    r => { r[3].output = 'f'.repeat(64) }, r => { r[4].line++ }, r => { r[5].large = !r[5].large },
    r => { r[6].exact = false }, r => { r[7].rejected = 1 }, r => { r[8].mode = 'lines' },
    r => { r[9].source = 'not retained' },
  ]) {
    const copy = structuredClone(c)
    change(copy)
    assert.throws(() => compare(a, b, copy, owners))
  }
  assert.throws(() => compare(a, c, b, owners))
})

test('a live CLI edits the right method in a small and a large shifted file without relaxing anchors', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(archive),
}, async () => {
  const { rows: [, lines, direct] } = audit()
  for (const [scoped, expected] of [[false, lines], [true, direct]]) {
    assert.deepEqual(await runEdits({ scoped, sample: true }), [expected[0], expected[3]])
  }
})
