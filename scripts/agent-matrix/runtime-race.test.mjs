import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { auditRuntime, summarizeRuntime } from './runtime-race.mjs'

function sample() {
  return JSON.parse(readFileSync(new URL('../../docs/evals/agent-runtime-2026-12-26/c71.json', import.meta.url))).runs[0]
}

test('the pinned launcher workload accounts for every command and inconsistent script read', () => {
  const { c70, c71 } = auditRuntime()
  assert.deepEqual(c70.total, {
    prepared: 50215, inconsistent: 3254, commands: 900, correct: 789,
    falseSuccess: 108, emptySuccess: 108, other: 3,
  })
  assert.deepEqual(c71.total, {
    prepared: 72000, inconsistent: 0, commands: 900, correct: 900,
    falseSuccess: 0, emptySuccess: 0, other: 0,
  })
  assert.deepEqual(c70.rounds.map(x => x.falseSuccess), [37, 37, 34])
})

test('a runtime stress run rejects duplicates, malformed content flags and missing readers', () => {
  for (const corrupt of [
    run => { run.readers[2] = run.readers[0] },
    run => { run.readers[0][3] = 42 },
    run => { run.builders[1] = run.builders[2] },
    run => { run.builders[1][2] = 6001 },
    run => run.readers.pop(),
  ]) {
    const run = sample()
    corrupt(run)
    assert.throws(() => summarizeRuntime(run))
  }
})

test('a zero exit with output, malformed output and extra stderr are distinct outcomes', () => {
  const run = sample()
  run.readers[0][2] = 0
  run.readers[1][5] = 0
  run.readers[2][4] = 1
  assert.deepEqual(summarizeRuntime(run), {
    prepared: 24000, inconsistent: 0, commands: 300, correct: 297,
    falseSuccess: 1, emptySuccess: 0, other: 2,
  })
})
