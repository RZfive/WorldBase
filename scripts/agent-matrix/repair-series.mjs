// Rotate the two WorldBase versions and two fresh peers through the same
// historical issues. Reuse the original harness, grader and ten-call limit.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { config as original, digest, eligible, folder, ids, settings } from './maintenance.mjs'
import { checkMeter, totals } from './hard-report.mjs'
import { passed } from './hard.mjs'
import { model } from './relay.mjs'

export const builds = ['c47', 'c49']
export const labels = [...builds, 'pi', 'opencode']
export const rounds = 3
export const directory = folder + 'series-' + builds[1] + '/'
const root = new URL('../../' + directory, import.meta.url)
const read = file => readFileSync(new URL(file, root))
const client = label => builds.includes(label) ? 'worldbase' : label

export function schedule () {
  const jobs = []
  for (let round = 1; round <= rounds; round++) {
    for (const [i, task] of ids.entries()) {
      const variant = (i + round) % 2
      const versions = variant ? builds : builds.slice().reverse()
      const peers = (i + Math.floor(round / 2)) % 2 ? ['pi', 'opencode'] : ['opencode', 'pi']
      for (const [j, build] of versions.entries()) {
        const pair = [build, peers[j]]
        if ((round + j) % 2) pair.reverse()
        for (const label of pair) jobs.push({ round, task, label, agent: client(label), build })
      }
    }
  }
  return jobs
}

export function config () {
  const historical = JSON.parse(read('../manifest.json'))
  const protocol = original()
  assert.deepEqual(protocol, historical.config)
  const releases = JSON.parse(read('../../agent-reliability-2026-12-26/manifest.json'))
  const binaries = Object.fromEntries(builds.map(b => [b, releases.binaries[b.toUpperCase()]]))
  for (const sha of Object.values(binaries)) assert.match(sha, /^[a-f0-9]{64}$/)
  const files = ['repair-series.mjs', 'run-repair-series.mjs']
  const sources = Object.fromEntries(files.map(f => [f, digest(readFileSync(new URL(f, import.meta.url)))]))
  return { model, rounds, binaries, protocol, sources, jobs: schedule() }
}

export function check (rows, partial = false) {
  const jobs = schedule()
  assert.ok(rows.length <= jobs.length && rows.length % 2 === 0)
  if (!partial) assert.equal(rows.length, jobs.length)
  for (const [i, { task, agent, model: used, domain, attempts, ...extra }] of rows.entries()) {
    assert.deepEqual(extra, {})
    assert.equal(task, jobs[i].task)
    assert.equal(agent, jobs[i].agent)
    assert.equal(domain, 'coding')
    assert.equal(used, model)
    assert.ok(attempts.length > 0 && attempts.length <= settings.attempts)
    for (const [index, a] of attempts.entries()) {
      checkMeter(agent, a, null, false, settings)
      assert.ok(!Object.hasOwn(a, 'feedback'))
      if (a.over) assert.equal(a.requests, settings.requests)
      assert.ok(['scope', 'unchanged', 'pass', 'tests'].includes(a.grade))
      assert.equal(index + 1 < attempts.length, index + 1 < settings.attempts && eligible(a))
    }
  }
  return rows.map((r, i) => ({ ...r, round: jobs[i].round, label: jobs[i].label }))
}

export function report (rows) {
  const jobs = check(rows)
  return labels.map(label => {
    const sample = jobs.filter(j => j.label === label)
    const by = key => [...new Set(sample.map(r => r[key]))].map(value => totals(sample.filter(j => j[key] === value)))
    const firstUnchanged = sample.filter(r => r.attempts[0].grade === 'unchanged').length
    const files = sample.filter(r => r.attempts.at(-1).grade === 'pass').length
    return { label, firstUnchanged, files, overall: totals(sample), runs: by('round'), tasks: by('task') }
  })
}

export function table (rows) {
  const names = ['WorldBase C47', 'WorldBase C49', 'Pi', 'OpenCode']
  return report(rows).map(({ firstUnchanged, files, overall: s, runs }, i) =>
    '| ' + [names[i], ...runs.map(t => t.first + ' → ' + t.final), s.first + '/' + s.size, s.final + '/' + s.size,
      firstUnchanged, files + '/' + s.size, s.repairs ? s.recovered + '/' + s.repairs : '—',
      s.requests, s.tokens?.toLocaleString('en-US') ?? '—', s.hitRate == null ? '—' : (s.hitRate * 100).toFixed(2) + '%'
    ].join(' | ') + ' |').join('\n')
}

export function cases (rows) {
  const stats = report(rows)
  return ids.map((id, i) =>
    '| ' + [id, ...stats.map(({ tasks }) => tasks[i].first + ' → ' + tasks[i].final)].join(' | ') + ' |').join('\n')
}

export function csv (rows) {
  const data = check(rows)
  return ['round,task,client,attempt,status,grade,accepted,requests,input,cached,output,elapsed_ms',
    ...data.flatMap(r => r.attempts.map((a, i) => [r.round, r.task, r.label, i + 1, a.status, a.grade,
      Number(passed(a)), a.requests, a.input, a.cached, a.output, a.elapsedMs].join(',')))].join('\n') + '\n'
}

export function audit () {
  const { records, ...plan } = JSON.parse(read('manifest.json'))
  assert.deepEqual(plan, config())
  const raw = read('all.jsonl')
  assert.equal(digest(raw), records)
  const rows = raw.toString().trim().split('\n').map(JSON.parse)
  assert.equal(read('comparison.csv').toString(), csv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit()
  console.log(table(rows))
  console.log(cases(rows))
}
