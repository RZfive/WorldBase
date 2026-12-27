import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { followups, keywordScore, runSearches, score } from './function-context.mjs'
import { audit, summarize, table } from './function-context-report.mjs'

test('the search comparison pairs every snapshot and reports both the first response and one batch', () => {
  const { rows, totals } = audit()
  const counts = totals.map(t => [t.targets, t.complete, t.shown, t.exact, t.bytes, t.batches, t.reads, t.after, t.readBytes])
  assert.deepEqual(counts, [
    [220, 45, 0, 0, 65428, 44, 168, 213, 163989],
    [220, 220, 220, 220, 184880, 0, 0, 220, 0],
    [281, 16, 0, 0, 113767, 41, 220, 236, 256168],
    [281, 263, 263, 263, 263269, 4, 18, 281, 58711]
  ])
  assert.equal(rows['c64-keywords'].reduce((n, r) => n + r.hits, 0), 429)
  const report = readFileSync(new URL('../../benchmarks/results/agent-search.md', import.meta.url), 'utf8')
  assert.ok(report.includes(table(totals)))
})

test('dropped targets, changed snapshots, hidden extra fields or impossible reading totals fail the audit', () => {
  const { rows } = audit()
  const name = 'c64-keywords'
  const current = rows[name]
  assert.throws(() => summarize({ ...rows, [name]: current.slice(1) }))
  for (const patch of [{ path: '../private.py' }, { after: 90 }, { complete: -1 }, { reads: 13 },
    { input: 'f'.repeat(64) }, { available: 0 }, { unknown: 1 }, { readBytes: -1 }]) {
    const altered = [{ ...current[0], ...patch }, ...current.slice(1)]
    assert.throws(() => summarize({ ...rows, [name]: altered }))
  }
})

test('the follow-up planner uses only visible fields, merges covered lines, and limits reads', () => {
  const match = (line, start) => ({ file: 'source.py', line, content: 'L' + line, context_before: [], context_after: [],
    read_definition: { start_line: start, max_lines: 3 } })
  const receipt = { truncated: false, matches: [match(1, 1), match(2, 1), match(3, 1), match(4, 4), match(5, 4)] }
  assert.deepEqual(followups(JSON.stringify(receipt)), [
    ['read_workspace_file', { file_path: 'source.py', start_line: 4, max_lines: 3 }]
  ])
  const many = Array.from({ length: 24 }, (_, i) => match(1 + i * 4, 1 + i * 4))
  assert.equal(followups(JSON.stringify({ matches: many })).length, 12)
})

test('score actual numbered content and reject missing or damaged lines even with a range claim', () => {
  const source = 'def f():\n    assert True\n    return 1'
  const file = 'source.py'
  const span = { file, start_line: 1, end_line: 3, matched_line: 2 }
  const row = { file, line: 2, context_before: ['def f():'], content: '    assert True', context_after: ['    return 1'] }
  const raw = change => JSON.stringify({ truncated: false, expanded_functions: [span], matches: [{ ...row, ...change }] })
  assert.equal(keywordScore(raw({}), source, [[1, 3]]).exact, 1)
  assert.throws(() => keywordScore(raw({ context_after: [] }), source, [[1, 3]]))
  assert.throws(() => score(raw({ content: 'assert True' }), source, [{ start: 1, line: 2, end: 3 }]))
})

const fixture = join(data, 'maintenance', 'django__django-10554.tgz')
test('complete function context and a follow-up batch through the CLI on the first two source files', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN || !existsSync(fixture)
}, async () => {
  const { rows } = audit()
  for (const expand of [false, true]) {
    for (const keywords of [true, false]) {
      const id = (expand ? 'c64-' : 'c63-') + (keywords ? 'keywords' : 'names')
      const actual = await runSearches({ sample: true, expand, keywords })
      assert.deepEqual(actual, rows[id].slice(0, 2))
    }
  }
})
