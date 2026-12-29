// Use disposable homes and synthetic credentials. Every connection goes to a
// listener bound by this test or the relay on this process's loopback device.
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startClaudeRelay } from '../src/main/local-agents/claude-relay.ts'

const host = '127.0.0.1'
const messages = [{ role: 'user', content: 'Synthetic question' }]
const body = JSON.stringify({ messages, tools: [], stream: true })
const verify = { method: 'HEAD', path: '/_worldbase/verify' }

async function isolatedHome (t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'wb-relay-')))
  const keys = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']
  const saved = keys.map(key => [key, process.env[key]])
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })
  for (const key of keys) delete process.env[key]
  process.env.HOME = process.env.USERPROFILE = home
  assert.equal(homedir(), home)
  await mkdir(path.join(home, '.claude'))
  return settings => writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings))
}

async function endpoint (t, reply = (_req, res) => res.end('{}')) {
  const calls = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
    reply(req, res)
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return { calls, url: 'http://' + host + ':' + server.address().port }
}

async function start (t) {
  const relay = await startClaudeRelay()
  if (relay) t.after(() => relay.close())
  return relay
}

async function worker (t) {
  const relay = await start(t)
  assert.ok(relay)
  const { WORLD_BASE_CLAUDE_RELAY: ticket, ANTHROPIC_AUTH_TOKEN: nonce } = relay.env
  assert.match(ticket, /^\d+:[a-f0-9]{64}$/)
  assert.match(nonce, /^[a-f0-9]{64}$/)
  const [port, proof] = ticket.split(':')
  assert.notEqual(proof, nonce)
  assert.deepEqual(Object.keys(relay.env).sort(), ['ANTHROPIC_AUTH_TOKEN', 'WORLD_BASE_CLAUDE_RELAY'])
  // Raw request targets must reach the relay without URL normalization or redirect following.
  const send = ({ method = 'POST', path = '/v1/messages', headers = { authorization: 'Bearer ' + nonce }, data = body } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ hostname: host, port, method, path, headers, agent: false, signal: AbortSignal.timeout(3000) }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
      })
      req.on('error', reject)
      req.end(method === 'POST' ? data : undefined)
    })
  let ready = false
  void relay.ready.then(() => { ready = true })
  const challenge = { ...verify, headers: { 'X-WorldBase-Challenge': proof.slice(0, 32) } }
  const handshake = async () => {
    const response = await send(challenge)
    assert.equal(response.status, 204)
    assert.equal(response.headers['x-worldbase-proof'], proof)
    assert.equal(ready, true)
  }
  return { send, handshake, challenge, nonce, proof, model: relay.model, close: relay.close, get ready () { return ready } }
}

test('each worker requires a one-use handshake and a separate, scoped credential until closed', async t => {
  await isolatedHome(t)
  const api = await endpoint(t)
  process.env.ANTHROPIC_BASE_URL = api.url
  process.env.ANTHROPIC_API_KEY = 'fixture-key'
  const a = await worker(t)
  const b = await worker(t)
  assert.notEqual(a.nonce, b.nonce)
  assert.notEqual(a.proof, b.proof)
  assert.equal((await a.send()).status, 403)
  for (const headers of [{}, b.challenge.headers, { 'X-WorldBase-Challenge': a.nonce.slice(0, 32) }]) {
    const denied = await a.send({ ...verify, headers })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers['x-worldbase-proof'], undefined)
    assert.equal(a.ready, false)
  }
  await Promise.all([a.handshake(), b.handshake()])
  const replay = await a.send(a.challenge)
  assert.equal(replay.status, 403)
  assert.equal(replay.headers['x-worldbase-proof'], undefined)
  for (const headers of [{}, { authorization: 'Bearer ' + a.proof }, { 'x-api-key': b.nonce },
    { authorization: 'Bearer ' + b.nonce }, { 'x-api-key': 'fixture-key' }]) {
    assert.equal((await a.send({ headers })).status, 403)
  }
  assert.equal(api.calls.length, 0)
  a.close()
  await assert.rejects(a.send(), { code: 'ECONNREFUSED' })
  assert.equal((await b.send()).status, 200)
  assert.equal(api.calls.length, 1)
})

test('only text message and token count requests reach the configured gateway with sanitized headers', async t => {
  await isolatedHome(t)
  const api = await endpoint(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'fixture-private', 'x-secret': 'fixture-private' })
    res.end('data: synthetic\n\n')
  })
  process.env.ANTHROPIC_BASE_URL = api.url.replace(host, 'localhost') + '/'
  process.env.ANTHROPIC_API_KEY = 'fixture-key'
  const a = await worker(t)
  await a.handshake()
  for (const path of ['/v1/messages', '/v1/messages?beta=true', '/v1/messages/count_tokens', '/v1/messages/count_tokens?beta=true']) {
    const response = await a.send({ path, headers: {
      'x-api-key': a.nonce, host: 'wrong.invalid', authorization: 'Bearer wrong',
      'anthropic-version': '2023-06-01', 'anthropic-beta': 'test', accept: 'text/event-stream',
      'x-forwarded-host': 'wrong.invalid', 'proxy-authorization': 'secret', cookie: 'secret'
    } })
    assert.equal(response.status, 200)
    assert.equal(response.text, 'data: synthetic\n\n')
    assert.equal(response.headers['content-type'], 'text/event-stream')
    assert.equal(response.headers['set-cookie'], undefined)
    assert.equal(response.headers['x-secret'], undefined)
    const call = api.calls.at(-1)
    assert.equal(call.url, path)
    assert.equal(call.body, body)
    assert.equal(call.headers.host, api.url.slice('http://'.length))
    assert.equal(call.headers['x-api-key'], 'fixture-key')
    assert.equal(call.headers['anthropic-version'], '2023-06-01')
    assert.equal(call.headers['anthropic-beta'], 'test')
    for (const key of ['authorization', 'cookie', 'x-forwarded-host', 'proxy-authorization']) assert.equal(call.headers[key], undefined)
  }
  for (const path of ['/v1/models', '/v1/messages/', '/v1/messages/../delete', '/v1/messages?beta=true&url=other',
    '/v1/messages%2fcount_tokens', api.url + '/v1/messages', '//127.0.0.1/v1/messages']) {
    assert.equal((await a.send({ path })).status, 403)
  }
  assert.equal((await a.send({ method: 'GET' })).status, 403)
  const forbidden = [
    { tools: [{ name: 'Read' }] }, { tools: { length: 0, name: 'Read' } },
    { mcp_servers: [{ type: 'url', url: api.url }] }, { mcp_servers: { url: api.url } },
    { tool_choice: { type: 'tool', name: 'Read' } }, { tool_choice: { type: 'auto' } }
  ]
  for (const data of ['{', '{}', ...forbidden.map(fields => JSON.stringify({ messages, ...fields }))]) {
    assert.equal((await a.send({ data })).status, 400)
  }
  assert.equal(api.calls.length, 4)
})

test('gateway silence after connect does not expire the request and worker cancellation still closes it', { timeout: 5000 }, async t => {
  await isolatedHome(t)
  let pending = Promise.withResolvers()
  const api = await endpoint(t, (_req, res) => pending.resolve(res))
  process.env.ANTHROPIC_BASE_URL = api.url
  process.env.ANTHROPIC_API_KEY = 'fixture-key'
  const a = await worker(t)
  await a.handshake()
  const requests = channel('http.client.request.start')
  let upstream
  const observe = ({ request }) => {
    if (request.getHeader('host') === api.url.slice('http://'.length)) upstream = request
  }
  requests.subscribe(observe)
  t.after(() => requests.unsubscribe(observe))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const answer = a.send()
  const response = await pending.promise
  assert.ok(upstream.socket && !upstream.socket.timeout)
  t.mock.timers.tick(10 * 60_000)
  assert.equal(upstream.destroyed, false)
  response.end('complete')
  assert.equal((await answer).text, 'complete')

  pending = Promise.withResolvers()
  const cancelled = assert.rejects(a.send(), { code: 'ECONNRESET' })
  const closed = once(await pending.promise, 'close')
  a.close()
  await Promise.all([cancelled, closed])
  assert.equal(api.calls.length, 2)
})

test('no redirect is followed and upstream errors, headers and bodies stay private', async t => {
  await isolatedHome(t)
  const trap = await endpoint(t)
  let status = 307
  const api = await endpoint(t, (_req, res) => {
    res.writeHead(status, { location: trap.url, 'x-private': 'secret' }).end('private upstream diagnostics')
  })
  process.env.ANTHROPIC_BASE_URL = api.url
  process.env.ANTHROPIC_AUTH_TOKEN = 'fixture-bearer'
  const a = await worker(t)
  await a.handshake()
  for (status of [301, 307, 308, 401, 429]) {
    const response = await a.send()
    assert.equal(response.status, status < 400 ? 502 : status)
    assert.equal(response.text, '')
    assert.equal(response.headers.location, undefined)
    assert.equal(response.headers['x-private'], undefined)
  }
  assert.equal(api.calls.length, 5)
  assert.equal(trap.calls.length, 0)
})

test('settings, environment and concurrent workers never exchange gateway credentials', async t => {
  const settings = await isolatedHome(t)
  const first = await endpoint(t)
  const second = await endpoint(t)
  await settings({ model: 'fixture-model', env: { ANTHROPIC_BASE_URL: first.url, ANTHROPIC_AUTH_TOKEN: 'settings-token' } })
  const a = await worker(t)
  assert.equal(a.model, 'fixture-model')
  process.env.ANTHROPIC_BASE_URL = second.url
  await assert.rejects(start(t), /Missing Claude gateway credentials/)
  process.env.ANTHROPIC_API_KEY = 'env-key'
  const b = await worker(t)
  delete process.env.ANTHROPIC_BASE_URL
  assert.equal(await start(t), undefined)
  await Promise.all([a.handshake(), b.handshake()])
  const replies = await Promise.all([a.send(), b.send()])
  assert.deepEqual(replies.map(r => r.status), [200, 200])
  assert.equal(first.calls.length, 1)
  assert.equal(second.calls.length, 1)
  assert.equal(first.calls[0].headers.authorization, 'Bearer settings-token')
  assert.equal(first.calls[0].headers['x-api-key'], undefined)
  assert.equal(second.calls[0].headers.authorization, undefined)
  assert.equal(second.calls[0].headers['x-api-key'], 'env-key')
})

test('environment gateways must be a plain loopback origin on an unprivileged port', async t => {
  await isolatedHome(t)
  process.env.ANTHROPIC_AUTH_TOKEN = 'fixture-only'
  for (const base of ['http://localhost:80', 'http://127.0.0.1:65536', 'http://localhost.example.invalid:8192',
    'http://user@127.0.0.1:8192', 'http://127.0.0.1:8192/extra', 'https://example.invalid']) {
    process.env.ANTHROPIC_BASE_URL = base
    await assert.rejects(start(t), /Unsupported Claude text worker gateway/)
  }
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:8192 invalid'
  await assert.rejects(start(t), /Invalid Claude text worker gateway/)
  process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
  assert.equal(await start(t), undefined)
})
