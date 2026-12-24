// Tests use only local sockets and synthetic payloads. No live provider.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import http from 'node:http'
import test from 'node:test'
import { createDesktopEvalRelay } from '../scripts/eval-desktop-proxy.mjs'

const read = 'read_workspace_file'
const ids = { A: 'synthetic-a', B: 'synthetic-b' }
const balance = 'app__wb_' + ids.A + '__balance'
const body = { stream: true, messages: [{ role: 'user', content: 'secret-prompt' }], tools: [{ function: { name: read } }] }
const call = (name, index = 0) => 'data: ' + JSON.stringify({ choices: [{ delta: {
  tool_calls: [{ index, function: { name, arguments: 'secret-args' } }]
} }] }) + '\r\n\r\n'
const done = 'data: {"usage":{"prompt_tokens":12,"completion_tokens":4},"choices":[]}\n\ndata: [DONE]\n\n'

async function serve (handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, url: 'http://127.0.0.1:' + server.address().port }
}

async function setup (t, handler, target) {
  const metrics = { calls: 0, input: 0, output: 0, targetReads: 0, otherReads: 0, trace: [] }
  const upstream = await serve((req, res) => { req.resume(); handler(res) })
  const timeout = new AbortController()
  const relay = createDesktopEvalRelay({ url: upstream.url, headers: {}, metrics, target, signal: timeout.signal })
  const client = await serve(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    await relay.send(JSON.parse(Buffer.concat(chunks)), res, new Set([read, balance]), ids)
  })
  t.after(async () => {
    timeout.abort()
    await relay.close(client.server)
    upstream.server.close()
    upstream.server.closeAllConnections()
  })
  return {
    metrics, timeout,
    send: (request = body) => fetch(client.url, { method: 'POST', body: JSON.stringify(request), signal: AbortSignal.timeout(3000) })
  }
}

test('headers arrive before generation, output stays gated, exact replays reference the first attempt', async t => {
  let upstream
  const { metrics, send } = await setup(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    upstream = res
  })
  const payload = call('read_workspace_') + call('file') + done
  for (const request of [body, body, { ...body, model: 'different' }]) {
    // The mock provider produces nothing until the client has seen headers.
    const response = await send(request)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    assert.equal(metrics.trace.at(-1).first_byte_ms, undefined)
    upstream.write(payload.slice(0, 9))
    upstream.end(payload.slice(9))
    assert.equal(await response.text(), payload)
    const step = metrics.trace.at(-1)
    assert.equal(step.status, 'ok')
    assert.ok(step.headers_ms <= step.first_byte_ms && step.first_byte_ms <= step.upstream_ms && step.upstream_ms <= step.elapsed_ms)
    assert.deepEqual(step.calls, [read])
  }
  assert.equal(metrics.replays, 1)
  assert.deepEqual(metrics.trace.map(s => s.replay_of), [undefined, 0, undefined])
  assert.equal(metrics.input, 36)
  assert.equal(metrics.output, 12)
  assert.doesNotMatch(JSON.stringify(metrics), /secret-|different/)
})

test('a late invalid tool rejects the whole stream without exposing earlier actions', async t => {
  let upstream
  const { metrics, send } = await setup(t, res => {
    upstream = res
    res.write(call(read))
  })
  const response = await send()
  upstream.end(call('forbidden', 1) + done)
  const payload = await response.text()
  assert.match(payload, /"error"/)
  assert.doesNotMatch(payload, /read_workspace_file|forbidden|secret-args/)
  assert.equal(metrics.transportError, true)
  assert.equal(metrics.trace[0].status, 'rejected')
  assert.deepEqual(metrics.trace[0].calls, [])
})

test('disconnect cancels upstream generation, independent requests remain usable', { timeout: 5000 }, async t => {
  let closed
  const { metrics, send } = await setup(t, res => {
    if (closed) { res.end(done); return }
    closed = once(res, 'close')
    res.write(': waiting\n\n')
  })
  const response = await send()
  await response.body.cancel()
  await closed
  assert.equal(await (await send()).text(), done)
  assert.equal(metrics.trace[0].status, 'client_cancelled')
  assert.equal(metrics.trace[1].replay_of, 0)
  assert.equal(metrics.transportError, undefined)
})

test('HTTP errors, task deadlines and rejected content have separate classifications', async t => {
  const { metrics, timeout, send } = await setup(t, res => {
    if (metrics.trace.length === 1) res.writeHead(429).end('secret-upstream-error')
    else res.write(': waiting\n\n')
  })
  const failure = await send()
  assert.equal(failure.status, 400)
  assert.equal(await failure.text(), '')
  assert.equal(metrics.trace[0].http_status, 429)
  assert.equal(metrics.trace[0].status, 'upstream_http')
  const waiting = await send()
  timeout.abort()
  assert.match(await waiting.text(), /"error"/)
  assert.equal(metrics.trace[1].status, 'timeout')
  assert.doesNotMatch(JSON.stringify(metrics), /secret-/)
})

test('window telemetry keeps the action classification and strips identifiers', async t => {
  const { metrics, send } = await setup(t, res => res.end(call(balance) + done), 'A')
  await (await send({ ...body, tools: [{ function: { name: balance } }] })).text()
  assert.equal(metrics.trace[0].available, true)
  assert.deepEqual(metrics.trace[0].calls, ['read_target'])
  assert.equal(metrics.calls, 1)
  assert.equal(metrics.targetReads, 1)
  assert.equal(metrics.otherReads, 0)
  assert.doesNotMatch(JSON.stringify(metrics), /synthetic-|secret-/)
})

test('non-streaming extraction keeps measured usage but no assistant text', async t => {
  const payload = JSON.stringify({ usage: { prompt_tokens: 33, completion_tokens: 8 },
    choices: [{ message: { content: 'private-extraction' } }] })
  const { metrics, send } = await setup(t, res => res.end(payload))
  const response = await send({ stream: false, messages: [{ role: 'system', content: 'Extract run-state evidence.' }] })
  assert.equal(await response.text(), payload)
  assert.equal(metrics.trace[0].kind, 'extract')
  assert.equal(metrics.trace[0].status, 'ok')
  assert.equal(metrics.input, 33)
  assert.equal(metrics.output, 8)
  assert.doesNotMatch(JSON.stringify(metrics), /private-extraction/)
})

// Opt into the 63-second first-byte test with WORLDBASE_EVAL_HEADER_TIMEOUT_PROBE=1.
// The fixture's HTTP 200 is immediate. The old proxy would hold it until the
// entire response arrived, causing a second Rust request after 60 seconds.
test('the real desktop client and app server submit each synthetic request once', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 100_000
}, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'wb-relay-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('../scripts/eval-desktop.mjs', import.meta.url))
  const fixture = new URL('./fixtures/desktop-eval-latency.mjs', import.meta.url)
  const slow = process.env.WORLDBASE_EVAL_HEADER_TIMEOUT_PROBE === '1'
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--experimental-strip-types', '--import', fixture.href, script, '--workspace', '--live'
  ], {
    timeout: 95_000,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home,
      WORLDBASE_RUST_HARNESS: path.resolve(process.env.WORLDBASE_RUST_HARNESS),
      WORLDBASE_E2E_API_KEY: 'synthetic-fixture', WORLDBASE_E2E_MODEL: 'synthetic-client',
      WORLDBASE_E2E_BASE_URL: 'https://desktop.invalid/v1', WORLDBASE_EVAL_HEADER_TIMEOUT_PROBE: slow ? '1' : '0' }
  })
  const row = JSON.parse(stdout)
  assert.equal(row.outcome, 'pass')
  assert.equal(row.requests, 3)
  assert.equal(row.replays, 0)
  assert.equal(row.calls, 2)
  assert.equal(row.writes, 1)
  if (slow) assert.ok(row.trace[0].first_byte_ms >= 60_000 && row.trace[0].headers_ms < 60_000)
})
