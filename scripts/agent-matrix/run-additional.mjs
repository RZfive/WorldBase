// A separate cohort using the frozen single-submission tasks and grader.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { clients, fileTools, start, validateInstall } from './additional.mjs'
import { measured } from './hard.mjs'
import { relay, model } from './relay.mjs'
import { gradeSubmission, graders, ids, inputs, instructions, settings } from './unseen.mjs'

const { budget, maxOutput, timeoutMs } = settings

export function plan () {
  return ids.flatMap((task, i) => {
    const offset = i % clients.length
    return clients.slice(offset).concat(clients.slice(0, offset)).map(agent => ({ task, agent }))
  })
}

async function run (cli, args, timeout) {
  const start = performance.now()
  const proc = spawn(cli.command, args, { cwd: cli.cwd, env: cli.env, detached: true, stdio: 'ignore' })
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    try { process.kill(-proc.pid, 'SIGKILL') } catch {}
  }, timeout)
  try {
    const [code] = await once(proc, 'close')
    const elapsed = performance.now() - start
    return { ok: code === 0, expired: expired || elapsed >= timeout, elapsedMs: Math.round(elapsed) }
  } finally { clearTimeout(timer) }
}

export async function execute (agent, task, workspace, home, { apiKey, send }) {
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget, maxOutput, signal: upstream.signal, send: fileTools(agent, send) })
  let result, usage
  try {
    const cli = start(agent, { home, workspace, prompt: instructions(task), model, ...proxy })
    if (cli.setup) {
      const setup = await run(cli, cli.setup, 45000)
      if (setup.expired || !setup.ok) throw new Error('Cannot initialize isolated configuration')
    }
    result = await run(cli, cli.args, timeoutMs)
  } finally {
    const drain = setTimeout(() => upstream.abort(), 60000)
    try { usage = await proxy.close() } finally { clearTimeout(drain) }
  }
  const status = result.expired ? 'timeout' : usage.over ? 'budget' : !result.ok || !measured(usage) ? 'error' : 'ok'
  return { task: task.id, domain: task.domain, agent, model, status, budget, elapsedMs: result.elapsedMs, ...usage }
}

export function progress (prefix) {
  const order = plan()
  for (const [i, row] of prefix.entries()) {
    if (row.agent !== order[i]?.agent || row.task !== order[i].task || row.model !== model ||
        row.budget !== budget || row.maxOutput !== maxOutput || row.grade === 'grader_error' || !row.requests) {
      throw new Error('Review the incomplete or out-of-order record at row ' + (i + 1))
    }
  }
  return prefix.length
}

async function pair (jobs, task, checks, out, apiKey) {
  const dirs = []
  try {
    const submissions = await Promise.allSettled(jobs.map(async ({ agent }) => {
      const dir = mkdtempSync('/private/tmp/wb-matrix-')
      dirs.push(dir)
      const home = join(dir, 'home')
      const workspace = join(dir, 'work')
      for (const path of [home, workspace]) mkdirSync(path, { mode: 0o700 })
      for (const [file, bytes] of Object.entries(task.files)) writeFileSync(join(workspace, file), bytes, { flag: 'wx' })
      const row = await execute(agent, task, workspace, home, { apiKey })
      return { row, workspace }
    }))
    // No grading or failure feedback while either client is active.
    const rows = submissions.map((job, i) => {
      if (job.status !== 'fulfilled') return { ...jobs[i], status: 'runner_error' }
      const { row, workspace } = job.value
      try { return { ...row, ...gradeSubmission(task, workspace, checks) } } catch { return { ...row, grade: 'grader_error' } }
    })
    appendFileSync(out, rows.map(row => JSON.stringify(row) + '\n').join(''))
    return rows
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, 'opencode-auth': { type: 'boolean' }, resume: { type: 'boolean' }
  } })
  const order = plan()
  if (!values.live) return console.log({ model, settings, clients, tasks: ids, submissions: order.length })
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !values.out) throw new Error('Use --out FILE on macOS arm64')
  validateInstall()
  const tasks = inputs()
  const checks = graders()
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Provide --opencode-auth or WORLDBASE_E2E_API_KEY')
  const out = resolve(values.out)
  if (!values.resume) writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const bytes = readFileSync(out, 'utf8')
  if (bytes && !bytes.endsWith('\n')) throw new Error('Incomplete record')
  let index = progress(bytes.split('\n').filter(Boolean).map(JSON.parse))
  while (index < order.length) {
    const task = tasks.find(t => t.id === order[index].task)
    const jobs = order.slice(index, index + 2).filter(job => job.task === task.id)
    const rows = await pair(jobs, task, checks, out, apiKey)
    for (const row of rows) console.log(++index, row.agent, row.task, row.status, row.grade, row.input, row.output, row.failure ?? '')
    if (rows.some(r => !measured(r) || r.grade === 'grader_error')) {
      process.exitCode = 1
      return
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
