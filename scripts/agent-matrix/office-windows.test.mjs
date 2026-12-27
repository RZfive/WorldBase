import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { assemble, runWindows } from './office-windows.mjs'
import { audit, compare, table } from './office-windows-report.mjs'

test('visible markers, structured reads, complete text and successful drafts have separate denominators', () => {
  const { totals } = audit()
  assert.deepEqual(totals, [
    { pages: 10, visible: 3, structured: 2, all: 2, late: 0, search: null, longest: 27090, found: 2, drafted: 2 },
    { pages: 22, visible: 4, structured: 10, all: 10, late: 8, search: [396, 422], longest: 26988, found: 10, drafted: 10 },
  ])
  const report = new URL('../../benchmarks/results/agent-paragraphs.md', import.meta.url)
  assert.ok(readFileSync(report, 'utf8').includes(table()))
})

test('the same ten paragraph sequences must appear with valid lengths and ordered metadata', () => {
  const { rows } = audit()
  for (const modify of [
    r => r.pop(), r => r.reverse(), r => { r[0].target++ }, r => { r[1].empty++ },
    r => { r[2].source = '1'.repeat(64) }, r => { r[1].lengths = [] }, r => { r[0].located = false },
    r => { r[5].structured = false }, r => { r[7].content = 'not retained' }, r => { r[2].search = -3 },
  ]) {
    const bad = structuredClone(rows[1])
    modify(bad)
    assert.throws(() => compare(rows[0], bad))
  }
})

test('continuation must preserve exact coordinates, code points, fragment order and completeness', () => {
  const page = (start, text, last) => ({ kind: 'pptx', view: 'paragraphs', next: last ? null : {}, complete: last,
    paragraphItems: [{ slide: 7, paragraphIndex: 12, partial: true, text, charStart: start,
      charEnd: start + [...text].length, totalChars: 6 }] })
  const valid = [page(0, 'x👍中', false), page(3, 'y\nz', true)]
  assert.deepEqual(assemble(valid, 'pptx'), { rows: [[7, 12, 'x👍中y\nz']], chunks: 2 })
  for (const patch of [{ slide: 8 }, { paragraphIndex: 0 }, { charStart: 2 }, { charEnd: 7 }, { totalChars: 8 }]) {
    const broken = structuredClone(valid)
    Object.assign(broken[1].paragraphItems[0], patch)
    assert.throws(() => assemble(broken, 'pptx'))
  }
  assert.throws(() => assemble([valid[0]], 'pptx'))
})

test('real CLI finds and edits both a later slide and a Word document with a multi-page paragraph', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
    !existsSync(new URL('../../.tmp/agent-matrix/office-python/docx/', import.meta.url)),
}, async () => {
  const sample = await runWindows({ sample: true })
  assert.equal(sample.length, 2)
  for (const r of sample) {
    const reference = audit().rows[1].find(s => s.name === r.name)
    assert.equal(r.source, reference.source)
    assert.ok(r.structured && r.all && r.located && r.draft)
    assert.ok(r.search > 0 && r.search < 2000)
    assert.ok(r.lengths.length >= 2 && r.lengths.every(n => n <= 30000))
  }
})
