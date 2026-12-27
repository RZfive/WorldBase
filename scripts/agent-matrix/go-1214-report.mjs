import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { digest } from './maintenance.mjs'
import { verifyHard } from './hard-report.mjs'
import { checkRows } from './depth-report.mjs'
import { id } from './run-ark-extra.mjs'
import { checkDelivery, extraTable, results } from './ark-extra-report.mjs'
import { makePlan, pending, good, stripRevision } from './run-go-1214.mjs'
import { go } from './go-1214.mjs'
import { passed } from './hard.mjs'

export const dir = new URL('../../docs/evals/agent-go-1214-2026-12-27/', import.meta.url)
export const table = extraTable
export { results }
const read = f => readFileSync(new URL(f, dir))
const decode = buf => buf.toString().trim().split('\n').map(JSON.parse)

export function checkFlash (spec, rows) {
  const { suite, agents, binary, build, current, parallel } = spec
  assert.deepEqual(spec, makePlan(suite, agents, build, binary, current, parallel))
  assert.deepEqual(pending(spec, rows), [])
  const items = new Map(), gaps = []
  for (const row of rows) {
    const { revision, ...raw } = row
    const item = stripRevision(suite, row)
    assert.deepEqual(Object.keys(item).sort(), ['agent', 'attempts', 'domain', 'task'])
    const { agent, attempts } = item
    assert.equal(revision.canonical, go.canonical)
    const wire = attempts.flatMap(a => a.steps)
    assert.equal(wire.length, row.trace.length)
    for (const [i, t] of row.trace.entries()) {
      assert.ok(Object.keys(t).every(k => ['agent', 'path', 'http', 'served'].includes(k)))
      assert.equal(t.agent, agent)
      assert.equal(t.http, wire[i].http)
      assert.equal(t.path, agent === 'codex' ? '/responses' : '/chat/completions')
      if (t.served != null) assert.ok([go.model, go.canonical].includes(t.served))
    }
    if (suite !== 'challenge' && suite !== 'depth') checkDelivery(spec, raw)
    else if (suite === 'challenge') verifyHard([{ ...item, model: go.model }], [agent], [row.task])
    if (good(suite, row)) items.set(id(item), item)
    else gaps.push(row)
  }
  const records = spec.order.map(job => items.get(id(job)))
  assert.equal(records.length, items.size)
  if (suite === 'depth' || suite === 'challenge') {
    const jobs = records.map(r => ({ ...r, model: go.model }))
    if (suite === 'challenge') verifyHard(jobs, agents)
    else checkRows(jobs, agents)
    // A partial depth trace has no standalone validator. Fail closed rather
    // than silently discarding its evidence.
    if (suite === 'depth') for (const r of gaps) {
      const copy = structuredClone(jobs)
      copy[spec.order.findIndex(j => id(j) === id(r))] = { ...stripRevision(suite, r), model: go.model }
      checkRows(copy, agents)
    }
  }
  return { records, gaps }
}

export function auditFlash () {
  const registry = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.deepEqual(registry.provider, go)
  const groups = {}, files = ['manifest.json'], gaps = []
  for (const e of registry.runs) {
    const { file, suite, agents, build, round, current, parallel, planHash, sha256 } = e
    assert.match(file, /^[a-z0-9-]+\.jsonl$/)
    assert.ok(!files.includes(file) && Number.isSafeInteger(round) && round > 0)
    files.push(file)
    const spec = makePlan(suite, agents, build, release.binaries[build.toUpperCase()], current, parallel)
    assert.equal(digest(JSON.stringify(spec, null, 2) + '\n'), planHash, file)
    const buf = read(file)
    assert.equal(digest(buf), sha256, file)
    const result = checkFlash(spec, decode(buf))
    gaps.push(...result.gaps)
    const key = [suite, build, round, current ? 'current' : 'locked'].join('-')
    const group = groups[key] ??= []
    const seen = new Set(group.map(id))
    assert.ok(result.records.every(r => !seen.has(id(r))))
    group.push(...result.records)
  }
  assert.deepEqual(readdirSync(dir).sort(), files.sort())
  return { groups, gaps, registry }
}

export function paired (rows, other = 'pi') {
  const ours = rows.filter(t => t.agent === 'worldbase')
  const theirs = new Map(rows.filter(t => t.agent === other).map(t => [t.task, t]))
  assert.ok(ours.length && ours.length === theirs.size && ours.every(r => theirs.has(r.task)))
  const score = (a, b, n) => Number(passed(a.attempts.at(n))) - Number(passed(b.attempts.at(n)))
  const margin = n => ({
    wins: ours.filter(a => score(a, theirs.get(a.task), n) > 0).map(a => a.task),
    losses: ours.filter(a => score(a, theirs.get(a.task), n) < 0).map(a => a.task)
  })
  const [a, b] = ['worldbase', other].map(name => results(rows).find(t => t.agent === name))
  return { other, size: ours.length, first: margin(0), final: margin(-1), tokens: a.tokens - b.tokens,
    change: a.tokens / b.tokens - 1, hit: a.hitRate - b.hitRate, uncached: a.uncached - b.uncached }
}

export function csv (groups) {
  const records = ['suite,worldbase_build,round,clients,task,domain,agent,submission,status,grade,passed,requests,input,cache_read,uncached_input,output,total,elapsed_ms']
  for (const [key, rows] of Object.entries(groups)) {
    for (const row of rows) for (const [i, a] of row.attempts.entries()) {
      const fields = [...key.split('-'), row.task, row.domain, row.agent, i + 1, a.status, a.grade,
        Number(passed(a)), a.requests, a.input, a.cached, a.input - a.cached, a.output, a.input + a.output, a.elapsedMs]
      assert.ok(fields.every(v => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(String(v))))
      records.push(fields.join(','))
    }
  }
  return records.join('\n') + '\n'
}

if (process.argv[1] === import.meta.filename) {
  const { groups, gaps } = auditFlash()
  if (process.argv.includes('--csv')) process.stdout.write(csv(groups))
  else if (process.argv.includes('--json')) console.log(JSON.stringify({ groups, gaps }, null, 2))
  else {
    for (const [key, rows] of Object.entries(groups)) {
      console.log(key + '\n' + table(rows))
      if (process.argv.includes('--tasks')) for (const t of results(rows)) console.log(t.name, t.misses.join(' ') || 'all passed')
      if (rows.some(r => r.agent === 'worldbase') && rows.some(r => r.agent === 'pi')) console.log(JSON.stringify(paired(rows)))
    }
    console.log('Unmetered interruptions reported separately', gaps.length)
  }
}
