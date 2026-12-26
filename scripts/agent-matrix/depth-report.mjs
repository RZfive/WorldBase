import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { counts, eligible, ids, limits, queue } from './depth.mjs'
import { depthOffice } from './depth_office.mjs'
import { participants, passed, measured } from './hard.mjs'
import { checkMeter, frozenFiles, totals } from './hard-report.mjs'
import { model } from './relay.mjs'

export const folder = 'docs/evals/agent-depth-2026-12-26/'
const root = new URL('../../' + folder, import.meta.url)
const names = ['WorldBase', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code', 'Qwen Code', 'Kimi Code']
const number = n => n == null ? '—' : n.toLocaleString('en-US')
const files = [...frozenFiles.filter(f => f !== 'run-hard.mjs'), 'public_cases.py', 'depth.mjs', 'depth_office.mjs',
  'depth_code.py', 'reservations.py', 'run-depth.mjs']
const reasons = { scope: ['unexpected_file', 'invalid_file', 'invalid_encoding'], source_changed: ['input_changed'] }
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export function config () {
  return {
    model, limits, ids, counts, participants,
    archive: '331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f',
    sources: Object.fromEntries(files.map(f => [f, hash(readFileSync(new URL(f, import.meta.url)))]))
  }
}

function validateFeedback (task, r) {
  const { grade, feedback } = r
  if (grade === 'pass') return assert.ok(!Object.hasOwn(r, 'feedback'))
  assert.ok(Array.isArray(feedback) && feedback.length > 0 && feedback.length <= 4)
  assert.equal(feedback.length, new Set(feedback).size)
  if (Object.hasOwn(reasons, grade)) return assert.ok(feedback.length === 1 && reasons[grade].includes(feedback[0]))
  if (grade === 'tests') {
    assert.ok(Object.hasOwn(counts, task))
    if (feedback.length === 1 && ['suite', 'module_load'].includes(feedback[0])) return
    for (const item of feedback) assert.match(item, /^test_[A-Za-z0-9_]{1,180}$/)
    return
  }
  const office = depthOffice.find(t => t.id === task)
  const valid = office?.outputs ?? (task === 'reservations'
    ? ['changes.py', 'loads.py', 'calendar_store.py'] : [task.slice(5).replaceAll('-', '_') + '.py'])
  const seen = new Set()
  const grades = feedback.map(item => {
    const [name, why, ...rest] = item.split('/')
    assert.ok(!rest.length && valid.includes(name) && !seen.has(name))
    seen.add(name)
    if (why === 'missing') return why
    assert.ok(office)
    if (why === 'invalid_json') {
      assert.ok(name.endsWith('.json'))
      return why
    }
    assert.match(why, /^(?:length|value|row-[1-9]\d*)$/)
    return 'value'
  })
  assert.equal(grade, grades.includes('missing') ? 'missing' : grades[0])
}

export function checkRows (rows, agents = participants, partial = false) {
  const plan = queue(agents)
  if (!partial) assert.equal(rows.length, plan.length)
  assert.equal(model, 'deepseek-v4.1-flash')
  assert.deepEqual(limits, { budget: null, maxOutput: 32768, timeoutMs: 720000, requests: 10, attempts: 4 })
  for (const [i, job] of rows.entries()) {
    const { agent, attempts, task, domain, model: actual, ...rest } = job
    assert.deepEqual(rest, {})
    assert.deepEqual({ task, agent }, plan[i])
    assert.equal(domain, Object.hasOwn(counts, task) ? 'coding' : 'office')
    assert.equal(actual, model)
    assert.ok(Array.isArray(attempts) && attempts.length && attempts.length <= limits.attempts)
    for (const [index, r] of attempts.entries()) {
      checkMeter(agent, r, null, false, limits)
      if (r.over) assert.equal(r.requests, limits.requests)
      validateFeedback(task, r)
      assert.equal(index + 1 < attempts.length, eligible(r) && index + 1 < limits.attempts)
    }
  }
}

export function table (rows, agents = participants) {
  checkRows(rows, agents)
  return agents.map(agent => {
    const own = rows.filter(row => row.agent === agent)
    const t = totals(own)
    const first = domain => own.filter(x => x.domain === domain && passed(x.attempts[0])).length + '/4'
    const revised = own.filter(x => x.attempts.length > 1).length
    return '| ' + [names[participants.indexOf(agent)], first('coding'), first('office'), t.first + '/8',
      revised ? t.recovered + '/' + revised : '—', t.final + '/8', t.repairs,
      number(t.tokens), t.hitRate === null ? '—' : (100 * t.hitRate).toFixed(2) + '%'].join(' | ') + ' |'
  }).join('\n')
}

// A client can still lose a job with correct files if it never signals
// completion. Make terminal failures and the number of attempts explicit.
export function outcomes (rows, agents = participants) {
  checkRows(rows, agents)
  return agents.map(agent => {
    const own = rows.filter(row => row.agent === agent)
    const values = ids.map(id => {
      const { attempts } = own.find(r => r.task === id)
      const terminal = attempts.at(-1)
      if (passed(terminal)) return String(attempts.length)
      const reason = terminal.status === 'ok' ? terminal.grade : terminal.status
      return attempts.length + ' × ' + reason
    })
    return '| ' + [names[participants.indexOf(agent)], ...values].join(' | ') + ' |'
  }).join('\n')
}

export function progression (rows) {
  // Count tasks already accepted by submission k. Jobs that stopped early
  // remain in the denominator, including those with missing usage.
  assert.ok(rows.length > 0)
  for (const { attempts } of rows) {
    assert.ok(attempts.length > 0 && attempts.length <= limits.attempts)
    assert.ok(!attempts.slice(0, -1).some(passed))
  }
  const wins = rows.filter(r => passed(r.attempts.at(-1)))
  return Array.from({ length: limits.attempts }, (_, i) => wins.filter(r => r.attempts.length <= i + 1).length)
}

export function byRound (rows, agents = participants) {
  checkRows(rows, agents)
  return agents.map(agent => {
    const own = rows.filter(row => row.agent === agent)
    const t = totals(own)
    const duration = own.map(r => r.attempts.reduce((n, a) => n + a.elapsedMs, 0)).sort((a, b) => a - b)
    const median = (duration[3] + duration[4]) / 2000
    return '| ' + [names[participants.indexOf(agent)], ...progression(own), t.requests,
      number(t.extraTokens), t.unmetered, median.toFixed(1)].join(' | ') + ' |'
  }).join('\n')
}

export function csv (rows, agents = participants) {
  checkRows(rows, agents)
  const lines = ['agent,task,domain,attempt,status,grade,failed_checks,passed,requests,input,cached,output,total,elapsed_ms']
  for (const { agent, task, domain, attempts } of rows) {
    for (const [i, r] of attempts.entries()) {
      lines.push([agent, task, domain, i + 1, r.status, r.grade, r.feedback?.join('|'), Number(passed(r)),
        r.requests, r.input, r.cached, r.output, measured(r) ? r.input + r.output : null, r.elapsedMs].join(','))
    }
  }
  return lines.join('\n') + '\n'
}

export function audit (build) {
  const { binaries, records, ...lock } = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.deepEqual(lock, config())
  assert.match(build, /^c\d+$/)
  const history = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  assert.match(binaries[build], /^[0-9a-f]{64}$/)
  assert.equal(binaries[build], history.binaries[build.toUpperCase()])
  const read = file => {
    const bytes = readFileSync(new URL(file, root))
    assert.equal(hash(bytes), records[file])
    return bytes.toString()
  }
  const first = Object.keys(binaries)[0]
  const rows = read(first + '.jsonl').trim().split('\n').map(JSON.parse)
  checkRows(rows)
  if (build !== first) {
    const saved = read(build + '.jsonl').trim().split('\n').map(JSON.parse)
    checkRows(saved, ['worldbase', 'pi'])
    for (const r of saved) rows[rows.findIndex(x => x.task === r.task && x.agent === r.agent)] = r
  }
  assert.equal(read('comparison-' + build + '.csv'), csv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit(process.argv[2] || 'c36')
  console.log([table(rows), byRound(rows), outcomes(rows)].join('\n\n'))
}
