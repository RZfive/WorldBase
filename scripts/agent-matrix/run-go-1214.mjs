// OpenCode Go only. Shared exercise definitions and original runners,
// fresh plans and separate captures for the verified 1214 cohort.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { challenges, measured } from './hard.mjs'
import { cases } from './depth.mjs'
import { tasks, digest } from './maintenance.mjs'
import { batch as hardBatch } from './run-hard.mjs'
import { batch as depthBatch } from './run-depth.mjs'
import { runPair as repositoryBatch } from './run-extended.mjs'
import { plan as common } from './run-ark.mjs'
import { id, artifact, extraPlan, source } from './run-ark-extra.mjs'
import { inspect, snapshot } from './client-versions.mjs'
import { clients, validateInstall } from './additional.mjs'
import { confirmRevision, go, readKey, transport } from './go-1214.mjs'

const core = { challenge: [challenges, hardBatch], depth: [cases, depthBatch], repository: [tasks, repositoryBatch] }
const files = ['go-1214.mjs', 'run-go-1214.mjs', 'client-versions.mjs', 'run-ark.mjs', 'run-ark-extra.mjs']
const latest = () => JSON.parse(readFileSync(new URL('../../docs/evals/agent-clients-ark-2026-12-27.json', import.meta.url)))
const peers = current => current ? latest() : snapshot()
export function makePlan (suite, agents, build, binary, current = false, parallel = 2) {
  assert.ok([1, 2].includes(parallel))
  assert.equal(typeof current, 'boolean')
  const seed = (Object.hasOwn(core, suite) ? common : extraPlan)(suite, agents, build, binary)
  const scripts = Object.fromEntries(files.map(f => [f, digest(readFileSync(new URL(f, import.meta.url)))]))
  return {
    provider: go, suite, agents, build, binary, current, parallel, order: seed.order, limits: seed.limits ?? seed.rules,
    peers: peers(current), meta: seed.meta ?? { archive: seed.archive },
    sources: { ...seed.sources, ...scripts }
  }
}

export function stripRevision (suite, row) {
  const { revision, ...data } = row
  return artifact(suite, data)
}

export function good (suite, r) {
  const { attempts } = stripRevision(suite, r)
  const steps = attempts.flatMap(a => a.steps)
  return attempts.length > 0 && attempts.every(a => measured(a) && a.grade !== 'grader_error') &&
    r.trace.length === steps.length && r.trace.every((t, i) => !t.mismatch && t.http === 200 &&
      [go.model, go.canonical].includes(t.served) && t.agent === r.agent && t.path === (steps[i].protocol === 'responses' ? '/responses' : '/chat/completions'))
}

export function pending (spec, rows) {
  const seen = new Set()
  const jobs = new Set(spec.order.map(id))
  for (const r of rows) {
    assert.ok(jobs.has(id(r)) && !seen.has(id(r)), 'Unexpected job or repeat of a measured result')
    assert.equal(r.provider, go.provider)
    assert.equal(r.model, go.model)
    assert.equal(r.build, spec.build)
    assert.equal(r.revision.canonical, go.canonical)
    assert.equal(r.revision.model, go.model)
    assert.equal(r.revision.release, go.release)
    assert.equal(new Date(r.revision.checked).toISOString(), r.revision.checked)
    assert.ok(Date.parse(r.revision.checked) >= Date.parse(go.release))
    assert.deepEqual(Object.keys(r.revision).sort(), ['canonical', 'checked', 'model', 'release'])
    if (good(spec.suite, r)) seen.add(id(r))
    else {
      assert.ok(r.trace.every(t => !t.mismatch && (!t.served || [go.model, go.canonical].includes(t.served))))
      const { attempts } = stripRevision(spec.suite, r)
      assert.ok(attempts.some(a => ['transport', 'usage_missing', 'http_402', 'http_429', 'http_500',
        'http_502', 'http_503', 'http_504'].includes(a.failure)), 'Not a retryable transport interruption')
    }
  }
  return spec.order.filter(j => !seen.has(id(j)))
}

async function main () {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' }, build: { type: 'string' }, agents: { type: 'string', default: 'worldbase' },
    out: { type: 'string' }, 'keep-failures': { type: 'boolean' }, live: { type: 'boolean' },
    resume: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }, 'current-codex': { type: 'boolean' },
    single: { type: 'boolean' }
  } })
  const { suite, build } = values
  const binary = digest(readFileSync(process.env.WORLDBASE_BENCH_BIN))
  const spec = makePlan(suite, values.agents.split(','), build, binary, !!values['current-codex'], values.single ? 1 : 2)
  const { get, batch } = Object.hasOwn(core, suite) ? { get: core[suite][0], batch: core[suite][1] } : source(suite)
  const items = get()
  const file = resolve(values.out)
  const pin = file + '.plan'
  if (values.resume) assert.deepEqual(JSON.parse(readFileSync(pin)), spec)
  else assert.ok(!existsSync(file) && !existsSync(pin))
  const rows = values.resume ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
  let jobs = pending(spec, rows)
  console.log(go.title, suite, build, spec.agents.join(','), jobs.length, 'pending')
  if (!values.live || !jobs.length) return
  assert.equal(process.platform, 'darwin')
  assert.deepEqual(await inspect({ codexVersion: spec.peers.clients.codex.version }), spec.peers)
  if (spec.agents.some(a => clients.includes(a))) validateInstall()
  const key = readKey(values['opencode-auth'])
  let revision = await confirmRevision()
  console.log(revision.canonical, revision.checked)
  if (!values.resume) {
    writeFileSync(pin, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  }
  let checked = Date.now()
  while (jobs.length) {
    if (Date.now() - checked >= 300000) {
      revision = await confirmRevision()
      checked = Date.now()
    }
    const task = jobs[0].task
    const names = jobs.filter(j => j.task === task).slice(0, spec.parallel).map(j => j.agent)
    const failures = values['keep-failures'] && ['challenge', 'depth', 'django', 'pytest'].includes(suite)
      ? file + '.local/' + rows.length : undefined
    if (failures) mkdirSync(failures, { recursive: true, mode: 0o700 })
    const tx = transport(key)
    const result = await batch(items.find(t => t.id === task), names, { ...tx, failures, out: '/dev/null' })
    assert.deepEqual(result.map(r => r.agent), names)
    const records = result.map(r => {
      assert.ok(r.task === task && r.model === go.model)
      return { ...r, provider: go.provider, build, revision, trace: tx.trace.filter(t => t.agent === r.agent) }
    })
    appendFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''))
    for (const r of records) {
      const stats = stripRevision(suite, r).attempts.map(a => [a.status, a.grade, a.requests, a.failure].join('/'))
      console.log(task, r.agent, stats.join(' '), good(suite, r) ? 'verified' : 'unmeasured')
    }
    if (!records.every(r => good(suite, r))) { process.exitCode = 2; return }
    rows.push(...records)
    jobs = pending(spec, rows)
  }
}
if (process.argv[1] === import.meta.filename) await main()
