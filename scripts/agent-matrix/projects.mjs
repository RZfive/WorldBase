// Local project checks complement, but are not part of, the nine-client
// file-only comparison. Both WorldBase conditions see identical inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { data } from './tasks.mjs'
import { model } from './relay.mjs'
import { measured, passed } from './hard.mjs'
import { checkMeter } from './hard-report.mjs'

export const folder = 'docs/evals/agent-projects-2026-12-26/'
export const settings = Object.freeze({ maxOutput: 32768, requests: 10, attempts: 1, budget: null, timeoutMs: 720000 })
export const counts = { 'book-store': 17, wordy: 23, connect: 10, 'ocr-numbers': 16, 'state-of-tic-tac-toe': 27, 'variable-length-quantity': 26 }
export const modes = ['files', 'verify']
const sources = ['projects.mjs', 'projects.py', 'project-check.cjs', 'run-projects.mjs', 'agents.mjs', 'relay.mjs', 'hard.mjs',
  'unseen-js.cjs', 'unseen_sandbox.py', 'hard_code.py', 'public_cases.py', 'summary.mjs', 'project-tools.mjs']
const base = new URL('../../' + folder, import.meta.url)
const here = file => join(import.meta.dirname, file)
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export function config () {
  return { settings, counts, modes, model, archive: '331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f',
    sources: Object.fromEntries(sources.map(name => [name, digest(readFileSync(here(name)))])) }
}
export function schedule () {
  return Object.keys(counts).flatMap((task, i) => (i % 2 ? modes.slice().reverse() : modes).map(mode => ({ task, mode })))
}

export function fixtures () {
  const bundle = spawnSync('python3', ['-B', here('projects.py'), data], { timeout: 30000, encoding: 'utf8' })
  if (bundle.status !== 0) throw new Error('Missing or invalid pinned exercise archive')
  const records = JSON.parse(bundle.stdout)
  assert.deepEqual(records.map(x => x.name), Object.keys(counts))
  return records.map(({ name, initial, docs, spec, proof, count, examples }) => {
    assert.equal(count, counts[name])
    const visible = count - Math.floor(count / 3)
    const file = name + '.js'
    const task = { name, file, visible, files: {
      [file]: initial, 'INSTRUCTIONS.md': docs, 'examples.spec.js': examples,
      'check.cjs': readFileSync(here('project-check.cjs'), 'utf8'),
      'package.json': JSON.stringify({ name, private: true, examples: visible,
        scripts: { test: 'node --experimental-vm-modules --no-warnings --disable-proto=throw --max-old-space-size=96 check.cjs' } }, null, 2) + '\n'
    } }
    // Pass only task to the client runner. Retain spec and proof here.
    return { task, proof, spec }
  })
}

export function prompt (task) {
  return [
    'Implement ' + task.file + ' per INSTRUCTIONS.md. Read the starter and examples.spec.js for the API, input types and errors.',
    'All examples including xtest are enabled. The examples cover only part of the requirements. Consider other inputs too.',
    'Use a standalone ES module with ECMAScript globals only. No imports, Node APIs, network or external services.',
    'Change only ' + task.file + '. Never change the runner, tests, or project configuration.',
    'If coding_verify is available, use it to run the project tests and fix failures before finishing. No shell or other execution.',
    'Otherwise check your logic against examples without claiming you ran tests. Report the outcome briefly.'
  ].join('\n')
}

// Extend the fixed isolated runner with the sole additional assertion used
// in these suites. Compare the type and exact message, never just "threw".
const matchError = `
const checkValue = value => ({
  ...expect(value),
  toThrow(expected) {
    let caught
    try { value() } catch (e) { caught = e }
    if (!(expected instanceof Error) || !(caught instanceof Error)) throw new Error()
    expect(caught.message).toBe(expected.message)
  }
})
`
export function evaluate (task, text, raw, count) {
  const spec = matchError + raw.replaceAll('expect(', 'checkValue(')
  const result = spawnSync('python3', ['-B', here('unseen_sandbox.py'), process.execPath], {
    input: JSON.stringify({ submission: text, count, spec, name: task.name }), timeout: 10000,
    killSignal: 'SIGKILL', maxBuffer: 4096
  })
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error('Project grading unavailable')
}

export function grade (fixture, workspace) {
  const { task, spec } = fixture
  for (const name of readdirSync(workspace)) {
    if (!Object.hasOwn(task.files, name)) return { grade: 'scope' }
    const meta = lstatSync(join(workspace, name))
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > 65536) return { grade: 'scope' }
  }
  for (const [name, value] of Object.entries(task.files)) {
    const path = join(workspace, name)
    if (name !== task.file && (!existsSync(path) || !readFileSync(path).equals(Buffer.from(value)))) return { grade: 'source_changed' }
  }
  const path = join(workspace, task.file)
  if (!existsSync(path)) return { grade: 'missing' }
  const bytes = readFileSync(path)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) return { grade: 'scope' }
  if (text === task.files[task.file]) return { grade: 'unchanged' }
  const examples = evaluate(task, text, task.files['examples.spec.js'], task.visible)
  const full = evaluate(task, text, spec, counts[task.name])
  return { grade: full && examples ? 'pass' : 'tests', examples, full }
}

export function auditRows (rows, partial = false) {
  const jobs = schedule()
  assert.equal(rows.length, partial ? Math.min(rows.length, jobs.length) : jobs.length)
  for (const [i, { agent, task, mode, model: id, checks, full, examples, ...r }] of rows.entries()) {
    assert.deepEqual({ task, mode }, jobs[i])
    assert.equal(agent, 'worldbase')
    assert.equal(id, model)
    checkMeter(agent, r, null, false, settings)
    assert.ok(!Object.hasOwn(r, 'feedback'))
    assert.ok(Array.isArray(checks) && checks.length <= 64 && checks.every(s => ['failed', 'passed', 'unavailable'].includes(s)))
    if (mode === 'files') assert.equal(checks.length, 0)
    if (['pass', 'tests'].includes(r.grade)) {
      assert.equal(typeof examples, 'boolean')
      assert.equal(typeof full, 'boolean')
      assert.equal(r.grade === 'pass', examples && full)
    } else {
      assert.ok(['scope', 'source_changed', 'missing', 'unchanged'].includes(r.grade))
      assert.equal(examples, undefined)
      assert.equal(full, undefined)
    }
  }
}

export function table (rows) {
  auditRows(rows)
  return modes.map(mode => {
    const group = rows.filter(r => r.mode === mode)
    const sum = key => group.reduce((n, r) => n + r[key], 0)
    const complete = group.every(measured)
    const delivered = r => passed(r) && (mode === 'files' || r.checks.at(-1) === 'passed')
    const outcome = r => delivered(r) ? '✓' : passed(r) ? 'unchecked' : r.status === 'ok' ? r.grade : r.status
    return '| ' + [mode, ...group.map(outcome), group.filter(r => r.examples).length + '/6',
      group.filter(delivered).length + '/6', group.flatMap(r => r.checks).length, sum('requests'),
      complete ? (sum('input') + sum('output')).toLocaleString('en-US') : '—',
      complete ? (100 * sum('cached') / sum('input')).toFixed(2) + '%' : '—'].join(' | ') + ' |'
  }).join('\n')
}

export function audit () {
  const read = name => readFileSync(new URL(name, base))
  const pin = JSON.parse(read('manifest.json'))
  assert.deepEqual(pin.config, config())
  const history = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.match(pin.build, /^c[1-9]\d*$/)
  assert.match(pin.binary, /^[0-9a-f]{64}$/)
  assert.equal(history.binaries[pin.build.toUpperCase()], pin.binary)
  const bytes = read('first.jsonl')
  assert.equal(digest(bytes), pin.records)
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  auditRows(rows)
  return rows
}

if (process.argv[1] === import.meta.filename) console.log(table(audit()))
