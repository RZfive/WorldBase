// The reference is an external published result, never a population percentile.
// https://x-arc.ai/research/grove/benchmark/grove-longmemeval-xarc.pdf?v=20261022
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const path = process.argv[2] || new URL('../docs/evals/memory-2027-01/supported.json', import.meta.url)
const report = JSON.parse(readFileSync(path, 'utf8'))
const { answerable } = report
assert.equal(report.dataset, 'LongMemEval-S cleaned')
assert.equal(report.questions, 500)
assert.equal(report.abstentions.n, 30)
assert.equal(answerable.n, 470)
assert.ok(report.dates && report.protocol?.endsWith('10 distinct sessions'), 'requires dated distinct session ranks')
const gaps = {}
for (const [key, target] of Object.entries({ hit5: 467, all5: 452, hit10: 469 })) {
  const value = answerable[key].after
  assert.ok(Number.isFinite(value) && value >= 0 && value <= 1)
  const score = Math.round(value * answerable.n)
  assert.ok(Math.abs(value - score / answerable.n) < 1e-6)
  const gap = Math.max(0, target - score)
  gaps[key] = { score, target, gap }
  if (gap > 0) process.exitCode = 1
}
console.log(JSON.stringify({ reference: 'Grove, 470 questions, session retrieval, 2026-10-22', protocol: report.protocol, dates: report.dates, gaps }, null, 2))
