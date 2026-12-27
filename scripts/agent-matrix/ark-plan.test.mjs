import assert from 'node:assert/strict'
import test from 'node:test'
import { ark, arkTransport } from './ark-plan.mjs'

const alias = 'https://opencode.ai/inference/go/openai/v1'
const request = (transport, stream = true, model = ark.logical) => ({
  method: 'POST', headers: { 'user-agent': 'WorldBase-Agent-Matrix/1.0 (pi)', authorization: 'Bearer ' + transport.apiKey },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'local test phrase' }], max_tokens: 32768, stream })
})

test('Ark transport sends each wire format to its pinned destination, verifying streamed model revisions', async () => {
  for (const route of ['/chat/completions', '/responses']) {
    const frame = { model: ark.served, message: '测试' }
    const payload = 'data: ' + JSON.stringify(route === '/responses' ? { response: frame } : frame) + '\n\ndata: [DONE]\n\n'
    const tx = arkTransport('sample-key', async (url, opts) => {
      assert.equal(url, ark.base + route)
      assert.equal(opts.redirect, 'error')
      assert.equal(opts.headers.authorization, 'Bearer sample-key')
      assert.equal(opts.headers['x-opencode-session'], undefined)
      assert.deepEqual(JSON.parse(opts.body), { ...JSON.parse(request(tx).body), model: ark.model })
      return new Response(new ReadableStream({
        start (c) { for (const b of Buffer.from(payload)) c.enqueue(Uint8Array.of(b)); c.close() }
      }))
    })
    assert.equal(await (await tx.send(alias + route, request(tx))).text(), payload)
    assert.deepEqual(tx.trace, [{ agent: 'pi', path: route, http: 200, served: ark.served }])
  }
})

test('Ark rejects unexpected clients, models, absent revisions and a changed model partway through a stream', async () => {
  const tx = arkTransport('sample-key', async () => new Response('{}'))
  await assert.rejects(tx.send(alias + '/completions', request(tx)))
  await assert.rejects(tx.send(alias + '/chat/completions', request(tx, true, 'other')))
  await assert.rejects(tx.send(alias + '/responses', { ...request(tx), headers: {} }))
  assert.equal(tx.trace.length, 0)
  await assert.rejects((await tx.send(alias + '/chat/completions', request(tx, false))).text(), /No Ark model/)
  const mixed = arkTransport('key', async () => new Response(
    'data: ' + JSON.stringify({ model: ark.served }) + '\n\ndata: {"model":"other"}\n\n'))
  await assert.rejects((await mixed.send(alias + '/chat/completions', request(mixed))).text(), /Unexpected Ark/)
  assert.equal(mixed.trace[0].mismatch, true)
})

test('nonstreaming responses report the same deployed model and failed requests keep only a code', async () => {
  const ok = arkTransport('key', async () => Response.json({ model: ark.served }))
  assert.deepEqual(await (await ok.send(alias + '/chat/completions', request(ok, false))).json(), { model: ark.served })
  assert.equal(ok.trace[0].served, ark.served)
  const tx = arkTransport('sample-key', async () => Response.json({
    error: { code: 'RateLimit', message: 'test private details' }
  }, { status: 429 }))
  const result = await tx.send(alias + '/chat/completions', request(tx))
  assert.equal(result.status, 429)
  assert.equal(await result.text(), '')
  assert.deepEqual(tx.trace, [{ agent: 'pi', path: '/chat/completions', http: 429, code: 'RateLimit' }])
})
