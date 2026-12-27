// Task-level paired comparisons. No combined scores across overlapping tests.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { audit as additional } from './additional-report.mjs'
import { audit as django } from './django.mjs'
import { audit as depth } from './depth-report.mjs'
import { audit as repository } from './extended.mjs'
import { audit as files } from './files.mjs'
import { audit as repeatedFiles } from './files-repeat.mjs'
import { audit as formulas } from './formulas.mjs'
import { auditHard, totals } from './hard-report.mjs'
import { measured, passed } from './hard.mjs'
import { audit as maintenance } from './maintenance.mjs'
import { audit as navigation, builds as navBuilds, groups as navLimits, select } from './navigation.mjs'
import { latest, overview } from './overview.mjs'
import { build as repeatBuild, combined as opencode } from './opencode-repeat.mjs'
import { audit as pytest } from './pytest.mjs'
import { audit as python } from './python-projects.mjs'
import { audit as series, builds, check as checkedSeries } from './repair-series.mjs'
import { audit as auditPanel, build as panelBuild, combined as panel } from './repository-panel.mjs'
import { audit as repositoryRounds } from './repository-stability.mjs'
import { allClients } from './reliability.mjs'
import { combined as retest } from './retest-opencode.mjs'
import { audit as challengeRounds } from './stability.mjs'
import { audit as original } from './unseen-report.mjs'

const names = { challenge: '高难度交付', depth: '多轮修订', maintenance: '真实仓库初测',
  paired: '仓库复测 上限 10', extended: '仓库复测 上限 24', django: 'Django 维护', files: '文件处理', fresh: '新题初测',
  retest: '新题复测', formulas: '可重用公式', standard: '百题复测', repeatedFiles: '文件处理复测',
  newStandard: '百题同期对照', newChallenge: '复杂交付同期对照', newDepth: '多步纠错同期对照',
  challengeRepeat: '复杂交付三轮', repositoryRepeat: '五题修复三轮',
  pytest: 'pytest 维护', python: 'Python 项目', repairsBefore: '仓库三轮', repairsAfter: '仓库三轮',
  tightControl: '修复上限 10', tight: '修复上限 10', wideControl: '修复上限 24', wide: '修复上限 24',
  panel: '完整仓库组 上限 24', shortPanel: '原五题 上限 10' }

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

// A registered plan is not a result. Require the record declaration and
// every raw file together, then always run the suite's full audit. A missing
// file, unregistered result or corrupt digest must never select an older run.
export function published (manifest, names, expected, key) {
  let marked = Object.hasOwn(manifest, 'records')
  if (key != null) {
    if (marked) assert.ok(manifest.records && typeof manifest.records === 'object' && !Array.isArray(manifest.records))
    marked = marked && Object.hasOwn(manifest.records, key)
  }
  for (const file of expected) assert.equal(names.includes(file), marked, 'Publication mismatch for ' + file)
  return marked
}

function registration (suite, folder = '') {
  const base = new URL('../../docs/evals/agent-' + suite + '-2026-12-26/' + folder, import.meta.url)
  const read = file => JSON.parse(readFileSync(new URL(file, base)))
  const files = readdirSync(base)
  const status = (expected, key, file = 'manifest.json') => {
    const metadata = read(file)
    return published(metadata, files, expected, key) ? metadata : null
  }
  return { files, status }
}

function newest (suite, prefix, optional = false) {
  const { files, status } = registration(suite)
  const pattern = new RegExp('^' + prefix + '(c\\d+)\\.jsonl?$')
  const tags = [...new Set(files.map(f => pattern.exec(f)?.[1]).filter(Boolean))]
  assert.ok(tags.length > 0, 'Missing plan for ' + suite + '/' + prefix)
  const ready = tags.filter(tag => status([prefix + tag + '.jsonl'], null, prefix + tag + '.json'))
  if (!ready.length && optional) return null
  return latest(ready, /^(c\d+)$/)
}

// Each version is compared with the same two controls. Preserve the round
// ID so one attempt never replaces another on the same repository.
export function repairGroups (rows) {
  const rounds = checkedSeries(rows)
  return builds.map((version, index) => {
    const block = rounds.filter(r => r.agent !== 'worldbase' || r.label === version)
    return normalize(index ? 'repairsAfter' : 'repairsBefore', version,
      block.map(r => ({ ...r, task: 'r' + r.round + '/' + r.task })))
  })
}

// Controls are shared across builds at a given limit. Keep the limits
// separate, even when all task names and measured outcomes match.
export function navigationGroups (rows) {
  const ids = { paired: ['tightControl', 'tight'], extended: ['wideControl', 'wide'] }
  return navLimits.flatMap(limit => navBuilds.map((build, i) =>
    normalize(ids[limit][i], build, select(rows, limit, build))))
}

// These two stability studies repeat the same assignments in new sessions.
// Keep round one, even though it also appears in the single-run reports.
export function repeatedGroup (id, build, runs) {
  assert.equal(runs.length, 3)
  const keys = rows => rows.map(r => [r.task, r.agent, r.domain].join('/')).sort()
  const first = keys(runs[0])
  for (const rows of runs) assert.deepEqual(keys(rows), first)
  return normalize(id, build, runs.flatMap((rows, i) =>
    rows.map(row => ({ ...row, task: 'r' + (i + 1) + '/' + row.task }))))
}

export function collections () {
  const { versions } = overview()
  const repeat = newest('unseen', '')
  const paired = newest('maintenance', 'paired-')
  const extended = newest('maintenance', 'extended-', true)
  const fileBuild = newest('files', '', true)
  const first = suite => registration(suite).status(['first.jsonl'])
  const py = first('python')
  const pt = first('pytest')
  const db = first('django')
  const fx = first('formulas')
  const repositoryPanel = registration('maintenance', 'panel-' + panelBuild + '/')
  const seriesReady = (suite, dir, file) => registration(suite, dir + '-c46/')
    .status([file + '-2.jsonl', file + '-3.jsonl'])
  const nav = registration('maintenance', 'navigation-c53/').status(['all.jsonl', 'signals.jsonl'])
  const fresh = registration('opencode')
  const grouped = []
  // The long panel reuses controls from three independent registrations.
  // Its own raw rows can arrive before those controls. Audit them regardless.
  for (const [group, id] of [['extended', 'panel'], ['paired', 'shortPanel']]) {
    if (!repositoryPanel.status([group + '.jsonl'], group)) continue
    if (group === 'extended' && !(extended && db && pt)) {
      auditPanel(group)
      continue
    }
    grouped.push(normalize(id, panelBuild, panel(group)))
  }
  grouped.push(normalize('challenge', versions.challenge, auditHard(versions.challenge)))
  if (seriesReady('challenge', 'stability', 'repeat')) {
    grouped.push(repeatedGroup('challengeRepeat', 'c46', challengeRounds('c46')))
  }
  grouped.push(normalize('depth', versions.depth, depth(versions.depth)),
    normalize('maintenance', versions.maintenance, maintenance()),
    normalize('paired', paired, repository(paired, 'paired')))
  if (seriesReady('maintenance', 'repeats', 'round')) {
    grouped.push(repeatedGroup('repositoryRepeat', 'c46', repositoryRounds('c46')))
  }
  grouped.push(...repairGroups(series()))
  if (nav) grouped.push(...navigationGroups(navigation()))
  if (extended) grouped.push(normalize('extended', extended, repository(extended, 'extended')))
  if (db) grouped.push(normalize('django', db.build, django()))
  if (pt) grouped.push(normalize('pytest', pt.build, pytest()))
  grouped.push(normalize('files', versions.files, files()))
  if (fileBuild) grouped.push(normalize('repeatedFiles', fileBuild, repeatedFiles(fileBuild)))
  if (py) grouped.push(normalize('python', py.build, python().filter(r => r.mode === 'files')))
  grouped.push(normalize('fresh', versions.fresh, [...original(), ...additional()]),
    normalize('retest', repeat, retest(repeat)))
  if (fx) grouped.push(normalize('formulas', fx.build, formulas().filter(r => r.mode === 'json')))
  grouped.push(normalize('standard', versions.standard, allClients(versions.standard, 100).rows))
  // C47 WB/Pi observations are identical. A fresh OpenCode run never
  // displaces a previous row or changes the original comparison.
  for (const suite of ['standard', 'challenge', 'depth']) {
    if (fresh.status([suite + '.jsonl'], suite)) {
      grouped.push(normalize('new' + suite[0].toUpperCase() + suite.slice(1), repeatBuild, opencode(suite)))
    }
  }
  return grouped
}

export function pending (groups) {
  const ready = new Set(groups.map(g => g.id))
  return Object.entries(names).filter(([id]) => !ready.has(id)).map(([id, name]) => ({ id, name }))
}

function accumulate (rows, first) {
  const attempts = rows.flatMap(r => first ? r.attempts.slice(0, 1) : r.attempts)
  const known = attempts.length > 0 && attempts.every(a => a.input != null && a.output != null && a.cached != null)
  const sum = field => attempts.reduce((n, a) => n + a[field], 0)
  const input = known ? sum('input') : null
  const cached = known ? sum('cached') : null
  return {
    accepted: new Set(rows.filter(r => r.attempts.at(first ? 0 : -1).ok).map(r => r.task)),
    requests: sum('requests'), tokens: known ? input + sum('output') : null,
    input, cached, output: known ? sum('output') : null,
    hit: input ? cached / input : null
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

// A secondary cost comparison on identical completed work. Include every
// attempt leading up to acceptance, even a failed first submission. Always
// publish coverage alongside this conditional estimate to avoid hiding misses.
export function sharedCost (group, agent, first = false) {
  const { both } = compare(group, agent, first)
  const tasks = new Set(both)
  const side = name => {
    const rows = group.items.filter(r => r.agent === name && tasks.has(r.task))
    assert.equal(rows.length, tasks.size)
    const { accepted, ...metrics } = accumulate(rows, first)
    assert.equal(accepted.size, tasks.size)
    return metrics
  }
  return { count: group.tasks.length, both, worldbase: side('worldbase'), other: side(agent) }
}

export function sharedTable (groups, agent = 'pi') {
  const num = n => n == null ? '—' : n.toLocaleString('en-US')
  const rate = n => n == null ? '—' : (n * 100).toFixed(2) + '%'
  return groups.filter(g => g.agents.includes(agent)).map(g => {
    const { both, count, worldbase, other } = sharedCost(g, agent)
    const pair = fn => [worldbase, other].map(fn).join(' / ')
    return '| ' + [g.name + ' ' + g.build.toUpperCase(), both.length + '/' + count,
      pair(x => num(x.tokens)), pair(x => rate(x.hit)),
      pair(x => num(x.input == null ? null : x.input - x.cached)), pair(x => num(x.output))
    ].join(' | ') + ' |'
  }).join('\n')
}

// A failed transport interrupts one submission, sometimes after a valid
// file was already written. Compare only a common round/task intersection
// here, and keep the full denominator for the headline totals above.
export function repairCoverage (rows) {
  const series = checkedSeries(rows)
  const key = r => 'r' + r.round + '/' + r.task
  const missing = new Set(series.filter(r => !r.attempts.every(measured)).map(key))
  const sample = series.filter(r => !missing.has(key(r)))
  const agents = [...builds, 'pi', 'opencode']
  const table = agents.map((label, i) => {
    const group = sample.filter(r => r.label === label)
    const jobs = new Set(group.map(key))
    assert.equal(jobs.size + missing.size, series.length / agents.length)
    const t = totals(group)
    const name = ['WorldBase C47', 'WorldBase C49', 'Pi', 'OpenCode'][i]
    const hit = t.hitRate == null ? '—' : (100 * t.hitRate).toFixed(2) + '%'
    return '| ' + [name, t.first + '/' + t.size, t.final + '/' + t.size, t.requests,
      t.size ? t.tokens.toLocaleString('en-US') : '—', hit].join(' | ') + ' |'
  }).join('\n')
  return { missing: [...missing], table, size: sample.length / agents.length }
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

// Count a retry only within the same submission. A later revision can pass
// independently and must not turn a truncated submission into a success.
export function outputLimits (rows, agent) {
  const tasks = rows.filter(r => r.agent === agent)
  assert.ok(tasks.length > 0)
  const attempts = tasks.flatMap(r => r.attempts)
  const cut = step => ['length', 'max_tokens'].includes(step?.finish)
  const steps = attempts.flatMap(r => r.steps)
  const long = attempts.filter(r => r.steps.some(cut))
  const repeated = long.filter(r => r.steps.some((s, i) => cut(s) && cut(r.steps[i - 1])))
  const output = list => list.every(s => Number.isSafeInteger(s.output))
    ? list.reduce((n, s) => n + s.output, 0) : null
  const finished = list => list.filter(passed).length
  return {
    tasks: tasks.length, first: finished(tasks.map(t => t.attempts[0])),
    final: finished(tasks.map(t => t.attempts.at(-1))),
    submissions: attempts.length, requests: steps.length, cutRequests: steps.filter(cut).length,
    cutSubmissions: long.length, cutPass: finished(long),
    repeated: repeated.length, repeatedPass: finished(repeated),
    output: output(steps), cutOutput: output(steps.filter(cut))
  }
}

export function outputTable () {
  const lines = []
  for (const [name, suite, pattern, audit] of [
    ['复杂交付', 'challenge', /^paired-(c\d+)\.jsonl$/, auditHard],
    ['多步纠错', 'depth', /^(c\d+)\.jsonl$/, depth]
  ]) {
    const dir = new URL('../../docs/evals/agent-' + suite + '-2026-12-26/', import.meta.url)
    const builds = readdirSync(dir).map(file => pattern.exec(file)?.[1]).filter(Boolean)
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    assert.ok(builds.length)
    for (const build of builds) {
      const rows = audit(build)
      for (const agent of ['worldbase', 'pi']) {
        const x = outputLimits(rows, agent)
        const rate = x.output && x.cutOutput != null ? (100 * x.cutOutput / x.output).toFixed(2) + '%' : '—'
        const pair = (n, d) => d ? n + '/' + d : '—'
        lines.push('| ' + [name, build.toUpperCase(), agent === 'worldbase' ? 'WorldBase' : 'Pi',
          x.first + ' → ' + x.final + '/' + x.tasks, x.submissions, pair(x.cutRequests, x.requests),
          pair(x.cutPass, x.cutSubmissions), pair(x.repeatedPass, x.repeated), rate].join(' | ') + ' |')
      }
    }
  }
  return lines.join('\n')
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
  const flag = process.argv[2]
  if (flag === '--limits') {
    console.log(outputTable())
  } else if (flag === '--repair-coverage') {
    const { missing, table } = repairCoverage(series())
    console.log(missing.join(', ') + '\n' + table)
  } else {
    const groups = collections()
    if (flag === '--csv') process.stdout.write(csv(groups))
    else if (flag === '--json') process.stdout.write(JSON.stringify(groups) + '\n')
    else if (flag === '--pending') console.log(JSON.stringify(pending(groups), null, 2))
    else {
      const peer = (flag === '--shared' ? process.argv[3] : flag) ?? 'pi'
      if (peer === 'worldbase' || !groups.some(g => g.agents.includes(peer))) throw new Error('Unknown comparison client')
      console.log(flag === '--shared' ? sharedTable(groups, peer) : pairs(groups, peer))
    }
  }
}
