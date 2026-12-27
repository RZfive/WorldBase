import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-bikes-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c87', 'c88']
const sources = ['bike-months.mjs',
  'bike_months.py',
  'formula_calc.py',
  'formula_cases.py',
  'public_cases.py',
  'offline-cli.mjs',
  'agents.mjs',
  'tasks.mjs',
  'relay.mjs',
  'project-tools.mjs',
  'python-project-tools.mjs']
const fields = ['month', 'source', 'operations', 'bytes', 'rows', 'values', 'total', 'formulas', 'checked']

export function compare (a, b) {
  return [a, b].map((rows, version) => {
    assert.equal(rows.length, 24)
    assert.equal(new Set(rows.map(r => r.source)).size, rows.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), fields)
      const date = new Date(Date.UTC(2011, i + 1, 0))
      assert.equal(r.month, date.toISOString().slice(0, 7))
      assert.match(r.source, /^[0-9a-f]{64}$/)
      for (const key of fields.slice(2)) assert.ok(Number.isSafeInteger(r[key]) && r[key] > 0)
      for (const key of ['source', 'rows', 'values', 'total', 'formulas', 'checked']) assert.equal(r[key], a[i][key])
      assert.equal(r.rows, date.getUTCDate())
      assert.equal(r.values, r.rows * 8)
      assert.equal(r.formulas, r.rows)
      assert.equal(r.checked, r.rows * 2)
      assert.equal(r.operations, version ? 2 : r.values + 1)
      assert.ok(r.bytes > r.values)
      if (version) assert.ok(r.bytes < a[i].bytes)
    }
    const sum = k => rows.reduce((n, r) => n + r[k], 0)
    assert.equal(sum('rows'), 731)
    assert.equal(sum('total'), 3292679)
    return Object.fromEntries(fields.slice(2).map(k => [k, sum(k)]))
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  assert.equal(manifest.model, null)
  assert.equal(manifest.protocol, 'UCI Bike Sharing day.csv, chronological monthly drafts. One ops request with 8N single writes or one rectangular write, then one identical SUM fill in the same request.')
  assert.equal(manifest.reference, 'H. Fanaee-T (2013), UCI Bike Sharing, CC BY 4.0, doi:10.24432/C5W894. openpyxl 3.1.5; sandboxed LibreOffice recalculates only allowlisted formulas rebuilt from validated cells.')
  assert.equal(manifest.archive, 'b70182d0d0508e9abbb79306ce5c0cec34869000f8220175ac83d11dbe845401')
  assert.equal(manifest.url, 'https://archive.ics.uci.edu/static/public/275/bike+sharing+dataset.zip')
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
    '| 构建 | 月报 | 数据格 | 新增公式 | 独立重算 | ops 条目 | ops JSON 字节 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...totals.map((t, i) => '| ' + builds[i].toUpperCase() + ' | 24/24 | ' +
      [t.values, t.formulas, t.checked, t.operations, t.bytes].map(n => n.toLocaleString('en-US')).join(' | ') + ' |')
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
