import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-owners-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c85', 'c86']
const sources = ['method-owners.mjs', 'method_owners.py', 'offline-cli.mjs', 'agents.mjs',
  'tasks.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']

const fields = ['path', 'sha256', 'method', 'targets', 'visible', 'hints', 'known', 'ambiguous',
  'choices', 'exact', 'miss', 'range', 'short', 'content', 'searchBytes', 'errorBytes']

export function compare (a, b) {
  return [a, b].map(rows => {
    assert.equal(rows.length, 308)
    assert.equal(new Set(rows.map(r => r.path)).size, rows.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), fields)
      assert.match(r.path, /^[\w./-]+\.py$/)
      assert.ok(!r.path.includes('..') && !r.path.startsWith('/'))
      assert.match(r.sha256, /^[0-9a-f]{64}$/)
      assert.match(r.method, /^[A-Za-z_][A-Za-z_0-9]{0,63}$/)
      for (const key of fields.slice(0, 5)) assert.equal(r[key], a[i][key])
      for (const key of fields.slice(3)) {
        if (key === 'ambiguous') assert.equal(typeof r[key], 'boolean')
        else assert.ok(Number.isSafeInteger(r[key]) && r[key] >= 0)
      }
      assert.ok(r.targets >= 2 && r.targets <= 12)
      assert.ok(r.known <= r.targets && r.choices <= r.targets)
      assert.ok(r.known >= Math.max(r.visible, r.hints) && r.known <= r.visible + r.hints)
      assert.ok(!r.choices || r.ambiguous)
      assert.equal(r.exact + r.miss + r.range + r.short + r.content, r.targets)
      assert.ok(r.searchBytes > 0 && r.errorBytes > 0)
    }
    const sum = k => rows.reduce((n, r) => n + Number(r[k]), 0)
    assert.equal(sum('targets'), 1029)
    return Object.fromEntries(fields.slice(3).map(k => [k, sum(k)]))
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, '9cf9427bee9e2242e3877dd0f6b641c1853ca461f39d6503ce260a59c80bf0d9')
  assert.equal(manifest.url, 'https://www.python.org/ftp/python/3.13.1/Python-3.13.1.tar.xz')
  for (const map of [manifest.records, manifest.binaries]) assert.deepEqual(Object.keys(map), builds)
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
    '| 构建 | 搜索可辨所属类 | 歧义提示列出可用限定名 | 限定名逐行完全一致 | 末尾多出注释或空行 | 搜索回执字节 | 歧义提示字节 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...totals.map((t, i) => '| ' + builds[i].toUpperCase() + ' | ' +
      [t.known, t.choices, t.exact, t.range].map(n => n + '/1029').join(' | ') + ' | ' +
      t.searchBytes.toLocaleString('en-US') + ' | ' + t.errorBytes.toLocaleString('en-US') + ' |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
