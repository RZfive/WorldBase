// Each condition starts with the same project but a new home and workspace.
// Grade against the hidden tests only after the client has closed.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { measured } from './hard.mjs'
import { model, relay } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'
import { enableChecks, verificationSignals } from './project-tools.mjs'
import { auditRows, config, digest, evaluate, counts, fixtures, grade, modes, prompt, schedule, settings } from './projects.mjs'

const { timeoutMs, maxOutput } = settings
const agent = 'worldbase'

async function run (task, mode, workspace, home, apiKey, send) {
  const checks = []
  const observe = async (url, options) => {
    checks.push(...verificationSignals(JSON.parse(options.body), task.visible))
    return send(url, options)
  }
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget: Infinity, maxOutput, signal: upstream.signal, send: observe })
  let timer, elapsedMs, code, usage, expired = false, stdout = ''
  try {
    const { command, args, ...options } = launch(agent, { model, prompt: prompt(task), workspace, home, ...proxy })
    if (mode === 'verify') {
      enableChecks(args, options.env)
      args.push('--require-verification')
    }
    // The client can only change the solution. The package manifest, test
    // command and public tests are fixed; the private suite is never here.
    for (const file of Object.keys(task.files)) {
      if (file !== task.file) args[1] += '\n(deny file-write* (literal ' + JSON.stringify(join(workspace, file)) + '))'
    }
    args[1] += '\n(deny file-write-unlink (literal ' + JSON.stringify(workspace) + '))'
    const start = performance.now()
    const proc = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    proc.stdout.on('data', part => { stdout = (stdout + part).slice(-500000) })
    timer = setTimeout(() => {
      expired = true
      try { process.kill(-proc.pid, 'SIGKILL') } catch {}
    }, timeoutMs)
    ;[code] = await once(proc, 'close')
    elapsedMs = Math.round(performance.now() - start)
    expired ||= elapsedMs >= timeoutMs
  } finally {
    clearTimeout(timer)
    const drain = setTimeout(() => upstream.abort(), 60000)
    try { usage = await proxy.close() } finally { clearTimeout(drain) }
  }
  let stopReason, failed = code !== 0 || !measured(usage)
  try {
    const result = JSON.parse(stdout)
    failed ||= result.done !== true
    if (incompleteReasons.has(result.stop_reason)) stopReason = result.stop_reason
  } catch { failed = true }
  const status = expired ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  const row = { task: task.name, mode, model, agent, elapsedMs, status, budget: null, checks, ...usage }
  if (status === 'incomplete') row.stopReason = stopReason
  return row
}

export async function attempt (fixture, mode, apiKey, send = fetch) {
  if (process.platform !== 'darwin' || !modes.includes(mode)) throw new Error('Require macOS and a known mode')
  const dir = mkdtempSync('/private/tmp/wb-project-')
  const workspace = join(dir, 'work')
  const home = join(dir, 'home')
  const { task } = fixture
  try {
    for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 })
    for (const [file, body] of Object.entries(task.files)) writeFileSync(join(workspace, file), body, { mode: 0o600, flag: 'wx' })
    const row = await run(task, mode, workspace, home, apiKey, send)
    return { ...row, ...grade(fixture, workspace) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main () {
  const { values } = parseArgs({ options: {
    out: { type: 'string' }, resume: { type: 'boolean' }, live: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  const cases = fixtures()
  const jobs = schedule()
  if (!values.live) return console.log({ model, settings, counts, jobs: jobs.length })
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  for (const { task, proof, spec } of cases) {
    if (!evaluate(task, proof, spec, counts[task.name])) throw new Error('Reference failed for ' + task.name)
  }
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Missing OpenCode Go credential')
  const out = resolve(values.out)
  if (!process.env.WORLDBASE_BENCH_BIN) throw new Error('Select the WorldBase CLI build')
  const lock = JSON.stringify({ binary: digest(readFileSync(process.env.WORLDBASE_BENCH_BIN)), config: config() }) + '\n'
  if (!values.resume) {
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
    writeFileSync(out + '.build.json', lock, { flag: 'wx', mode: 0o600 })
  }
  if (readFileSync(out + '.build.json', 'utf8') !== lock) throw new Error('Different CLI or project configuration')
  const raw = readFileSync(out, 'utf8')
  if (raw && !raw.endsWith('\n')) throw new Error('Truncated record')
  const done = raw.split('\n').filter(Boolean).map(JSON.parse)
  auditRows(done, true)
  for (const { task, mode } of jobs.slice(done.length)) {
    const row = await attempt(cases.find(r => r.task.name === task), mode, apiKey)
    appendFileSync(out, JSON.stringify(row) + '\n')
    console.log(task, mode, row.grade, row.status, row.requests, row.checks)
    done.push(row)
    auditRows(done, true)
    if (!measured(row)) {
      process.exitCode = 1
      return
    }
  }
  auditRows(done)
}

if (process.argv[1] === import.meta.filename) await main()
