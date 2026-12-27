// Separate multilingual cohort. Reuse the original launchers, metering,
// feedback policy, per-job validation, schedule checks and model transport.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { digest, hash, lanes, limits, names, prompt, revise, rounds, sealed } from './blind.mjs'
import { submit } from './run-blind.mjs'
import { complete, audit, auditOne } from './blind-audit.mjs'
import { confirmRevision, readKey } from './go-1214.mjs'
import { inspect } from './client-versions.mjs'

export const folder = new URL('../../docs/evals/agent-poly-2026-12-27/', import.meta.url)
const read = path => JSON.parse(readFileSync(path))
const data = resolve(import.meta.dirname, '../../.tmp/agent-matrix/poly-holdout')
const log = join(data, 'live')
const local = name => new URL(name, import.meta.url)
const write = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
const path = (j, phase) => join(log, [j.round, j.lane, j.task, j.agent, phase, 'json'].join('.'))
export const cases = () => read(local('poly-issues.lock.json')).cases
export const languages = { 'google/gson': 'Java', 'fmtlib/fmt': 'C++', 'gin-gonic/gin': 'Go' }

export function order () {
  const all = cases()
  const byLanguage = Object.keys(languages).map(k => Object.keys(all).filter(id => all[id].repo === k))
  assert.ok(byLanguage.every(t => t.length === 3))
  const tasks = [0, 1, 2].flatMap(i => byLanguage.map(set => set[i]))
  assert.equal(new Set(tasks).size, 9)
  // Each queue contains one issue from each project. Every agent takes
  // first, second and third place once per issue across three rounds.
  return rounds.flatMap(round => tasks.flatMap((task, i) => names.map((_, pos) => ({
    round, lane: (i + Math.floor(i / 3)) % 3, task, domain: 'repo',
    position: pos + 1, agent: names[(i + pos + round - 1) % 3]
  }))))
}

function call (operation, ...args) {
  const r = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'poly_issues.py'),
    operation, data, ...args], { encoding: 'utf8', timeout: operation === 'grade' ? 360000 : 90000,
    env: { LANG: 'en_US.UTF-8' } })
  if (r.status !== 0) throw new Error(operation + ' preflight failure')
  return r.stdout.trim()
}

function tasks () {
  const items = JSON.parse(call('tasks'))
  assert.deepEqual(items.map(r => r.id), Object.keys(cases()))
  const profiles = { go: 'Go with CGO disabled', cpp: 'C++17', java: 'Java 8 source compatibility' }
  return items.map(({ id, repo, root, language, extension, issue }) => ({
    id, domain: 'repo', files: {},
    instruction: [
      'Resolve this historical issue in the supplied ' + repo + ' repository.',
      'Change only existing ' + extension + ' production source files ' +
        (root ? 'under ' + root : 'in this repository') + ' (at most eight, each up to 256 KiB).',
      'Do not change tests, test data, vendored files or build settings. Do not add any files.',
      'Preserve existing behavior. Independent regression tests run after delivery. Target ' + profiles[language] + '.',
      'Issue follows:', issue
    ].join('\n')
  }))
}

function plan (inputs) {
  const base = sealed()
  assert.deepEqual(Object.keys(inputs), Object.keys(cases()))
  for (const digest of Object.values(inputs)) assert.match(digest, /^[0-9a-f]{64}$/)
  const files = ['run-poly.mjs', 'poly_sandbox.py', 'poly_issues.py', 'poly-issues.lock.json']
  return { ...base, parent: digest(base), sources: { ...base.sources,
    ...Object.fromEntries(files.map(f => [f, hash(readFileSync(local(f)))])) }, inputs, order: order() }
}

export function checked () {
  const spec = read(new URL('plan.json', folder))
  assert.deepEqual(spec, plan(spec.inputs))
  return spec
}

export function captured (spec, partial = false) {
  return audit(spec.order.filter(j => existsSync(path(j, 'end'))).map(j => read(path(j, 'end'))), spec, partial)
}

async function run (spec, j, item, key, revision) {
  const tmp = mkdtempSync('/private/tmp/wb-ml-')
  try {
    const workspace = join(tmp, 'work')
    mkdirSync(workspace, { mode: 0o700 })
    call('unpack', j.task, workspace)
    const record = { ...j, plan: digest(spec), revision, started: new Date().toISOString(),
      attempts: [], trace: [], sizes: [] }
    write(path(j, 'start'), record)
    for (let i = 1; i <= limits.attempts; i++) {
      const home = mkdtempSync(join(tmp, 'home-'))
      const result = await submit(j.agent, home, workspace, prompt(item, record.attempts.at(-1)), key)
      try { result.attempt.grade = call('grade', j.task, workspace) } catch { result.attempt.grade = 'grader_error' }
      record.attempts.push(result.attempt)
      record.trace.push(...result.trace)
      record.sizes.push(...result.sizes)
      write(path(j, 'step-' + i), record)
      if (!revise(result.attempt)) break
    }
    return finish(spec, j, record)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function finish (spec, j, record) {
  const aborted = record.attempts.length === 0 || (record.attempts.length === 1 && revise(record.attempts[0]))
  const row = { ...record, aborted, finished: new Date().toISOString() }
  write(path(j, 'end'), row)
  auditOne(row, j, spec)
  return row
}

async function main () {
  const { values } = parseArgs({ options: { seal: { type: 'boolean' }, live: { type: 'boolean' },
    'opencode-auth': { type: 'boolean' }, 'mark-interrupted': { type: 'boolean' },
    round: { type: 'string' }, lane: { type: 'string' } } })
  const all = tasks()
  const inputs = Object.fromEntries(all.map(t => [t.id, digest({ prompt: prompt(t), files: t.files })]))
  const spec = plan(inputs)
  assert.equal(hash(readFileSync(process.env.WORLDBASE_BENCH_BIN)), spec.binary)
  const { clients } = await inspect()
  assert.deepEqual({ pi: clients.pi, opencode: clients.opencode }, spec.clients)
  if (values.seal) {
    assert.ok(!values.live && !existsSync(log))
    mkdirSync(folder, { recursive: true })
    writeFileSync(new URL('plan.json', folder), JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' })
  }
  assert.deepEqual(checked(), spec)
  console.log('Plan', digest(spec), captured(spec, true).length, '/', spec.order.length, 'finished')
  if (!values.live && !values['mark-interrupted']) return
  const round = Number(values.round), lane = Number(values.lane)
  assert.ok(rounds.includes(round) && lanes.includes(lane))
  assert.ok(spec.order.filter(j => j.round < round).every(j => existsSync(path(j, 'end'))))
  const jobs = spec.order.filter(j => j.round === round && j.lane === lane && !existsSync(path(j, 'end')))
  if (values['mark-interrupted']) {
    const j = jobs[0]
    assert.ok(!values.live && j && existsSync(path(j, 'start')))
    return finish(spec, j, read(['step-2', 'step-1', 'start'].map(p => path(j, p)).find(p => existsSync(p))))
  }
  mkdirSync(log, { recursive: true, mode: 0o700 })
  const key = readKey(values['opencode-auth'])
  let revision, stamp = 0
  for (const j of jobs) {
    assert.ok(!existsSync(path(j, 'start')), 'A job may not be sampled a second time')
    if (Date.now() - stamp > 300000) {
      revision = await confirmRevision()
      stamp = Date.now()
    }
    const row = await run(spec, j, all.find(t => t.id === j.task), key, revision)
    console.log(row.finished, 'round', round, 'lane', lane, j.agent, row.trace.length, complete(row) ? 'verified' : 'interrupted')
    if (!complete(row)) { process.exitCode = 2; return }
  }
}
if (process.argv[1] === import.meta.filename) await main()
