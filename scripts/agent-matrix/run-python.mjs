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
import { model } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'
import { enablePython } from './python-project-tools.mjs'
import { longRelay } from './relay-long.mjs'
import { check, config, digest, evaluate, counts, fixtures, grade, proofs, prompt, schedule, settings, signals } from './python-projects.mjs'

const { timeoutMs, maxOutput } = settings

async function run (task, { mode, agent }, workspace, home, apiKey, send) {
  const checks = []
  const observe = async (url, options) => {
    if (mode === 'verify') checks.push(...signals(JSON.parse(options.body), task))
    return send(url, options)
  }
  const upstream = new AbortController()
  const proxy = await longRelay({ apiKey, agent, requests: settings.requests, maxOutput, signal: upstream.signal, send: observe })
  let timer, elapsedMs, code, usage, expired = false, stdout = ''
  try {
    const { command, args, ...options } = launch(agent, { model, prompt: prompt(task), workspace, home, ...proxy })
    if (mode === 'verify') {
      enablePython(args, options.env)
      args.push('--require-verification')
    }
    // Protect the starter instructions and examples at the OS layer.
    // Withheld cases are absent from the filesystem accessible to clients.
    for (const file of Object.keys(task.files)) {
      if (file !== task.file) args[1] += '\n(deny file-write* (literal ' + JSON.stringify(join(workspace, file)) + '))'
    }
    args[1] += '\n(deny file-write-unlink (literal ' + JSON.stringify(workspace) + '))'
    const start = performance.now()
    const proc = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    if (agent === 'worldbase') proc.stdout.on('data', part => { stdout = (stdout + part).slice(-500000) })
    else proc.stdout.resume()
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
  if (agent === 'worldbase') {
    try {
      const result = JSON.parse(stdout)
      failed ||= result.done !== true
      if (incompleteReasons.has(result.stop_reason)) stopReason = result.stop_reason
    } catch { failed = true }
  }
  const status = expired ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  const row = { task: task.name, mode, model, agent, elapsedMs, status, budget: null, checks, ...usage }
  if (status === 'incomplete') row.stopReason = stopReason
  return row
}

export async function attempt (task, job, apiKey, send = fetch) {
  if (process.platform !== 'darwin' || !schedule().some(j => j.task === task.name && j.task === job.task &&
    j.agent === job.agent && j.mode === job.mode)) throw new Error('Require macOS and a known job')
  const dir = mkdtempSync('/private/tmp/wb-project-')
  const workspace = join(dir, 'work')
  const home = join(dir, 'home')
  try {
    for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 })
    for (const [file, body] of Object.entries(task.files)) writeFileSync(join(workspace, file), body, { mode: 0o600, flag: 'wx' })
    const row = await run(task, job, workspace, home, apiKey, send)
    return { ...row, ...grade(task, workspace) }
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
  const reference = proofs()
  for (const task of cases) {
    if (evaluate(task, reference[task.name]).grade !== 'pass') throw new Error('Reference failed for ' + task.name)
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
  check(done, true)
  while (done.length < jobs.length) {
    const next = jobs.slice(done.length, done.length + 2)
    const results = await Promise.allSettled(next.map(job =>
      attempt(cases.find(r => r.name === job.task), job, apiKey)))
    const rows = results.map((result, i) => result.status === 'fulfilled' ? result.value : { ...next[i], status: 'runner_error' })
    appendFileSync(out, rows.map(r => JSON.stringify(r) + '\n').join(''))
    for (const r of rows) console.log(r.task, r.agent, r.mode, r.grade, r.status, r.requests, r.checks)
    done.push(...rows)
    check(done, true)
    if (rows.some(r => !measured(r))) {
      process.exitCode = 1
      return
    }
  }
  check(done)
}

if (process.argv[1] === import.meta.filename) await main()
