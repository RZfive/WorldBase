import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { canRevise, challengeIds, codeChecks, measured, participants, passed, policy } from './hard.mjs'
import { hardOffice } from './hard_office.mjs'
import { model } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'

export const folder = 'docs/evals/agent-challenge-2026-12-26/'
const base = new URL('../../' + folder, import.meta.url)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const clients = {
  worldbase: 'WorldBase', pi: 'Pi', opencode: 'OpenCode', zcode: 'ZCode CLI', codex: 'Codex CLI',
  gemini: 'Gemini CLI', kilo: 'Kilo Code', qwen: 'Qwen Code', kimi: 'Kimi Code'
}
const fields = ['input', 'output', 'cached']
const allowed = new Set(['status', 'budget', 'elapsedMs', ...fields, 'requests', 'steps', 'maxOutput',
  'over', 'grade', 'stopReason', 'failure', 'feedback'])
const signals = new Set(['localSums', 'localChange', 'localVersions', 'outputReview', 'groupComparison', 'read', 'write',
  'finishTask', 'writeReference', 'lengthRecovery', 'finishReminder', 'orderChecks', 'rowComparison',
  'keyFieldComparison', 'localIntervals', 'officeReadback'])
const count = n => Number.isSafeInteger(n) && n >= 0
const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0)
const rate = value => value === null ? '—' : (100 * value).toFixed(2) + '%'
const num = value => value === null ? '—' : value.toLocaleString('en-US')

function checkFeedback (r, row) {
  if (r.grade === 'pass') return assert.ok(!Object.hasOwn(r, 'feedback'))
  assert.equal(typeof r.feedback, 'string')
  if (r.grade === 'scope') return assert.ok(['invalid_encoding', 'invalid_file', 'unexpected_file'].includes(r.feedback))
  if (r.grade === 'source_changed') return assert.equal(r.feedback, 'input_changed')
  if (r.grade === 'tests') {
    assert.equal(row.domain, 'coding')
    return assert.match(r.feedback, /^(?:test_[A-Za-z0-9_]{1,180}|suite|module_load)$/)
  }
  const [name, reason, ...extra] = r.feedback.split('/')
  assert.equal(extra.length, 0)
  if (row.domain === 'office') assert.ok(hardOffice.find(t => t.id === row.task).outputs.includes(name))
  else {
    assert.equal(r.grade, 'missing')
    assert.match(name, /^[A-Za-z0-9_]+\.py$/)
  }
  if (r.grade === 'value') assert.match(reason, /^(?:value|length|row-[1-9]\d*)$/)
  else {
    assert.ok(['invalid_json', 'missing'].includes(r.grade))
    assert.equal(reason, r.grade)
  }
}

function checkAttempt (row, r, budget) {
  checkFeedback(r, row)
  checkMeter(row.agent, r, budget)
}

// Native Office runs use the same per-submission envelope but grade three
// independent packages. Keep their additional flags out of the CLI ledger.
export function checkMeter (agent, r, budget, native = false, limits = policy) {
  const cap = budget ?? Infinity
  assert.ok(Object.keys(r).every(k => allowed.has(k)))
  assert.equal(r.budget, budget)
  assert.equal(r.maxOutput, limits.maxOutput)
  assert.equal(typeof r.over, 'boolean')
  assert.ok(count(r.elapsedMs))
  assert.ok(['ok', 'timeout', 'incomplete', 'budget', 'error'].includes(r.status))
  if (r.status === 'timeout') assert.ok(r.elapsedMs >= limits.timeoutMs)
  else assert.ok(r.elapsedMs <= limits.timeoutMs)
  if (r.status === 'incomplete') assert.ok(incompleteReasons.has(r.stopReason))
  else assert.ok(!Object.hasOwn(r, 'stopReason'))
  if (r.status === 'budget' || r.input + r.output > cap) assert.ok(r.over)
  if (r.over) assert.ok(['budget', 'timeout'].includes(r.status))
  assert.ok(Array.isArray(r.steps) && r.steps.length > 0 && r.steps.length <= limits.requests)
  assert.equal(r.requests, r.steps.length)
  const protocol = agent === 'codex' ? 'responses' : agent === 'gemini' ? 'gemini-to-chat' : 'chat'
  const complete = measured(r)
  if (!complete) {
    assert.ok(['error', 'timeout'].includes(r.status))
    assert.match(r.failure, /^(transport|usage_missing|http_[45]\d\d)$/)
  }
  let used = 0
  for (const [i, step] of r.steps.entries()) {
    assert.equal(step.protocol, protocol)
    for (const [k, value] of Object.entries(step)) {
      if (signals.has(k) || (native && ['invalidOfficeInput', 'unmatchedDirectory', 'invalidOfficeType', 'slideCountDeclared'].includes(k))) {
        assert.equal(typeof value, 'boolean')
      } else if (k === 'finish') assert.ok(['max_tokens', 'stop', 'length', 'tool_calls', 'content_filter'].includes(value))
      else assert.ok(['protocol', 'http', ...fields].includes(k))
    }
    assert.ok(used < cap)
    if (complete || i < r.steps.length - 1) {
      assert.equal(step.http, 200)
      assert.ok(fields.every(k => count(step[k])))
      assert.ok(step.input > 0 && step.cached <= step.input && step.output <= limits.maxOutput)
      used += step.input + step.output
    } else {
      assert.ok(fields.some(k => step[k] == null))
      for (const k of [...fields, 'http']) assert.ok(step[k] == null || count(step[k]))
    }
  }
  for (const k of fields) {
    assert.equal(r[k], r.steps.every(s => count(s[k])) ? sum(r.steps, k) : null)
  }
}

export function verifyHard (records, agents = participants, ids = challengeIds) {
  assert.equal(model, 'deepseek-v4.1-flash')
  assert.deepEqual(policy, { budget: 180000, maxOutput: 16384, timeoutMs: 360000, requests: 10, attempts: 2 })
  const pending = new Set(agents.flatMap(agent => ids.map(id => agent + '/' + id)))
  assert.ok(pending.size > 0 && pending.size === agents.length * ids.length)
  for (const row of records) {
    assert.deepEqual(Object.keys(row).sort(), ['agent', 'attempts', 'domain', 'model', 'task'])
    const { agent, task, attempts } = row
    assert.ok(participants.includes(agent) && challengeIds.includes(task))
    assert.ok(pending.delete(agent + '/' + task), 'Duplicate or unknown ' + agent + '/' + task)
    assert.equal(row.model, model)
    assert.equal(row.domain, Object.hasOwn(codeChecks, task) ? 'coding' : 'office')
    assert.ok(Array.isArray(attempts) && attempts.length > 0)
    const [first, second] = attempts
    checkAttempt(row, first, policy.budget)
    assert.equal(attempts.length, canRevise(first) ? 2 : 1)
    if (second) checkAttempt(row, second, policy.budget - first.input - first.output)
  }
  assert.deepEqual([...pending], [])
}

export function totals (rows) {
  const submissions = rows.flatMap(r => r.attempts)
  const known = submissions.every(measured)
  const wins = rows.filter(r => passed(r.attempts.at(-1)))
  const subset = domain => wins.filter(r => r.domain === domain).length + '/' + rows.filter(r => r.domain === domain).length
  const input = known ? sum(submissions, 'input') : null
  const cached = known ? sum(submissions, 'cached') : null
  const output = known ? sum(submissions, 'output') : null
  return {
    size: rows.length, coding: subset('coding'), office: subset('office'),
    first: rows.filter(r => passed(r.attempts[0])).length, final: wins.length,
    repairs: submissions.length - rows.length, recovered: wins.filter(r => r.attempts.length > 1).length,
    tokens: known ? input + output : null, input, cached, output, hitRate: input ? cached / input : null,
    extraTokens: known ? rows.reduce((n, r) => n + r.attempts.slice(1).reduce((s, a) => s + a.input + a.output, 0), 0) : null,
    requests: sum(submissions, 'requests'), unmetered: submissions.filter(a => !measured(a)).length
  }
}

export function hardTable (rows, agents = participants) {
  verifyHard(rows, agents)
  return agents.map(agent => {
    const t = totals(rows.filter(r => r.agent === agent))
    return '| ' + [clients[agent], t.first + '/' + t.size, t.coding, t.office, t.final + '/' + t.size,
      t.repairs ? t.recovered + '/' + t.repairs : '—', num(t.tokens), rate(t.hitRate)].join(' | ') + ' |'
  }).join('\n')
}

// A correct artifact can still be late, over budget, or left in a run that
// never reached completion. Count it here without changing the acceptance rule.
export function hardBreakdown (rows, agents = participants) {
  verifyHard(rows, agents)
  return agents.map(agent => {
    const group = rows.filter(r => r.agent === agent)
    const t = totals(group)
    const last = group.map(r => r.attempts.at(-1))
    const artifacts = last.filter(r => r.grade === 'pass').length
    const first = domain => group.filter(r => r.domain === domain && passed(r.attempts[0])).length
    const repairs = group.flatMap(r => r.attempts.slice(1))
    const repairCost = repairs.every(measured) ? sum(repairs, 'input') + sum(repairs, 'output') : null
    const duration = group.map(r => sum(r.attempts, 'elapsedMs')).sort((a, b) => a - b)
    const seconds = p => (duration[Math.ceil(duration.length * p) - 1] / 1000).toFixed(1)
    return '| ' + [clients[agent], first('coding'), first('office'), artifacts, artifacts - t.final,
      seconds(0.5), seconds(0.9), t.requests, num(repairCost), t.unmetered].join(' | ') + ' |'
  }).join('\n')
}

export function hardCosts (rows, agents = participants) {
  verifyHard(rows, agents)
  return agents.map(agent => {
    const group = rows.filter(r => r.agent === agent)
    const t = totals(group)
    const stages = group.flatMap(r => r.attempts)
    const share = steps => rate(t.unmetered || !steps.length ? null : sum(steps, 'cached') / sum(steps, 'input'))
    const initial = stages.map(a => a.steps[0])
    const later = stages.flatMap(a => a.steps.slice(1))
    const miss = t.unmetered ? null : t.input - t.cached
    return '| ' + [clients[agent], num(t.input), num(t.cached), num(miss), num(t.output),
      share(initial), share(later), num(!t.final || t.unmetered ? null : Math.round(t.tokens / t.final))].join(' | ') + ' |'
  }).join('\n')
}

export function hardMisses (rows, agents = participants) {
  verifyHard(rows, agents)
  return agents.map(agent => {
    const bucket = status => rows.filter(r => r.agent === agent && status(r)).map(r => {
      const last = r.attempts.at(-1)
      const reason = last.status === 'ok' ? last.grade : last.status
      return '`' + r.task + '`' + (passed(last) ? '' : ' (' + reason + ')')
    }).join('、') || '—'
    return '| ' + [clients[agent], bucket(r => r.attempts.length > 1 && passed(r.attempts.at(-1))),
      bucket(r => !passed(r.attempts.at(-1)))].join(' | ') + ' |'
  }).join('\n')
}

export function hardCsv (rows, agents = participants) {
  verifyHard(rows, agents)
  const lines = ['agent,domain,task,attempt,status,grade,feedback,pass,requests,input,cached,output,total,elapsed_ms']
  for (const agent of agents) {
    for (const task of challengeIds) {
      const row = rows.find(r => r.agent === agent && r.task === task)
      for (const [i, a] of row.attempts.entries()) {
        lines.push([agent, row.domain, task, i + 1, a.status, a.grade, a.feedback, Number(passed(a)),
          a.requests, a.input, a.cached, a.output, measured(a) ? a.input + a.output : null, a.elapsedMs].join(','))
      }
    }
  }
  return lines.join('\n') + '\n'
}

export const frozenFiles = [
  'hard_code.py', 'hard_projects.py', 'humaneval.py', 'hard.mjs', 'hard_office.mjs', 'run-hard.mjs',
  'agents.mjs', 'relay.mjs', 'summary.mjs', 'tasks.mjs', 'zcode.mjs', 'gemini.mjs',
  'gemini-wire.mjs', 'qwen.mjs', 'kimi.mjs'
]

export function sourceDigest () {
  return Object.fromEntries(frozenFiles.map(f => [f, digest(readFileSync(new URL(f, import.meta.url)))]))
}

function auditManifest (build, directory, sources) {
  const locked = JSON.parse(readFileSync(new URL('manifest.json', directory)))
  assert.deepEqual(locked.sources, sources)
  assert.equal(locked.archive, '331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f')
  assert.deepEqual(locked.policy, policy)
  assert.deepEqual(locked.ids, challengeIds)
  assert.equal(locked.model, model)
  const history = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', base)))
  assert.deepEqual(readdirSync(directory).filter(n => n.endsWith('.jsonl')).sort(), Object.keys(locked.records).sort())
  assert.match(build, /^c\d+$/)
  assert.match(locked.binaries[build], /^[\da-f]{64}$/)
  assert.equal(locked.binaries[build], history.binaries[build.toUpperCase()])
  const read = name => {
    const bytes = readFileSync(new URL(name + '.jsonl', directory))
    assert.equal(digest(bytes), locked.records[name + '.jsonl'])
    return bytes.toString().trim().split(/\r?\n/).map(JSON.parse)
  }
  return read
}

// Keep the pilot reproducible with the grader it actually received. Its
// feedback and scores are never combined with the corrected comparison.
export function auditPilot () {
  const dir = new URL('pilot/', base)
  const sources = sourceDigest()
  const old = readFileSync(new URL('../agent-reliability-2026-12-26/humaneval-v1.py.gz', base))
  sources['humaneval.py'] = digest(gunzipSync(old, { maxOutputLength: 100000 }))
  const read = auditManifest('c32', dir, sources)
  const paired = participants.slice(0, 2)
  const rows = read('paired-c32')
  assert.equal(readFileSync(new URL('comparison-c32.csv', dir), 'utf8'), hardCsv(rows, paired))
  return rows
}

export function auditHard (build) {
  const read = auditManifest(build, base, sourceDigest())
  const first = read('paired-' + build)
  const peers = read('peers')
  verifyHard(first, participants.slice(0, 2))
  verifyHard(peers, participants.slice(2))
  const rows = [...first, ...peers]
  verifyHard(rows)
  assert.equal(readFileSync(new URL('comparison-' + build + '.csv', base), 'utf8'), hardCsv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const build = process.argv[2] || 'c34'
  const rows = build === 'pilot' ? auditPilot() : auditHard(build)
  const group = build === 'pilot' ? participants.slice(0, 2) : participants
  if (process.argv[3] === '--csv') process.stdout.write(hardCsv(rows, group))
  else {
    console.log(hardTable(rows, group))
    for (const agent of group) {
      const cohort = rows.filter(r => r.agent === agent)
      const t = totals(cohort)
      console.log(agent, { requests: t.requests, unmetered: t.unmetered, extraTokens: t.extraTokens,
        failed: cohort.filter(r => !passed(r.attempts.at(-1))).map(r => r.task) })
    }
  }
}

