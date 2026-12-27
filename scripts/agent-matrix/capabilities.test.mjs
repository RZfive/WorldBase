import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { capabilities, csv, markdown, pinned, sourceFor, variants } from './capabilities.mjs'
import { compare } from './scorecard.mjs'

const groups = pinned()
const data = capabilities(groups)
const standard = groups.find(g => g.id === 'standard')
const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8')

test('ten pinned views, thirteen clients and both published files reproduce exactly', () => {
  assert.deepEqual(groups.map(g => [g.id, g.build]), [
    ['standard', 'c47'], ['challenge', 'c47'], ['depth', 'c47'],
    ['fresh', 'c35'], ['retest', 'c47'], ['files', 'c38'], ['maintenance', 'c39'],
    ['paired', 'c46'], ['repairsBefore', 'c47'], ['repairsAfter', 'c49'],
  ])
  assert.equal(data.length, 175)
  assert.equal(new Set(data.map(r => r.agent)).size, 13)
  assert.equal(csv(data), read('docs/evals/agent-capabilities-2026-12-26.csv'))
  assert.equal(markdown(groups), read('benchmarks/results/agent-capabilities.md'))
})

test('domain rows reproduce each paired score, total cost and weighted cache hit rate', () => {
  for (const g of groups) {
    for (const peer of g.agents.filter(a => a !== 'worldbase')) {
      const first = compare(g, peer, true)
      const final = compare(g, peer)
      for (const [side, a] of ['worldbase', peer].entries()) {
        const domain = data.filter(r => r.suite === g.id && r.agent === a && r.source === 'all')
        const sum = k => domain.reduce((s, r) => s + r[k], 0)
        const agentKey = side ? 'other' : 'worldbase'
        assert.equal(sum('n'), g.tasks.length)
        assert.equal(sum('first'), first[agentKey])
        assert.equal(sum('final'), final[agentKey])
        assert.equal(sum('requests'), final.requests[side])
        assert.equal(sum('missing') ? null : sum('tokens'), final.tokens[side])
        assert.equal(sum('missing') ? null : sum('cached') / sum('input'), final.hits[side])
      }
    }
  }
})

test('a failed or unmetered submission stays visible without pricing unknown calls at zero', () => {
  const missing = data.filter(r => r.missing)
  assert.equal(missing.length, 7)
  for (const row of missing) {
    for (const k of ['input', 'cached', 'uncached', 'output', 'tokens', 'hit']) assert.equal(row[k], null)
  }
  const pick = (s, d, a) => data.find(r => r.source === 'all' && r.suite === s && r.domain === d && r.agent === a)
  assert.equal(pick('challenge', 'coding', 'gemini').missing, 2)
  assert.equal(pick('challenge', 'office', 'gemini').missing, 0)
  assert.equal(pick('standard', 'coding', 'worldbase').missedFinal, 'mbpp-56|mbpp-57')
  assert.equal(pick('standard', 'coding', 'pi').missedFinal, 'he-145|repair-find_first_in_sorted')
  assert.equal(pick('challenge', 'office', 'worldbase').missedFirst, 'ops-clock')
  assert.equal(pick('challenge', 'office', 'worldbase').missedFinal, '')
})

test('task sources partition each domain and disallow a new or mislabeled source', () => {
  for (const total of data.filter(r => r.suite === 'standard' && r.source === 'all')) {
    const parts = data.filter(r => r.suite === 'standard' && r.agent === total.agent &&
      r.domain === total.domain && r.source !== 'all')
    for (const key of ['n', 'first', 'final', 'requests', 'submissions', 'input', 'cached', 'output', 'tokens']) {
      assert.equal(parts.reduce((x, r) => x + r[key], 0), total[key])
    }
  }
  assert.throws(() => sourceFor('unrecognized', 'office'))
  assert.throws(() => sourceFor('sheet-48357-3-aligned', 'coding'))
  const copy = structuredClone(standard)
  copy.items[0].task = copy.items.find(i => i.task !== copy.items[0].task).task
  assert.throws(() => capabilities([copy]))
})

test('four template groups require all three variants and count two misses in one group once', () => {
  const original = variants(standard)
  assert.deepEqual(original[0], { agent: 'worldbase', allThree: 4, passed: 98, grouped: 90 })
  assert.deepEqual(original[1], { agent: 'pi', allThree: 3, passed: 94, grouped: 86 })
  const g = structuredClone(standard)
  for (const t of ['sheet-48357-1', 'sheet-48357-3-aligned']) {
    g.items.find(r => r.agent === 'worldbase' && r.task === t).attempts[0].ok = false
  }
  assert.deepEqual(variants(g)[0], { agent: 'worldbase', allThree: 3, passed: 96, grouped: 89 })
  g.tasks.splice(g.tasks.indexOf('sheet-48357-3-aligned'), 1)
  assert.throws(() => variants(g))
})
