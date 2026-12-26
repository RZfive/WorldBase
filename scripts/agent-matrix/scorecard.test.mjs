import assert from 'node:assert/strict'
import test from 'node:test'
import { compare, csv, normalize, pairs } from './scorecard.mjs'

const ok = { status: 'ok', grade: 'pass', requests: 2, elapsedMs: 10, input: 100, output: 10, cached: 65 }
const wrong = { ...ok, grade: 'tests', input: 300, cached: 285 }
const to = (agent, task, ...attempts) => ({ agent, task, attempts, domain: 'coding' })

test('paired outcomes distinguish disjoint failures, recovering a task and a shared miss', () => {
  const rows = [
    to('worldbase', 'one', ok), to('pi', 'one', wrong), to('worldbase', 'two', wrong), to('pi', 'two', ok),
    to('worldbase', 'three', wrong, ok), to('pi', 'three', ok), to('worldbase', 'four', wrong), to('pi', 'four', wrong)
  ]
  const g = normalize('challenge', 'c1', rows)
  const before = compare(g, 'pi', true)
  const after = compare(g, 'pi')
  assert.deepEqual(before.onlyOther, ['three', 'two'])
  assert.deepEqual(after.onlyOther, ['two'])
  assert.deepEqual(after.onlyWorldBase, ['one'])
  assert.deepEqual(after.both, ['three'])
  assert.deepEqual(after.neither, ['four'])
  assert.deepEqual(after.requests, [10, 8])
  assert.deepEqual(after.tokens, [3 * 310 + 2 * 110, 2 * 310 + 2 * 110])
  assert.equal(after.hits[0], (285 * 3 + 65 * 2) / 1100)
  assert.equal(before.tokens[0] + 110, after.tokens[0])
  assert.equal(csv([g]).trim().split('\n').length, 3)
  assert.match(pairs([g]), /1 → 2\/4/)
  assert.throws(() => compare(g, 'missing'))
  assert.throws(() => normalize('challenge', 'c1', rows.slice(1)))
  assert.throws(() => normalize('challenge', 'c1', rows.concat(rows)))
  assert.throws(() => normalize('challenge', 'c1', [...rows.slice(0, -1), to('pi', 'four', ok, wrong)]))
})

test('unmetered results cannot be converted to a free success or suppress the other side', () => {
  const late = { ...ok, budget: 106 }
  const missing = { ...ok, input: null, failure: 'transport', status: 'error' }
  const g = normalize('files', 'c3', [to('pi', 'a', missing), to('worldbase', 'a', late)])
  const row = compare(g, 'pi')
  assert.deepEqual(row.neither, ['a'])
  assert.deepEqual(row.tokens, [110, null])
  assert.deepEqual(row.hits, [0.65, null])
  assert.match(pairs([g]), /110 \/ —/)
})
