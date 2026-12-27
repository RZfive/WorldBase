// Pair by pinned project and operating condition. JUnit XML is read before
// dismantling the sandbox, independently of WorldBase's command receipt.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = new URL('../../docs/evals/agent-java-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const sources = ['gradle-check.mjs', 'gradle_checks.py', 'gradle.lock.json', 'compiled-cli.mjs',
  'tasks.mjs', 'agents.mjs', 'relay.mjs']
const projects = ('affine-cipher all-your-base alphametics bank-account book-store bottle-song bowling change ' +
  'circular-buffer connect custom-set dominoes food-chain forth go-counting hangman house ' +
  'kindergarten-garden ledger mazy-mice ocr-numbers palindrome-products phone-number pig-latin poker pov ' +
  'protein-translation pythagorean-triplet queen-attack rational-numbers react resistor-color-trio ' +
  'rest-api satellite series sgf-parsing simple-linked-list state-of-tic-tac-toe transpose tree-building ' +
  'twelve-days two-bucket variable-length-quantity word-search wordy zebra-puzzle zipper').split(' ')
const modes = ['starter', 'reference', 'absent', 'disabled', 'lenient', 'expanded']
const labels = ['骨架', '参考实现', '移除测试源码', '禁用测试任务', '忽略测试失败', '参考实现，全部启用']
const builds = ['c78', 'c79', 'c82']
const extra = 'mazy-mice'
const facts = ['name', 'mode', 'tests', 'skipped', 'failures', 'errors']

function validate (r) {
  assert.deepEqual(Object.keys(r), [...facts, 'codes', 'task', 'accepted', 'diagnostic', 'size'])
  for (const key of facts.slice(2)) assert.ok(Number.isSafeInteger(r[key]) && r[key] >= 0)
  assert.ok(r.failures + r.errors + r.skipped <= r.tests)
  if (r.mode === 'expanded') assert.equal(r.skipped, 0)
  assert.ok(['bounded', 'oversized'].includes(r.size))
  assert.equal(typeof r.diagnostic, 'boolean')
  if (r.codes === null) {
    assert.ok(r.accepted === null && r.task === null && !r.diagnostic)
    return
  }
  assert.equal(typeof r.accepted, 'boolean')
  const { codes, task } = r
  assert.ok(Array.isArray(codes) && codes.every(c => c === 0 || c === 1))
  assert.ok(['0,0,0', '0,0', '0,1', '1'].includes(codes.join(',')))
  if (r.mode === 'absent' || r.mode === 'disabled') {
    assert.equal(r.tests, 0)
    assert.equal(task, r.mode === 'absent' ? 'NO-SOURCE' : 'SKIPPED')
    assert.equal(codes[1], 0)
  } else if (r.tests > 0) {
    // Gradle can emit a plain task heading before the final FAILED line.
    // The first heading is descriptive. JUnit and the exit status decide.
    assert.ok(task === 'ran' || (codes[1] === 1 && task === 'FAILED'))
    assert.equal(codes[1], r.mode !== 'lenient' && r.failures + r.errors > 0 ? 1 : 0)
  } else {
    assert.equal(task, null)
    assert.equal(codes.at(-1), 1)
  }
  if (r.accepted) assert.deepEqual(codes, [0, 0, 0])
  if (r.diagnostic) assert.ok(codes[1] === 0 && !r.accepted)
  if (codes.length === 2 && codes[1] === 0) assert.ok(r.diagnostic)
}

function expected (row) {
  // If verification stopped before the build, use the XML outcome.
  // Requiring a later build here would hide false rejections.
  return row.tests > row.skipped && row.failures + row.errors === 0 && !row.codes?.includes(1)
}

function summary (rows) {
  const n = filter => rows.filter(filter).length
  const sum = fn => rows.reduce((s, r) => s + fn(r), 0)
  return {
    records: rows.length, unreadable: n(r => r.accepted === null),
    executed: sum(r => r.tests - r.skipped), skipped: sum(r => r.skipped),
    failed: sum(r => r.failures + r.errors), accepted: n(r => r.accepted),
    correct: n(r => r.accepted === expected(r)), falsePass: n(r => r.accepted && !expected(r)),
    rejectedPass: n(r => r.accepted === false && expected(r)), explained: n(r => r.diagnostic),
  }
}

function compareProjects (selected, runs) {
  assert.ok(runs.length >= 2)
  const a = runs[0]
  const jobs = selected.flatMap(name => modes.map(mode => [name, mode]))
  return runs.map(rows => {
    assert.equal(rows.length, jobs.length)
    for (const [i, r] of rows.entries()) {
      assert.deepEqual([r.name, r.mode], jobs[i])
      validate(r)
      for (const k of facts) assert.equal(r[k], a[i][k])
      if (a[i].codes && r.codes) {
        assert.deepEqual(r.codes.slice(0, 2), a[i].codes.slice(0, 2))
        if (!r.tests) assert.equal(r.task, a[i].task)
      }
    }
    return Object.fromEntries(modes.map(mode => [mode, summary(rows.filter(r => r.mode === mode))]))
  })
}

export function compareRuns (...runs) {
  assert.equal(projects.length, 47)
  return compareProjects(projects, runs)
}

export function compareSupplement (...runs) {
  return compareProjects([extra], runs)
}

export function audit () {
  const manifest = JSON.parse(read('manifest.json'))
  const releases = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.equal(manifest.model, null)
  assert.equal(manifest.archive, JSON.parse(read('../agent-python-2026-12-26/manifest.json')).config.archive)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  for (const f of sources) assert.equal(sha(readFileSync(new URL(f, import.meta.url))), manifest.sources[f], f)
  assert.equal(manifest.temurin.project, extra)
  assert.equal(manifest.temurin.sha256, '55a40abeb0e174fdc70f769b34b50b70c3967e0b12a643e6a3e23f9a582aac16')
  assert.equal(manifest.temurin.url, 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.9%2B10/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.9_10.tar.gz')
  assert.equal(manifest.gradleCore, '36ee23fbf4082131bbf8758603a7a2019be60f47bc033b283447e107c578427d')
  assert.equal(manifest.jbrRelease, '97133943ab93acbd4fa6fc4ed6b5b7a468dff77d3a3f32f4cc03b79d2d2958ae')
  for (const map of [manifest.records, manifest.temurin.records, manifest.binaries]) {
    assert.deepEqual(Object.keys(map), builds)
  }
  const load = (prefix, records) => builds.map(b => {
    assert.equal(manifest.binaries[b], releases.binaries[b.toUpperCase()])
    const bytes = read(prefix + b + '.jsonl')
    assert.equal(sha(bytes), records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  const rows = load('', manifest.records)
  const temurin = load('temurin-', manifest.temurin.records)
  return { rows, totals: compareRuns(...rows), temurin, supplement: compareSupplement(...temurin) }
}

export function table ([before, middle, after]) {
  return [
    '| 场景 | 执行用例 | 跳过 | 失败或错误 | C78 判通过 | C79 判通过 | C82 判通过 | C82 判断正确 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...modes.map((m, i) => {
      const r = after[m]
      return '| ' + labels[i] + ' | ' + r.executed + ' | ' + r.skipped + ' | ' + r.failed + ' | ' +
        before[m].accepted + '/47 | ' + middle[m].accepted + '/47 | ' + r.accepted + '/47 | ' + r.correct + '/47 |'
    }),
  ].join('\n')
}

export function compareRepeat (archived, repeated) {
  assert.equal(archived.length, builds.length)
  assert.equal(repeated.length, builds.length)
  const normalize = runs => runs.map(rows => rows.map(row => {
    validate(row)
    return row.codes?.[1] === 1 && row.task === 'ran' ? { ...row, task: 'FAILED' } : row
  }))
  assert.deepEqual(normalize(repeated), normalize(archived))
}

if (process.argv[1] === import.meta.filename) {
  const report = audit()
  if (process.argv.length !== 2) {
    assert.equal(process.argv.length, 4)
    assert.equal(process.argv[2], '--compare')
    const load = prefix => builds.map(b => readFileSync(join(process.argv[3], prefix + b + '.jsonl'), 'utf8')
      .trim().split('\n').map(s => JSON.parse(s)))
    compareRepeat(report.rows, load(''))
    compareRepeat(report.temurin, load('temurin-'))
    console.log('Verified all 846 primary observations and 18 separate Temurin observations.')
  }
  console.log(table(report.totals))
}
