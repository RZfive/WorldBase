// Written after the C11 binary was frozen. Only prompts and inputs enter
// the evaluation workspace. Keep first-attempt results for this cohort.
const report = '# 跟踪表\n\n## 原计划\n| 编号 | 到期日 | 负责人 |\n|---|---|---|\n| R1 | 11-15 | 文 |\n| R10 | 11-15 | 林 |\n\n## 执行中\n| 编号 | 到期日 | 负责人 |\n|---|---|---|\n| R1 | 11-15 | 文 |\n| R10 | 11-15 | 林 |\n\n注：R1 原定 11-15。\n'

export const holdoutOffice = [
  {
    id: 'check-coverage', domain: 'office', output: 'result.json',
    files: {
      'required.json': '["01","1","4","02","3","7"]',
      'evidence.csv': 'id,revision,state,value\n01,2,approved,0\n1,1,approved,8\n4,11,retracted,25\n01,1,approved,14\n4,2,approved,11\n3,1,draft,15\n1,3,draft,6\n02,7,approved,\n9,1,approved,19\n'
    },
    prompt: 'For each string ID in required.json ignore drafts, then use the highest numeric revision in evidence.csv. Return the approved integer, or null for missing, blank or retracted data. Never substitute an older value. Write just result.json as an array of [id,value] in required order.',
    expected: [['01', 0], ['1', 8], ['4', null], ['02', null], ['3', null], ['7', null]]
  },
  {
    id: 'check-rounding', domain: 'office', output: 'result.json',
    files: {
      'rows.tsv': 'net_cents\trate_bps\n30\t500\n-10\t500\n300\t750\n-20\t750\n8\t500\n101\t2000\n-101\t2000\n',
      'policy.txt': 'Tax in cents = net_cents * rate_bps / 10000. Round each line to nearest cent. Exact halves round away from zero. Add tax to net.'
    },
    prompt: 'Apply policy.txt to rows.tsv. Save only result.json containing {"tax":[...],"gross":N}. List the rounded tax in cents for each line in order, then the total gross in cents including all credits.',
    expected: { tax: [2, -1, 23, -2, 0, 20, -20], gross: 330 }
  },
  {
    id: 'check-amendment', domain: 'office', output: 'schedule.md',
    files: {
      'schedule.md': report,
      'changes.json': '[{"id":"R1","when":2,"due":"11-19","owner":null,"signed":true},{"id":"R1","when":1,"due":"11-20","owner":"李","signed":true},{"id":"R10","when":3,"due":"12-01","owner":"周","signed":false}]'
    },
    prompt: '将 changes.json 中已经签字的变更按 when 递增应用到 schedule.md 的“执行中”表。null 表示沿用上一次生效的值。只修改必要的单元格，所有其他字节和末尾换行保持原样。',
    expected: report.replace(/\| R1 \| 11-15 \| 文 \|(?=[^#]*注：)/, '| R1 | 11-19 | 李 |')
  },
  {
    id: 'check-expiry', domain: 'office', output: 'result.json',
    files: {
      'cutoff.txt': '2026-12-01T00:00:00Z',
      'windows.csv': 'key,from,until\nB,2026-11-30T18:00-06:00,2026-12-01T08:35+08:00\nA,2026-11-30T12:00Z,2026-12-01T01:00+01:00\nC,2026-12-01T05:31+05:30,2026-12-01T09:00+05:30\nD,2026-11-30T14:00-05:00,2026-11-30T19:04-05:00\nE,2026-11-30T23:59Z,2026-12-01T05:34+05:30\n'
    },
    prompt: 'At the UTC instant in cutoff.txt, which windows in windows.csv are active? Include the start and exclude the end. Write only result.json with pairs [key,whole minutes remaining], shortest remaining first, then key ascending. Honor all time zone offsets.',
    expected: [['D', 4], ['E', 4], ['B', 35]]
  },
  {
    id: 'check-allocation', domain: 'office', output: 'result.json',
    files: {
      'order.json': '{"total_cents":101,"priority":["B","A","C","D"]}',
      'shares.tsv': 'team\tweight\tactive\nA\t2\tyes\nB\t2\tyes\nC\t1\tyes\nD\t3\tno\n'
    },
    prompt: '将 order.json 的整数分按 shares.tsv 中 active 为 yes 的团队权重分摊。先向下取整，剩余每次一分，按原始小数余数从大到小每队最多补一分。余数相同时按 priority 顺序。只写 result.json，键为参与分摊的团队，值为最终整数分。',
    expected: { A: 40, B: 41, C: 20 }
  },
  {
    id: 'check-merge', domain: 'office', output: 'result.json',
    files: {
      'master.csv': 'id,label,owner\n2,"A, Inc.",R\n02,"Studio ""Z""",S\n7,East,T\n8,West,U\n',
      'inbox.tsv': 'external\towner\n02\tV\n2\tR\n7\tW\n02\tV\n9\tN\n7\tT\n'
    },
    prompt: 'Use exact string IDs to reconcile inbox.tsv against master.csv. Collapse identical updates. For multiple different owners for the same known ID flag a conflict and make no change. Report unknown IDs separately. Write only result.json with keys changes, conflicts, unknown. Changes are [label,new owner] for changed entries in master order. Other lists contain string IDs. No unchanged or absent entries.',
    expected: { changes: [['Studio "Z"', 'V']], conflicts: ['7'], unknown: ['9'] }
  }
]
