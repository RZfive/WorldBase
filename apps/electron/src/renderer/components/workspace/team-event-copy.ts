import { useI18n } from 'vue-i18n'
import { executorName, type TeamRecord } from '../../../shared/team.js'
import { describeTool } from '../chat/tool-labels'
import { materialIssue } from '../subagents/activity'

export function useTeamEventCopy () {
  const { t } = useI18n()
  function label (record: TeamRecord) {
    if (record.action) return t('team.' + record.action)
    if (record.todo) return t('team.todo')
    const task = record.task
    if (!task) return ''
    if (task.instruction) return t('team.received')
    if (task.assignment?.review) return t('team.' + task.assignment.review.decision)
    if (task.step) {
      const { name, state } = task.step
      const tool = name === 'local_agent' && task.assignment ? executorName(task.assignment.executor) : describeTool({ name, id: '', status: 'running', progress: [] }, t).action
      return tool + ' · ' + t(state === 'started' ? 'team.stepStarted' : state === 'failed' ? 'team.stepFailed' : 'team.stepSucceeded')
    }
    if (task.phase) return t('team.' + task.phase)
    return task.status === 'completed' && task.assignment ? t('team.submitted') : t('chatUi.subagents.status.' + task.status)
  }
  function detail (record: TeamRecord) {
    if (record.action === 'interrupted' || record.action === 'finished' && record.detail === 'completed') return ''
    if (record.action === 'finished' && record.detail && ['completed', 'partial', 'stopped', 'failed'].includes(record.detail)) {
      return t('team.' + record.detail)
    }
    const task = record.task
    return record.detail || task?.instruction || task?.assignment?.review?.evidence || (task && materialIssue(task, t)) || task?.step?.artifact ||
      task?.step?.summary || task?.error || task?.result || task?.toolSummary || record.todo?.map(item => item.title).join(' · ') || task?.description
  }
  return { label, detail }
}

