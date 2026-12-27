// Evaluate repository navigation with identical tasks at two request limits.
// No headline score is pooled across budgets or builds.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { config as base, limits, stats } from './extended.mjs'
import { checkMeter } from './hard-report.mjs'
import { passed } from './hard.mjs'
import { digest, eligible, folder, ids } from './maintenance.mjs'
import { model } from './relay.mjs'

export const builds = ['c52', 'c53']
export const peers = ['pi', 'opencode']
export const groups = ['paired', 'extended']
export const directory = folder + 'navigation-c53/'
const root = new URL('../../' + directory, import.meta.url)
const read = name => readFileSync(new URL(name, root))
const protocol = group => limits(group).requests

export function schedule () {
  const jobs = []
  for (const [i, task] of ids.entries()) {
    for (const [j, group] of (i % 2 ? groups.toReversed() : groups).entries()) {
      for (const [k, build] of ((i + j) % 2 ? builds.toReversed() : builds).entries()) {
        const labels = [build, peers[(i + k) % 2]]
        if ((i + j + k) % 2) labels.reverse()
        for (const label of labels) jobs.push({ group, task, build, label,
          agent: builds.includes(label) ? 'worldbase' : label })
      }
    }
  }
  return jobs
}

export function config () {
  const history = JSON.parse(read('../../agent-reliability-2026-12-26/manifest.json'))
  const binaries = Object.fromEntries(builds.map(b => [b, history.binaries[b.toUpperCase()]]))
  for (const hash of Object.values(binaries)) assert.match(hash, /^[a-f0-9]{64}$/)
  const files = ['navigation.mjs', 'run-navigation.mjs', 'hard-report.mjs']
  return { model, binaries, jobs: schedule(), limits: groups.map(g => limits(g)),
    protocols: groups.map(g => base(g)),
    sources: Object.fromEntries(files.map(f => [f, digest(readFileSync(new URL(f, import.meta.url)))])) }
}

export function check (rows, signals, partial = false) {
  const jobs = schedule()
  assert.equal(rows.length % 2, 0)
  assert.ok(rows.length <= jobs.length)
  if (!partial) assert.equal(rows.length, jobs.length)
  assert.equal(signals.length, rows.length / 2)
  return rows.map(({ agent, task, domain, model: actual, attempts, ...extra }, i) => {
    const { group, label } = jobs[i]
    const rules = limits(group)
    assert.deepEqual({ agent, task }, { agent: jobs[i].agent, task: jobs[i].task })
    assert.equal(actual, model)
    assert.deepEqual(extra, {})
    assert.equal(domain, 'coding')
    assert.ok(attempts.length >= 1 && attempts.length <= rules.attempts)
    for (const [n, a] of attempts.entries()) {
      checkMeter(agent, a, null, false, rules)
      assert.ok(!Object.hasOwn(a, 'feedback'))
      if (a.over) assert.equal(a.requests, rules.requests)
      assert.ok(['tests', 'pass', 'scope', 'unchanged'].includes(a.grade))
      assert.equal(n + 1 < attempts.length, n + 1 < rules.attempts && eligible(a))
    }
    const row = { task, agent, domain, model, attempts, group, label }
    if (agent === 'worldbase') {
      const s = signals[Math.floor(i / 2)]
      const { position, plan, definition, clipped, changes, ...rest } = s
      assert.deepEqual(rest, {})
      assert.equal(position, i)
      const requests = attempts.reduce((sum, a) => sum + a.requests, 0)
      for (const count of [plan, definition, clipped, changes]) {
        assert.ok(Number.isSafeInteger(count) && count >= 0 && count <= requests)
      }
      row.signals = s
    }
    return row
  })
}

export function select (rows, group, build) {
  assert.ok(groups.includes(group) && builds.includes(build))
  return rows.filter(r => r.group === group && (r.agent !== 'worldbase' || r.label === build))
}

export function table (rows) {
  return groups.flatMap(group => [...builds, ...peers].map((label, i) => {
    const sample = rows.filter(r => r.group === group && r.label === label)
    const s = stats(sample, sample[0].agent)
    assert.equal(s.size, ids.length)
    const untouched = sample.filter(r => r.attempts[0].grade === 'unchanged').length
    const n = '/' + s.size
    return '| ' + [protocol(group), ['WorldBase C52', 'WorldBase C53', 'Pi', 'OpenCode'][i],
      s.first + n, s.final + n, s.finalFile + n, untouched, s.reached, s.requests,
      s.tokens?.toLocaleString('en-US') ?? '—', s.hitRate == null ? '—' : (s.hitRate * 100).toFixed(2) + '%'
    ].join(' | ') + ' |'
  })).join('\n')
}

export function signalsTable (rows) {
  return groups.flatMap(group => builds.map(label => {
    const selection = rows.filter(r => r.group === group && r.label === label)
    const signals = ['plan', 'definition', 'clipped', 'changes'].map(field =>
      selection.reduce((n, r) => n + r.signals[field], 0))
    const early = selection.filter(r => r.attempts[0].steps.slice(0, 6).some(s => s.write)).length
    return '| ' + [protocol(group), label.toUpperCase(), ...signals, early + '/' + ids.length].join(' | ') + ' |'
  })).join('\n')
}

export function csv (rows) {
  return ['limit,task,client,submission,status,grade,accepted,requests,input,cached,output,elapsed_ms',
    ...rows.flatMap(r => r.attempts.map((a, i) => [protocol(r.group), r.task, r.label, i + 1,
      a.status, a.grade, Number(passed(a)), a.requests, a.input, a.cached, a.output, a.elapsedMs].join(',')))].join('\n') + '\n'
}

export function audit () {
  const { records, ...plan } = JSON.parse(read('manifest.json'))
  assert.deepEqual(plan, config())
  const load = name => {
    const bytes = read(name)
    assert.equal(digest(bytes), records[name])
    return bytes.toString().trim().split('\n').map(JSON.parse)
  }
  const rows = check(load('all.jsonl'), load('signals.jsonl'))
  assert.equal(read('comparison.csv').toString(), csv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit()
  console.log(table(rows))
  console.log(signalsTable(rows))
}
