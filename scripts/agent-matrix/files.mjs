// BigCodeBench-Hard Complete, local subset. Independent of the scored office,
// JS, and two repair cohorts. Keep tests and reference code in the parent.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { measured, participants, passed } from './hard.mjs'
import { checkMeter } from './hard-report.mjs'
import { model } from './relay.mjs'
import { data } from './tasks.mjs'

export const folder = 'docs/evals/agent-files-2026-12-26/'
export const settings = Object.freeze({ attempts: 1, budget: null, requests: 10, maxOutput: 32768, timeoutMs: 720000 })
export const ids = [19, 454, 765, 771, 777, 800, 854, 906, 928, 963, 988].map(i => 'bcb-' + i)
const root = new URL('../../' + folder, import.meta.url)
const adapter = join(import.meta.dirname, 'file_tasks.py')
const sources = ['file_tasks.py', 'file_sandbox.py', 'humaneval.py', 'files.mjs', 'run-files.mjs',
  'agents.mjs', 'relay.mjs', 'tasks.mjs', 'summary.mjs', 'zcode.mjs', 'qwen.mjs', 'kimi.mjs',
  'gemini.mjs', 'gemini-wire.mjs', 'hard.mjs', 'hard_office.mjs']
const names = ['WorldBase', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code', 'Qwen Code', 'Kimi Code']
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export function config () {
  return {
    model, participants, ids, settings, checks: 65,
    data: 'bigcode/bigcodebench-hard', split: 'v0.1.4', revision: '298d2cc7b96612e15e47313c3603ee124cee0c1f',
    excluded: ['bcb-971'], sources: Object.fromEntries(sources.map(k => [k, digest(readFileSync(new URL(k, import.meta.url)))]))
  }
}

export function fixtures () {
  const r = spawnSync('python3', [adapter, 'prepare', data], { encoding: 'utf8', timeout: 10000 })
  if (r.status) throw new Error('Check the two BigCodeBench-Hard v0.1.4 pages')
  const tasks = JSON.parse(r.stdout)
  assert.deepEqual(tasks.map(t => t.id), ids)
  assert.equal(tasks.reduce((n, t) => n + t.checks, 0), 65)
  for (const task of tasks) {
    assert.deepEqual(Object.keys(task.files), ['solution.py'])
    assert.equal(task.domain, 'coding')
  }
  return tasks
}

export function grade (task, workspace, capture = () => {}) {
  assert.ok(ids.includes(task))
  const files = readdirSync(workspace)
  if (!files.length) return 'missing'
  if (files.length !== 1 || files[0] !== 'solution.py') return 'scope'
  const path = join(workspace, files[0])
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return 'scope'
  const bytes = readFileSync(path)
  if (!bytes.equals(Buffer.from(bytes.toString()))) return 'scope'
  const run = spawnSync('python3', [adapter, 'check', data, task], {
    input: bytes, timeout: 12000, maxBuffer: 4096, killSignal: 'SIGKILL'
  })
  if (run.status === 0) return 'pass'
  if (run.status !== 1) throw new Error('File test infrastructure failed')
  capture(bytes)
  return 'tests'
}

export function schedule () {
  return ids.flatMap((task, i) => participants.map((_, j) =>
    ({ task, agent: participants[(i + j) % participants.length] })))
}

export function check (rows, partial = false) {
  const plan = schedule()
  assert.equal(plan.length, 99)
  if (!partial) assert.equal(rows.length, plan.length)
  for (const [index, { task, agent, model: used, domain, ...r }] of rows.entries()) {
    assert.equal(domain, 'coding')
    assert.equal(used, model)
    assert.deepEqual({ task, agent }, plan[index])
    assert.ok(!Object.hasOwn(r, 'feedback'))
    assert.ok(['missing', 'scope', 'tests', 'pass'].includes(r.grade))
    checkMeter(agent, r, null, false, settings)
    if (r.over) assert.equal(r.requests, settings.requests)
  }
}

export function csv (rows) {
  check(rows)
  return ['agent,task,pass,status,grade,requests,input,cached,output,total,elapsed_ms',
    ...rows.map(r => [r.agent, r.task, Number(passed(r)), r.status, r.grade, r.requests,
      r.input, r.cached, r.output, measured(r) ? r.input + r.output : null, r.elapsedMs].join(','))].join('\n') + '\n'
}

export function table (rows) {
  check(rows)
  return participants.map((name, i) => {
    const group = rows.filter(r => r.agent === name)
    const sum = k => group.reduce((n, r) => n + r[k], 0)
    const known = group.every(measured)
    const misses = group.filter(r => !passed(r)).map(r => r.task.slice(4) + ' (' + (r.status === 'ok' ? r.grade : r.status) + ')')
    return '| ' + [names[i], group.filter(passed).length + '/11', group.filter(r => r.grade === 'pass').length,
      sum('requests'), known ? (sum('input') + sum('output')).toLocaleString('en-US') : '—',
      known ? (100 * sum('cached') / sum('input')).toFixed(2) + '%' : '—', misses.join(', ') || '—'].join(' | ') + ' |'
  }).join('\n')
}

export function audit () {
  const read = name => readFileSync(new URL(name, root))
  const lock = JSON.parse(read('manifest.json'))
  assert.deepEqual(lock.config, config())
  assert.match(lock.build, /^c[1-9][0-9]*$/)
  assert.match(lock.binary, /^[0-9a-f]{64}$/)
  const history = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(history.binaries[lock.build.toUpperCase()], lock.binary)
  const raw = read('first.jsonl')
  assert.equal(digest(raw), lock.records)
  const rows = raw.toString().trimEnd().split('\n').map(JSON.parse)
  assert.equal(csv(rows), read('comparison.csv').toString())
  return rows
}

if (process.argv[1] === import.meta.filename) console.log(table(audit()))
