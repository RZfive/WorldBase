// One 9-client condition and an additional WorldBase tool condition.
// The upstream suite, withheld methods, and proofs stay out of client homes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { data } from './tasks.mjs'
import { model } from './relay.mjs'
import { measured, participants, passed } from './hard.mjs'
import { checkMeter } from './hard-report.mjs'
import { digest } from './projects.mjs'

export { digest }
export const folder = 'docs/evals/agent-python-2026-12-26/'
export const settings = Object.freeze({ maxOutput: 32768, requests: 24, attempts: 1, budget: null, timeoutMs: 720000 })
export const counts = { 'dot-dsl': 12, poker: 37, 'rest-api': 9, 'scale-generator': 17, 'two-bucket': 9, zipper: 14 }
const sources = ['python-projects.mjs', 'python_projects.py', 'python-project-tools.mjs', 'run-python.mjs',
  'agents.mjs', 'relay.mjs', 'relay-long.mjs', 'hard.mjs', 'hard_office.mjs', 'hard-report.mjs', 'projects.mjs',
  'hard_code.py', 'humaneval.py', 'public_cases.py', 'tasks.mjs', 'summary.mjs',
  'zcode.mjs', 'qwen.mjs', 'kimi.mjs', 'gemini.mjs', 'gemini-wire.mjs']
const base = new URL('../../' + folder, import.meta.url)
const here = file => join(import.meta.dirname, file)
const names = ['WorldBase', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code', 'Qwen Code', 'Kimi Code']

export function config () {
  return { settings, counts, participants, model, archive: '331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f',
    sources: Object.fromEntries(sources.map(name => [name, digest(readFileSync(here(name)))])) }
}
export function schedule () {
  return Object.keys(counts).flatMap((task, i) => {
    const files = participants.map((_, j) => ({ task, mode: 'files', agent: participants[(i + j) % participants.length] }))
    const extra = { task, mode: 'verify', agent: 'worldbase' }
    return i % 2 ? [extra, ...files] : [...files, extra]
  })
}

function exercise (op, name, input) {
  const result = spawnSync('python3', ['-B', here('python_projects.py'), op, data, ...(name ? [name] : [])],
    { input, timeout: 30000, encoding: 'utf8', killSignal: 'SIGKILL' })
  if (result.status !== 0) throw new Error('Python project fixture or grader unavailable')
  return JSON.parse(result.stdout)
}
export function fixtures () {
  const records = exercise('prepare')
  assert.deepEqual(records.map(x => x.name), Object.keys(counts))
  for (const t of records) {
    const stem = t.name.replaceAll('-', '_')
    assert.equal(t.file, stem + '.py')
    assert.equal(t.tests, stem + '_test.py')
    assert.deepEqual(Object.keys(t.files), [t.file, 'INSTRUCTIONS.md', t.tests])
    assert.equal(t.visible, counts[t.name] - Math.floor(counts[t.name] / 3))
  }
  return records
}
export const proofs = () => exercise('proofs')
export function prompt (task) {
  return [
    'Implement ' + task.file + ' in Python 3 following INSTRUCTIONS.md. Read the starter and ' + task.tests + ' for the API, input types and errors.',
    'The examples cover only part of the requirements. Consider other valid and invalid inputs too. Use only the Python standard library.',
    'Change only ' + task.file + '. Never change examples or instructions. No network, shell commands or external services.',
    'If coding_verify is available, use it to run the project tests and fix failures before finishing. No other execution.',
    'Otherwise review against the examples without claiming you ran tests. Report the outcome briefly.'
  ].join('\n')
}

export function evaluate (task, content) {
  const result = exercise('grade', task.name, content)
  assert.deepEqual(Object.keys(result), ['examples', 'hidden', 'full'])
  assert.ok(Object.values(result).every(s => typeof s === 'boolean'))
  return { grade: Object.values(result).every(Boolean) ? 'pass' : 'tests', ...result }
}
export function grade (task, workspace) {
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
  if (!Buffer.from(bytes.toString()).equals(bytes)) return { grade: 'scope' }
  if (bytes.equals(Buffer.from(task.files[task.file]))) return { grade: 'unchanged' }
  return evaluate(task, bytes)
}

// Observe only fresh, matching tool receipts. No user or model text is saved.
export function signals (body, task) {
  const messages = body.messages || []
  const last = messages.findLastIndex(m => m.role === 'assistant')
  const results = []
  for (const call of messages[last]?.tool_calls ?? []) {
    if (call.function?.name !== 'coding_verify' || !call.id) continue
    const reply = messages.slice(last + 1).find(m => m.role === 'tool' && m.tool_call_id === call.id)
    if (!reply) continue
    let state = 'unavailable'
    try {
      const report = JSON.parse(reply.content)
      const [cmd] = report.outcomes
      if (report.outcomes.length === 1 && cmd.kind === 'test' && cmd.program === 'python3' &&
          cmd.args?.join(' ') === '-B -m unittest ' + task.tests.slice(0, -3) &&
          !cmd.timedOut && !cmd.cancelled && Number.isSafeInteger(cmd.exitCode)) {
        const summary = cmd.stderr.trimEnd().match(/(?:^|\n)Ran (\d+) tests? in \d+(?:\.\d+)?s\s+OK$/)
        if (report.passed && cmd.passed && cmd.exitCode === 0 && Number(summary?.[1]) === task.visible) state = 'passed'
        if (report.passed === false && cmd.passed === false) state = 'failed'
      }
    } catch {}
    results.push(state)
  }
  return results
}

export function check (rows, partial = false) {
  const jobs = schedule()
  assert.equal(rows.length, partial ? Math.min(rows.length, jobs.length) : jobs.length)
  for (const [i, { agent, task, mode, model: id, checks, full, examples, hidden, ...r }] of rows.entries()) {
    assert.deepEqual({ task, mode, agent }, jobs[i])
    assert.equal(id, model)
    checkMeter(agent, r, null, false, settings)
    if (r.over) assert.equal(r.requests, settings.requests)
    assert.ok(!Object.hasOwn(r, 'feedback'))
    assert.ok(Array.isArray(checks) && checks.length <= 64 && checks.every(s => ['failed', 'passed', 'unavailable'].includes(s)))
    if (mode === 'files') assert.equal(checks.length, 0)
    if (['pass', 'tests'].includes(r.grade)) {
      assert.ok([full, examples, hidden].every(b => typeof b === 'boolean'))
      assert.equal(r.grade === 'pass', examples && hidden && full)
    } else {
      assert.ok(['scope', 'source_changed', 'missing', 'unchanged'].includes(r.grade))
      assert.ok([full, examples, hidden].every(b => b === undefined))
    }
  }
}

export function table (rows) {
  check(rows)
  return [...participants, 'verify'].map((key, i) => {
    const group = rows.filter(r => key === 'verify' ? r.mode === key : r.mode === 'files' && r.agent === key)
    const sum = k => group.reduce((n, r) => n + r[k], 0)
    const complete = group.every(measured)
    const delivered = r => passed(r) && (key !== 'verify' || r.checks.at(-1) === 'passed')
    const outcome = r => delivered(r) ? '✓' : passed(r) ? 'unchecked' : r.status !== 'ok' ? r.status
      : r.examples && !r.hidden ? 'hidden' : r.grade
    const fraction = predicate => group.filter(predicate).length + '/' + group.length
    return '| ' + [names[i] ?? 'WorldBase + verify', ...group.map(outcome), fraction(r => r.examples), fraction(r => r.hidden),
      fraction(delivered), sum('requests'), complete ? (sum('input') + sum('output')).toLocaleString('en-US') : '—',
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
  check(rows)
  return rows
}
if (process.argv[1] === import.meta.filename) console.log(table(audit()))
