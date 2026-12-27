import assert from 'node:assert/strict'
import test from 'node:test'
import { inspect, modes, runJava } from './gradle-check.mjs'

test('a Gradle status does not replace JUnit observations, including missing receipts', () => {
  const summary = { tests: 3, skipped: 1, failures: 1, errors: 0 }
  const receipt = { passed: true, diagnostics: [], outcomes: [
    { kind: 'typecheck', program: 'gradle', exitCode: 0 },
    { kind: 'test', program: 'gradle', exitCode: 0, stdout: '> Task :test\nBUILD SUCCESSFUL in 1s\n' },
    { kind: 'build', program: 'gradle', exitCode: 0 },
  ] }
  const row = () => inspect('demo', 'lenient', { text: JSON.stringify(receipt), summary })
  assert.deepEqual(row(), {
    name: 'demo', mode: 'lenient', ...summary, codes: [0, 0, 0], task: 'ran',
    accepted: true, diagnostic: false, size: 'bounded',
  })
  const clipped = inspect('demo', 'lenient', { text: '{'.repeat(30001), summary })
  assert.ok(clipped.accepted === null && clipped.size === 'oversized' && clipped.failures === 1)
  receipt.outcomes[1].timedOut = true
  assert.throws(row)
  receipt.outcomes[1].timedOut = false
  receipt.outcomes[0].program = 'mvn'
  assert.throws(row)
})

test('a real Gradle project distinguishes failed, absent, disabled and ignored tests from passes', {
  skip: process.platform !== 'darwin' || process.env.WORLDBASE_BENCH_GRADLE !== '1',
}, async () => {
  const rows = await runJava({ only: 'book-store' })
  assert.deepEqual(rows.map(r => r.mode), modes)
  assert.deepEqual(rows.map(r => r.accepted), [false, true, false, false, false, true])
  assert.deepEqual(rows.map(r => r.diagnostic), [false, false, true, true, true, false])
  assert.deepEqual(rows.map(r => r.tests - r.skipped), [1, 1, 0, 0, 1, 18])
  assert.deepEqual(rows.map(r => r.failures + r.errors), [1, 0, 0, 0, 1, 0])
  assert.deepEqual(rows.map(r => r.codes), [[0, 1], [0, 0, 0], [0, 0], [0, 0], [0, 0], [0, 0, 0]])
  assert.ok(rows.every(r => r.size === 'bounded'))
})
