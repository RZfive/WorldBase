// One isolated WorldBase session must deliver all three native Office files.
// The only service credential in the child process is a disposable loopback key.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { measured, policy } from './hard.mjs'
import { bundlePrompt, bundles, bundleTools, checkBundle } from './office-bundles.mjs'
import { model, relay } from './relay.mjs'
import { incompleteReasons } from './summary.mjs'
import { data } from './tasks.mjs'

const agent = 'worldbase'
const { budget, maxOutput, timeoutMs } = policy

async function session (task, nativeTool, home, workspace, apiKey, send) {
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget, maxOutput, officeWorkspace: workspace, signal: upstream.signal, send })
  let timer, elapsedMs, code, usage
  let expired = false
  let stdout = ''
  try {
    const { command, args, ...config } = launch(agent, { home, workspace, prompt: bundlePrompt(task), model, nativeTool, ...proxy })
    const start = performance.now()
    const proc = spawn(command, args, { ...config, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    proc.stdout.on('data', piece => { stdout = (stdout + piece).slice(-500000) })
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
  let stopReason
  let failed = code !== 0 || !measured(usage)
  try {
    const result = JSON.parse(stdout)
    failed ||= result.done !== true
    if (incompleteReasons.has(result.stop_reason)) stopReason = result.stop_reason
  } catch { failed = true }
  const status = expired ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  return { status, budget, elapsedMs, ...usage, stopReason: status === 'incomplete' ? stopReason : undefined }
}

export async function runBundle (task, nativeTool, { apiKey, send, failures }) {
  if (process.platform !== 'darwin' || !bundleTools.includes(nativeTool) || !bundles.includes(task)) {
    throw new Error('Requires a known bundle and native tool on macOS')
  }
  const dir = mkdtempSync('/private/tmp/wb-matrix-')
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'work')
    for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 })
    for (const [file, text] of Object.entries(task.files)) writeFileSync(join(workspace, file), text, { flag: 'wx' })
    const usage = await session(task, nativeTool, home, workspace, apiKey, send)
    const row = { agent, task: task.id, model, domain: 'office', nativeTool, ...usage }
    try {
      const result = checkBundle(task, workspace, (file, observed) => {
        if (!failures) return
        const plain = JSON.stringify(observed)
        if (Buffer.byteLength(plain) <= 65536) {
          writeFileSync(join(failures, [task.id, nativeTool, file, 'json'].join('.')), plain, { mode: 0o600, flag: 'wx' })
        }
      })
      return { ...row, ...result }
    } catch { return { ...row, grade: 'grader_error' } }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, 'keep-failures': { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  const jobs = bundles.flatMap((task, i) => (i % 2 ? [...bundleTools].reverse() : bundleTools).map(tool => [task, tool]))
  if (!values.live) {
    console.log({ model, budget, maxOutput, timeoutMs, requests: policy.requests, jobs: jobs.map(([t, tool]) => [t.id, tool]) })
    return
  }
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out <new file> on macOS')
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Provide --opencode-auth or WORLDBASE_E2E_API_KEY')
  const out = resolve(values.out)
  writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  const failures = values['keep-failures'] ? mkdtempSync(join(data, 'bundle-failures-')) : null
  console.log(out, failures ?? '')
  for (const [task, tool] of jobs) {
    const row = await runBundle(task, tool, { apiKey, failures })
    appendFileSync(out, JSON.stringify(row) + '\n')
    console.log(row.task, tool, row.status, row.grade, row.products, row.requests, row.input, row.output, row.failure ?? '')
    if (row.grade === 'grader_error' || !measured(row)) {
      process.exitCode = 1
      break
    }
  }
}

if (process.argv[1] === import.meta.filename) await main()
