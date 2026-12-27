// Verify the frozen layout comparison without a CLI, network, or model.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-layout-2026-12-26/', import.meta.url)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFileSync(new URL(name, dir))
const parse = bytes => bytes.toString().trim().split('\n').map(s => JSON.parse(s))
const sources = [
  'worksheet-layout.mjs', 'worksheet_layout.py', 'sheets.py', 'offline-cli.mjs', 'agents.mjs', 'relay.mjs', 'tasks.mjs'
]
const builds = ['c67', 'c68']
const counters = ['sheets', 'hidden', 'directory', 'windows', 'classified', 'covered', 'withMerges',
  'offPageAnchors', 'withRows', 'withColumns', 'defaultRows', 'exact']
const fixed = ['key', 'input', 'sheets', 'hidden', 'windows', 'withMerges', 'offPageAnchors', 'withRows', 'withColumns', 'defaultRows']

export function inspect (rows, inputs) {
  assert.equal(rows.length, 200)
  assert.equal(inputs.length, rows.length)
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length)
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(Object.keys(row), ['key', 'input', ...counters])
    for (const k of ['key', 'input', 'sheets']) assert.equal(row[k], inputs[i][k])
    for (const k of counters) assert.ok(Number.isSafeInteger(row[k]) && row[k] >= 0)
    assert.ok(row.sheets > 0 && row.sheets <= row.windows && row.windows <= 4 * row.sheets)
    assert.ok(row.hidden <= row.sheets && row.directory <= row.sheets)
    assert.ok(row.offPageAnchors <= row.withMerges && row.defaultRows <= row.withRows)
    for (const k of counters.slice(4)) assert.ok(row[k] <= row.windows)
    assert.ok(row.exact <= Math.min(row.classified, row.covered))
  }
  return Object.fromEntries(counters.map(k => [k, rows.reduce((a, b) => a + b[k], 0)]))
}

export function compareRuns (a, b) {
  const prev = JSON.parse(read('../agent-worksheets-2026-12-26/manifest.json'))
  const bytes = read('../agent-worksheets-2026-12-26/c62.jsonl')
  assert.equal(hash(bytes), prev.records.c62)
  const inputs = parse(bytes)
  const totals = [inspect(a, inputs), inspect(b, inputs)]
  for (const [i, row] of a.entries()) {
    for (const k of fixed) assert.equal(row[k], b[i][k], k)
  }
  return totals
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const prev = JSON.parse(read('../agent-worksheets-2026-12-26/manifest.json'))
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.input, prev.input)
  assert.equal(manifest.sha256, prev.sha256)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const name of sources) {
    assert.equal(hash(readFileSync(new URL(name, import.meta.url))), manifest.sources[name], name)
  }
  const rows = builds.map(build => {
    assert.equal(manifest.binaries[build], releases.binaries[build.toUpperCase()])
    const bytes = read(build + '.jsonl')
    assert.equal(hash(bytes), manifest.records[build])
    return parse(bytes)
  })
  return { rows, totals: compareRuns(...rows) }
}

export function table (totals) {
  return [
    '| 版本 | 目录标出可见状态且一致 | 选区有完整布局 | 布局与状态全部一致 |',
    '| --- | ---: | ---: | ---: |',
    ...totals.map((r, i) => {
      if (builds[i] === 'c67' && !r.directory && !r.classified && !r.covered) {
        return '| C67 | 未提供 | 未提供 | 无法核对 |'
      }
      return '| ' + builds[i].toUpperCase() + ' | ' + r.directory + '/' + r.sheets +
        ' | ' + r.covered + '/' + r.windows + ' | ' + r.exact + '/' + r.windows + ' |'
    })
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
