import { buildScheduledTaskTrace, traceToolRun } from '../../../shared/scheduled-task-trace.js'
import type { ComposerTranslation } from 'vue-i18n'

export type { ScheduledTaskTraceStep } from '../../../shared/scheduled-task-trace.js'

/** Keep the scheduler's per-step timestamps alongside the common chat row. */
export function reportTrace (report: ScheduledTaskRunReport, t: ComposerTranslation) {
  // Reports can outlive the language selection that was active during a run.
  const progress = report.progress?.map(entry => entry.toolFailed && entry.failureCode
    ? { ...entry, stage: t('chatUi.toolStageError'), detail: t('mainDialog.scheduledTaskToolFailure.' + entry.failureCode) }
    : entry)
  const trace = buildScheduledTaskTrace(progress, report.status, Boolean(report.thinkingText?.trim()))
  return {
    ...trace,
    items: trace.items.map(item => item.kind === 'tool' ? { ...item, run: traceToolRun(item.tool) } : item)
  }
}

export { buildScheduledTaskTrace }
