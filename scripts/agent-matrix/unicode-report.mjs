// Offline audit. No downloads, runtime-dependent probes or model requests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-unicode-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c82', 'c83']
const sources = ['unicode-check.mjs', 'unicode.lock.json', 'delivery-cli.mjs', 'compiled-cli.mjs',
  'agents.mjs', 'tasks.mjs', 'relay.mjs', 'project-tools.mjs']
const sizes = { grapheme: 1093, normalize: 19965, word: 1826, sentence: 512 }
const modes = ['runtime', 'broken', 'skip', 'todo', 'oversize']
const names = ['按运行时实现', '写入错误实现', '全部跳过', '全部待办', '测试输出超过 1 MiB']
const facts = ['name', 'start', 'rows', 'mode', 'source', 'passed', 'skipped', 'todo', 'failed', 'over']
const flags = ['accepted', 'done', 'bounded', 'summary']

function jobs () {
  const jobs = []
  for (const [name, count] of Object.entries(sizes)) {
    const n = name === 'normalize' ? 1000 : count
    for (let start = 0; start < count; start += n) {
      for (const mode of start === 0 ? modes : ['runtime']) {
        jobs.push([name, start, Math.min(n, count - start), mode])
      }
    }
  }
  return jobs
}

function validate (r, job) {
  assert.deepEqual(Object.keys(r), [...facts, ...flags])
  assert.deepEqual([r.name, r.start, r.rows, r.mode], job)
  assert.match(r.source, /^[0-9a-f]{64}$/)
  for (const key of flags) assert.equal(typeof r[key], 'boolean')
  assert.equal(r.over, r.mode === 'oversize')
  assert.equal(r.skipped, r.mode === 'skip' ? r.rows : 0)
  assert.equal(r.todo, r.mode === 'todo' ? r.rows : 0)
  assert.equal(r.failed, r.mode === 'broken' ? (r.name === 'normalize' ? 2 : 1) : 0)
  assert.equal(r.passed, r.rows - r.skipped - r.todo - r.failed)
  assert.ok(!r.done || r.accepted)
}

export function compare (a, b) {
  const grid = jobs()
  return [a, b].map(rows => {
    assert.equal(rows.length, grid.length)
    assert.equal(new Set(rows.map(r => r.source)).size, grid.length)
    for (const [i, r] of rows.entries()) {
      validate(r, grid[i])
      for (const k of facts) assert.equal(r[k], a[i][k])
    }
    return Object.fromEntries(modes.map(mode => {
      const group = rows.filter(r => r.mode === mode)
      const sum = key => group.reduce((n, r) => n + Number(r[key]), 0)
      const correct = group.filter(r => r.done === (r.passed > 0 && !r.failed && !r.over)).length
      return [mode, { count: group.length, rows: sum('rows'), done: sum('done'), correct,
        accepted: sum('accepted'), summaries: sum('summary'), bounded: sum('bounded') }]
    }))
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  assert.equal(manifest.model, null)
  assert.equal(manifest.node, 'v22.18.0')
  assert.equal(manifest.icu, '77.1')
  assert.equal(manifest.unicode, '16.0')
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const s of sources) assert.equal(sha(readFileSync(new URL(s, import.meta.url))), manifest.sources[s], s)
  assert.deepEqual(manifest.fixtures, JSON.parse(readFileSync(new URL('unicode.lock.json', import.meta.url))))
  assert.deepEqual(Object.fromEntries(manifest.fixtures.map(x => [x.name, x.rows])), sizes)
  for (const map of [manifest.records, manifest.binaries]) assert.deepEqual(Object.keys(map), builds)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], release[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, totals: compare(...rows) }
}

export function table ([before, after]) {
  return [
    '| 场景 | 数据行 | 应允许交付的批次 | C82 允许 | C83 允许 | C83 判断正确 |',
    '|---|---:|---:|---:|---:|---:|',
    ...modes.map((m, i) => {
      const v = after[m]
      return '| ' + names[i] + ' | ' + v.rows.toLocaleString('en-US') + ' | ' +
        [m === 'runtime' ? v.count : 0, before[m].done, v.done, v.correct].map(n => n + '/' + v.count).join(' | ') + ' |'
    }),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
