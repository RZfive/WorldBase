import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { revisions, reviewRevision } from './acceptance-guard.mjs'

const dir = new URL('../../docs/evals/', import.meta.url)
const release = JSON.parse(readFileSync(new URL('agent-reliability-2026-12-26/manifest.json', dir)))
const ledger = JSON.parse(readFileSync(new URL('agent-acceptance-2026-12-27/results.json', dir)))
test('input narrowing evidence compares the same edits and controls on both binaries', () => {
  assert.equal(ledger.model, null)
  assert.deepEqual(Object.keys(ledger.rows), ['c90', 'c91'])
  assert.equal(new Set(revisions.map(r => r.id)).size, 18)
  assert.equal(revisions.filter(r => r.sample !== undefined).length, 6)
  for (const name of ['acceptance-guard.mjs', 'agents.mjs', 'relay.mjs', 'offline-cli.mjs', 'project-tools.mjs', 'python-project-tools.mjs']) {
    assert.equal(ledger.sources[name], createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex'))
  }
  for (const [build, rows] of Object.entries(ledger.rows)) {
    assert.equal(ledger.binaries[build], release.binaries[build.toUpperCase()])
    assert.deepEqual(rows, revisions.map(({ id, sample }) => ({
      id, narrowing: sample !== undefined, detected: build === 'c91' && sample !== undefined, done: true, requests: 3
    })))
  }
})
test('only edited Python literals with a lost probe emit an advisory in the next CLI request', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN, timeout: 90000
}, async () => {
  for (const [i, fixture] of revisions.entries()) assert.deepEqual(await reviewRevision(fixture), ledger.rows.c91[i])
})
