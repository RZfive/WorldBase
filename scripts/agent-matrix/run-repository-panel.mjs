import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { measured } from './hard.mjs'
import { tasks, digest } from './maintenance.mjs'
import { tasks as django } from './django.mjs'
import { tasks as pytest } from './pytest.mjs'
import { runPair as shortRun } from './run-maintenance.mjs'
import { runPair as longRun } from './run-extended.mjs'
import { runPair as runDjango } from './run-django.mjs'
import { runPair as runPytest } from './run-pytest.mjs'
import { config, check, directory, groups } from './repository-panel.mjs'

const runners = { original: longRun, django: runDjango, pytest: runPytest }
const issues = { original: tasks, django, pytest }

export function segment (jobs, offset) {
  const first = jobs[offset]
  const pair = jobs.slice(offset, offset + 2).filter(j => j.task === first.task)
  return { source: first.source, task: first.task, agents: pair.map(j => j.agent) }
}

async function main () {
  const { values } = parseArgs({ options: {
    group: { type: 'string' }, live: { type: 'boolean' }, out: { type: 'string' },
    resume: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  const plan = config()
  const { records, ...locked } = JSON.parse(readFileSync(new URL('../../' + directory + 'manifest.json', import.meta.url)))
  assert.deepEqual(locked, plan)
  if (!values.live) return console.log({ model: plan.model, build: plan.build, groups, sizes: groups.map(g => plan.jobs[g].length) })
  const group = values.group
  assert.ok(groups.includes(group))
  if (process.platform !== 'darwin' || !values.out || !process.env.WORLDBASE_BENCH_BIN) throw new Error('Provide a binary and --out FILE on macOS')
  const binary = resolve(process.env.WORLDBASE_BENCH_BIN)
  const identity = { ...plan, group, binary: digest(readFileSync(binary)) }
  console.log(identity.binary, identity.binary === plan.binary ? plan.build : 'local build')
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Missing OpenCode Go credential')
  const out = resolve(values.out)
  if (!values.resume) {
    writeFileSync(out + '.build.json', JSON.stringify(identity) + '\n', { flag: 'wx', mode: 0o600 })
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  }
  assert.deepEqual(JSON.parse(readFileSync(out + '.build.json')), identity)
  const raw = readFileSync(out, 'utf8')
  if (raw && !raw.endsWith('\n')) throw new Error('Incomplete record')
  const rows = raw.split('\n').filter(Boolean).map(JSON.parse)
  check(rows, group, true)
  const sources = new Map()
  const jobs = plan.jobs[group]
  while (rows.length < jobs.length) {
    const { source, task, agents } = segment(jobs, rows.length)
    if (!sources.has(source)) sources.set(source, issues[source]())
    const caseInfo = sources.get(source).find(t => t.id === task)
    assert.equal(digest(readFileSync(binary)), identity.binary)
    const run = group === 'paired' ? shortRun : runners[source]
    const result = await run(caseInfo, agents, { apiKey, out })
    rows.push(...result)
    check(rows, group, true)
    for (const r of result) console.log(group, task, r.agent, r.attempts.map(a => a.status + '/' + a.grade).join(' -> '))
    if (result.some(r => r.attempts.some(a => !measured(a)))) {
      process.exitCode = 1
      return
    }
  }
  check(rows, group)
}

if (process.argv[1] === import.meta.filename) await main()
