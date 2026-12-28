import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import './register-ts-hooks.mjs'
import { startCliHost } from '../electron/main-process/cli-host.ts'

const request = {
  requestId: 'r', streamId: 's', conversationId: 'c', requestKind: 'terminal_automation',
  payload: { action: 'write', execute: true, text: 'echo 你好' }
}

async function service (t, options = {}) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-cli-test-'))
  t.after(() => fs.rm(userData, { recursive: true, force: true }))
  const approvals = []
  const calls = []
  const stop = await startCliHost({
    userData,
    confirm: async (req, detail) => { approvals.push(detail); return true },
    dispatch: async req => { calls.push(req); return { ok: true } },
    ...options
  })
  t.after(stop)
  const file = path.join(userData, 'cli-host.json')
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'))
  return { userData, file, read, calls, approvals, stop }
}

async function send (address, data, split = false) {
  const client = createConnection(address.path)
  client.setEncoding('utf8')
  await once(client, 'connect')
  const input = Buffer.from(typeof data === 'string' ? data : JSON.stringify({ token: address.token, ...data }) + '\n')
  if (split) {
    const first = input.indexOf(Buffer.from('你')) + 1
    client.write(input.subarray(0, first))
    await new Promise(resolve => setImmediate(resolve))
    client.write(input.subarray(first))
  } else client.write(input)
  let line = ''
  for await (const chunk of client) line += chunk
  assert.equal(line.split('\n').length, 2)
  return JSON.parse(line)
}

test('CLI host uses private IPC and rotates before forwarding a single approved call', async t => {
  const { file, read, calls, approvals, stop } = await service(t)
  const initial = await read()
  assert.match(initial.token, /^[0-9a-f]{64}$/)
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(path.dirname(initial.path))).mode & 0o777, 0o700)
    const socket = await fs.stat(initial.path)
    assert.ok(socket.isSocket())
    assert.equal(socket.mode & 0o777, 0o600)
  }
  assert.deepEqual(await send(initial, request, true), { result: { ok: true } })
  assert.equal(approvals.length, 1)
  assert.ok(approvals[0].includes('echo 你好') && approvals[0].includes('"execute":true'))
  assert.ok(!approvals[0].includes(initial.token))
  assert.equal(calls[0].token, undefined)
  assert.deepEqual(calls[0].payload, request.payload)
  const rotated = await read()
  assert.notEqual(rotated.token, initial.token)
  assert.ok((await send(initial, request)).error)
  assert.equal(calls.length, 1)
  for (const requestKind of ['page_automation', 'open_project_app', 'open_workspace_tab', 'manage_workspace_tabs', 'creative.media.generate', 'document.draftStaged']) {
    assert.ok((await send(await read(), { ...request, requestKind, payload: { action: 'read' } })).result.ok)
  }
  assert.equal(calls.length, 7)
  assert.equal(approvals.length, 7)
  stop()
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  if (process.platform !== 'win32') await assert.rejects(fs.stat(path.dirname(initial.path)), { code: 'ENOENT' })
})

test('CLI host rejects malformed, replayed, non-allowlisted and oversized inputs before prompting', async t => {
  const { read, approvals, calls } = await service(t)
  for (const value of [
    'malformed\n', '{}\n{}\n', { ...request, token: 'f'.repeat(64) },
    { ...request, requestKind: 'taskLink.command' }, { ...request, requestKind: 'tool.execute' },
    { ...request, conversationId: 'bot:admin' }, { ...request, payload: [] },
    { ...request, payload: { action: 'write', text: 'x'.repeat(2600) } }
  ]) {
    const reply = await send(await read(), value)
    assert.ok(reply.error)
  }
  assert.equal(approvals.length, 0)
  assert.equal(calls.length, 0)
})

test('CLI host denial and handler exceptions never expose private details', async t => {
  let approved = false
  let dispatched = 0
  const { read } = await service(t, {
    confirm: async () => approved,
    dispatch: async () => { dispatched++; throw new Error('fixture-secret') }
  })
  assert.match((await send(await read(), request)).error, /denied/)
  assert.equal(dispatched, 0)
  approved = true
  const reply = await send(await read(), request)
  assert.equal(dispatched, 1)
  assert.ok(reply.error && !reply.error.includes('fixture-secret'))
})

test('CLI host bounds both request frames and serialized results', async t => {
  const { read, approvals } = await service(t, {
    dispatch: async () => 'x'.repeat(8 * 1024 * 1024)
  })
  const oversized = { ...request, payload: { text: 'x'.repeat(1024 * 1024) } }
  assert.match((await send(await read(), oversized)).error, /bounded/)
  assert.equal(approvals.length, 0)
  assert.match((await send(await read(), request)).error, /too large/)
  assert.equal(approvals.length, 1)
})

test('disconnect cancels a pending approval, including a late allow response', { timeout: 4000 }, async t => {
  const started = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  const { read, calls } = await service(t, {
    async confirm (req) {
      req.signal.addEventListener('abort', () => cancelled.resolve())
      started.resolve()
      await cancelled.promise
      return true
    }
  })
  const first = await read()
  const client = createConnection(first.path)
  await once(client, 'connect')
  client.write(JSON.stringify({ ...request, token: first.token }) + '\n')
  await started.promise
  assert.match((await send(await read(), request)).error, /pending/)
  client.destroy()
  await cancelled.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
})

test('Rust CLI routes a real host callback through the Electron adapter and back to the model', {
  skip: !process.env.WORLDBASE_CLI,
  timeout: 30_000
}, async t => {
  const dispatched = []
  const { userData, approvals } = await service(t, {
    async dispatch (req) {
      dispatched.push(req.requestKind)
      return { title: 'CLI snapshot', text: 'desktop-fixture-result', url: 'https://example.invalid/' }
    }
  })
  // Exercise the desktop profile reader and chat loop without any real model or
  // account. Only a local fixture receives the synthetic conversation.
  const requests = []
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    requests.push(JSON.parse(body))
    const first = requests.length === 1
    const delta = first
      ? { tool_calls: [{ index: 0, id: 'call-page', type: 'function', function: { name: 'read_current_page', arguments: '{}' } }] }
      : { content: 'desktop-fixture-complete' }
    const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(chunk(delta) + chunk({}, first ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => { model.closeAllConnections(); model.close() })
  const provider = {
    id: 'fixture', name: 'Fixture', apiProtocol: 'openai-chat', apiKey: 'fixture-secret',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', models: ['fixture-model'], activeModel: 'fixture-model'
  }
  await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({
    aiProviders: { providers: [provider], activeProviderId: provider.id, enabledProviderIds: [provider.id] }
  }))
  const { stdout, stderr } = await promisify(execFile)(path.resolve(process.env.WORLDBASE_CLI), [
    'exec', '--desktop', '--allowed-tools', 'read_current_page', 'Read the active page.'
  ], {
    cwd: userData,
    timeout: 20_000,
    env: {
      HOME: userData, USERPROFILE: userData, WORLDBASE_HOME: userData, NO_COLOR: '1',
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot
    }
  })
  assert.equal(requests[0].model, 'fixture-model')
  assert.deepEqual(dispatched, ['page_automation'])
  assert.equal(approvals.length, 1)
  assert.ok(JSON.stringify(requests[1].messages).includes('desktop-fixture-result'))
  assert.ok(stdout.includes('desktop-fixture-complete'))
  assert.ok(!(stdout + stderr).includes('fixture-secret'))
})
