import assert from 'node:assert/strict'
import test from 'node:test'
import { bundleConfig, bundleTable, verifyBundles } from './bundle-report.mjs'
import { bundleFiles, bundles, bundleTools } from './office-bundles.mjs'
import { runBundle } from './run-bundles.mjs'
import { model } from './relay.mjs'

function example () {
  return bundles.flatMap(t => bundleTools.map(nativeTool => ({
    agent: 'worldbase', model, domain: 'office', nativeTool, task: t.id,
    elapsedMs: 300, budget: 180000, maxOutput: 16384,
    requests: 1, input: 150, cached: 90, output: 50, over: false,
    steps: [{ protocol: 'chat', http: 200, input: 150, cached: 90, output: 50, slideCountDeclared: true }],
    status: 'ok', grade: 'pass', products: ['pass', 'pass', 'pass']
  })))
}

test('one native session per tool and task, three independently graded files', () => {
  const config = bundleConfig()
  assert.equal(config.attempts, 1)
  assert.deepEqual(config.files, ['detail.xlsx', 'note.docx', 'review.pptx'])
  for (const task of bundles) assert.ok(bundleFiles.every(file => task.prompt.includes(file)))
  const rows = example()
  assert.ok(bundleTable(rows).includes('| All | 8/8 | 8/8 | 8/8 | 8/8 | 8 | 1,600 | 60.00% |'))
  rows[0].products[1] = 'value'
  assert.throws(() => verifyBundles(rows))
  rows[0].grade = 'value'
  rows[1].status = 'timeout'
  rows[1].elapsedMs = 360000
  assert.ok(bundleTable(rows).includes('| All | 8/8 | 7/8 | 8/8 | 6/8 | 8 | 1,600 | 60.00% |'))
  assert.throws(() => verifyBundles(rows.slice(1)))
  assert.throws(() => verifyBundles([rows[0], ...rows.slice(0, -1)]))
  for (const replacement of [{ input: 1 }, { prompt: 'private' }, { feedback: 'metadata' }, { model: 'different' },
    { nativeTool: 'other' }, { products: [] }, { products: ['layout', 'pass', 'pass'], grade: 'layout' },
    { steps: [{ ...rows[0].steps[0], content: 'unexpected' }] }]) {
    assert.throws(() => verifyBundles([{ ...rows[0], ...replacement }, ...rows.slice(1)]))
  }
})

test('a service interruption preserves the failed job and leaves unknown costs blank', () => {
  const rows = example()
  Object.assign(rows[0], { status: 'error', failure: 'transport', input: null, output: null, cached: null,
    steps: [{ protocol: 'chat' }], grade: 'missing', products: ['missing', 'missing', 'missing'] })
  assert.ok(bundleTable(rows).includes('| All | 7/8 | 7/8 | 7/8 | 7/8 | 8 | — | — |'))
})

test('the offline native runner records missing files even when a model claims completion', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN
}, async () => {
  const requests = []
  const row = await runBundle(bundles[0], 'doc_write', {
    apiKey: 'offline',
    send: async (_, options) => {
      requests.push(JSON.parse(options.body))
      const frames = [{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 150, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 90 } } }]
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
    }
  })
  assert.equal(row.grade, 'missing')
  assert.deepEqual(row.products, ['missing', 'missing', 'missing'])
  assert.ok(requests.length > 0 && requests.every(req => req.max_tokens === 16384))
  assert.equal(row.input, requests.length * 150)
  const rows = example()
  rows[0] = JSON.parse(JSON.stringify(row))
  verifyBundles(rows)
})
