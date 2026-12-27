import test from 'node:test'
import assert from 'node:assert/strict'
import { schedule } from './blind.mjs'
import { consumption, summary, paired, metrics, csv, byTask } from './blind-report.mjs'

const job = (config, passed, repaired = false) => {
  const item = ok => ({ status: 'ok', grade: ok ? 'pass' : 'tests', over: false, input: 80, cached: 45,
    requests: 1, elapsedMs: 1000, output: 20, steps: [{ input: 80, output: 20, cached: 45 }] })
  const attempts = [item(passed)]
  if (!passed) attempts.push(item(repaired))
  return { ...config, aborted: false, attempts, trace: attempts.map(() => ({})),
    sizes: attempts.map(() => ({ bytes: 64, toolBytes: 10, sharedBytes: 6, largestTool: 10 })) }
}

test('stability counts distinct task blocks, mixed success and repair costs', () => {
  const a = schedule().filter(t => t.agent === 'worldbase')
  const rows = a.map(t => job(t, t.round === 1, t.round === 2))
  const s = summary(rows)
  assert.deepEqual(s.stableFirst, [0, 24, 0, 0])
  assert.deepEqual(s.stableFinal, [0, 0, 24, 0])
  assert.equal(s.tokens, 12000)
  assert.equal(s.firstTokens, 7200)
  assert.equal(s.requests, 120)
  assert.equal(s.medianMs, 2000)
  assert.equal(s.uncached, 120 * 35)
  assert.equal(s.hit, 45 / 80)
  assert.equal(s.toolShare, 10 / 64)
  assert.equal(s.perRound[1].medianMs, 1000)
  assert.equal(s.position[2].n, 24)
  assert.throws(() => summary(rows.slice(1)))
})

test('cost pairs match both task and round and never use missing usage as zero', () => {
  const rows = schedule().map(t => job(t, t.agent !== 'pi' || t.round === 2, true)).reverse()
  const t = paired(rows, 'pi')
  assert.deepEqual([t.pairs, t.first.both, t.first.left, t.first.right, t.first.neither], [72, 24, 48, 0, 0])
  assert.deepEqual(t.first.dropOne, [2 / 3, 2 / 3])
  assert.deepEqual(t.sameFirst.tokens, [2400, 2400])
  assert.deepEqual(t.sameFinal.tokens, [7200, 12000])
  const b = rows.find(t => t.agent === 'pi' && t.round === 3)
  Object.assign(b.attempts[1], { status: 'error', failure: 'transport', input: null, output: null, cached: null, steps: [{}] })
  const c = paired(rows, 'pi')
  assert.equal(c.all.pairs, 71)
  assert.equal(c.sameFinal.pairs, 71)
  assert.deepEqual(c.all.tokens, [7100, 11800])
  assert.equal(c.final.left, 1)
  assert.equal(consumption([b]).knownPartialTokens, 100)
  assert.equal(consumption([b]).hit, null)
  assert.throws(() => paired(rows.filter(t => t !== b), 'pi'))
})

test('one source produces the aggregate, per-task chart and per-submission CSV', () => {
  const rows = schedule().map(t => job(t, t.round === 1, t.round === 3))
  const data = metrics(rows)
  assert.equal(data.all.stats.worldbase.first, 24)
  assert.equal(data.repo.stats.pi.final, 16)
  assert.equal(data.sql.comparisons.opencode.first.neither, 16)
  assert.equal(data.office.stats.opencode.revisions, 16)
  assert.ok(byTask(rows).every(t => t.slice(2).every(cell => cell === 'FXR')))
  const text = csv(rows).trim().split('\n')
  assert.equal(text.length, 361)
  assert.ok(text.every(line => line.split(',').length === 20))
  assert.equal(text.slice(1).filter(l => l.split(',')[11] === '1').length, 144)
})
