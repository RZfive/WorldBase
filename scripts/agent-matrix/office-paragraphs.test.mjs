import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { audit, compare, table } from './office-paragraphs-report.mjs'
import { runOffice, scoreRead } from './office-paragraphs.mjs'

const manifest = new URL('../../docs/evals/agent-paragraphs-2026-12-26/manifest.json', import.meta.url)
const parse = () => JSON.parse(readFileSync(manifest))

test('public Office results distinguish text files, zero slides, repeats and draft success', () => {
  const { totals: [a, b] } = audit()
  assert.deepEqual(a.all, { files: 114, known: 98, zero: 10, zeroKnown: 0, withText: 54, textKnown: 48,
    paragraphs: 308, exact: 294, controls: 14, controlsExact: 0, edits: 275, requested: 53, valid: 47 })
  assert.deepEqual(b.all, { ...a.all, known: 114, zeroKnown: 10, textKnown: 54, exact: 308, controlsExact: 14, valid: 53 })
  assert.deepEqual(b.unique, { files: 111, known: 111, zero: 9, zeroKnown: 9, withText: 52, textKnown: 52,
    paragraphs: 297, exact: 297, controls: 14, controlsExact: 14, edits: 264, requested: 51, valid: 51 })
  assert.deepEqual([a.unique.valid, a.unique.exact, a.unique.textKnown], [45, 283, 46])
  const report = new URL('../../benchmarks/results/agent-paragraphs.md', import.meta.url)
  assert.ok(readFileSync(report, 'utf8').includes(table()))
})

test('public Office checks reject duplicate, missing, impossible or mismatched records', () => {
  const { rows } = audit()
  for (const change of [
    r => r.pop(), r => r.reverse(), r => { r[0] = r[1] },
    r => { r[2].input = 'e'.repeat(64) }, r => { r[0].located = 20000 },
    r => { r.find(x => x.controls).controlsExact++ }, r => { r.find(x => x.draft).draft.matched++ },
    r => { r.find(x => !x.pages).pages++ }, r => { r.find(x => !x.edits).draft = r.find(x => x.edits).draft },
    r => { r[0].fullText = 'unexpected' },
  ]) {
    const candidate = structuredClone(rows[1])
    change(candidate)
    assert.throws(() => compare(rows[0], candidate))
  }
  const altered = structuredClone(rows[1])
  altered.find(x => x.draft).draft.unchanged = false
  assert.equal(compare(rows[0], altered)[1].all.valid, 52)
})

test('Office input, script, CLI and trace digests must match', () => {
  for (const field of ['records', 'sources', 'binaries', 'archives']) {
    const m = parse()
    const key = Object.keys(m[field])[0]
    if (field === 'archives') m[field][key].sha256 = '0'.repeat(64)
    else m[field][key] = '0'.repeat(64)
    assert.throws(() => audit(m))
  }
})

test('a missing separator, a shifted source index and an extra paragraph cannot pass as exact', () => {
  const word = { kind: 'docx', rows: [[1, 17, 'a\tb', 'A\tB']] }
  const parsed = { kind: 'docx', paragraphs: ['a\tb'], paragraphMetadata: [{ docxParagraphIndex: 17 }] }
  assert.equal(scoreRead(word, parsed).controlsExact, 1)
  assert.equal(scoreRead(word, { ...parsed, paragraphs: ['ab'] }).controlsExact, 0)
  assert.equal(scoreRead(word, { ...parsed, paragraphMetadata: [{ docxParagraphIndex: 16 }] }).located, 0)
  const items = [{ number: 1, paragraphItems: [{ paragraphIndex: 0, text: 'line\nline' },
    { paragraphIndex: 1, text: 'extra' }] }]
  const deck = { kind: 'pptx', rows: [[1, 0, 'line\nline', 'Line\nLine']] }
  assert.equal(scoreRead(deck, { kind: 'pptx', slides: 1, items }).extra, 1)
  assert.equal(scoreRead(deck, null).readable, false)
})

test('CLI replays public Word tab stops, slide soft breaks, an ordinary edit and a zero-slide template', {
  skip: process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
    !Object.keys(parse().archives).every(p => existsSync(join(data, p))),
}, async () => {
  const sample = await runOffice({ sample: true })
  assert.equal(sample.length, 4)
  const keys = new Set(sample.map(r => r.key))
  assert.deepEqual(sample, audit().rows[1].filter(r => keys.has(r.key)))
})
