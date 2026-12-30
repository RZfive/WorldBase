import { desktopTargetKey, type DesktopActivity, type DesktopTarget } from '../../../shared/desktop-notifications.js'
import type { ConversationTaskSummary } from '../../../shared/conversation-task.js'

export type CompanionState = 'waiting' | 'busy' | 'idle'
export type WorkPhase = 'attention' | 'interrupted' | 'unsent' | 'failed' | 'partial' | 'running' | 'queued' | 'unread' | 'completed' | 'stopped' | 'retried'
export interface WorkItem {
  key: string
  title: string
  phase: WorkPhase
  attention?: DesktopActivity['attention']
  target: DesktopTarget
  time: number
  source?: string
  task?: ConversationTaskSummary
}
export interface ReportRow {
  id: string
  taskId: string
  taskTitle: string
  startedAt: string
  finishedAt?: string | null
  status: 'running' | 'retrying' | 'completed' | 'failed'
}
export function workPriority (phase: WorkPhase): number {
  switch (phase) {
    case 'attention': return 0
    case 'unsent': case 'interrupted': case 'partial': case 'failed': return 1
    case 'running': case 'queued': return 2
    case 'unread': return 3
    default: return 4
  }
}
export function companionState (items: WorkItem[]): CompanionState {
  if (items.some(item => workPriority(item.phase) < 2)) return 'waiting'
  return items.some(item => workPriority(item.phase) === 2) ? 'busy' : 'idle'
}

// Only a particular historical receipt may be acknowledged. A future run,
// approval, new status or unread message must remain visible.
export function reviewKey (item: WorkItem): string | undefined {
  if (workPriority(item.phase) !== 1) return
  if (item.task) return ['task', item.task.taskId, item.phase].join(':')
  if (item.target.kind === 'report' && item.target.reportId) return ['report', item.target.reportId, item.phase].join(':')
}
export function collectWork (
  activities: DesktopActivity[], tasks: ConversationTaskSummary[], reports: ReportRow[]
): WorkItem[] {
  const work = new Map<string, WorkItem>()
  const time = (date: string) => Date.parse(date) || 0
  const latest = new Map<string, ReportRow>()
  for (const report of reports) {
    const current = latest.get(report.taskId)
    if (!current || time(report.startedAt) > time(current.startedAt)) latest.set(report.taskId, report)
  }
  for (const detail of latest.values()) {
    const { taskId, id, taskTitle, status } = detail
    const key = 'report:' + taskId
    work.set(key, { key, title: taskTitle, target: { kind: 'report', id: taskId, reportId: id },
      phase: status === 'retrying' ? 'running' : status, time: time(detail.finishedAt || detail.startedAt) })
  }
  for (const row of activities) {
    const key = desktopTargetKey(row.target)
    const phase = row.attention ? 'attention' : row.failed ? 'failed' : row.running ? 'running'
      : row.unread || row.mentioned ? 'unread' : null
    if (!phase) continue
    const current = work.get(key)
    const updated = row.updatedAt || row.startedAt || 0
    if (current && row.target.kind === 'report') {
      if (current.target.reportId !== row.target.reportId) {
        // A desktop snapshot can pin the previous unread receipt to a new
        // run. Keep the scheduler's exact live report in that case.
        if (row.running && row.unread && current.phase === 'running') {
          current.time = Math.max(current.time, updated)
          continue
        }
        if (updated <= current.time) continue
      } else {
        if (phase === 'running' && (current.phase === 'completed' || current.phase === 'failed')) continue
        if (phase === 'unread' && current.phase === 'failed') continue
      }
    } else if (current) {
      const rank = workPriority(phase) - workPriority(current.phase)
      if (rank > 0 || (rank === 0 && updated <= current.time)) continue
    }
    work.set(key, { key, title: row.title, phase, attention: row.attention, target: row.target, time: updated || current?.time || 0 })
  }
  for (const task of tasks) {
    const key = 'handoff:' + task.taskId
    const phase = task.retriedBy ? 'retried' : task.status === 'starting' || task.status === 'stopping' ? 'running' : task.status
    const chatKey = 'conversation:' + task.conversationId
    if (phase === 'running' && work.get(chatKey)?.phase === 'running') work.delete(chatKey)
    work.set(key, { key, title: task.targetTitle, phase, source: task.sourceTitle, time: time(task.createdAt), task,
      target: { kind: 'conversation', id: phase === 'unsent' ? task.sourceId : task.conversationId } })
  }
  return [...work.values()].sort((a, b) => workPriority(a.phase) - workPriority(b.phase) || b.time - a.time)
}
