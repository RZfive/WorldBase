import assert from 'node:assert/strict'
import test from 'node:test'
import { allowance } from './go-usage.mjs'

const meter = { percent: 40, status: 'ok', resetsAt: '2026-11-21T03:00:00Z' }
const account = { rolling: meter, weekly: meter, monthly: meter }
const mock = (data = {}) => async () => Response.json({ usage: { ...account, ...data }, unrelated: 'sensitive' })

test('quota preflight uses one read-only Go API request and exposes only three meters', async () => {
  let calls = 0
  const report = await allowance('sentinel', async (url, opts) => {
    calls++
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage')
    assert.equal(opts.method, 'GET')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers.authorization, 'Bearer sentinel')
    assert.ok(opts.signal && !opts.body)
    return mock()()
  })
  assert.equal(calls, 1)
  assert.deepEqual(report.meters.map(m => m.window), ['rolling', 'weekly', 'monthly'])
  assert.equal(report.available, true)
  assert.equal(report.checkAfter, null)
  assert.doesNotMatch(JSON.stringify(report), /sensitive|sentinel/)
})

test('block on exhausted windows and report the latest reset in UTC', async () => {
  const closed = { ...meter, percent: 100, status: 'rate-limited' }
  const report = await allowance('test', mock({ rolling: closed, weekly: { ...closed, resetsAt: '2026-11-23T08:00:00+08:00' } }))
  assert.equal(report.available, false)
  assert.equal(report.checkAfter, '2026-11-23T00:00:00.000Z')
  assert.equal((await allowance('test', mock({ weekly: { ...meter, percent: 100 } }))).available, true)
})

test('malformed responses and transport failures fail closed without passing through sensitive values', async () => {
  let requests = 0
  const unreachable = async () => { requests++; throw new Error('sensitive') }
  await assert.rejects(allowance('', unreachable), /Missing Go credential/)
  assert.equal(requests, 0)
  await assert.rejects(allowance('test', unreachable), { message: 'Go usage request failed' })
  await assert.rejects(allowance('test', async () => new Response('sensitive', { status: 401 })), { message: 'Go usage HTTP 401' })
  for (const bad of [null, { ...meter, percent: -1 }, { ...meter, percent: 101 },
    { ...meter, status: 'sensitive' }, { ...meter, resetsAt: 'sensitive' }, { ...meter, percent: '80' }]) {
    await assert.rejects(allowance('test', mock({ monthly: bad })), { message: 'Invalid Go usage data' })
  }
})
