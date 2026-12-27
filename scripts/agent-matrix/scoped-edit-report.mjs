import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-scoped-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c86', 'c87']
const sources = ['scoped-edit.mjs', 'scoped_check.py', 'method-owners.mjs', 'method_owners.py', 'offline-cli.mjs', 'agents.mjs',
  'tasks.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']

const fields = ['path', 'sha256', 'symbol', 'line', 'output', 'large', 'mode', 'rejected', 'exact']
const samples = ['c86', 'c87-lines', 'c87']
const labels = ['C86 按行', 'C87 按行', 'C87 按限定名']

export function compare (a, b, c, owners) {
  assert.equal(owners.length, 308)
  return [a, b, c].map((rows, j) => {
    assert.equal(rows.length, 308)
    assert.equal(new Set(rows.map(r => r.path)).size, rows.length)
    for (const [i, r] of rows.entries()) {
      const source = owners[i]
      assert.deepEqual(Object.keys(r), fields)
      assert.deepEqual([r.path, r.sha256], [source.path, source.sha256])
      assert.match(r.output, /^[0-9a-f]{64}$/)
      assert.notEqual(r.output, r.sha256)
      assert.match(r.symbol, /^[A-Za-z_][A-Za-z_0-9]*\.[A-Za-z_][A-Za-z_0-9]*$/)
      assert.equal(r.symbol.split('.')[1], source.method)
      assert.ok(Number.isSafeInteger(r.line) && r.line > 0)
      assert.equal(typeof r.large, 'boolean')
      assert.equal(r.exact, true)
      for (const k of fields.slice(0, 6)) assert.equal(r[k], a[i][k])
      assert.equal(r.mode, j === 2 ? 'symbol' : 'lines')
      assert.equal(r.rejected, j === 2 ? 0 : 2)
    }
    return { exact: rows.filter(r => r.exact).length, controls: rows.filter(r => r.rejected === 2).length,
      large: rows.filter(r => r.large).length }
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  const owner = JSON.parse(read('../agent-owners-2026-12-26/manifest.json'))
  const input = read('../agent-owners-2026-12-26/c86.jsonl')
  assert.equal(sha(input), owner.records.c86)
  const owners = input.toString().trim().split('\n').map(s => JSON.parse(s))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, owner.archive)
  assert.equal(manifest.url, owner.url)
  assert.deepEqual(Object.keys(manifest.records).sort(), [...samples].sort())
  assert.deepEqual(Object.keys(manifest.binaries), builds)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const s of sources) assert.equal(sha(readFileSync(new URL(s, import.meta.url))), manifest.sources[s], s)
  for (const b of builds) assert.equal(manifest.binaries[b], release[b.toUpperCase()])
  const rows = samples.map(b => {
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, owners, totals: compare(...rows, owners) }
}

export function table (totals) {
  return [
    '| 路径 | 正确拒绝重复文本 | 正确拒绝过期行号 | 最终整份文件逐字节一致 | 其中超过 64 KiB |',
    '|---|---:|---:|---:|---:|',
    ...totals.map((t, i) => {
      const control = t.controls ? t.controls + '/308' : '未请求'
      return '| ' + labels[i] + ' | ' + control + ' | ' + control + ' | ' + t.exact + '/308 | ' + t.large + ' |'
    }),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
