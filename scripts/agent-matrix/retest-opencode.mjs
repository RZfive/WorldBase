// The WorldBase + Pi pair was already registered. A separate same-protocol
// OpenCode run cannot change either row or the previously published cohort.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { audit as pair, changes, digest, parameters } from './retest.mjs'
import { completedPrefix } from './run-unseen.mjs'
import { schedule } from './unseen.mjs'
import { audit as original, folder, stats, verify } from './unseen-report.mjs'

const root = new URL('../../' + folder, import.meta.url)
const read = name => readFileSync(new URL(name, root))
export function supplemental (build) {
  const { config } = parameters(build)
  assert.deepEqual(config, JSON.parse(read('manifest.json')).config)
  const agents = ['opencode']
  return { pairedWith: build, agents, plan: schedule(agents), config, audit: digest(readFileSync(import.meta.filename)) }
}

export function check (rows, build) {
  const { plan } = supplemental(build)
  assert.equal(completedPrefix(rows, plan), 12)
  // Reuse the complete-cohort invariants in memory. Only the new rows are
  // returned. No initial result or correction is copied to this batch.
  const index = new Map(rows.map(r => [r.task, r]))
  verify(original().map(r => r.agent === 'opencode' ? index.get(r.task) : r))
  return rows
}

export function audit (build) {
  const name = 'opencode-' + build
  const { records, ...pinned } = JSON.parse(read(name + '.json'))
  assert.deepEqual(pinned, supplemental(build))
  const bytes = read(name + '.jsonl')
  assert.equal(digest(bytes), records)
  return check(bytes.toString().trim().split('\n').map(JSON.parse), build)
}

export function combined (build) {
  return [...pair(build), ...audit(build)]
}

export function extraRow (build) {
  const previous = original()
  const rows = audit(build)
  const agent = 'opencode'
  const { gained, lost } = changes(previous, rows, agent)
  const s = stats(rows, agent)
  const list = ids => ids.map(name => '`' + name + '`').join('、') || '—'
  return '| ' + ['OpenCode', stats(previous, agent).count + '/12', s.coding + '/6', s.office + '/6', s.files + '/18',
    s.count + '/12', list(gained), list(lost), s.tokens?.toLocaleString('en-US') ?? '—',
    s.hitRate == null ? '—' : (s.hitRate * 100).toFixed(2) + '%'].join(' | ') + ' |'
}

if (process.argv[1] === import.meta.filename) console.log(extraRow(process.argv[2]))
