import type { SubagentProgress, SubagentTask } from '../../../shared/subagents.js'
import { executorName, teamBusy } from '../../../shared/team.js'
import { describeTool } from '../chat/tool-labels'

type Translate = (key: string, values?: Record<string, unknown>) => string

/** The host returns an index in the confirmed assignment, including in
 * older archives. A range is relative to the file, the scan covers it all. */
export function materialIssue (task: SubagentProgress, t: Translate): string {
  if (task.status !== 'handoff' || !task.assignment || task.assignment.executor === 'worldbase') return ''
  if (task.result?.startsWith('Select at most 24 unique files, one range per file.')) {
    const paths = task.assignment.materials?.map(name => name.replace(/#L\d+-L\d+$/, '')) ?? []
    return t(paths.length > new Set(paths).size ? 'team.previousRanges' : 'team.previousLimit')
  }
  const match = /^materials\[(\d+)\] (Sensitive material at source line (\d+)\.|Sensitive or binary material cannot be delegated\.|Binary material cannot be delegated\.)/.exec(task.result ?? '')
  if (!match) return ''
  const file = task.assignment.materials?.[Number(match[1])]?.replace(/#L\d+-L\d+$/, '')
  if (!file) return ''
  if (match[3]) return t('team.sensitiveMaterial', { file, line: match[3] })
  return t(match[2].startsWith('Binary') ? 'team.binaryMaterial' : 'team.blockedMaterial', { file })
}

/** Public progress only. A CLI executor name or an acceptance criterion is
 * not a report of what the worker is doing. Keep receipts distinct from
 * live calls, including when a provider is quiet between steps. */
export function workerActivity (task: SubagentTask, t: Translate) {
  if (!teamBusy(task) || task.interrupted) return ''
  const step = task.activity?.findLast(entry => entry.kind === 'tool')
  const name = task.tool || (!task.toolSummary ? step?.text : undefined)
  const current = task.tool || task.toolSummary || step?.state === 'started'
  const target = task.toolSummary?.trim() || (!task.tool || task.tool === step?.text ? step?.summary || step?.artifact : '')
  let detail = target || ''
  if (name && name !== 'local_agent') {
    const tool = describeTool({ name, summary: target, status: 'running', id: '', progress: [] }, t)
    detail = [tool.action, tool.target].filter(Boolean).join(' · ')
  } else if (name && task.assignment) {
    const kind = task.assignment.executor
    if ([kind, executorName(kind).toLowerCase()].includes(detail.toLowerCase())) detail = ''
  }
  if (!current && step) {
    const label = step.state === 'failed' ? 'team.stepIssue' : step.state === 'succeeded' ? 'team.stepSucceeded' : 'team.latestAction'
    detail = [t(label), detail, step.exitCode != null && t('team.exitCode', { n: step.exitCode })].filter(Boolean).join(' · ')
  }
  return detail.replace(/\s+/g, ' ').trim().slice(0, 400)
}
