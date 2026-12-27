// Independent, additive cohort. The earlier holdouts and their scripts stay sealed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { digest, hash, lanes, limits, names, prepare, prompt, revise, rounds, sealed } from './blind.mjs'
import { submit } from './run-blind.mjs'
import { complete, audit, auditOne } from './blind-audit.mjs'
import { confirmRevision, readKey } from './go-1214.mjs'
import { inspect } from './client-versions.mjs'

export const folder = new URL('../../docs/evals/agent-reports-2026-12-27/', import.meta.url)
const root = resolve(import.meta.dirname, '../../.tmp/agent-matrix/fin-office')
const log = join(root, 'live')
const read = path => JSON.parse(readFileSync(path))
const local = name => new URL(name, import.meta.url)
const calc = { openpyxl: '3.1.5', build: '2c87e51eeaa2b413ff4ae097b2705eea1995d8e5',
  binary: '00a5da69ee3f0a019e84a9409102bcc8212560c6060360b0e2d6a4df43020a8d' }
export const inventory = read(local('reports.lock.json'))
export const ids = Object.keys(inventory.items)
const put = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
const path = (j, phase) => join(log, [j.round, j.lane, j.task, j.agent, phase, 'json'].join('.'))

export function order () {
  return rounds.flatMap(round => ids.flatMap((task, i) => names.map((_, p) => ({
    round, lane: i % 3, task, domain: 'office', position: p + 1, agent: names[(i + p + round - 1) % 3]
  }))))
}

function call (operation, id, input) {
  const script = operation === 'engine' ? 'formula_check.py' : 'report_check.py'
  const args = ['-B', join(import.meta.dirname, script), operation, join(root, 'test.json')]
  if (id) args.push(id)
  const r = spawnSync('/usr/bin/python3', args, { encoding: 'utf8', timeout: 50000, input,
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', WORLDBASE_CALC_BIN: process.env.WORLDBASE_CALC_BIN } })
  if (r.status !== 0) throw new Error('Reports ' + operation + ' failed, check local inputs and engine')
  return JSON.parse(r.stdout)
}

export function tasks () {
  assert.deepEqual(call('engine'), calc)
  const data = call('tasks')
  assert.deepEqual(Object.keys(data), ids)
  return ids.map(id => ({ id, files: data[id], domain: 'office', instruction: [
    'A.json, B.json and C.json each hold a question and an independent sheet. The values matrix starts at A1 including headers.',
    'Create only formulas.json with exactly three keys A, B and C. Each value must be a reusable Excel formula string for the corresponding question, starting with =. No numeric answers or other keys.',
    'Use the stated units. For shares and signed growth rates return unrounded fractions (a decline is negative).',
    'Numeric inputs may change independently, including reported totals. Prefer explicitly reported totals for requested totals. When asked for components or a period sum, combine only the component rows or columns. Treat row and column labels as text.',
    'Use ordinary scalar formulas compatible with LibreOffice Calc. Use only A1 cell references and ranges within each sheet, decimal numbers, spaces, + - * /, parentheses and optional English SUM, AVERAGE or ABS with comma separators.',
    'No sheet names, external links, text or array formulas. Limit each formula to 256 printable ASCII characters, 48 references and 12 nesting levels. Recalculation will also use hidden values.'
  ].join('\n') }))
}

export function grade (task, workspace) {
  if (!lstatSync(workspace).isDirectory()) return 'scope'
  const files = readdirSync(workspace)
  const file = 'formulas.json'
  for (const name of files) {
    if (name !== file && !Object.hasOwn(task.files, name)) return 'scope'
    const path = join(workspace, name)
    const st = lstatSync(path)
    if (!st.isFile() || st.nlink !== 1 || st.size > 16384) return 'scope'
    if (name !== file && !readFileSync(path).equals(Buffer.from(task.files[name]))) return 'scope'
  }
  if (!Object.keys(task.files).every(k => files.includes(k))) return 'scope'
  if (!files.includes(file)) return 'missing'
  return call('grade', task.id, readFileSync(join(workspace, file)))
}

function plan (inputs) {
  const base = sealed()
  assert.deepEqual(Object.keys(inputs), ids)
  for (const d of Object.values(inputs)) assert.match(d, /^[0-9a-f]{64}$/)
  const sources = { ...base.sources }
  for (const file of ['run-reports.mjs', 'reports.lock.json', 'report_tasks.py', 'report_check.py', 'formula_check.py',
    'formula_calc.py', 'formula_cases.py', 'public_cases.py', 'sheets.py']) sources[file] = hash(readFileSync(local(file)))
  return { ...base, parent: digest(base), calc, sources, inputs, order: order() }
}

const planFile = new URL('plan.json', folder)
export function checked () {
  const spec = read(planFile)
  assert.deepEqual(spec, plan(spec.inputs))
  return spec
}

export function captured (spec) {
  return audit(spec.order.filter(j => existsSync(path(j, 'end'))).map(j => read(path(j, 'end'))), spec, true)
}

function finish (spec, j, r) {
  const aborted = r.attempts.length === 0 || (r.attempts.length === 1 && revise(r.attempts[0]))
  const record = { ...r, aborted, finished: new Date().toISOString() }
  auditOne(record, j, spec)
  put(path(j, 'end'), record)
  return record
}

async function run (spec, j, item, key, revision) {
  const tmp = mkdtempSync('/private/tmp/wb-tables-')
  try {
    const workspace = join(tmp, 'work')
    mkdirSync(workspace, { mode: 0o700 })
    prepare(item, workspace)
    const record = { ...j, plan: digest(spec), revision, started: new Date().toISOString(),
      attempts: [], trace: [], sizes: [] }
    put(path(j, 'start'), record)
    for (let i = 1; i <= limits.attempts; i++) {
      const home = mkdtempSync(join(tmp, 'home-'))
      const { attempt, trace, sizes } = await submit(j.agent, home, workspace, prompt(item, record.attempts.at(-1)), key)
      try { attempt.grade = grade(item, workspace) } catch { attempt.grade = 'grader_error' }
      record.attempts.push(attempt)
      record.trace.push(...trace)
      record.sizes.push(...sizes)
      put(path(j, 'step-' + i), record)
      if (!revise(attempt)) break
    }
    return finish(spec, j, record)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function main () {
  const { values } = parseArgs({ options: { seal: { type: 'boolean' }, live: { type: 'boolean' },
    'opencode-auth': { type: 'boolean' }, 'mark-interrupted': { type: 'boolean' },
    round: { type: 'string' }, lane: { type: 'string' } } })
  const all = tasks()
  const spec = plan(Object.fromEntries(all.map(t => [t.id, digest({ prompt: prompt(t), files: t.files })])))
  assert.equal(hash(readFileSync(process.env.WORLDBASE_BENCH_BIN)), spec.binary)
  const { clients } = await inspect()
  assert.deepEqual({ pi: clients.pi, opencode: clients.opencode }, spec.clients)
  if (values.seal) {
    assert.ok(!values.live && !values['mark-interrupted'] && !existsSync(log))
    assert.deepEqual(call('verify'), { formulas: 18, reference_checks: 311, false_examples_rejected: 36 })
    mkdirSync(folder, { recursive: true })
    writeFileSync(planFile, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' })
  }
  assert.deepEqual(checked(), spec)
  console.log('Plan', digest(spec), captured(spec).length, '/', spec.order.length, 'finished')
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
  let revision, last = 0
  for (const j of jobs) {
    assert.ok(!existsSync(path(j, 'start')), 'Never resample a started job')
    if (Date.now() - last >= 300000) {
      revision = await confirmRevision()
      last = Date.now()
    }
    const row = await run(spec, j, all.find(t => t.id === j.task), key, revision)
    console.log(row.finished, 'round', round, 'lane', lane, j.agent, row.trace.length, complete(row) ? 'verified' : 'interrupted')
    if (!complete(row)) { process.exitCode = 2; return }
  }
}
if (process.argv[1] === import.meta.filename) await main()
