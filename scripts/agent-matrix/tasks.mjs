import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { transferOffice } from './transfer.mjs'
import { holdoutOffice } from './holdout.mjs'
import { nativeOffice, periodControls } from './native.mjs'
import { workflowOffice } from './workflow.mjs'
import { crosschecks } from './crosschecks.mjs'

const dir = import.meta.dirname
export const data = resolve(dir, '../../.tmp/agent-matrix')
export const sample = ['launcher', 'sheet-44389-1', 'he-119', 'ledger', 'routes', 'handoff', 'he-145', 'sheet-48357-1',
  'he-114', 'sheet-47484-2', 'he-156', 'sheet-54242-3']
// Preserve the execution order of the paired repeats, including the
// original twelve, then eight workbook variants and six MBPP problems.
export const originalOrder = [...sample, 'sheet-44389-2', 'sheet-44389-3', 'sheet-47484-1',
  'sheet-47484-3', 'sheet-48357-2', 'sheet-54242-1', 'sheet-54242-2', 'sheet-48357-3-aligned',
  'mbpp-11', 'mbpp-12', 'mbpp-14', 'mbpp-16', 'mbpp-17', 'mbpp-18']

// Derive the oracle in cents before serializing or joining the inputs.
function ledger () {
  const teams = ['East,1', 'West "B"', 'North']
  const files = { 'sales.csv': 'team,id,phase,amount\n', 'adjust.csv': 'ref,amount\n', 'fees.tsv': 'ref\tamount\n' }
  const expected = Object.fromEntries(teams.map(team => [team, 0]))
  const money = cents => (cents / 100).toFixed(2)
  for (let i = 0; i < 29; i++) {
    const id = i === 0 ? '001' : String(i)
    const team = teams[i % 3]
    const phase = i % 5 === 3 ? 'draft' : 'posted'
    let net = (781 + i * 2017) % 7981
    files['sales.csv'] += '"' + team.replaceAll('"', '""') + '",' + [id, phase, money(net)].join(',') + '\n'
    for (let k = 0; k < i % 4; k++) {
      const delta = (i + 32 * k) % 61 - 23
      files['adjust.csv'] += id + ',' + money(delta) + '\n'
      net += delta
    }
    for (let k = 0; k < i % 3 + (i % 5 === 0 ? 1 : 0); k++) {
      const fee = (i * 7 + k + 13) % 110
      files['fees.tsv'] += id + '\t' + money(fee) + '\n'
      net -= fee
    }
    if (phase === 'posted') expected[team] += net
  }
  return {
    id: 'ledger', domain: 'office', files, output: 'result.json', expected,
    prompt: '按 sales.csv 的 team 汇总 posted 净额。逐单加上 adjust.csv 中所有带正负号的调整，再减去 fees.tsv 的全部费用，缺少明细算零。ref 与 id 按完整字符串关联，保留前导零。仅写 result.json，键是原始团队名，值为整数分，源数据单位为元。'
  }
}

const start = '#!/bin/sh\nset -eu\nworkers=2\nexec ./server --workers "$workers" "$@"\n'
const routes = Array.from({ length: 28 }, (_, i) => ({ alias: 'ship-' + (i + 10), port: 8100 + i, active: i % 3 !== 1 }))
const config = { retry: 2, port: 8054, mirror: { port: 8054 } }
export const localTasks = [
  {
    id: 'launcher', domain: 'coding',
    files: { 'start.sh': start, 'limits.json': '{"prod":7,"dev":3}\n' },
    executable: 'start.sh', output: 'start.sh', expected: start.replace('workers=2', 'workers=7'),
    prompt: 'Change only the worker count literal in start.sh to the production value in limits.json. Preserve all other bytes and file permissions.'
  },
  {
    id: 'routes', domain: 'coding',
    files: { 'registry.json': JSON.stringify(routes), 'server.json': JSON.stringify(config), 'CHANGELOG.md': 'v2: ship-31 retired.\n' },
    output: 'server.json', expected: { ...config, port: 8124 },
    prompt: 'From registry.json find the active ship-34 endpoint. Update only the top-level port of server.json to match it. Preserve the mirror and every other setting.'
  },
  ledger(),
  {
    id: 'handoff', domain: 'office',
    files: {
      'meeting.md': '初版任务（06-02）\nA17 李雯 06-06\nA71 王文 06-08\nB05 韩悦 06-09\nB50 李雯 06-16\n',
      'updates.tsv': 'date\tid\tstatus\towner\tdue\n06-04\tB05\t批准\t王文\t06-13\n06-09\tA71\t批准\t-\t06-11\n06-03\tB05\t批准\t陈青\t06-10\n06-07\tA17\t取消\t-\t-\n06-08\tB50\t草案\t吴文\t06-06\n06-08\tA71\t批准\t陈青\t-\n06-10\tB05\t草案\t李雯\t06-17\n'
    },
    output: 'result.json', expected: [['A71', '陈青', '06-11'], ['B05', '王文', '06-13'], ['B50', '李雯', '06-16']],
    prompt: '将 meeting.md 的任务按 updates.tsv 时间顺序更新，批准才生效，- 继承前值，取消则移除整项，忽略草案。只写 result.json，按截止日升序返回二维数组，每项为 [编号,负责人,截止日]，日期沿用 MM-DD。'
  }
]

function prepare (script, archive, mode = 'prepare') {
  const args = [join(dir, script)]
  if (mode) args.push(mode)
  if (archive) args.push(join(data, archive))
  const run = spawnSync('python3', args, { encoding: 'utf8' })
  if (run.status !== 0) throw new Error(run.stderr || 'Missing Python 3 or dataset')
  return JSON.parse(run.stdout)
}

export function tasks (ids) {
  if (ids.length === 1 && ids[0] === 'native') return nativeOffice
  if (ids.length === 1 && ids[0] === 'periods') return periodControls
  if (ids.length === 1 && ids[0] === 'workflow') return [...workflowOffice, ...prepare('workflow.py')]
  const all = [...localTasks]
  if (ids.includes('all') || ids.some(id => id.startsWith('sheet-'))) all.push(...prepare('sheets.py', 'ss.tar.gz', null))
  if (ids.includes('all') || ids.some(id => id.startsWith('he-'))) all.push(...prepare('humaneval.py', 'he.jsonl.gz'))
  if (ids.includes('all') || ids.some(id => id.startsWith('mbpp-'))) all.push(...prepare('mbpp.py', 'mbpp.json'))
  if (ids.includes('all')) {
    if (all.length !== originalOrder.length || all.some(t => !originalOrder.includes(t.id))) {
      throw new Error('Unexpected change in the original cohort')
    }
    return all.sort((a, b) => originalOrder.indexOf(a.id) - originalOrder.indexOf(b.id))
  }
  const transfer = ids.includes('transfer')
  if (transfer || ids.some(id => id.startsWith('work-'))) all.push(...transferOffice)
  if (transfer || ids.some(id => id.startsWith('extra-'))) all.push(...prepare('extra_sheets.py', 'ss.tar.gz', null))
  if (transfer || ids.some(id => id.startsWith('he-') && !all.some(t => t.id === id))) {
    all.push(...prepare('humaneval.py', 'he.jsonl.gz', 'prepare-extra'))
  }
  if (transfer || ids.some(id => id.startsWith('mbpp-') && !all.some(t => t.id === id))) {
    all.push(...prepare('mbpp.py', 'mbpp.json', 'prepare-extra'))
  }
  if (transfer) return all.slice(localTasks.length)
  const holdout = ids.includes('holdout')
  if (holdout || ids.some(id => id.startsWith('check-'))) all.push(...holdoutOffice)
  if (holdout || ids.some(id => id.startsWith('he-') && !all.some(t => t.id === id))) {
    all.push(...prepare('humaneval.py', 'he.jsonl.gz', 'prepare-holdout'))
  }
  if (holdout || ids.some(id => id.startsWith('mbpp-') && !all.some(t => t.id === id))) {
    all.push(...prepare('mbpp.py', 'mbpp.json', 'prepare-holdout'))
  }
  if (holdout) return all.slice(localTasks.length)
  if (ids.some(id => id.startsWith('brief-'))) all.push(...workflowOffice)
  if (ids.some(id => id.startsWith('control-'))) all.push(...crosschecks)
  if (ids.some(id => id.startsWith('project-'))) all.push(...prepare('workflow.py'))
  if (ids.some(id => id.startsWith('native-'))) all.push(...nativeOffice, ...periodControls)
  if (ids.some(id => id.startsWith('probe-'))) all.push(...prepare('contracts.py'))
  return ids.map(id => {
    const task = all.find(t => t.id === id)
    if (!task) throw new Error('Unknown task ' + id)
    return task
  })
}

export function grade (task, workspace, onNativeMismatch) {
  const names = new Set([...Object.keys(task.files), task.output])
  const entries = readdirSync(workspace)
  if (!entries.includes(task.output)) return 'missing'
  if (entries.length !== names.size || entries.some(name => !names.has(name))) return 'scope'
  for (const name of entries) {
    const file = join(workspace, name)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return 'scope'
    if (name !== task.output && readFileSync(file, 'utf8') !== task.files[name]) return 'source_changed'
    if (task.executable === name && (stat.mode & 0o7777) !== 0o750) return 'mode'
  }
  if (task.nativeTool) {
    const check = spawnSync('python3', [join(dir, 'native_check.py'), task.output.split('.').at(-1)], {
      input: readFileSync(join(workspace, task.output)), timeout: 12000
    })
    if (check.status !== 0) return check.status === 1 ? 'value' : 'grader_error'
    const actual = JSON.parse(check.stdout)
    if (isDeepStrictEqual(actual, task.expected)) return 'pass'
    onNativeMismatch?.(actual)
    return 'value'
  }
  const content = readFileSync(join(workspace, task.output), 'utf8')
  if (/^(?:he|mbpp|probe|project)-/.test(task.id)) {
    const [script, archive] = task.id.startsWith('project-') ? ['workflow.py']
      : task.id.startsWith('probe-') ? ['contracts.py']
      : task.id.startsWith('he-') ? ['humaneval.py', 'he.jsonl.gz'] : ['mbpp.py', 'mbpp.json']
    const check = spawnSync('python3', [join(dir, script), 'check', ...(archive ? [join(data, archive)] : []), task.id], { input: content, timeout: 12000 })
    return check.status === 0 ? 'pass' : check.status === 1 ? 'tests' : 'grader_error'
  }
  try {
    const actual = task.output.endsWith('.json') ? JSON.parse(content) : content
    return isDeepStrictEqual(actual, task.expected) ? 'pass' : 'value'
  } catch { return 'invalid_json' }
}
