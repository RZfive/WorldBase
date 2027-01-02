// Compare paired LongMemEval-S or LoCoMo runs. Inputs contain only IDs and ranks,
// never transcripts, model requests, questions or answers.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const locomo = process.argv.includes('--locomo')
const split = process.argv.includes('--dialogue-split')
assert.ok(!split || locomo, 'dialogue split requires --locomo')
const uncertainty = process.argv.includes('--uncertainty')
const history = process.argv.includes('--history')
const defaultPage = process.argv.includes('--default-page')
const sessions = process.argv.includes('--sessions')
const reviewed = process.argv.includes('--reviewed')
const support = process.argv.includes('--support')
assert.ok(!support || sessions, 'support requires --sessions')
assert.ok(!sessions || (history && !defaultPage && uncertainty), 'sessions requires --history --uncertainty without --default-page')
assert.ok(!reviewed || sessions, 'reviewed requires --sessions')
const k = defaultPage ? 8 : 10
assert.ok(!defaultPage || history, 'the default page is a transcript protocol')
assert.ok(!history || !locomo, 'history refers to the LongMemEval transcript protocol')
function read (path, distinct, selection, corroborated) {
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, locomo ? 1986 : 500, 'incomplete benchmark run')
  const indexed = new Map(rows.map(row => [row.id, row]))
  assert.equal(indexed.size, rows.length, 'duplicate question IDs')
  for (const row of rows) {
    assert.equal(row.distinctPage ?? false, distinct, 'wrong session protocol')
    assert.equal(row.reviewed ?? false, selection, 'wrong evidence selection')
    assert.equal(row.support ?? false, corroborated, 'wrong cross-session ranking')
    assert.equal(row.defaultPage ?? false, defaultPage, 'wrong page protocol')
    assert.equal(row.history ?? false, history, 'wrong input protocol')
    assert.ok(Number.isInteger(row.returned) && row.returned >= 0 && Number.isInteger(row.gold))
    assert.ok((row.gold > 0 || (locomo && row.invalid)) && row.chunks > 0 && row.returned <= k)
    assert.ok(row.ranks.length <= row.gold && row.ranks.every((r, i) => Number.isInteger(r) && r > (row.ranks[i - 1] || 0) && r <= row.returned))
  }
  return indexed
}

const [beforePath, afterPath] = process.argv.slice(2)
const before = read(beforePath, reviewed || support, false, support && reviewed)
const after = read(afterPath, sessions, reviewed, support)
const transcript = 'transcript, top 20 then 10 distinct sessions'
const distinct = 'transcript, group before cutoff, 10 distinct sessions'
const corroborated = 'transcript, user evidence across grouped results, 10 distinct sessions'
const pairs = [...before].map(([id, old]) => {
  const next = after.get(id)
  assert.ok(next && next.type === old.type && next.invalid === old.invalid && next.gold === old.gold && next.chunks === old.chunks, 'mismatched history for ' + id)
  assert.equal(next.dates ?? false, old.dates ?? false, 'mismatched date protocol for ' + id)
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
  ['hit' + k]: r => Number(r.ranks.length > 0),
  ['all' + k]: r => Number(r.ranks.length === r.gold),
  ...(!locomo && { ndcg5: r => ndcg(r, 5), ['ndcg' + k]: r => ndcg(r, k) }),
  ['mrr' + k]: r => r.ranks.length ? 1 / r.ranks[0] : 0
}
// Keep all questions from one LoCoMo conversation together. For
// LongMemEval the sampling unit is one independently supplied history.
// Paired intervals describe this benchmark, not a worldwide percentile.
function pairedUncertainty (rows) {
  const grouped = locomo
    ? Object.values(Object.groupBy(rows, r => r.id.slice(0, r.id.lastIndexOf('-'))))
    : rows.map(row => [row])
  assert.equal(grouped.length, locomo ? 10 : 470)
  const names = Object.keys(metrics)
  const sums = grouped.map(group => names.map(name => group.reduce((n, { old, next }) => n + metrics[name](next) - metrics[name](old), 0)))
  const draws = 5000
  const dist = names.map(() => new Float64Array(draws))
  let seed = 73019
  for (let sample = 0; sample < draws; ++sample) {
    let count = 0
    for (let j = 0; j < grouped.length; ++j) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      const selected = Math.floor(grouped.length * seed / 0x100000000)
      count += grouped[selected].length
      const totals = sums[selected]
      for (let m = 0; m < names.length; ++m) dist[m][sample] += totals[m]
    }
    for (const array of dist) array[sample] /= count
  }
  return {
    unit: locomo ? 'conversation' : 'question',
    units: grouped.length,
    draws,
    seed: 73019,
    pairedDelta95Percentile: Object.fromEntries(names.map((name, i) => {
      const sorted = dist[i].sort()
      return [name, [sorted[124], sorted[4874]].map(n => +n.toFixed(6))]
    }))
  }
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
// Named-speaker adjustment was developed on the first six conversations
// in source order. Use the actual IDs even if the input runs were shuffled.
// Both groups have also appeared in earlier experiments.
function dialogueSplit () {
  const groups = { development: [26, 30, 41, 42, 43, 44], retest: [47, 48, 49, 50] }
  const partitions = Object.entries(groups).map(([label, ids]) => {
    const prefixes = ids.map(id => 'conv-' + id + '-')
    const subset = answerable.filter(row => prefixes.some(prefix => row.id.startsWith(prefix)))
    assert.equal(subset.length, label === 'development' ? 879 : 648, 'unexpected dialogue split')
    assert.ok(prefixes.every(prefix => subset.some(row => row.id.startsWith(prefix))))
    return [label, { conversations: ids.length, ...describe(subset) }]
  })
  return { dialogueSplit: Object.fromEntries(partitions) }
}
// This split protects only the present re-ranking change. Earlier work
// used the whole dataset. Reserve the paired client panel and 64 other
// answerable histories. The ranker never sees group or question IDs.
function supportSplit () {
  const digest = text => createHash('sha256').update(text).digest('hex')
  const byHash = salt => (a, b) => digest(salt + a.id).localeCompare(digest(salt + b.id))
  const groups = Object.values(Object.groupBy(answerable, r => r.type))
  const clients = new Set(groups.flatMap(rows => rows.sort(byHash('worldbase-public-clients-v1/')).slice(0, 8)))
  assert.equal(clients.size, 48)
  const other = answerable.filter(row => !clients.has(row)).sort(byHash('wb/session-coverage-v1/'))
  const development = other.slice(64)
  const retest = [...clients, ...other.slice(0, 64)]
  const splitSha256 = digest('[' + development.map(row => JSON.stringify(row.id)).sort().join(', ') + ']')
  assert.equal(splitSha256, 'd42a283918667101c1b1728723c0f88d0f307fa7007d1fcb1c93e5dbaf48a8b7')
  return { splitSha256, development: describe(development), retest: describe(retest), clientPanel: describe([...clients]) }
}
console.log(JSON.stringify({
  questions: pairs.length,
  dataset: locomo ? 'LoCoMo-10' : 'LongMemEval-S cleaned',
  excludedIncompleteEvidence: pairs.length - answerable.length - abstentions.length,
  chunks: locomo
    ? [...new Map(pairs.map(r => [r.id.slice(0, r.id.lastIndexOf('-')), r.old.chunks])).values()].reduce((a, b) => a + b, 0)
    : pairs.reduce((sum, r) => sum + r.old.chunks, 0),
  answerable: describe(answerable),
  ...(split && dialogueSplit()),
  ...(support && { supportSplit: supportSplit() }),
  ...(uncertainty && {
    protocol: locomo ? 'text-only turns'
      : defaultPage ? 'transcript, default 8 exchanges, repeated sessions consume slots'
        : reviewed && support ? 'transcript, DeepSeek citations and user evidence fallback, 10 distinct sessions'
          : reviewed ? 'transcript, DeepSeek evidence selection from up to 20, 10 distinct sessions'
            : support ? corroborated
              : sessions ? distinct
                : history ? transcript : '8192-byte chunks, top 100 then 10 distinct sessions',
    ...(sessions && { beforeProtocol: reviewed && support ? corroborated : reviewed || support ? distinct : transcript }),
    ...(!locomo && { dates: pairs[0].old.dates ?? false }),
    beforeSha256: createHash('sha256').update(readFileSync(beforePath)).digest('hex'),
    afterSha256: createHash('sha256').update(readFileSync(afterPath)).digest('hex'),
    bootstrap: pairedUncertainty(answerable)
  }),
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
