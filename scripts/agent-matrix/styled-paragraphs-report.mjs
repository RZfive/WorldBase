// Score reopened, synthetic Office drafts. No model involved.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-styles-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const sources = ['styled-paragraphs.mjs', 'styled_paragraphs.py', 'offline-cli.mjs',
  'tasks.mjs', 'agents.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']
const builds = ['c74', 'c75']
const names = ('status name amount symbol quarter payment two-dates currency multilingual mixed versions repeat ' +
  'escape count units emoji rates accents catalog single-char before-link after-link both-links both-cjk').split(' ')
const edits = [1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 3, 2, 2, 2, 2, 3, 2, 3, 3, 1, 1, 2, 2]
const linked = new Set('status name quarter payment currency versions units catalog before-link after-link both-links both-cjk'.split(' '))

export function compare (results) {
  assert.deepEqual(results.map(r => r.kind), ['docx', 'pptx'])
  return results.map(result => {
    assert.deepEqual(Object.keys(result), ['kind', 'preserved', 'rows'])
    assert.equal(result.preserved, true)
    const { rows } = result
    assert.deepEqual(rows.map(r => r.name), names)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), ['name', 'edits', 'text', 'runs', 'link'])
      assert.equal(r.edits, edits[i])
      for (const key of ['text', 'runs']) assert.equal(typeof r[key], 'boolean')
      if (linked.has(r.name)) assert.equal(typeof r.link, 'boolean')
      else assert.equal(r.link, null)
      if (r.runs) assert.ok(r.text && r.link !== false)
    }
    const n = (key, group) => group.filter(r => r[key]).length + '/' + group.length
    return [result.kind, n('text', rows), n('runs', rows), n('link', rows.filter(r => r.link !== null)),
      n('runs', rows.slice(0, 4)), n('runs', rows.slice(4, 20)), n('runs', rows.slice(20))]
  })
}

export function audit (manifest = JSON.parse(read('manifest.json'))) {
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, null)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const f of sources) assert.equal(sha(readFileSync(new URL(f, import.meta.url))), manifest.sources[f], f)
  for (const key of ['binaries', 'records']) assert.deepEqual(Object.keys(manifest[key]), builds)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], releases.binaries[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trimEnd().split('\n').map(line => JSON.parse(line))
  })
  return { rows, totals: rows.map(compare) }
}

export function table () {
  const { totals } = audit()
  return ['| 版本 | 格式 | 整段文字 | 逐段样式 | 链接文字 | 单处 | 多处 | 链接边界 |',
    '|---|---|---:|---:|---:|---:|---:|---:|',
    ...totals.flatMap((items, i) => items.map(row => '| ' + [builds[i].toUpperCase(), ...row].join(' | ') + ' |')),
  ].join('\n')
}

if (import.meta.filename === process.argv[1]) console.log(table())
