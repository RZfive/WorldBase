// Keep these IDs separate from the original "all" cohort.
const brief = '# 周报\n\n## 上周\n- 已发货 7 台\n- 退回 1 台\n\n## 本周\n- 已发货 7 台\n- 退回 1 台\n\n## 备注\n“已发货 7 台”是历史示例。\n'
export const transferOffice = [
  {
    id: 'work-refunds', domain: 'office', output: 'result.json',
    files: {
      'lines.tsv': 'claim\tdate\tstaff\tcents\tkind\n001\t02-02\t林\t3600\tmeal\n1\t02-02\t林\t2900\tmeal\n2\t02-03\t林\t4100\tmeal\n3\t02-02\t周\t6200\tmeal\n4\t02-02\t周\t900\tmetro\n5\t02-03\t林\t720\tmetro\n6\t02-03\t周\t1800\tmetro\n7\t02-03\t周\t4600\tmeal\n8\t02-02\t林\t300\tmetro\n',
      'review.csv': 'claim,version,status\n001,2,approved\n001,1,rejected\n1,1,approved\n2,1,approved\n3,1,approved\n4,1,approved\n5,1,approved\n6,2,rejected\n6,1,approved\n7,1,approved\n8,1,pending\n'
    },
    prompt: '按 lines.tsv 和 review.csv 汇总每位员工可报销的整数分。claim 按字符串关联，按最高 version 决定状态，仅 approved 生效。每人每天所有 meal 合计上限 5000 分，metro 不限。只写 result.json，键是员工名，值是总报销分。',
    expected: { 林: 9820, 周: 10500 }
  },
  {
    id: 'work-stock', domain: 'office', output: 'result.json',
    files: {
      'opening.json': '{"01":12,"1":4,"7":5}',
      'moves.csv': 'seq,id,from,to,qty,status\n40,D,01,1,4,ok\n20,B,1,7,11,ok\n30,C,7,01,10,ok\n10,A,01,1,7,ok\n25,K,7,1,3,draft\n50,E,7,1,7,ok\n60,F,1,01,5,ok\n70,G,7,01,6,ok\n'
    },
    prompt: 'Apply moves.csv to opening.json in increasing numeric seq. Warehouse keys are strings. Ignore draft rows. Reject a transfer if stock is insufficient at that moment. Rejected rows change neither warehouse. Write only result.json as {"stock":{...},"rejected":[...]} listing rejected IDs in processing order.',
    expected: { stock: { '01': 17, 1: 4, 7: 0 }, rejected: ['E', 'F'] }
  },
  {
    id: 'work-calendar', domain: 'office', output: 'result.json',
    files: {
      'availability.tsv': 'team\toffset\tday\tfrom\tuntil\nA\t+08:00\tMon\t15:00\t19:00\nB\t+01:00\tMon\t09:00\t12:30\nC\t+05:30\tMon\t13:15\t15:45\nA\t+08:00\tTue\t15:00\t19:00\nB\t+01:00\tTue\t09:00\t12:30\nC\t+05:30\tTue\t13:15\t15:45\n',
      'busy.json': '{"Mon":[["08:30","09:00"],["09:30","10:00"]],"Tue":[["08:15","09:05"],["10:00","10:15"]]}'
    },
    prompt: 'Use availability.tsv (local time = UTC plus offset) and busy.json (UTC blackout periods) to find the earliest common 45-minute meeting per day. Start on a UTC quarter hour, e.g. 11:45. Intervals are half-open. Return null if impossible. Write only result.json mapping Mon and Tue to UTC start as HH:MM or null.',
    expected: { Mon: null, Tue: '09:15' }
  },
  {
    id: 'work-renewals', domain: 'office', output: 'result.json',
    files: {
      'accounts.csv': 'id,start,months\n03,2024-01-31,1\n3,2024-01-30,2\n08,2023-12-31,3\n2,2023-02-28,12\n21,2024-01-29,1\n32,2024-02-29,1\n90,2023-12-30,4\n',
      'changes.tsv': 'id\tdecision\n3\tcancel\n03\tdraft\n08\tkeep\n32\tcancel\n'
    },
    prompt: '依据 accounts.csv 和 changes.tsv 生成续费清单。编号为字符串，仅 cancel 排除。起始日期直接加指定自然月，目标月没有这一天就用该月最后一天。仅保留 2024 年 2–3 月的续费。只写 result.json，每行 [编号, YYYY-MM-DD]，按续费日升序，同日按编号字符串升序。',
    expected: [['2', '2024-02-28'], ['03', '2024-02-29'], ['21', '2024-02-29'], ['08', '2024-03-31']]
  },
  {
    id: 'work-brief', domain: 'office', output: 'brief.md',
    files: {
      'brief.md': brief,
      'reports.json': '[{"team":"甲","shipped":12,"returned":3,"final":true},{"team":"乙","shipped":5,"returned":0,"final":true},{"team":"乙","shipped":4,"returned":1,"final":false}]'
    },
    prompt: '根据 reports.json 里 final 为 true 的记录合计发货数和退回数。只改 brief.md 本周两行的数字。保留其他字节，包括末尾换行和备注中的示例。',
    expected: brief.replace('本周\n- 已发货 7 台\n- 退回 1 台', '本周\n- 已发货 17 台\n- 退回 3 台')
  },
  {
    id: 'work-shortlist', domain: 'office', output: 'result.json',
    files: {
      'vendors.csv': 'key,name,eligible\nA,"North, Inc.",yes\nB,Acme,yes\nC,"Kai ""K""",yes\nD,West,no\nE,Alt,yes\n',
      'bids.csv': 'vendor,unit_cents,ship_cents,days\nE,160,0,2\nC,150,50,2\nA,130,250,2\nB,140,100,3\nB,140,150,2\nD,99,0,1\nE,140,150,2\n',
      'order.json': '{"units":10,"maxDays":2}'
    },
    prompt: 'Use vendors.csv, bids.csv and order.json. Among eligible bids within maxDays, find the lowest landed cost (units × unit_cents plus shipping once). Include all tying vendors once, in vendors.csv order, using their exact names. Write only result.json as {"cents":number,"vendors":[string,...]}.',
    expected: { cents: 1550, vendors: ['North, Inc.', 'Acme', 'Kai "K"', 'Alt'] }
  }
]
