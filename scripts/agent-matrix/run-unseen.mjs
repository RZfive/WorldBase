// One start per client per task. A continuation can only append the next
// scheduled job. Never retry a miss or replace an unmetered interruption.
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
import { gradeSubmission, graders, inputs, instructions, schedule, settings } from './unseen.mjs'

const { budget, maxOutput, timeoutMs } = settings

async function submission (agent, task, { apiKey, send }) {
  const dir = mkdtempSync('/private/tmp/wb-matrix-')
  const home = join(dir, 'home')
  const workspace = join(dir, 'work')
  try {
    for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 })
    for (const [name, body] of Object.entries(task.files)) writeFileSync(join(workspace, name), body, { flag: 'wx' })
    const upstream = new AbortController()
    const proxy = await relay({ apiKey, agent, budget, maxOutput, signal: upstream.signal, send })
    let timer, elapsedMs, code, usage, expired = false, stdout = ''
    try {
      const { command, args, ...config } = launch(agent, { home, workspace, prompt: instructions(task), model, ...proxy })
      const start = performance.now()
      const proc = spawn(command, args, { ...config, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
      if (agent === 'worldbase') proc.stdout.on('data', piece => { stdout = (stdout + piece).slice(-500000) })
      else proc.stdout.resume()
      timer = setTimeout(() => {
        expired = true
        try { process.kill(-proc.pid, 'SIGKILL') } catch {}
      }, timeoutMs)
      ;[code] = await once(proc, 'close')
      const elapsed = performance.now() - start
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
    const row = { task: task.id, domain: task.domain, agent, model, status, budget, elapsedMs, ...usage }
    if (status === 'incomplete') row.stopReason = stopReason
    return { dir, workspace, row }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

export async function runPair (task, agents, { out, checks, apiKey, send }) {
  if (process.platform !== 'darwin' || agents.length > 2) throw new Error('At most two clients on macOS')
  schedule(agents)
  const jobs = await Promise.allSettled(agents.map(agent => submission(agent, task, { apiKey, send })))
  const rows = []
  // The grader runs only after both clients have stopped.
  for (const [i, job] of jobs.entries()) {
    if (job.status === 'rejected') {
      rows.push({ task: task.id, agent: agents[i], status: 'runner_error' })
      continue
    }
    const { dir, workspace, row } = job.value
    try {
      rows.push({ ...row, ...gradeSubmission(task, workspace, checks) })
    } catch {
      rows.push({ ...row, grade: 'grader_error' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  for (const r of rows) appendFileSync(out, JSON.stringify(r) + '\n')
  return rows
}

export function completedPrefix (rows, plan) {
  for (const [i, r] of rows.entries()) {
    if (r.task !== plan[i]?.task || r.agent !== plan[i]?.agent || r.model !== model ||
        r.budget !== budget || r.maxOutput !== maxOutput || r.grade === 'grader_error' || !r.requests) {
      throw new Error('Review the incomplete or out-of-order record at row ' + (i + 1))
    }
  }
  return rows.length
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, agents: { type: 'string' },
    'opencode-auth': { type: 'boolean' }, resume: { type: 'boolean' }
  } })
  const tasks = inputs()
  const plan = schedule(values.agents?.split(','))
  if (!values.live) return console.log({ model, settings, tasks: tasks.map(t => t.id), submissions: plan.length })
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  const checks = graders()
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Provide --opencode-auth or WORLDBASE_E2E_API_KEY')
  const out = resolve(values.out)
  if (!values.resume) writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const bytes = readFileSync(out, 'utf8')
  if (bytes && !bytes.endsWith('\n')) throw new Error('Incomplete record')
  let index = completedPrefix(bytes.split('\n').filter(Boolean).map(JSON.parse), plan)
  while (index < plan.length) {
    const task = tasks.find(t => t.id === plan[index].task)
    const agents = plan.slice(index, index + 2).filter(v => v.task === task.id).map(v => v.agent)
    const rows = await runPair(task, agents, { out, checks, apiKey })
    for (const row of rows) console.log(++index, row.agent, row.task, row.status, row.grade, row.input, row.output, row.failure ?? '')
    if (rows.some(r => !measured(r) || r.grade === 'grader_error')) {
      process.exitCode = 1
      return
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
