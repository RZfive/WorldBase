// One attempt per fresh workspace. Recalculation starts once both clients exit.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { clients, digest, fileTools, start, validateInstall } from './additional.mjs'
import { launch } from './agents.mjs'
import { check, config, engine, folder, grade, prompt, py, schedule, settings, source, tasks } from './formulas.mjs'
import { measured } from './hard.mjs'
import { model, relay } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'

async function run (cli, args, timeoutMs, capture) {
  const started = performance.now()
  const proc = spawn(cli.command, args, { cwd: cli.cwd, env: cli.env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  let expired = false, stdout = ''
  if (capture) proc.stdout.on('data', part => { stdout = (stdout + part).slice(-500000) })
  else proc.stdout.resume()
  const timer = setTimeout(() => {
    expired = true
    try { process.kill(-proc.pid, 'SIGKILL') } catch {}
  }, timeoutMs)
  try {
    const [code] = await once(proc, 'close')
    const elapsed = performance.now() - started
    return { stdout, code, expired: expired || elapsed >= timeoutMs, elapsedMs: Math.round(elapsed) }
  } finally { clearTimeout(timer) }
}

export async function execute (job, task, { apiKey, send }) {
  const { home, workspace, agent, mode } = job
  const extra = clients.includes(agent)
  const upstream = new AbortController()
  const proxy = await relay({
    apiKey, agent, budget: Infinity, maxOutput: settings.maxOutput, signal: upstream.signal,
    send: extra ? fileTools(agent, send) : send
  })
  let result, usage
  try {
    const options = { home, workspace, model, prompt: prompt(task, mode), ...proxy }
    const cli = extra ? start(agent, options) : launch(agent, options)
    if (mode === 'xlsx') {
      assert.equal(agent, 'worldbase')
      const i = cli.args.indexOf('--allowed-tools')
      assert.ok(i > 0)
      cli.args[i + 1] = 'doc_parse,doc_draft'
    }
    if (cli.setup) {
      const setup = await run(cli, cli.setup, 45000, false)
      if (setup.expired || setup.code !== 0) throw new Error('Local setup failed')
    }
    result = await run(cli, cli.args, settings.timeoutMs, agent === 'worldbase')
  } finally {
    const drain = setTimeout(() => upstream.abort(), 60000)
    try { usage = await proxy.close() } finally { clearTimeout(drain) }
  }
  let stopReason, failed = result.code !== 0 || !measured(usage)
  if (agent === 'worldbase') {
    try {
      const report = JSON.parse(result.stdout)
      failed ||= report.done !== true
      if (incompleteReasons.has(report.stop_reason)) stopReason = report.stop_reason
    } catch { failed = true }
  }
  const status = result.expired ? 'timeout' : usage.over ? 'budget' : failed ? 'error' : stopReason ? 'incomplete' : 'ok'
  const record = { task: task.id, agent, mode, model, status, budget: null, elapsedMs: result.elapsedMs, ...usage }
  if (status === 'incomplete') record.stopReason = stopReason
  return record
}

export async function pair (plan, task, { apiKey, send, out }) {
  assert.ok(plan.length > 0 && plan.length <= 2 && plan.every(row => row.task === task.id))
  const dirs = []
  try {
    const jobs = plan.map(item => {
      const dir = mkdtempSync('/private/tmp/wb-matrix-')
      dirs.push(dir)
      const home = join(dir, 'home'), workspace = join(dir, 'work')
      for (const path of [home, workspace]) mkdirSync(path, { mode: 0o700 })
      const [file, bytes] = source(task, item.mode)
      writeFileSync(join(workspace, file), bytes, { flag: 'wx' })
      return { ...item, home, workspace }
    })
    const results = await Promise.allSettled(jobs.map(job => execute(job, task, { apiKey, send })))
    const rows = results.map((result, i) => {
      if (result.status === 'rejected') return { ...plan[i], status: 'runner_error' }
      const { mode, workspace } = jobs[i]
      try { return { ...result.value, ...grade(task, mode, workspace) } } catch { return { ...result.value, grade: 'grader_error' } }
    })
    if (out) appendFileSync(out, rows.map(row => JSON.stringify(row) + '\n').join(''))
    return rows
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, verify: { type: 'boolean' }, out: { type: 'string' },
    'opencode-auth': { type: 'boolean' }, resume: { type: 'boolean' }
  } })
  const order = schedule()
  if (!values.live && !values.verify) return console.log({ settings, model, jobs: order.length })
  assert.equal(process.platform, 'darwin')
  assert.deepEqual(py('engine'), engine)
  if (values.verify) return console.log(py('verify'))
  validateInstall()
  const binary = process.env.WORLDBASE_BENCH_BIN
  if (!binary || !values.out) throw new Error('Specify WORLDBASE_BENCH_BIN and --out FILE')
  const identity = { binary: digest(readFileSync(binary)), config: config() }
  const lock = JSON.parse(readFileSync(new URL('../../' + folder + 'manifest.json', import.meta.url)))
  assert.deepEqual(identity.config, lock.config)
  console.log('CLI SHA-256', identity.binary, identity.binary === lock.binary ? lock.build : 'local build')
  const inputs = tasks()
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('No OpenCode Go key')
  const out = resolve(values.out)
  if (values.resume) assert.deepEqual(JSON.parse(readFileSync(out + '.build.json')), identity)
  else {
    writeFileSync(out + '.build.json', JSON.stringify(identity, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  }
  const saved = readFileSync(out, 'utf8')
  if (saved && !saved.endsWith('\n')) throw new Error('Incomplete record')
  const rows = saved.split('\n').filter(Boolean).map(JSON.parse)
  check(rows, true)
  assert.equal(rows.length % 2, 0)
  while (rows.length < order.length) {
    const plan = order.slice(rows.length, rows.length + 2)
    const task = inputs.find(t => t.id === plan[0].task)
    const next = await pair(plan, task, { out, apiKey })
    rows.push(...next)
    console.log(rows.length, task.id, next.map(r => [r.agent, r.mode, r.status, r.grade].join('/')).join(' '))
    check(rows, true)
  }
  check(rows)
}

if (process.argv[1] === import.meta.filename) await main()
