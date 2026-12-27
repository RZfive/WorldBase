import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-celltext-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c84', 'c85']
const sources = ['worksheet-text.mjs', 'worksheet_text.py', 'offline-cli.mjs', 'agents.mjs',
  'tasks.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']

const spec = [
  ['ordinary', 10, 0],
  ['ordinary-formula', 8, 10],
  ['ascii', 32767, 0],
  ['chinese', 32000, 0],
  ['escapes', 30100, 0],
  ['unicode', 24000, 0],
  ['rich', 28000, 0],
  ['shared', 32000, 0],
  ['cached', 32000, 15],
  ['combined', 6912, 7019],
]

export function compare (a, b) {
  return [a, b].map(rows => {
    assert.equal(rows.length, spec.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), ['name', 'source', 'chars', 'formula', 'pages', 'exact', 'protected'])
      assert.deepEqual([r.name, r.chars, r.formula], spec[i])
      assert.match(r.source, /^[a-f0-9]{64}$/)
      assert.equal(r.source, a[i].source)
      assert.ok(Number.isSafeInteger(r.pages) && r.pages >= 0 && r.pages < 20)
      assert.equal(r.exact, r.pages > 0)
      assert.equal(r.protected, r.pages > 1)
      if (i < 2) assert.equal(r.pages, 1)
      else assert.notEqual(r.pages, 1)
    }
    return {
      controls: rows.slice(0, 2).filter(r => r.exact).length,
      long: rows.slice(2).filter(r => r.exact).length,
      pages: rows.reduce((n, r) => n + r.pages, 0),
      chars: rows.filter(r => r.exact).reduce((n, r) => n + r.chars, 0),
      formulas: rows.filter(r => r.exact).reduce((n, r) => n + r.formula, 0),
      blocked: rows.filter(r => r.protected).length,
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
    '| 构建 | 普通单元格 | 长单元格完整读取 | 有效页数 | 值的字符数 | 公式的字符数 | 阻止跨版本拼接 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...totals.map((t, i) => '| ' + builds[i].toUpperCase() + ' | ' + t.controls + '/2 | ' + t.long +
      '/8 | ' + t.pages + ' | ' + t.chars.toLocaleString('en-US') + ' | ' +
      t.formulas.toLocaleString('en-US') + ' | ' + (t.long ? t.blocked + '/' + t.long : '无续页') + ' |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
