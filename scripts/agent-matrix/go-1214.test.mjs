import assert from 'node:assert/strict'
import test from 'node:test'
import { go, transport, confirmRevision } from './go-1214.mjs'
import { makePlan, pending } from './run-go-1214.mjs'

const model = go.model
const now = 'Sun, 27 Dec 2026 03:14:00 GMT'
const revision = { model, canonical: go.canonical, release: go.release, checked: new Date(now).toISOString() }
const call = (apiKey, agent, stream = true) => ({
  method: 'POST', body: JSON.stringify({ model, stream }),
  headers: { authorization: 'Bearer ' + apiKey, 'x-opencode-session': 'session',
    'user-agent': 'WorldBase-Agent-Matrix/1.0 (' + agent + ')' }
})
test('Go catalogue maps exactly one Flash alias to the requested public 1214 name, ID, date and endpoint', async () => {
  const entry = { id: model, canonical_id: go.canonical, name: go.title, release_date: go.release,
    api: { 'chat-completions': { base_url: go.base } } }
  const send = data => (url, init) => {
    assert.equal(url, go.directory)
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers, undefined)
    return Response.json({ data }, { headers: { date: now } })
  }
  assert.deepEqual(await confirmRevision(send([entry])), revision)
  for (const bad of [[], [entry, entry], [{ ...entry, id: model + '-fast' }], [{ ...entry, name: 'new' }],
    [{ ...entry, canonical_id: 'other' }], [{ ...entry, release_date: '2026-12-15' }], [{ ...entry, api: {} }]]) {
    await assert.rejects(confirmRevision(send(bad)))
  }
})

test('Go sends the original session ID only to its pinned route and inspects both streaming protocols', async () => {
  for (const agent of ['worldbase', 'codex', 'gemini']) {
    const path = agent === 'codex' ? '/responses' : '/chat/completions'
    const line = 'data: ' + JSON.stringify(agent === 'codex' ? { response: { model } } : { model }) + '\n\ndata: [DONE]\n\n'
    const tx = transport('secret', (url, init) => {
      assert.equal(url, go.base + path)
      assert.equal(init.headers.authorization, 'Bearer secret')
      assert.equal(init.headers['x-opencode-session'], 'session')
      assert.equal(init.redirect, 'error')
      assert.equal(JSON.parse(init.body).model, model)
      return new Response(new ReadableStream({ start (c) {
        for (const chunk of [line.slice(0, 11), line.slice(11)]) c.enqueue(Buffer.from(chunk))
        c.close()
      } }))
    })
    const response = await tx.send(go.base + path, call(tx.apiKey, agent))
    assert.equal(await response.text(), line)
    assert.deepEqual(tx.trace, [{ agent, path, http: 200, served: model }])
  }
})

test('Go refuses redirects, mismatches, missing identifiers and client-side model changes', async () => {
  const path = go.base + '/chat/completions'
  const tx = transport('secret', () => Response.json({ model }))
  assert.equal((await (await tx.send(path, call(tx.apiKey, 'pi', false))).json()).model, model)
  await assert.rejects(tx.send('https://example.invalid', call(tx.apiKey, 'pi')))
  await assert.rejects(tx.send(path, call(tx.apiKey, 'codex')))
  await assert.rejects(tx.send(path, { ...call(tx.apiKey, 'pi'), body: JSON.stringify({ model: 'other' }) }))
  for (const payload of ['data: {}\n', 'data: {"model":"fast"}\n', 'data: {"model":"' + model + '"}\ndata: {"model":"other"}\n']) {
    const t = transport('secret', () => new Response(payload))
    await assert.rejects((await t.send(path, call(t.apiKey, 'pi'))).text())
  }
  const failed = transport('secret', () => new Response('DO NOT RETURN', { status: 402 }))
  assert.equal(await (await failed.send(path, call(failed.apiKey, 'pi'))).text(), '')
})

test('Go plan never resamples a measured failure or substitutes a fast variant for an interrupted job', () => {
  const spec = makePlan('challenge', ['worldbase'], 'c93', 'a'.repeat(64))
  const a = { input: 20, cached: 12, output: 3, requests: 1, steps: [{ protocol: 'chat' }], grade: 'tests' }
  const row = { ...spec.order[0], model, revision, build: spec.build, provider: go.provider, attempts: [a],
    trace: [{ agent: 'worldbase', path: '/chat/completions', served: model, http: 200 }] }
  assert.deepEqual(pending(spec, [row]), spec.order.slice(1))
  assert.throws(() => pending(spec, [row, row]))
  assert.throws(() => pending(spec, [{ ...row, revision: { ...revision, canonical: 'fast' } }]))
  const fail = { ...row, attempts: [{ ...a, failure: 'http_402' }], trace: [{ ...row.trace[0], http: 402 }] }
  assert.deepEqual(pending(spec, [fail]), spec.order)
  assert.throws(() => pending(spec, [{ ...fail, trace: [{ ...fail.trace[0], served: 'different' }] }]))
})
