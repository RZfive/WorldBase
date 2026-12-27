// A repeat covers every client and every task. The first published 99
// submissions and the original protocol remain untouched.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { audit as original, config, csv, digest, folder, table } from './files.mjs'

const root = new URL('../../' + folder, import.meta.url)
const read = path => readFileSync(new URL(path, root))

export function audit (build) {
  assert.match(build, /^c[1-9]\d*$/)
  const release = JSON.parse(read(build + '.json'))
  assert.equal(release.build, build)
  assert.deepEqual(release.config, config())
  const history = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.match(release.binary, /^[0-9a-f]{64}$/)
  assert.equal(history.binaries[build.toUpperCase()], release.binary)
  const bytes = read(build + '.jsonl')
  assert.equal(digest(bytes), release.records)
  assert.notEqual(release.records, JSON.parse(read('manifest.json')).records)
  const rows = bytes.toString().trimEnd().split('\n').map(JSON.parse)
  assert.equal(csv(rows), read('comparison-' + build + '.csv').toString())
  const identity = ({ task, agent, model }) => ({ task, agent, model })
  assert.deepEqual(rows.map(identity), original().map(identity))
  return rows
}

if (process.argv[1] === import.meta.filename) console.log(table(audit(process.argv[2])))
