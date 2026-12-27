// Offline verification of Ark rows in the original client-specific task formats.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { labels as main } from './ark-report.mjs'
import { artifact, book, extraPlan, id, outstanding, verified } from './run-ark-extra.mjs'
import { ark } from './ark-plan.mjs'
import { checkMeter, totals } from './hard-report.mjs'
import { passed } from './hard.mjs'
import * as workbook from './formulas.mjs'
import * as django from './django.mjs'
import * as pytest from './pytest.mjs'
import * as maintenance from './maintenance.mjs'

const { digest, eligible } = maintenance
export const dir = new URL('../../docs/evals/agent-ark-extra-2026-12-27/', import.meta.url)
export const labels = { ...main, goose: 'Goose', cline: 'Cline CLI', crush: 'Crush', aider: 'Aider' }
const read = file => readFileSync(new URL(file, dir))
const fmt = n => n.toLocaleString('en-US')
const parse = bytes => bytes.toString().trim().split('\n').map(JSON.parse)

export function checkDelivery (spec, r) {
  const { limits, suite } = spec
  const item = artifact(suite, r)
  assert.deepEqual(Object.keys(item).sort(), ['agent', 'attempts', 'domain', 'task'])
  const { task, agent, domain, attempts } = item
  assert.ok(attempts.length && attempts.length <= (limits.attempts ?? 1))
  for (const [i, a] of attempts.entries()) {
    assert.ok(!Object.hasOwn(a, 'feedback'))
    if (book(suite)) {
      const { scores, ...rest } = a
      checkMeter(agent, rest, null, false, limits)
      assert.ok(!rest.over || rest.requests === limits.requests)
      if (['pass', 'value'].includes(a.grade)) {
        const cells = spec.meta.cells[workbook.ids.indexOf(task)]
        assert.ok(scores.length === 4 && scores.every(s => Number.isInteger(s) && s >= 0 && s <= cells))
        assert.equal(a.grade, Math.min(...scores) === cells ? 'pass' : 'value')
      } else {
        assert.equal(scores, undefined)
        assert.ok(['missing', 'scope', 'source_changed', 'formula', 'coverage', suite === 'json' ? 'json' : 'template'].includes(a.grade))
      }
    } else {
      checkMeter(agent, a, limits.budget, false, limits)
      if (suite === 'standard') {
        assert.equal(domain, /^(?:he-|mbpp-|probe-|project-|repair-|launcher$|routes$)/.test(task) ? 'coding' : 'office')
        assert.ok(['pass', 'tests', 'mode', 'value', 'missing', 'scope', 'source_changed', 'invalid_json'].includes(a.grade))
      } else {
        assert.equal(domain, 'coding')
        assert.ok(!a.over || a.requests === limits.requests)
        assert.ok(['pass', 'tests', 'unchanged', 'scope'].includes(a.grade))
        assert.equal(i + 1 < attempts.length, i + 1 < limits.attempts && eligible(a))
      }
    }
  }
  return item
}

function checkGrade (spec, r) {
  const item = checkDelivery(spec, r)
  const { agent, attempts } = item
  const steps = attempts.flatMap(a => a.steps)
  assert.equal(r.trace.length, steps.length)
  for (const [i, t] of r.trace.entries()) {
    assert.ok(Object.keys(t).every(k => ['agent', 'path', 'http', 'served', 'code'].includes(k)))
    assert.equal(t.agent, agent)
    assert.equal(t.path, agent === 'codex' ? '/responses' : '/chat/completions')
    assert.equal(t.http, steps[i].http)
    if (t.code) assert.match(t.code, /^[A-Za-z][A-Za-z0-9._-]{0,69}$/)
    if (t.http === 200) assert.ok(!Object.hasOwn(t, 'code'))
    if (t.served != null) assert.equal(t.served, ark.served)
  }
  return item
}

export function verifyExtra (spec, rows) {
  assert.deepEqual(spec, extraPlan(spec.suite, spec.agents, spec.build, spec.binary))
  assert.deepEqual(outstanding(spec, rows), [])
  const seen = new Map()
  const gaps = []
  for (const r of rows) {
    const item = checkGrade(spec, r)
    if (!verified(spec.suite, r)) gaps.push(r)
    else seen.set(id(r), item)
  }
  assert.equal(seen.size, spec.order.length)
  return { records: spec.order.map(job => seen.get(id(job))), gaps }
}

function checkCombined (groups) {
  // Once every participant has run, also apply the original full-panel
  // validators in their canonical order. Never pad partial panels.
  for (const [key, rows] of Object.entries(groups)) {
    const [suite, build, round] = key.split('-')
    if (suite === 'standard' || suite === 'xlsx') continue
    if (suite === 'json') {
      const native = groups['xlsx-' + build + '-' + round] ?? []
      const all = new Map()
      for (const [mode, items] of [['json', rows], ['xlsx', native]]) {
        for (const { task, agent, attempts } of items) all.set([task, agent, mode].join('/'), {
          task, agent, model: ark.logical, mode, ...attempts[0]
        })
      }
      const order = workbook.schedule()
      if (all.size === order.length) workbook.check(order.map(j => all.get(id(j) + '/' + j.mode)))
    } else {
      const mod = { maintenance, django, pytest }[suite]
      const order = mod.plan ?? mod.schedule()
      if (rows.length !== order.length) continue
      const map = new Map(rows.map(r => [id(r), { ...r, model: ark.logical }]))
      mod.check(order.map(j => map.get(id(j))))
    }
  }
}

export function auditExtra () {
  const registry = JSON.parse(read('manifest.json'))
  const refs = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  assert.deepEqual(registry.provider, ark)
  const files = ['manifest.json'], gaps = []
  const groups = {}
  for (const { file, suite, build, agents, round, planHash, sha256 } of registry.runs) {
    assert.match(file, /^[a-z0-9-]+\.jsonl$/)
    assert.ok(!files.includes(file) && Number.isSafeInteger(round) && round > 0)
    files.push(file)
    const spec = extraPlan(suite, agents, build, refs[build.toUpperCase()])
    assert.equal(digest(JSON.stringify(spec, null, 2) + '\n'), planHash, file)
    const buf = read(file)
    assert.equal(digest(buf), sha256, file)
    const result = verifyExtra(spec, parse(buf))
    const panel = groups[[suite, build, round].join('-')] ??= []
    const keys = new Set(panel.map(id))
    assert.ok(result.records.every(row => !keys.has(id(row))))
    panel.push(...result.records)
    gaps.push(...result.gaps)
  }
  assert.deepEqual(readdirSync(dir).sort(), files.sort())
  checkCombined(groups)
  return { registry, groups, gaps }
}

export function results (rows) {
  return Object.entries(labels).filter(([a]) => rows.some(r => a === r.agent)).map(([agent, name]) => {
    const group = rows.filter(r => r.agent === agent)
    const t = totals(group)
    const misses = group.filter(r => !passed(r.attempts.at(-1))).map(r => {
      const a = r.attempts.at(-1)
      return r.task + '/' + (a.status === 'ok' ? a.grade : a.status)
    })
    const cells = group.reduce((sum, r) => sum + (r.attempts[0].scores?.reduce((a, n) => a + n, 0) ?? 0), 0)
    return { agent, name, ...t, misses, cells, uncached: t.input - t.cached }
  })
}

export function extraTable (rows) {
  const formula = rows.every(r => workbook.ids.includes(r.task))
  const domains = new Set(rows.map(r => r.domain)).size > 1
  const fields = ['客户端', ...(domains ? ['编程', '办公'] : []), '首交', '最终', ...(formula ? ['结果格'] : []),
    '请求', '总 token', '输入', '命中缓存', '命中率', '未命中输入']
  return ['| ' + fields.join(' | ') + ' |', '|---|' + '---:|'.repeat(fields.length - 1),
    ...results(rows).map(t => '| ' + [t.name, ...(domains ? [t.coding, t.office] : []), t.first + '/' + t.size,
      t.final + '/' + t.size, ...(formula ? [t.cells + '/216'] : []), t.requests, fmt(t.tokens), fmt(t.input), fmt(t.cached),
      (100 * t.hitRate).toFixed(2) + '%', fmt(t.uncached)].join(' | ') + ' |')].join('\n')
}

if (process.argv[1] === import.meta.filename) {
  const { groups, gaps } = auditExtra()
  for (const [key, rows] of Object.entries(groups)) {
    console.log(key + '\n' + extraTable(rows))
    if (process.argv.includes('--tasks')) for (const t of results(rows)) console.log(t.name, t.misses.join(' ') || 'all passed')
  }
  console.log('Unmetered attempts kept separately', gaps.length)
}
