// Reconstruct README figures offline. Each protocol has its own denominator,
// scoring rule, and latest published build. Do not rank by a pooled total.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { participants } from './hard.mjs'
import { model } from './relay.mjs'
import { allClients, audit as auditHistory, comparisonCsv, dir, labels, trials } from './reliability.mjs'
import { auditHard, folder as challenge, totals } from './hard-report.mjs'
import { audit as auditDepth, folder as depth, progression } from './depth-report.mjs'
import { audit as auditFresh, folder as fresh, stats } from './unseen-report.mjs'
import { audit as auditFiles, folder as files } from './files.mjs'
import { audit as auditMaintenance, folder as maintenance } from './maintenance.mjs'

const file = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
const manifest = folder => JSON.parse(file(folder + 'manifest.json'))

// Derive the build from the published cohorts, never from their scores.
// Merely preparing a binary does not establish a measured result.
export function latest (keys, pattern) {
  const ids = keys.flatMap(name => name.match(pattern)?.slice(1) ?? [])
  assert.ok(ids.length > 0, 'No published run for ' + pattern)
  for (const id of ids) assert.match(id, /^c[1-9][0-9]*$/)
  return ids.sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0]
}

export function builds () {
  return {
    standard: latest(Object.keys(trials), /^release-(c\d+)$/),
    challenge: latest(Object.keys(manifest(challenge).records), /^paired-(c\d+)\.jsonl$/),
    depth: latest(Object.keys(manifest(depth).records), /^(c\d+)\.jsonl$/),
    fresh: manifest(fresh).build,
    files: manifest(files).build,
    maintenance: manifest(maintenance).build
  }
}

export { progression }

export function counts (records, agent) {
  const group = records.filter(r => r.agent === agent)
  const t = totals(group)
  const byAttempt = progression(group)
  assert.equal(t.first, byAttempt[0])
  assert.equal(t.final, byAttempt.at(-1))
  return { ...t, byAttempt, revised: group.filter(r => r.attempts.length > 1).length }
}

export function overview () {
  const versions = builds()
  auditHistory()
  const standard = allClients(versions.standard, 100)
  assert.equal(comparisonCsv(versions.standard, 100), file(dir + 'comparison-' + versions.standard + '.csv'))
  const harder = auditHard(versions.challenge)
  const longer = auditDepth(versions.depth)
  const unseen = auditFresh()
  const fileTasks = auditFiles()
  const projects = auditMaintenance()
  for (const group of [standard.rows, harder, longer, unseen, fileTasks, projects]) {
    assert.ok(group.every(r => r.model === model))
    assert.deepEqual([...new Set(group.map(r => r.agent))].sort(), [...participants].sort())
    const keys = new Set(group.map(r => r.task + '/' + r.agent))
    assert.equal(keys.size, group.length)
  }
  const overlapping = new Set(harder.map(r => r.task))
  assert.deepEqual([...new Set(longer.map(r => r.task).filter(id => overlapping.has(id)))], ['poly-forth'])
  const results = participants.map(agent => {
    const { peer: data } = standard.report.results.find(r => r.agent === agent && r.domain === 'all')
    assert.equal(data.samples, 100)
    return {
      // The earliest repository and filesystem suites did not preserve a
      // per-run Codex version. Its 100-task label only applies to that run.
      agent, name: agent === 'codex' ? 'Codex CLI' : labels[agent], standard: data,
      challenge: counts(harder, agent), depth: counts(longer, agent), maintenance: counts(projects, agent),
      fresh: stats(unseen, agent), files: stats(fileTasks, agent)
    }
  })
  return { model, versions, results }
}

export function table ({ results }) {
  const pair = t => t.first + ' → ' + t.final
  return results.map(({ name, challenge, depth, maintenance, fresh, files, standard }) =>
    '| ' + [name, pair(challenge), pair(depth), pair(maintenance), fresh.count + '/12', files.count + '/11', standard.passed + '/100',
      standard.tokens.toLocaleString('en-US'), (standard.cacheHitRate * 100).toFixed(2) + '%'].join(' | ') + ' |'
  ).join('\n')
}

if (process.argv[1] === import.meta.filename) {
  const report = overview()
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(report.model, report.versions)
    console.log(table(report))
  }
}
