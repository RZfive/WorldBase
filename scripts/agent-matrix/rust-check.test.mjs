import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { observe } from './compiled-cli.mjs'
import { expand, runRust, rustRuntime, tagPanics } from './rust-check.mjs'
import { audit, compareRuns, table } from './rust-check-report.mjs'
import { data } from './tasks.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
  !process.env.PATH.split(':').some(d => existsSync(join(d, 'cargo')))

test('two Rust views preserve all projects, compile failures and disabled tests', () => {
  const { totals } = audit()
  const common = { records: 46, readable: 46, correct: 46, projectsWithSites: 20, accepted: 18 }
  const starter = {
    original: { ...common, expected: 20, reported: 0, matched: 0, over: 0, passed: 27, failed: 20, ignored: 638 },
    expanded: { ...common, expected: 23, reported: 0, matched: 0, over: 14, passed: 319, failed: 317, ignored: 0 },
  }
  assert.deepEqual(totals, [starter, {
    original: { ...starter.original, reported: 20, matched: 20 },
    expanded: { ...starter.expanded, reported: 23, matched: 23, over: 0 },
  }])
  assert.ok(readFileSync(new URL('../../benchmarks/datasets/agent-compiled.md', import.meta.url), 'utf8').includes(table(totals)))
})

test('Rust audit rejects missing rows, duplicate positions, changed oracle evidence and arbitrary payloads', () => {
  const { rows: [a, b] } = audit()
  for (const change of [
    r => r.pop(),
    r => { r[0] = r[1] },
    r => { r[4].positions = ['2:5', '2:5'] },
    r => { r[4].matched = 2 },
    r => { r[5].codes = [101] },
    r => { r[5].source = 'invalid' },
  ]) {
    const c = structuredClone(b)
    change(c)
    assert.throws(() => compareRuns(a, c))
  }
})

test('Rust markers preserve lines and only the expanded test copy drops ignore annotations', () => {
  const files = { 'src/lib.rs': 'fn hello(){\n    todo!()\n}', 'tests/suite.rs': '#[test]\n#[ignore]\nfn t() {}' }
  const alt = expand(files)
  assert.equal(alt['tests/suite.rs'], '#[test]\n\nfn t() {}')
  assert.match(files['tests/suite.rs'], /ignore/)
  assert.equal(alt['src/lib.rs'], files['src/lib.rs'])
  const marker = tagPanics(files['src/lib.rs'])
  assert.match(marker.split('\n')[1], /wb-line-/)
  assert.equal(marker.split('\n').length, 3)
})

test('real Rust CLI retains the exact crash site after a large log and accepts the fixed version', { skip }, async () => {
  const runtime = rustRuntime()
  const files = {
    'Cargo.toml': '[package]\nname="numbers"\nversion="0.1.0"\nedition="2021"\n',
    'src/lib.rs': 'pub fn head(v: &[i64]) -> i64 {\n    v[v.len()]\n}\n',
    'tests/suite.rs': '#[test]\nfn first() {\nprintln!("{}", "x".repeat(90_000));\nassert_eq!(numbers::head(&[23]),23);\n}\n',
  }
  const failed = JSON.parse((await observe(files, runtime)).raw)
  assert.equal(failed.passed, false)
  const output = failed.outcomes[2].stdout
  assert.ok(Buffer.byteLength(output) <= 4096)
  assert.match(output, /cargo test output shortened/)
  const sites = failed.diagnostics.filter(d => d.code === 'TEST' && d.file)
  assert.deepEqual(sites.map(d => [d.file, d.line, d.column]), [['src/lib.rs', 2, 5]])
  assert.match(sites[0].message, /index out of bounds/)
  const fixed = JSON.parse((await observe({ ...files, 'src/lib.rs': files['src/lib.rs'].replace('v.len()', '0') }, runtime)).raw)
  assert.equal(fixed.passed, true)
  assert.deepEqual(fixed.outcomes.map(o => o.args[0]), ['check', 'clippy', 'test', 'build'])
})

test('real Rust CLI independently repeats both acronym sources under both test variants', {
  skip: skip || !existsSync(join(data, 'polyglot.tar.gz')),
}, async () => {
  assert.deepEqual(await runRust({ sample: true }), audit().rows[1].filter(r => r.name === 'acronym'))
})
