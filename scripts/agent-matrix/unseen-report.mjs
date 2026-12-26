import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { measured, participants, passed } from './hard.mjs'
import { checkMeter } from './hard-report.mjs'
import { model } from './relay.mjs'
import { ids, jsChecks, schedule, settings } from './unseen.mjs'

export const folder = 'docs/evals/agent-unseen-2026-12-26/'
const root = new URL('../../' + folder, import.meta.url)
const names = ['WorldBase', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code', 'Qwen Code', 'Kimi Code']
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const files = ['run-unseen.mjs', 'unseen.mjs', 'unseen.py', 'unseen_sandbox.py', 'unseen-js.cjs',
  'hard.mjs', 'hard_office.mjs', 'hard_code.py', 'hard_projects.py', 'humaneval.py', 'sheets.py', 'public_cases.py',
  'agents.mjs', 'relay.mjs', 'tasks.mjs', 'summary.mjs', 'zcode.mjs', 'qwen.mjs', 'kimi.mjs', 'gemini.mjs', 'gemini-wire.mjs']
const fileGrades = ['pass', 'value', 'invalid_json', 'missing']
const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0)
const number = n => n == null ? '—' : n.toLocaleString('en-US')

export function config () {
  return {
    model, settings, ids, jsChecks, participants,
    archives: {
      'polyglot.tar.gz': '331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f',
      'ss.tar.gz': 'd5f97936a348aa84bbd4db818fc261adee1aa0429e21080b3157f98737da50d4'
    },
    sources: Object.fromEntries(files.map(f => [f, hash(readFileSync(new URL(f, import.meta.url)))]))
  }
}

export function verify (rows) {
  const plan = schedule()
  assert.equal(rows.length, 108)
  assert.equal(settings.attempts, 1)
  for (const [i, r] of rows.entries()) {
    const { task, domain, agent, model: used, files, ...usage } = r
    assert.deepEqual({ task, agent }, plan[i])
    assert.equal(domain, task.startsWith('js-') ? 'coding' : 'office')
    assert.equal(used, model)
    assert.ok(!Object.hasOwn(usage, 'feedback'))
    checkMeter(agent, usage, settings.budget)
    if (domain === 'coding' || ['scope', 'source_changed'].includes(r.grade)) {
      assert.equal(files, undefined)
      assert.ok(['scope', 'source_changed', 'tests', 'pass', 'missing'].includes(r.grade))
    } else {
      assert.equal(files.length, 3)
      assert.ok(files.every(v => fileGrades.includes(v)))
      const expected = files.includes('missing') ? 'missing' : files.find(v => v !== 'pass') ?? 'pass'
      assert.equal(r.grade, expected)
    }
  }
}

export function stats (rows, agent) {
  const group = rows.filter(r => r.agent === agent)
  const wins = group.filter(passed)
  const known = group.every(measured)
  const input = known ? sum(group, 'input') : null
  const cached = known ? sum(group, 'cached') : null
  const output = known ? sum(group, 'output') : null
  return {
    coding: wins.filter(r => r.domain === 'coding').length,
    office: wins.filter(r => r.domain === 'office').length,
    files: group.flatMap(r => r.files ?? []).filter(g => g === 'pass').length,
    count: wins.length, requests: sum(group, 'requests'), input, cached, output,
    tokens: known ? input + output : null, hitRate: input ? cached / input : null,
    misses: group.filter(r => !passed(r)).map(r => r.task)
  }
}

export function table (rows) {
  verify(rows)
  return participants.map((agent, i) => {
    const r = stats(rows, agent)
    return '| ' + [names[i], r.coding + '/6', r.office + '/6', r.files + '/18', r.count + '/12',
      number(r.tokens), r.hitRate === null ? '—' : (100 * r.hitRate).toFixed(2) + '%'].join(' | ') + ' |'
  }).join('\n')
}

export function misses (rows) {
  verify(rows)
  return participants.map((agent, i) => {
    const s = stats(rows, agent)
    const list = rows.filter(r => r.agent === agent && !passed(r)).map(r =>
      '`' + r.task + '` (' + (r.status === 'ok' ? r.grade : r.status) + ')')
    return '| ' + [names[i], s.requests, number(s.input), number(s.cached), number(s.output),
      list.join('、') || '—'].join(' | ') + ' |'
  }).join('\n')
}

export function csv (rows) {
  verify(rows)
  const header = 'task,domain,agent,pass,status,grade,book1,book2,book3,requests,input,cached,output,tokens,elapsed_ms'
  return [header, ...rows.map(r => [r.task, r.domain, r.agent, Number(passed(r)), r.status, r.grade,
    ...r.files ?? [null, null, null], r.requests, r.input, r.cached, r.output, measured(r) ? r.input + r.output : null,
    r.elapsedMs].join(','))].join('\n') + '\n'
}

export function audit () {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.deepEqual(manifest.config, config())
  const history = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  assert.match(manifest.build, /^c\d+$/)
  assert.match(manifest.binary, /^[a-f0-9]{64}$/)
  assert.equal(manifest.binary, history.binaries[manifest.build.toUpperCase()])
  const bytes = readFileSync(new URL('first.jsonl', root))
  assert.equal(hash(bytes), manifest.records)
  const rows = bytes.toString().trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(readFileSync(new URL('comparison.csv', root), 'utf8'), csv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit()
  if (process.argv[2] === '--csv') process.stdout.write(csv(rows))
  else console.log(table(rows) + '\n\n' + misses(rows))
}
