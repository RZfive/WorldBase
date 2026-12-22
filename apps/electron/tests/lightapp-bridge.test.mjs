import test from 'node:test'
import assert from 'node:assert/strict'
import { publicEndpoint } from '../electron/main-process/lightapp-network.ts'
import { dispatchLightApp } from '../src/renderer/components/lightapps/bridge.ts'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { lightAppResult } from '../src/renderer/components/lightapps/links.ts'

function fixture (permissions = []) {
  const app = { id: 'first', name: 'Example', version: 'v1', actions: [{ name: 'sum' }], permissions }
  const calls = []
  const host = {
    alive: () => true, context: { surface: 'canvas', nodes: [{ text: 'story' }] },
    api: {
      get: async id => ({ app: id === app.id ? app : { id, name: 'Other', version: 'v2', actions: [{ name: 'write', mutates: true }] } }),
      state: async (...args) => { calls.push(args); return { state: { a: 1 } } },
      patch: async (...args) => { calls.push(args); return { state: args[1] } },
      invoke: async (...args) => { calls.push(args); return { result: 42 } },
      generate: async (...args) => { calls.push(args); return { id: 'asset' } },
      fetch: async (...args) => { calls.push(args); return 'JSON' }
    },
    confirm: async (...args) => { calls.push(['review', ...args]) },
    agent: async (...args) => { calls.push(args); return 'result' },
    file: async () => ({ name: 'sample.md', text: 'sample' })
  }
  return { host, app, calls, send: (method, args = {}) => dispatchLightApp(app, { id: 1, method, args }, host) }
}

test('rejects undeclared access, unknown actions, disabled or stale frames before any host effect', async () => {
  const { send, calls, app, host } = fixture()
  for (const method of ['db.all', 'agent.run', 'apps.call', 'jobs.run', 'files.read', 'context.read', 'network.fetch', 'media.generate', 'constructor', 'ipc.invoke']) {
    await assert.rejects(send(method), /Permission denied/)
  }
  await assert.rejects(send('action', { name: 'shell' }), /Unknown action/)
  await assert.rejects(send('action', { name: 'sum', input: { value: 'a'.repeat(524288) } }), /too large/)
  app.enabled = false
  await assert.rejects(send('action', { name: 'sum' }), /Permission denied/)
  app.enabled = true
  host.alive = () => false
  await assert.rejects(send('action', { name: 'sum' }), /Permission denied/)
  assert.deepEqual(calls, [])
})

test('host scopes reads, writes and invocations to the issuing application and version', async () => {
  const { calls, send } = fixture(['db'])
  const other = { id: 'other', version: 'v2' }
  assert.deepEqual(await send('db.all', other), { a: 1 })
  assert.deepEqual(await send('db.patch', { ...other, patch: { b: 2 } }), { b: 2 })
  assert.equal(await send('action', { ...other, name: 'sum', input: { n: 1 } }), 42)
  assert.deepEqual(calls, [['first', 'v1'], ['first', { b: 2 }, 'v1'], ['first', 'sum', { n: 1 }, 'v1']])
})

test('host reviews exact task and input and rejects changed, revoked or declined requests', async () => {
  const { send, calls, host, app } = fixture(['agent.run'])
  const ask = { task: 'Review', input: ['first', 'second'] }
  assert.equal(await send('agent.run', ask), 'result')
  assert.deepEqual(calls, [['review', 'agent.run', ask], ['Review', ask.input]])
  await assert.rejects(send('agent.run', { ...ask, input: 'x'.repeat(24000) }), /too large/)
  host.confirm = async () => { throw Error('declined') }
  await assert.rejects(send('agent.run', ask), /declined/)
  host.confirm = async () => {}
  for (const patch of [{ enabled: false }, { version: 'v2' }, { permissions: [] }]) {
    host.api.get = async () => ({ app: { ...app, ...patch } })
    await assert.rejects(send('agent.run', ask), /changed or disabled/)
  }
  host.confirm = async () => { host.alive = () => false }
  await assert.rejects(send('agent.run', ask), /View closed/)
  assert.equal(calls.length, 2)
})

test('cross-app data shows target, access mode and input, then invokes only the reviewed version', async () => {
  const { send, calls } = fixture(['apps.call'])
  await assert.rejects(send('apps.call', { id: 'first', name: 'sum' }), /Unknown target/)
  const request = { id: 'other', name: 'write', input: { v: 1 } }
  assert.equal(await send('apps.call', request), 42)
  assert.deepEqual(calls, [
    ['review', 'apps.call', { app: 'Other', id: 'other', action: 'write', mutates: true, input: { v: 1 } }],
    ['other', 'write', { v: 1 }, 'v2']
  ])
})

test('selection, local file, media and public text requests each require review', async () => {
  const { host, send, calls } = fixture(['context.read', 'files.read', 'media.generate', 'network.fetch'])
  assert.deepEqual(await send('context.read'), host.context)
  assert.deepEqual(await send('files.read', { path: '/not-allowed' }), { name: 'sample.md', text: 'sample' })
  assert.deepEqual(await send('media.generate', { prompt: 'Sunset', model: 'other' }), { id: 'asset' })
  assert.equal(await send('network.fetch', { url: 'https://example.org', headers: { Cookie: 'X' } }), 'JSON')
  assert.deepEqual(calls, [
    ['review', 'context.read', host.context], ['review', 'files.read', null],
    ['review', 'media.generate', 'Sunset'], ['first', 'Sunset'],
    ['review', 'network.fetch', 'https://example.org/'], ['first', 'https://example.org/']
  ])
  for (const url of ['https://localhost', 'file:///etc', 'http://example.net', 'https://host.local', 'https://127.1', 'https://[::1]/', 'https://abc@example.net/', 'https://example.org:1234']) {
    assert.throws(() => publicEndpoint(url))
  }
  assert.equal(publicEndpoint('https://example.org/query?q=1').search, '?q=1')
})

test('a detached action receipt is scoped to one app and version across views', async () => {
  const { send, host } = fixture(['jobs.run'])
  const receipt = await send('jobs.run', { name: 'sum' })
  host.alive = () => false
  const next = fixture(['jobs.run'])
  assert.deepEqual(await next.send('jobs.get', receipt), { status: 'completed', result: 42 })
  next.app.id = 'other'
  await assert.rejects(next.send('jobs.get', receipt), /not found/)
  next.app.id = 'first'
  next.app.version = 'v2'
  await assert.rejects(next.send('jobs.get', receipt), /not found/)
})

test('chat persists a link only, excluding user code, action code and permission claims', () => {
  const info = { id: 'abc_123', name: 'Notes', format: 'tsx' }
  const frame = { name: 'create_lightweight_app', kind: 'tool_result', callId: 'call', content: JSON.stringify({
    app: { ...info, tsx: 'private', permissions: ['db'], actions: [{ code: 'private' }] }
  }) }
  const result = toolRunEventFromFrame(frame)
  assert.deepEqual(JSON.parse(result.detail), { app: info })
  assert.deepEqual(lightAppResult({ name: frame.name, status: 'completed', progress: [result] }), info)
  assert.equal(lightAppResult({ name: frame.name, status: 'running', progress: [result] }), undefined)
  assert.equal(toolRunEventFromFrame({ ...frame, isError: true }).detail, undefined)
})

test('portable cross-app requests let the host choose a compatible enabled target', async () => {
  const { send, app, host, calls } = fixture(['apps.call'])
  const target = { id: 'other', actions: [{ name: 'write' }] }
  host.api.list = async () => ({ apps: [
    target, { ...target, id: app.id }, { ...target, id: 'off', enabled: false },
    { ...target, id: 'unrelated', actions: [{ name: 'read' }] }
  ] })
  host.choose = async (matches, name) => {
    assert.deepEqual(matches, [target])
    assert.equal(name, 'write')
    return matches[0].id
  }
  assert.equal(await send('apps.call', { name: 'write' }), 42)
  assert.equal(calls[0][0], 'review')
  host.choose = async () => 'off'
  await assert.rejects(send('apps.call', { name: 'write' }), /Unknown target/)
  assert.equal(calls.length, 2)
})
