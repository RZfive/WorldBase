import assert from 'node:assert/strict'
import test from 'node:test'
import { latest, progression, counts } from './overview.mjs'

test('use the newest published complete cohort, never a single task or lexicographic order', () => {
  const run = /^paired-(c\d+)\.jsonl$/
  assert.equal(latest(['paired-c9.jsonl', 'paired-c11.jsonl', 'paired-c10.jsonl', 'c12.jsonl', 'pre-c21.json'], run), 'c11')
  assert.throws(() => latest(['partial-c19.jsonl'], run))
  assert.throws(() => latest(['paired-c012.jsonl'], run))
})

test('a late fix counts once, and all earlier submissions and failed tasks remain charged', () => {
  const pass = { status: 'ok', grade: 'pass', input: 10, cached: 8, output: 5, requests: 1 }
  const fail = { ...pass, grade: 'tests' }
  const task = (...attempts) => ({ attempts, agent: 'worldbase', domain: 'coding' })
  const rows = [task(pass), task(fail, fail, fail, pass), task(fail, fail, pass),
    task({ ...pass, status: 'timeout' }), task(fail, pass), task(fail, fail, fail, fail)]
  const t = counts(rows, 'worldbase')
  assert.deepEqual(t.byAttempt, [1, 2, 3, 4])
  assert.equal(t.size, 6)
  assert.equal(t.revised, 4)
  assert.equal(t.recovered, 3)
  assert.equal(t.repairs, 9)
  assert.equal(t.extraTokens, 135)
  assert.equal(t.tokens, 225)
  assert.equal(t.hitRate, 0.8)
  assert.throws(() => progression([task(pass, fail)]))
  assert.throws(() => progression([task(fail, fail, fail, fail, fail)]))
  const partial = counts([...rows, task({ ...pass, input: null, failure: 'transport' })], 'worldbase')
  assert.equal(partial.tokens, null)
  assert.equal(partial.hitRate, null)
  assert.deepEqual(partial.byAttempt, t.byAttempt)
  assert.equal(partial.size, 7)
})
