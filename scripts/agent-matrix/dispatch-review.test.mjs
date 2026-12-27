import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { inputs, checkInput } from './dispatch-review.mjs'

const dir = new URL('../../docs/evals/', import.meta.url)
const release = JSON.parse(readFileSync(new URL('agent-reliability-2026-12-26/manifest.json', dir)))
const ledger = JSON.parse(readFileSync(new URL('agent-dispatch-2026-12-27/results.json', dir)))
test('dispatch review records the same interrupted write sequence for positives and controls', () => {
  assert.equal(ledger.model, null)
  assert.deepEqual(Object.keys(ledger.rows), ['c92', 'c93'])
  assert.equal(new Set(inputs.map(r => r.id)).size, 18)
  assert.equal(inputs.filter(q => q.digit).length, 5)
  assert.equal(inputs.filter(q => q.queue).length, 4)
  for (const name of ['dispatch-review.mjs', 'agents.mjs', 'relay.mjs', 'offline-cli.mjs', 'project-tools.mjs', 'python-project-tools.mjs']) {
    assert.equal(ledger.sources[name], createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex'))
  }
  for (const [build, rows] of Object.entries(ledger.rows)) {
    assert.equal(ledger.binaries[build], release.binaries[build.toUpperCase()])
    assert.deepEqual(rows, inputs.map(({ id, digit, queue }) => ({
      id, digit: build === 'c93' ? digit : ['spacing', 'spaced-sign'].includes(id),
      queue: build === 'c93' && queue, done: true, requests: 4
    })))
  }
})
test('the CLI carries both reviews through a length retry without reporting unrelated dispatch conditions', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN, timeout: 90000
}, async () => {
  for (const [i, fixture] of inputs.entries()) assert.deepEqual(await checkInput(fixture), ledger.rows.c93[i])
})
