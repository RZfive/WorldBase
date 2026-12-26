import { readFileSync } from 'node:fs'

const grades = new Set(['pass', 'tests', 'mode', 'value', 'missing', 'scope', 'source_changed', 'invalid_json'])
export const incompleteReasons = new Set(['length', 'max_tokens', 'budget_exceeded', 'reasoning_deadline_exceeded',
  'max_duration', 'content_filter', 'aborted', 'blocked', 'partial'])
const count = n => Number.isSafeInteger(n) && n >= 0
const name = s => typeof s === 'string' && s.trim() !== '' && !/[\r\n|]/.test(s)

function invalid (row, checkPi) {
  // A worker hitting the wall-clock limit is a scored failure when every
  // request was metered. Transport failures and partial traces stay excluded.
  const timedOut = row.status === 'timeout' && row.elapsedMs >= 180000 && Array.isArray(row.steps)
  const incomplete = row.status === 'incomplete' && incompleteReasons.has(row.stopReason) && Array.isArray(row.steps)
  if (row.failure || (!timedOut && !incomplete && !['ok', 'budget'].includes(row.status))) return '运行异常 ' + row.status
  if (!grades.has(row.grade)) return '判分异常 ' + row.grade
  if ((checkPi || row.maxOutput != null) && (!count(row.maxOutput) || !row.maxOutput)) return '单次输出上限缺失/无效'
  if (checkPi && row.steps === undefined) return '缺少逐请求用量'
  if (row.steps !== undefined) {
    const fields = ['input', 'output', 'cached']
    if (!Array.isArray(row.steps) || row.steps.length !== row.requests ||
        row.steps.some(s => s?.http !== 200 || fields.some(f => !count(s[f])) || !s.input || s.cached > s.input) ||
        fields.some(f => row.steps.reduce((total, s) => total + s[f], 0) !== row[f])) {
      return '逐请求用量不一致'
    }
    if (row.maxOutput != null && row.steps.some(s => s.output > row.maxOutput)) return '单次输出超出上限'
  }
  if (![row.input, row.output, row.cached, row.requests].every(count) ||
      !row.input || !row.requests || row.requests > 10 || row.cached > row.input ||
      !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0) return '用量或耗时缺失/无效'
}

function totals (rows) {
  const sum = field => rows.reduce((n, r) => n + r[field], 0)
  const input = sum('input')
  const cached = sum('cached')
  const tokens = sum('tokens')
  return {
    samples: rows.length, passed: sum('passed'), over: sum('over'),
    tokens, input, cached, output: sum('output'),
    cacheHitRate: input ? cached / input : null,
    uncachedInput: input - cached, netTokens: tokens - cached,
    requests: sum('requests'), elapsedMs: sum('elapsedMs')
  }
}

function comparePi (results, checks) {
  const pi = results.filter(r => r.agent === 'pi')
  for (const [domain, label] of [['office', '办公'], ['coding', '编程']]) {
    if (!pi.some(r => r.domain === domain && r.peer.samples > 0)) checks.push('缺少' + label + '配对样本')
  }
  const pair = pi.find(r => r.domain === 'all')
  if (!pair?.peer.samples) {
    checks.push('没有可配对的 WorldBase 和 Pi 样本')
    return null
  }
  const { wb, peer } = pair
  if (wb.passed <= peer.passed) checks.push('WorldBase 通过数未超过 Pi')
  if (wb.cacheHitRate < peer.cacheHitRate) checks.push('WorldBase 缓存命中率低于 Pi')
  if (wb.tokens * 20 > peer.tokens * 21) checks.push('WorldBase 总 token 超过 Pi 的 105%')
  return {
    samples: peer.samples,
    passed: wb.passed - peer.passed,
    hitRatePoints: 100 * (wb.cacheHitRate - peer.cacheHitRate),
    tokens: wb.tokens - peer.tokens,
    tokensPercent: 100 * (wb.tokens - peer.tokens) / peer.tokens,
    uncachedInput: wb.uncachedInput - peer.uncachedInput
  }
}

// Compare complete attempts only. Keep graded failures (including over-budget
// attempts) in the denominator and cost. An absent row never costs zero.
export function summarize (rows, { checkPi = false } = {}) {
  if (checkPi) rows = rows.filter(r => r?.agent === 'pi' || r?.agent === 'worldbase')
  if (!rows.length) throw new Error('没有评测记录')
  const trials = new Map()
  const agents = new Set()
  const issues = []
  for (const [index, r] of rows.entries()) {
    if (![r?.agent, r?.model, r?.task].every(name) ||
        !['coding', 'office'].includes(r.domain) || !count(r.repeat) || !r.repeat ||
        !count(r.budget) || !r.budget) throw new Error('无效样本标识，记录 ' + (index + 1))
    agents.add(r.agent)
    const key = JSON.stringify([r.model, r.task, r.repeat, r.budget, r.maxOutput ?? null])
    if (!trials.has(key)) trials.set(key, { key, domain: r.domain, byAgent: new Map() })
    const { domain, byAgent } = trials.get(key)
    if (domain !== r.domain) throw new Error('样本领域不一致 ' + key)
    const reason = byAgent.has(r.agent) ? '重复记录' : invalid(r, checkPi)
    if (reason) {
      issues.push(r.agent + ' ' + reason + ' ' + key)
      byAgent.set(r.agent, null) // Never choose the best or latest duplicate.
      continue
    }
    const tokens = r.input + r.output // cached is already included in input
    const over = r.over === true || r.status === 'budget' || r.status === 'timeout' || tokens > r.budget
    byAgent.set(r.agent, { ...r, tokens, over, passed: r.status === 'ok' && !over && r.grade === 'pass' })
  }

  const all = [...trials.values()]
  const checks = []
  for (const { key, byAgent } of all) {
    for (const agent of agents) {
      if (!byAgent.has(agent)) issues.push(agent + ' 缺少样本 ' + key)
    }
    const baseline = byAgent.get('baseline')
    const wb = byAgent.get('worldbase')
    if (baseline && wb) {
      if (baseline.passed && !wb.passed) checks.push('WorldBase 未保持基线通过项 ' + key)
      // A higher cache ratio can still hide more uncached input. Check each
      // matched attempt so savings on other tasks cannot mask a regression.
      const before = baseline.input - baseline.cached
      const after = wb.input - wb.cached
      if (after > before) checks.push('WorldBase 未命中输入超过基线（' + before + ' → ' + after + '）' + key)
    }
  }
  const results = []
  for (const agent of agents) {
    for (const domain of ['coding', 'office', 'all']) {
      const group = all.filter(t => domain === 'all' || t.domain === domain)
      if (!group.length) continue
      const valid = group.filter(t => t.byAgent.get(agent))
      const paired = valid.filter(t => t.byAgent.get('worldbase'))
      const stats = (trials, id) => totals(trials.map(t => t.byAgent.get(id)))
      const peer = stats(paired, agent)
      const wb = stats(paired, 'worldbase')
      results.push({ agent, domain, ...stats(valid, agent), excluded: group.length - valid.length, peer, wb })
      if (agent === 'baseline' && domain === 'all' && agents.has('worldbase')) {
        if (!paired.length) checks.push('没有可配对的 WorldBase 和基线样本')
        else if (wb.tokens * 10 > peer.tokens * 11) checks.push('WorldBase 配对总 token 超过基线的 110%')
      }
    }
  }
  const piDelta = checkPi ? comparePi(results, checks) : undefined
  if (!checkPi && (!agents.has('baseline') || !agents.has('worldbase'))) checks.push('检查需要 baseline 和 worldbase')
  const models = [...new Set(rows.map(r => r.model))]
  const budgets = [...new Set(rows.map(r => r.budget))]
  const maxOutputs = [...new Set(rows.map(r => r.maxOutput ?? null))]
  return { models, budgets, maxOutputs, results, issues, checks, piDelta, ok: !issues.length && !checks.length }
}

export function render ({ models, budgets, maxOutputs, results, issues, checks, piDelta, ok }, check = false) {
  const lines = [
    '模型为 ' + models.join('、') + '，每题预算为 ' + budgets.join('、') + ' token，单次输出上限为 ' +
      maxOutputs.map(n => n == null ? '未指定' : n + ' token').join('、') + '。总 token 包含缓存读和输出。超预算或超时计为失败并保留已核实的消耗。',
    '缓存命中率按累计缓存读除以累计输入计算。未命中输入为输入减去缓存读，扣缓存总量为未命中输入加输出。',
    '配对仅取模型、任务、轮次、预算和单次输出上限相同的有效样本。配对通过列依次列出 WorldBase 通过数、对照通过数、共同样本数。',
    '',
    '| Agent | 领域 | 通过/有效 | 剔除 | 超限 | 总 token | 输入 | 缓存读 | 缓存命中率 | 未命中输入 | 输出 | 扣缓存总量 | 请求 | 累计秒 | 配对通过 | 配对 token 比（WorldBase/对照） |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  ]
  for (const r of results) {
    const { peer, wb } = r
    const paired = r.agent !== 'worldbase' && peer.samples > 0
    const domain = { coding: '编程', office: '办公', all: '合计' }[r.domain]
    const metrics = r.samples ? [
      r.tokens, r.input, r.cached, (100 * r.cacheHitRate).toFixed(2) + '%',
      r.uncachedInput, r.output, r.netTokens, r.requests, (r.elapsedMs / 1000).toFixed(2)
    ] : Array(9).fill('—')
    lines.push('| ' + [
      r.agent, domain, r.passed + '/' + r.samples, r.excluded, r.over, ...metrics,
      paired ? [wb.passed, peer.passed, peer.samples].join(' / ') : '—',
      paired ? (100 * wb.tokens / peer.tokens).toFixed(2) + '%' : '—'
    ].join(' | ') + ' |')
  }
  if (piDelta) {
    const signed = (n, digits = 0) => (n > 0 ? '+' : '') + n.toFixed(digits)
    lines.push('', '### WorldBase 相对 Pi 的变化（' + piDelta.samples + ' 对有效样本）', '',
      '通过数 ' + signed(piDelta.passed) + ' 题，缓存命中率 ' + signed(piDelta.hitRatePoints, 2) + ' 个百分点，' +
      '总 token ' + signed(piDelta.tokens) + '（' + signed(piDelta.tokensPercent, 2) + '%），未命中输入 ' + signed(piDelta.uncachedInput) + ' token。')
  }
  if (issues.length) lines.push('', '### 剔除记录与缺失样本', '', ...issues.map(s => '- ' + s))
  if (check) lines.push('', ok ? '检查通过。' : '检查未通过。', ...checks.map(s => '- ' + s))
  return lines.join('\n')
}

if (process.argv[1] === import.meta.filename) {
  try {
    const [file, flag, extra] = process.argv.slice(2)
    if (!file || (flag && !['--check', '--check-pi'].includes(flag)) || extra) throw new Error('用法 node scripts/agent-matrix/summary.mjs <results.jsonl> [--check|--check-pi]')
    const rows = readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
    const report = summarize(rows, { checkPi: flag === '--check-pi' })
    console.log(render(report, !!flag))
    if (flag && !report.ok) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
