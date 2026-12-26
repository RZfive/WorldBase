// Frozen cohort. Keep later experiments separate so adding a CLI or a dataset
// to the runner cannot silently change the denominator of an existing table.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { summarize } from './summary.mjs'

const versions = {
  worldbase: '**WorldBase**', pi: 'Pi 0.74.2', opencode: 'OpenCode 1.19.3',
  zcode: 'ZCode CLI 0.18.0', codex: 'Codex CLI 0.175.0', gemini: 'Gemini CLI 0.74.1',
  kilo: 'Kilo Code 7.11.3', qwen: 'Qwen Code 0.31.1', kimi: 'Kimi Code 2.11.0',
  baseline: 'WorldBase `3d218437`'
}
const coding = ['launcher', 'routes', 'he-114', 'he-119', 'he-145', 'he-156',
  'mbpp-11', 'mbpp-12', 'mbpp-14', 'mbpp-16', 'mbpp-17', 'mbpp-18']
const office = ['ledger', 'handoff', ...[44389, 47484, 48357, 54242].flatMap(n =>
  [1, 2, 3].map(i => 'sheet-' + n + '-' + i + (n === 48357 && i === 3 ? '-aligned' : '')))]
export const file = 'docs/evals/agent-matrix-26-2026-12-26.jsonl'

export function publishedRows () {
  return readFileSync(new URL('../../' + file, import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line))
}

export function tableRows (rows) {
  const results = summarize(rows)
  assert.deepEqual(results.issues, [])
  assert.deepEqual(results.models, ['deepseek-v4.1-flash'])
  assert.deepEqual(results.budgets, [60000])
  assert.deepEqual(results.maxOutputs, [8192])
  assert.equal(rows.length, Object.keys(versions).length * (coding.length + office.length))
  for (const row of rows) {
    assert.ok(Object.hasOwn(versions, row.agent))
    assert.equal(row.repeat, 1)
    assert.ok((row.domain === 'coding' ? coding : office).includes(row.task))
    const protocol = row.agent === 'gemini' ? 'gemini-to-chat' : row.agent === 'codex' ? 'responses' : 'chat'
    assert.ok(row.steps.every(step => step.protocol === protocol))
  }
  return Object.entries(versions).map(([id, name]) => {
    const lookup = domain => results.results.find(r => r.agent === id && r.domain === domain)
    const score = group => group.passed + '/' + group.samples
    const all = lookup('all')
    return '| ' + [name, score(lookup('coding')), score(lookup('office')), score(all),
      all.tokens.toLocaleString('en-US'), (all.cacheHitRate * 100).toFixed(2) + '%',
      all.uncachedInput.toLocaleString('en-US')].join(' | ') + ' |'
  }).join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(tableRows(publishedRows()))
