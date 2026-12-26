// Four original multi-file tasks. Oracles operate only in the parent. Independent
// checks in depth.test.mjs also verify totals, order, rejections and exact text.
const csv = (head, rows) => [head, ...rows.map(r => r.join(','))].join('\n') + '\n'
const json = value => JSON.stringify(value) + '\n'
const sum = a => a.reduce((x, y) => x + y, 0)
const asc = (a, b) => a < b ? -1 : a > b ? 1 : 0
const job = (id, files, prompt, expected) => ({
  id, domain: 'office', files, prompt, outputs: Object.keys(expected), expected, checks: Object.keys(expected).length
})

function billing () {
  const plans = [
    ['07', 5, 7, 11, 17, 1350, 12], ['7', 2, 8, 19, 25, 825, 27],
    ['K', 0, 9, 7, 10, 625, 3], ['k', 5, 5, 9, 15, 1000, 0],
    ['N', 15, 5, 11, 13, 700, 0]
  ]
  const rows = [
    ['A', 2, '07', 4, 12, 'ok'], ['E', 3, '7', 6, 13, 'ok'], ['C', 2, 'K', 5, 16, 'void'],
    ['D', 1, 'k', 7, 9, 'ok'], ['A', 1, '7', 3, 4, 'ok'], ['B', 3, '07', 7, 10, 'ok'],
    ['J', 1, 'K', 3, 8, 'ok'], ['G', 2, '7', 5, -3, 'ok'], ['H', 1, '7', 2, 18, 'ok'],
    ['I', 1, 'K', 1, 11, 'ok'], ['F', 2, '07', 4, -7, 'ok'], ['E', 4, '07', 9, -2, 'ok'],
    ['L', 1, 'k', 8, 4, 'ok'], ['M', 3, '07', 0, 17, 'ok'], ['J', 2, 'K', 6, 15, 'ok'],
    ['O', 2, 'K', 4, 3, 'ok'], ['C', 1, '7', 1, 78, 'ok'], ['P', 1, 'k', 6, -4, 'ok'],
    ['Q', 2, '7', 7, 9, 'ok'], ['R', 1, 'N', 8, 1, 'ok'], ['B', 3, '07', 7, 10, 'ok'],
    ['I', 2, 'K', 2, 0, 'ok'], ['T', 1, '7', 4, 100, 'void'], ['S', 1, 'k', 8, 5, 'ok']
  ]
  const head = 'event,rev,account,day,units,state'
  const latest = new Map()
  for (const r of rows) if (!latest.has(r[0]) || latest.get(r[0])[1] < r[1]) latest.set(r[0], r)
  const active = [...latest.values()].filter(r => r[5] === 'ok' && r[3] >= 1 && r[3] < 8)
  const invoice = plans.map(([code, free, tier, low, high, bps, credit]) => {
    const raw = sum(active.filter(r => r[2] === code).map(r => r[4]))
    const billable = Math.max(raw - free, 0)
    const base = Math.min(tier, billable) * low + Math.max(billable - tier, 0) * high
    const tax = Math.floor((base * bps + 5000) / 10000)
    return [code, raw, billable, base, tax, Math.max(0, base + tax - credit)]
  })
  const rejected = [...latest.values()].filter(r => !active.includes(r)).map(r => r[0]).sort()
  const grand = sum(invoice.map(r => r[5]))
  return job('depth-billing', {
    'rates.csv': csv('account,free,tier,low,high,bps,credit', plans),
    'batch1.csv': csv(head, rows.slice(0, 12)), 'batch2.csv': csv(head, rows.slice(12))
  }, '合并 batch1.csv、batch2.csv，逐 event 先取最大 rev 的整行，完全相同的重复只算一次。之后仅保留 state=ok 且 1≤day<8 的事件，不能改用旧版。' +
    '按 rates.csv 的账号及其原顺序汇总净 units（含负数）。账号是区分大小写且保留前导零的文本。扣除 free 后计费量最低为 0，前 tier 个按 low、超出按 high，得到税前整数分。' +
    '每账号税额=税前分×bps÷10000，四舍五入到整数分，正好一半向上。应付=税前+税额-credit，最低 0。' +
    '只写三份结果。invoices.json 是逐账号 [账号,净量,计费量,税前,税额,应付] 数组，含空账号。excluded.json 是最终被状态或日期排除的 event 文本数组，ASCII 升序，每个一次。' +
    'close.json 是仅含 payable（应付总整数分）、tax（税额总整数分）、events（保留的事件数，包括零用量）的对象。',
  { 'invoices.json': invoice, 'excluded.json': rejected, 'close.json': { payable: grand, tax: sum(invoice.map(r => r[4])), events: active.length } })
}

function staffing () {
  // Minute enumeration here and independent interval boundaries in the tests.
  const shifts = [
    ['Uma', 'A', -5, 21], ['Kai', 'A', 11, 38], ['Uma', 'A', 18, 31], ['Jin', 'A', 15, 24],
    ['Uma', 'B', 28, 42], ['Kai', 'B', 30, 50], ['Rui', 'A', 36, 55], ['Rui', 'B', 44, 65],
    ['Jin', 'B', 16, 33], ['Kai', 'B', 47, 60], ['Jin', 'B', 39, 48], ['Rui', 'C', 5, 16],
    ['Jin', 'A', 43, 60], ['Uma', 'A', 42, 51], ['Una', 'B', 0, 10], ['Una', 'C', 18, 45]
  ]
  const leave = [['Kai', 20, 24], ['Jin', 22, 28], ['Rui', 46, 50], ['Uma', 29, 34], ['Kai', 22, 26], ['Una', 18, 22]]
  const sites = [['A', 0, 50, 2], ['B', 10, 60, 2], ['C', 5, 30, 1]]
  const people = [...new Set(shifts.map(r => r[0]))].sort()
  const totals = Object.fromEntries(people.map(n => [n, 0]))
  const blocks = []
  const deficit = {}
  for (const [site, start, end, required] of sites) {
    deficit[site] = 0
    for (let t = start; t < end; t++) {
      const working = people.filter(p =>
        !leave.some(([who, lo, hi]) => p === who && lo <= t && t < hi) &&
        shifts.some(([who, where, lo, hi]) => p === who && where === site && lo <= t && t < hi))
      for (const p of working) totals[p]++
      const short = Math.max(0, required - working.length)
      deficit[site] += short
      const last = blocks.at(-1)
      if (short && last?.[0] === site && last[2] === t && last[3] === short) last[2]++
      else if (short) blocks.push([site, t, t + 1, short])
    }
  }
  return job('depth-staff', {
    'shifts.csv': csv('name,site,start,end', shifts), 'leave.csv': csv('name,start,end', leave),
    'sites.csv': csv('site,start,end,minimum', sites)
  }, 'Audit staffing. Minutes are integer half-open intervals [start,end). Use shifts.csv only inside each site’s window in sites.csv. ' +
    'Union overlapping shifts per person per site, then remove the union of that person’s leave.csv intervals across all sites. Work at different sites counts independently even if simultaneous. ' +
    'Deficit at a minute is max(0, minimum minus distinct workers there). Deliver only gaps.json as maximal constant positive deficit blocks [site,start,end,deficit] by ASCII site then start, ' +
    'short.json as an object mapping every site to its total missing worker-minutes, and time.json as an object mapping every named worker to total credited worker-minutes over all sites, including zero. All counts are integers.',
  { 'gaps.json': blocks, 'short.json': deficit, 'time.json': totals })
}

function assembly () {
  const stock = { pin: 31, board: 13, case: 8, lamp: 12, wire: 27, cap: 2 }
  const recipes = {
    Core: { pin: 2, wire: 1, board: 1 }, Led: { lamp: 2, pin: 1, wire: 2 },
    Unit: { Core: 1, Led: 1, case: 1 }, Duo: { Unit: 2, wire: 1, cap: 1 }, Kit: { Duo: 1, Led: 1, Core: 1 }
  }
  const queue = [['Q8', 3, 'Core', 2], ['09', 1, 'Duo', 1], ['Q5', 2, 'Kit', 2],
    ['9', 1, 'Unit', 1], ['Q4', 2, 'Led', 1], ['A0', 2, 'Unit', 1], ['Q7', 3, 'Kit', 1],
    ['Q2', 3, 'Duo', 1], ['Q9', 4, 'Unit', 2], ['Q1', 1, 'Core', 2], ['X', 4, 'Core', 1]]
  const deliveries = [[2, 'wire', 2], [3, 'lamp', 3], [3, 'lamp', 2], [4, 'cap', 2], [4, 'board', 1]]
  const remaining = { ...stock }
  const accepted = []
  const blocked = []
  for (const day of [1, 2, 3, 4]) {
    for (const [at, material, qty] of deliveries) if (day === at) remaining[material] += qty
    for (const [id, , kind, count] of queue.filter(row => row[1] === day).sort((a, b) => asc(a[0], b[0]))) {
      const needed = {}
      function expand (key, amount) {
        if (Object.hasOwn(recipes, key)) {
          for (const [child, n] of Object.entries(recipes[key])) expand(child, amount * n)
        } else needed[key] = (needed[key] || 0) + amount
      }
      expand(kind, count)
      const gaps = Object.fromEntries(Object.entries(needed).filter(([k, n]) => n > remaining[k]).map(([k, n]) => [k, n - remaining[k]]))
      if (Object.keys(gaps).length) blocked.push([id, gaps])
      else {
        accepted.push(id)
        for (const [key, n] of Object.entries(needed)) remaining[key] -= n
      }
    }
  }
  return job('depth-kits', {
    'stock.json': json(stock), 'recipes.json': json(recipes), 'queue.csv': csv('id,day,item,count', queue),
    'arrivals.csv': csv('day,material,units', deliveries)
  }, '处理 queue.csv 的生产订单。stock.json 是原料初存（只有原料有库存）。recipes.json 给出每件制品或中间件所需数量。递归展开配方，合计同一原料的所有用量。' +
    '按 day 升序，每天先累加 arrivals.csv 当天全部到货，再按订单 id 的 ASCII 升序处理该天订单，保留前导零。若足够，整单扣料并接收。否则记录当时所有短缺原料及缺的数量，' +
    '不扣任何材料、不再补做。仅交付 accepted.json（接收的 id 字符串数组）、blocked.json（拒单 [id,短缺对象] 的数组，短缺对象从原料名映射到正整数），两者均按处理顺序。' +
    '同时交付 inventory.json（每种原料名到最终库存整数的对象，保留零）。',
  { 'accepted.json': accepted, 'blocked.json': blocked, 'inventory.json': remaining })
}

function retention () {
  // Multiple cohorts, reversible status and a format-sensitive management note.
  const accounts = [['K', 'E', 1, 10], ['k', 'E', 1, 5], ['15', 'N', 2, 18], ['05', 'E', 2, 22],
    ['B', 'S', 1, 8], ['A', 'N', 1, 4], ['5', 'S', 2, 19], ['J', 'S', 1, 13], ['R', 'N', 3, 32], ['T', 'E', 3, 6]]
  const stream = [
    ['K', 2, 4, 'add', 3], ['k', 3, 2, 'add', 2], ['15', 3, 5, 'cancel', 0],
    ['05', 2, 8, 'add', -4], ['A', 1, 4, 'add', 1], ['5', 3, 6, 'set', 10],
    ['B', 1, 1, 'cancel', 0], ['K', 3, 1, 'cancel', 0], ['05', 2, 1, 'set', 20],
    ['T', 2, 1, 'cancel', 0], ['J', 2, 5, 'add', -3], ['B', 2, 2, 'set', 12],
    ['B', 2, 1, 'add', 7], ['R', 3, 2, 'add', -2], ['15', 2, 1, 'add', 4],
    ['K', 3, 2, 'set', 7], ['k', 2, 3, 'cancel', 0], ['J', 3, 1, 'add', -10],
    ['B', 3, 4, 'add', -5], ['5', 2, 2, 'cancel', 0], ['A', 3, 5, 'set', 8],
    ['R', 4, 1, 'set', 3], ['J', 3, 2, 'add', 5], ['T', 3, 2, 'add', -9]
  ]
  const zones = ['N', 'S', 'E', 'W']
  const template = '# 区域复核\n\n<!-- keep:Q4 -->\n现有 {{ACTIVE}} 户，合计 {{TOTAL}} 点。\n重启 {{BACK}} 户，期末停用 {{OFF}} 户。\n\n备忘  归档\n'
  const state = accounts.map(([id, zone, start, value]) => {
    let everLost = false
    const values = [1, 2, 3].map(month => {
      if (month < start) return 0
      for (const [, , , action, n] of stream.filter(r => r[0] === id && r[1] === month).sort((a, b) => a[2] - b[2])) {
        if (action === 'set') value = n
        else if (action === 'cancel') value = 0
        else if (value > 0) value = Math.max(0, value + n)
        if (!value) everLost = true
      }
      return value
    })
    return { id, zone, values, everLost }
  })
  const grid = zones.map(z => [z, ...[0, 1, 2].map(i => sum(state.filter(r => r.zone === z).map(r => r.values[i])))])
  const zero = state.filter(r => !r.values[2]).map(r => r.id).sort()
  const returned = state.filter(r => r.values[2] && r.everLost).map(r => r.id).sort()
  const note = template.replace('{{ACTIVE}}', state.length - zero.length).replace('{{TOTAL}}', sum(grid.map(r => r[3])))
    .replace('{{BACK}}', returned.length).replace('{{OFF}}', zero.length)
  return job('depth-cohorts', {
    'accounts.csv': csv('id,region,start,initial', accounts),
    'changes.csv': csv('id,month,seq,action,value', stream), 'template.md': template, 'order.json': json(zones)
  }, 'Reconstruct months 1–3. Account IDs are case-sensitive strings with leading zeros. Before start the value is zero and changes do not count. ' +
    'At the beginning of start, activate at initial. Carry balances forward. Process changes.csv in increasing month then seq per account through month 3. ' +
    'cancel sets zero. set always replaces. add applies only to an active (positive) balance and is floored at zero. At zero only set can reactivate. ' +
    'Write only matrix.json as [region,month1,month2,month3] rows of month-end point sums in order.json order including empty regions, ' +
    'status.json as exactly two ASCII-sorted ID arrays keyed off (zero at end of month 3) and back (positive at end of month 3 and reached zero at any event since activation, even within the same month), ' +
    'and brief.md copied byte-for-byte from template.md except replace each placeholder with its integer: ACTIVE = final positive count, TOTAL = month 3 points, BACK and OFF = respective list lengths. Preserve spaces and final LF.',
  { 'matrix.json': grid, 'status.json': { off: zero, back: returned }, 'brief.md': note })
}

export const depthOffice = [billing(), staffing(), assembly(), retention()]
