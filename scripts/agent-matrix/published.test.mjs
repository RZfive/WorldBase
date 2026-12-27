import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { file, publishedRows, tableRows } from './published.mjs'
import { summarize } from './summary.mjs'

test('the original comparison archive reproduces the full published cohort and the Pi comparison', () => {
  const rows = publishedRows()
  const table = tableRows(rows)
  const result = summarize(rows, { checkPi: true })
  assert.equal(result.ok, true)
  assert.equal(result.piDelta.samples, 26)
  assert.equal(result.piDelta.passed, 2)
  assert.equal(result.piDelta.tokensPercent.toFixed(2), '-6.82')
  const archive = readFileSync(new URL('../../benchmarks/archive/agent-matrix.md', import.meta.url), 'utf8')
  assert.ok(archive.includes(table))
  assert.ok(archive.includes(file))
})

test('a whole missing task or participant cannot silently change the published sample', () => {
  const rows = publishedRows()
  assert.throws(() => tableRows(rows.filter(r => r.task !== 'he-145')))
  assert.throws(() => tableRows(rows.filter(r => r.agent !== 'pi')))
  assert.throws(() => tableRows([rows[0], ...rows.slice(0, -1)]))
})
