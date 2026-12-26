import test from 'node:test'
import assert from 'node:assert/strict'
import { check, config, limits, order, prompt, stats, table } from './extended.mjs'
import { longRelay } from './relay-long.mjs'
import { model } from './relay.mjs'
import { checkMeter } from './hard-report.mjs'
import { prompt as original } from './maintenance.mjs'

test('paired and extended repository tasks differ only in the disclosed request allowance', () => {
  const task = { id: 'fixture', issue: 'Fix item lookup.', repo: 'sample', root: 'src' }
  for (const prior of [undefined, { grade: 'tests' }, { grade: 'pass', over: true }]) {
    assert.equal(prompt('paired', task, prior), original(task, prior))
    assert.equal(prompt('extended', task, prior).replace('up to 24', 'up to 10'), original(task, prior))
  }
  const baseline = config('paired')
  const long = config('extended')
  assert.deepEqual(baseline.original, long.original)
  assert.deepEqual({ ...baseline.settings, requests: 24 }, long.settings)
  assert.equal(baseline.order.length, 10)
  assert.equal(long.order.length, 45)
  assert.throws(() => order('unregistered'))
})

test('late success, correct-but-late files and incomplete jobs remain distinguishable', () => {
  const sample = (agent, requests, over = false) => {
    const protocol = agent === 'codex' ? 'responses' : agent === 'gemini' ? 'gemini-to-chat' : 'chat'
    return {
      requests, over, budget: null, maxOutput: 32768, elapsedMs: 1024, status: over ? 'budget' : 'ok', grade: 'pass',
      input: requests * 1000, output: requests * 500, cached: requests * 300,
      steps: Array.from({ length: requests }, () => ({ protocol, input: 1000, cached: 300, output: 500, http: 200 }))
    }
  }
  const rows = order('extended').map(job => ({ ...job, model, domain: 'coding', attempts: [sample(job.agent, 5)] }))
  const wb = rows.filter(r => r.agent === 'worldbase')
  wb[0].attempts = [sample('worldbase', 14)]
  wb[1].attempts = [sample('worldbase', 24, true), sample('worldbase', 24, true)]
  wb[2].attempts = [{ ...sample('worldbase', 9), grade: 'tests' }, sample('worldbase', 4)]
  check(rows, 'extended')
  const t = stats(rows, 'worldbase')
  assert.deepEqual([t.first, t.final, t.finalFile, t.late, t.reached], [3, 4, 5, 1, 1])
  assert.equal(t.requests, 14 + 48 + 13 + 10)
  assert.match(table(rows, 'extended'), /× budget\*/)
  assert.throws(() => check(rows.slice(0, 1), 'paired', true))
  assert.throws(() => check(rows.slice(1), 'extended'))
  wb[2].attempts.pop()
  assert.throws(() => check(rows, 'extended'))
  wb[2].attempts.push(sample('worldbase', 25))
  assert.throws(() => check(rows, 'extended'))
})

test('the longer relay meters all allowed requests and never forwards a twenty-fifth', async () => {
  const limits24 = limits('extended')
  for (const requests of [0, 1.5, 33, Infinity, undefined]) {
    await assert.rejects(longRelay({ requests }), RangeError)
  }
  for (const agent of ['worldbase', 'codex', 'gemini']) {
    let count = 0
    const send = async (url, init) => {
      ++count
      const body = JSON.parse(init.body)
      assert.equal(body.model, model)
      assert.equal(new URL(url).origin, 'https://opencode.ai')
      assert.equal(init.headers.authorization, 'Bearer local-test')
      assert.equal(init.redirect, 'error')
      assert.equal(agent === 'codex' ? body.max_output_tokens : body.max_tokens, 32768)
      const usage = { prompt_tokens: 1000, completion_tokens: 250, prompt_tokens_details: { cached_tokens: 510 } }
      return Response.json({ choices: [{ message: { content: 'test' }, finish_reason: 'stop' }], usage })
    }
    const proxy = await longRelay({ apiKey: 'local-test', agent, send, ...limits24 })
    const call = async key => {
      const gemini = agent === 'gemini'
      const route = gemini ? new URL(proxy.baseURL).origin + '/v1beta/models/gemini-2.5-flash:generateContent'
        : proxy.baseURL + (agent === 'codex' ? '/responses' : '/chat/completions')
      const res = await fetch(route, {
        method: 'POST', headers: gemini ? { 'x-goog-api-key': key } : { authorization: 'Bearer ' + key },
        body: JSON.stringify(gemini ? { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } : { model })
      })
      await res.text()
      return res.status
    }
    let usage
    try {
      assert.equal(await call('wrong'), 403)
      assert.equal(count, 0)
      const codes = await Promise.all(Array.from({ length: 25 }, () => call(proxy.key)))
      assert.equal(codes.filter(code => code === 200).length, 24)
      assert.equal(codes.filter(code => code === 400).length, 1)
    } finally { usage = await proxy.close() }
    assert.equal(count, 24)
    assert.equal(usage.over, true)
    assert.equal(usage.cached, 24 * 510)
    checkMeter(agent, { ...usage, budget: null, status: 'budget', elapsedMs: 100, grade: 'unchanged' }, null, false, limits24)
  }
})
