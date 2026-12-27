import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-long-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c81', 'c82']
const sources = ['compiled-finish.mjs', 'compiled-cli.mjs', 'go-check.mjs', 'rust-check.mjs',
  'tasks.mjs', 'agents.mjs', 'relay.mjs']

export function compare (a, b) {
  const spec = ['go', 'rust'].flatMap(lang => ['first', 'middle', 'last', 'none'].map(m => [lang, m]))
  return [a, b].map(rows => {
    assert.equal(rows.length, spec.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), ['lang', 'mode', 'passed', 'test', 'done', 'calls', 'seen', 'shortened', 'bounded'])
      assert.deepEqual([r.lang, r.mode], spec[i])
      for (const k of ['passed', 'test', 'done', 'seen', 'shortened', 'bounded']) assert.equal(typeof r[k], 'boolean')
      assert.equal(r.calls, r.done ? 3 : 4)
      assert.equal(r.test, r.mode !== 'none')
      assert.equal(r.passed, r.test)
      assert.ok(!r.done || r.passed)
      assert.ok(!r.seen || r.test)
      assert.ok(r.shortened && r.bounded)
    }
    const count = filter => rows.filter(filter).length
    return {
      passed: count(r => r.test), visible: count(r => r.seen), done: count(r => r.done),
      refused: count(r => !r.test && !r.done), bounded: count(r => r.bounded),
    }
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  assert.equal(manifest.model, null)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const s of sources) assert.equal(sha(readFileSync(new URL(s, import.meta.url))), manifest.sources[s], s)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], release[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, totals: compare(...rows) }
}

export function table (totals) {
  return [
    '| 构建 | 工具判断有测试通过 | 摘要可见通过记录 | 允许交付 | 无测试通过时拒绝交付 | 测试标准输出不超过 4 KiB |',
    '|---|---:|---:|---:|---:|---:|',
    ...totals.map((t, i) => '| ' + builds[i].toUpperCase() + ' | ' + t.passed + '/6 | ' + t.visible +
      '/6 | ' + t.done + '/6 | ' + t.refused + '/2 | ' + t.bounded + '/8 |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
