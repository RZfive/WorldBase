// Model-visible paragraph items. A persisted response pointer can still be
// useful via another tool, but does not count as a structured doc_parse page.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-windows-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c76', 'c77']
const sources = ['office-windows.mjs', 'office_windows.py', 'office_paragraphs.py', 'offline-cli.mjs',
  'tasks.mjs', 'agents.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']
const cases = [['small', 6, 2, 0, 3], ['middle', 280, 151, 0, 28], ['many', 825, 689, 0, 33],
  ['mixed', 353, 300, 51, 81], ['wide', 18, 13, 0, 3]]
const spec = cases.flatMap(([prefix, n, target, a, b]) =>
  [[prefix + '.docx', n, target, a], [prefix + '.pptx', n, target, b]])

export function compare (a, b) {
  return [a, b].map((rows, build) => {
    assert.equal(rows.length, spec.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), ['name', 'source', 'paragraphs', 'empty', 'target', 'visible',
        'structured', 'lengths', 'all', 'chunks', 'search', 'located', 'draft'])
      assert.deepEqual([r.name, r.paragraphs, r.target, r.empty], spec[i])
      assert.match(r.source, /^[a-f0-9]{64}$/)
      assert.equal(r.source, a[i].source)
      assert.ok(Array.isArray(r.lengths) && r.lengths.length > 0 && r.lengths.length <= 12)
      assert.ok(r.lengths.every(x => Number.isSafeInteger(x) && x > 0))
      assert.ok(Number.isSafeInteger(r.chunks) && r.chunks >= 0)
      for (const key of ['visible', 'structured', 'all', 'located']) assert.equal(typeof r[key], 'boolean')
      if (!r.structured) {
        assert.equal(r.lengths.length, 1)
        assert.ok(!r.all && !r.chunks)
      }
      if (r.chunks > 0) assert.ok(r.chunks >= 2 && r.lengths.length >= 2)
      if (build) assert.ok(Number.isSafeInteger(r.search) && r.search > 0)
      else {
        assert.equal(r.search, null)
        if (!r.structured) assert.equal(r.located, false)
      }
      if (r.located) assert.equal(typeof r.draft, 'boolean')
      if (r.draft === true) assert.ok(r.located)
      assert.ok(r.draft === null || typeof r.draft === 'boolean')
    }
    const n = k => rows.filter(r => r[k]).length
    const searches = rows.map(r => r.search).filter(Boolean)
    return { pages: rows.reduce((s, r) => s + r.lengths.length, 0),
      visible: n('visible'), structured: n('structured'), all: n('all'), late: rows.slice(2).filter(r => r.all).length,
      search: searches.length ? [Math.min(...searches), Math.max(...searches)] : null,
      longest: Math.max(...rows.flatMap(r => r.lengths)), found: n('located'), drafted: n('draft') }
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

export function table () {
  const { totals } = audit()
  return ['| 构建 | 首次出现目标原文 | 首次可解析 | 仅长文件读完整 | 全部读完整 | 全文调用次数 | 单次查找回复字符数 | 定位后交付 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...totals.map((r, i) => '| ' + [builds[i].toUpperCase(), r.visible + '/10', r.structured + '/10',
      r.late + '/8', r.all + '/10', r.pages, r.search?.join('–') ?? '无此参数', r.drafted + '/10'].join(' | ') + ' |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table())
