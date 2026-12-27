import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { checks, scenarios } from './draft-recovery.mjs'
import { observeTools } from './go-draft-diagnostics.mjs'
import { good } from './run-go-1214.mjs'
import { go } from './go-1214.mjs'

const dir = new URL('../../docs/evals/agent-draft-recovery-2026-12-27/', import.meta.url)
const data = JSON.parse(readFileSync(new URL('results.json', dir)))
const hash = x => createHash('sha256').update(x).digest('hex')
test('office recovery distinguishes target, operation and control cases without counting a scripted edit as an LLM submission', () => {
  const release = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', dir)))
  assert.equal(data.model, null)
  assert.equal(Object.keys(data.sources).length, 9)
  for (const [file, digest] of Object.entries(data.sources)) {
    assert.match(file, /^[a-z0-9._-]+$/)
    assert.equal(hash(readFileSync(new URL(file, import.meta.url))), digest)
  }
  for (const name of ['c93', 'c94']) {
    assert.equal(data.binaries[name], release.binaries[name.toUpperCase()])
    assert.equal(data.records[name].length, 7)
    for (const [i, row] of data.records[name].entries()) {
      const advice = name === 'c93' || i >= 5 ? 'none' : i < 3 ? 'target' : 'ops'
      assert.deepEqual(row, { id: '52233', scenario: scenarios[i], advice,
        staged: true, intact: true, cleared: true, grade: 'pass', scores: [4, 4, 4, 4] })
    }
  }
})

test('diagnostics retain only event classes and stay separate from primary observations', () => {
  const body = readFileSync(new URL('c92-diagnostic.jsonl', dir), 'utf8')
  assert.equal(hash(body), data.diagnostic)
  const records = body.trim().split('\n').map(JSON.parse)
  assert.deepEqual(records.map(r => r.row.task), ['40510', '52233', '40510'])
  for (const { row, events } of records) {
    assert.equal(row.build, 'c92')
    assert.equal(row.revision.canonical, go.canonical)
    assert.ok(good('xlsx', row))
    assert.equal(events.length, row.requests)
    assert.equal(row.grade, 'pass')
    assert.equal(row.status, 'ok')
    assert.ok(events.flat().some(e => e.tool === 'doc_draft' && e.outcome === 'ok'))
    for (const item of events.flat()) {
      assert.ok(Object.keys(item).every(k => ['tool', 'target', 'operations', 'hasKind', 'outcome', 'invalid'].includes(k)))
    }
  }
  const events = observeTools([
    { role: 'assistant', tool_calls: [
      { id: 'X', function: { name: 'PRIVATE', arguments: 'PRIVATE' } },
      { id: 'Y', function: { name: 'doc_draft', arguments: JSON.stringify({ kind: 'xlsx',
        file_path: 'PRIVATE', ops: [{ op: 'PRIVATE' }] }) } }
    ] },
    { role: 'tool', tool_call_id: 'X', content: 'PRIVATE' },
    { role: 'tool', tool_call_id: 'Y', content: 'draftConflict PRIVATE' }
  ])
  assert.deepEqual(events, [{ tool: 'other', outcome: 'other' }, {
    tool: 'doc_draft', target: 'file', operations: ['other'], hasKind: true, outcome: 'revision'
  }])
})

test('the running CLI receives targeted guidance once and scores the corrected real workbook', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || process.env.WORLDBASE_BENCH_CALC !== '1',
  timeout: 150000
}, async () => {
  const subset = ['bad-id', 'bad-range', 'valid']
  assert.deepEqual(await checks(subset), data.records.c94.filter(r => subset.includes(r.scenario)))
})
