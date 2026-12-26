import { buildScheduledTaskTrace, traceToolRun } from '../../../shared/scheduled-task-trace.js'

export type { ScheduledTaskTraceStep } from '../../../shared/scheduled-task-trace.js'

/** Keep the scheduler's per-step timestamps alongside the common chat row. */
export function reportTrace (report: ScheduledTaskRunReport) {
  const trace = buildScheduledTaskTrace(report.progress, report.status, Boolean(report.thinkingText?.trim()))
  return {
    ...trace,
    items: trace.items.map(item => item.kind === 'tool' ? { ...item, run: traceToolRun(item.tool) } : item)
  }
}

export { buildScheduledTaskTrace }
