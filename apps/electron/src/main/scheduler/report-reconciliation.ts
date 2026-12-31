import type { ScheduledTaskRunReport } from '../settings/scheduled-task-store.js'
import type { ScheduledTaskService } from './scheduled-task-service.js'

/** A run boundary always wins over progress in the same microtask. Reading
 * at delivery time also prevents late updates from reviving a finished run. */
export function createReportReconciler (
  scheduler: () => Pick<ScheduledTaskService, 'listAllReports' | 'getReport'> | null,
  reconcile: (reports: ScheduledTaskRunReport[]) => void
) {
  const changed = new Set<string>()
  let queued = false
  let all = false
  return (id?: string) => {
    if (id) changed.add(id)
    else all = true
    if (queued) return
    queued = true
    queueMicrotask(() => {
      const ids = all ? null : Array.from(changed)
      changed.clear()
      all = queued = false
      const service = scheduler()
      if (!service) return
      const reports = ids
        ? ids.map(id => service.getReport(id)).filter((row): row is ScheduledTaskRunReport => !!row)
        : service.listAllReports()
      reconcile(reports)
    })
  }
}
