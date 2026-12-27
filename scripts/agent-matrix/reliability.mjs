// Recompute from request-level records alone. No dataset, binary or API
// access is needed. Freeze participants, tasks and repeats per experiment.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { originalOrder } from './tasks.mjs'
import { transferOffice } from './transfer.mjs'
import { publishedRows, tableRows } from './published.mjs'
import { summarize } from './summary.mjs'

export const dir = 'docs/evals/agent-reliability-2026-12-26/'
const root = new URL('../../' + dir, import.meta.url)
const diagnosis = ['mbpp-16', 'sheet-44389-2', 'ledger']
const predicate = ['mbpp-16', 'probe-ticket', 'probe-search']
const hard = ['he-145', 'mbpp-16']
const office = ['native-workbook', 'native-minutes', 'native-briefing', 'native-cells', 'native-notice', 'native-plan']
const periods = ['native-decrease', 'native-zero', 'native-archive']
const transfer = [
  'work-refunds', 'work-stock', 'work-calendar', 'work-renewals', 'work-brief', 'work-shortlist',
  'extra-59196', 'extra-58296', 'extra-57262', 'extra-57716', 'extra-40809', 'extra-32438',
  'he-80', 'he-81', 'he-82', 'he-83', 'he-84', 'he-85',
  'mbpp-19', 'mbpp-20', 'mbpp-56', 'mbpp-57', 'mbpp-58', 'mbpp-59'
]
const holdout = ['check-coverage', 'check-rounding', 'check-amendment', 'check-expiry',
  'check-allocation', 'check-merge', 'he-86', 'he-87', 'he-88', 'mbpp-61', 'mbpp-62', 'mbpp-63']
const workflow = ['brief-status', 'brief-queue', 'brief-settlement', 'brief-intervals',
  'project-retry', 'project-stream', 'project-latest', 'project-coverage']
const publicCases = ['repair-bucketsort', 'repair-find_first_in_sorted', 'repair-find_in_sorted',
  'repair-flatten', 'repair-is_valid_parenthesization', 'repair-kheapsort', 'repair-kth', 'repair-lcs_length',
  'cell-41978', 'cell-49945', 'cell-41575', 'cell-43406', 'cell-59511', 'cell-38703', 'cell-48745', 'cell-59055']
const release = ['release-sla', 'release-invoices', 'release-routing', 'release-events', 'release-capacity',
  'release-brief', 'he-90', 'he-91', 'he-92', 'he-93', 'mbpp-64', 'mbpp-65', 'mbpp-66', 'mbpp-67']
const pair = ['worldbase', 'pi']
const others = ['opencode', 'zcode', 'codex', 'gemini', 'kilo', 'qwen', 'kimi']
const wb = ['worldbase']
export const trials = {
  'diagnostic-before': [diagnosis, 3, ['baseline']],
  'predicate-c1': [['mbpp-16'], 3, wb],
  'predicate-c2': [predicate, 3, wb],
  'diagnostic-c3': [diagnosis, 3, wb],
  'predicate-c4': [['mbpp-16'], 3, wb],
  'contracts-c5': [predicate, 3, wb],
  'paired-c5': [originalOrder, 2, pair],
  'transfer-c6': [transfer, 1, pair],
  'native-c6': [office, 1, ['worldbase', 'baseline']],
  'briefing-c6': [['native-briefing'], 3, wb],
  'hard-c6': [hard, 3, wb],
  'hard-c7': [hard, 3, wb],
  'order-c8': [['he-145', 'probe-nearest', 'probe-magnitude'], 3, wb],
  'sign-c9': [['he-145', 'probe-duration'], 3, wb],
  'native-c9': [office, 2, wb],
  'paired-c10': [originalOrder, 2, pair],
  'paired-c11': [originalOrder, 2, pair],
  'holdout-c11': [holdout, 1, pair],
  'transfer-c11': [transfer, 1, pair],
  'native-c11': [office, 2, wb],
  'periods-c11': [periods, 1, wb],
  'transfer-c13': [transfer, 1, pair],
  'native-c14': [office, 2, wb],
  'periods-c14': [periods, 1, wb],
  'holdout-peers': [holdout, 1, others],
  'types-c16': [['mbpp-57', 'probe-integer', 'probe-identifier'], 2, wb],
  'transfer-c16': [transfer, 1, pair],
  'paired-c16': [originalOrder, 2, pair],
  'holdout-c16': [holdout, 1, pair],
  'native-c16': [office, 2, wb],
  'periods-c16': [periods, 1, wb],
  'workflow-c16': [workflow, 1, pair],
  'workflow-peers': [workflow, 1, others],
  'controls-c21': [['handoff', 'extra-58296', 'control-closed', 'control-open', 'control-roster', 'control-reassign'], 2, wb],
  'paired-c21': [originalOrder, 2, pair],
  'transfer-c21': [transfer, 1, pair],
  'holdout-c21': [holdout, 1, pair],
  'workflow-c21': [workflow, 1, pair],
  'native-c21': [office, 2, wb],
  'periods-c21': [periods, 2, wb],
  'transfer-peers': [transfer, 1, others],
  'public-c21': [publicCases, 1, pair],
  'public-peers': [publicCases, 1, others],
  'public-c24': [publicCases, 1, pair],
  'paired-c24': [originalOrder, 2, pair],
  'transfer-c24': [transfer, 1, pair],
  'holdout-c24': [holdout, 1, pair],
  'workflow-c24': [workflow, 1, pair],
  'type-c24': [['cell-43406'], 3, wb],
  'public-c26': [publicCases, 1, pair],
  'paired-c26': [originalOrder, 2, pair],
  'transfer-c26': [transfer, 1, pair],
  'holdout-c26': [holdout, 1, pair],
  'workflow-c26': [workflow, 1, pair],
  'format-c26': [['work-renewals'], 3, wb],
  'frequency-c27': [['cell-41978'], 3, wb],
  'release-c26': [release, 1, pair],
  'release-peers': [release, 1, others],
  'public-c30': [publicCases, 1, pair],
  'paired-c30': [originalOrder, 2, pair],
  'transfer-c30': [transfer, 1, pair],
  'holdout-c30': [holdout, 1, pair],
  'workflow-c30': [workflow, 1, pair],
  'release-c30': [release, 1, pair],
  'public-c47': [publicCases, 1, pair],
  'paired-c47': [originalOrder, 2, pair],
  'transfer-c47': [transfer, 1, pair],
  'holdout-c47': [holdout, 1, pair],
  'workflow-c47': [workflow, 1, pair],
  'release-c47': [release, 1, pair]
}
export function records (name) {
  assert.ok(Object.hasOwn(trials, name))
  const bytes = readFileSync(new URL(name + '.jsonl', root))
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.records[name], name + ' file changed')
  return bytes.toString('utf8').trim().split(/\r?\n/).map(JSON.parse)
}

const fields = new Set(['agent', 'model', 'domain', 'task', 'repeat', 'status', 'stopReason', 'grade',
  'elapsedMs', 'budget', 'maxOutput', 'input', 'output', 'cached', 'over', 'requests', 'steps'])
const flags = new Set(['localSums', 'localChange', 'localVersions', 'outputReview', 'groupComparison', 'read', 'write', 'finishTask',
  'unmatchedDirectory', 'invalidOfficeType', 'invalidOfficeInput', 'slideCountDeclared', 'writeReference',
  'officeReadback', 'lengthRecovery', 'finishReminder', 'orderChecks', 'rowComparison',
  'keyFieldComparison', 'localIntervals'])
const stepFields = new Set(['input', 'output', 'cached', 'protocol', 'http'])
const reasons = new Set(['length', 'max_tokens', 'stop', 'content_filter', 'tool_calls'])

export function verify (name, rows) {
  const [tasks, repeats, agents] = trials[name]
  const expected = new Set()
  for (const agent of agents) {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (const task of tasks) expected.add([agent, repeat, task].join('/'))
    }
  }
  assert.equal(expected.size, tasks.length * repeats * agents.length)
  for (const r of rows) {
    const key = [r.agent, r.repeat, r.task].join('/')
    assert.ok(expected.delete(key), 'Unexpected or duplicate ' + key)
    assert.equal(r.domain, /^(?:he-|mbpp-|probe-|project-|repair-|launcher$|routes$)/.test(r.task) ? 'coding' : 'office')
    assert.ok(Object.keys(r).every(k => fields.has(k)))
    assert.equal(typeof r.over, 'boolean')
    assert.ok(Number.isSafeInteger(r.elapsedMs) && r.elapsedMs >= 0)
    if (r.status === 'timeout') assert.ok(r.elapsedMs >= 180000)
    else if (r.status === 'ok') assert.ok(r.elapsedMs <= 180000)
    assert.equal(Object.hasOwn(r, 'stopReason'), r.status === 'incomplete')
    assert.ok(!r.over || ['budget', 'timeout'].includes(r.status))
    if (r.status === 'budget' || r.input + r.output > r.budget) assert.ok(r.over)
    assert.ok(Array.isArray(r.steps) && r.steps.length > 0)
    for (const step of r.steps) {
      assert.equal(step.protocol, r.agent === 'codex' ? 'responses' : r.agent === 'gemini' ? 'gemini-to-chat' : 'chat')
      for (const [k, v] of Object.entries(step)) {
        if (k === 'finish') assert.ok(reasons.has(v))
        else if (flags.has(k)) assert.equal(typeof v, 'boolean')
        else assert.ok(stepFields.has(k), 'Unexpected request field ' + k)
      }
    }
  }
  assert.deepEqual([...expected], [], name + ' incomplete')
  const report = summarize(rows, { checkPi: agents.includes('pi') })
  assert.deepEqual(report.issues, [])
  assert.deepEqual(report.models, ['deepseek-v4.1-flash'])
  assert.deepEqual(report.budgets, [60000])
  assert.deepEqual(report.maxOutputs, [8192])
  return report
}

const pretty = n => n.toLocaleString('en-US')
const score = r => r.passed + '/' + r.samples
export const labels = {
  worldbase: 'WorldBase', baseline: 'WorldBase V25', pi: 'Pi 0.74.2', opencode: 'OpenCode 1.19.3',
  zcode: 'ZCode CLI 0.18.0', codex: 'Codex CLI 0.175.0', gemini: 'Gemini CLI 0.74.1',
  kilo: 'Kilo Code 7.11.3', qwen: 'Qwen Code 0.31.1', kimi: 'Kimi Code 2.11.0'
}
const table = parts => '| ' + parts.join(' | ') + ' |'
// Assemble only named, fully validated cohorts. A missing participant must
// fail here rather than silently shrinking the comparison in either README.
export function comparison (names) {
  const agents = names.flatMap(name => trials[name][2])
  assert.equal(new Set(agents).size, agents.length)
  const rows = names.flatMap(name => {
    const rows = records(name)
    verify(name, rows)
    return rows
  })
  return formatComparison(agents, summarize(rows))
}

function formatComparison (agents, report) {
  assert.deepEqual(report.issues, [])
  return agents.map(agent => {
    const lookup = domain => report.results.find(r => r.agent === agent && r.domain === domain)
    const all = lookup('all')
    return table([labels[agent], score(lookup('coding')), score(lookup('office')), score(all),
      pretty(all.tokens), (all.cacheHitRate * 100).toFixed(2) + '%', pretty(all.uncachedInput)])
  }).join('\n')
}

// Give each task one vote in the default table, independent of how often
// the original suite ran. The all-attempt table also counts its repeat.
// Never mix builds or pick a later pass after a failed first attempt.
function pairedRows (build, includeRepeats, size) {
  const seen = new Set()
  assert.ok([62, 70, 86, 100].includes(size))
  const groups = ['paired', 'transfer', 'holdout']
  if (size >= 70) groups.push('workflow')
  if (size >= 86) groups.push('public')
  if (size === 100) groups.push('release')
  const rows = groups.flatMap(group => {
    const name = group + '-' + build
    const rows = records(name)
    verify(name, rows)
    assert.deepEqual(trials[name][2], pair)
    for (const task of trials[name][0]) {
      assert.ok(!seen.has(task), 'Overlapping tasks ' + task)
      seen.add(task)
    }
    return rows.filter(r => includeRepeats || r.repeat === 1)
  })
  assert.equal(seen.size, size)
  return rows
}

export function pairedSummary (build, includeRepeats = false, size = 62) {
  const rows = pairedRows(build, includeRepeats, size)
  const report = summarize(rows, { checkPi: true })
  assert.equal(report.piDelta.samples, size + (includeRepeats ? 26 : 0))
  return { report, table: formatComparison(pair, report) }
}

// WorldBase and Pi use a single matched build/run. For the other seven
// clients take the first measured cohorts. Never substitute later retries.
export function allClients (build, size = 70) {
  const original = publishedRows()
  tableRows(original)
  const rows = pairedRows(build, false, size)
  rows.push(...original.filter(row => others.includes(row.agent)))
  const groups = ['transfer-peers', 'holdout-peers']
  if (size >= 70) groups.push('workflow-peers')
  if (size >= 86) groups.push('public-peers')
  if (size === 100) groups.push('release-peers')
  for (const name of groups) {
    const extra = records(name)
    verify(name, extra)
    assert.deepEqual(trials[name][2], others)
    rows.push(...extra)
  }
  const agents = [...pair, ...others]
  assert.equal(rows.length, 9 * size)
  const report = summarize(rows)
  assert.deepEqual(report.issues, [])
  assert.equal(report.results.length, agents.length * 3)
  for (const result of report.results) {
    const coding = size === 100 ? 50 : size / 2 - 1
    assert.equal(result.samples, { all: size, coding, office: size - coding }[result.domain])
    assert.equal(result.excluded, 0)
  }
  return { rows, report, table: formatComparison(agents, report) }
}

const passed = r => r.status === 'ok' && !r.over && r.input + r.output <= r.budget && r.grade === 'pass'

// Show each client's head-to-head results against WorldBase. This prevents
// equal scores on different tasks, or a correct file delivered over budget,
// from looking like identical outcomes. Amortize failures over successes.
export function outcomes (build, size = 86) {
  const { rows, report } = allClients(build, size)
  const wb = new Map(rows.filter(r => r.agent === 'worldbase').map(r => [r.task, passed(r)]))
  return [...pair, ...others].map(agent => {
    const group = rows.filter(r => r.agent === agent)
    const all = report.results.find(r => r.domain === 'all' && r.agent === agent)
    const both = group.filter(r => passed(r) && wb.get(r.task)).length
    const wbOnly = group.filter(r => !passed(r) && wb.get(r.task)).length
    const peerOnly = group.filter(r => passed(r) && !wb.get(r.task)).length
    const neither = group.filter(r => !passed(r) && !wb.get(r.task)).length
    assert.equal(both + wbOnly + peerOnly + neither, size)
    assert.equal(both + peerOnly, all.passed)
    const correct = group.filter(r => r.grade === 'pass').length
    const counts = agent === 'worldbase' ? ['—', '—', '—', '—'] : [both, wbOnly, peerOnly, neither]
    return table([labels[agent], correct, all.passed, correct - all.passed, ...counts,
      all.passed ? pretty(Math.round(all.tokens / all.passed)) : '—'])
  }).join('\n')
}

// "One row per line" can also be understood as JSON Lines. Keep the frozen
// single-document grade and show how sensitive the result is to that choice.
// The submitted files contain only synthetic identifiers and dates.
function renewalFiles (build = 'c21') {
  const raw = readFileSync(new URL('renewals-formats.json', root))
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.equal(createHash('sha256').update(raw).digest('hex'), manifest.renewalFormats)
  const proofs = JSON.parse(raw)
  assert.ok(Object.hasOwn(proofs, build))
  const submitted = { ...proofs.shared, ...proofs[build] }
  const expected = transferOffice.find(t => t.id === 'work-renewals').expected
  for (const text of Object.values(submitted)) {
    assert.match(text, /^[0-9[\]",\s-]+$/)
    assert.throws(() => JSON.parse(text))
    assert.deepEqual(text.trim().split(/\r?\n/).map(JSON.parse), expected)
  }
  return submitted
}

export function formatSensitivity (size = 86) {
  const { rows, report } = allClients('c21', size)
  const submitted = renewalFiles()
  const misses = rows.filter(r => r.task === 'work-renewals' && r.grade === 'invalid_json')
  assert.deepEqual(misses.map(r => r.agent).sort(), Object.keys(submitted).sort())
  for (const row of misses) assert.ok(row.status === 'ok' && !row.over && row.input + row.output <= row.budget)
  return [...pair, ...others].map(agent => {
    const all = report.results.find(r => r.domain === 'all' && r.agent === agent)
    const alt = all.passed + Number(Object.hasOwn(submitted, agent))
    return table([labels[agent], score(all), alt + '/' + all.samples, pretty(all.requests)])
  }).join('\n')
}

// Retain the strict score. Only credit canonical strings for the outline
// (e.g. "2.1", never "2.10" or "02") and independently verified JSONL.
function outlineFiles (build) {
  const raw = readFileSync(new URL('outline-formats.json', root))
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.equal(createHash('sha256').update(raw).digest('hex'), manifest.outlineFormats)
  const proof = JSON.parse(raw)
  assert.ok(Object.hasOwn(proof, build))
  let section = 0, sub = 0
  assert.equal(proof.levels.length, 14)
  const expected = proof.levels.map(level => {
    if (level === 'H') {
      sub = 0
      return String(++section)
    }
    assert.ok(section > 0 && level === 'S')
    return section + '.' + (++sub)
  })
  const submitted = { ...proof.shared, ...proof[build] }
  for (const text of Object.values(submitted)) {
    assert.match(text, /^[0-9[\]",\s.]+$/)
    assert.deepEqual(JSON.parse(text), expected)
  }
  return submitted
}

export function formatBounds (build = 'c21', size = 86) {
  assert.ok(size === 86 || size === 100)
  const { rows, report } = allClients(build, size)
  const renewals = renewalFiles(build)
  const outline = outlineFiles(build)
  for (const [task, grade, proof] of [
    ['cell-43406', 'value', outline], ['work-renewals', 'invalid_json', renewals]
  ]) {
    const misses = rows.filter(r => r.task === task && r.grade === grade)
    assert.deepEqual(misses.map(r => r.agent).sort(), Object.keys(proof).sort())
    for (const r of misses) assert.ok(r.status === 'ok' && !r.over && r.input + r.output <= r.budget)
  }
  return [...pair, ...others].map(agent => {
    const all = report.results.find(r => r.domain === 'all' && r.agent === agent)
    const jsonl = Number(Object.hasOwn(renewals, agent))
    const strings = Number(Object.hasOwn(outline, agent))
    return table([labels[agent], ...[0, jsonl, strings, jsonl + strings].map(n => (all.passed + n) + '/' + all.samples)])
  }).join('\n')
}

// Total usage weights long tasks more heavily. Expose the distribution and
// how much was already cached on the first request of each fresh workspace.
// A separate workspace or session does not guarantee an empty provider cache.
export function efficiencyTable (build, size = 86) {
  const { rows } = allClients(build, size)
  function hit (steps) {
    const sum = field => steps.reduce((n, s) => n + s[field], 0)
    return steps.length ? (100 * sum('cached') / sum('input')).toFixed(2) + '%' : '—'
  }
  return [...pair, ...others].map(agent => {
    const group = rows.filter(r => r.agent === agent)
    const tokens = group.map(r => r.input + r.output).sort((a, b) => a - b)
    const rank = pct => pretty(tokens[Math.ceil(tokens.length * pct / 100) - 1])
    const first = group.map(r => r.steps[0])
    const later = group.flatMap(r => r.steps.slice(1))
    const output = group.reduce((n, r) => n + r.output, 0)
    const uncached = group.reduce((n, r) => n + r.input - r.cached, 0)
    return table([labels[agent], rank(50), rank(90), rank(100), hit(first), hit(later), pretty(output), pretty(output + uncached)])
  }).join('\n')
}

// Each row points back to the original request-level record. Keep the
// validity of the artifact and passing within budget as separate fields.
export function comparisonCsv (build, size = 86) {
  const { rows } = allClients(build, size)
  const order = [...pair, ...others]
  const csv = ['task,domain,agent,client,model,repeat,passed,status,grade,stop_reason,tokens,input,output,cached_input,uncached_input,cache_percent,requests,elapsed_ms,source']
  rows.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : order.indexOf(a.agent) - order.indexOf(b.agent)))
  for (const r of rows) {
    const assigned = pair.includes(r.agent)
    const cohort = ['paired', 'transfer', 'holdout', 'workflow', 'public', 'release']
      .find(id => trials[id + '-' + build]?.[0].includes(r.task))
    assert.ok(cohort)
    const file = assigned ? cohort + '-' + build + '.jsonl'
      : cohort === 'paired' ? '../agent-matrix-26-2026-12-26.jsonl' : cohort + '-peers.jsonl'
    const client = r.agent === 'worldbase' ? 'WorldBase ' + build.toUpperCase() : labels[r.agent]
    const total = r.input + r.output
    const values = [r.task, r.domain, r.agent, client, r.model, r.repeat, Number(passed(r)), r.status,
      r.grade, r.stopReason ?? '', total, r.input, r.output, r.cached, r.input - r.cached,
      (100 * r.cached / r.input).toFixed(2), r.requests, r.elapsedMs, file]
    assert.ok(values.every(x => !/^[=+@-]|[,"\r\n]/.test(String(x))))
    csv.push(values.join(','))
  }
  return csv.join('\n') + '\n'
}

export function summaryLines (name, rows = records(name), byRepeat = false) {
  verify(name, rows)
  const [, repeats, agents] = trials[name]
  const lines = []
  const groups = byRepeat ? Array.from({ length: repeats }, (_, i) => i + 1) : [null]
  for (const repeat of groups) {
    const subset = repeat === null ? rows : rows.filter(r => r.repeat === repeat)
    const { results } = summarize(subset)
    const label = name + (repeat === null ? '' : ' #' + repeat)
    for (const agent of agents) {
      const read = domain => results.find(r => r.agent === agent && r.domain === domain)
      const all = read('all')
      const parts = [label, labels[agent], score(all), pretty(all.tokens),
        (all.cacheHitRate * 100).toFixed(2) + '%', pretty(all.uncachedInput), pretty(all.output)]
      lines.push(table(parts))
    }
  }
  return lines.join('\n')
}

// The workbook reader and its locked transitive dependencies ship together.
const sourcePath = /^harness-rs\/(?:crates\/(?:[a-z_-]+\/)+[a-z0-9_-]+\.rs|crates\/(?:docs|tools)\/Cargo\.toml|Cargo\.(?:toml|lock))$/

// Check the restored source itself, including files left untouched by later
// increments. The compiler and OS may still affect the binary digest.
export function verifySource (build, directory) {
  const { sourcePatches } = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.ok(Object.hasOwn(sourcePatches, build), 'Unknown build')
  assert.ok(directory, 'Provide the root containing harness-rs')
  const files = {}
  for (const [id, patch] of Object.entries(sourcePatches)) {
    Object.assign(files, patch.files)
    if (id === build) break
  }
  for (const [file, digest] of Object.entries(files)) {
    assert.match(file, sourcePath)
    const bytes = readFileSync(resolve(directory, file))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, file + ' differs from ' + build)
  }
  return Object.keys(files).length
}

// Each extension changed only the runner's adapter import. Check today's
// actual bytes first and reconstruct the two historical imports exactly.
function pinnedBytes (file, adapter = 'release') {
  // The historical 100-task cohorts predate the large-payload pipe fix.
  if (file === 'scripts/agent-matrix/humaneval.py') {
    return gunzipSync(readFileSync(new URL('humaneval-v1.py.gz', root)), { maxOutputLength: 100000 })
  }
  const bytes = readFileSync(new URL('../../' + file, import.meta.url))
  if (file !== 'scripts/agent-matrix/run.mjs' || adapter === 'release') return bytes
  const from = "from './release.mjs'"
  assert.equal(bytes.toString().split(from).length, 2)
  return Buffer.from(bytes.toString().replace(from, "from './" + adapter + ".mjs'"))
}

// Keep the initial transport error so both first-launch and first fully
// metered results can be reproduced. Never impute zero usage or retry a
// completed, metered miss.
export function interruptions () {
  const bytes = readFileSync(new URL('interruptions.json', root))
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.interruptions)
  const seen = new Set()
  return JSON.parse(bytes).map(({ group, original }) => {
    const { task, agent, repeat, model, budget, maxOutput } = original
    const key = [group, task, agent, repeat].join('/')
    assert.ok(!seen.has(key))
    seen.add(key)
    assert.equal(original.status, 'error')
    assert.equal(original.failure, 'transport')
    assert.ok(['input', 'cached', 'output'].every(f => original[f] === null))
    assert.equal(original.steps.length, original.requests)
    assert.ok(original.steps.some(step => !Number.isSafeInteger(step.input)))
    const replacement = records(group).filter(r => r.task === task && r.agent === agent && r.repeat === repeat)
    assert.equal(replacement.length, 1)
    const [retry] = replacement
    assert.deepEqual([retry.model, retry.budget, retry.maxOutput], [model, budget, maxOutput])
    return { group, original, retry }
  })
}

export function audit () {
  interruptions()
  const names = Object.keys(trials)
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.equal(manifest.algorithm, 'SHA-256')
  const grader = readFileSync(new URL('humaneval.py', import.meta.url))
  assert.deepEqual(manifest.graderV2, {
    digest: createHash('sha256').update(grader).digest('hex'),
    trials: names.filter(name => name === 'order-c32' || Number(name.split('-c').at(-1)) >= 34).sort()
  })
  assert.notEqual(manifest.graderV2.digest, manifest.releaseSources['scripts/agent-matrix/humaneval.py'])
  assert.equal(manifest.base, '3d21843765511c496d62556a01118ff23f89d442')
  assert.deepEqual(Object.keys(manifest.archives).sort(), ['quix.tar.gz', 'ss.tar.gz'])
  for (const digest of Object.values(manifest.archives)) assert.match(digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(manifest.releaseArchives, {
    'he.jsonl.gz': 'b796127e635a67f93fb35c04f4cb03cf06f38c8072ee7cee8833d7bee06979ef',
    'mbpp.json': 'ca95deaa9a01ef0a6f439f88bcf0dd3db3563d22f22aad6cae04ebb9a8d8c8e9'
  })
  assert.deepEqual(Object.keys(manifest.releaseSources).sort(), [
    'agents.mjs', 'humaneval.py', 'mbpp.py', 'relay.mjs', 'release.mjs', 'release.py',
    'run.mjs', 'summary.mjs', 'task-packs.mjs'
  ].map(name => 'scripts/agent-matrix/' + name))
  for (const [file, digest] of Object.entries(manifest.releaseSources)) {
    assert.equal(createHash('sha256').update(pinnedBytes(file)).digest('hex'), digest, file + ' changed')
  }
  const chain = ['c21', 'c23', 'c24', 'c25', 'c26', 'c27', 'c28', 'c29', 'c30', 'c31', 'c32', 'c33', 'c34', 'c35', 'c36', 'c37', 'c38', 'c39', 'c40', 'c41', 'c42', 'c43', 'c44', 'c45', 'c46', 'c47', 'c48', 'c49', 'c50', 'c51', 'c52', 'c53', 'c54', 'c55', 'c56', 'c57', 'c58', 'c59', 'c60', 'c61', 'c62', 'c63', 'c64', 'c65', 'c66', 'c67', 'c68', 'c69', 'c70', 'c71', 'c72', 'c73', 'c74', 'c75', 'c76', 'c77', 'c78', 'c79', 'c80', 'c81', 'c82', 'c83', 'c84', 'c85', 'c86', 'c87', 'c88', 'c89', 'c90', 'c91', 'c92', 'c93', 'c94', 'c95', 'c96']
  assert.deepEqual(Object.keys(manifest.sourcePatches), chain)
  for (const [id, patch] of Object.entries(manifest.sourcePatches)) {
    assert.equal(patch.from, chain[chain.indexOf(id) - 1] ?? 'base')
    const bytes = readFileSync(new URL(id + '.patch.gz', root))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), patch.compressed)
    const raw = gunzipSync(bytes, { maxOutputLength: 1000000 })
    assert.equal(createHash('sha256').update(raw).digest('hex'), patch.uncompressed)
    const changed = [...raw.toString().matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map(([, a, b]) => {
      assert.equal(a, b)
      assert.match(a, sourcePath)
      assert.match(patch.files[a], /^[0-9a-f]{64}$/)
      return a
    })
    assert.deepEqual(changed, Object.keys(patch.files))
  }
  renewalFiles()
  outlineFiles('c21')
  for (const build of chain.slice(2)) {
    assert.match(manifest.binaries[build.toUpperCase()], /^[0-9a-f]{64}$/)
    assert.match(manifest.binaries[build.toUpperCase() + '-desktop'], /^[0-9a-f]{64}$/)
  }
  assert.deepEqual(Object.keys(manifest.c24Sources).sort(), [
    'apps/electron/scripts/eval-desktop-proxy.mjs', 'harness-rs/crates/core/tests/harness_eval.rs',
    ...['agents.mjs', 'desktop.mjs', 'public_cases.py', 'relay.mjs', 'run-desktop.mjs',
      'run.mjs', 'summary.mjs', 'task-packs.mjs', 'tasks.mjs'].map(name => 'scripts/agent-matrix/' + name)
  ])
  for (const [file, digest] of Object.entries(manifest.c24Sources)) {
    const bytes = pinnedBytes(file, 'task-packs')
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, file + ' changed')
  }
  for (const [pins, files] of [
    [manifest.holdoutSources, ['holdout.mjs', 'humaneval.py', 'mbpp.py']],
    [manifest.workflowSources, ['workflow.mjs', 'workflow.py']],
    [manifest.publicSources, ['public_cases.py', 'run.mjs', 'task-packs.mjs']],
    [manifest.c21Sources, ['agents.mjs', 'contracts.py', 'crosschecks.mjs', 'extra_sheets.py', 'gemini-wire.mjs',
      'gemini.mjs', 'holdout.mjs', 'humaneval.py', 'kimi.mjs', 'mbpp.py', 'native.mjs', 'native_check.py',
      'qwen.mjs', 'relay.mjs', 'run.mjs', 'sheets.py', 'summary.mjs', 'tasks.mjs', 'transfer.mjs',
      'workflow.mjs', 'workflow.py', 'zcode.mjs']]
  ]) {
    const pinned = files.map(file => 'scripts/agent-matrix/' + file)
    if (pins === manifest.c21Sources) pinned.unshift('docs/evals/agent-matrix-26-2026-12-26.jsonl')
    assert.deepEqual(Object.keys(pins).sort(), pinned)
    for (const file of pinned) {
      const bytes = pinnedBytes(file, pins === manifest.c21Sources ? 'tasks' : 'task-packs')
      assert.equal(createHash('sha256').update(bytes).digest('hex'), pins[file], file + ' changed')
    }
  }
  assert.deepEqual(Object.keys(manifest.records).sort(), [...names].sort())
  for (const name of names) {
    if (!trials[name][2].some(id => ['worldbase', 'baseline'].includes(id))) continue
    const build = name.split('-').at(-1)
    assert.match(manifest.binaries[build === 'before' ? 'V25' : build.toUpperCase()], /^[0-9a-f]{64}$/)
  }
  assert.deepEqual(readdirSync(root).filter(n => n.endsWith('.jsonl')).sort(), names.map(n => n + '.jsonl').sort())
  return names.map(name => summaryLines(name)).join('\n')
}

if (process.argv[1] === import.meta.filename && process.argv[2] === '--verify-source') {
  audit()
  console.log(verifySource(process.argv[3], process.argv[4]), 'source files verified')
} else if (process.argv[1] === import.meta.filename && process.argv[2] === '--csv') {
  audit()
  process.stdout.write(comparisonCsv(process.argv[3], Number(process.argv[4] || 86)))
} else if (process.argv[1] === import.meta.filename && process.argv[2] === '--clients') {
  audit()
  const size = Number(process.argv[3] || 86)
  const build = process.argv[4] || 'c21'
  console.log(allClients(build, size).table)
  console.log()
  console.log(outcomes(build, size))
  console.log()
  console.log(efficiencyTable(build, size))
  if (size >= 86) console.log('\n' + formatBounds(build, size))
  else if (build === 'c21') console.log('\n' + formatSensitivity(size))
} else if (process.argv[1] === import.meta.filename) {
  console.log(audit())
  for (const name of Object.keys(trials).filter(name => /^holdout-c\d+$/.test(name))) {
    const build = name.split('-').at(-1)
    const sizes = [62]
    if (Object.hasOwn(trials, 'workflow-' + build)) sizes.push(70)
    if (Object.hasOwn(trials, 'public-' + build)) sizes.push(86)
    if (Object.hasOwn(trials, 'release-' + build)) sizes.push(100)
    for (const size of sizes) {
      for (const repeat of [false, true]) {
        const { report, table } = pairedSummary(build, repeat, size)
        console.log(build, size + ' tasks', repeat ? 'all attempts' : 'first attempts',
          report.piDelta, report.ok ? 'PASS' : report.checks)
        console.log(table)
      }
    }
  }
  for (const [name, [, repeats, agents]] of Object.entries(trials)) {
    if (agents.includes('pi')) {
      if (repeats > 1) console.log(summaryLines(name, records(name), true))
      const report = verify(name, records(name))
      console.log(name, report.piDelta, report.ok ? 'PASS' : report.checks)
    }
  }
}
