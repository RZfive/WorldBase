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

test('each navigation build uses its own runs and the relevant controls, with no cross-limit pooling', async () => {
  const { navigationGroups } = await import('./scorecard.mjs')
  const { schedule } = await import('./navigation.mjs')
  const rows = schedule().map(j => ({ ...j, attempts: [
    j.label === 'c53' || (j.agent === 'pi' && j.group === 'paired') || (j.agent === 'opencode' && j.group === 'extended') ? ok : wrong
  ] }))
  const groups = navigationGroups(rows)
  assert.deepEqual(groups.map(g => [g.id, g.build, g.tasks.length, compare(g, 'pi').worldbase,
    compare(g, 'pi').other, compare(g, 'opencode').other]), [
    ['tightControl', 'c52', 5, 0, 5, 0], ['tight', 'c53', 5, 5, 5, 0],
    ['wideControl', 'c52', 5, 0, 0, 5], ['wide', 'c53', 5, 5, 0, 5]
  ])
  assert.throws(() => navigationGroups(rows.slice(2)))
})

test('matched costs count all revisions, weight by input, and leave unavailable sets empty', async () => {
  const { sharedCost, sharedTable } = await import('./scorecard.mjs')
  const g = normalize('challenge', 'c1', [
    to('pi', 'repair', ok), to('worldbase', 'repair', wrong, ok),
    to('pi', 'extra', wrong), to('worldbase', 'extra', ok)
  ])
  const final = sharedCost(g, 'pi')
  assert.deepEqual(final.both, ['repair'])
  assert.deepEqual(final.worldbase, { input: 400, cached: 350, output: 20, tokens: 420, requests: 4, hit: 350 / 400 })
  assert.equal(final.other.tokens, 110)
  assert.equal(sharedCost(g, 'pi', true).worldbase.tokens, null)
  assert.match(sharedTable([g]), /1\/2 .*420 \/ 110 .*87.50% \/ 65.00% .*50 \/ 35 .*20 \/ 10/)
  assert.equal(sharedTable([g], 'opencode'), '')
})

test('meter-coverage diagnostics exclude the same round and task from every client only in the secondary view', async () => {
  const { repairCoverage, repairGroups } = await import('./scorecard.mjs')
  const { audit } = await import('./repair-series.mjs')
  const { readFileSync } = await import('node:fs')
  const rows = audit()
  const report = repairCoverage(rows)
  const groups = repairGroups(rows)
  const keys = new Set(groups.flatMap(g => g.items.filter(r => r.attempts.some(a => a.input == null)).map(r => r.task)))
  assert.deepEqual(keys, new Set(report.missing))
  assert.ok(keys.size > 0)
  assert.equal(report.size, 15 - keys.size)
  assert.ok(groups.every(g => g.tasks.length === 15))
  const md = readFileSync(new URL('../../benchmarks/results/agent-maintenance.md', import.meta.url), 'utf8')
  assert.ok(md.includes(report.table))
  for (const item of keys) assert.ok(md.includes(item))
  for (const g of groups) {
    for (const agent of g.agents) {
      const clean = g.items.filter(r => r.agent === agent && !keys.has(r.task))
      assert.equal(clean.length, report.size)
      const sum = clean.flatMap(r => r.attempts).reduce((n, a) => n + a.input + a.output, 0)
      assert.ok(report.table.includes(sum.toLocaleString('en-US')))
    }
  }
})

test('repeat comparisons keep the round number, all revisions and all first starts', async () => {
  const { repeatedGroup } = await import('./scorecard.mjs')
  const rounds = [
    [to('worldbase', 'task', ok), to('pi', 'task', wrong)],
    [to('pi', 'task', ok), to('worldbase', 'task', wrong, ok)],
    [to('worldbase', 'task', wrong), to('pi', 'task', wrong)]
  ]
  const group = repeatedGroup('challengeRepeat', 'c46', rounds)
  assert.deepEqual(group.tasks, ['r1/task', 'r2/task', 'r3/task'])
  const raw = compare(group, 'pi', true)
  const final = compare(group, 'pi')
  assert.deepEqual(raw.onlyOther, ['r2/task'])
  assert.deepEqual(final.both, ['r2/task'])
  assert.deepEqual(final.neither, ['r3/task'])
  assert.deepEqual(final.requests, [8, 6])
  assert.deepEqual(final.tokens, [840, 730])
  assert.throws(() => repeatedGroup('challengeRepeat', 'c46', rounds.slice(0, 2)))
  const changed = structuredClone(rounds)
  changed[1][0].task = 'other'
  assert.throws(() => repeatedGroup('challengeRepeat', 'c46', changed))
})

test('length recovery counts submissions separately and never joins two revisions', async () => {
  const { outputLimits } = await import('./scorecard.mjs')
  const step = (finish, output) => ({ finish, output })
  const limit = step('length', 40)
  const alt = step('max_tokens', 20)
  const complete = step('tool_calls', 10)
  const rows = [
    to('worldbase', 'one', { ...wrong, steps: [complete, limit] }, { ...ok, steps: [alt, complete] }),
    to('worldbase', 'two', { ...ok, steps: [limit, alt, complete] }),
    to('worldbase', 'three', { ...wrong, steps: [limit, complete, limit] }),
    to('pi', 'one', { ...ok, steps: [complete] })
  ]
  assert.deepEqual(outputLimits(rows, 'worldbase'), {
    tasks: 3, first: 1, final: 2, submissions: 4, requests: 10, cutRequests: 6,
    cutSubmissions: 4, cutPass: 2, repeated: 1, repeatedPass: 1, output: 240, cutOutput: 200
  })
  assert.equal(outputLimits(rows, 'pi').cutRequests, 0)
  const missing = to('pi', 'lost', { ...ok, failure: 'transport', steps: [step('length', null)] })
  const r = outputLimits([missing], 'pi')
  assert.equal(r.cutPass, 0)
  assert.equal(r.output, null)
  assert.equal(r.cutOutput, null)
  assert.throws(() => outputLimits([], 'pi'))
})

test('a plan stays pending until both the declared hash and its raw rows exist', async () => {
  const { published } = await import('./scorecard.mjs')
  const names = ['a.jsonl', 'b.jsonl']
  assert.equal(published({}, [], names), false)
  assert.equal(published({ records: ['a', 'b'] }, names, names), true)
  assert.equal(published({ records: { later: 'hash' } }, ['later.jsonl'], names, 'first'), false)
  assert.equal(published({ records: { first: 'hash' } }, names, names, 'first'), true)
  assert.throws(() => published({ records: null }, [], names))
  assert.throws(() => published({ records: [] }, [], names, 'first'))
  assert.throws(() => published({}, ['b.jsonl'], names))
  assert.throws(() => published({ records: 'hash' }, ['a.jsonl'], names))
  assert.throws(() => published({ records: { first: 'hash' } }, [], names, 'first'))
  assert.throws(() => published({ records: {} }, names, names, 'first'))
})

test('published CSV partitions every shared task and uses only complete releases', async () => {
  const { collections, pending, sharedTable, outputTable } = await import('./scorecard.mjs')
  const { readFileSync } = await import('node:fs')
  const file = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
  const groups = collections()
  const report = file('benchmarks/results/agent-comparison.md')
  const summary = csv(groups)
  const ids = new Set(groups.map(g => g.id))
  assert.equal(ids.size, groups.length)
  for (const key of ['standard', 'challenge', 'depth', 'fresh', 'retest', 'maintenance', 'files', 'paired', 'repairsBefore', 'repairsAfter']) {
    assert.ok(ids.has(key))
  }
  for (const { id } of pending(groups)) {
    assert.ok(!ids.has(id) && !summary.includes('\n' + id + ','))
    assert.ok(report.includes('\x60' + id + '\x60'))
  }
  assert.equal(summary, file('docs/evals/agent-comparison-2026-12-26.csv'))
  assert.equal(summary.trimEnd().split('\n').length, groups.reduce((n, g) => n + (g.agents.length - 1) * 2, 1))
  for (const line of summary.trimEnd().split('\n').slice(1)) assert.equal(line.split(',').length, 17)
  assert.equal(groups.find(g => g.id === 'fresh').agents.length, 13)
  for (const group of groups) {
    for (const peer of group.agents.filter(a => a !== 'worldbase')) {
      for (const stage of [true, false]) {
        const x = compare(group, peer, stage)
        assert.deepEqual([...x.both, ...x.onlyWorldBase, ...x.onlyOther, ...x.neither].sort(), group.tasks)
        assert.equal(x.both.length + x.onlyWorldBase.length, x.worldbase)
        assert.equal(x.both.length + x.onlyOther.length, x.other)
      }
    }
  }
  assert.ok(report.includes(pairs(groups)) && report.includes(pairs(groups, 'opencode')))
  assert.ok(report.includes(sharedTable(groups)))
  assert.match(outputTable(), /复杂交付 \| C47 \| WorldBase \| 17 → 18\/20 .*10\/88 .*52\.80%/)
})
