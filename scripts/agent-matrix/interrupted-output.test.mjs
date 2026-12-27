import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { scenarios, simulate } from './interrupted-output.mjs'

const dir = new URL('../../docs/evals/', import.meta.url)
const release = JSON.parse(readFileSync(new URL('agent-reliability-2026-12-26/manifest.json', dir)))
const data = JSON.parse(readFileSync(new URL('agent-interrupt-2026-12-27/results.json', dir)))
const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN

test('interruption records distinguish output length, filters and non-retryable reasons', () => {
  assert.equal(data.model, null)
  assert.deepEqual(Object.keys(data.sources), ['interrupted-output.mjs', 'agents.mjs'])
  for (const [name, hash] of Object.entries(data.sources)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex'), hash)
  }
  for (const build of ['c88', 'c89']) {
    assert.equal(data.binaries[build], release.binaries[build.toUpperCase()])
    const rows = data.rows[build]
    assert.equal(rows.length, 12)
    rows.forEach((r, i) => {
      const [protocol, reason, interruptions, model = 'deepseek-v4.1-flash-1214'] = scenarios[i]
      const done = i === 10 || (build === 'c89' && i < 2)
      const requests = done ? 3 + interruptions : (build === 'c89' && i === 2 ? 4 : 2)
      assert.deepEqual(r, { protocol, reason, interruptions, model, requests, done })
    })
  }
})

test('the CLI discards every incomplete edit and recovers from two explicit output limits', { skip }, async () => {
  for (const i of [0, 1, 2, 10]) assert.deepEqual(await simulate(scenarios[i]), data.rows.c89[i])
})

test('no further action follows a blocked stream or unspecified interruption', { skip }, async () => {
  for (const i of [3, 4, 5, 6, 7, 8, 9, 11]) assert.deepEqual(await simulate(scenarios[i]), data.rows.c89[i])
})
