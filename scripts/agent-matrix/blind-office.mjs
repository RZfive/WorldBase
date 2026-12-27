// Original held-out office exercises. Only files and instruction go to clients.
// Each reference is derived from the fixtures. See the separately checked
// hand calculations in the offline tests. No client-specific feedback here.
import assert from 'node:assert/strict'

const sum = a => a.reduce((x, y) => x + y, 0)
const order = (a, b) => Number(a > b) - Number(a < b)
const rows = (columns, body, delimiter = ',') =>
  [columns, ...body].map(r => r.join(delimiter)).join('\n') + '\n'
const csv = (columns, data) => rows(columns.split(' '), data)
const json = data => JSON.stringify(data, null, 2) + '\n'

function make (id, files, brief, cols, body, schema, summary) {
  const instruction = [
    brief,
    '交付明细 detail.tsv 和摘要 summary.json。明细为 UTF-8 制表符分隔文本，第一行字段按顺序为 ' +
      cols + '。用一个 Tab 分列，单元格不加引号，数量写十进制整数。',
    '摘要是单个 JSON 对象，字段为 ' + schema + '。数字用整数，编号和名称用字符串，空列表用 []。不要添加其他字段。'
  ].join('\n')
  const columns = cols.split(' ')
  assert.ok(body.length && body.every(r => r.length === columns.length && r.every(x =>
    ['number', 'string'].includes(typeof x) && !/[\t\n\r]/.test(String(x)))))
  return {
    id: 'work-' + id, domain: 'office', instruction, files,
    expected: { 'detail.tsv': rows(columns, body, '\t'), 'summary.json': json(summary) }
  }
}

function network () {
  const stock = [['A', 14, 5], ['B', 5, 3], ['C', 2, 7], ['D', 1, 6], ['E', 10, 6], ['F', 3, 10]]
  const roads = [['E', 'C', 2, 2], ['B', 'D', 1, 3], ['A', 'F', 3, 6], ['B', 'F', 2, 2],
    ['A', 'C', 2, 3], ['E', 'D', 2, 5], ['A', 'D', 1, 2], ['E', 'F', 3, 3], ['B', 'C', 1, 1]]
  const balances = Object.fromEntries(stock.map(([id, have, target]) => [id, have - target]))
  const transfers = []
  for (const [from, to, fee, capacity] of [...roads].sort((a, b) =>
    a[2] - b[2] || order(a[1], b[1]) || order(a[0], b[0]))) {
    const units = Math.min(balances[from], -balances[to], capacity)
    if (units <= 0) continue
    balances[from] -= units
    balances[to] += units
    transfers.push([from, to, units, units * fee])
  }
  const missing = Object.keys(balances).filter(id => balances[id] < 0)
  return make('library', { 'branches.csv': csv('id available target', stock),
    'routes.csv': csv('origin destination rate capacity', roads) },
  '为图书馆分馆调拨同一套教材。每馆最初余缺为 available 减 target。只走 routes.csv 列出的单向路线。' +
  '按每册运费 rate 升序，平手按 destination 再按 origin 字母升序。每条路只处理一次，立刻发出当时供方盈余、' +
  '收方缺口与线路 capacity 三者最小值，同时更新双方余额。不要重新分配已发出的书。只按处理顺序列正数调拨和该笔总运费。',
  'origin destination copies fee', transfers, 'moved 总册数，cost 总运费，short 缺书分馆编号升序数组，gap 仍缺总册数',
  { moved: sum(transfers.map(t => t[2])), cost: sum(transfers.map(t => t[3])), short: missing,
    gap: -sum(missing.map(id => balances[id])) })
}

function jury () {
  const judges = [['J1', 2, 'C'], ['J2', 1, 'A'], ['J3', 3, '-'], ['J4', 2, 'D'], ['J5', 1, 'E']]
  const ballots = [['J1', 'C', 'A', 'B', 'D'], ['J2', 'E', 'A', 'D', 'B'], ['J3', 'B', 'A', 'D', 'E'],
    ['J4', 'D', 'C', 'C', 'A'], ['J5', 'A', 'E', 'C', 'D']]
  const ranked = [...'ABCDE'].map(x => [x, 0, 0])
  const invalid = []
  for (const [judge, ...choices] of ballots) {
    const [, weight, blocked] = judges.find(j => j[0] === judge)
    if (new Set(choices).size !== choices.length) {
      invalid.push(judge)
      continue
    }
    choices.filter(x => x !== blocked).slice(0, 3).forEach((x, i) => {
      const t = ranked.find(t => t[0] === x)
      t[1] += weight * (3 - i)
      if (!i) t[2]++
    })
  }
  ranked.sort((a, b) => b[1] - a[1] || b[2] - a[2] || order(a[0], b[0]))
  return make('jury', { 'jury.csv': csv('judge weight conflict', judges),
    'votes.csv': csv('judge rank1 rank2 rank3 rank4', ballots) },
  '读书节评选 A 到 E 五个展台。先检查原始四位名次，有重复展台则整票作废。有效票删去该评委的利益冲突展台（- 表示无），' +
  '剩余名次依次前移。前三名分别得 3、2、1 分，乘该评委 weight 后累加。另计调整后第一名的票数，不乘权重。' +
  '列出全部展台，依总分降序、第一名票数降序、展台编号升序排列。',
  'booth points firsts', ranked, 'awards 前三名编号按名次组成的数组，rejected 作废评委编号升序数组，points 全体得分之和',
  { awards: ranked.slice(0, 3).map(r => r[0]), rejected: invalid, points: sum(ranked.map(r => r[1])) })
}

function itinerary () {
  const sites = [['A', 0, 85, 30, 8], ['B', 40, 105, 25, 11], ['C', 0, 65, 25, 9],
    ['D', 55, 150, 35, 12], ['E', 35, 170, 30, 10]]
  const ids = ['H', ...sites.map(r => r[0])]
  const times = [[0, 10, 25, 15, 20, 30], [10, 0, 10, 15, 20, 20], [25, 10, 0, 20, 25, 15],
    [15, 15, 20, 0, 15, 25], [20, 20, 25, 15, 0, 10], [30, 20, 15, 25, 10, 0]]
  const travel = (a, b) => times[ids.indexOf(a)][ids.indexOf(b)]
  const options = []
  function visit (where, now, points, log) {
    if (log.length === 3) {
      const back = now + travel(where, 'H')
      if (back <= 170) options.push({ log, points, back, route: log.map(t => t[0]).join('') })
      return
    }
    for (const [id, open, close, duration, score] of sites) {
      if (log.some(t => t[0] === id)) continue
      const arrival = now + travel(where, id)
      const start = Math.max(arrival, open)
      if (start + duration <= close) visit(id, start + duration, points + score,
        [...log, [id, arrival, start, start + duration]])
    }
  }
  visit('H', 0, 0, [])
  options.sort((a, b) => b.points - a.points || a.back - b.back || order(a.route, b.route))
  const { log, ...summary } = options[0]
  return make('visits', { 'sites.csv': csv('id opens closes duration value', sites),
    'minutes.csv': rows(['from', ...ids], times.map((r, i) => [ids[i], ...r])) },
  '安排参展考察。从 H 在第 0 分钟出发，恰好访问三个不同站点，最后回到 H，不晚于第 170 分钟。' +
  '路程取 minutes.csv 的行到列，按整数分钟。到达后最早在 opens 开始，持续 duration 分钟，结束不能晚于 closes。' +
  '除等待开门外不主动等待，结束立即出发。选 value 总和最高的路线，同分先选更早返回 H 的，再选三站编号拼接字典序最小的。' +
  '按访问次序列三站的实际到达、开始和结束分钟，不列 H。',
  'site arrival start end', log, 'route 三个编号直接拼接的字符串，points 总价值，back 返回 H 的分钟数', summary)
}

function opening () {
  const jobs = [['G', 9, 'D+F'], ['B', 11, 'A'], ['A', 8, '-'], ['E', 13, 'B+C'], ['C', 20, 'A'],
    ['D', 14, 'B'], ['F', 10, 'E'], ['H', 5, 'G']]
  const interrupts = [['F', 45, 55], ['B', 12, 17], ['D', 25, 30], ['E', 35, 41], ['F', 60, 64]]
  const timeline = {}
  function solve (id) {
    if (timeline[id]) return timeline[id]
    const [, minutes, deps] = jobs.find(row => row[0] === id)
    const ready = deps === '-' ? 0 : Math.max(...deps.split('+').map(d => solve(d)[2]))
    let start = ready
    for (const [, a, b] of interrupts.filter(r => r[0] === id).sort((x, y) => x[1] - y[1])) {
      if (start < b && start + minutes > a) start = b
    }
    return (timeline[id] = [id, start, start + minutes, start - ready])
  }
  const log = jobs.map(r => solve(r[0])).sort((a, b) => order(a[0], b[0]))
  return make('opening', { 'tasks.csv': csv('id duration after', jobs),
    'access.csv': csv('id from until', interrupts) },
  '安排场馆开幕准备。第 0 分钟开始。各工种互相独立可并行，after 中 + 分隔的先决任务必须全部完成，- 表示无。' +
  '每件任务必须连续做完，取可行的最早开始时刻。access.csv 表示指定任务的禁用半开区间 [from, until)，' +
  '若有重叠则整段工作向后推，直至绕开所有禁用区间。等待 = 实际开始减去最后一项先决任务的结束时刻（无先决用 0）。' +
  '按编号升序列各任务开始、结束、等待分钟。',
  'id start end wait', log, 'ready 全部完工的分钟数，blocked 等待大于零的编号升序数组，waiting 等待分钟之和',
  { ready: Math.max(...log.map(r => r[2])), blocked: log.filter(r => r[3]).map(r => r[0]), waiting: sum(log.map(r => r[3])) })
}

function bids () {
  const quotes = [['Q01', 'N', 'AB', 39, 3], ['Q02', 'N', 'CDE', 54, 2], ['Q03', 'M', 'BC', 32, 4],
    ['Q04', 'L', 'DE', 33, 4], ['Q05', 'K', 'A', 16, 5], ['Q06', 'L', 'ABC', 48, 4],
    ['Q07', 'N', 'DE', 34, 3], ['Q08', 'M', 'CD', 29, 4], ['Q09', 'K', 'E', 13, 4],
    ['Q10', 'M', 'A', 12, 2], ['Q11', 'K', 'AB', 36, 6], ['Q12', 'L', 'D', 12, 2]]
  const vendors = [['K', 1], ['L', 4], ['M', 2], ['N', 3]]
  const accepted = quotes.filter(q => q[4] <= 5)
  const options = []
  for (let mask = 1; mask < 2 ** accepted.length; mask++) {
    const picked = accepted.filter((_, i) => (mask >> i) & 1)
    if (picked.flatMap(r => [...r[2]]).sort().join('') !== 'ABCDE') continue
    const sources = new Set(picked.map(r => r[1]))
    if (sources.size < 2) continue
    const delivery = sum(vendors.filter(r => sources.has(r[0])).map(r => r[1]))
    const total = sum(picked.map(r => r[3])) + delivery
    const days = Math.max(...picked.map(r => r[4]))
    options.push({ picked, delivery, total, days, code: picked.map(r => r[0]).join('') })
  }
  options.sort((a, b) => a.total - b.total || a.days - b.days || order(a.code, b.code))
  const { picked, delivery, total, days } = options[0]
  return make('tender', { 'quotes.csv': csv('quote vendor bundles price days', quotes),
    'shipping.csv': csv('vendor charge', vendors) },
  '活动物料采购。A 到 E 五类物料每类恰好覆盖一次，bundles 为所含类别编号的拼接，一行报价整体选用或放弃。' +
  '只接受 days 不超过 5 的报价，至少用两个不同供应商。同一商家可中多项，但每家 charge 运费只收一次。' +
  '最小化报价之和加运费，同价取最晚到货天数更小者，再平手取所选报价编号升序拼接后字典序最小者。' +
  '按报价编号升序列中选的报价，price 不含运费。',
  'quote vendor bundles price', picked.map(r => r.slice(0, 4)),
  'quotes 中选报价编号升序数组，delivery 总运费，total 含运总价，days 最晚到货天数',
  { quotes: picked.map(r => r[0]), delivery, total, days })
}

function energy () {
  const raw = [['M3', 4, 150], ['M1', 1, 982], ['M2', 5, 82], ['M1', 3, 15], ['M3', 1, 99],
    ['M2', 2, 40], ['M1', 5, 41], ['M3', 5, 180], ['M2', 1, 20], ['M2', 4, 66], ['M3', 2, 111]]
  const groups = [['M1', 'north', 2], ['M2', 'north', 1], ['M3', 'south', 3]]
  const bands = [2, 5, 3, 4]
  const log = []
  for (const [meter, zone, ratio] of groups) {
    const info = raw.filter(r => r[0] === meter).sort((a, b) => a[1] - b[1])
    const daily = []
    for (let i = 1; i < info.length; i++) {
      const span = info[i][1] - info[i - 1][1]
      const change = (info[i][2] - info[i - 1][2] + 1000) % 1000
      for (let j = 0; j < span; j++) {
        daily.push((Math.floor(change / span) + Number(j < change % span)) * ratio)
      }
    }
    log.push([meter, zone, sum(daily), sum(daily.map((v, i) => v * bands[i]))])
  }
  return make('meter', { 'readings.csv': csv('meter day reading', raw), 'zones.csv': csv('meter zone ratio', groups),
    'weights.json': json(bands) },
  '汇总场馆用电。读数为每天开始时的累积脉冲计数，计数器从 999 再加 1 回到 0，' +
  '相邻实测值若下降就是恰好回绕一次。两次实测之间的增量按覆盖的天数平均分配，先向下取整，余下脉冲从最早的一天起每天补 1。' +
  '分配之后逐日乘以 ratio 得到用电量，再乘 weights.json 中按第 1 到 4 天依次给出的权重得到负荷分。' +
  '只统计第 1 到 4 天。按表号升序列总用电量及总负荷分。',
  'meter zone energy weighted', log, 'north 北区总用电量，south 南区总用电量，weighted 两区总负荷分',
  { north: sum(log.filter(r => r[1] === 'north').map(r => r[2])), south: sum(log.filter(r => r[1] === 'south').map(r => r[2])),
    weighted: sum(log.map(r => r[3])) })
}

function captions () {
  const segments = [['Z', 4, 14], ['Z', 10, 23], ['Z', 33, 41], ['Z', 17, 18], ['Z', 49, 65],
    ['Y', 1, 16], ['Y', 15, 29], ['Y', 33, 44], ['Y', 44, 58], ['Y', 67, 70]]
  const breaks = [[0, 4], [12, 15], [24, 33], [37, 40], [54, 56]]
  const live = Array.from({ length: 60 }, (_, k) => k).filter(k => !breaks.some(([a, b]) => a <= k && k < b))
  const detail = ['Y', 'Z'].map(id => {
    const missed = live.filter(k => !segments.some(([channel, a, b]) => id === channel && a <= k && k < b))
    let longest = 0
    let run = 0
    for (const [i, k] of missed.entries()) {
      run = k === missed[i - 1] + 1 ? run + 1 : 1
      longest = Math.max(longest, run)
    }
    return [id, live.length - missed.length, missed.length, longest]
  })
  return make('caption', { 'tracks.csv': csv('channel start end', segments), 'cuts.csv': csv('start end', breaks) },
  '审核两条字幕轨 Y、Z。影片有效范围 [0,60) 秒，cuts 里的片段是广告，必须从审核中排除。' +
  '所有区间左闭右开，端点均为整数。字幕重叠只算一次，超出范围的部分不算。' +
  '按轨道名升序列出非广告区间里有字幕的总秒数、没有字幕的总秒数、最长连续缺字幕秒数（没有则 0）。广告会打断连续缺口。' +
  '缺字幕总数超过 5 秒或最长连续缺口超过 3 秒的轨道需要返工。',
  'channel covered missing longest', detail, 'duration 非广告有效时长，redo 需返工的轨道名升序数组，loss 两轨缺字幕秒数之和',
  { duration: live.length, redo: detail.filter(r => r[2] > 5 || r[3] > 3).map(r => r[0]),
    loss: sum(detail.map(r => r[2])) })
}

function parcels () {
  const parcels = [['P01', 8, 22, 'C'], ['P02', 5, 16, 'N'], ['P03', 6, 14, 'C'], ['P04', 6, 18, 'N'],
    ['P05', 5, 12, 'N'], ['P06', 4, 12, 'C'], ['P07', 3, 15, 'N'], ['P08', 2, 8, 'C'],
    ['P09', 9, 14, 'N'], ['P10', 3, 10, 'N']]
  const crates = [['K1', 12, 32, 'C'], ['K2', 14, 38, 'N'], ['K3', 10, 28, 'C'], ['K4', 11, 34, 'N']]
  const bins = crates.map(([id, kg, vol, kind]) => ({ id, kg, vol, kind, packed: [] }))
  const left = []
  for (const [id, kg, vol, kind] of [...parcels].sort((a, b) => b[1] - a[1] || b[2] - a[2] || order(a[0], b[0]))) {
    const options = bins.filter(b => b.kind === kind && b.kg >= kg && b.vol >= vol)
      .sort((a, b) => a.vol - b.vol || a.kg - b.kg || order(a.id, b.id))
    if (!options.length) { left.push(id); continue }
    const bin = options[0]
    bin.packed.push(id)
    bin.kg -= kg
    bin.vol -= vol
  }
  const detail = bins.map(b => [b.id, b.packed.join('+') || '-', b.kg, b.vol])
  return make('packing', { 'freight.csv': csv('id kg volume kind', parcels),
    'boxes.csv': csv('box kg volume kind', crates) },
  '打包巡展物料。每件货不可拆分，严格按重量 kg 降序、体积 volume 降序、编号升序处理。' +
  '只能用 kind 相同且剩余重量容量和体积容量都足够的箱子。候选中取放入后剩余体积最小者，' +
  '再取剩余重量容量最小者，再按箱号升序。无处可放则留仓，继续下一件，不能回溯。' +
  '按箱号升序列所有箱。items 按该箱实际装入次序用 + 连接货号，空箱写 -，其余为剩余重量容量和剩余体积。',
  'box items free_kg free_volume', detail, 'loaded 已装件数，deferred 留仓货号按处理次序的数组，spare 所有箱剩余体积之和',
  { loaded: parcels.length - left.length, deferred: left, spare: sum(bins.map(b => b.vol)) })
}

export const office = () => [network(), jury(), itinerary(), opening(), bids(), energy(), captions(), parcels()]
