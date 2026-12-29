// Optional macOS check from the repo root, with Claude Code on PATH and a
// freshly built debug worldbase-app-server (or set WORLDBASE_RUST_HARNESS).
//   node --experimental-strip-types scripts/security/claude-parallel-smoke.mjs [2-8]
// Run outside any other sandbox. runLocalAgent launches each installed CLI
// through the real Rust read-only sandbox. Only the Messages endpoint is fake.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'

assert.equal(process.platform, 'darwin', 'This smoke test requires the macOS sandbox.')
const launcher = await fs.realpath(process.env.WORLDBASE_RUST_HARNESS ||
  path.resolve(import.meta.dirname, '../../harness-rs/target/debug/worldbase-app-server'))

// Older sandbox-v1 binaries ignore the relay ticket and may permit public
// provider traffic. Refuse stale builds before starting even a CLI probe.
async function supportsRelay () {
  const marker = Buffer.from('WORLD_BASE_CLAUDE_RELAY')
  let tail = Buffer.alloc(0)
  for await (const chunk of createReadStream(launcher)) {
    const bytes = Buffer.concat([tail, chunk])
    if (bytes.includes(marker)) return true
    tail = bytes.subarray(1 - marker.length)
  }
  return false
}
assert.ok(await supportsRelay(), 'Rebuild worldbase-app-server with Claude relay support.')

const count = Number(process.argv[2] || 2)
assert.ok(Number.isInteger(count) && count >= 2 && count <= 8)
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-claude-pair-')))
const home = path.join(root, 'home')
const model = 'claude-sonnet-4-6'
const token = 'fixture-' + randomUUID()
const jobs = Array.from({ length: count }, (_, i) => 'task-' + i).map(name => ({
  workspaceRoot: path.join(root, name),
  marker: 'WB_' + name + '_' + randomUUID(),
  answer: 'verified-' + name
}))
const pending = new Map()
const controller = new AbortController()
const launches = new Map()
const relays = new Set()
const spawn = childProcess.spawn
let overlapped = false

function respond (res, text) {
  const message = {
    id: 'msg_' + randomUUID().replaceAll('-', ''), type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 1 }
  }
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' }
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.socket.remoteAddress, '127.0.0.1')
    assert.equal(req.method, 'POST')
    assert.ok(req.headers.authorization === 'Bearer ' + token, 'Missing fixture authentication')
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      body += chunk
      assert.ok(body.length <= 1_000_000)
    }
    const data = JSON.parse(body)
    const route = req.url.split('?')[0]
    if (route === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 8 }))
    }
    assert.equal(route, '/v1/messages')
    assert.equal(data.stream, true)
    assert.equal(data.model, model)
    assert.equal(data.tools?.length ?? 0, 0, 'Text-only worker received tools')
    const messages = JSON.stringify(data.messages)
    const matches = jobs.filter(job => messages.includes(job.marker))
    assert.equal(matches.length, 1, 'Expected one isolated input per worker')
    const [job] = matches
    assert.ok(!pending.has(job), 'A retry cannot count as a second worker')
    pending.set(job, res)
    if (pending.size < jobs.length) return
    // No reply until all distinct requests are live. A sequential run fails
    // the deadline instead of accidentally satisfying the concurrency check.
    for (const stream of pending.values()) assert.ok(!stream.destroyed && !stream.writableEnded)
    overlapped = true
    for (const [worker, stream] of pending) respond(stream, worker.answer)
  } catch (error) {
    res.destroy()
    controller.abort(error)
  }
})

const deadline = setTimeout(() => controller.abort(new Error('Timed out waiting for both Claude workers')), 60000)
try {
  // This is a standalone process. Keep only the CLI search path from the
  // caller. Import the desktop code after replacing its home and settings.
  for (const key of Object.keys(process.env)) if (key !== 'PATH') delete process.env[key]
  Object.assign(process.env, {
    HOME: home, TMPDIR: root, USER: 'fixture', LANG: 'en_US.UTF-8', WORLDBASE_RUST_HARNESS: launcher
  })
  await fs.mkdir(path.join(home, '.claude'), { recursive: true, mode: 0o700 })
  assert.equal(os.homedir(), home)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  await fs.writeFile(path.join(home, '.claude/settings.json'), JSON.stringify({
    model, env: { ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: token }
  }), { mode: 0o600 })

  // Observe the real launch unchanged and fail closed if it would fall back
  // to the ordinary agent proxy. Leave the original CLI and arguments intact.
  childProcess.spawn = (file, args, options) => {
    assert.equal(file, launcher)
    assert.equal(args[0], 'sandbox-run')
    if (!args.includes('--version')) {
      const { cwd, env } = options
      assert.ok(jobs.some(job => job.workspaceRoot === cwd) && !launches.has(cwd))
      assert.deepEqual(args.slice(1, 6), ['--root', cwd, '--profile', 'agent-read-only', '--'])
      assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config'))
      assert.equal(args[args.indexOf('--tools') + 1], '')
      assert.ok(env.WORLD_BASE_CLAUDE_RELAY, 'Refusing to run Claude without an isolated relay')
      const port = Number(env.WORLD_BASE_CLAUDE_RELAY.split(':')[0])
      assert.ok(port !== server.address().port && !relays.has(port), 'Expected a private relay per worker')
      relays.add(port)
      assert.ok(!Object.values(env).includes(token), 'Gateway credentials reached the CLI')
      launches.set(cwd, env.WORLD_BASE_CLI_HOME)
    }
    return spawn(file, args, options)
  }
  syncBuiltinESMExports()
  await import('../../apps/electron/tests/register-ts-hooks.mjs')
  const { LocalAgentRegistry, localAgentId } = await import('../../apps/electron/src/main/local-agents/registry.ts')
  const { runLocalAgent } = await import('../../apps/electron/src/main/local-agents/runtime.ts')
  const registry = new LocalAgentRegistry(path.join(root, 'data'))
  const groupId = 'team:smoke'
  const agentId = localAgentId('claude')
  assert.ok(registry.installedNames().some(item => item.agentId === agentId), 'Install Claude Code on PATH.')
  const runs = jobs.map(async job => {
    await fs.mkdir(job.workspaceRoot)
    const result = await runLocalAgent({
      groupId, agentId, workspaceRoot: job.workspaceRoot, prompt: 'Check fixture ' + job.marker,
      allowWorkspaceWrites: false, isolatedPackage: true, resumeOnlySessionId: null,
      abortSignal: controller.signal
    }, registry)
    assert.equal(result.text, job.answer)
    assert.ok(result.sessionId)
    assert.equal(registry.getSession(groupId, agentId, job.workspaceRoot)?.sessionId, result.sessionId)
    assert.equal(launches.get(job.workspaceRoot), registry.cliState(groupId, agentId, job.workspaceRoot))
    assert.deepEqual(await fs.readdir(job.workspaceRoot), [])
    return result.sessionId
  })
  try {
    const ids = await Promise.all(runs)
    controller.signal.throwIfAborted()
    assert.ok(overlapped)
    assert.equal(new Set(ids).size, count)
    assert.equal(new Set(launches.values()).size, count)
    assert.deepEqual(jobs.map(job => registry.getSession(groupId, agentId, job.workspaceRoot)?.sessionId), ids)
    console.log('Claude Code parallel smoke passed with', count, 'concurrent requests, isolated homes and sessions.')
  } catch (error) {
    controller.abort(error)
    await Promise.allSettled(runs)
    throw controller.signal.reason
  }
} finally {
  clearTimeout(deadline)
  childProcess.spawn = spawn
  syncBuiltinESMExports()
  server.close()
  server.closeAllConnections()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
}
