import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { checkStyled } from './styled-paragraphs.mjs'
import { audit, compare, table } from './styled-paragraphs-report.mjs'

const manifest = new URL('../../docs/evals/agent-styles-2026-12-26/manifest.json', import.meta.url)

test('Office records distinguish correct visible text, run formatting and clickable labels', () => {
  const { totals } = audit()
  assert.deepEqual(totals, [
    ['docx', 'pptx'].map(k => [k, '24/24', '5/24', '3/12', '4/4', '0/16', '1/4']),
    ['docx', 'pptx'].map(k => [k, '24/24', '24/24', '12/12', '4/4', '16/16', '4/4']),
  ])
  const report = new URL('../../benchmarks/results/agent-paragraphs.md', import.meta.url)
  assert.ok(readFileSync(report, 'utf8').includes(table()))
})

test('Office checks reject missing paragraphs, false link controls and package damage', () => {
  const { rows } = audit()
  for (const change of [
    r => r.pop(), r => r.reverse(), r => r[0].rows.splice(7, 1), r => { r[1].preserved = false },
    r => { r[1].rows[0].link = null }, r => { r[0].rows[2].link = true },
    r => { r[0].rows[1].edits = 2 }, r => { r[0].rows[3].text = false },
    r => { r[1].rows[11].label = 'should not be stored' },
  ]) {
    const bad = structuredClone(rows[1])
    change(bad)
    assert.throws(() => compare(bad))
  }
})

test('Office records must match their code, CLI and trace digests', () => {
  for (const field of ['sources', 'records', 'binaries']) {
    const m = JSON.parse(readFileSync(manifest))
    m[field][Object.keys(m[field])[0]] = '0'.repeat(64)
    assert.throws(() => audit(m))
  }
})

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
  !existsSync(new URL('../../.tmp/agent-matrix/office-python/docx/', import.meta.url))

for (const [i, kind] of ['docx', 'pptx'].entries()) {
  test('native ' + kind + ' draft reopens with expected run text, links and original package', { skip }, async t => {
    assert.deepEqual(await checkStyled(t, kind), audit().rows[1][i])
  })
}
