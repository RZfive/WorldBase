import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { clients, fileTools, start } from './additional.mjs'
import { audit, combined, config, folder, table, verify } from './additional-report.mjs'
import { plan, progress } from './run-additional.mjs'
import { model } from './relay.mjs'
import { schedule, settings } from './unseen.mjs'

function clean ({ agent, task }) {
  const isBook = task.startsWith('book-')
  const step = { http: 200, input: 100, cached: 20, output: 8,
    protocol: agent === 'codex' ? 'responses' : agent === 'gemini' ? 'gemini-to-chat' : 'chat' }
  return {
    agent, task, domain: isBook ? 'office' : 'coding', model, budget: settings.budget, maxOutput: settings.maxOutput,
    status: 'ok', grade: 'pass', ...(isBook ? { files: ['pass', 'pass', 'pass'] } : {}),
    elapsedMs: 1000, over: false, requests: 1, input: 100, cached: 20, output: 8, steps: [step]
  }
}

test('supplement preserves every original attempt, rotates each extra client and accounts for the disputed item', () => {
  const first = schedule().map(clean)
  const extra = plan().map(clean)
  assert.equal(new Set(plan().map(e => e.task + '/' + e.agent)).size, 48)
  for (const name of clients) assert.equal(extra.filter(r => r.agent === name).length, 12)
  const missed = extra.find(r => r.task === 'js-rest-api')
  missed.grade = 'tests'
  missed.status = 'timeout'
  missed.elapsedMs = settings.timeoutMs
  assert.equal(progress(extra.slice(0, 13)), 13)
  assert.equal(progress(extra), 48)
  assert.throws(() => progress(extra.slice(1)))
  assert.throws(() => verify(extra.slice(0, 47)))
  const all = combined(first, extra)
  const lost = all.find(a => a.agent === missed.agent)
  assert.equal(all.length, 13)
  assert.equal(lost.count, 11)
  assert.equal(lost.reduced, 11)
  assert.equal(lost.tokens, 1296)
  assert.equal(first.length, 108)
  assert.equal(first[0].agent, 'worldbase')
  extra[0].cached = 99
  assert.throws(() => verify(extra))
  extra[0].cached = 20
  extra.find(r => r.domain === 'office').files[2] = 'value'
  assert.throws(() => verify(extra))
})

test('only file and completion functions are exposed to the extra tool clients', async () => {
  const tools = ['view', 'write', 'read_files', 'editor', 'submit_and_exit', 'run_commands', 'shell', 'bash', 'fetch']
    .map(name => ({ type: 'function', function: { name } }))
  const send = (_, init) => JSON.parse(init.body)
  const body = JSON.stringify({ model, tools, messages: [{ role: 'user', content: 'short' }], max_tokens: 16384 })
  for (const [agent, expected] of Object.entries({
    cline: ['read_files', 'editor', 'submit_and_exit'], crush: ['view', 'write'], goose: ['write', 'shell']
  })) {
    const result = await fileTools(agent, send)('mock', { body })
    assert.deepEqual(result.tools.map(t => t.function.name), expected)
    assert.equal(result.model, model)
    assert.equal(result.max_tokens, 16384)
    assert.deepEqual(result.messages, JSON.parse(body).messages)
  }
  assert.throws(() => fileTools('aider', send)('mock', { body }))
  assert.throws(() => fileTools('worldbase'))
  assert.throws(() => start('cline', { home: '/Users/sample' }))
  assert.throws(() => start('cline', { home: '/private/tmp/wb-matrix-fake/home',
    workspace: '/private/tmp/wb-matrix-fake/work', port: 4422, baseURL: 'https://wrong.local/v1' }))
})

test('recorded supplemental cohort is bound to the same no-feedback protocol', () => {
  assert.equal(config().original.settings.attempts, 1)
  if (existsSync(folder + 'manifest.json')) {
    assert.deepEqual(JSON.parse(readFileSync(folder + 'manifest.json')).config, config())
  }
  if (existsSync(folder + 'first.jsonl')) {
    const rows = audit()
    assert.ok(readFileSync('benchmarks/datasets/agent-additional.md', 'utf8').includes(table(rows)))
  }
})

test('the published additional counts and per-client outcomes reproduce from complete records', async () => {
  const { audit, table } = await import('./additional-report.mjs')
  const { readFileSync } = await import('node:fs')
  const rows = audit()
  const text = readFileSync(new URL('../../benchmarks/datasets/agent-additional.md', import.meta.url), 'utf8')
  assert.equal(rows.length, 48)
  assert.ok(text.includes(table(rows)))
  assert.equal(table(rows).split('\n').length, 13)
})
