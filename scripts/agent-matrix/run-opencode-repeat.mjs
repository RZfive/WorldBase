// Orchestration only. A fresh process invokes the already pinned runner.
// Segments bind to a single plan. A resume may skip only previously logged
// items in order, including unmetered attempts. It cannot retry a failure.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { check, cohort, config, folder, suites } from './opencode-repeat.mjs'
import { trials } from './reliability.mjs'

function load (file) {
  const raw = readFileSync(file, 'utf8')
  if (raw && !raw.endsWith('\n')) throw new Error('Incomplete record')
  return raw.split('\n').filter(Boolean).map(JSON.parse)
}

export function remaining (suite, from) {
  assert.ok(suites.includes(suite))
  const plan = config()
  assert.ok(Number.isSafeInteger(from) && from >= 0 && from <= plan[suite].ids.length)
  const sets = suite === 'standard' ? cohort.map(k => trials[k + '-c30'][0]) : [plan[suite].ids]
  return sets.flatMap(group => {
    const slice = group.slice(from)
    from = Math.max(0, from - group.length)
    return slice.length ? [slice] : []
  })
}

function main () {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' }, out: { type: 'string' }, resume: { type: 'boolean' },
    live: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  const { suite } = values
  const plan = config()
  const { records, ...registered } = JSON.parse(readFileSync(new URL('../../' + folder + 'manifest.json', import.meta.url)))
  assert.deepEqual(registered, plan)
  assert.ok(suites.includes(suite))
  if (!values.live) return console.log(plan.model, suite, plan[suite].ids.length)
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  const out = resolve(values.out)
  if (!values.resume) {
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
    writeFileSync(out + '.plan', JSON.stringify({ suite, plan }) + '\n', { flag: 'wx', mode: 0o600 })
  }
  assert.deepEqual(JSON.parse(readFileSync(out + '.plan')), { suite, plan })
  const prior = load(out)
  check(suite, prior, true)
  const runner = suite === 'standard' ? 'run.mjs' : suite === 'challenge' ? 'run-hard.mjs' : 'run-depth.mjs'
  for (const ids of remaining(suite, prior.length)) {
    const direct = suite === 'depth'
    const path = direct ? out : out + '.part-' + prior.length
    const args = [join(import.meta.dirname, runner), '--agents', 'opencode', '--live', '--out', path]
    if (values['opencode-auth']) args.push('--opencode-auth')
    if (direct) args.push('--resume')
    else args.push('--tasks', ids.join(','))
    if (suite === 'standard') args.push('--max-output', String(plan.standard.maxOutput))
    const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
    const batch = load(path).slice(direct ? prior.length : 0)
    check(suite, [...prior, ...batch], true)
    if (!direct && batch.length) appendFileSync(out, readFileSync(path))
    prior.push(...batch)
    if (result.status !== 0) {
      process.exitCode = 1
      return
    }
    assert.equal(batch.length, ids.length)
  }
  check(suite, prior)
}

if (process.argv[1] === import.meta.filename) main()
