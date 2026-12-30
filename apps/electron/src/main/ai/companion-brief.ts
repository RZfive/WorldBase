import { briefExcerpt, type BriefContext, type BriefContextRequest } from '../../shared/companion-brief.js'
import type { LongTermGoalService } from '../long-term-goals/long-term-goal-service.js'
import type { ScheduledTaskService } from '../scheduler/scheduled-task-service.js'

export function briefResults (
  request: Pick<BriefContextRequest, 'reports' | 'bots'>,
  scheduler: Pick<ScheduledTaskService, 'listTasks' | 'getReport'>,
  goals: Pick<LongTermGoalService, 'listGoals' | 'getSnapshot'>
): Pick<BriefContext, 'reports' | 'bots' | 'incomplete'> {
  const reports: BriefContext['reports'] = []
  const bots: BriefContext['bots'] = []
  let incomplete = false
  try {
    const visible = new Map(scheduler.listTasks()
      .filter(task => !task.hidden && !task.id.startsWith('task_goal_') && !/^\[LongTermGoal(Review)?\]/.test(task.title))
      .map(task => [task.id, task.lastReportId]))
    for (const { id, reportId } of request.reports.slice(0, 6)) {
      if (!reportId || visible.get(id) !== reportId) continue
      const report = scheduler.getReport(reportId)
      if (report?.id !== reportId || report.taskId !== id) continue
      // Keep the final deliverable, never the prompt, logs or thinking trace.
      const text = report.status === 'completed'
        ? report.outputText?.trim() || report.resultText?.trim() || report.summary
        : report.status === 'failed' ? report.summary.split('\n')[0] : ''
      const result = briefExcerpt(text, 800)
      if (result) reports.push({ id, reportId, result })
    }
  } catch { incomplete = true }

  try {
    const catalog = goals.listGoals()
    const targets = new Map(request.bots.slice(0, 4).map(bot => [bot.id, bot.reportId]))
    // A finished Bot may have disappeared from desktop activity after it was read.
    const since = Date.now() - 7 * 86400000
    for (const goal of catalog.filter(g => g.lastRunStatus === 'completed' && Date.parse(g.lastRunAt || '') >= since)
      .sort((a, b) => Date.parse(b.lastRunAt!) - Date.parse(a.lastRunAt!))) {
      if (targets.size >= 4) break
      if (!targets.has(goal.id)) targets.set(goal.id, undefined)
    }
    for (const [id, reportId] of targets) {
      const goal = catalog.find(g => g.id === id)
      if (!goal || (!reportId && goal.lastRunStatus !== 'completed')) continue
      const run = goals.getSnapshot(id).runs.filter(r => r.goalId === id &&
        (!reportId || r.scheduledReportId === reportId) &&
        (!goal.targetChangedAt || r.startedAt > goal.targetChangedAt))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
      if (!run || run.status !== 'completed') continue
      const result = briefExcerpt(run.resultText?.trim() || run.progressSummary, 800)
      if (result) bots.push({ id, title: briefExcerpt(goal.title, 100), reportId: run.scheduledReportId ?? undefined,
        time: run.finishedAt || run.startedAt, result })
    }
  } catch { incomplete = true }
  return { reports, bots, incomplete }
}
