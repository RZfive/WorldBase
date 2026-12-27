import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { measured, passed } from './hard.mjs'
import { digest, hash, dir, ids, names, rounds, sealed } from './blind.mjs'
import { audit, first, final, published, complete } from './blind-audit.mjs'
import { local } from './run-blind.mjs'

export const label = { worldbase: 'WorldBase C96', pi: 'Pi 0.74.2', opencode: 'OpenCode 1.19.3' }
export const sets = { all: '全部', repo: '仓库修复', sql: '跨表分析', office: '办公交付' }
export const groups = Object.keys(sets)
const total = (rows, f) => rows.reduce((v, r, i) => v + f(r, i), 0)
const attempts = r => r.attempts
const tokens = a => a.input + a.output
const rate = (n, d) => d > 0 ? n / d : null
const sorted = values => [...values].sort((a, b) => a - b)
const select = (rows, domain) => domain === 'all' ? rows : rows.filter(r => r.domain === domain)
const group = (keys, fn) => Object.fromEntries(keys.map(k => [k, fn(k)]))
const count = (rows, pass) => rows.filter(pass).length
const job = r => r.task + '/' + r.round
const known = r => r.attempts.length > 0 && !r.aborted && r.attempts.every(measured)
const quantile = (ordered, q) => ordered.length ? ordered[Math.ceil(ordered.length * q) - 1] : null

export function consumption (rows) {
  const valid = rows.filter(known)
  const all = valid.flatMap(attempts)
  const input = total(all, r => r.input)
  const cached = total(all, r => r.cached)
  const output = total(all, r => r.output)
  const sums = sorted(valid.map(r => total(r.attempts, tokens)))
  const duration = sorted(valid.map(r => total(r.attempts, a => a.elapsedMs)))
  const sizes = valid.flatMap(r => r.sizes)
  const steps = all.flatMap(a => a.steps)
  const bytes = total(sizes, p => p.bytes)
  return {
    metered: valid.length, unmetered: rows.length - valid.length,
    allRequests: total(rows, r => r.trace.length), requests: steps.length,
    input, output, cached, uncached: input - cached, hit: rate(cached, input),
    tokens: input + output, firstTokens: total(valid, r => tokens(r.attempts[0])),
    median: quantile(sums, 0.5), p90: quantile(sums, 0.9), largest: quantile(sums, 1),
    topShare: rate(quantile(sums, 1), input + output), medianMs: quantile(duration, 0.5),
    maxInput: Math.max(0, ...steps.map(t => t.input)), bytes,
    toolShare: rate(total(sizes, p => p.toolBytes), bytes), largestTool: Math.max(0, ...sizes.map(p => p.largestTool)),
    sharedBytes: total(sizes, p => p.sharedBytes),
    knownPartialTokens: total(rows.filter(r => !known(r)).flatMap(attempts).flatMap(a => a.steps),
      s => Number.isInteger(s.input) && Number.isInteger(s.output) ? tokens(s) : 0)
  }
}

export function stability (rows, pass) {
  const tasks = [...new Set(rows.map(r => r.task))]
  const distribution = [0, 0, 0, 0]
  for (const id of tasks) {
    const runs = rows.filter(r => r.task === id)
    assert.deepEqual(sorted(runs.map(r => r.round)), rounds)
    distribution[count(runs, pass)]++
  }
  assert.equal(total(distribution, (n, i) => n * i), count(rows, pass))
  return distribution
}

function scores (rows) {
  return {
    n: rows.length, first: count(rows, first), final: count(rows, final),
    revisions: count(rows, r => r.attempts.length > 1), interrupted: count(rows, r => !complete(r)),
    timeouts: count(rows, r => r.attempts.some(a => a.status === 'timeout')),
    exceeded: count(rows, r => r.attempts.some(a => a.over))
  }
}

export function summary (rows) {
  const by = predicate => ({ ...scores(rows.filter(predicate)), ...consumption(rows.filter(predicate)) })
  const table = pass => stability(rows, pass)
  return {
    ...scores(rows), ...consumption(rows), stableFirst: table(first), stableFinal: table(final),
    perRound: group(rounds, n => by(r => r.round === n)),
    position: group(rounds, n => by(r => r.position === n))
  }
}

function tally (pairs, pass) {
  const split = { both: 0, left: 0, right: 0, neither: 0 }
  const net = {}
  for (const [a, b] of pairs) {
    const x = pass(a), y = pass(b)
    const field = x && y ? 'both' : x ? 'left' : y ? 'right' : 'neither'
    split[field]++
    net[a.task] = (net[a.task] || 0) + Number(x) - Number(y)
  }
  const delta = split.left - split.right
  const values = Object.values(net)
  const rest = pairs.length - rounds.length
  const drop = values.map(v => rate(delta - v, rest))
  return {
    ...split, delta, margin: rate(delta, pairs.length),
    tasksAhead: values.filter(v => v > 0).length, tasksBehind: values.filter(v => v < 0).length,
    dropOne: rest ? [Math.min(...drop), Math.max(...drop)] : null
  }
}

export function paired (rows, peer) {
  const left = rows.filter(r => r.agent === 'worldbase')
  const right = new Map(rows.filter(r => r.agent === peer).map(r => [job(r), r]))
  assert.ok(left.length === right.size && left.every(r => right.has(job(r))))
  const pairs = left.map(a => [a, right.get(job(a))])
  const costs = predicate => {
    const common = pairs.filter(t => t.every(known) && t.every(predicate))
    const a = consumption(common.map(t => t[0]))
    const b = consumption(common.map(t => t[1]))
    return { pairs: common.length, tokens: [a.tokens, b.tokens], factor: rate(a.tokens, b.tokens),
      uncached: [a.uncached, b.uncached], hit: [a.hit, b.hit] }
  }
  return { pairs: pairs.length, first: tally(pairs, first), final: tally(pairs, final),
    all: costs(() => true), sameFirst: costs(first), sameFinal: costs(final) }
}

export function metrics (rows) {
  return group(groups, domain => {
    const set = select(rows, domain)
    return { stats: group(names, n => summary(set.filter(r => r.agent === n))),
      comparisons: group(names.slice(1), peer => paired(set, peer)) }
  })
}

export function byTask (rows, selected = ids, category = r => sets[r.domain]) {
  return selected.map(id => {
    const cases = rows.filter(r => r.task === id)
    const values = names.map(agent => {
      const runs = rounds.map(n => cases.find(r => r.agent === agent && r.round === n))
      return runs.map(r => first(r) ? 'F' : final(r) ? 'R' : !complete(r) ? '?' :
        r.attempts.some(a => a.status === 'timeout') ? 'T' : r.attempts.some(a => a.over) ? 'B' : 'X').join('')
    })
    return [category(cases[0]), id, ...values]
  })
}

export function csv (rows) {
  const fields = ['round', 'position', 'task', 'domain', 'agent', 'first_pass', 'final_pass', 'aborted',
    'attempt', 'status', 'grade', 'completed', 'requests', 'input', 'cache_read', 'uncached_input',
    'output', 'total', 'duration_ms', 'interruption']
  const result = [fields.join(',')]
  for (const r of rows) {
    const prefix = [r.round, r.position, r.task, r.domain, r.agent, +first(r), +final(r), +r.aborted]
    if (!r.attempts.length) result.push([...prefix, ...Array(fields.length - prefix.length - 1).fill(''), 'aborted'].join(','))
    for (const [i, a] of r.attempts.entries()) {
      const row = [...prefix, i + 1, a.status, a.grade, +passed(a), a.requests, a.input, a.cached,
        measured(a) ? a.input - a.cached : null, a.output, measured(a) ? tokens(a) : null, a.elapsedMs, a.failure || '']
      assert.equal(row.length, fields.length)
      assert.ok(row.every(x => x == null || /^[a-z0-9_-]*$/.test(String(x))))
      result.push(row.join(','))
    }
  }
  return result.join('\n') + '\n'
}

function emit (dir, name, bytes) {
  const path = new URL(name, dir)
  if (existsSync(path)) assert.equal(readFileSync(path, 'utf8'), bytes, 'Cannot replace an existing release with new data')
  else writeFileSync(path, bytes, { flag: 'wx' })
}

export function release (dir, spec, records, readBack, summarize) {
  const rows = audit(records, spec)
  const files = {}
  for (const n of rounds) {
    const name = 'round-' + n + '.jsonl'
    const bytes = rows.filter(r => r.round === n).map(r => JSON.stringify(r) + '\n').join('')
    emit(dir, name, bytes)
    files[name] = hash(bytes)
  }
  emit(dir, 'captures.json', JSON.stringify({ plan: digest(spec), files }, null, 2) + '\n')
  assert.deepEqual(readBack(), rows)
  emit(dir, 'jobs.csv', csv(rows))
  emit(dir, 'metrics.json', JSON.stringify(summarize(rows), null, 2) + '\n')
  return rows
}

export function publish () {
  const spec = sealed()
  return release(dir, spec, local(spec), published, metrics)
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { publish: { type: 'boolean' }, tasks: { type: 'boolean' },
    csv: { type: 'boolean' }, json: { type: 'boolean' } } })
  const rows = values.publish ? publish() : published()
  const data = metrics(rows)
  assert.equal(readFileSync(new URL('jobs.csv', dir), 'utf8'), csv(rows))
  assert.deepEqual(JSON.parse(readFileSync(new URL('metrics.json', dir))), data)
  if (values.csv) process.stdout.write(csv(rows))
  else if (values.json) console.log(JSON.stringify(data, null, 2))
  else if (values.tasks) for (const cells of byTask(rows)) console.log(...cells)
  else for (const g of groups) for (const a of names) {
    const s = data[g].stats[a]
    console.log(g, a, s.first, s.final, '/', s.n, 'stable', s.stableFirst[3], s.stableFinal[3],
      'tokens', s.tokens, 'cached', s.cached, '/', s.input, 'interruptions', s.interrupted)
  }
}
