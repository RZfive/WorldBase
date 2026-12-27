import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { compare, audit, table } from './office-versions-report.mjs'
import { runVersions } from './office-versions.mjs'
import { data } from './tasks.mjs'

test('the eight long sequences retain their pinned paragraph streams across a repack and two edits', () => {
  const { totals } = audit()
  const common = { files: 8, paragraphs: 2952, pages: 20, stable: 8, resumed: 16 }
  assert.deepEqual(totals, [{ ...common, blocked: 0 }, { ...common, blocked: 16 }])
  const doc = readFileSync(new URL('../../benchmarks/results/agent-paragraphs.md', import.meta.url), 'utf8')
  assert.ok(doc.includes(table(totals)))
})

test('the revision audit rejects a changed source and mismatched or incomplete checks', () => {
  const { rows: [a, b] } = audit()
  for (const alter of [
    rows => rows.pop(),
    rows => { rows[1].source = '0'.repeat(64) },
    rows => { rows[3].pages = 0 },
    rows => { rows[0].blocked = [true] },
    rows => { rows[2].resumed = ['yes', true] },
    rows => { rows[0].filename = 'unexpected' },
  ]) {
    const other = structuredClone(b)
    alter(other)
    assert.throws(() => compare(a, other))
  }
})

test('real CLI detects stale pages and re-reads a large paragraph in both document formats', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
    !existsSync(join(data, 'office-python', 'docx')),
}, async () => {
  const rows = await runVersions({ sample: true })
  assert.deepEqual(rows, audit().rows[1].filter(row => row.name.startsWith('wide.')))
})
