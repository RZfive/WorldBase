import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { audit as windows } from './office-windows-report.mjs'

const dir = new URL('../../docs/evals/agent-versions-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c80', 'c81']
const sources = ['office-versions.mjs', 'office_versions.py', 'office-windows.mjs', 'office_windows.py',
  'office_paragraphs.py', 'offline-cli.mjs', 'tasks.mjs', 'agents.mjs', 'relay.mjs',
  'project-tools.mjs', 'python-project-tools.mjs']

export function compare (a, b) {
  const spec = windows().rows[1].filter(r => r.lengths.length > 1)
  assert.equal(spec.length, 8)
  return [a, b].map(rows => {
    assert.equal(rows.length, spec.length)
    for (const [i, row] of rows.entries()) {
      const ref = spec[i]
      assert.deepEqual(Object.keys(row), ['name', 'kind', 'source', 'paragraphs', 'pages', 'stable', 'blocked', 'resumed'])
      assert.deepEqual([row.name, row.kind, row.source, row.paragraphs],
        [ref.name, ref.name.split('.')[1], ref.source, ref.paragraphs])
      assert.ok(Number.isSafeInteger(row.pages) && row.pages > 1 && row.pages <= 12)
      assert.equal(typeof row.stable, 'boolean')
      for (const key of ['blocked', 'resumed']) {
        assert.ok(Array.isArray(row[key]) && row[key].length === 2)
        assert.ok(row[key].every(x => typeof x === 'boolean'))
      }
    }
    const count = key => rows.flatMap(r => r[key]).filter(Boolean).length
    return { files: rows.length, paragraphs: rows.reduce((n, r) => n + r.paragraphs, 0),
      pages: rows.reduce((n, r) => n + r.pages, 0), stable: count('stable'),
      blocked: count('blocked'), resumed: count('resumed') }
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  assert.equal(manifest.model, null)
  assert.equal(manifest.fixtures, sha(read('../agent-windows-2026-12-26/c77.jsonl')))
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
    '| 构建 | 仅重新打包仍能读全 | 全文读取次数 | 检出首段或末段变化 | 重新读取新版正确 |',
    '|---|---:|---:|---:|---:|',
    ...totals.map((t, i) => '| ' + builds[i].toUpperCase() + ' | ' + t.stable + '/8 | ' + t.pages +
      ' | ' + t.blocked + '/16 | ' + t.resumed + '/16 |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
