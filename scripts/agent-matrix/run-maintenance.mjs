// A fresh home for each submission, a fresh repository for each job.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { measured, participants } from './hard.mjs'
import { model, relay } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'
import { check, config, digest, eligible, folder, prompt, py, schedule, settings, tasks } from './maintenance.mjs'

const { budget, maxOutput, timeoutMs } = settings

async function submit (job, task, apiKey, send) {
  const { agent, dir, workspace, attempts } = job
  const home = mkdtempSync(join(dir, 'home-'))
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget: Infinity, maxOutput, send, signal: upstream.signal })
  let timer, usage, code, elapsedMs, stdout = '', expired = false
  try {
    const { command, args, ...options } = launch(agent, {
      home, workspace, prompt: prompt(task, attempts.at(-1)), model, ...proxy
    })
    const started = performance.now()
    const proc = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    if (agent === 'worldbase') proc.stdout.on('data', piece => { stdout = (stdout + piece).slice(-500000) })
    else proc.stdout.resume()
    timer = setTimeout(() => {
      expired = true
      try { process.kill(-proc.pid, 'SIGKILL') } catch {}
    }, timeoutMs)
    ;[code] = await once(proc, 'close')
    const elapsed = performance.now() - started
    elapsedMs = Math.round(elapsed)
    expired ||= elapsed >= timeoutMs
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
  const record = { status, budget, elapsedMs, ...usage }
  if (status === 'incomplete') record.stopReason = stopReason
  return record
}

export async function runPair (task, agents, { out, apiKey, send }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(agents.length && agents.length <= 2 && new Set(agents).size === agents.length &&
    agents.every(a => participants.includes(a)))
  const jobs = []
  try {
    // Finish both copies before starting either clock.
    for (const agent of agents) {
      const dir = mkdtempSync('/private/tmp/wb-matrix-')
      const workspace = join(dir, 'work')
      jobs.push({ agent, dir, workspace, attempts: [] })
      mkdirSync(workspace, { mode: 0o700 })
      py('unpack', task.id, workspace)
    }
    let active = jobs
    for (let round = 1; active.length && round <= settings.attempts; round++) {
      const results = await Promise.allSettled(active.map(job => submit(job, task, apiKey, send)))
      const next = []
      for (const [i, job] of active.entries()) {
        const r = results[i].value ?? { status: 'error', failure: 'runner', steps: [], requests: 0 }
        try { r.grade = py('grade', task.id, job.workspace) } catch { r.grade = 'grader_error' }
        job.attempts.push(r)
        if (eligible(r)) next.push(job)
      }
      active = next
    }
    const rows = jobs.map(({ agent, attempts }) => ({ task: task.id, domain: task.domain, agent, model, attempts }))
    appendFileSync(out, rows.map(r => JSON.stringify(r) + '\n').join(''))
    return rows
  } finally {
    for (const { dir } of jobs) rmSync(dir, { recursive: true, force: true })
  }
}

export function bindRun (out, binary, resume) {
  const path = out + '.build.json'
  const identity = { binary: digest(readFileSync(binary)), config: config() }
  if (resume) assert.deepEqual(JSON.parse(readFileSync(path)), identity, 'Cannot resume with another build or protocol')
  else {
    if (existsSync(out)) throw new Error('Use a new output path or --resume')
    writeFileSync(path, JSON.stringify(identity, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  }
  return identity.binary
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, 'opencode-auth': { type: 'boolean' }, resume: { type: 'boolean' }
  } })
  const cases = tasks()
  const plan = schedule()
  if (!values.live) return console.log({ model, settings, tasks: cases.map(t => t.id), jobs: plan.length })
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  const lock = JSON.parse(readFileSync(new URL('../../' + folder + 'manifest.json', import.meta.url)))
  assert.deepEqual(lock.config, config())
  const binary = process.env.WORLDBASE_BENCH_BIN
  if (!binary) throw new Error('Set WORLDBASE_BENCH_BIN to the CLI under test')
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('No OpenCode Go key')
  const out = resolve(values.out)
  const hash = bindRun(out, binary, values.resume)
  console.log('CLI SHA-256', hash, hash === lock.binary ? lock.build : 'local build')
  if (!values.resume) writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const saved = readFileSync(out, 'utf8')
  if (saved && !saved.endsWith('\n')) throw new Error('Incomplete record')
  const prior = saved.split('\n').filter(Boolean).map(JSON.parse)
  check(prior, true)
  let index = prior.length
  while (index < plan.length) {
    const task = cases.find(t => t.id === plan[index].task)
    const agents = plan.slice(index, index + 2).filter(v => v.task === task.id).map(v => v.agent)
    const rows = await runPair(task, agents, { out, apiKey })
    for (const row of rows) console.log(++index, row.agent, row.task, row.attempts.map(r => r.status + '/' + r.grade).join(' -> '))
    if (rows.some(row => row.attempts.some(r => !measured(r) || r.grade === 'grader_error'))) {
      process.exitCode = 1
      return
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
