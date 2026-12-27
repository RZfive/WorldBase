import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { restoredBefore } from './patch-delivery.mjs'
import { reference } from './patch-repeated.mjs'
import { audit, directory, verifyDelivery, verifyPositions, verifyRepeated, verifyHints } from './patch-report.mjs'

test('line patch receipts reconstruct byte ranges over UTF-8 and CRLF', () => {
  const r = { verified: true, success: true, content_truncated: false,
    after_content: '\uFEFF货🌘\r\n', before_from_after: { keep_prefix_bytes: 6, keep_suffix_bytes: 2, insert: '🌗' } }
  assert.deepEqual(restoredBefore(r), Buffer.from('\uFEFF货🌗\r\n'))
  assert.deepEqual(restoredBefore({ ...r, before_from_after: {
    keep_prefix_bytes: 0, keep_suffix_bytes: 0, insert: 'old' } }), Buffer.from('old'))
  for (const changed of [{ verified: false }, { content_truncated: true }, { success: false }, { before_content: 'conflict' },
    { before_from_after: { keep_prefix_bytes: 10, keep_suffix_bytes: 3, insert: 'x' } }]) {
    assert.throws(() => restoredBefore({ ...r, ...changed }))
  }
})

const rows = name => readFileSync(new URL(name + '.jsonl', directory), 'utf8').trim().split('\n').map(JSON.parse)

test('check both offline CLI builds, prefix boundaries and reversible receipts', () => {
  const { c96, c97 } = audit()
  for (const b of [c96, c97]) {
    assert.equal(b.matches, b.boundaries)
    assert.equal(b.boundaries, 72)
    assert.equal(b.unique, 197)
  }
  assert.equal(c96.packed, 0)
  assert.equal(c97.packed, 8)
  assert.ok(c97.receiptBytes < c96.receiptBytes)
  assert.ok(c97.requestBytes < c96.requestBytes)
  assert.equal(c97.ambiguous, 8)
  assert.equal(c97.shifted, 8)
  assert.equal(c97.moved, 308)
  assert.equal(c97.duplicate, 308)
})

test('drop, duplicate, reorder and out-of-bounds totals are rejected', () => {
  const r = rows('c97-delivery')
  assert.throws(() => verifyDelivery(r.slice(1)))
  assert.throws(() => verifyDelivery(r.with(1, r[0])))
  assert.throws(() => verifyDelivery(r.toReversed()))
  for (const changes of [{ matches: 8 }, { exact: false }, { packed: '1' }, { requestBytes: -1 }, { raw: 'extra' }]) {
    assert.throws(() => verifyDelivery(r.with(0, { ...r[0], ...changes })))
  }
})

test('the CPython sample and final bytes must match the control for each file', () => {
  const a = rows('c96-positions'), b = rows('c97-positions')
  const i = b.findIndex(r => r.exactCount === 1)
  assert.ok(i >= 0)
  for (const changes of [{ output: '0'.repeat(64) }, { includesMoved: false }, { textCount: 0 }, { moved: 2 },
    { duplicate: 13 }, { includesText: 1 }, { extra: '' }]) {
    assert.throws(() => verifyPositions(b.with(i, { ...b[i], ...changes }), a))
  }
  assert.throws(() => verifyPositions(b.slice(1), a))
  assert.throws(() => verifyPositions(b.toReversed(), a))
})

test('highly repetitive source uses displacements on either side of the submitted row', () => {
  const center = 32
  const content = Array.from({ length: 64 }, (_, i) => i === center - 1 ? 'moved' : 'end').join('\n')
  const ref = reference(content, 38, center)
  assert.deepEqual(ref.nearest, [26, 27, 28, 29, 30, 31, 33, 34, 35, 36, 37, 38])
  assert.equal(ref.first.includes(38), false)
  assert.throws(() => reference(content, 31, 29))
  const a = rows('c96-repeated'), b = rows('c97-repeated')
  const prior = verifyRepeated(a, a)
  const observed = verifyRepeated(b, a)
  assert.equal(prior.shown, 0)
  assert.equal(prior.first, 91)
  assert.equal(observed.shown, 144)
  assert.equal(observed.covered, 144)
  for (const change of [{ covered: false }, { stale: 0 }, { target: 0 }, { shown: 50 }, { unchanged: false }]) {
    assert.throws(() => verifyRepeated(b.with(0, { ...b[0], ...change }), a))
  }
})

test('the separate longer displacement sample keeps misses and cannot share files with the short sample', () => {
  const a = rows('c96-repeated-far'), b = rows('c97-repeated-far')
  const observed = verifyRepeated(b, a, true)
  assert.equal(observed.shown, 107)
  assert.equal(observed.covered, observed.nearest)
  const paths = new Set(rows('c97-repeated').map(r => r.path))
  assert.ok(b.every(r => !paths.has(r.path)))
  assert.throws(() => verifyRepeated(b, a))
})

test('timings compare the same four failed lookups across two series without asserting a host speed', () => {
  const a = rows('c96-hints'), b = rows('c97-hints')
  const result = verifyHints(b, a)
  assert.ok(result.csv > 0 && Number.isFinite(result.csv))
  assert.throws(() => verifyHints(b.slice(1), a))
  assert.throws(() => verifyHints(b.with(1, { ...b[1], line: b[1].line + 1 }), a))
  assert.throws(() => verifyHints(b.with(6, { ...b[6], us: [1, 2, 3, 4] }), a))
})

test('both README tables and the offline report quote the observed CLI results', () => {
  const { c96, c97 } = audit()
  const n = x => x.toLocaleString('en-US')
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
  const article = read('benchmarks/results/agent-search.md')
  for (const p of ['README.md', 'README.en.md']) {
    const page = read(p)
    for (const v of [c97.repeated, c97.far]) {
      const cells = '| 0/' + v.files + ' | ' + v.covered + '/' + v.files + ' |'
      assert.ok(page.includes(cells))
      assert.ok(article.includes(cells))
    }
    assert.ok(page.includes('| ' + n(c96.receiptBytes) + ' | ' + n(c97.receiptBytes) + ' |'))
  }
  for (const k of ['receiptBytes', 'requestBytes']) {
    const pct = (100 * (c97[k] / c96[k] - 1)).toFixed(1) + '%'
    assert.ok(article.includes('| ' + n(c96[k]) + ' | ' + n(c97[k]) + ' | ' + pct + ' |'))
  }
  for (const k of Object.keys(c97.medianMicros)) {
    const times = [c96, c97].map(s => (s.medianMicros[k] / 1000).toFixed(2))
    assert.ok(article.includes('| ' + times.join(' | ') + ' |'))
  }
})
