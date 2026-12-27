// A fixed cross-section of the audited runs. Do not automatically substitute
// the newest build or combine suites that reuse tasks or controls.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { audit as additional } from './additional-report.mjs'
import { audit as depth } from './depth-report.mjs'
import { audit as repository } from './extended.mjs'
import { audit as files } from './files.mjs'
import { auditHard } from './hard-report.mjs'
import { audit as maintenance } from './maintenance.mjs'
import { allClients } from './reliability.mjs'
import { audit as series } from './repair-series.mjs'
import { combined as retest } from './retest-opencode.mjs'
import { normalize, repairGroups } from './scorecard.mjs'
import { audit as original } from './unseen-report.mjs'

const names = {
  worldbase: 'WorldBase', pi: 'Pi', opencode: 'OpenCode', zcode: 'ZCode CLI',
  codex: 'Codex CLI', gemini: 'Gemini CLI', kilo: 'Kilo Code', qwen: 'Qwen Code',
  kimi: 'Kimi Code', goose: 'Goose', cline: 'Cline CLI', crush: 'Crush', aider: 'Aider',
}

export function pinned () {
  return [
    normalize('standard', 'c47', allClients('c47', 100).rows),
    normalize('challenge', 'c47', auditHard('c47')),
    normalize('depth', 'c47', depth('c47')),
    normalize('fresh', 'c35', [...original(), ...additional()]),
    normalize('retest', 'c47', retest('c47')),
    normalize('files', 'c38', files()),
    normalize('maintenance', 'c39', maintenance()),
    normalize('paired', 'c46', repository('c46', 'paired')),
    ...repairGroups(series()),
  ]
}

// Each standard task appears once in a domain and once in its source.
const sources = [
  ['coding', 'humaneval', 17, /^he-\d+$/],
  ['coding', 'mbpp', 19, /^mbpp-\d+$/],
  ['coding', 'quixbugs', 8, /^repair-/],
  ['coding', 'project', 4, /^project-/],
  ['coding', 'edit', 2, /^(launcher|routes)$/],
  ['office', 'spreadsheetbench', 26, /^(sheet|extra|cell)-/],
  ['office', 'workflow', 24, /^(ledger$|handoff$|work-|check-|brief-|release-)/],
]

export function sourceFor (task, domain) {
  const matches = sources.filter(([d, , , pattern]) => d === domain && pattern.test(task))
  assert.equal(matches.length, 1, 'Unclassified or ambiguous task ' + task)
  return matches[0][1]
}

function family (task) {
  if (!task.startsWith('sheet-')) return task
  const match = /^(sheet-\d+)-([123])(?:-aligned)?$/.exec(task)
  assert.ok(match, task)
  return match[1]
}

function aggregate (rows) {
  const attempts = rows.flatMap(r => r.attempts)
  assert.ok(rows.length && rows.every(r => r.attempts.length))
  const missing = attempts.filter(a => a.input == null || a.output == null || a.cached == null).length
  const sum = field => attempts.reduce((n, a) => n + a[field], 0)
  const misses = index => rows.filter(r => !r.attempts.at(index).ok).map(r => r.task).sort()
  const missedFirst = misses(0)
  const missedFinal = misses(-1)
  const n = rows.length
  const first = n - missedFirst.length
  const final = n - missedFinal.length
  const requests = sum('requests')
  const input = missing ? null : sum('input')
  const cached = missing ? null : sum('cached')
  const output = missing ? null : sum('output')
  return {
    n, first, final, submissions: attempts.length, requests, missing,
    input, cached, output, tokens: missing ? null : input + output,
    uncached: missing ? null : input - cached,
    hit: input ? (100 * cached / input).toFixed(2) : null,
    missedFirst: missedFirst.join('|'), missedFinal: missedFinal.join('|'),
  }
}

export function capabilities (groups = pinned()) {
  const rows = []
  for (const { id, build, agents, items, tasks } of groups) {
    assert.equal(new Set(agents).size, agents.length)
    assert.equal(items.length, tasks.length * agents.length)
    const domains = ['coding', 'office'].filter(d => items.some(i => i.domain === d))
    const domainByTask = new Map(items.map(i => [i.task, i.domain]))
    for (const agent of agents) {
      assert.ok(Object.hasOwn(names, agent))
      const work = items.filter(i => i.agent === agent)
      assert.deepEqual(work.map(i => i.task).sort(), tasks)
      assert.ok(work.every(i => domains.includes(i.domain) && domainByTask.get(i.task) === i.domain))
      const add = (domain, source, selection) => rows.push({
        suite: id, wbBuild: build, domain, source, agent, ...aggregate(selection),
      })
      for (const domain of domains) add(domain, 'all', work.filter(i => i.domain === domain))
      if (id !== 'standard') continue
      for (const [domain, source, size] of sources) {
        const selected = work.filter(i => sourceFor(i.task, i.domain) === source)
        assert.equal(selected.length, size)
        add(domain, source, selected)
      }
    }
  }
  return rows
}

// A conservative alternative unit for the 12 related spreadsheet variants.
// Keep every other task. This does not estimate statistical independence.
export function variants (standard) {
  assert.equal(standard.id, 'standard')
  const templates = new Map()
  for (const task of standard.tasks.filter(t => t.startsWith('sheet-'))) {
    const key = family(task)
    if (!templates.has(key)) templates.set(key, [])
    templates.get(key).push(task.replace(/-aligned$/, ''))
  }
  assert.equal(templates.size, 4)
  for (const [key, ids] of templates) assert.deepEqual(ids.sort(), [1, 2, 3].map(i => key + '-' + i))
  return standard.agents.map(agent => {
    const items = standard.items.filter(r => r.agent === agent)
    assert.equal(items.length, 100)
    assert.deepEqual(items.map(i => i.task).sort(), standard.tasks)
    const failed = items.filter(i => !i.attempts.at(-1).ok)
    const grouped = new Set(failed.map(r => family(r.task)))
    const allThree = [...templates.keys()].filter(key => !grouped.has(key)).length
    return { agent, allThree, passed: 100 - failed.length, grouped: 92 - grouped.size }
  })
}

export function csv (rows) {
  const keys = Object.keys(rows[0])
  const lines = rows.map(row => keys.map(key => {
    const value = String(row[key] ?? '')
    assert.ok(!/[",\r\n]/.test(value))
    return value
  }).join(','))
  return [keys.join(','), ...lines].join('\n') + '\n'
}

function table (labels, rows) {
  const row = cells => '| ' + cells.join(' | ') + ' |'
  return [row(labels), row(labels.map((_, i) => i ? '---:' : '---')), ...rows.map(row)].join('\n')
}

export function markdown (groups = pinned()) {
  const rows = capabilities(groups)
  const sensitivity = variants(groups.find(g => g.id === 'standard'))
  const clients = id => Object.keys(names).filter(a => rows.some(r => r.suite === id && r.agent === a))
  const find = (id, agent, domain, source = 'all') => rows.find(r =>
    r.agent === agent && r.domain === domain && r.suite === id && r.source === source)
  const number = n => n == null ? '—' : n.toLocaleString('en-US')
  const score = r => (r.first === r.final ? '' : r.first + ' → ') + r.final + '/' + r.n
  const pair = r => [score(r), number(r.tokens), r.hit == null ? '—' : r.hit + '%']
  const dual = id => table(['客户端', '编程', '编程 token', '缓存', '办公', '办公 token', '缓存'],
    clients(id).map(a => [names[a], ...pair(find(id, a, 'coding')), ...pair(find(id, a, 'office'))]))
  const bySource = table(
    ['客户端', 'HumanEval', 'MBPP', 'QuixBugs', '多文件项目', '文件修改', '表格计算', '本地办公'],
    clients('standard').map(a => [names[a], ...sources.map(([d, s]) => score(find('standard', a, d, s)))]))
  const families = table(['客户端', '逐题通过', '三份全对的模板', '每模板只算一组'],
    clients('standard').map(a => {
      const r = sensitivity.find(r => r.agent === a)
      return [names[a], r.passed + '/100', r.allThree + '/4', r.grouped + '/92']
    }))
  const single = id => table(['客户端', '编程', 'token', '缓存', '未命中输入'],
    clients(id).map(a => {
      const r = find(id, a, 'coding')
      return [names[a], ...pair(r), number(r.uncached)]
    }))
  const code = a => find('standard', a, 'coding')
  const office = a => find('standard', a, 'office')
  const diff = (fn, field) => number(Math.abs(fn('worldbase')[field] - fn('pi')[field]))
  const description = [
    '# 编程与办公能力分项对照',
    '[评测首页](../README.md) · [逐题差异](agent-comparison.md) · [分项 CSV](../../docs/evals/agent-capabilities-2026-12-26.csv) · [评分与复算](../METHODOLOGY.md)',
    '在[百题复测](agent-reliability.md)中，WorldBase C47 比 Pi 多通过的 4 题全部来自办公。两者编程均为 48/50，但失分题不同。到了[复杂交付](agent-challenge.md)，两者办公均为 10/10，编程则是 WorldBase 8/10、Pi 10/10。',
    '这里按工作类型重算已经发表的 OpenCode Go `deepseek-v4.1-flash` 记录。各组的构建、预算和修订规则不同，且有重复任务及共用对照。各表独立阅读。箭头左侧为首次提交，右侧为最终结果，未变时只显示一次。编号指 WorldBase 构建。',
    '## 百题复测 C47',
    dual('standard'),
    'WorldBase 在办公题比 Pi 少用 ' + diff(office, 'tokens') + ' 个 token，在编程题多用 ' + diff(code, 'tokens') + ' 个。编程中，只有 WorldBase 通过的两题是 `he-145` 和 `repair-find_first_in_sorted`，只有 Pi 通过的是 `mbpp-56` 和 `mbpp-57`。两端编程未命中输入相差 ' + diff(code, 'uncached') + ' 个，WorldBase 较低。',
    'WorldBase 和 Pi 新跑了百题，其余七款沿用同协议历史成绩。OpenCode 按首次完整计量为 93/100，若首次传输中断计失败则为 92/100。两道办公题的序列化格式存在[不同解释](agent-reliability.md#c47-的百题复测)，放宽两项后 Pi 为 96/100。',
    '### 百题按来源拆分',
    bySource,
    '表格计算采用 SpreadsheetBench 输入的指定列，验收值或文本。[原生工作簿的核对](agent-worksheets.md)单独统计。多文件项目与本地办公任务由本仓库设计。所有公开题都只是选取的子集。[原题来源](../archive/agent-matrix.md) · [后续选题与边界](../archive/agent-history.md)',
    '### 同一模板的三个变体',
    '表格计算中的 12 题来自 4 个模板。下面保留其他 88 题，每个模板只有三份输入都通过才计 1 组。分母从 100 变为 92，WorldBase、Pi 的差距仍是 4 组。这个替代算法用于检查重复变体的影响，其他任务之间也可能相关。',
    families,
    '## 复杂交付 C47',
    dual('challenge'),
    'WorldBase 和 Pi 都在修订后补过一道办公题。WorldBase 的 Forth 与围棋计数在修订后仍失败。编程题上 WorldBase 消耗约 ' + (find('challenge', 'worldbase', 'coding').tokens / find('challenge', 'pi', 'coding').tokens).toFixed(2) + ' 倍的 Pi 用量，缓存命中率也较低。Gemini CLI 在两道编程题缺少完整计量。OpenCode 等七款沿用[历史对照](agent-challenge.md)。',
    '## 多步任务与反馈纠错 C47',
    dual('depth'),
    '[任务与修订规则](agent-depth.md)单列第二轮能获得哪些反馈。WorldBase 和 Pi 都在编程部分补过一道题。',
    '## JavaScript 与工作簿',
    '### 首轮 C35 及补测客户端',
    dual('fresh'),
    '后加入的四款客户端使用[同一套输入和评分规则](../datasets/agent-additional.md)。Cline CLI 和 Crush 的办公部分各缺一次完整计量，编程用量可单独核对。',
    '### 同题复测 C47',
    dual('retest'),
    '[这一轮](agent-unseen.md)只有三款客户端。WorldBase 先前用这些题检查过失败原因，不能把复测当成新题初测。',
    '## 真实仓库与文件处理',
    '### 五个真实问题各跑三轮',
    '下列两份[仓库修复记录](agent-maintenance.md#c47-和-c49-的三轮仓库修复)使用相同的 Pi 和 OpenCode 对照。分母 15 代表 5 个问题各运行 3 次。保留超时及中断。四方都取得完整计量的 12 次另有同题比较。',
    '**WorldBase C47 与对照组**', single('repairsBefore'),
    '**WorldBase C49 与同一对照组**', single('repairsAfter'),
    '### 真实仓库初测 C39', single('maintenance'),
    '### 真实仓库复测 C46', single('paired'),
    '### 文件处理 C38', single('files'),
    '[真实仓库](agent-maintenance.md)和 [BigCodeBench-Hard 文件处理](../datasets/agent-files.md)采用各自的验收规则。这两组较早记录中，Codex CLI 的确切小版本未能逐次确认。客户端版本和运行限制见[方法](../METHODOLOGY.md)。',
    '## 怎样复算',
    'token 为输入与输出总和，包含命中的缓存输入和所有修订。命中率为累计缓存读取量除以累计输入量。未命中输入为输入减缓存读取量。某一分项只要有提交缺少完整计量，该项用量就留空，成绩仍保留。表中用长横线标出空值。',
    'CSV 的 `source=all` 按编程或办公汇总，其他行按百题来源拆分，两层不能相加。`wbBuild` 为对应的 WorldBase 版本，`missing` 是计量不完整的提交数，`hit` 用百分数表示。`missedFirst` 与 `missedFinal` 用竖线分隔未过的任务编号。',
    '```sh\nnode scripts/agent-matrix/capabilities.mjs --csv | cmp - docs/evals/agent-capabilities-2026-12-26.csv\nnode scripts/agent-matrix/capabilities.mjs --markdown | cmp - benchmarks/results/agent-capabilities.md\nnode --test scripts/agent-matrix/capabilities.test.mjs\n```',
  ]
  return description.join('\n\n') + '\n'
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  assert.ok(args.length === 1 && ['--csv', '--markdown'].includes(args[0]), 'use --csv or --markdown')
  process.stdout.write(args[0] === '--csv' ? csv(capabilities()) : markdown())
}
