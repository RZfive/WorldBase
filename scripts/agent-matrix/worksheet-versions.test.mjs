import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { runBooks } from './worksheet-versions.mjs'
import { compare, audit, table } from './worksheet-versions-report.mjs'

test('continuations reject changes to both previously read and unread cells', () => {
  const { totals } = audit()
  const common = { books: 8, pages: 20, cells: 40800, differences: 32, serialMatches: 32, formulas: 193, restarts: 16 }
  assert.deepEqual(totals, [{ ...common, versioned: 0, blocked: 0 }, { ...common, versioned: 8, blocked: 16 }])
  const readme = readFileSync(new URL('../../benchmarks/results/agent-worksheets.md', import.meta.url), 'utf8')
  assert.ok(readme.includes(table(totals)))
})

test('workbook records require the original inputs, both edits, matching references and valid page counts', () => {
  const { rows: [a, b] } = audit()
  for (const mutate of [
    r => r.shift(), r => { r[0] = r[1] }, r => { r[0].layout = false }, r => { r[1].source = '0'.repeat(64) },
    r => { r[1].pages = 1 }, r => { r[2].versioned = 1 }, r => { r[3].cells-- }, r => { r[4].formulas++ },
    r => { r[5].blocked = [true] }, r => { r[6].differences-- }, r => { r[6].serialMatches++ },
    r => { r[7].revisions[0] = 0 }, r => { r[2].newPath = 'not retained' },
  ]) {
    const other = structuredClone(b)
    mutate(other)
    assert.throws(() => compare(a, other))
  }
})

test('real CLI rejects both changes, re-reads both revisions and preserves layout options', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(join(data, 'ss.tar.gz')),
}, async () => {
  assert.deepEqual(await runBooks({ sample: true }), audit().rows[1].slice(0, 1))
})
