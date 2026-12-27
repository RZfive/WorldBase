// Verify the three sealed 1214 launches and export same-task, same-round pairs.
// No access to client installations, workspaces, credentials or network.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { dir, key, names, rounds, schedule } from './blind.mjs'
import { first, final, published, complete } from './blind-audit.mjs'
import { consumption, csv, label, metrics } from './blind-report.mjs'
import { folder as polyDir, order as polyOrder } from './run-poly.mjs'
import { polyRecords, polyStats } from './poly-report.mjs'
import { folder as reportDir, order as packetOrder } from './run-reports.mjs'
import { reportDetails, reportRecords, reportStats } from './reports-result.mjs'
import { analyze, checkDocs, headline } from './generalization.mjs'

const sets = [
  ['primary', dir, schedule, published, metrics],
  ['multilingual', polyDir, polyOrder, polyRecords, polyStats],
  ['reports', reportDir, packetOrder, reportRecords, reportStats]
]
const read = file => readFileSync(file, 'utf8')
const local = file => new URL('../../' + file, import.meta.url)
const tableFile = local('docs/evals/agent-holdouts-2026-12-27.csv')
const fields = ['position', 'first', 'final', 'submissions', 'interrupted', 'requests', 'input',
  'cache_read', 'uncached_input', 'output', 'total', 'elapsed_ms']

function cells (r) {
  const s = consumption([r])
  return [r.position, Number(first(r)), Number(final(r)), r.attempts.length, Number(!complete(r)), s.allRequests,
    ...(s.metered ? [s.input, s.cached, s.uncached, s.output, s.tokens, s.medianMs] : Array(6).fill(''))]
}

export function compareRows (cohorts) {
  const columns = ['cohort', 'domain', 'task', 'round', ...names.flatMap(k => fields.map(f => k + '_' + f))]
  const rows = [columns.join(',')]
  for (const [name, , order] of sets) {
    const lookup = new Map(cohorts[name].map(r => [key(r), r]))
    assert.equal(lookup.size, cohorts[name].length, 'Repeated job')
    for (const job of order()) {
      if (job.position !== 1) continue
      const row = [name, job.domain, job.task, job.round]
      const positions = []
      for (const agent of names) {
        const id = key({ ...job, agent })
        const r = lookup.get(id)
        assert.ok(r && r.domain === job.domain, 'Missing pair')
        positions.push(r.position)
        row.push(...cells(r))
        lookup.delete(id)
      }
      assert.deepEqual(positions.sort(), rounds)
      assert.equal(row.length, columns.length)
      assert.ok(row.every(v => /^[a-zA-Z0-9_-]*$/.test(v)))
      rows.push(row.join(','))
    }
    assert.equal(lookup.size, 0, 'Jobs outside the schedule')
  }
  return rows.join('\n') + '\n'
}

// Count concurrent client jobs from the wall clock. This does not imply that
// requests were simultaneous, or estimate parallelism on the model server.
export function executionSummary (rows) {
  const timeline = []
  let age = -Infinity
  const trace = rows.flatMap(r => r.trace)
  for (const r of rows) {
    const start = Date.parse(r.started), end = Date.parse(r.finished)
    assert.ok(end >= start)
    if (end > start) timeline.push([start, 1], [end, -1])
    const elapsed = start - Date.parse(r.revision.checked)
    assert.ok(Number.isFinite(elapsed))
    age = Math.max(age, elapsed)
  }
  let peak = 0, active = 0
  for (const [, n] of timeline.sort(([ta, a], [tb, b]) => ta - tb || a - b)) {
    active += n
    peak = Math.max(peak, active)
  }
  assert.equal(active, 0)
  return { jobs: rows.length, submissions: rows.reduce((n, r) => n + r.attempts.length, 0),
    requests: trace.length, named: trace.filter(t => t.served).length, peak, age,
    started: rows.map(r => r.started).sort()[0], finished: rows.map(r => r.finished).sort().at(-1) }
}

export function runTable (cohorts) {
  const combined = Object.values(cohorts).flat()
  const names = { primary: '主组', multilingual: '跨语言', reports: '三表公式' }
  const lines = ['| 运行批次 | 首次启动 UTC | 最后结束 UTC | 作业 | 提交 | 返回型号 / 请求数 | 最多同时运行 | 目录最大间隔 |',
    '|---|---|---|---:|---:|---:|---:|---:|']
  const time = s => s.slice(0, 19).replace('T', ' ')
  for (const [k, rows] of [...Object.entries(cohorts), ['all', combined]]) {
    const m = executionSummary(rows)
    lines.push('| ' + [names[k] ?? '全部批次', time(m.started), time(m.finished), m.jobs, m.submissions,
      m.named + '/' + m.requests, m.peak, (m.age / 1000).toFixed(1) + ' 秒'].join(' | ') + ' |')
  }
  return lines.join('\n')
}

export function releases () {
  const parent = JSON.parse(read(new URL('plan.json', dir)))
  const entries = sets.map(([name, folder, , load, summarize]) => {
    const rows = load()
    const plan = JSON.parse(read(new URL('plan.json', folder)))
    for (const k of ['provider', 'clients', 'build', 'binary', 'limits', 'rounds', 'rule']) {
      assert.deepEqual(plan[k], parent[k], k)
    }
    const list = ['plan.json', 'captures.json', 'metrics.json', 'jobs.csv', ...rounds.map(n => 'round-' + n + '.jsonl')]
    assert.deepEqual(readdirSync(folder).sort(), list.sort())
    assert.equal(read(new URL('jobs.csv', folder)), csv(rows))
    assert.deepEqual(JSON.parse(read(new URL('metrics.json', folder))), summarize(rows))
    return [name, rows]
  })
  return Object.fromEntries(entries)
}

export function packetTables (rows) {
  const { stats } = reportStats(rows)
  const line = cells => '| ' + cells.join(' | ') + ' |'
  const aggregate = ['| 客户端 | 各轮首交 | 首交 | 最终 | 三轮首交全过 | 三轮最终全过 | 完整计量 | 总 token | 缓存率 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|']
  const tasks = ['| 任务 | WorldBase | Pi | OpenCode |', '|---|---:|---:|---:|']
  for (const k of names) {
    const s = stats[k]
    aggregate.push(line([label[k], rounds.map(r => s.perRound[r].first).join(' · '), s.first + '/18', s.final + '/18',
      s.stableFirst[3] + '/6', s.stableFinal[3] + '/6', s.metered + '/18',
      s.unmetered ? '—' : s.tokens.toLocaleString('en-US'), s.unmetered ? '—' : (100 * s.hit).toFixed(2) + '%']))
  }
  for (const row of reportDetails(rows)) tasks.push(line(row.slice(1)))
  return [aggregate.join('\n'), tasks.join('\n')].join('\n\n')
}

export function checkAll (cohorts) {
  const { primary, multilingual, reports } = cohorts
  const data = analyze(primary, multilingual)
  checkDocs(data)
  assert.equal(read(tableFile), compareRows(cohorts))
  const article = read(local('benchmarks/results/agent-generalization.md'))
  assert.ok(article.includes(packetTables(reports)))
  assert.ok(article.includes(runTable(cohorts)))
  return data
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { csv: { type: 'boolean' }, reports: { type: 'boolean' } } })
  if (values.reports) console.log(packetTables(reportRecords()))
  else {
    const rows = releases()
    if (values.csv) process.stdout.write(compareRows(rows))
    else {
      console.log(headline(checkAll(rows)))
      console.log(packetTables(rows.reports))
      console.log(runTable(rows))
      console.log('Checked 351 scheduled jobs and 117 three-way comparisons.')
    }
  }
}
