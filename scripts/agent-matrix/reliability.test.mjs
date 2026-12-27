import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { allClients, audit, comparison, comparisonCsv, dir, efficiencyTable, formatBounds, formatSensitivity, interruptions, outcomes,
  pairedSummary, records, summaryLines, verify } from './reliability.mjs'

test('every published experiment has its complete metered cohort, including unsuccessful attempts', () => {
  const auditTable = audit()
  assert.ok(history.includes(auditTable))
  assert.ok(auditTable.includes(summaryLines('paired-c10')))
  assert.equal(verify('paired-c5', records('paired-c5')).ok, false)
  assert.equal(verify('transfer-c6', records('transfer-c6')).ok, false)
  assert.equal(verify('paired-c10', records('paired-c10')).ok, true)
  const native = verify('native-c6', records('native-c6'))
  assert.equal(native.results.find(r => r.domain === 'all' && r.agent === 'baseline').passed, 2)
})

test('a missing cohort member or invalid detail cannot silently change score or usage', () => {
  const id = 'paired-c10'
  const rows = records(id)
  assert.throws(() => verify(id, rows.filter(r => r.task !== 'he-145')))
  assert.throws(() => verify(id, rows.filter(r => r.repeat === 1)))
  assert.throws(() => verify(id, [rows[0], ...rows.slice(0, -1)]))
  for (const change of [
    r => { r.domain = 'office' },
    r => { r.model = 'other-model' },
    r => { r.maxOutput = 8193 },
    r => { r.budget = 60001 },
    r => { r.stopReason = 'partial' },
    r => { r.steps[0].unexpected = 'prompt' },
    r => { r.steps[0].rowComparison = 'true' },
    r => { r.steps[0].protocol = 'responses' },
    r => { r.steps[0].cached = null },
    r => { r.steps[0].input++ },
    r => { r.elapsedMs = 180020 },
    r => { r.over = true }
  ]) {
    const altered = structuredClone(rows)
    change(altered.find(r => r.domain === 'coding'))
    assert.throws(() => verify(id, altered), change.toString())
  }
})

test('the first of every unique task and the full repeat retain different outcomes', () => {
  const first = pairedSummary('c11')
  const full = pairedSummary('c11', true)
  assert.equal(first.report.piDelta.samples, 62)
  assert.equal(first.report.piDelta.passed, -1)
  assert.equal(first.report.ok, false)
  assert.equal(full.report.piDelta.samples, 88)
  assert.equal(full.report.piDelta.passed, 1)
  assert.equal(full.report.ok, true)
  assert.throws(() => pairedSummary('c13'))
  assert.throws(() => pairedSummary('c5'))
})

const readReport = path => readFileSync(new URL('../../benchmarks/' + path + '.md', import.meta.url), 'utf8')
const currentReport = readReport('results/agent-reliability')
const archive = readReport('archive/agent-history')
const history = [currentReport, archive, readReport('archive/runs')].join('\n')

test('the historical repeat and first holdout comparison stay in the detailed report', () => {
  const pair = verify('paired-c11', records('paired-c11'))
  assert.equal(pair.ok, true)
  assert.equal(pair.piDelta.samples, 52)
  assert.equal(pair.piDelta.passed, 2)
  assert.equal(pair.piDelta.tokensPercent.toFixed(2), '-3.87')
  assert.equal(pair.piDelta.hitRatePoints.toFixed(2), '1.71')
  const fresh = verify('holdout-c11', records('holdout-c11'))
  assert.equal(fresh.piDelta.tokens, 17)
  assert.equal(fresh.piDelta.passed, 0)
  assert.equal(fresh.ok, false)
  assert.ok(history.includes(comparison(['paired-c11'])))
  for (const id of ['paired-c11', 'holdout-c11']) assert.ok(history.includes(id + '.jsonl'))
  assert.ok(history.includes(summaryLines('paired-c11', records('paired-c11'), true)))
  assert.ok(history.includes(pairedSummary('c11').table))
  assert.ok(history.includes(pairedSummary('c11', true).table))
  assert.throws(() => comparison(['paired-c11', 'holdout-c11']))
})

test('C16 counts every first answer and also discloses the complete repeat', () => {
  const first = pairedSummary('c16')
  const full = pairedSummary('c16', true)
  assert.equal(first.report.ok, true)
  assert.equal(full.report.ok, true)
  assert.equal(first.report.piDelta.tokens, -1979)
  assert.equal(first.report.piDelta.passed, 2)
  assert.equal(full.report.piDelta.tokens, 10105)
  assert.equal(verify('transfer-c16', records('transfer-c16')).ok, false)
  assert.equal(verify('holdout-c16', records('holdout-c16')).ok, false)
  const holdout = comparison(['holdout-c11', 'holdout-peers'])
  for (const table of [first.table, full.table, holdout]) assert.ok(history.includes(table))
  for (const id of ['paired-c16', 'transfer-c16', 'holdout-c16', 'holdout-peers']) {
    assert.ok(history.includes(id + '.jsonl'), id)
  }
})

test('the eight new workflows extend the fixed C16 cohort and retain the cost of recovery', () => {
  const first = pairedSummary('c16', false, 70)
  const full = pairedSummary('c16', true, 70)
  assert.equal(first.report.piDelta.samples, 70)
  assert.equal(first.report.piDelta.passed, 2)
  assert.equal(first.report.piDelta.tokens, 18583)
  assert.equal(full.report.piDelta.samples, 96)
  assert.equal(full.report.piDelta.tokens, 30667)
  assert.equal(full.report.ok, true)
  assert.throws(() => pairedSummary('c11', false, 70))
  assert.throws(() => pairedSummary('c16', false, 86))
  const flow = verify('workflow-c16', records('workflow-c16'))
  assert.equal(flow.piDelta.tokens, 20562)
  assert.equal(flow.ok, false)
  const stream = records('workflow-c16').find(r => r.agent === 'worldbase' && r.task === 'project-stream')
  assert.equal(stream.input + stream.output, 35996)
  assert.equal(stream.steps[1].finish, 'length')
  assert.ok(stream.steps[2].lengthRecovery)
  for (const table of [first.table, full.table, comparison(['workflow-c16', 'workflow-peers'])]) {
    assert.ok(history.includes(table))
  }
  const gemini = records('workflow-peers').find(r => r.task === 'project-stream' && r.agent === 'gemini')
  assert.equal(gemini.grade, 'pass')
  assert.equal(gemini.status, 'budget')
  assert.equal(gemini.input + gemini.output, 61317)
})

test('C21 original and control repeats match the archived report', () => {
  const pair = verify('paired-c21', records('paired-c21'))
  assert.equal(pair.ok, true)
  assert.equal(pair.piDelta.samples, 52)
  assert.equal(pair.piDelta.passed, 4)
  assert.equal(pair.piDelta.tokens, -7877)
  assert.equal(pair.piDelta.hitRatePoints.toFixed(2), '3.47')
  assert.ok(history.includes(summaryLines('paired-c21', records('paired-c21'), true)))
  const checks = records('controls-c21')
  assert.equal(verify('controls-c21', checks).results.find(r => r.domain === 'all').passed, 12)
  assert.equal(checks.filter(r => r.steps.some(s => s.localIntervals)).length, 6)
  assert.deepEqual(checks.filter(r => r.steps.some(s => s.keyFieldComparison)).map(r => r.task),
    ['control-reassign', 'control-reassign'])
  assert.ok(archive.includes(comparison(['paired-c21'])))
  for (const trial of ['paired-c21', 'controls-c21']) assert.ok(archive.includes(dir + trial + '.jsonl'))
})

test('C21 keeps separate first attempts, complete repeats, workflow costs and Office failures', () => {
  const first = pairedSummary('c21', false, 70)
  const all = pairedSummary('c21', true, 70)
  assert.equal(first.report.piDelta.samples, 70)
  assert.equal(first.report.piDelta.passed, 4)
  assert.equal(first.report.piDelta.tokens, 23877)
  assert.equal(first.report.piDelta.uncachedInput, -29815)
  assert.equal(all.report.piDelta.samples, 96)
  assert.equal(all.report.piDelta.passed, 5)
  assert.equal(all.report.piDelta.tokens, 10767)
  assert.ok(first.report.ok && all.report.ok)
  assert.ok(history.includes(first.table) && history.includes(all.table))
  const transfer = verify('transfer-c21', records('transfer-c21'))
  assert.ok(transfer.ok)
  assert.equal(transfer.piDelta.tokens, -3189)
  const flow = verify('workflow-c21', records('workflow-c21'))
  assert.equal(flow.ok, false)
  assert.equal(flow.piDelta.tokens, 13411)
  const holdout = verify('holdout-c21', records('holdout-c21'))
  assert.equal(holdout.ok, false)
  assert.equal(holdout.piDelta.tokens, 8422)
  const native = ['native-c21', 'periods-c21']
  for (const trial of native) assert.ok(history.includes(summaryLines(trial, records(trial), true)))
  const results = native.flatMap(records)
  assert.equal(results.length, 18)
  assert.deepEqual(results.filter(r => r.grade !== 'pass' || r.status !== 'ok')
    .map(r => [r.task, r.repeat, r.grade, r.stopReason]), [
    ['native-cells', 2, 'missing', 'blocked'],
    ['native-archive', 2, 'value', 'partial']
  ])
  assert.equal(results.find(r => r.task === 'native-cells' && r.repeat === 2).steps.filter(s => s.write).length, 7)
})

test('nine clients see every task once and the alternate format never changes the strict result', () => {
  const { rows, table } = allClients('c21', 70)
  assert.equal(rows.length, 630)
  assert.equal(new Set(rows.map(r => r.task + '/' + r.agent)).size, 630)
  assert.ok(rows.every(r => r.repeat === 1))
  assert.ok(history.includes(table))
  const alternate = formatSensitivity(70)
  assert.ok(alternate.includes('| Qwen Code 0.31.1 | 69/70 | 70/70 | 219 |'))
  assert.ok(alternate.includes('| Pi 0.74.2 | 66/70 | 67/70 | 224 |'))
  assert.ok(alternate.includes('| WorldBase | 70/70 | 70/70 | 226 |'))
  assert.equal(rows.filter(r => r.grade === 'invalid_json' && r.task === 'work-renewals').length, 6)
  assert.equal(allClients('c21', 70).table, table)
  assert.ok(efficiencyTable('c21', 70).includes('68.01% | 72.17% | 80,741 | 234,194'))
  const csv = comparisonCsv('c21', 70).trim().split('\n')
  assert.equal(csv.length, 631)
  assert.ok(csv.every(line => line.split(',').length === 19))
  assert.ok(csv.some(line => line.startsWith('project-stream,coding,gemini,') && line.includes(',0,budget,pass,')))
  assert.ok(csv.some(line => line.startsWith('work-renewals,office,pi,') && line.includes(',0,ok,invalid_json,')))
})

test('the 16 fresh cases preserve every score and both file-format sensitivities', () => {
  const first = pairedSummary('c21', false, 86)
  const full = pairedSummary('c21', true, 86)
  assert.equal(first.report.piDelta.samples, 86)
  assert.equal(first.report.piDelta.passed, 5)
  assert.equal(first.report.piDelta.tokens, 28386)
  assert.equal(first.report.piDelta.uncachedInput, -42621)
  assert.equal(full.report.piDelta.samples, 112)
  assert.equal(full.report.piDelta.passed, 6)
  assert.equal(full.report.piDelta.tokens, 15276)
  assert.ok(first.report.ok && full.report.ok)
  const { rows, table } = allClients('c21', 86)
  assert.equal(new Set(rows.map(r => r.task + '/' + r.agent)).size, 774)
  assert.ok(rows.every(r => r.repeat === 1))
  const bounds = formatBounds('c21')
  assert.ok(bounds.includes('| Qwen Code 0.31.1 | 84/86 | 85/86 | 85/86 | 86/86 |'))
  assert.ok(bounds.includes('| Pi 0.74.2 | 80/86 | 81/86 | 81/86 | 82/86 |'))
  assert.ok(bounds.includes('| WorldBase | 85/86 | 85/86 | 86/86 | 86/86 |'))
  assert.equal(allClients('c21', 86).table, table)
  const matches = outcomes('c21')
  assert.ok(matches.includes('| Pi 0.74.2 | 80 | 80 | 0 | 80 | 5 | 0 | 1 | 8,912 |'))
  assert.ok(matches.includes('| OpenCode 1.19.3 | 80 | 79 | 1 | 78 | 7 | 1 | 0 |'))
  for (const text of [table, bounds, first.table, full.table, matches, efficiencyTable('c21', 86),
    comparison(['public-c21', 'public-peers'])]) assert.ok(history.includes(text))
  const csv = readFileSync(new URL('../../' + dir + 'comparison-c21.csv', import.meta.url), 'utf8')
  assert.equal(csv, comparisonCsv('c21', 86))
  assert.equal(csv.trim().split('\n').length, 775)
})

test('every published comparison matches one fully metered attempt per client and task', () => {
  for (const [build, size, name] of [['c24', 86, 'c24'], ['c26', 86, 'c26'], ['c26', 100, 'c26-100'], ['c30', 100, 'c30'], ['c47', 100, 'c47']]) {
    const { rows, table } = allClients(build, size)
    assert.equal(rows.length, 9 * size)
    assert.equal(new Set(rows.map(r => r.agent + '/' + r.task)).size, rows.length)
    assert.ok(rows.every(r => r.repeat === 1))
    for (const row of table.split('\n')) assert.ok(history.includes(row), row)
    const csv = readFileSync(new URL('../../' + dir + 'comparison-' + name + '.csv', import.meta.url), 'utf8')
    assert.equal(csv, comparisonCsv(build, size))
    assert.equal(csv.trim().split('\n').length, rows.length + 1)
  }
  const errors = interruptions()
  assert.equal(errors.length, 1)
  const [{ original, retry }] = errors
  assert.deepEqual([original.task, original.agent, original.requests, original.input], ['mbpp-65', 'opencode', 3, null])
  assert.deepEqual([retry.status, retry.grade, retry.input + retry.output], ['ok', 'pass', 13629])
})

test('C30 retains the original 100-task sweep, token overage and failed repeats in the full report', () => {
  const first = pairedSummary('c30', false, 100)
  const repeat = pairedSummary('c30', true, 100)
  assert.equal(first.report.ok, false)
  assert.equal(repeat.report.ok, true)
  const delta = first.report.piDelta
  assert.deepEqual([delta.samples, delta.passed, delta.tokens, delta.uncachedInput], [100, 2, 55403, -53480])
  assert.equal(delta.tokensPercent.toFixed(2), '6.61')
  assert.equal(delta.hitRatePoints.toFixed(2), '7.05')
  assert.equal(repeat.report.piDelta.samples, 126)
  assert.equal(repeat.report.piDelta.tokensPercent.toFixed(2), '4.87')
  const misses = records('paired-c30').filter(r => r.status !== 'ok' || r.grade !== 'pass')
  assert.deepEqual(misses.map(r => r.repeat + '/' + r.agent + '/' + r.task).sort(), ['2/pi/mbpp-16', '2/worldbase/he-145'])
  assert.ok(misses.find(r => r.agent === 'worldbase').steps.some(s => s.finish === 'length'))
  const table = allClients('c30', 100).table
  const bounds = formatBounds('c30', 100)
  assert.ok(bounds.includes('| Pi 0.74.2 | 98/100 | 99/100 | 99/100 | 100/100 |'))
  for (const section of [table, bounds, repeat.table, summaryLines('paired-c30', records('paired-c30'), true),
    comparison(['release-c30', 'release-peers']), outcomes('c30', 100), efficiencyTable('c30', 100)]) {
    assert.ok(history.includes(section))
  }
  assert.ok(currentReport.includes(table))
  for (const part of ['125/126', '123/126', '6.61%', '4.87%', '92/100', dir + 'comparison-c30.csv']) {
    assert.ok(currentReport.includes(part), 'C30 ' + part)
  }
})

test('the current 100-task report preserves both rounds and is reproduced in both READMEs', async () => {
  const { builds } = await import('./overview.mjs')
  const { standard: build } = builds()
  const first = pairedSummary(build, false, 100)
  const repeat = pairedSummary(build, true, 100)
  const paired = 'paired-' + build
  const { table } = allClients(build, 100)
  const title = '## ' + build.toUpperCase() + ' 的百题复测'
  const content = currentReport.split(title)[1].split('\n## ')[0]
  for (const section of [table, formatBounds(build, 100), repeat.table, summaryLines(paired, records(paired), true),
    comparison(['release-' + build, 'release-peers']), outcomes(build, 100), efficiencyTable(build, 100)]) {
    assert.ok(content.includes(section), section)
  }
  const repeats = repeat.report.results.filter(r => r.domain === 'all')
  assert.deepEqual(repeats.map(r => r.samples), [126, 126])
  const figures = [table, ...repeats.map(r => r.passed + '/' + r.samples), '92/100', dir + 'comparison-' + build + '.csv',
    ...[first, repeat].map(r => Math.abs(r.report.piDelta.tokensPercent).toFixed(2) + '%')]
  for (const name of ['README.md', 'README.en.md']) {
    const text = readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
    for (const link of ['README', 'results/agent-reliability', 'results/agent-challenge', 'results/agent-maintenance']) {
      assert.ok(text.includes('](benchmarks/' + link + '.md)'), name + ' ' + link)
    }
    for (const section of figures) {
      assert.ok(content.includes(section) && text.includes(section), name + ' ' + section)
    }
  }
})
