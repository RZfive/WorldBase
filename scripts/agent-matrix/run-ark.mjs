// Regenerate the frozen exercises on one explicit Ark revision. Never append
// to an OpenCode Go result. The CLI only gets the usual ephemeral local key.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ark, arkTransport, readArkKey } from './ark-plan.mjs'
import { challengeIds, challenges, measured, participants, policy } from './hard.mjs'
import { sourceDigest } from './hard-report.mjs'
import { cases, ids as depthIds, limits as depthLimits } from './depth.mjs'
import { config as depthConfig } from './depth-report.mjs'
import { config as repoConfig } from './extended.mjs'
import { digest, ids as repoIds, tasks } from './maintenance.mjs'
import { batch as challengeBatch } from './run-hard.mjs'
import { batch as depthBatch } from './run-depth.mjs'
import { runPair as repoBatch } from './run-extended.mjs'

const suites = {
  challenge: { ids: challengeIds, rules: policy, get: challenges, batch: challengeBatch },
  depth: { ids: depthIds, rules: depthLimits, get: cases, batch: depthBatch },
  repository: { ids: repoIds, rules: repoConfig('extended').settings, get: tasks, batch: repoBatch }
}
const extras = ['ark-plan.mjs', 'run-ark.mjs', 'hard-report.mjs', 'depth-report.mjs']
export function plan (suite, agents, build, binary) {
  assert.ok(Object.hasOwn(suites, suite))
  assert.ok(agents.length && agents.every(a => participants.includes(a)) && agents.length === new Set(agents).size)
  assert.match(build, /^c[1-9]\d*$/)
  assert.match(binary, /^[a-f\d]{64}$/)
  const { ids, rules } = suites[suite]
  const repo = repoConfig('extended')
  const order = ids.flatMap((task, i) => agents.map((_, j) => ({ task, agent: agents[(i + j) % agents.length] })))
  const sources = { ...sourceDigest(), ...depthConfig().sources, ...repo.original.sources, ...repo.sources,
    ...Object.fromEntries(extras.map(f => [f, digest(readFileSync(new URL(f, import.meta.url)))])) }
  return { provider: ark, suite, build, binary, rules, agents, order, sources, archive: depthConfig().archive }
}

const rowKey = row => row.task + '/' + row.agent
export function complete (row) {
  const wire = row.attempts.flatMap(a => a.steps)
  return row.attempts.length > 0 && row.attempts.every(a => measured(a) && a.grade !== 'grader_error') &&
    row.trace.length === wire.length && row.trace.every((s, i) => s.agent === row.agent && s.http === 200 &&
      s.served === ark.served && !s.mismatch && s.path === (wire[i].protocol === 'responses' ? '/responses' : '/chat/completions'))
}

export function remaining (spec, rows) {
  const seen = new Set()
  for (const row of rows) {
    assert.ok(spec.order.some(item => rowKey(item) === rowKey(row)))
    assert.equal(row.provider, ark.provider)
    assert.equal(row.model, ark.model)
    assert.equal(row.build, spec.build)
    assert.ok(!seen.has(rowKey(row)), 'Cannot replace a measured job')
    if (complete(row)) seen.add(rowKey(row))
  }
  return spec.order.filter(job => !seen.has(rowKey(job)))
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, 'worldbase-ark': { type: 'boolean' }, resume: { type: 'boolean' },
    'keep-failures': { type: 'boolean' }, suite: { type: 'string' }, build: { type: 'string' },
    agents: { type: 'string', default: participants.slice(0, 3).join(',') }, out: { type: 'string' }
  } })
  const { build, suite } = values
  const binary = digest(readFileSync(process.env.WORLDBASE_BENCH_BIN))
  const spec = plan(suite, values.agents.split(','), build, binary)
  const { get, batch } = suites[suite]
  const items = get()
  const path = resolve(values.out)
  const load = () => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  if (values.resume) assert.deepEqual(JSON.parse(readFileSync(path + '.plan')), spec)
  else assert.ok(!existsSync(path) && !existsSync(path + '.plan'))
  const rows = values.resume ? load() : []
  let pending = remaining(spec, rows)
  console.log(ark.model, suite, build, spec.agents.join(','), pending.length, 'pending')
  if (!values.live || !pending.length) return
  assert.equal(process.platform, 'darwin')
  const key = readArkKey(values['worldbase-ark'])
  if (!values.resume) {
    writeFileSync(path + '.plan', JSON.stringify(spec, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    writeFileSync(path, '', { mode: 0o600, flag: 'wx' })
  }
  while (pending.length) {
    const { task } = pending[0]
    const names = pending.filter(p => p.task === task).slice(0, 2).map(p => p.agent)
    const transport = arkTransport(key)
    const failures = values['keep-failures'] ? path + '.local/' + rows.length : null
    if (failures) mkdirSync(failures, { recursive: true, mode: 0o700 })
    const result = await batch(items.find(t => t.id === task), names, { ...transport, failures, out: '/dev/null' })
    assert.deepEqual(result.map(r => r.agent), names)
    const jobs = result.map(r => {
      assert.ok(r.task === task && r.model === ark.logical)
      return { ...r, model: ark.model, provider: ark.provider, build, trace: transport.trace.filter(t => t.agent === r.agent) }
    })
    appendFileSync(path, jobs.map(r => JSON.stringify(r) + '\n').join(''))
    for (const r of jobs) {
      console.log(r.task, r.agent, r.attempts.map(a => [a.status, a.grade, a.requests, a.failure].join('/')).join(' '),
        complete(r) ? 'verified' : 'unmeasured ' + JSON.stringify(r.trace.filter(t => t.http !== 200 || !t.served || t.mismatch)))
    }
    if (jobs.some(r => !complete(r))) {
      process.exitCode = 2
      return
    }
    rows.push(...jobs)
    pending = remaining(spec, rows)
  }
}

if (process.argv[1] === import.meta.filename) await main()
