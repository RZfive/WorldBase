// Run the control again and pin it to earlier independent project results.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { audit as checkGo } from './go-check-report.mjs'
import { audit as checkRust } from './rust-check-report.mjs'

const dir = new URL('../../docs/evals/agent-coverage-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const sources = ['compiled-coverage.mjs', 'compiled-cli.mjs', 'go-check.mjs', 'go_checks.py', 'rust-check.mjs',
  'rust_checks.py', 'hard_code.py', 'public_cases.py', 'humaneval.py', 'tasks.mjs', 'agents.mjs', 'relay.mjs']
const builds = ['c79', 'c80']
const facts = ['language', 'name', 'mode', 'codes', 'passed', 'failed', 'ignored']

function controls () {
  const go = checkGo().rows.at(-1).filter(r => r.mode === 'reference')
  const rust = checkRust().rows.at(-1).filter(r => r.mode === 'reference' && r.variant === 'original')
  assert.equal(go.length, 35)
  assert.equal(rust.length, 23)
  return [
    ...go.map(r => ({ ...r, language: 'go', codes: [r.vet, r.exit, r.built].filter(c => c !== null), ignored: r.skipped })),
    ...rust.map(r => ({ ...r, language: 'rust' })),
  ].flatMap(ref => ['active', 'absent', ref.language === 'go' ? 'filtered' : 'ignored'].map(mode => ({ ...ref, mode })))
}

function validate (r, ref) {
  assert.deepEqual(Object.keys(r), [...facts, 'testPassed', 'built', 'accepted', 'diagnostic'])
  for (const k of ['name', 'mode', 'language']) assert.equal(r[k], ref[k])
  for (const k of ['passed', 'failed', 'ignored']) assert.ok(Number.isSafeInteger(r[k]) && r[k] >= 0)
  for (const k of ['built', 'accepted', 'diagnostic']) assert.equal(typeof r[k], 'boolean')
  if (r.mode === 'active') {
    for (const k of ['codes', 'passed', 'failed', 'ignored']) assert.deepEqual(r[k], ref[k])
  }
  const go = r.language === 'go'
  const stage = go ? 1 : 2
  const code = go ? 1 : 101
  assert.ok(Array.isArray(r.codes) && r.codes.length >= 1 && r.codes.length <= stage + 2)
  assert.ok(r.codes.slice(0, -1).every(c => c === 0))
  assert.ok(r.codes.at(-1) === code || (r.codes.length === stage + 2 && r.codes.at(-1) === 0))
  if (r.codes.length <= stage) {
    assert.equal(r.passed + r.failed + r.ignored, 0)
    assert.equal(r.testPassed, null)
  } else {
    assert.equal(typeof r.testPassed, 'boolean')
    if (r.codes[stage] !== 0) assert.equal(r.testPassed, false)
    if (r.failed > 0) assert.equal(r.codes[stage], code)
    if (go && r.mode !== 'active') assert.equal(r.passed + r.failed, 0)
  }
  assert.equal(r.diagnostic, r.testPassed === false && r.codes[stage] === 0)
  assert.equal(r.built, r.testPassed === true)
  assert.equal(r.accepted, r.built && r.codes.at(-1) === 0)
}

function summary (rows) {
  const n = test => rows.filter(test).length
  const covered = r => r.passed > 0 && r.failed === 0 && r.codes.at(-2) === 0
  const correct = r => covered(r) && r.codes.at(-1) === 0
  return {
    count: rows.length, precheckFailed: n(r => r.testPassed === null),
    empty: n(r => r.testPassed !== null && r.passed + r.failed === 0),
    falseTest: n(r => r.testPassed && !covered(r)), falseProject: n(r => r.accepted && !correct(r)),
    realTests: n(covered), realRetained: n(r => covered(r) && r.testPassed),
    explained: n(r => r.diagnostic), accepted: n(r => r.accepted),
    correct: n(r => r.accepted === correct(r)),
  }
}

export function compareRuns (a, b) {
  const jobs = controls()
  return [a, b].map(rows => {
    assert.equal(rows.length, jobs.length)
    for (const [i, r] of rows.entries()) {
      validate(r, jobs[i])
      for (const k of facts) assert.deepEqual(r[k], a[i][k])
    }
    const groups = ['go', 'rust'].map(language => rows.filter(r => r.language === language))
    return groups.flatMap(group => [summary(group.filter(r => r.mode === 'active')), summary(group.filter(r => r.mode !== 'active'))])
  })
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, JSON.parse(read('../agent-python-2026-12-26/manifest.json')).config.archive)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const f of sources) assert.equal(sha(readFileSync(new URL(f, import.meta.url))), manifest.sources[f], f)
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], releases.binaries[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, totals: compareRuns(...rows) }
}

export function table ([before, after]) {
  const titles = ['Go 原样', 'Go 移除或筛空', 'Rust 原样', 'Rust 移除或忽略集成测试']
  return [
    '| 场景 | 前置失败 | 有通过用例 | 无用例通过 | 测试误报通过 C79 → C80 | 项目误报通过 C79 → C80 | C80 项目判断正确 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...titles.map((title, i) => {
      const a = before[i], b = after[i]
      return '| ' + title + ' | ' + a.precheckFailed + ' | ' + a.realTests + ' | ' + a.empty + ' | ' +
        a.falseTest + ' → ' + b.falseTest + ' | ' + a.falseProject + ' → ' + b.falseProject + ' | ' +
        b.correct + '/' + b.count + ' |'
    }),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(audit().totals))
