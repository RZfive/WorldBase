// One start per client per task. A continuation can only append the next
// scheduled job. Never retry a miss or replace an unmetered interruption.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { data } from './tasks.mjs'
import { measured, participants, promptFor } from './hard.mjs'
import { model, relay } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'
import { check, config, digest, fixtures, folder, grade, schedule, settings } from './files.mjs'

const { budget, maxOutput, timeoutMs } = settings

async function submission (agent, task, { apiKey, send }) {
  const dir = mkdtempSync('/private/tmp/wb-matrix-')
  const home = join(dir, 'home')
  const workspace = join(dir, 'work')
  try {
    for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 })
    for (const [name, body] of Object.entries(task.files)) writeFileSync(join(workspace, name), body, { flag: 'wx' })
    const upstream = new AbortController()
    const proxy = await relay({ apiKey, agent, budget: Infinity, maxOutput, signal: upstream.signal, send })
    let timer, elapsedMs, code, usage, expired = false, stdout = ''
    try {
      const { command, args, ...config } = launch(agent, { home, workspace, prompt: promptFor(task), model, ...proxy })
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

export async function runPair (task, agents, { out, failures, apiKey, send }) {
  if (process.platform !== 'darwin' || agents.length > 2) throw new Error('At most two clients on macOS')
  assert.ok(agents.length && new Set(agents).size === agents.length && agents.every(a => participants.includes(a)))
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
      const capture = bytes => {
        if (failures) writeFileSync(join(failures, task.id + '.' + row.agent + '.txt'), bytes, { flag: 'wx', mode: 0o600 })
      }
      rows.push({ ...row, grade: grade(task.id, workspace, capture) })
    } catch {
      rows.push({ ...row, grade: 'grader_error' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  for (const r of rows) appendFileSync(out, JSON.stringify(r) + '\n')
  return rows
}

// Builds from the same sources need not have identical binaries. Allow a
// local rebuild, but bind each output to its own CLI and source hashes.
export function bindRun (out, binary, resume) {
  const path = out + '.build.json'
  const identity = { binary: digest(readFileSync(binary)), config: config() }
  if (resume) {
    assert.deepEqual(JSON.parse(readFileSync(path)), identity, 'Cannot resume with another build or protocol')
  } else {
    if (existsSync(out)) throw new Error('Use a new output path or --resume')
    writeFileSync(path, JSON.stringify(identity, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  }
  return identity.binary
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, 'keep-failures': { type: 'boolean' },
    'opencode-auth': { type: 'boolean' }, resume: { type: 'boolean' }
  } })
  const tasks = fixtures()
  const plan = schedule()
  if (!values.live) return console.log({ model, settings, tasks: tasks.map(t => t.id), submissions: plan.length })
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  const lock = JSON.parse(readFileSync(new URL('../../' + folder + 'manifest.json', import.meta.url)))
  assert.deepEqual(lock.config, config())
  const binary = process.env.WORLDBASE_BENCH_BIN
  if (!binary) throw new Error('Set WORLDBASE_BENCH_BIN to the CLI under test')
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Provide --opencode-auth or WORLDBASE_E2E_API_KEY')
  const out = resolve(values.out)
  const hash = bindRun(out, binary, values.resume)
  console.log('CLI SHA-256', hash, hash === lock.binary ? lock.build : 'local build')
  if (!values.resume) writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const bytes = readFileSync(out, 'utf8')
  if (bytes && !bytes.endsWith('\n')) throw new Error('Incomplete record')
  const prior = bytes.split('\n').filter(Boolean).map(JSON.parse)
  check(prior, true)
  let index = prior.length
  const failures = values['keep-failures'] ? mkdtempSync(join(data, 'file-failures-')) : null
  if (failures) console.log(failures)
  while (index < plan.length) {
    const task = tasks.find(t => t.id === plan[index].task)
    const agents = plan.slice(index, index + 2).filter(v => v.task === task.id).map(v => v.agent)
    const rows = await runPair(task, agents, { out, failures, apiKey })
    for (const row of rows) console.log(++index, row.agent, row.task, row.status, row.grade, row.input, row.output, row.failure ?? '')
    if (rows.some(r => !measured(r) || r.grade === 'grader_error')) {
      process.exitCode = 1
      return
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
