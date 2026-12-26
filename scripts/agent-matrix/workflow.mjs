// C16 was built before these four tasks. Hidden expectations never enter
// the client workspace. Keep workflow results separate from the 62 tasks.
const page = [
  '# 机房更新', '', '## 归档', '区间 2026-10-01', '未处理 99', '## 当前',
  '区间 待确认', '未处理 待确认', '- 待补充', '## 备注', '未处理 99', ''
].join('\n')

export const workflowOffice = [
  {
    id: 'brief-status', domain: 'office', output: 'status.md',
    files: {
      'status.md': page,
      'teams.csv': 'code,label\n01,一组\n1,共享服务\n2,二组\n4,外部\n',
      'changes.tsv': 'day\tcode\topen\tstage\tinternal\n2026-11-30\t01\t1\tfinal\tx11\n2026-12-01\t1\t0\tfinal\tx15\n2026-12-02\t2\t8\tdraft\tx12\n2026-12-02\t01\t3\tfinal\tx22\n2026-12-01\t2\t2\tfinal\tx35\n2026-12-03\t01\t9\tfinal\tx10\n'
    },
    prompt: '用 teams.csv 和 changes.tsv 更新 status.md。只替换“## 当前”下的三行，其他字节和最后换行不动。编号按文本。每组取截至 2026-12-02 这一天结束前最近的 final 记录。第一行写“区间 2026-12-02”，第二行写“未处理 N”，N 为总 open。随后按 teams.csv 顺序，每个有记录的团队一行“- 组名：数量”。包括零，跳过无记录团队，不写内部编号。只改这个文件。',
    expected: page.replace('区间 待确认\n未处理 待确认\n- 待补充', '区间 2026-12-02\n未处理 5\n- 一组：3\n- 共享服务：0\n- 二组：2')
  },
  {
    id: 'brief-queue', domain: 'office', output: 'plan.json',
    files: {
      'slots.csv': 'day,hours\nMon,5\nTue,0\nWed,4\nThu,6\nFri,1\n',
      'work.csv': 'id,ready,hours,priority\nC,Mon,3,2\nA,Mon,4,1\nE,Tue,2,1\nB,Mon,1,2\nD,Wed,5,1\nF,Thu,8,1\nG,Thu,2,2\n',
      'dispatch.txt': 'Each day start with its own capacity. Consider ALL ready, unfinished jobs in priority order (lowest number first). Break ties by original file order, not by id or readiness day. Take a job if it fits, otherwise skip to the next one. Jobs cannot split. Jobs stay ready until done. Do not carry unused hours forward.'
    },
    prompt: 'Schedule work.csv over slots.csv by dispatch.txt. Create only plan.json with keys days and waiting. days is an array of [day, [job IDs in execution order], unused hours] for every day in file order. waiting is an array of all remaining job IDs in original file order.',
    expected: { days: [['Mon', ['A', 'B'], 0], ['Tue', [], 0], ['Wed', ['E'], 2], ['Thu', ['D'], 1], ['Fri', [], 1]], waiting: ['C', 'F', 'G'] }
  },
  {
    id: 'brief-settlement', domain: 'office', output: 'totals.json',
    files: {
      'open.tsv': 'account\tbase\n009\t10000\n9\t-200\n4\t0\n',
      'postings.csv': 'ref,account,currency,minor\n"A,6",009,USD,15\nB,9,USD,-3\nC,009,EUR,25\nD,9,EUR,15\nE,009,EUR,-5\nF,4,USD,300\n',
      'rates.json': '{"USD":[3,2],"EUR":[11,10]}',
      'void.json': '["C","F"]'
    },
    prompt: '用 open.tsv、postings.csv、rates.json、void.json 做对账。编号为精确字符串，CSV 含引号。剔除 void.json 列出的 ref。汇率 [p,q] 表示逐笔将 minor 乘 p 再除 q，舍入至最近整数，恰好一半向远离 0 方向取整。按账户将换算后的整数加到 base。只生成 totals.json，为一个数组，每项是 [账户字符串, 有效笔数, 余额整数]，沿用 open.tsv 顺序，包括零笔账户。',
    expected: [['009', 2, 10017], ['9', 2, -188], ['4', 0, 0]]
  },
  {
    id: 'brief-intervals', domain: 'office', output: 'result.json',
    files: {
      'incidents.csv': 'region,start,end,state\nna,2026-07-31T19:51-04:00,2026-07-31T20:15-04:00,valid\nna,2026-08-01T02:10+02:00,2026-08-01T02:30+02:00,valid\nna,2026-08-01T00:12Z,2026-08-01T00:22Z,valid\neu,2026-08-01T01:54+01:00,2026-08-01T02:20+01:00,valid\neu,2026-08-01T00:20Z,2026-08-01T00:44Z,valid\neu,2026-08-01T00:18Z,2026-08-01T00:55Z,draft\n',
      'maintenance.json': '{"na":[[3,7],[5,9],[24,38]],"eu":[[0,25],[58,60]],"ap":[]}'
    },
    prompt: 'Calculate unavailable minutes per region in the UTC hour starting 2026-08-01T00:00Z. Union only valid incident intervals in incidents.csv. Remove scheduled maintenance intervals from maintenance.json (minutes from start of hour). All intervals are half-open. Count each minute once. Write only result.json, one object with every region in maintenance.json mapped to its integer total, including zero.',
    expected: { na: 18, eu: 23, ap: 0 }
  }
]
