// Task-level paired comparisons. No combined scores across overlapping tests.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { audit as additional } from './additional-report.mjs'
import { audit as django } from './django.mjs'
import { audit as depth } from './depth-report.mjs'
import { audit as repository } from './extended.mjs'
import { audit as files } from './files.mjs'
import { audit as formulas } from './formulas.mjs'
import { auditHard } from './hard-report.mjs'
import { measured, passed } from './hard.mjs'
import { audit as maintenance } from './maintenance.mjs'
import { latest, overview } from './overview.mjs'
import { allClients } from './reliability.mjs'
import { audit as retest } from './retest.mjs'
import { audit as original } from './unseen-report.mjs'

const names = { challenge: '高难度交付', depth: '多轮修订', maintenance: '真实仓库初测',
  paired: '仓库复测 上限 10', extended: '仓库复测 上限 24', django: 'Django 维护', files: '文件处理', fresh: '新题初测',
  retest: '新题复测', formulas: '可重用公式', standard: '百题复测' }

export function normalize (id, build, rows) {
  const items = rows.map(row => {
    const attempts = (row.attempts || [row]).map(a => {
      const { requests, elapsedMs, status, grade } = a
      const ok = passed(a) && (a.budget == null || a.input + a.output <= a.budget)
      const [input, cached, output] = measured(a) ? [a.input, a.cached, a.output] : [null, null, null]
      return { status, grade, ok, requests, elapsedMs, input, cached, output }
    })
    assert.ok(attempts.length && !attempts.slice(0, -1).some(a => a.ok))
    return { agent: row.agent, task: row.task, domain: row.domain ?? (id === 'formulas' ? 'office' : 'coding'), attempts }
  })
  const agents = [...new Set(items.map(r => r.agent))]
  const tasks = [...new Set(items.map(r => r.task))].sort()
  assert.equal(new Set(items.map(r => [r.task, r.agent].join('/'))).size, items.length)
  assert.equal(items.length, agents.length * tasks.length)
  assert.ok(agents.includes('worldbase') && agents.includes('pi'))
  for (const task of tasks) {
    const domains = new Set(items.filter(r => r.task === task).map(r => r.domain))
    assert.equal(domains.size, 1)
  }
  return { id, name: names[id], build, tasks, agents, items }
}

function newest (suite, pattern) {
  const path = new URL('../../docs/evals/agent-' + suite + '-2026-12-26/', import.meta.url)
  return latest(readdirSync(path), pattern)
}

export function collections () {
  const { versions } = overview()
  const repeat = newest('unseen', /^(c\d+)\.jsonl$/)
  const paired = newest('maintenance', /^paired-(c\d+)\.jsonl$/)
  const extended = newest('maintenance', /^extended-(c\d+)\.jsonl$/)
  const db = JSON.parse(readFileSync(new URL('../../docs/evals/agent-django-2026-12-26/manifest.json', import.meta.url)))
  const fx = JSON.parse(readFileSync(new URL('../../docs/evals/agent-formulas-2026-12-26/manifest.json', import.meta.url)))
  return [
    normalize('challenge', versions.challenge, auditHard(versions.challenge)),
    normalize('depth', versions.depth, depth(versions.depth)),
    normalize('maintenance', versions.maintenance, maintenance()),
    normalize('paired', paired, repository(paired, 'paired')),
    normalize('extended', extended, repository(extended, 'extended')),
    normalize('django', db.build, django()),
    normalize('files', versions.files, files()),
    normalize('fresh', versions.fresh, [...original(), ...additional()]),
    normalize('retest', repeat, retest(repeat)),
    normalize('formulas', fx.build, formulas().filter(r => r.mode === 'json')),
    normalize('standard', versions.standard, allClients(versions.standard, 100).rows)
  ]
}

function accumulate (rows, first) {
  const attempts = rows.flatMap(r => first ? r.attempts.slice(0, 1) : r.attempts)
  const known = attempts.every(a => a.input != null && a.output != null && a.cached != null)
  const sum = field => attempts.reduce((n, a) => n + a[field], 0)
  const input = known ? sum('input') : null
  return {
    accepted: new Set(rows.filter(r => r.attempts.at(first ? 0 : -1).ok).map(r => r.task)),
    requests: sum('requests'), tokens: known ? input + sum('output') : null,
    hit: input ? sum('cached') / input : null
  }
}

export function compare (group, agent, first = false) {
  assert.ok(group.agents.includes(agent) && agent !== 'worldbase')
  const side = name => accumulate(group.items.filter(r => r.agent === name), first)
  const a = side('worldbase')
  const b = side(agent)
  const either = (x, y) => group.tasks.filter(task => a.accepted.has(task) === x && b.accepted.has(task) === y)
  return {
    agent, count: group.tasks.length, worldbase: a.accepted.size, other: b.accepted.size,
    both: either(true, true), onlyWorldBase: either(true, false), onlyOther: either(false, true), neither: either(false, false),
    requests: [a.requests, b.requests], tokens: [a.tokens, b.tokens], hits: [a.hit, b.hit]
  }
}

export function pairs (groups, agent = 'pi') {
  const num = n => n == null ? '—' : n.toLocaleString('en-US')
  const rate = n => n == null ? '—' : (n * 100).toFixed(2) + '%'
  return groups.filter(g => g.agents.includes(agent)).map(group => {
    const x = compare(group, agent)
    const first = compare(group, agent, true)
    const count = side => (first[side] === x[side] ? '' : first[side] + ' → ') + x[side] + '/' + x.count
    return '| ' + [group.name + ' ' + group.build.toUpperCase(), count('worldbase'), count('other'),
      x.both.length, x.onlyWorldBase.length, x.onlyOther.length, x.neither.length,
      x.tokens.map(num).join(' / '), x.hits.map(rate).join(' / ')].join(' | ') + ' |'
  }).join('\n')
}

export function csv (groups) {
  const list = ['suite,build,stage,peer,count,worldbase,peer_pass,both,only_worldbase,only_peer,neither,wb_requests,peer_requests,wb_tokens,peer_tokens,wb_cache_pct,peer_cache_pct']
  for (const g of groups) {
    for (const peer of g.agents.filter(a => a !== 'worldbase')) {
      for (const first of [true, false]) {
        const x = compare(g, peer, first)
        list.push([g.id, g.build, first ? 'first' : 'final', peer, x.count, x.worldbase, x.other,
          ...[x.both, x.onlyWorldBase, x.onlyOther, x.neither].map(ids => ids.join('|')),
          ...x.requests, ...x.tokens, ...x.hits.map(v => v == null ? '' : (v * 100).toFixed(2))].join(','))
      }
    }
  }
  return list.join('\n') + '\n'
}

if (process.argv[1] === import.meta.filename) {
  const groups = collections()
  const flag = process.argv[2]
  if (flag === '--csv') process.stdout.write(csv(groups))
  else if (flag === '--json') process.stdout.write(JSON.stringify(groups) + '\n')
  else {
    const peer = flag ?? 'pi'
    if (peer === 'worldbase' || !groups.some(g => g.agents.includes(peer))) throw new Error('Unknown comparison client')
    console.log(pairs(groups, peer))
  }
}
