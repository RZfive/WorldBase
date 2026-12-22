// Executed in the disposable generated project by hono_generated_app_runs_offline.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import test from 'node:test'

async function withServer (run) {
  const child = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, PORT: '0', HOSTNAME: '0.0.0.0', WORLDBASE_APP_TOKEN: 'fixture' },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const output = createInterface({ input: child.stdout })
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(8000) }),
      once(child, 'exit').then(() => { throw new Error('server exited before becoming ready') })
    ])
    const base = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    assert.ok(base, line)
    await run((method, path, body) => fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify(body)
    }))
  } finally {
    output.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  }
}

test('Hono serves the generated app on loopback and keeps standalone records across restarts', async () => {
  let id
  await withServer(async request => {
    assert.equal((await request('GET', '/')).status, 200)
    const create = await request('POST', '/api/expenses', { title: 'Tea', amount: 8 })
    assert.equal(create.status, 201)
    id = (await create.json()).id
    assert.ok(id)
    const rpc = await request('POST', '/worldbase/capabilities/invoke', {
      protocolVersion: 1, capabilityId: 'expense.list', input: {}
    })
    assert.equal(rpc.status, 200)
    assert.equal((await rpc.json()).data.items[0].title, 'Tea')
  })
  await withServer(async request => {
    const item = '/api/expenses/' + id
    const response = await request('GET', item)
    assert.equal((await response.json()).title, 'Tea')
    const update = await request('PUT', item, { amount: 12 })
    assert.equal((await update.json()).amount, 12)
    const search = await request('GET', '/api/expenses?q=tea')
    assert.equal((await search.json()).total, 1)
    const remove = await request('DELETE', item)
    assert.equal(remove.status, 200)
    assert.equal((await request('GET', item)).status, 404)
    assert.equal((await (await request('GET', '/api/expenses')).json()).total, 0)
  })
})
