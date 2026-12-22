import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../server.mjs'

test('serves the frontend and API without exposing backend files', async () => {
  const page = await app.request('/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /text\/html/)
  assert.equal((await (await app.request('/api/health')).json()).status, 'ok')
  for (const path of ['/server.mjs', '/src/data/client.mjs', '/.env', '/data/standalone.sqlite', '/.worldbase/app-capabilities.json']) {
    assert.equal((await app.request(path)).status, 404)
  }
})

test('capability discovery is public and invocation needs a server token', async () => {
  const discovery = await app.request('/.well-known/worldbase/capabilities')
  assert.equal(discovery.status, 200)
  const path = '/worldbase/capabilities/invoke'
  assert.equal((await app.request(path, { method: 'POST' })).status, 401)
  const manifest = await discovery.json()
  if (!manifest.capabilities.some(c => c.id === 'app.health')) return
  const token = process.env.WORLDBASE_APP_TOKEN
  try {
    process.env.WORLDBASE_APP_TOKEN = 'test-only'
    const response = await app.request(path, {
      method: 'POST',
      headers: { authorization: 'Bearer test-only', 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 1, capabilityId: 'app.health' })
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.appId, manifest.app.id)
  } finally {
    if (token === undefined) delete process.env.WORLDBASE_APP_TOKEN
    else process.env.WORLDBASE_APP_TOKEN = token
  }
})
