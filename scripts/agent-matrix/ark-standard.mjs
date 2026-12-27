// Same task prompt, tool setup, clocks, grading and usage as run.mjs.
// This separate entry point injects the Ark transport and omits smoke mode.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './agents.mjs'
import { model, relay } from './relay.mjs'
import { grade, tasks } from './release.mjs'
import { incompleteReasons } from './summary.mjs'
import { plan } from './standard-plan.mjs'

export function standard () {
  const { packs, limits, sources, datasets } = plan()
  const ids = packs.flatMap(p => p.tasks)
  return { ids, limits, sources, datasets, get () {
    const all = packs.flatMap(p => tasks(p.tasks))
    assert.deepEqual(all.map(t => t.id), ids)
    assert.ok(!all.some(t => t.nativeTool))
    return all
  } }
}

async function run (task, agent, dir, { apiKey, send }, { budget, maxOutput, timeoutMs }) {
  const workspace = join(dir, 'work')
  const home = join(dir, 'home')
  const controller = new AbortController()
  const { signal } = controller
  // Stop the CLI at the task deadline. Give an already admitted provider
  // response a bounded window to return its final usage frame. The CLI
  // cannot process its result or make additional calls during this time.
  const upstream = new AbortController()
  const proxy = await relay({ apiKey, agent, budget, maxOutput, signal: upstream.signal, send,
    officeWorkspace: task.nativeTool ? workspace : undefined })
  let code, stdout = ''
  let timer, elapsedMs, timedOut, usage
  try {
    mkdirSync(workspace)
    mkdirSync(home)
    for (const [name, content] of Object.entries(task.files)) writeFileSync(join(workspace, name), content)
    if (task.executable) chmodSync(join(workspace, task.executable), 0o750)
    const prompt = task.prompt + '\nWork only in this directory. Use local file tools. No network, external services, code execution or extra files. Briefly report the result.'
    const { command, args, ...options } = launch(agent, { home, workspace, prompt, model, nativeTool: task.nativeTool, ...proxy })
    const start = performance.now()
    timer = setTimeout(() => controller.abort(), timeoutMs)
    const proc = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    proc.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-500000) })
    proc.stderr.resume()
    const abort = () => { try { process.kill(-proc.pid, 'SIGKILL') } catch {} }
    signal.addEventListener('abort', abort, { once: true })
    try {
      ;[code] = await once(proc, 'close')
      // Stop the CLI clock now, before waiting for outstanding usage frames.
      const duration = performance.now() - start
      timedOut = signal.aborted || duration >= timeoutMs
      elapsedMs = Math.round(duration)
    } finally { signal.removeEventListener('abort', abort) }
  } finally {
    clearTimeout(timer)
    const drain = setTimeout(() => upstream.abort(), 60000)
    try { usage = await proxy.close() } finally { clearTimeout(drain) }
  }
  let failed = code !== 0 || !!usage.failure || !usage.requests
  let stopReason
  if (agent === 'worldbase') {
    try {
      const report = JSON.parse(stdout)
      failed ||= !report.done
      if (incompleteReasons.has(report.stop_reason)) stopReason = report.stop_reason
    } catch { failed = true }
  }
  const status = timedOut ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  return { agent, model, task: task.id, domain: task.domain, repeat: 1, status, ...(stopReason ? { stopReason } : {}), budget, elapsedMs, ...usage }
}

export async function standardBatch (task, names, transport) {
  assert.ok(names.length && names.length <= 2 && !task.nativeTool)
  const { limits } = standard()
  const dirs = []
  try {
    for (const _ of names) dirs.push(mkdtempSync('/private/tmp/wb-matrix-'))
    const results = await Promise.allSettled(names.map((a, i) => run(task, a, dirs[i], transport, limits)))
    // Do not block either live deadline or relay on the synchronous grader.
    return results.map((result, i) => {
      if (result.status === 'rejected') throw new Error('Standard runner failed for ' + names[i])
      let verdict
      try { verdict = grade(task, join(dirs[i], 'work')) } catch { verdict = 'grader_error' }
      return { ...result.value, grade: verdict }
    })
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
}
