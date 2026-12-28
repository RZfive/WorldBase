// macOS only. Run with node --experimental-strip-types tests/team-cli-stop-smoke.mjs [codex|claude|opencode]
// Hold real local CLI requests open at a private model endpoint. Stopping one
// worker must close its connection and process group without ending its peers.
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'

const { LocalAgentRegistry, localAgentId } = await import('../src/main/local-agents/registry.ts')
const { TeamLocalHost } = await import('../src/main/teams/local.ts')
const { TeamJournal } = await import('../src/main/teams/journal.ts')
const { TeamFiles } = await import('../src/main/teams/files.ts')
const { info, makeTask, options, payload, root } = await import('./team-fixture.mjs')
const sandbox = '/usr/bin/sandbox-exec'
assert.equal(process.platform, 'darwin', 'Requires the macOS network sandbox.')
await fs.access(sandbox)
const profile = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
const models = { codex: 'gpt-5.4', claude: 'claude-sonnet-4-6', opencode: 'fixture/test' }
const routes = { codex: '/responses', claude: '/messages', opencode: '/chat/completions' }
const kinds = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(models)
assert.ok(kinds.every(k => Object.hasOwn(models, k)) && new Set(kinds).size === kinds.length)
const jobs = kinds.map((kind, i) => {
  const executable = execFileSync('/usr/bin/which', [kind], { encoding: 'utf8' }).trim()
  assert.ok(path.isAbsolute(executable), 'Expected an installed CLI')
  const prompt = 'Wait for this synthetic review ' + randomUUID()
  return {
    kind, executable, prompt, task: { ...makeTask(i + 1, root, kind), prompt },
    abort: new AbortController(), connected: Promise.withResolvers(), disconnected: Promise.withResolvers(), pending: 0
  }
})

const server = createServer(async (req, res) => {
  const route = req.url.split('?')[0]
  if (route.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ data: [], models: [] }))
  }
  let body = ''
  try { for await (const chunk of req.setEncoding('utf8')) body += chunk } catch { return }
  const job = jobs.find(j => route.endsWith(routes[j.kind]) && body.includes(j.prompt))
  if (!job || req.method !== 'POST') return res.writeHead(404).end()
  // No model reply. Only the CLI closing the connection can settle this.
  job.pending++
  res.once('close', () => {
    job.pending--
    if (!job.pending && job.abort.signal.aborted) job.disconnected.resolve()
  })
  job.connected.resolve()
})

async function within (promise, ms, message) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    })])
  } finally { clearTimeout(timer) }
}

function alive (pid) {
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code !== 'ESRCH') throw error
    return false
  }
}

const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-stop-')))
const spawn = childProcess.spawn
let journal
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  for (const job of jobs) {
    job.home = path.join(dir, job.kind)
    await fs.mkdir(path.join(job.home, '.codex'), { recursive: true })
  }
  const registry = new LocalAgentRegistry(dir)
  // Skip the registry's separate unsandboxed --version probe. Execute the
  // installed binary itself, retaining the production session reservations.
  registry.get = async agentId => {
    const job = jobs.find(j => localAgentId(j.kind) === agentId)
    assert.ok(job)
    return { agentId, name: job.kind, kind: job.kind, available: true, executablePath: sandbox }
  }
  // Keep the runtime's flags, stdin, pipes, detached group and cancellation
  // code. Interpose only the network sandbox and local provider transport.
  childProcess.spawn = (file, args, opts) => {
    const job = jobs.find(j => args.includes('--model=' + models[j.kind]))
    assert.ok(file === sandbox && job && !job.child && opts.detached)
    const env = {
      PATH: process.env.PATH, HOME: job.home, TMPDIR: job.home, USER: 'fixture',
      LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', NO_PROXY: '127.0.0.1,localhost',
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1'
    }
    if (job.kind === 'codex') {
      Object.assign(env, {
        CODEX_HOME: path.join(job.home, '.codex'), CODEX_API_KEY: 'local-only',
        OPENAI_API_KEY: 'local-only', OPENAI_BASE_URL: base + '/v1'
      })
      args.splice(args.indexOf('--strict-config') + 1, 0, '-c', 'model_provider="fixture"', '-c',
        'model_providers.fixture={name="Local Fixture",base_url="' + base +
          '/v1",env_key="OPENAI_API_KEY",wire_api="responses",supports_websockets=false}')
    } else if (job.kind === 'claude') {
      Object.assign(env, {
        ANTHROPIC_API_KEY: 'local-only', ANTHROPIC_BASE_URL: base,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1'
      })
    } else {
      for (const [key, value] of Object.entries(opts.env)) {
        if (key.startsWith('OPENCODE_') || key === 'XDG_CONFIG_HOME') env[key] = value
      }
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
      config.provider = { fixture: {
        npm: '@ai-sdk/openai-compatible', name: 'fixture', options: { baseURL: base + '/v1', apiKey: 'local-only' },
        models: { test: { name: 'test', limit: { context: 32000, output: 1024 } } }
      } }
      config.enabled_providers = ['fixture']
      config.model = models.opencode
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      env.OPENCODE_DISABLE_MODELS_FETCH = 'true'
    }
    job.cwd = opts.cwd
    job.child = spawn(sandbox, ['-p', profile, job.executable, ...args], { ...opts, env })
    return job.child
  }
  syncBuiltinESMExports()
  journal = new TeamJournal(dir)
  const session = journal.start(info)
  const turn = { ...options, proposals: false, executors: kinds.map(kind => ({ kind, model: models[kind] })) }
  const host = new TeamLocalHost(session, turn, registry, new TeamFiles(dir, journal), assert.fail, key => key, undefined, { authMode: 'auto' })
  let seq = 0
  const emit = task => session.observe({ kind: 'subagent_update', streamId: root, callId: 'stop', seq: ++seq, task })
  for (const job of jobs) {
    const { task, abort } = job
    emit({ ...task, phase: 'preparing' })
    const prepared = await host.handle('subagent.prepare', task.taskId, payload(task), abort.signal)
    assert.equal(prepared.approved, true, job.kind + ' must pass preparation')
    emit({ ...task, status: 'running' })
    job.result = host.handle('subagent.run', task.taskId, {}, abort.signal)
  }
  await within(Promise.all(jobs.map(job => Promise.race([
    job.connected.promise,
    job.result.then(() => { throw new Error(job.kind + ' stopped before the endpoint received its prompt') })
  ]))), 30000, 'Timed out waiting for model requests')
  assert.ok(jobs.every(job => job.pending > 0))
  console.log('Simultaneous pending loopback requests:', jobs.length)
  for (const job of jobs) {
    const { pid } = job.child
    assert.ok(job.pending > 0 && pid > 0 && alive(pid) && alive(-pid))
    const start = performance.now()
    job.abort.abort()
    const [result] = await within(Promise.all([job.result, job.disconnected.promise]), 5000, job.kind + ' did not stop')
    assert.match(result.error, /cancelled/)
    assert.equal(result.text, undefined)
    for (let i = 0; i < 50 && alive(-pid); i++) await delay(20)
    assert.ok(!job.pending && !alive(pid) && !alive(-pid), job.kind + ' left a process or connection open')
    assert.equal(registry.getSession('team:' + root, localAgentId(job.kind), job.cwd), null)
    const release = registry.reserveRun('team:' + root, localAgentId(job.kind), job.cwd)
    release()
    emit({ ...job.task, status: 'cancelled' })
    for (const peer of jobs) if (!peer.abort.signal.aborted) assert.ok(peer.pending > 0 && alive(peer.child.pid))
    console.log(job.kind, 'cancelled, connection closed and process group exited in', Math.round(performance.now() - start), 'ms')
  }
  session.finish('stopped')
  assert.deepEqual(journal.read(info.conversationId, root, info.senderId).retainedTasks, [])
} finally {
  for (const job of jobs) job.abort.abort()
  server.closeAllConnections()
  server.close()
  await within(Promise.allSettled(jobs.map(job => job.result)), 5000, 'Cleanup timeout').catch(() => {
    for (const job of jobs) if (job.child?.pid && alive(-job.child.pid)) process.kill(-job.child.pid, 'SIGKILL')
  })
  childProcess.spawn = spawn
  syncBuiltinESMExports()
  journal?.close()
  await fs.rm(dir, { recursive: true, force: true })
}
