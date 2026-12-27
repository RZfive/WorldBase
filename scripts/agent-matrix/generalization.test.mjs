import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { schedule, dir } from './blind.mjs'
import { order, folder } from './run-poly.mjs'
import { published, first, final } from './blind-audit.mjs'
import { polyRecords } from './poly-report.mjs'
import { analyze, failureCounts, headline, sections, checkDocs, requestProfile, depthProfile } from './generalization.mjs'

const mock = j => {
  const step = { input: 40, output: 16, cached: 20 }
  const make = success => ({ ...step, status: 'ok', elapsedMs: 1250, requests: 1, grade: success ? 'pass' : 'tests',
    over: false, steps: [step] })
  const attempts = [make(j.round === 1 || j.agent === 'worldbase')]
  if (attempts[0].grade === 'tests') attempts.push(make(j.round === 2))
  return { ...j, attempts, aborted: false, trace: attempts.map(() => ({})),
    sizes: attempts.map(() => ({ bytes: 100, toolBytes: 15, largestTool: 15, sharedBytes: 0 })) }
}
const samples = () => [schedule().map(mock), order().map(mock)]

test('cohorts keep distinct denominators, issue counts and costs independent of input order', () => {
  const [a, b] = samples()
  const data = analyze(a, b)
  assert.deepEqual(analyze(a.reverse(), b.reverse()), data)
  assert.equal(data.groups['主组'].stats.pi.n, 72)
  assert.equal(data.groups['跨语言'].stats.opencode.n, 27)
  assert.equal(data.groups['合计'].stats.pi.final, 66)
  assert.equal(data.shared.passed.worldbase.metered, 66)
  assert.equal(data.shared.passed.opencode.tokens, 5544)
  assert.equal(data.categories['全部仓库'].stats.worldbase.n, 51)
  assert.equal(data.categories['Java · Gson'].stats.pi.n, 9)
  assert.equal(data.tasks.length, 33)
  assert.ok(data.tasks.every(t => t[2] === 'FFF' && t[3] === 'FRX' && t[4] === 'FRX'))
  assert.deepEqual(data.spending.pi.map(r => r.tokens), [1848, 3696, 3696])
  assert.deepEqual(data.spending.worldbase.map(r => r.n), [99, 0, 0])
  assert.equal(data.failures.pi.first.tests, 66)
  assert.equal(data.failures.pi.final.tests, 33)
  assert.ok(headline(data).includes('99/99 | 99/99 | 33/33 | 33/33 | 5,544 | 50.00%'))
  assert.equal(sections(data).tasks.split('\n').length, 35)
  assert.ok(sections(data).shared.includes('66 | 3,696 | 5,544 | -33.33%'))
  const docs = Object.values(sections(data)).join('\n\n') + headline(data) + headline(data, 'en')
  checkDocs(data, () => docs)
  assert.throws(() => checkDocs(data, () => docs.replaceAll('99/99', '98/99')), /Stale/)
})

test('an incomplete or reshuffled plan cannot generate a result table', () => {
  const [a, b] = samples()
  assert.throws(() => analyze(a.slice(1), b), /Unfinished/)
  assert.throws(() => analyze(a, [...b, b[0]]), /Repeated/)
  assert.throws(() => analyze(b, a), /unknown/)
  b[0].lane = 4
  assert.throws(() => analyze(a, b))
})

test('an interrupted revision preserves the original failure and is excluded from paired costs', () => {
  const [a, b] = samples()
  const r = b.find(r => r.agent === 'pi' && r.round === 2)
  r.aborted = true
  r.attempts.pop()
  r.sizes.pop()
  const data = analyze(a, b)
  const stats = data.groups['合计'].stats.pi
  assert.equal(stats.knownPartialTokens, 56)
  assert.equal(stats.metered, 98)
  assert.equal(data.shared.metered.worldbase.metered, 98)
  assert.equal(data.shared.passed.worldbase.metered, 65)
  assert.equal(data.shared.passed.opencode.metered, 65)
  assert.deepEqual(data.spending.pi.map(r => r.metered), [33, 32, 33])
  assert.equal(data.failures.pi.final.missingUsage, 1)
  assert.equal(data.failures.pi.first.missingUsage, 0)
  assert.equal(data.groups['合计'].comparisons.pi.all.pairs, 98)
  assert.ok(headline(data).includes('33/99 | 65/99 | 0/33 | 0/33 | — | —'))
  assert.ok(data.tasks.some(t => t[3] === 'F?X'))
})

test('one classification per unsuccessful stage, with missing metering ahead of timeout', () => {
  const rows = [{ failure: 'incomplete', status: 'timeout' }, { status: 'timeout' }, { over: true },
    { status: 'incomplete' }, { grade: 'scope' }, { grade: 'missing' }, { grade: 'unchanged' }, { grade: 'tests' }]
    .map(d => ({ attempts: [{ ...mock(schedule()[0]).attempts[0], ...d }] }))
  rows.push({ aborted: true, attempts: [] })
  for (const f of [first, final]) assert.deepEqual(failureCounts(rows, f), {
    missingUsage: 2, timeout: 1, over: 1, runtime: 1, scope: 1, missing: 2, tests: 1
  })
})

test('request-level cache splits keep first steps of revisions separate from follow-up steps', () => {
  const base = { input: 12, output: 8192, cached: 3 }
  const long = { input: 128001, output: 8193, cached: 128000 }
  const sample = [{ attempts: [{ steps: [base, long] }, { steps: [base, {}] }], trace: [{}, {}, {}, {}] }]
  const p = requestProfile(sample)
  assert.deepEqual(p, {
    total: 4, measured: 3, over128k: 1, over8192: 1, maxInput: long.input, maxOutput: long.output,
    first: { count: 2, input: 24, cached: 6, hit: 0.25 },
    next: { count: 1, input: long.input, cached: long.cached, hit: long.cached / long.input }
  })
  assert.equal(requestProfile([]).first.hit, null)
})

test('depth resets on revision and skips unmetered requests without shifting their message sizes', () => {
  const step = { input: 10, cached: 7, output: 12 }
  const one = { bytes: 10, sharedBytes: 0, toolBytes: 0 }
  const next = { bytes: 80, sharedBytes: 5, toolBytes: 20 }
  const r = { attempts: [{ steps: [step, {}, ...Array(7).fill(step)] }, { steps: [step, step] }],
    sizes: [one, { bytes: 500, sharedBytes: 5, toolBytes: 99 }, ...Array(7).fill(next), one, next] }
  const result = depthProfile([r])
  assert.deepEqual(result.map(x => x.count), [2, 3, 4, 1])
  assert.equal(result[1].bytes, 240)
  assert.equal(result[1].toolBytes, 60)
  assert.equal(result[1].sharedBytes, 15)
  assert.equal(result[3].input, 10)
  r.sizes[9] = next
  assert.throws(() => depthProfile([r]))
})

test('released cohorts and published summaries agree in both languages', {
  skip: ![dir, folder].every(d => existsSync(new URL('captures.json', d)))
}, () => {
  checkDocs(analyze(published(), polyRecords()))
})
