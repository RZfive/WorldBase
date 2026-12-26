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
import { assess, canRevise, challenges, measured, participants, passed, policy, promptFor } from './hard.mjs'

// A fresh client configuration per submission, but the entire unmodified
// workspace from submission one is visible for the single permitted repair.
async function attempt (job, task, apiKey, send) {
  const { agent, attempts, workspace, dir } = job
  const home = join(dir, 'home-' + attempts.length)
  mkdirSync(home, { mode: 0o700 })
  const prior = attempts.at(-1)
  const prompt = promptFor(task, prior?.feedback)
  const budget = policy.budget - (prior ? prior.input + prior.output : 0)
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget, maxOutput: policy.maxOutput, signal: upstream.signal, send })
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
    }, policy.timeoutMs)
    ;[code] = await once(proc, 'close')
    const elapsed = performance.now() - start
    elapsedMs = Math.round(elapsed)
    expired ||= elapsed >= policy.timeoutMs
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
  return { status, budget, elapsedMs, ...usage, stopReason: status === 'incomplete' ? stopReason : undefined }
}

export async function batch (task, names, { apiKey, out, failures, send, execute = attempt }) {
  if (names.length > 2 || process.platform !== 'darwin') throw new Error('Requires macOS sandbox-exec, at most two clients')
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
    for (let round = 1; round <= policy.attempts && active.length; round++) {
      const results = await Promise.allSettled(active.map(job => execute(job, task, apiKey, send)))
      const next = []
      // Grade only after both clocks and proxies have stopped. Untrusted
      // Python never runs in the parent, CLI or its workspace.
      for (const [i, job] of active.entries()) {
        const { agent, attempts, workspace } = job
        const row = results[i].value ?? { status: 'error', failure: 'runner', requests: 0, steps: [] }
        let observed
        try {
          Object.assign(row, assess(task, workspace, products => { observed = products }))
        } catch { row.grade = 'grader_error' }
        attempts.push(row)
        if (failures && observed && !passed(row)) {
          for (const [name, content] of Object.entries(observed)) {
            writeFileSync(join(failures, [task.id, agent, round, name, 'txt'].join('.')), content, { flag: 'wx', mode: 0o600 })
          }
        }
        console.log(task.id, agent, round, row.grade, row.status, row.requests, row.input, row.output, row.failure ?? '')
        if (round === 1 && canRevise(row)) next.push(job)
      }
      active = next
    }
    const records = jobs.map(({ agent, attempts }) => ({ agent, task: task.id, model, domain: task.domain, attempts }))
    for (const record of records) appendFileSync(out, JSON.stringify(record) + '\n')
    return records
  } finally {
    for (const { dir } of jobs) rmSync(dir, { recursive: true, force: true })
  }
}

function choose (arg, pool) {
  const selected = arg ? arg.split(',') : pool
  if (selected.some(v => !pool.includes(v)) || new Set(selected).size !== selected.length) throw new Error('Choose unique names from ' + pool)
  return selected
}

async function main () {
  const { values } = parseArgs({ options: {
    agents: { type: 'string', default: 'worldbase,pi' }, tasks: { type: 'string' }, out: { type: 'string' },
    'opencode-auth': { type: 'boolean' }, 'keep-failures': { type: 'boolean' }, live: { type: 'boolean' }
  } })
  const agents = choose(values.agents, participants)
  const tasks = challenges()
  const selected = choose(values.tasks, tasks.map(t => t.id))
  if (!values.live) {
    console.log({ agents, model, policy, selected })
    return
  }
  if (!values.out || process.platform !== 'darwin') throw new Error('Use --out <new file> on macOS')
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Provide --opencode-auth or WORLDBASE_E2E_API_KEY')
  const out = resolve(values.out)
  writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const failures = values['keep-failures'] ? mkdtempSync(join(data, 'hard-failures-')) : null
  console.log(out, failures ?? '')
  for (const [i, task] of tasks.entries()) {
    if (!selected.includes(task.id)) continue
    const offset = i % agents.length
    const ordered = agents.slice(offset).concat(agents.slice(0, offset))
    for (let j = 0; j < ordered.length; j += 2) {
      const rows = await batch(task, ordered.slice(j, j + 2), { apiKey, out, failures })
      if (rows.some(r => r.attempts.some(a => !measured(a) || a.grade === 'grader_error'))) {
        process.exitCode = 1
        return
      }
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
