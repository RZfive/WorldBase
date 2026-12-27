import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkMeter } from './hard-report.mjs'
import { measured, passed } from './hard.mjs'
import { go } from './go-1214.mjs'
import { digest, hash, key, limits, revise, sealed, dir } from './blind.mjs'

const counts = ['bytes', 'messages', 'toolsBytes', 'systemBytes', 'toolBytes', 'largestTool', 'sharedBytes']
const valid = n => Number.isSafeInteger(n) && n >= 0
const fields = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), [...names].sort())
const grades = {
  repo: ['unchanged', 'scope', 'pass', 'tests'],
  office: ['missing', 'scope', 'pass', 'tests'],
  sql: ['missing', 'scope', 'pass', 'tests']
}
export const iso = time => assert.equal(new Date(time).toISOString(), time)
export const complete = row => !row.aborted && row.attempts.every(r => measured(r) && r.grade !== 'grader_error')
export const first = r => passed(r.attempts[0] || {})
export const final = r => !r.aborted && passed(r.attempts.at(-1) || {})

export function auditOne (record, job, spec) {
  const { attempts, started, finished, revision, trace, sizes, plan, aborted, ...exact } = record
  assert.deepEqual(exact, job)
  assert.equal(plan, digest(spec))
  iso(started)
  iso(finished)
  assert.ok(started <= finished)
  assert.equal(typeof aborted, 'boolean')
  const { checked, ...model } = revision
  iso(checked)
  assert.ok(Date.parse(checked) >= Date.parse(go.release))
  assert.deepEqual(model, { model: go.model, canonical: go.canonical, release: go.release })
  assert.ok(attempts.length <= limits.attempts && (aborted || attempts.length >= 1))
  let i = 0
  for (const [j, r] of attempts.entries()) {
    assert.ok(!Object.hasOwn(r, 'feedback'))
    if (!r.requests) {
      fields(r, ['status', 'budget', 'elapsedMs', 'input', 'output', 'cached', 'requests', 'steps', 'maxOutput',
        'failure', 'over', 'grade'])
      assert.ok(['error', 'timeout'].includes(r.status) && valid(r.elapsedMs) && r.budget === null)
      assert.ok(r.maxOutput === limits.maxOutput && !r.over && r.failure === 'no_request')
      assert.deepEqual([r.steps, r.requests, r.input, r.output, r.cached], [[], 0, null, null, null])
    } else checkMeter(job.agent, r, null, false, limits)
    assert.ok(grades[job.domain].includes(r.grade) || r.grade === 'grader_error')
    assert.equal(j + 1 < attempts.length || (aborted && j === attempts.length - 1), j === 0 && revise(r))
    let previous = 0
    for (const step of r.steps) {
      const h = trace[i]
      const p = sizes[i++]
      fields(p, counts)
      assert.ok(counts.every(k => valid(p[k])))
      assert.ok(p.bytes > 0 && p.bytes <= 2000000 && p.messages > 0 && p.toolBytes <= p.bytes &&
        p.largestTool <= p.toolBytes && p.toolsBytes <= p.bytes && p.systemBytes <= p.bytes &&
        p.sharedBytes <= Math.min(p.bytes, previous))
      previous = p.bytes
      assert.ok(Object.keys(h).every(k => ['agent', 'path', 'http', 'served'].includes(k)))
      assert.equal(h.agent, job.agent)
      assert.equal(h.path, '/chat/completions')
      assert.equal(h.http, step.http)
      if (h.served != null || step.input != null) assert.ok([go.model, go.canonical].includes(h.served))
    }
  }
  assert.equal(trace.length, i)
  assert.equal(sizes.length, i)
}

export function audit (rows, spec, partial = false) {
  const expected = new Map(spec.order.map(j => [key(j), j]))
  const used = new Set()
  const timeline = new Map()
  for (const row of rows) {
    const id = key(row)
    assert.ok(expected.has(id) && !used.has(id), 'Unknown or repeated job')
    auditOne(row, expected.get(id), spec)
    used.add(id)
    timeline.set(id, row)
  }
  const last = new Map()
  let cutoff = null
  for (const job of spec.order) {
    const p = job.round + '/' + job.lane
    const row = timeline.get(key(job))
    if (!row) { last.set(p, false); continue }
    if (last.has(p)) assert.ok(last.get(p) && row.started >= last.get(p), 'Job order changed')
    if (job.round > 1) {
      const prev = rows.filter(r => r.round === job.round - 1)
      assert.equal(prev.length, spec.order.length / spec.rounds.length)
      cutoff = Math.max(...prev.map(r => Date.parse(r.finished)))
      assert.ok(Date.parse(row.started) >= cutoff, 'Next round began before the previous round closed')
    }
    last.set(p, row.finished)
  }
  if (!partial) assert.equal(used.size, expected.size)
  return spec.order.filter(j => used.has(key(j))).map(j => timeline.get(key(j)))
}

export const decode = text => text.split('\n').filter(Boolean).map(s => JSON.parse(s))

export function published () {
  const spec = sealed()
  const registry = JSON.parse(readFileSync(new URL('captures.json', dir)))
  fields(registry, ['plan', 'files'])
  assert.equal(registry.plan, digest(spec))
  assert.deepEqual(Object.keys(registry.files), spec.rounds.map(r => 'round-' + r + '.jsonl'))
  const rows = Object.entries(registry.files).flatMap(([name, sha]) => {
    const buf = readFileSync(new URL(name, dir))
    assert.equal(hash(buf), sha)
    const run = decode(buf.toString())
    assert.ok(run.every(r => name === 'round-' + r.round + '.jsonl'))
    return run
  })
  return audit(rows, spec)
}

if (process.argv[1] === import.meta.filename) {
  const records = published()
  const n = records.reduce((s, r) => s + r.trace.length, 0)
  console.log(records.length, 'scheduled jobs,', n, 'requests,', records.filter(complete).length, 'fully metered')
}
