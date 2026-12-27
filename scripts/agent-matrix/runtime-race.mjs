// Offline audit. The scheduling-sensitive workload is separate from CI.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const bytes = path => readFileSync(new URL(path, import.meta.url))
const sha = data => createHash('sha256').update(data).digest('hex')
const fileDigests = {
  c70: 'a1ff0e447c53150de9ee1db56aec01fe3d2755d158537f4063348a2fb4fd7a8e',
  c71: '7806665e73a8eede034f7de640ab36fc53fd170cfa06ad35bb512287be8ca53b',
}

export function summarizeRuntime({ builders, readers }) {
  assert.equal(builders.length, 4)
  assert.equal(readers.length, 300)
  const ids = new Set()
  const counts = { prepared: 0, inconsistent: 0, commands: 0, correct: 0, falseSuccess: 0, emptySuccess: 0, other: 0 }
  for (const row of builders) {
    assert.ok(row.length === 3 && row.every(Number.isSafeInteger))
    const [id, attempts, different] = row
    assert.ok(id >= 0 && id < 4 && !ids.has(id))
    ids.add(id)
    assert.ok(attempts >= 1 && attempts <= 6000 && different >= 0 && different <= attempts)
    counts.prepared += attempts
    counts.inconsistent += different
  }
  for (const row of readers) {
    assert.ok(row.length === 6 && row.every(Number.isSafeInteger))
    const [worker, iteration, code, stdout, stderr, same] = row
    const key = worker * 100 + iteration
    assert.ok(worker >= 0 && worker < 3 && iteration >= 0 && iteration < 100)
    assert.ok(!ids.has('r' + key))
    ids.add('r' + key)
    assert.ok(code >= -1 && stdout >= 0 && stderr >= 0)
    assert.ok(same === 0 || (same === 1 && stdout === 21000))
    counts.commands++
    if (code === 3 && same === 1 && stderr === 0) counts.correct++
    else if (code === 0) {
      counts.falseSuccess++
      if (stdout === 0 && stderr === 0) counts.emptySuccess++
    } else counts.other++
  }
  return counts
}

export function auditRuntime() {
  assert.equal(sha(bytes('./runtime_race.py')), '02ed653e771d864807e31b7865e258f34058c1fe324aede9846a17523c4f6eae')
  const manifest = JSON.parse(bytes('../../docs/evals/agent-reliability-2026-12-26/manifest.json'))
  const prior = { 'lib.rs': 'cac425238aad0854cabc7ee6490e64b2cda7dae61ae698d157e341bb73e3b152' }
  const change = manifest.sourcePatches.c71
  assert.equal(change.from, 'c70')
  const fixed = Object.fromEntries(Object.entries(change.files).map(([p, hash]) => [p.split('/').at(-1), hash]))
  const result = {}
  let environment
  for (const [label, hash] of Object.entries(fileDigests)) {
    const data = bytes('../../docs/evals/agent-runtime-2026-12-26/' + label + '.json')
    assert.equal(sha(data), hash)
    const { platform, node, rustc, sources, probe, runs } = JSON.parse(data)
    assert.equal(probe, sha(bytes('./runtime-race.rs')))
    assert.deepEqual(sources, label === 'c70' ? prior : fixed)
    assert.ok(platform && node && rustc)
    environment ??= { platform, node, rustc }
    assert.deepEqual({ platform, node, rustc }, environment)
    assert.equal(runs.length, 3)
    const rounds = runs.map(summarizeRuntime)
    const total = Object.fromEntries(Object.keys(rounds[0]).map(key => [
      key, rounds.reduce((sum, row) => sum + row[key], 0),
    ]))
    result[label] = { rounds, total }
  }
  return result
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const files = process.argv.slice(2)
  if (!files.length) console.log(JSON.stringify(auditRuntime(), null, 2))
  else for (const path of files) console.table(JSON.parse(readFileSync(path)).runs.map(summarizeRuntime))
}
