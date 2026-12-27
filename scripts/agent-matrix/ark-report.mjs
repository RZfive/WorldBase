// This panel is intentionally independent of all OpenCode Go totals.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { ark } from './ark-plan.mjs'
import { complete, plan, remaining } from './run-ark.mjs'
import { participants, passed } from './hard.mjs'
import { checkMeter, verifyHard, totals } from './hard-report.mjs'
import { checkRows } from './depth-report.mjs'
import { digest, eligible } from './maintenance.mjs'

export const dir = new URL('../../docs/evals/agent-ark-2026-12-27/', import.meta.url)
export const labels = {
  worldbase: 'WorldBase', pi: 'Pi', opencode: 'OpenCode', zcode: 'ZCode CLI',
  codex: 'Codex CLI', gemini: 'Gemini CLI', kilo: 'Kilo Code', qwen: 'Qwen Code', kimi: 'Kimi Code'
}
const parse = bytes => bytes.toString().trim().split('\n').map(JSON.parse)
const key = r => r.task + '/' + r.agent
const read = f => readFileSync(new URL(f, dir))
const fmt = n => n.toLocaleString('en-US')
const repositoryGrades = ['pass', 'scope', 'unchanged', 'tests']

export function verify (spec, rows) {
  assert.deepEqual(spec, plan(spec.suite, spec.agents, spec.build, spec.binary))
  assert.deepEqual(remaining(spec, rows), [])
  const valid = new Map()
  const gaps = []
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['agent', 'attempts', 'build', 'domain', 'model', 'provider', 'task', 'trace'])
    const { task, agent, domain, attempts, trace } = r
    const wire = attempts.flatMap(a => a.steps)
    assert.equal(trace.length, wire.length)
    for (const [i, t] of trace.entries()) {
      assert.equal(t.agent, agent)
      assert.equal(t.path, agent === 'codex' ? '/responses' : '/chat/completions')
      assert.equal(t.http, wire[i].http)
      if (t.http === 200 && !t.mismatch && t.served) assert.equal(t.served, ark.served)
      assert.ok(Object.keys(t).every(k => ['agent', 'path', 'http', 'served', 'code'].includes(k)))
      if (t.code) assert.match(t.code, /^[a-zA-Z][a-zA-Z0-9._-]{0,69}$/)
    }
    const item = { task, agent, domain, attempts, model: ark.logical }
    if (spec.suite === 'repository') {
      assert.equal(domain, 'coding')
      assert.ok(attempts.length >= 1 && attempts.length <= spec.rules.attempts)
      for (const [i, a] of attempts.entries()) {
        checkMeter(agent, a, null, false, spec.rules)
        assert.ok(!Object.hasOwn(a, 'feedback'))
        if (a.over) assert.equal(a.requests, spec.rules.requests)
        assert.ok(repositoryGrades.includes(a.grade))
        assert.equal(i + 1 < attempts.length, i + 1 < spec.rules.attempts && eligible(a))
      }
    } else if (spec.suite === 'challenge') verifyHard([item], [agent], [task])
    if (complete(r)) {
      assert.ok(trace.every(t => t.served === ark.served && !Object.hasOwn(t, 'code')))
      valid.set(key(r), item)
    } else {
      assert.ok(attempts.some(a => ['transport', 'usage_missing', 'http_429', 'http_500', 'http_502',
        'http_503', 'http_504'].includes(a.failure)))
      gaps.push(r)
    }
  }
  const records = spec.order.map(job => valid.get(key(job)))
  assert.equal(records.length, valid.size)
  if (spec.suite === 'depth') checkRows(records, spec.agents)
  if (spec.suite === 'challenge') verifyHard(records, spec.agents)
  return { records, gaps }
}

export function audit () {
  const registry = JSON.parse(read('manifest.json'))
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  assert.deepEqual(registry.provider, ark)
  const groups = {}
  const files = ['manifest.json']
  const gaps = []
  for (const entry of registry.runs) {
    const { file, suite, build, agents, round, planHash, sha256 } = entry
    assert.match(file, /^[a-z0-9-]+\.jsonl$/)
    assert.ok(!files.includes(file) && Number.isSafeInteger(round) && round > 0)
    files.push(file)
    const spec = plan(suite, agents, build, release.binaries[build.toUpperCase()])
    assert.equal(digest(JSON.stringify(spec, null, 2) + '\n'), planHash, file)
    const bytes = read(file)
    assert.equal(digest(bytes), sha256, file)
    const result = verify(spec, parse(bytes))
    gaps.push(...result.gaps)
    const panel = groups[suite + '-' + build + '-' + round] ??= []
    const seen = new Set(panel.map(key))
    assert.ok(result.records.every(row => !seen.has(key(row))))
    panel.push(...result.records)
  }
  assert.deepEqual(readdirSync(dir).sort(), files.sort())
  return { groups, gaps, registry }
}

export function panel (rows) {
  return participants.filter(agent => rows.some(r => r.agent === agent)).map(agent => {
    const items = rows.filter(r => r.agent === agent)
    const t = totals(items)
    const wins = items.filter(r => passed(r.attempts.at(-1))).map(r => r.task)
    return { agent, ...t, wins, uncached: t.input - t.cached, ms: items.flatMap(r => r.attempts).reduce((n, a) => n + a.elapsedMs, 0) }
  })
}

export function table (rows) {
  return [
    '| 客户端 | 首交 | 最终 | 修订 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...panel(rows).map(t => '| ' + [labels[t.agent], t.first + '/' + t.size, t.final + '/' + t.size, t.repairs, t.requests,
      fmt(t.tokens), fmt(t.input), fmt(t.cached), (100 * t.hitRate).toFixed(2) + '%', fmt(t.uncached)].join(' | ') + ' |')
  ].join('\n')
}

const reasons = {
  tests: '测试失败', value: '值不符', missing: '缺文件', unchanged: '未修改', scope: '超出文件范围',
  source_changed: '改动原件', invalid_json: '格式错误', timeout: '超时', error: '运行错误',
  incomplete: '未完成', budget: '超限'
}

export function outcomes (rows) {
  const agents = panel(rows).map(t => t.agent)
  const tasks = [...new Set(rows.map(r => r.task))]
  return ['| 任务 | ' + agents.map(a => labels[a]).join(' | ') + ' |', '|---|' + '---:|'.repeat(agents.length),
    ...tasks.map(task => '| ' + task.replaceAll('_', '\\_') + ' | ' + agents.map(agent => {
      const r = rows.find(r => r.task === task && r.agent === agent)
      assert.ok(r)
      return r.attempts.map(a => {
        const cause = a.over ? 'budget' : a.status === 'ok' ? a.grade : a.status
        return (passed(a) ? '通过' : reasons[cause] ?? cause) + ' (' + a.requests + ')'
      }).join(' → ')
    }).join(' | ') + ' |')].join('\n')
}

if (process.argv[1] === import.meta.filename) {
  const { groups, gaps } = audit()
  for (const [name, rows] of Object.entries(groups)) {
    console.log(name + '\n' + table(rows))
    if (process.argv.includes('--tasks')) console.log(outcomes(rows))
  }
  console.log('Unmetered attempts kept separately', gaps.length)
}
