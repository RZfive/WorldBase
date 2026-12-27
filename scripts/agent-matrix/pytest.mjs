// Additional SWE-bench Verified cases. The 22k-character issue contains a
// full example. All clients receive it verbatim, with the same request limit.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clients, config as original, limits, stats } from './extended.mjs'
import { checkMeter } from './hard-report.mjs'
import { passed } from './hard.mjs'
import { digest, eligible } from './maintenance.mjs'
import { model } from './relay.mjs'
import { labels } from './reliability.mjs'
import { data } from './tasks.mjs'

export const folder = 'docs/evals/agent-pytest-2026-12-26/'
export const root = new URL('../../' + folder, import.meta.url)
export const cases = JSON.parse(readFileSync(new URL('pytest.lock.json', import.meta.url))).cases
export const ids = Object.keys(cases)
export const agents = clients('extended')
export const rules = limits('extended')
export const plan = ids.flatMap((task, i) => agents.map((_, j) => ({ task, agent: agents[(i + j) % agents.length] })))

export function config () {
  const { original: common, sources } = original('extended')
  const files = ['pytest.mjs', 'run-pytest.mjs', 'pytest_suite.py', 'pytest.lock.json', 'pytest.requirements.txt', 'hard-report.mjs']
  return {
    model, plan, rules, sources: { ...common.sources, ...sources, ...Object.fromEntries(
      files.map(f => [f, digest(readFileSync(new URL(f, import.meta.url)))])
    ) }
  }
}

export function manifest (build) {
  assert.match(build, /^c[1-9]\d*$/)
  const history = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  const binary = history.binaries[build.toUpperCase()]
  assert.match(binary, /^[0-9a-f]{64}$/)
  return { build, binary, config: config() }
}

export function py (op, ...args) {
  const run = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'pytest_suite.py'), op, data, ...args], {
    env: { LANG: 'en_US.UTF-8' }, encoding: 'utf8', timeout: op === 'verify' ? 360000 : 70000,
    maxBuffer: 16 * 1024 * 1024
  })
  if (run.status !== 0) throw new Error('pytest fixture failed. Run the offline preflight.')
  return run.stdout.trim()
}

export function tasks () {
  const issues = JSON.parse(py('tasks'))
  assert.deepEqual(issues.map(row => row.id), ids)
  for (const { id, domain, repo, root: path, issue, ...rest } of issues) {
    assert.deepEqual({ domain, repo, path }, { domain: 'coding', repo: cases[id].repo, path: 'src/' })
    assert.deepEqual(rest, {})
    assert.ok(issue.length > 0 && issue.length <= 24000)
  }
  return issues
}

export function check (rows, partial = false) {
  if (!partial) assert.equal(rows.length, plan.length)
  for (const [n, row] of rows.entries()) {
    const { agent, task, domain, model: used, attempts, ...rest } = row
    assert.deepEqual({ agent, task }, plan[n])
    assert.equal(domain, 'coding')
    assert.equal(used, model)
    assert.deepEqual(rest, {})
    assert.ok(attempts.length > 0 && attempts.length <= rules.attempts)
    for (const [i, a] of attempts.entries()) {
      checkMeter(agent, a, null, false, rules)
      if (a.over) assert.equal(a.requests, rules.requests)
      assert.ok(!Object.hasOwn(a, 'feedback'))
      assert.ok(['scope', 'unchanged', 'tests', 'pass'].includes(a.grade))
      assert.equal(i + 1 < attempts.length, i + 1 < rules.attempts && eligible(a))
    }
  }
}

export function table (rows) {
  check(rows)
  return agents.map(agent => {
    const sample = rows.filter(r => r.agent === agent)
    const t = stats(rows, agent)
    const cells = ids.map(task => {
      const { attempts } = sample.find(r => r.task === task)
      const last = attempts.at(-1)
      if (passed(last)) return attempts.map(a => a.requests).join(' + ')
      const reason = last.status === 'ok' ? last.grade : last.status
      return '× ' + reason + (last.grade === 'pass' ? '*' : '')
    })
    const n = '/' + ids.length
    return '| ' + [labels[agent], ...cells, t.first + n, t.final + n, t.finalFile + n, t.requests,
      t.tokens?.toLocaleString('en-US') ?? '—', t.hitRate == null ? '—' : (t.hitRate * 100).toFixed(2) + '%'
    ].join(' | ') + ' |'
  }).join('\n')
}

export function csv (rows) {
  check(rows)
  return ['agent,task,attempt,status,grade,passed,requests,input,cached,output,elapsed_ms',
    ...rows.flatMap(r => r.attempts.map((a, i) => [r.agent, r.task, i + 1, a.status, a.grade,
      Number(passed(a)), a.requests, a.input, a.cached, a.output, a.elapsedMs].join(',')))].join('\n') + '\n'
}

export function audit () {
  const file = name => readFileSync(new URL(name, root))
  const { records, ...pin } = JSON.parse(file('manifest.json'))
  assert.deepEqual(pin, manifest(pin.build))
  const bytes = file('first.jsonl')
  assert.equal(digest(bytes), records)
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  assert.equal(csv(rows), file('comparison.csv').toString())
  return rows
}

if (process.argv[1] === import.meta.filename) console.log(table(audit()))
