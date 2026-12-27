import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const read = file => readFileSync(new URL(file, import.meta.url))
const hash = input => createHash('sha256').update(input).digest('hex')
const base = '../../docs/evals/agent-search-2026-12-26/'
const builds = ['c63', 'c64']
const modes = ['names', 'keywords']
const archives = JSON.parse(read('function-sources.json'))
const keys = modes.flatMap(mode => builds.map(id => id + '-' + mode))
const counts = ['targets', 'complete', 'shown', 'exact', 'bytes', 'reads', 'readBytes', 'after']

export function signatures () {
  const history = JSON.parse(read(base + '../agent-reliability-2026-12-26/manifest.json'))
  const sources = ['function-context.mjs', 'function_context_cases.py', 'function-sources.json',
    'offline-cli.mjs', 'agents.mjs', 'relay.mjs']
  return {
    mode: 'scripted, no model', cli: Object.fromEntries(builds.map(id => [id, history.binaries[id.toUpperCase()]])),
    sources: Object.fromEntries(sources.map(file => [file, hash(read(file))])),
    records: Object.fromEntries(keys.map(id => [id, hash(read(base + id + '.jsonl'))]))
  }
}

export function summarize (rows) {
  assert.deepEqual(Object.keys(rows), keys)
  assert.equal(Object.keys(archives).length, 22)
  const inputs = rows[keys[0]].map(r => [r.key, r.path, r.input])
  assert.deepEqual(inputs.map(([key]) => key), Object.keys(archives).flatMap(k => [k, k]))
  assert.equal(new Set(inputs.map(([key, path]) => archives[key].repo + '/' + path)).size, 44)
  for (const [key, path, sha] of inputs) {
    assert.match(path, /^(?:src\/(?:flask|_pytest)|django)\/(?:\w+\/)*\w+\.py$/)
    assert.match(sha, /^[0-9a-f]{64}$/)
    const { repo, base, archive } = archives[key]
    assert.ok(['pallets/flask', 'django/django', 'pytest-dev/pytest'].includes(repo))
    assert.match(base, /^[a-f0-9]{40}$/)
    assert.match(archive, /^[a-f0-9]{64}$/)
  }
  return keys.map(k => {
    const list = rows[k]
    const names = k.endsWith('-names')
    const fields = names ? ['located'] : ['available', 'hits']
    assert.deepEqual(list.map(r => [r.key, r.path, r.input]), inputs)
    const previous = rows[k.replace('c64', 'c63')]
    const totals = { targets: 0, complete: 0, after: 0, shown: 0, exact: 0, bytes: 0, reads: 0, readBytes: 0, batches: 0 }
    for (const [i, r] of list.entries()) {
      assert.deepEqual(Object.keys(r).sort(), ['key', 'path', 'input', ...counts, ...fields].sort())
      for (const field of [...counts, ...fields]) assert.ok(Number.isSafeInteger(r[field]) && r[field] >= 0)
      for (const field of ['targets', ...fields]) assert.equal(r[field], previous[i][field])
      if (names) assert.ok(r.targets === 5 && r.located === 5)
      else assert.ok(r.hits === Math.min(50, r.available) && r.targets <= r.hits)
      assert.ok(r.complete <= r.after && r.after <= r.targets && r.shown >= r.exact && r.exact <= r.complete)
      assert.ok(r.reads <= 12 && r.bytes > 0 && (r.reads === 0) === (r.readBytes === 0))
      if (!r.reads) assert.equal(r.complete, r.after)
      if (k.startsWith('c63')) assert.equal(r.shown, 0)
      for (const field of counts) totals[field] += r[field]
      if (r.reads) totals.batches++
    }
    return totals
  })
}

export function table (totals) {
  const fmt = n => n.toLocaleString('en-US')
  return totals.map((t, i) => '| ' + [i < 2 ? '声明名' : '异常与断言', i % 2 === 0 ? 'C63 默认' : 'C64 展开',
    t.complete + '/' + t.targets, fmt(t.bytes), t.batches, t.reads, t.after + '/' + t.targets,
    fmt(t.bytes + t.readBytes)].join(' | ') + ' |').join('\n')
}

export function audit () {
  assert.deepEqual(JSON.parse(read(base + 'manifest.json')), signatures())
  const rows = Object.fromEntries(keys.map(k => [k, read(base + k + '.jsonl').toString().trim().split('\n').map(JSON.parse)]))
  return { rows, totals: summarize(rows) }
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
