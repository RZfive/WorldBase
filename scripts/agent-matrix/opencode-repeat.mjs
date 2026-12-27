// Contemporaneous supplementary OpenCode runs. Keep older OpenCode
// observations in the original tables, and never substitute a best result.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { audit as depth, checkRows, config as depthConfig } from './depth-report.mjs'
import { auditHard, checkMeter, sourceDigest, totals, verifyHard } from './hard-report.mjs'
import { challengeIds, policy } from './hard.mjs'
import { model } from './relay.mjs'
import { allClients, dir, trials } from './reliability.mjs'

export const folder = 'docs/evals/agent-opencode-2026-12-26/'
const root = new URL('../../' + folder, import.meta.url)
const read = path => readFileSync(new URL(path, root))
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const build = 'c47'
export const cohort = ['public', 'paired', 'transfer', 'holdout', 'workflow', 'release']
export const suites = ['standard', 'challenge', 'depth']
export const standard = cohort.flatMap(k => trials[k + '-c30'][0])
const agents = ['opencode']
const standardLimits = { maxOutput: 8192, budget: 60000, timeoutMs: 180000, requests: 10, attempts: 1 }

export function config () {
  const main = JSON.parse(readFileSync(new URL('../../' + dir + 'manifest.json', import.meta.url)))
  const binary = main.binaries[build.toUpperCase()]
  assert.match(binary, /^[a-f0-9]{64}$/)
  assert.equal(new Set(standard).size, 100)
  const files = ['run.mjs', 'release.mjs', 'agents.mjs', 'tasks.mjs', 'humaneval.py', 'relay.mjs',
    'task-packs.mjs', 'public_cases.py', 'summary.mjs', 'transfer.mjs', 'holdout.mjs', 'workflow.mjs',
    'opencode-repeat.mjs', 'run-opencode-repeat.mjs']
  const sources = Object.fromEntries(files.map(file => [file, digest(readFileSync(new URL(file, import.meta.url)))]))
  return { model, build, binary, agents, standard: { ids: standard, ...standardLimits, sources },
    challenge: { ids: challengeIds, ...policy, sources: sourceDigest() }, depth: depthConfig() }
}

export function check (suite, rows, partial = false) {
  assert.ok(suites.includes(suite))
  if (suite === 'depth') return checkRows(rows, agents, partial)
  if (suite === 'challenge') {
    assert.deepEqual(rows.map(r => r.task), partial ? challengeIds.slice(0, rows.length) : challengeIds)
    if (rows.length) verifyHard(rows, agents, rows.map(r => r.task))
    return
  }
  assert.deepEqual(rows.map(r => r.task), partial ? standard.slice(0, rows.length) : standard)
  for (const { agent, domain, model: actual, task, repeat, ...r } of rows) {
    assert.equal(agent, 'opencode')
    assert.equal(repeat, 1)
    assert.equal(actual, model)
    assert.equal(domain, /^(?:he-|mbpp-|probe-|project-|repair-|launcher$|routes$)/.test(task) ? 'coding' : 'office')
    assert.ok(['pass', 'tests', 'mode', 'value', 'missing', 'scope', 'source_changed', 'invalid_json'].includes(r.grade))
    assert.ok(!Object.hasOwn(r, 'feedback'))
    checkMeter(agent, r, standardLimits.budget, false, standardLimits)
  }
}

export function audit (suite) {
  assert.ok(suites.includes(suite))
  const { records, ...locked } = JSON.parse(read('manifest.json'))
  assert.deepEqual(locked, config())
  const bytes = read(suite + '.jsonl')
  assert.equal(digest(bytes), records[suite])
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  check(suite, rows)
  return rows
}

export function combined (suite) {
  const fresh = audit(suite)
  const previous = suite === 'standard' ? allClients(build, 100).rows : suite === 'challenge' ? auditHard(build) : depth(build)
  return [...previous.filter(r => r.agent === 'worldbase' || r.agent === 'pi'), ...fresh]
}

export function table () {
  return suites.flatMap((suite, index) => {
    const rows = combined(suite)
    return ['worldbase', 'pi', 'opencode'].map((agent, i) => {
      const jobs = rows.filter(r => r.agent === agent)
      const s = totals(jobs.map(r => r.attempts ? r : { ...r, attempts: [r] }))
      const label = ['百题', '复杂交付', '多步纠错'][index]
      return '| ' + [label, ['WorldBase C47', 'Pi', 'OpenCode'][i], s.first + '/' + s.size, s.final + '/' + s.size,
        s.requests, s.tokens?.toLocaleString('en-US') ?? '—', s.hitRate == null ? '—' : (100 * s.hitRate).toFixed(2) + '%',
        s.unmetered].join(' | ') + ' |'
    })
  }).join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table())

