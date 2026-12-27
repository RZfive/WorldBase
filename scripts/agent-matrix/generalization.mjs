// Offline only. The two releases remain separate. Combine task blocks only
// after checking both launch schedules and all three builds independently.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ids, key, names, rounds, schedule } from './blind.mjs'
import { published, first, final } from './blind-audit.mjs'
import { byTask, consumption, label, metrics, summary } from './blind-report.mjs'
import { order } from './run-poly.mjs'
import { details, polyStats, polyRecords } from './poly-report.mjs'

const clients = { worldbase: 'WorldBase', pi: 'Pi', opencode: 'OpenCode' }
const main = '主组'
const extra = '跨语言'
const joint = '合计'
const row = values => '| ' + values.join(' | ') + ' |'
function table (titles, values, n = 1) {
  assert.ok(values.every(a => a.length === titles.length))
  return [row(titles), '|' + titles.map((t, i) => i < n ? '---' : '---:').join('|') + '|',
    ...values.map(row)].join('\n')
}
const digits = n => n == null ? '—' : n.toLocaleString('en-US')
const pct = n => n == null ? '—' : (100 * n).toFixed(2) + '%'
const signed = n => n == null ? '—' : (n > 0 ? '+' : '') + (100 * n).toFixed(2)
const diff = n => n == null ? '—' : signed(n - 1) + '%'
const fraction = (n, total) => n + '/' + total
const join = a => a.join(' · ')
const stable = (s, field) => fraction(s[field][3], s.n / rounds.length)
const flat = (groups, map) => Object.entries(groups).flatMap(([g, t]) =>
  names.map(k => map(g, t.stats[k], k)))
const compare = (groups, map) => Object.entries(groups).flatMap(([g, t]) =>
  names.slice(1).flatMap(k => map(g, t.comparisons[k], k)))

function checkSchedule (rows, jobs) {
  const expected = new Map(jobs.map(j => [key(j), j]))
  for (const r of rows) {
    const j = expected.get(key(r))
    assert.ok(j, 'Repeated or unknown job')
    for (const k of Object.keys(j)) assert.equal(r[k], j[k])
    expected.delete(key(r))
  }
  assert.equal(expected.size, 0, 'Unfinished cohort')
}

// Counts are failure classifications, not diagnoses of why the client failed.
export function failureCounts (rows, pass) {
  assert.ok([first, final].includes(pass))
  const tally = { missingUsage: 0, timeout: 0, over: 0, runtime: 0, scope: 0, missing: 0, tests: 0 }
  for (const r of rows) {
    if (pass(r)) continue
    const a = pass === first ? r.attempts[0] : r.attempts.at(-1)
    if ((pass === final && r.aborted) || !a || a.failure || a.grade === 'grader_error') tally.missingUsage++
    else if (a.status === 'timeout') tally.timeout++
    else if (a.over) tally.over++
    else if (a.status !== 'ok') tally.runtime++
    else if (a.grade === 'scope') tally.scope++
    else if (a.grade === 'missing' || a.grade === 'unchanged') tally.missing++
    else {
      assert.equal(a.grade, 'tests')
      tally.tests++
    }
  }
  assert.equal(Object.values(tally).reduce((s, n) => s + n, 0), rows.length - rows.filter(pass).length)
  return tally
}

// Unlike whole-job costs, telemetry here covers every individually metered
// request, including any before a broken connection. Start each repair fresh.
export function requestProfile (rows) {
  const total = rows.reduce((n, r) => n + r.trace.length, 0)
  const valid = step => ['input', 'cached', 'output'].every(k => Number.isSafeInteger(step[k]))
  const attempts = rows.flatMap(r => r.attempts)
  const describe = steps => {
    const sum = k => steps.reduce((n, s) => n + s[k], 0)
    const input = sum('input')
    return { count: steps.length, input, cached: sum('cached'), hit: input ? sum('cached') / input : null }
  }
  const opens = attempts.flatMap(a => a.steps.slice(0, 1)).filter(valid)
  const rest = attempts.flatMap(a => a.steps.slice(1)).filter(valid)
  const all = [...opens, ...rest]
  const peak = field => all.length ? Math.max(...all.map(s => s[field])) : null
  return {
    total, measured: all.length, first: describe(opens), next: describe(rest),
    maxInput: peak('input'), maxOutput: peak('output'),
    over128k: all.filter(s => s.input > 128000).length,
    over8192: all.filter(s => s.output > 8192).length
  }
}

// Match each metered request to its own serialized body. The first request
// of a revision starts at depth one, without borrowing a prefix from before.
export function depthProfile (rows) {
  const bins = ['1', '2–4', '5–8', '9–24'].map(depth =>
    ({ depth, count: 0, input: 0, cached: 0, bytes: 0, toolBytes: 0, sharedBytes: 0 }))
  for (const r of rows) {
    let index = 0
    for (const a of r.attempts) {
      for (const [i, step] of a.steps.entries()) {
        const shape = r.sizes[index++]
        assert.ok(i < 24 && shape && shape.bytes > 0)
        if (i === 0) assert.equal(shape.sharedBytes, 0)
        if (!['input', 'cached', 'output'].every(k => Number.isSafeInteger(step[k]))) continue
        const bin = bins[i === 0 ? 0 : i < 4 ? 1 : i < 8 ? 2 : 3]
        bin.count++
        for (const k of ['input', 'cached']) bin[k] += step[k]
        for (const k of ['bytes', 'toolBytes', 'sharedBytes']) bin[k] += shape[k]
      }
    }
    assert.equal(index, r.sizes.length)
  }
  return bins
}

export function analyze (primary, additional) {
  checkSchedule(primary, schedule())
  checkSchedule(additional, order())
  const rows = [...primary, ...additional]
  assert.equal(new Set(rows.map(r => r.task)).size, 33)
  const a = metrics(primary)
  const b = polyStats(additional)
  const c = metrics(rows)
  const groups = { [main]: a.all, [extra]: b.all, [joint]: c.all }
  const repositories = JSON.parse(readFileSync(new URL('./blind-repo.lock.json', import.meta.url))).projects
  const python = repo => {
    const runs = primary.filter(r => Object.hasOwn(repositories[repo].cases, r.task))
    assert.equal(runs.length, 36)
    return { stats: Object.fromEntries(names.map(k => [k, summary(runs.filter(r => r.agent === k))])) }
  }
  const categories = { 'Python · Django': python('django/django'), 'Python · SymPy': python('sympy/sympy'),
    'SQL': a.sql, '办公': a.office,
    'Java · Gson': b['google/gson'], 'C++ · fmt': b['fmtlib/fmt'], 'Go · Gin': b['gin-gonic/gin'],
    '全部仓库': c.repo }
  const failures = Object.fromEntries(names.map(k => {
    const jobs = rows.filter(r => r.agent === k)
    return [k, { first: failureCounts(jobs, first), final: failureCounts(jobs, final) }]
  }))
  const tasks = [...byTask(primary, ids).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0), ...details(additional)]
  for (const [i, k] of names.entries()) {
    const s = c.all.stats[k]
    const marks = tasks.map(t => t[i + 2])
    assert.equal(marks.filter(t => t === 'FFF').length, s.stableFirst[3])
    assert.equal(marks.filter(t => /^[FR]{3}$/.test(t)).length, s.stableFinal[3])
    assert.equal(marks.join('').split('F').length - 1, s.first)
    assert.equal(marks.join('').split(/[FR]/).length - 1, s.final)
  }
  const profiles = Object.fromEntries(names.map(k => [k, requestProfile(rows.filter(r => r.agent === k))]))
  const depths = Object.fromEntries(names.map(k => [k, depthProfile(rows.filter(r => r.agent === k))]))
  for (const k of names) {
    const t = profiles[k]
    for (const f of ['count', 'input', 'cached']) {
      assert.equal(depths[k][0][f], t.first[f])
      assert.equal(depths[k].slice(1).reduce((n, r) => n + r[f], 0), t.next[f])
    }
  }
  const spending = {}
  for (const k of names) {
    const jobs = rows.filter(r => r.agent === k)
    const segments = [jobs.filter(first), jobs.filter(r => !first(r) && final(r)), jobs.filter(r => !final(r))]
    const total = c.all.stats[k]
    spending[k] = segments.map(part => ({ n: part.length, ...consumption(part) }))
    for (const field of ['n', 'metered', 'input', 'cached', 'output', 'tokens', 'requests']) {
      assert.equal(spending[k].reduce((n, s) => n + s[field], 0), total[field], field)
    }
  }
  const triples = new Map()
  for (const r of rows) {
    const id = r.task + '/' + r.round
    if (!triples.has(id)) triples.set(id, [])
    triples.get(id).push(r)
  }
  const complete = [...triples.values()].filter(rs => consumption(rs).metered === names.length)
  const match = sets => Object.fromEntries(names.map(k => [k, consumption(sets.flat().filter(r => r.agent === k))]))
  const shared = { metered: match(complete), passed: match(complete.filter(rs => rs.every(final))) }
  return { groups, categories, failures, tasks, profiles, depths, spending, shared }
}

export function headline ({ groups }, lang = 'zh') {
  const titles = lang === 'en' ? ['Client', 'First try', 'After ≤1 revision', 'First try 3/3', 'Final 3/3', 'Tokens', 'Cache hit'] :
    ['客户端', '首交通过', '至多修订一次', '三轮首交全过', '三轮最终全过', '总 token', '缓存命中率']
  return table(titles, names.map(k => {
    const s = groups[joint].stats[k]
    return [label[k], fraction(s.first, s.n), fraction(s.final, s.n), stable(s, 'stableFirst'),
      stable(s, 'stableFinal'), ...(s.unmetered ? ['—', '—'] : [digits(s.tokens), pct(s.hit)])]
  }))
}

export function sections ({ groups, categories, failures, tasks, profiles, depths, spending, shared }) {
  const aggregate = groups[joint]
  const scores = sets => table(['题组', '客户端', '首交', '最终', '三轮首交全过', '三轮最终全过', '修订成功/修订数'],
    flat(sets, (g, s, k) => [g, clients[k], fraction(s.first, s.n), fraction(s.final, s.n),
      stable(s, 'stableFirst'), stable(s, 'stableFinal'), s.revisions ? fraction(s.final - s.first, s.revisions) : '—']), 2)
  const blocks = { cohorts: scores(groups), domains: scores(categories) }
  blocks.rounds = table(['题组', '客户端', '第 1 轮', '第 2 轮', '第 3 轮', '每轮作业数'],
    flat(groups, (g, s, k) => [g, clients[k], ...rounds.map(n => s.perRound[n].first + ' → ' + s.perRound[n].final),
      s.n / rounds.length]), 2)
  blocks.stability = table(['题组', '客户端', '首交 0 / 1 / 2 / 3 次', '最终 0 / 1 / 2 / 3 次'],
    flat(groups, (g, s, k) => [g, clients[k], join(s.stableFirst), join(s.stableFinal)]), 2)
  blocks.pairs = table(['题组', '对手', '阶段', '均过', '仅 WB 过', '仅对手过', '均未过', '差值 (百分点)', '逐题移除范围', '领先 / 落后题数'],
    compare(groups, (g, c, k) => [c.first, c.final].map((d, i) => [
      g, clients[k], i ? '最终' : '首交', d.both, d.left, d.right, d.neither, signed(d.margin),
      d.dropOne.map(signed).join(' 至 '), join([d.tasksAhead, d.tasksBehind])])), 3)
  blocks.usage = table(['题组', '客户端', '计量完整', '首交 token', '含修订 token', '未命中输入', '输出', '缓存率', '用量中位数', 'P90'],
    flat(groups, (g, s, k) => [g, clients[k], fraction(s.metered, s.n), digits(s.firstTokens), digits(s.tokens),
      digits(s.uncached), digits(s.output), pct(s.hit), digits(s.median), digits(s.p90)]), 2)
  blocks.triples = table(['三方共同条件', '客户端', '作业数', '总 token', '未命中输入', '输出', '缓存率'],
    Object.entries(shared).flatMap(([condition, stats]) => names.map(k => {
      const s = stats[k]
      return [condition === 'passed' ? '最终均过' : '计量齐全', clients[k], s.metered, digits(s.tokens),
        digits(s.uncached), digits(s.output), pct(s.hit)]
    })), 2)
  blocks.spending = table(['客户端', '交付情况', '计量完整', '请求数', '总 token', '占该客户端用量', '未命中输入', '缓存率'],
    names.flatMap(k => spending[k].map((s, i) => [
      clients[k], ['首交通过', '修订后通过', '最终未通过'][i], fraction(s.metered, s.n), s.requests, digits(s.tokens),
      pct(aggregate.stats[k].tokens ? s.tokens / aggregate.stats[k].tokens : null), digits(s.uncached), pct(s.hit)
    ])), 2)
  blocks.resources = table(['任务', '客户端', '计量完整', '总 token', '用量中位数', '未命中输入', '缓存率', '请求数'],
    flat(categories, (g, s, k) => [g, clients[k], fraction(s.metered, s.n), digits(s.tokens),
      digits(s.median), digits(s.uncached), pct(s.hit), s.requests]), 2)
  blocks.shared = table(['题组', '对手', '配对条件', '对数', 'WB token', '对手 token', 'WB 相对用量', 'WB 缓存率', '对手缓存率'],
    compare(groups, (g, c, k) => [c.all, c.sameFinal].map((d, i) => [
      g, clients[k], i ? '最终均过' : '计量齐全', d.pairs, ...d.tokens.map(digits), diff(d.factor), ...d.hit.map(pct)])), 3)
  blocks.diag = table(['客户端', '请求总数', '未完整计量作业', '其中有记录的 token', '单次最大用量', '占比', '单作业耗时中位数', '工具结果字节占比'],
    names.map(k => {
      const s = aggregate.stats[k]
      return [clients[k], digits(s.allRequests), s.unmetered, digits(s.knownPartialTokens), digits(s.largest),
        pct(s.topShare), s.medianMs == null ? '—' : (s.medianMs / 1000).toFixed(1) + ' 秒', pct(s.toolShare)]
    }))
  blocks.failures = table(['客户端', '阶段', '中断或验收异常', '超时', '超限', '未正常结束', '越界', '缺少交付', '未过验收'],
    names.flatMap(k => Object.values(failures[k]).map((f, i) => [clients[k], i ? '最终' : '首交',
      f.missingUsage, f.timeout, f.over, f.runtime, f.scope, f.missing, f.tests])), 2)
  blocks.requests = table(['客户端', '请求计量', '首请求缓存率', '后续缓存率', '最大输入', '输入 > 128,000', '最大输出', '输出 > 8,192'],
    names.map(k => {
      const s = profiles[k]
      return [clients[k], fraction(s.measured, s.total), pct(s.first.hit), pct(s.next.hit),
        digits(s.maxInput), s.over128k, digits(s.maxOutput), s.over8192]
    }))
  blocks.depth = table(['客户端', '提交内请求序号', '请求数', '输入', '未命中输入', '缓存率', '相邻请求公共前缀占比', '工具结果占比'],
    names.flatMap(k => depths[k].map(s => [clients[k], s.depth, s.count, digits(s.input), digits(s.input - s.cached),
      pct(s.input ? s.cached / s.input : null), pct(s.depth !== '1' && s.bytes ? s.sharedBytes / s.bytes : null),
      pct(s.bytes ? s.toolBytes / s.bytes : null)])), 2)
  blocks.position = table(['客户端', '首位', '第二位', '第三位'], names.map(k => {
    const s = aggregate.stats[k]
    return [clients[k], ...rounds.map(n => fraction(s.position[n].first, s.position[n].n) + ' · ' + pct(s.position[n].hit))]
  }))
  blocks.tasks = table(['分类', '编号', ...Object.values(clients)], tasks.map(([g, id, ...rest]) =>
    [g, '`' + id + '`', ...rest]), 2)
  return blocks
}

export function checkDocs (data, read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')) {
  const md = read('benchmarks/results/agent-generalization.md')
  for (const [k, content] of Object.entries(sections(data))) assert.ok(md.includes(content), 'Stale section ' + k)
  for (const [lang, path] of [['zh', 'README.md'], ['en', 'README.en.md']]) {
    assert.ok(read(path).includes(headline(data, lang)), 'Stale generalization results in ' + path)
  }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { tables: { type: 'boolean' }, json: { type: 'boolean' } } })
  const result = analyze(published(), polyRecords())
  if (values.json) console.log(JSON.stringify(result, null, 2))
  else if (values.tables) for (const [k, text] of Object.entries(sections(result))) console.log(k + '\n' + text + '\n')
  else {
    checkDocs(result)
    console.log(headline(result))
    console.log('Both cohorts, the report and both README tables agree.')
  }
}
