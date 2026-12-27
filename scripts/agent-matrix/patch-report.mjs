// Offline CLI replay. Intentionally independent of the paid run ledgers.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { audit as owners } from './method-owners-report.mjs'

export const directory = new URL('../../docs/evals/agent-edit-recovery-2026-12-27/', import.meta.url)
export const sourceFiles = ['patch-positions.mjs', 'patch-delivery.mjs', 'patch-repeated.mjs', 'patch_repeated.py', 'patch_hints.rs',
  'method-owners.mjs', 'method_owners.py',
  'offline-cli.mjs', 'agents.mjs', 'tasks.mjs', 'project-tools.mjs', 'python-project-tools.mjs', 'relay.mjs',
  'gemini-wire.mjs', 'gemini.mjs', 'zcode.mjs', 'qwen.mjs', 'kimi.mjs', 'transfer.mjs', 'holdout.mjs',
  'native.mjs', 'workflow.mjs', 'crosschecks.mjs']
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFileSync(new URL(file, directory))
const digest = /^[0-9a-f]{64}$/
const sum = (rs, k) => rs.reduce((a, b) => a + Number(b[k]), 0)
const kinds = ['py', 'ts', 'go', 'java', 'rs', 'md', 'csv', 'js']
const item = ['path', 'sha256', 'output', 'duplicate', 'moved', 'exactCount', 'textCount', 'includesMoved', 'includesText']
const metrics = ['kind', 'mode', 'boundaries', 'matches', 'exact']
const check = (n, low, high = Number.MAX_SAFE_INTEGER) => assert.ok(Number.isSafeInteger(n) && n >= low && n <= high)

export function verifyDelivery (rows) {
  assert.equal(rows.length, kinds.length * 2)
  for (const [i, r] of rows.entries()) {
    assert.equal(r.kind, kinds[Math.floor(i / 2)])
    assert.equal(r.mode, i % 2 ? 'guards' : 'correct')
    assert.equal(r.exact, true)
    assert.equal(r.boundaries, i % 2 ? 6 : 3)
    check(r.matches, 0, r.boundaries)
    if (i % 2) {
      assert.deepEqual(Object.keys(r), [...metrics, 'ambiguous', 'moved'])
      for (const k of ['ambiguous', 'moved']) assert.equal(typeof r[k], 'boolean')
    } else {
      assert.deepEqual(Object.keys(r), [...metrics, 'packed', 'contentBytes', 'requestBytes'])
      assert.equal(typeof r.packed, 'boolean')
      check(r.contentBytes, 1)
      check(r.requestBytes, r.contentBytes)
    }
  }
  const good = rows.filter(r => r.mode === 'correct')
  const guards = rows.filter(r => r.mode === 'guards')
  return { matches: sum(rows, 'matches'), boundaries: sum(rows, 'boundaries'), packed: sum(good, 'packed'),
    receiptBytes: sum(good, 'contentBytes'), requestBytes: sum(good, 'requestBytes'),
    ambiguous: sum(guards, 'ambiguous'), shifted: sum(guards, 'moved') }
}

export function verifyPositions (rows, control) {
  assert.equal(rows.length, 308)
  assert.equal(control.length, rows.length)
  for (const [i, r] of rows.entries()) {
    assert.deepEqual(Object.keys(r), item)
    for (const k of ['path', 'sha256', 'output', 'exactCount', 'textCount']) assert.equal(r[k], control[i][k])
    assert.match(r.output, digest)
    check(r.exactCount, 1)
    check(r.textCount, 2)
    for (const [n, count, hit] of [[r.duplicate, r.textCount, r.includesText], [r.moved, r.exactCount, r.includesMoved]]) {
      check(n, 0, Math.min(count, 12))
      assert.equal(typeof hit, 'boolean')
      if (n === 0 || n === count) assert.equal(hit, n === count)
    }
  }
  return { files: rows.length, unique: rows.filter(r => r.exactCount === 1).length,
    duplicate: sum(rows, 'includesText'), moved: sum(rows, 'includesMoved') }
}

export function verifyRepeated (rows, control, far = false) {
  const columns = ['path', 'sha256', 'eligible', 'target', 'stale', 'count', 'first', 'nearest', 'shown', 'covered', 'unchanged']
  assert.equal(rows.length, far ? 107 : 144)
  assert.equal(control.length, rows.length)
  assert.equal(new Set(rows.map(r => r.path)).size, rows.length)
  for (const [i, r] of rows.entries()) {
    assert.deepEqual(Object.keys(r), columns)
    for (const field of columns.slice(0, 8)) assert.equal(r[field], control[i][field])
    assert.match(r.path, /^[\w.-][\w/.-]*\.(c|h|rst)$/)
    assert.ok(!r.path.includes('..'))
    const group = Math.floor(i / 48)
    assert.ok(r.path.endsWith(['.c', '.h', '.rst'][group]))
    assert.equal(r.eligible, (far ? [168, 69, 11] : [249, 135, 60])[group])
    assert.match(r.sha256, digest)
    check(r.target, 1)
    check(r.stale, 1)
    check(Math.abs(r.target - r.stale), far ? 13 : 1, far ? 128 : 12)
    check(r.count, 13)
    for (const f of ['first', 'nearest', 'covered']) assert.equal(typeof r[f], 'boolean')
    assert.ok([0, 12].includes(r.shown))
    assert.equal(r.covered, r.shown > 0 && r.nearest)
    assert.equal(r.unchanged, true)
  }
  return { files: rows.length, first: sum(rows, 'first'), nearest: sum(rows, 'nearest'),
    shown: rows.filter(r => r.shown).length, covered: sum(rows, 'covered') }
}

export function verifyHints (rows, controls) {
  const cases = ['csv', 'source', 'block', 'document']
  const totals = {}
  assert.equal(rows.length, 8)
  for (const [i, r] of rows.entries()) {
    assert.deepEqual(Object.keys(r), ['case', 'bytes', 'needle', 'line', 'us'])
    assert.equal(r.case, cases[i % cases.length])
    for (const k of ['bytes', 'needle', 'line']) {
      check(r[k], 1)
      assert.equal(r[k], controls[i % cases.length][k])
    }
    assert.equal(r.us.length, 5)
    r.us.forEach(n => check(n, 1))
    if (!totals[r.case]) totals[r.case] = []
    totals[r.case].push(...r.us)
  }
  return Object.fromEntries(cases.map(k => {
    const times = totals[k].sort((a, b) => a - b)
    return [k, (times[4] + times[5]) / 2]
  }))
}

export function audit (root) {
  const m = JSON.parse(read('manifest.json'))
  const base = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  const refs = owners().rows[0]
  const zip = read('c97.patch.gz')
  const corpus = JSON.parse(read('../agent-owners-2026-12-26/manifest.json'))
  assert.equal(m.model, null)
  assert.equal(m.archive, corpus.archive)
  assert.equal(m.url, corpus.url)
  assert.equal(m.binaries.c96, base.binaries.C96)
  assert.match(m.binaries.c97, digest)
  assert.notEqual(m.binaries.c96, m.binaries.c97)
  assert.deepEqual(m.sources, Object.fromEntries(sourceFiles.map(s => [s, hash(readFileSync(new URL(s, import.meta.url)))])))
  assert.equal(m.patch.from, 'c96')
  assert.equal(m.patch.compressed, hash(zip))
  const patch = gunzipSync(zip)
  assert.equal(hash(patch), m.patch.uncompressed)
  const paths = [...patch.toString().matchAll(/^\+\+\+ b\/(harness-rs\/crates\/[\w/]+\.rs)$/gm)].map(match => match[1])
  assert.ok(paths.length > 0)
  assert.deepEqual(paths, Object.keys(m.patch.files))
  for (const name of paths) {
    assert.match(m.patch.files[name], digest)
  }
  if (root) {
    const expected = Object.assign({}, ...Object.values(base.sourcePatches).map(p => p.files), m.patch.files)
    for (const [path, digest] of Object.entries(expected)) {
      assert.match(path, /^harness-rs\/[\w./-]+$/)
      assert.ok(!path.includes('..'))
      assert.equal(hash(readFileSync(join(root, path))), digest, path)
    }
  }
  const records = {}
  const load = file => {
    const bytes = read(file)
    records[file] = hash(bytes)
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  }
  const baseline = load('c96-positions.jsonl')
  for (const [i, r] of baseline.entries()) {
    assert.equal(r.path, refs[i].path)
    assert.equal(r.sha256, refs[i].sha256)
  }
  const next = load('c97-positions.jsonl')
  const a = verifyDelivery(load('c96-delivery.jsonl'))
  const b = verifyDelivery(load('c97-delivery.jsonl'))
  const reference = load('c96-repeated.jsonl')
  const third = load('c97-repeated.jsonl')
  const farBase = load('c96-repeated-far.jsonl')
  const farNext = load('c97-repeated-far.jsonl')
  assert.equal(new Set([...reference, ...farBase].map(r => r.path)).size, reference.length + farBase.length)
  const before = load('c96-hints.jsonl')
  const after = load('c97-hints.jsonl')
  assert.deepEqual(records, m.records)
  return {
    c96: { ...verifyPositions(baseline, baseline), ...a, repeated: verifyRepeated(reference, reference),
      far: verifyRepeated(farBase, farBase, true), medianMicros: verifyHints(before, before) },
    c97: { ...verifyPositions(next, baseline), ...b, repeated: verifyRepeated(third, reference),
      far: verifyRepeated(farNext, farBase, true), medianMicros: verifyHints(after, before) }
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(audit(process.argv[2]), null, 2))
