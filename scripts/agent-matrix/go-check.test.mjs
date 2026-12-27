import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { observe, temporary } from './compiled-cli.mjs'
import { goRuntime, runGo, tagPanics } from './go-check.mjs'
import { audit, compareRuns, table } from './go-check-report.mjs'
import { data } from './tasks.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
  !process.env.PATH.split(':').some(d => existsSync(join(d, 'go')))

test('Go verification retains all 35 modules and separates vet, panic, tests and build', () => {
  const { totals } = audit()
  const before = {
    records: 70, correct: 70, vet: 13, vetWithSite: 13, panics: 22, located: 0,
    otherPanicSites: 0, referenceTests: 35, accepted: 34,
    testPassEvents: 606, testFailEvents: 41, skipped: 0, over: 0,
  }
  assert.deepEqual(totals, [before, { ...before, located: 22 }, { ...before, located: 22 }])
  const text = readFileSync(new URL('../../benchmarks/datasets/agent-compiled.md', import.meta.url), 'utf8')
  assert.ok(text.includes(table(totals)))
})

test('Go audit rejects duplicated projects, wrong control rows, missing builds and extra text', () => {
  const { rows: [a, b] } = audit()
  for (const corrupt of [
    r => { r[1] = r[2] },
    r => { r[0].expected++ },
    r => { r[0].reported = 0 },
    r => { r[1].built = null },
    r => { r[1].raw = 'not part of the record' },
    r => r.pop(),
  ]) {
    const copy = structuredClone(b)
    corrupt(copy)
    assert.throws(() => compareRuns(a, copy))
  }
})

test('Go oracle labels individual panic calls and leaves declarations untouched', () => {
  assert.equal(tagPanics('func z() {\n  panic("first")\n}\n'), 'func z() {\n  panic("wb-executed-line-2")\n}\n')
  assert.throws(() => tagPanics('if x { panic(f()) }'))
})

test('Go CLI locates a real out-of-bounds panic after 90k of noise and accepts a fixed build', { skip }, async () => {
  await temporary(async cache => {
    const runtime = goRuntime(cache)
    const files = {
      'go.mod': 'module local/worker\n\ngo 1.18\n',
      'reader.go': 'package worker\n\nfunc Head(xs []int) int {\n    return xs[len(xs)]\n}\n',
      'reader_test.go': 'package worker\nimport ("testing"; "strings")\n' +
        'func TestHead(t *testing.T) { t.Log(strings.Repeat("x",90000)); if Head([]int{5}) != 5 { t.Fatal("wrong") } }\n',
    }
    const failed = JSON.parse((await observe(files, runtime)).raw)
    assert.equal(failed.passed, false)
    const result = failed.outcomes[1]
    assert.equal(result.exitCode, 1)
    assert.ok(Buffer.byteLength(result.stdout) <= 4096)
    assert.match(result.stdout, /go test output shortened/)
    assert.deepEqual(failed.diagnostics.filter(d => d.file).map(d => [d.file, d.line]), [['reader.go', 4]])
    const clean = JSON.parse((await observe({ ...files, 'reader.go': files['reader.go'].replace('len(xs)', '0') }, runtime)).raw)
    assert.ok(clean.passed)
    assert.deepEqual(clean.outcomes.map(o => o.args[0]), ['vet', 'test', 'build'])
    assert.deepEqual(clean.diagnostics, [])
  })
})

test('real Go CLI reproduces both Forth controls from the archived fixtures', {
  skip: skip || !existsSync(join(data, 'polyglot.tar.gz')),
}, async () => {
  assert.deepEqual(await runGo({ sample: true }), audit().rows[1].filter(r => r.name === 'forth'))
})
