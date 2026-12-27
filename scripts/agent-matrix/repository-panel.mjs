// A fixed WorldBase build on all 15 distinct repository tasks. The longer
// comparison has exactly one source of control records per task.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as django from './django.mjs'
import * as pytest from './pytest.mjs'
import { audit as extended, config as original, limits, stats } from './extended.mjs'
import { checkMeter } from './hard-report.mjs'
import { participants, passed } from './hard.mjs'
import { digest, eligible, folder, ids } from './maintenance.mjs'
import { model } from './relay.mjs'
import { labels } from './reliability.mjs'

export const build = 'c54'
export const directory = folder + 'panel-' + build + '/'
const base = new URL('../../' + directory, import.meta.url)
const read = file => readFileSync(new URL(file, base))
const peers = ['worldbase', 'pi', 'opencode']
const cohorts = { original: ids, django: django.ids, pytest: pytest.ids }
export const groups = ['paired', 'extended']
export const control = { original: 'c46', django: 'c46', pytest: 'c51' }

export function schedule (group) {
  assert.ok(groups.includes(group))
  if (group === 'paired') {
    return ids.flatMap((task, i) => peers.map((_, j) => ({
      task, source: 'original', agent: peers[(i + j) % peers.length]
    })))
  }
  return Object.entries(cohorts).flatMap(([source, tasks]) => tasks.map(task => ({ task, source, agent: 'worldbase' })))
}

export function config () {
  const releases = JSON.parse(read('../../agent-reliability-2026-12-26/manifest.json'))
  const binary = releases.binaries[build.toUpperCase()]
  assert.match(binary, /^[0-9a-f]{64}$/)
  const jobs = Object.fromEntries(groups.map(group => [group, schedule(group)]))
  assert.equal(new Set(jobs.extended.map(j => j.task)).size, 15)
  const sources = Object.fromEntries(['repository-panel.mjs', 'run-repository-panel.mjs', 'hard-report.mjs'].map(
    name => [name, digest(readFileSync(new URL(name, import.meta.url)))]))
  return { model, build, binary, jobs, control, sources,
    protocols: { paired: original('paired'), extended: original('extended'), django: django.config(), pytest: pytest.config() } }
}

export function check (rows, group, partial = false) {
  const jobs = schedule(group)
  const policy = limits(group)
  assert.ok(partial ? rows.length <= jobs.length : rows.length === jobs.length)
  for (const [i, { task, agent, domain, model: used, attempts, ...rest }] of rows.entries()) {
    const { source, ...job } = jobs[i]
    assert.deepEqual({ task, agent }, job)
    assert.ok(cohorts[source].includes(task))
    assert.equal(used, model)
    assert.equal(domain, 'coding')
    assert.deepEqual(rest, {})
    assert.ok(attempts.length > 0 && attempts.length <= policy.attempts)
    for (const [n, a] of attempts.entries()) {
      checkMeter(agent, a, null, false, policy)
      if (a.over) assert.equal(a.requests, policy.requests)
      assert.ok(!Object.hasOwn(a, 'feedback'))
      assert.ok(['tests', 'pass', 'scope', 'unchanged'].includes(a.grade))
      assert.equal(n + 1 < attempts.length, eligible(a) && n + 1 < policy.attempts)
    }
  }
}

export function audit (group) {
  const { records, ...plan } = JSON.parse(read('manifest.json'))
  assert.deepEqual(plan, config())
  const bytes = read(group + '.jsonl')
  assert.equal(digest(bytes), records[group])
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  check(rows, group)
  return rows
}

export function joinControls (fresh, controls) {
  check(fresh, 'extended')
  const rows = [...fresh, ...controls]
  assert.equal(rows.length, fresh.length * participants.length)
  for (const { task } of fresh) {
    const sample = rows.filter(r => r.task === task)
    assert.deepEqual(sample.map(r => r.agent).sort(), participants.slice().sort())
    for (const r of sample) assert.equal(r.model, model)
  }
  return rows
}

export function combined (group) {
  const fresh = audit(group)
  let rows = fresh
  if (group === 'extended') {
    for (const s of [django, pytest]) {
      const pin = JSON.parse(readFileSync(new URL('manifest.json', s.root)))
      assert.equal(pin.build, s === django ? control.django : control.pytest)
      assert.deepEqual(s.rules, limits(group))
    }
    const controls = [...extended(control.original, group), ...django.audit(), ...pytest.audit()]
    rows = joinControls(fresh, controls.filter(r => r.agent !== 'worldbase'))
  }
  assert.equal(csv(rows), read(group + '.csv').toString())
  return rows
}

export function csv (rows) {
  return ['task,client,attempt,accepted,status,grade,requests,input,cached,output,elapsed_ms',
    ...rows.flatMap(r => r.attempts.map((a, i) => [r.task, r.agent, i + 1, Number(passed(a)),
      a.status, a.grade, a.requests, a.input, a.cached, a.output, a.elapsedMs].join(',')))].join('\n') + '\n'
}

export function table (rows, group) {
  const agents = group === 'paired' ? peers : participants
  const subsets = group === 'paired' ? [ids] : Object.values(cohorts)
  return agents.map(agent => {
    const summary = stats(rows, agent)
    const cells = subsets.map(ids => {
      const s = stats(rows.filter(r => ids.includes(r.task)), agent)
      assert.equal(s.size, ids.length)
      return s.first + ' → ' + s.final
    })
    return '| ' + [agent === 'worldbase' ? 'WorldBase ' + build.toUpperCase() : labels[agent],
      ...cells, summary.first + '/' + summary.size, summary.final + '/' + summary.size,
      summary.firstFile + ' → ' + summary.finalFile, summary.reached, summary.requests,
      summary.tokens?.toLocaleString('en-US') ?? '—',
      summary.hitRate == null ? '—' : (100 * summary.hitRate).toFixed(2) + '%'
    ].join(' | ') + ' |'
  }).join('\n')
}

if (process.argv[1] === import.meta.filename) {
  for (const group of groups) console.log(group, '\n' + table(combined(group), group))
}
