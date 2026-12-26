import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { model, relay } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'
import { data } from './tasks.mjs'
import { measured, participants, passed } from './hard.mjs'
import { cases, eligible, evaluate, instructions, limits, queue } from './depth.mjs'
import { checkRows } from './depth-report.mjs'

// Keep each client's workspace, reset its config and roll up every repair.
// Only fixed check names/locations enter the next request. The ordinary
// two-submission runner stays frozen for reproducibility.
async function attempt (job, task, apiKey, send) {
  const { agent, attempts, workspace, dir } = job
  const home = join(dir, 'home-' + attempts.length)
  mkdirSync(home, { mode: 0o700 })
  const prompt = instructions(task, attempts)
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget: Infinity, maxOutput: limits.maxOutput, signal: upstream.signal, send })
  let timer, elapsedMs, code, usage, expired = false, stdout = ''
  try {
    const { command, args, ...config } = launch(agent, { home, workspace, prompt, model, ...proxy })
    const start = performance.now()
    const proc = spawn(command, args, { ...config, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    if (agent === 'worldbase') proc.stdout.on('data', piece => { stdout = (stdout + piece).slice(-500000) })
    else proc.stdout.resume()
    timer = setTimeout(() => {
      expired = true
      try { process.kill(-proc.pid, 'SIGKILL') } catch {}
    }, limits.timeoutMs)
    ;[code] = await once(proc, 'close')
    const elapsed = performance.now() - start
    elapsedMs = Math.round(elapsed)
    expired ||= elapsed >= limits.timeoutMs
  } finally {
    clearTimeout(timer)
    const drain = setTimeout(() => upstream.abort(), 60000)
    try { usage = await proxy.close() } finally { clearTimeout(drain) }
  }
  let stopReason
  let failed = code !== 0 || !!usage.failure || !usage.requests
  if (agent === 'worldbase') {
    try {
      const result = JSON.parse(stdout)
      failed ||= result.done !== true
      if (incompleteReasons.has(result.stop_reason)) stopReason = result.stop_reason
    } catch { failed = true }
  }
  const status = expired ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  return { status, budget: limits.budget, elapsedMs, ...usage, stopReason: status === 'incomplete' ? stopReason : undefined }
}

export async function batch (task, names, { apiKey, out, failures, send, execute = attempt }) {
  if (names.length > 2 || process.platform !== 'darwin') throw new Error('Requires macOS sandbox-exec, at most two clients')
  queue(names)
  const jobs = []
  try {
    for (const agent of names) {
      const dir = mkdtempSync('/private/tmp/wb-matrix-')
      const workspace = join(dir, 'work')
      jobs.push({ agent, dir, workspace, attempts: [] })
      mkdirSync(workspace, { mode: 0o700 })
      for (const [file, text] of Object.entries(task.files)) writeFileSync(join(workspace, file), text, { flag: 'wx' })
    }
    let active = jobs
    for (let round = 1; round <= limits.attempts && active.length; round++) {
      const results = await Promise.allSettled(active.map(job => execute(job, task, apiKey, send)))
      const next = []
      // Untrusted Python runs only in a separate sandbox after both clocks stop.
      for (const [i, job] of active.entries()) {
        const { agent, attempts, workspace } = job
        const row = results[i].value ?? { status: 'error', failure: 'runner', requests: 0, steps: [] }
        let observed
        try {
          Object.assign(row, evaluate(task, workspace, products => { observed = products }))
        } catch { row.grade = 'grader_error' }
        attempts.push(row)
        if (failures && observed && !passed(row)) {
          for (const [name, content] of Object.entries(observed)) {
            writeFileSync(join(failures, [task.id, agent, round, name, 'txt'].join('.')), content, { flag: 'wx', mode: 0o600 })
          }
        }
        console.log(task.id, agent, round, row.grade, row.status, row.requests, row.input, row.output, row.failure ?? '')
        if (round < limits.attempts && eligible(row)) next.push(job)
      }
      active = next
    }
    const records = jobs.map(({ agent, attempts }) => ({ agent, task: task.id, model, domain: task.domain, attempts }))
    appendFileSync(out, records.map(row => JSON.stringify(row) + '\n').join(''))
    return records
  } finally {
    for (const { dir } of jobs) rmSync(dir, { recursive: true, force: true })
  }
}

async function main () {
  const { values } = parseArgs({ options: {
    agents: { type: 'string' }, out: { type: 'string' }, resume: { type: 'boolean' },
    'opencode-auth': { type: 'boolean' }, 'keep-failures': { type: 'boolean' }, live: { type: 'boolean' }
  } })
  const agents = values.agents?.split(',') ?? participants
  const plan = queue(agents)
  const tasks = cases()
  if (!values.live) return console.log({ model, limits, agents, tasks: tasks.map(t => t.id), jobs: plan.length })
  if (!values.out || process.platform !== 'darwin') throw new Error('Use --out FILE on macOS')
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Provide --opencode-auth or WORLDBASE_E2E_API_KEY')
  const out = resolve(values.out)
  if (!values.resume) writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const raw = readFileSync(out, 'utf8')
  if (raw && !raw.endsWith('\n')) throw new Error('Incomplete record')
  const done = raw.split('\n').filter(Boolean).map(JSON.parse)
  checkRows(done, agents, true)
  const failures = values['keep-failures'] ? mkdtempSync(join(data, 'depth-failures-')) : null
  console.log(out, failures ?? '', 'completed', done.length)
  let index = done.length
  while (index < plan.length) {
    const task = tasks.find(t => t.id === plan[index].task)
    const names = plan.slice(index, index + 2).filter(v => v.task === task.id).map(v => v.agent)
    const rows = await batch(task, names, { apiKey, out, failures })
    index += rows.length
    if (rows.some(r => r.attempts.some(a => !measured(a) || a.grade === 'grader_error'))) {
      process.exitCode = 1
      return
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
