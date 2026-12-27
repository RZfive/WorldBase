// Independent Ark runs using the existing task loaders, client launchers and
// graders. The originating OpenCode Go manifests are never modified or resumed.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ark, arkTransport, readArkKey } from './ark-plan.mjs'
import { standard, standardBatch } from './ark-standard.mjs'
import { complete } from './run-ark.mjs'
import { participants } from './hard.mjs'
import { clients, validateInstall } from './additional.mjs'
import * as formulas from './formulas.mjs'
import * as maintenance from './maintenance.mjs'
import * as django from './django.mjs'
import * as pytest from './pytest.mjs'
import { pair as workbookBatch } from './run-formulas.mjs'
import { runPair as maintenanceBatch } from './run-maintenance.mjs'
import { runPair as djangoBatch } from './run-django.mjs'
import { runPair as pytestBatch } from './run-pytest.mjs'

const { digest } = maintenance
const repositories = {
  maintenance: [maintenance, maintenanceBatch], django: [django, djangoBatch], pytest: [pytest, pytestBatch]
}
const files = ['ark-plan.mjs', 'run-ark.mjs', 'run-ark-extra.mjs', 'hard-report.mjs', 'agents.mjs',
  'gemini.mjs', 'gemini-wire.mjs', 'zcode.mjs', 'qwen.mjs', 'kimi.mjs']
const snapshots = new URL('../../docs/evals/agent-clients-ark-2026-12-27.json', import.meta.url)
export const book = suite => ['json', 'xlsx'].includes(suite)
export const id = r => r.task + '/' + r.agent
export const source = (suite) => {
  if (suite === 'standard') {
    const s = standard()
    return { ...s, batch: standardBatch, meta: { datasets: s.datasets } }
  }
  if (book(suite)) {
    const { settings, ids, sources, engine, cells } = formulas.config()
    return { ids, sources, limits: settings, get: formulas.tasks, meta: { engine, cells },
      batch: (task, names, tx) => workbookBatch(names.map(agent => ({ task: task.id, agent, mode: suite })), task, tx) }
  }
  assert.ok(Object.hasOwn(repositories, suite))
  const [repo, batch] = repositories[suite]
  return { ids: repo.ids, sources: repo.config().sources, limits: repo.rules ?? repo.settings, get: repo.tasks, batch, meta: {} }
}

export function extraPlan (suite, agents, build, binary) {
  assert.match(build, /^c[1-9]\d*$/)
  assert.match(binary, /^[0-9a-f]{64}$/)
  const allowed = suite === 'xlsx' ? ['worldbase'] : suite === 'json' ? [...participants, ...clients] : participants
  assert.ok(agents.length && agents.length === new Set(agents).size && agents.every(a => allowed.includes(a)))
  const { ids, limits, sources, meta } = source(suite)
  const order = ids.flatMap((task, i) => agents.map((_, j) => ({ task, agent: agents[(i + j) % agents.length] })))
  const scripts = suite === 'standard' ? [...files, 'ark-standard.mjs'] : files
  const extra = Object.fromEntries(scripts.map(name => [name, digest(readFileSync(new URL(name, import.meta.url)))]))
  return { provider: ark, suite, build, binary, agents, limits, order, meta, peers: digest(readFileSync(snapshots)),
    sources: { ...sources, ...extra } }
}

export function artifact (suite, row) {
  const { trace, provider, model, build, ...data } = row
  if (book(suite)) {
    const { agent, task, mode, ...r } = data
    assert.equal(mode, suite)
    return { agent, task, domain: 'office', attempts: [r] }
  }
  if (suite === 'standard') {
    const { agent, task, repeat, domain, ...r } = data
    assert.equal(repeat, 1)
    return { agent, task, domain, attempts: [r] }
  }
  return data
}

export function verified (suite, row) {
  return complete({ ...artifact(suite, row), trace: row.trace })
}

export function outstanding (spec, rows) {
  const seen = new Set()
  const valid = new Set(spec.order.map(id))
  for (const row of rows) {
    assert.ok(valid.has(id(row)))
    assert.equal(row.model, ark.model)
    assert.equal(row.provider, ark.provider)
    assert.equal(row.build, spec.build)
    assert.ok(!seen.has(id(row)), 'Cannot replace measured jobs')
    if (verified(spec.suite, row)) seen.add(id(row))
    else {
      // Do not allow a version mismatch, a client error or a grading
      // failure to be rerun under the guise of a network interruption.
      assert.ok(row.trace.every(t => !t.mismatch && (t.served == null || t.served === ark.served)))
      assert.ok(artifact(spec.suite, row).attempts.some(a =>
        ['transport', 'usage_missing', 'http_429', 'http_500', 'http_502', 'http_503', 'http_504'].includes(a.failure)))
    }
  }
  return spec.order.filter(j => !seen.has(id(j)))
}

async function main () {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' }, build: { type: 'string' }, agents: { type: 'string', default: 'worldbase' },
    out: { type: 'string' }, 'keep-failures': { type: 'boolean' }, live: { type: 'boolean' },
    resume: { type: 'boolean' }, 'worldbase-ark': { type: 'boolean' }
  } })
  const { suite, build } = values
  const spec = extraPlan(suite, values.agents.split(','), build, digest(readFileSync(process.env.WORLDBASE_BENCH_BIN)))
  const { get, batch } = source(suite)
  if (spec.agents.some(a => clients.includes(a))) validateInstall()
  const cases = get()
  const file = resolve(values.out)
  const pin = file + '.plan'
  if (values.resume) assert.deepEqual(JSON.parse(readFileSync(pin)), spec)
  else assert.ok(!existsSync(file) && !existsSync(pin))
  const rows = values.resume ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
  let pending = outstanding(spec, rows)
  console.log(ark.model, suite, build, spec.agents.join(','), pending.length, 'pending')
  if (!values.live || !pending.length) return
  assert.equal(process.platform, 'darwin')
  const key = readArkKey(values['worldbase-ark'])
  if (!values.resume) {
    writeFileSync(pin, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  }
  while (pending.length) {
    const task = pending[0].task
    const names = pending.filter(j => j.task === task).slice(0, 2).map(j => j.agent)
    const tx = arkTransport(key)
    const failures = values['keep-failures'] && ['django', 'pytest'].includes(suite) ? file + '.local/' + rows.length : undefined
    if (failures) mkdirSync(failures, { recursive: true, mode: 0o700 })
    const measured = await batch(cases.find(t => t.id === task), names, { ...tx, out: '/dev/null', failures })
    assert.deepEqual(measured.map(row => row.agent), names)
    const jobs = measured.map(r => {
      assert.ok(r.task === task && r.model === ark.logical)
      return { ...r, model: ark.model, provider: ark.provider, build, trace: tx.trace.filter(t => t.agent === r.agent) }
    })
    appendFileSync(file, jobs.map(r => JSON.stringify(r) + '\n').join(''))
    for (const r of jobs) {
      const stats = artifact(suite, r).attempts.map(a => [a.status, a.grade, a.requests, a.failure].join('/'))
      console.log(task, r.agent, stats.join(' '), verified(suite, r) ? 'verified' : 'unmeasured')
    }
    if (!jobs.every(row => verified(suite, row))) { process.exitCode = 2; return }
    rows.push(...jobs)
    pending = outstanding(spec, rows)
  }
}
if (process.argv[1] === import.meta.filename) await main()
