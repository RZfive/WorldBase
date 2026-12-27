import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-bookrev-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c83', 'c84']
const sources = ['worksheet-versions.mjs', 'worksheet_versions.py', 'worksheet_samples.py', 'sheets.py',
  'offline-cli.mjs', 'agents.mjs', 'tasks.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']
const keys = ['524-2', '80-42', '55427', '53062', '57033', '430-1', '47766', '33036']
const fields = ['key', 'source', 'layout', 'cells', 'differences', 'serialMatches', 'formulas']
const lines = bytes => bytes.toString().trim().split('\n').map(s => JSON.parse(s))

export function compare (a, b) {
  const archive = JSON.parse(read('../agent-workbooks-2026-12-26/manifest.json'))
  const original = read('../agent-workbooks-2026-12-26/c67.jsonl')
  assert.equal(sha(original), archive.records.c67)
  const first = lines(original).filter(r => r.variant === 1)
  const multiple = n => Number.isSafeInteger(n) && n >= 2 && n <= 32
  return [a, b].map(rows => {
    assert.equal(rows.length, keys.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual(Object.keys(r), [...fields, 'pages', 'versioned', 'blocked', 'revisions'])
      assert.equal(r.key, keys[i])
      assert.equal(r.source, first.find(v => v.key === r.key).input)
      assert.equal(r.layout, i % 2 === 0)
      assert.equal(r.cells, 5100)
      for (const key of ['differences', 'serialMatches', 'formulas']) {
        assert.ok(Number.isSafeInteger(r[key]) && r[key] >= 0 && r[key] <= r.cells)
      }
      assert.ok(r.serialMatches <= r.differences)
      assert.ok(multiple(r.pages))
      assert.equal(typeof r.versioned, 'boolean')
      assert.ok(Array.isArray(r.blocked) && r.blocked.length === 2 && r.blocked.every(x => typeof x === 'boolean'))
      assert.ok(Array.isArray(r.revisions) && r.revisions.length === 2 && r.revisions.every(multiple))
      for (const k of fields) assert.equal(r[k], a[i][k])
    }
    const sum = fn => rows.reduce((n, r) => n + fn(r), 0)
    return {
      books: rows.length, pages: sum(r => r.pages), cells: sum(r => r.cells),
      differences: sum(r => r.differences), serialMatches: sum(r => r.serialMatches),
      formulas: sum(r => r.formulas), versioned: sum(r => Number(r.versioned)),
      blocked: sum(r => r.blocked.filter(Boolean).length), restarts: sum(r => r.revisions.length),
    }
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  const original = JSON.parse(read('../agent-workbooks-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.input, original.input)
  assert.equal(manifest.sha256, original.sha256)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const s of sources) assert.equal(sha(readFileSync(new URL(s, import.meta.url))), manifest.sources[s], s)
  for (const map of [manifest.records, manifest.binaries]) assert.deepEqual(Object.keys(map), builds)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], release[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return lines(bytes)
  })
  return { rows, totals: compare(...rows) }
}

export function table (totals) {
  return [
    '| 版本 | 原文件页数 | 逐格值一致 | 公式一致 | 有版本的续读参数 | 检出文件变化 | 重读找到新值 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...totals.map((v, i) => '| ' + builds[i].toUpperCase() + ' | ' + v.pages + ' | ' +
      (v.cells - v.differences).toLocaleString('en-US') + '/' + v.cells.toLocaleString('en-US') + ' | ' +
      v.formulas + '/' + v.formulas + ' | ' + v.versioned + '/' + v.books + ' | ' +
      v.blocked + '/16 | ' + v.restarts + '/16 |'),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
