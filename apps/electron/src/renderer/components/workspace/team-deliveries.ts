import { assignmentKey, currentAssignments } from '../../../shared/team.js'
import { subagentActive, type SubagentTask } from '../../../shared/subagents.js'

export function delivered (task: SubagentTask) {
  return !subagentActive(task.status) && !!(task.result || task.error || task.assignment?.review ||
    task.activity.some(s => s.artifact))
}

// Prefer the last two attempts of the same assignment. Otherwise show two
// different top-level results. The picker always binds to exact attempt IDs.
export function comparisonPair (items: SubagentTask[]) {
  const pairs = new Map<string, string>()
  let versions: string[] | undefined
  for (const item of items) {
    const key = assignmentKey(item)
    const previous = pairs.get(key)
    if (previous) versions = [previous, item.taskId]
    pairs.set(key, item.taskId)
  }
  return versions ?? [...items.filter(t => !t.parentTaskId), ...items.filter(t => t.parentTaskId)]
    .slice(0, 2).map(t => t.taskId)
}

// Explicit allow-list. No transcript, tool results, run identifiers, CLI
// binding, local files, old approvals or schedules become Bot configuration.
export function botBlueprint (label: string, items: SubagentTask[], t: (key: string) => string) {
  const groups = currentAssignments(items).filter(task => !task.parentTaskId && task.assignment)
  const line = (value: string | undefined) => value?.replace(/\s+/g, ' ').trim() ?? ''
  return [
    t('team.botIntent'), '', line(label),
    ...groups.map((task, i) => [
      (i + 1) + '. ' + line(task.description),
      line(task.assignment?.scope) && t('team.scope') + ' · ' + line(task.assignment?.scope),
      line(task.assignment?.acceptance) && t('team.criteria') + ' · ' + line(task.assignment?.acceptance)
    ].filter(Boolean).join('\n'))
  ].join('\n')
}

