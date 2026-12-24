// Compare paired LongMemEval-S or LoCoMo runs. Inputs contain only IDs and ranks,
// never transcripts, model requests, questions or answers.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const locomo = process.argv.includes('--locomo')
function read (path) {
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, locomo ? 1986 : 500, 'incomplete benchmark run')
  const indexed = new Map(rows.map(row => [row.id, row]))
  assert.equal(indexed.size, rows.length, 'duplicate question IDs')
  for (const row of rows) {
    assert.ok(Number.isInteger(row.returned) && row.returned >= 0 && Number.isInteger(row.gold))
    assert.ok((row.gold > 0 || (locomo && row.invalid)) && row.chunks > 0 && row.returned <= 10)
    assert.ok(row.ranks.length <= row.gold && row.ranks.every((r, i) => Number.isInteger(r) && r > (row.ranks[i - 1] || 0) && r <= row.returned))
  }
  return indexed
}

const [beforePath, afterPath] = process.argv.slice(2)
const before = read(beforePath)
const after = read(afterPath)
const pairs = [...before].map(([id, old]) => {
  const next = after.get(id)
  assert.ok(next && next.type === old.type && next.invalid === old.invalid && next.gold === old.gold && next.chunks === old.chunks, 'mismatched history for ' + id)
  return { id, type: old.type, old, next }
})
const isAbstention = row => locomo ? row.type === '5' : row.id.endsWith('_abs')
const abstentions = pairs.filter(isAbstention)
assert.equal(abstentions.length, locomo ? 446 : 30)
const answerable = pairs.filter(row => !isAbstention(row) && !row.old.invalid)
// Use the LongMemEval authors’ discount: ranks 1 and 2 have equal weight.
// https://github.com/xiaowu0162/LongMemEval/blob/main/src/retrieval/eval_utils.py
function ndcg (row, k) {
  const gain = rank => rank === 1 ? 1 : 1 / Math.log2(rank)
  const sum = ranks => ranks.reduce((s, r) => s + gain(r), 0)
  const ideal = Array.from({ length: Math.min(row.gold, k) }, (_, i) => i + 1)
  return sum(row.ranks.filter(r => r <= k)) / sum(ideal)
}
assert.equal(answerable.length, locomo ? 1527 : 470)
const metrics = {
  hit1: r => Number(r.ranks.includes(1)),
  hit5: r => Number(r.ranks.some(rank => rank <= 5)),
  recall5: r => r.ranks.filter(rank => rank <= 5).length / r.gold,
  all5: r => Number(r.ranks.filter(rank => rank <= 5).length === r.gold),
  hit10: r => Number(r.ranks.length > 0),
  all10: r => Number(r.ranks.length === r.gold),
  ...(!locomo && { ndcg5: r => ndcg(r, 5), ndcg10: r => ndcg(r, 10) }),
  mrr10: r => r.ranks.length ? 1 / r.ranks[0] : 0
}
function describe (rows) {
  const report = { n: rows.length }
  for (const [name, score] of Object.entries(metrics)) {
    const mean = key => rows.reduce((sum, row) => sum + score(row[key]), 0) / rows.length
    const changes = rows.map(row => score(row.next) - score(row.old))
    report[name] = {
      before: +mean('old').toFixed(6), after: +mean('next').toFixed(6),
      improved: changes.filter(n => n > 0).length,
      regressed: changes.filter(n => n < 0).length
    }
  }
  return report
}
console.log(JSON.stringify({
  questions: pairs.length,
  dataset: locomo ? 'LoCoMo-10' : 'LongMemEval-S cleaned',
  excludedIncompleteEvidence: pairs.length - answerable.length - abstentions.length,
  chunks: locomo
    ? [...new Map(pairs.map(r => [r.id.slice(0, r.id.lastIndexOf('-')), r.old.chunks])).values()].reduce((a, b) => a + b, 0)
    : pairs.reduce((sum, r) => sum + r.old.chunks, 0),
  answerable: describe(answerable),
  // Include all non-empty LoCoMo labels, with no silent repair of references
  // to missing dialogue turns. Unmatched IDs count as missing evidence.
  ...(locomo && { includingUnmatchedIds: describe(pairs.filter(row => !isAbstention(row) && row.old.gold > 0)) }),
  byType: Object.fromEntries(Object.entries(Object.groupBy(answerable, r => r.type)).map(([type, rows]) => [type, describe(rows)])),
  // Related sessions in _abs lack the needed answer. Their retrieval alone
  // establishes neither successful nor unsuccessful abstention.
  abstentions: { n: abstentions.length,
    emptyBefore: abstentions.filter(r => !r.old.returned).length,
    emptyAfter: abstentions.filter(r => !r.next.returned).length }
}, null, 2))
