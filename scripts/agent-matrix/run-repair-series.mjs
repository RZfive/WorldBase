import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { tasks, digest } from './maintenance.mjs'
import { measured } from './hard.mjs'
import { runPair } from './run-maintenance.mjs'
import { builds, check, config, directory } from './repair-series.mjs'

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, resume: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  const plan = config()
  const { records, ...published } = JSON.parse(readFileSync(new URL('../../' + directory + 'manifest.json', import.meta.url)))
  assert.deepEqual(published, plan)
  if (!values.live) return console.log({ model: plan.model, rounds: plan.rounds, jobs: plan.jobs.length, builds })
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  const bins = {}
  const local = {}
  for (const b of builds) {
    const key = 'WORLDBASE_BIN_' + b.toUpperCase()
    if (!process.env[key]) throw new Error('Set ' + key)
    bins[b] = resolve(process.env[key])
    local[b] = digest(readFileSync(bins[b]))
    console.log(b, local[b], local[b] === plan.binaries[b] ? 'registered' : 'local build')
  }
  assert.notEqual(local[builds[0]], local[builds[1]])
  const identity = { ...plan, binaries: local }
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Missing OpenCode Go credential')
  const cases = tasks()
  const out = resolve(values.out)
  if (!values.resume) {
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
    writeFileSync(out + '.build.json', JSON.stringify(identity) + '\n', { flag: 'wx', mode: 0o600 })
  }
  assert.deepEqual(JSON.parse(readFileSync(out + '.build.json')), identity)
  const raw = readFileSync(out, 'utf8')
  if (raw && !raw.endsWith('\n')) throw new Error('Incomplete record')
  const rows = raw.split('\n').filter(Boolean).map(JSON.parse)
  check(rows, true)
  while (rows.length < plan.jobs.length) {
    const [a, b] = plan.jobs.slice(rows.length, rows.length + 2)
    assert.equal(a.build, b.build)
    assert.equal(a.task, b.task)
    process.env.WORLDBASE_BENCH_BIN = bins[a.build]
    assert.equal(digest(readFileSync(bins[a.build])), local[a.build])
    const task = cases.find(t => t.id === a.task)
    const result = await runPair(task, [a.agent, b.agent], { out, apiKey })
    rows.push(...result)
    check(rows, true)
    for (const r of result) console.log(a.round, a.build, r.task, r.agent, r.attempts.map(t => t.status + '/' + t.grade).join(' -> '))
    if (result.some(r => r.attempts.some(t => !measured(t)))) {
      process.exitCode = 1
      return
    }
  }
  check(rows)
}

if (process.argv[1] === import.meta.filename) await main()
