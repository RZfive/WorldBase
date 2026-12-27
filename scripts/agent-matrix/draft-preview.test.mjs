import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { config } from './formulas.mjs'
import { inspectDrafts } from './draft-preview.mjs'

const dir = new URL('../../docs/evals/', import.meta.url)
const release = JSON.parse(readFileSync(new URL('agent-reliability-2026-12-26/manifest.json', dir)))
const ledger = JSON.parse(readFileSync(new URL('agent-preview-2026-12-27/results.json', dir)))
test('draft previews check the same formulas and bytes before comparing import behavior and recalculation', () => {
  assert.equal(ledger.model, null)
  assert.deepEqual(Object.keys(ledger.rows), ['c91', 'c92'])
  assert.equal(Object.keys(ledger.sources).length, 13)
  for (const [name, sha] of Object.entries(ledger.sources)) {
    assert.match(name, /^[a-z0-9._-]+$/)
    assert.equal(sha, createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex'))
  }
  const { ids, cells } = config()
  for (const [build, rows] of Object.entries(ledger.rows)) {
    assert.equal(ledger.binaries[build], release.binaries[build.toUpperCase()])
    assert.equal(rows.length, ids.length * 2)
    for (const [n, row] of rows.entries()) {
      const i = Math.floor(n / 2)
      const full = n % 2 === 1
      const duplicate = full && build === 'c91'
      const reference = ledger.rows.c91[i * 2].reference
      assert.match(reference, /^[0-9a-f]{64}$/)
      assert.deepEqual(row, { id: ids[i], mode: full ? 'full' : 'range', reference, cells: cells[i],
        intact: true, artifacts: duplicate ? 2 : 1, importedDraft: duplicate,
        ...(duplicate ? { grade: 'scope' } : { grade: 'pass', scores: Array(4).fill(cells[i]) }) })
    }
  }
})
test('the CLI keeps the original artifact when verifying a generated workbook as a whole or by range', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || process.env.WORLDBASE_BENCH_CALC !== '1',
  timeout: 120000
}, async () => {
  assert.deepEqual(await inspectDrafts(true), ledger.rows.c92.filter(r => r.id === '52532'))
})
