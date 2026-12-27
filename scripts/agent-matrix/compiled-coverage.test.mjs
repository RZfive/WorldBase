import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { observe, temporary } from './compiled-cli.mjs'
import { goRuntime } from './go-check.mjs'
import { inputs, runCoverage } from './compiled-coverage.mjs'
import { audit, compareRuns, table } from './compiled-coverage-report.mjs'
import { data } from './tasks.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
  !['go', 'cargo'].every(c => process.env.PATH.split(':').some(dir => existsSync(join(dir, c))))

test('coverage audit keeps genuine passes, failed builds and checks that failed before tests', () => {
  const { totals, rows } = audit()
  const [a, b] = totals
  for (const group of totals) {
    assert.deepEqual(group.map(r => r.count), [35, 70, 23, 46])
    assert.deepEqual(group.map(r => r.precheckFailed), [0, 1, 5, 10])
    assert.deepEqual(group.map(r => r.empty), [0, 69, 0, 32])
    assert.deepEqual(group.map(r => r.realTests), [35, 0, 18, 4])
    assert.deepEqual(group.map(r => r.realRetained), [35, 0, 18, 4])
  }
  assert.deepEqual(a.map(r => r.falseTest), [0, 69, 0, 32])
  assert.deepEqual(a.map(r => r.falseProject), [0, 68, 0, 32])
  assert.deepEqual(b.map(r => r.explained), [0, 69, 0, 32])
  assert.deepEqual(b.map(r => r.correct), [35, 70, 23, 46])
  assert.deepEqual(rows[1].filter(r => r.name === 'bottle-song').map(r => r.accepted), [false, false, false])
  for (const name of ['react', 'fizzy']) {
    const rust = rows[1].filter(r => r.language === 'rust' && r.name === name)
    assert.deepEqual(rust.map(r => r.accepted), [true, true, true])
  }
  const doc = readFileSync(new URL('../../benchmarks/datasets/agent-compiled.md', import.meta.url), 'utf8')
  assert.ok(doc.includes(table(totals)))
})

test('coverage audit rejects deletions, relabelled controls and inconsistent results', () => {
  const { rows: [a, b] } = audit()
  for (const change of [
    rows => rows.pop(),
    rows => { rows[0] = rows[1] },
    rows => { rows[0].passed = -1 },
    rows => { rows[0].codes = [1] },
    rows => { rows[1].built = true },
    rows => { rows[2].diagnostic = false },
    rows => { rows.at(-1).raw = 'invalid' },
  ]) {
    const other = structuredClone(b)
    change(other)
    assert.throws(() => compareRuns(a, other))
  }
  const altered = structuredClone(a)
  altered[0].passed += 1
  assert.throws(() => compareRuns(altered, altered))
})

test('filtering external tests preserves unit tests and the original public files', () => {
  const lib = '#[test]\nfn internal() {}\n'
  const text = '#[test]\nfn a() {}\n#[ignore]\n#[test]\nfn b() {}\n'
  const original = { example: lib, files: { 'src/lib.rs': 'todo', 'tests/run.rs': text } }
  assert.deepEqual(inputs('rust', original, 'absent'), { 'src/lib.rs': lib })
  const changed = inputs('rust', original, 'ignored')
  assert.equal(changed['src/lib.rs'], lib)
  assert.equal(changed['tests/run.rs'].match(/#\[ignore\]/g).length, 2)
  assert.equal(original.files['tests/run.rs'], text)
  assert.throws(() => inputs('rust', original, 'filtered'))
})

test('real CLI accepts a Go module containing both an empty package and a real pass', { skip }, async () => {
  await temporary(async cache => {
    const runtime = goRuntime(cache)
    const files = {
      'go.mod': 'module sample.invalid/demo\n\ngo 1.22\n',
      'empty/empty.go': 'package empty\n',
      'math.go': 'package demo\nfunc Double(x int) int { return 2*x }\n',
      'math_test.go': 'package demo\nimport "testing"\nfunc TestDouble(t *testing.T) { if Double(2)!=4 { t.Fatal("value") } }\n',
    }
    const ok = JSON.parse((await observe(files, runtime)).raw)
    assert.equal(ok.passed, true)
    assert.match(ok.outcomes[1].stdout, /\[no test files\]/)
    const filtered = { ...runtime, env: { ...runtime.env, GOFLAGS: runtime.env.GOFLAGS + ' -run=^$' } }
    const none = JSON.parse((await observe(files, filtered)).raw)
    assert.equal(none.passed, false)
    assert.deepEqual(none.outcomes.map(r => r.exitCode), [0, 0])
    assert.equal(none.diagnostics[0].code, 'go_test_no_coverage')
  })
})

test('real CLI repeats all six Forth cases with independent runner evidence', {
  skip: skip || !existsSync(join(data, 'polyglot.tar.gz')),
}, async () => {
  const rows = await runCoverage({ only: 'forth' })
  assert.deepEqual(rows, audit().rows[1].filter(r => r.name === 'forth'))
})
