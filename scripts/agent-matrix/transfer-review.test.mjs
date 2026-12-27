import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { run, scenarios } from './grouped-results.mjs'
import { check, tasks } from './transfer-review.mjs'

const dir = new URL('../../docs/evals/', import.meta.url)
const release = JSON.parse(readFileSync(new URL('agent-reliability-2026-12-26/manifest.json', dir)))
const report = name => JSON.parse(readFileSync(new URL('agent-' + name + '-2026-12-27/results.json', dir)))
function verify (suite, versions) {
  const { model, sources, binaries, records } = report(suite)
  assert.equal(model, null)
  assert.deepEqual(Object.keys(records), versions)
  assert.ok(Object.keys(sources).length >= 4)
  for (const [key, expected] of Object.entries(sources)) {
    assert.match(key, /^[a-z0-9.-]+$/)
    assert.equal(createHash('sha256').update(readFileSync(new URL(key, import.meta.url))).digest('hex'), expected)
  }
  for (const key of versions) assert.equal(release.binaries[key.toUpperCase()], binaries[key])
  return records
}

test('grouped result evidence is tied to the same public API edits on both builds', () => {
  const data = verify('grouping', ['c94', 'c95'])
  assert.equal(scenarios.length, 13)
  assert.equal(scenarios.filter(r => r.issue).length, 5)
  for (const b of ['c94', 'c95']) assert.deepEqual(data[b], scenarios.map(r => ({
    id: r.id, saved: true, requests: 3, hint: b === 'c95' && r.issue
  })))
})

test('business rules, explicit exclusions, tuple variants and controls have separate outcomes', () => {
  const data = verify('transfer', ['c95', 'c96'])
  assert.equal(tasks.length, 16)
  assert.equal(tasks.filter(r => r.needed).length, 6)
  assert.deepEqual(data.c96, tasks.map(({ id, needed }) => ({ id, hint: needed, unrelated: false })))
  assert.deepEqual(data.c95, tasks.map(({ id }) => ({
    id, hint: ['past', 'forbidden', 'plain'].includes(id), unrelated: false
  })))
})

const cli = { skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN, timeout: 120000 }
test('the CLI distinguishes a default bucket from a deliberate empty or consistent result', cli, async () => {
  assert.deepEqual(await run(), report('grouping').records.c95)
})
test('a real CLI carries signed-value rules and equivalent tuple checks with no false positive on controls', cli, async () => {
  const data = report('transfer').records.c96
  for (const [i, t] of tasks.entries()) assert.deepEqual(await check(t), data[i])
})
