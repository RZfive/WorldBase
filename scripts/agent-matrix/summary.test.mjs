import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { render, summarize } from './summary.mjs'

const trial = (agent, extra = {}) => ({
  agent, model: 'flash', task: 'ledger', domain: 'office', repeat: 1,
  status: 'ok', grade: 'pass', input: 80, cached: 65, output: 20,
  requests: 2, elapsedMs: 1050, budget: 150, ...extra
})
const baseline = trial('baseline')
const wb = trial('worldbase')
const result = (report, agent, domain = 'all') => report.results.find(r => r.agent === agent && r.domain === domain)

test('a metered interruption counts as an attempt, not a successful delivery', () => {
  const row = trial('worldbase', { requests: 1, status: 'incomplete', stopReason: 'length',
    steps: [{ input: 80, cached: 65, output: 20, http: 200 }] })
  const report = summarize([row])
  assert.deepEqual(report.issues, [])
  const all = result(report, 'worldbase')
  assert.deepEqual([all.samples, all.passed, all.tokens], [1, 0, 100])
  assert.ok(summarize([{ ...row, stopReason: 'unexpected' }]).issues.length)
})

test('domain totals count cached tokens exactly once and include graded failures', () => {
  const rows = ['baseline', 'worldbase', 'opencode', 'zcode', 'codex', 'pi'].flatMap(agent => [
    trial(agent), trial(agent, { task: 'routes', domain: 'coding', grade: 'tests' })
  ])
  const report = summarize(rows)
  assert.equal(report.ok, true)
  assert.equal(report.results.length, 18)
  assert.equal(result(report, 'pi', 'coding').passed, 0)
  assert.equal(result(report, 'pi', 'office').passed, 1)
  assert.deepEqual(result(report, 'pi').peer, {
    samples: 2, passed: 1, over: 0, tokens: 200, input: 160, cached: 130, output: 40,
    cacheHitRate: 130 / 160, uncachedInput: 30, netTokens: 70, requests: 4, elapsedMs: 2100
  })
  assert.match(render(report), /pi \| 合计 \| 1\/2 .* 1 \/ 1 \/ 2 \| 100.00%/)
})

test('cache hit rate uses total input and excludes output, even when inputs differ', () => {
  const report = summarize([baseline, wb, ...['baseline', 'worldbase'].map(agent =>
    trial(agent, { repeat: 2, input: 20, cached: 0, output: 35 }))])
  const totals = result(report, 'worldbase')
  assert.equal(totals.cacheHitRate, 0.65)
  assert.equal(totals.uncachedInput, 35)
  assert.equal(totals.netTokens, 90)
  assert.match(render(report), /155 \| 100 \| 65 \| 65\.00% \| 35 \| 55 \| 90/)
  const warm = summarize([{ ...baseline, cached: 80 }, { ...wb, cached: 80 }])
  assert.equal(warm.ok, true)
  assert.equal(result(warm, 'worldbase').uncachedInput, 0)
  assert.equal(result(warm, 'worldbase').netTokens, 20)
})

test('higher cache hit rate and lower aggregate misses cannot hide an individual regression', () => {
  const report = summarize([
    baseline, { ...wb, input: 90, cached: 74, output: 10 },
    { ...baseline, repeat: 2 }, { ...wb, repeat: 2, cached: 80 }
  ])
  assert.equal(report.ok, false)
  assert.equal(report.checks.length, 1)
  assert.match(report.checks[0], /未命中输入超过基线.*15 → 16.*ledger/)
  assert.ok(result(report, 'worldbase').uncachedInput < result(report, 'baseline').uncachedInput)
  assert.equal(summarize([baseline, { ...wb, input: 70, cached: 55 }]).ok, true)
})

test('zero input or missing cache data never creates a synthetic hit rate', () => {
  for (const partial of [{ input: 0, cached: 0 }, { cached: null }, { input: undefined }]) {
    const report = summarize([baseline, { ...wb, ...partial }])
    assert.equal(report.ok, false)
    assert.equal(result(report, 'worldbase').cacheHitRate, null)
    assert.equal(result(report, 'baseline').wb.cacheHitRate, null)
    assert.doesNotMatch(render(report), /NaN|Infinity|worldbase \| 合计 .*%/)
  }
})

test('only a fully metered timeout contributes to failed attempts and cache totals', () => {
  const steps = Array(2).fill({ http: 200, input: 40, output: 10, cached: 32 })
  const timeout = trial('pi', { status: 'timeout', elapsedMs: 180000, cached: 64, steps })
  const valid = summarize([baseline, wb, timeout])
  assert.equal(valid.ok, true)
  assert.equal(result(valid, 'pi').passed, 0)
  assert.equal(result(valid, 'pi').uncachedInput, 16)
  const invalid = summarize([baseline, wb, { ...timeout, cached: 65 }])
  assert.equal(invalid.ok, false)
  assert.equal(result(invalid, 'pi').cacheHitRate, null)
})

test('pass requires an under-budget grade, including when the runner missed the cap', () => {
  for (const config of [{ status: 'budget' }, { input: 131 }, { over: true }]) {
    const report = summarize([baseline, trial('worldbase', config)])
    assert.equal(report.ok, false)
    assert.equal(report.issues.length, 0)
    assert.equal(result(report, 'worldbase').passed, 0)
    assert.equal(result(report, 'worldbase').over, 1)
    assert.equal(result(report, 'worldbase').tokens, (config.input ?? 80) + 20)
  }
  assert.equal(summarize([baseline, wb, trial('pi', { status: 'budget' })]).ok, true)
})

test('each pass is protected even if overall scores are equal', () => {
  const report = summarize([baseline, { ...wb, grade: 'mode' }, { ...baseline, grade: 'value', repeat: 2 }, { ...wb, repeat: 2 }])
  assert.equal(report.ok, false)
  assert.match(report.checks[0], /未保持.*ledger/)
  assert.equal(summarize([baseline, { ...wb, output: 30 }]).ok, true)
  assert.equal(summarize([baseline, { ...wb, output: 31 }]).ok, false)
})

test('exclude unmatched and duplicate samples without shifting pair denominators', () => {
  for (const mismatch of [{ model: 'other' }, { repeat: 3 }, { budget: 151 }, { task: 'new' }, { maxOutput: 512 }]) {
    const report = summarize([baseline, wb, trial('pi'), { ...wb, repeat: 2 }, { ...baseline, repeat: 2 }, trial('pi', { repeat: 2, ...mismatch })])
    assert.equal(report.ok, false)
    assert.equal(result(report, 'pi').samples, 2)
    assert.equal(result(report, 'pi').peer.samples, 1)
    assert.equal(result(report, 'pi').wb.tokens, 100)
    assert.match(render(report), /pi 缺少样本/)
  }
  const report = summarize([baseline, wb, wb])
  assert.equal(report.ok, false)
  assert.match(render(report), /worldbase 重复记录/)
  assert.equal(result(report, 'baseline').wb.samples, 0)
  assert.equal(result(report, 'worldbase').samples, 0)
})

test('incomplete usage and infrastructure failures are explicit and fail checks', () => {
  for (const bad of [
    { status: 'timeout' }, { status: 'error' }, { grade: 'grader_error' }, { cached: 100 }, { failure: 'transport' },
    { input: null }, { output: -1 }, { cached: null }, { requests: 0 }, { elapsedMs: undefined }
  ]) {
    const report = summarize([baseline, wb, trial('zcode', bad)])
    assert.equal(report.ok, false)
    assert.equal(result(report, 'zcode').passed, 0)
    assert.equal(result(report, 'zcode').excluded, 1)
    assert.match(report.issues[0], /zcode .*ledger/)
  }
  assert.throws(() => summarize([]))
  assert.throws(() => summarize([baseline, { ...wb, domain: 'coding' }]))
  assert.equal(summarize([wb]).ok, false)
})

function metered (agent, options = {}) {
  const r = trial(agent, { requests: 1, maxOutput: 512, ...options })
  return { ...r, steps: [{ http: 200, input: r.input, output: r.output, cached: r.cached }] }
}
const coding = { domain: 'coding', task: 'routes' }
const piRows = [
  metered('worldbase'), metered('pi', { grade: 'value' }),
  metered('worldbase', coding), metered('pi', coding)
]
const comparePi = rows => summarize(rows, { checkPi: true })

test('Pi comparison isolates the two agents and accepts equal hit rates and exactly 105% tokens', () => {
  const report = comparePi([
    metered('worldbase', { output: 30 }), ...piRows.slice(1),
    { agent: 'baseline' }, trial('codex', { status: 'error', task: 'unrelated' })
  ])
  assert.equal(report.ok, true)
  assert.deepEqual(report.piDelta, {
    samples: 2, passed: 1, hitRatePoints: 0, tokens: 10, tokensPercent: 5, uncachedInput: 0
  })
  assert.match(render(report), /通过数 \+1 题.*0\.00 个百分点.*\+10（\+5\.00%）.*未命中输入 0 token/)
  assert.doesNotMatch(render(report), /baseline|codex/)
  assert.equal(summarize(piRows).ok, false) // The original gate still requires a baseline.
})

test('Pi comparison enforces all three thresholds on aggregate paired measurements', () => {
  const tie = comparePi([piRows[0], metered('pi'), ...piRows.slice(2)])
  assert.equal(tie.ok, false)
  assert.match(tie.checks[0], /通过数/)
  const over = comparePi([metered('worldbase', { output: 31 }), ...piRows.slice(1)])
  assert.equal(over.ok, false)
  assert.match(over.checks[0], /105%/)
  // A mean of per-trial ratios would wrongly favor WorldBase here.
  const lowerHit = comparePi([
    metered('worldbase', { input: 20, cached: 20 }), metered('pi', { cached: 48, grade: 'value' }),
    metered('worldbase', { ...coding, input: 100, cached: 50 }), metered('pi', { ...coding, cached: 48 })
  ])
  assert.equal(lowerHit.ok, false)
  assert.match(lowerHit.checks[0], /命中率/)
  assert.match(render(lowerHit), /-1\.67 个百分点.*-40（-20\.00%）.*未命中输入 -14 token/)
})

test('Pi comparison requires both domains, exact pairs, and complete per-request traces', () => {
  for (const incomplete of [
    piRows.slice(0, 2), piRows.slice(2), piRows.slice(0, 3), piRows.filter(r => r.agent === 'worldbase'),
    [...piRows, piRows[0]]
  ]) assert.equal(comparePi(incomplete).ok, false)
  for (const bad of [
    { steps: undefined }, { steps: [] }, { requests: 2 }, { cached: 64 }, { status: 'error' },
    { repeat: 2 }, { model: 'other' }, { budget: 200 }, { task: 'new' }, { maxOutput: 256 }
  ]) {
    const report = comparePi([{ ...piRows[0], ...bad }, ...piRows.slice(1)])
    assert.equal(report.ok, false)
    assert.equal(report.piDelta.samples, 1)
    assert.ok(report.issues.length)
  }
})

test('Pi comparison requires an explicit positive per-request cap and checks observed outputs', () => {
  for (const cap of [undefined, null, 0, -1, 20.5, '20', 19]) {
    const report = comparePi(piRows.map(r => ({ ...r, maxOutput: cap })))
    assert.equal(report.ok, false)
    assert.match(report.issues[0], /单次输出/)
  }
  assert.equal(comparePi(piRows.map(r => ({ ...r, maxOutput: 20 }))).ok, true)
  assert.equal(summarize([baseline, { ...wb, maxOutput: null }]).ok, true)
  assert.equal(summarize([baseline, { ...wb, maxOutput: 512 }]).ok, false)
})

test('JSONL CLI prints Markdown and selects the requested comparison gate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-summary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'results.jsonl')
  const run = (rows, ...options) => {
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n')
    return spawnSync(process.execPath, [join(import.meta.dirname, 'summary.mjs'), file, ...options], { encoding: 'utf8' })
  }
  assert.equal(run([baseline, wb], '--check').status, 0)
  assert.equal(run([baseline, { ...wb, cached: 64 }], '--check').status, 1)
  assert.equal(run(piRows, '--check-pi').status, 0)
  assert.equal(run(piRows.slice(0, 2), '--check-pi').status, 1)
  assert.equal(run(piRows, '--check-pi', '--check').status, 1)
  const sample = [baseline, wb, trial('codex', { input: null })]
  assert.equal(run(sample).status, 0)
  const failed = run(sample, '--check')
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /\| Agent \|.*\n[\s\S]*检查未通过/)
})
