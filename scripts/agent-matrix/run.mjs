import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { agents, launch } from './agents.mjs'
import { model, parseMaxOutput, relay } from './relay.mjs'
import { data, grade, sample, tasks } from './release.mjs'
import { incompleteReasons } from './summary.mjs'

const { values } = parseArgs({ options: {
  agents: { type: 'string', default: 'worldbase' }, tasks: { type: 'string', default: sample.join(',') },
  repeat: { type: 'string', default: '1' }, out: { type: 'string' }, live: { type: 'boolean' },
  smoke: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }, 'max-output': { type: 'string' },
  'keep-failures': { type: 'boolean' }
} })
const maxOutput = parseMaxOutput(values['max-output'])
const selected = values.agents.split(',')
if (selected.some(name => !agents.includes(name)) || new Set(selected).size !== selected.length) throw new Error('Choose unique agents from ' + agents)
const ids = values.tasks.split(',')
if (ids.some(id => ['all', 'transfer', 'holdout', 'workflow', 'native', 'periods'].includes(id)) && ids.length !== 1) throw new Error('Use a cohort name by itself')
const cases = tasks(ids)
if (cases.some(t => t.nativeTool) &&
    (cases.some(t => !t.nativeTool) || selected.some(a => !['worldbase', 'baseline'].includes(a)))) {
  throw new Error('Run native documents separately with WorldBase only')
}
if (new Set(cases.map(t => t.id)).size !== cases.length) throw new Error('Duplicate task')
const repetitions = Number(values.repeat)
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 10) throw new Error('Use 1–10 repetitions')
const budget = 60000
if (!values.live && !values.smoke) {
  console.log({ model, agents: selected, tasks: cases.map(t => t.id), repetitions, budget, maxOutput })
  process.exit()
}
if (values.live && values.smoke) throw new Error('Choose live or smoke')
if (process.platform !== 'darwin') throw new Error('This runner requires macOS sandbox-exec')
const apiKey = values.smoke ? 'offline' : values['opencode-auth']
  ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
  : process.env.WORLDBASE_E2E_API_KEY
if (!apiKey) throw new Error('Provide WORLDBASE_E2E_API_KEY or --opencode-auth')
mkdirSync(data, { recursive: true })
const out = resolve(values.out || join(data, 'results-' + Date.now() + '.jsonl'))
writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
console.log(out)
const failures = values['keep-failures'] && !values.smoke ? mkdtempSync(join(data, 'failures-')) : null
if (failures) console.log('Local failed products only', failures)

async function run (task, agent, repeat, dir) {
  const workspace = join(dir, 'work')
  const home = join(dir, 'home')
  const timeoutMs = values.smoke ? 25000 : 180000
  const controller = new AbortController()
  const { signal } = controller
  // Stop the CLI at the task deadline. Give an already admitted provider
  // response a bounded window to return its final usage frame. The CLI
  // cannot process its result or make additional calls during this time.
  const upstream = new AbortController()
  const send = values.smoke ? async () => new Response('', { status: 400 }) : undefined
  const proxy = await relay({ apiKey, agent, budget, maxOutput, signal: upstream.signal, send,
    officeWorkspace: task.nativeTool ? workspace : undefined })
  let code, killed, stderr = '', stdout = ''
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
    proc.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1600) })
    const abort = () => { try { process.kill(-proc.pid, 'SIGKILL') } catch {} }
    signal.addEventListener('abort', abort, { once: true })
    try {
      ;[code, killed] = await once(proc, 'close')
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
  if (values.smoke) {
    console.log(agent, usage.requests, code, killed, !usage.requests ? (stderr + stdout.slice(-600)).replaceAll(proxy.key, '***').slice(-1300) : '')
    if (!usage.requests) process.exitCode = 1
    return
  }
  let failed = code !== 0 || !!usage.failure || !usage.requests
  let stopReason
  if (agent === 'worldbase' || agent === 'baseline') {
    try {
      const report = JSON.parse(stdout)
      failed ||= !report.done
      if (incompleteReasons.has(report.stop_reason)) stopReason = report.stop_reason
    } catch { failed = true }
  }
  const status = timedOut ? 'timeout' : usage.over ? 'budget' : stopReason ? 'incomplete' : failed ? 'error' : 'ok'
  return { agent, model, task: task.id, domain: task.domain, repeat, status, stopReason, budget, elapsedMs, ...usage }
}

async function batch (task, agents, repeat) {
  const dirs = []
  try {
    for (let i = 0; i < agents.length; i++) dirs.push(mkdtempSync('/private/tmp/wb-matrix-'))
    const results = await Promise.allSettled(agents.map((agent, i) => run(task, agent, repeat, dirs[i])))
    // HumanEval runs a synchronous grader. Neither CLI can still be waiting
    // for its timer or the loopback server when the grader blocks this process.
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        console.error(task.id, agents[i], result.reason.message)
        process.exitCode = 1
      }
      if (values.smoke) continue
      const row = result.value ?? { agent: agents[i], model, task: task.id, domain: task.domain, repeat,
        status: 'error', failure: 'runner', budget, maxOutput }
      let observed
      try { row.grade = grade(task, join(dirs[i], 'work'), actual => { observed = actual }) } catch { row.grade = 'grader_error' }
      appendFileSync(out, JSON.stringify(row) + '\n')
      // Keep only the declared artifact, never model messages, credentials,
      // home directories or executable files. Do not follow filesystem links.
      if (failures && task.nativeTool && observed != null) {
        // Save the grader's text projection only, never an Office package.
        const plain = JSON.stringify(observed)
        if (Buffer.byteLength(plain) <= 65536) {
          writeFileSync(join(failures, [task.id, row.agent, repeat, 'json'].join('.')), plain, { flag: 'wx', mode: 0o600 })
        }
      } else if (failures && !task.nativeTool && ['tests', 'invalid_json', 'value'].includes(row.grade)) {
        const target = join(dirs[i], 'work', task.output)
        const stat = lstatSync(target)
        if (stat.isFile() && stat.nlink === 1 && stat.size <= 65536) {
          writeFileSync(join(failures, [task.id, row.agent, repeat, 'txt'].join('.')), readFileSync(target), { flag: 'wx', mode: 0o600 })
        }
      }
      console.log(task.id, row.agent, row.grade, row.status, row.requests, row.input, row.output, row.failure || '')
      if (row.status === 'error' || row.failure || !row.requests || row.grade === 'grader_error') process.exitCode = 1
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
}

for (let repeat = 1; repeat <= repetitions; repeat++) {
  for (const [i, task] of cases.entries()) {
    const offset = (i + repeat - 1) % selected.length
    const order = selected.slice(offset).concat(selected.slice(0, offset))
    for (let j = 0; j < order.length; j += 2) {
      await batch(task, order.slice(j, j + 2), repeat)
      if (process.exitCode && !values.smoke) process.exit(process.exitCode)
    }
  }
}
