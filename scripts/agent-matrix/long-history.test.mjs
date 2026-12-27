import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { runHistory } from './long-history.mjs'

const dir = new URL('../../docs/evals/', import.meta.url)
const release = JSON.parse(readFileSync(new URL('agent-reliability-2026-12-26/manifest.json', dir)))
const ledger = JSON.parse(readFileSync(new URL('agent-history-2026-12-27/results.json', dir)))
test('long history captures message equality, original read results and extra summary requests independently', () => {
  assert.equal(ledger.model, null)
  for (const name of ['long-history.mjs', 'agents.mjs', 'relay.mjs']) {
    assert.equal(ledger.sources[name], createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex'))
  }
  for (const [build, rows] of Object.entries(ledger.rows)) {
    assert.equal(ledger.binaries[build], release.binaries[build.toUpperCase()])
    assert.deepEqual(rows.map(r => r.repeat), [0, 1000, 2000, 2800, 3300, 3800])
    for (const [i, r] of rows.entries()) {
      const full = i < 3 || build === 'c90'
      assert.equal(r.boundaries, 7)
      assert.equal(r.actions, 8)
      assert.equal(r.stable, full ? 7 : 5)
      assert.equal(r.summaries, full ? 0 : 2)
      assert.equal(r.readbacks, full ? 6 : i === 3 ? 4 : 5)
      assert.equal(r.prefixChars, r.repeat * 24 * (full ? 6 : i === 3 ? 0 : 1))
    }
  }
})
test('the CLI preserves the complete prefix through both a short and long edit', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN, timeout: 90000
}, async () => {
  for (const r of [ledger.rows.c90[0], ledger.rows.c90.at(-1)]) assert.deepEqual(await runHistory(r.repeat), r)
})
