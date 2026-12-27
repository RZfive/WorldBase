// Explicit opt-in, persistent per-job ledger. Once an attempt starts, it may
// not be replayed. No infrastructure retries or administrative score changes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { longRelay } from './relay-long.mjs'
import { incompleteReasons } from './summary.mjs'
import { measured } from './hard.mjs'
import { go, readKey, confirmRevision, transport } from './go-1214.mjs'
import { data, digest, dir, grade, hash, inputDigests, lanes, limits, makePlan, prepare, prompt, revise,
  rounds, sealed, tasks } from './blind.mjs'
import { audit, auditOne, complete } from './blind-audit.mjs'
import { inspect } from './client-versions.mjs'

const create = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
const now = () => new Date().toISOString()
const log = join(data, 'live')
const file = (job, part) => join(log, [job.round, job.lane, job.task, job.agent, part, 'json'].join('.'))

export function shape (raw, prior = Buffer.alloc(0)) {
  const buf = Buffer.from(raw)
  const { tools, messages } = JSON.parse(raw)
  const size = item => item == null ? 0 : Buffer.byteLength(JSON.stringify(item))
  let sharedBytes = 0
  while (sharedBytes < Math.min(buf.length, prior.length) && buf[sharedBytes] === prior[sharedBytes]) sharedBytes++
  const tool = messages.filter(m => m.role === 'tool').map(size)
  return { bytes: buf.length, messages: messages.length, toolsBytes: size(tools),
    systemBytes: messages.filter(m => ['system', 'developer'].includes(m.role)).reduce((s, m) => s + size(m), 0),
    toolBytes: tool.reduce((s, n) => s + n, 0), largestTool: Math.max(0, ...tool), sharedBytes }
}

export async function submit (agent, home, workspace, instruction, key, upstream = fetch) {
  const signal = new AbortController()
  const sizes = []
  let prior
  const tx = transport(key, async (url, init) => {
    sizes.push(shape(init.body, prior))
    prior = Buffer.from(init.body)
    return upstream(url, init)
  })
  const proxy = await longRelay({ apiKey: tx.apiKey, agent, requests: limits.requests, maxOutput: limits.maxOutput,
    signal: signal.signal, send: tx.send })
  let timer, code, elapsedMs, usage, expired = false, stdout = ''
  try {
    const { command, args, ...options } = launch(agent, { home, workspace, prompt: instruction, model: go.model, ...proxy })
    const start = performance.now()
    const processHandle = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    if (agent === 'worldbase') processHandle.stdout.on('data', x => { stdout = (stdout + x).slice(-500000) })
    else processHandle.stdout.resume()
    timer = setTimeout(() => {
      expired = true
      try { process.kill(-processHandle.pid, 'SIGKILL') } catch {}
    }, limits.timeoutMs)
    ;[code] = await once(processHandle, 'close')
    elapsedMs = Math.round(performance.now() - start)
    expired ||= elapsedMs >= limits.timeoutMs
  } finally {
    clearTimeout(timer)
    const drain = setTimeout(() => signal.abort(), 60000)
    try { usage = await proxy.close() } finally { clearTimeout(drain) }
  }
  if (!usage.requests) usage.failure = 'no_request'
  let stopReason
  let failed = code !== 0 || !measured(usage)
  if (agent === 'worldbase') {
    try {
      const result = JSON.parse(stdout)
      failed ||= result.done !== true
      if (incompleteReasons.has(result.stop_reason)) stopReason = result.stop_reason
    } catch { failed = true }
  }
  const status = expired ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  const attempt = { status, budget: null, elapsedMs, ...usage }
  if (status === 'incomplete') attempt.stopReason = stopReason
  return { attempt, sizes, trace: tx.trace }
}

export async function evaluate (task, job, spec, key, revision) {
  const folder = mkdtempSync('/private/tmp/wb-held-')
  const workspace = join(folder, 'work')
  mkdirSync(workspace, { mode: 0o700 })
  try {
    prepare(task, workspace)
    const record = { ...job, plan: digest(spec), revision, started: now(), attempts: [], trace: [], sizes: [] }
    create(file(job, 'start'), record)
    for (let n = 1; n <= limits.attempts; n++) {
      const home = mkdtempSync(join(folder, 'home-'))
      const outcome = await submit(job.agent, home, workspace, prompt(task, record.attempts.at(-1)), key)
      const { attempt, trace, sizes } = outcome
      try { attempt.grade = grade(task, workspace) } catch { attempt.grade = 'grader_error' }
      record.attempts.push(attempt)
      record.trace.push(...trace)
      record.sizes.push(...sizes)
      create(file(job, 'step-' + n), record)
      if (!revise(attempt)) break
    }
    const end = { ...record, finished: now(), aborted: false }
    create(file(job, 'end'), end)
    auditOne(end, job, spec)
    return end
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export function local (spec) {
  const rows = spec.order.filter(job => existsSync(file(job, 'end')))
    .map(job => JSON.parse(readFileSync(file(job, 'end'))))
  return audit(rows, spec, true)
}

function finishInterrupted (spec, job) {
  const state = ['step-2', 'step-1', 'start'].map(x => file(job, x)).find(p => existsSync(p))
  const r = JSON.parse(readFileSync(state))
  const aborted = r.attempts.length === 0 || (r.attempts.length === 1 && revise(r.attempts[0]))
  const row = { ...r, finished: now(), aborted }
  auditOne(row, job, spec)
  create(file(job, 'end'), row)
}

async function main () {
  const { values } = parseArgs({ options: {
    round: { type: 'string' }, lane: { type: 'string' }, seal: { type: 'boolean' },
    live: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }, 'mark-interrupted': { type: 'boolean' }
  } })
  const all = tasks()
  const spec = makePlan(inputDigests(all))
  const peers = (await inspect()).clients
  assert.deepEqual({ pi: peers.pi, opencode: peers.opencode }, spec.clients)
  assert.equal(hash(readFileSync(process.env.WORLDBASE_BENCH_BIN)), spec.binary)
  if (values.seal) {
    assert.ok(!values.live && !existsSync(log))
    mkdirSync(dir, { recursive: true })
    writeFileSync(new URL('plan.json', dir), JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' })
  }
  if (!values.live && !values['mark-interrupted'] && !existsSync(new URL('plan.json', dir))) {
    return console.log('Draft', digest(spec), all.length, 'cases', spec.order.length, 'jobs')
  }
  assert.deepEqual(spec, sealed())
  const rows = local(spec)
  console.log('Plan', digest(spec), rows.length, '/', spec.order.length, 'finished')
  if (!values.live && !values['mark-interrupted']) return
  const round = Number(values.round)
  const lane = Number(values.lane)
  assert.ok(rounds.includes(round) && lanes.includes(lane))
  assert.ok(spec.order.filter(j => j.round < round).every(j => existsSync(file(j, 'end'))))
  const jobs = spec.order.filter(j => j.round === round && j.lane === lane && !existsSync(file(j, 'end')))
  if (values['mark-interrupted']) {
    assert.ok(!values.live && jobs.length && existsSync(file(jobs[0], 'start')))
    return finishInterrupted(spec, jobs[0])
  }
  mkdirSync(log, { recursive: true, mode: 0o700 })
  const key = readKey(values['opencode-auth'])
  let revision
  let checked = 0
  for (const job of jobs) {
    assert.ok(!existsSync(file(job, 'start')), 'Already started. Never resample an interrupted job.')
    if (Date.now() - checked >= 300000) {
      revision = await confirmRevision()
      checked = Date.now()
    }
    const task = all.find(t => t.id === job.task)
    const row = await evaluate(task, job, spec, key, revision)
    // Keep attempt grades out of progress logs while the evaluation is running.
    console.log(now(), 'round', round, 'lane', lane, job.domain, job.agent, row.trace.length, complete(row) ? 'verified' : 'interrupted')
    if (!complete(row)) { process.exitCode = 2; return }
  }
}
if (process.argv[1] === import.meta.filename) await main()
