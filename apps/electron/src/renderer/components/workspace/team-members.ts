import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { subagentActive, type SubagentTask } from '../../../shared/subagents.js'
import { executorName, teamStatusLabel } from '../../../shared/team.js'
import { materialIssue, workerActivity } from '../subagents/activity'
import { groupMembers, teamLink, type TeamMember, type TeamLink } from './team-connections'
import type { useTeamView } from './team-view'
import { operatorOf } from './team-timeline'

const actionKeys: Record<TeamLink['kind'], string> = {
  dispatch: 'linkDispatch', working: 'linkWorking', checking: 'linkChecking', waiting: 'linkWaiting',
  returning: 'linkReturning', approval: 'linkApproval', accepted: 'linkAccepted', rework: 'linkRework',
  handoff: 'linkHandoff', issue: 'linkIssue', unverified: 'linkUnverified', stopped: 'linkStopped', silent: 'linkSilent'
}

/** All surfaces derive from the exact same version and cursor. The display
 * name is a stable logical assignment; controls always target an attempt. */
export function useTeamMembers (team: ReturnType<typeof useTeamView>) {
  const { t } = useI18n()
  const { roster, live, replay, lastSeen, clock, now, name, children, identity, retainedTasks } = team
  function hint (item: SubagentTask) {
    if (item.phase === 'awaitingApproval' && live.value) return t('team.requestHelp')
    if (item.phase === 'waitingChildren') return children(item).filter(c => subagentActive(c.status)).map(c => name(c.taskId)).join(' · ')
    if (subagentActive(item.status)) return ''
    return (item.assignment?.review?.evidence || item.error || item.result || item.assignment?.acceptance || '').replace(/\s+/g, ' ').slice(0, 260)
  }
  function shortStatus (task: SubagentTask, state: TeamLink) {
    if (task.interrupted) return t('team.lost')
    if (state.kind === 'issue' && task.status === 'running') return t('team.stepIssue')
    if (state.kind === 'silent') return t('team.stale')
    if (state.kind === 'rework') return t(task.assignment?.review ? 'team.retry' : 'team.workingAgain')
    if (state.kind === 'accepted') return t('team.verified')
    if (state.kind === 'returning') return t('team.delivered')
    if (state.kind === 'waiting') return t('team.waitingShort')
    if (state.kind === 'approval') return t('team.requestedShort')
    if (state.kind === 'unverified') return t('team.unverified')
    return teamStatusLabel(task, t)
  }
  const members = computed<TeamMember[]>(() => {
    const ids = new Set(roster.value.map(r => r.taskId))
    const contacts = new Map(retainedTasks.value.map(r => [r.taskId, r]))
    const record = replay.value && team.visible.value.at(-1)
    const actor = record && operatorOf(record)
    const cursor = record ? record.task : undefined
    return roster.value.map(task => {
      const state: TeamLink = cursor?.taskId === task.taskId && cursor.step?.state === 'failed' && task.status === 'running'
        ? { kind: 'issue', direction: 'in', moving: false }
        : teamLink(task, now.value, live.value)
      const status = shortStatus(task, state)
      const person = identity(task)
      const parentKnown = !task.parentTaskId || ids.has(task.parentTaskId)
      const boss = parentKnown ? name(task.parentTaskId) : t('team.unassigned')
      const [from, to] = state.direction === 'in' ? [person.name, boss] : [boss, person.name]
      const action = task.interrupted || task.phase === 'reviewingApproval' ? status : t('team.' + actionKeys[state.kind])
      const path = t(state.direction === 'idle' ? 'team.linkIdle' : 'team.linkFrom', { from, to, action })
      const contact = !replay.value && contacts.get(task.taskId)
      const attached = contact ? t(contact.busy ? 'team.questionBusy' : 'team.attached') : ''
      const executor = executorName(task.assignment?.executor ?? 'worldbase')
      const latest = workerActivity(task, t)
      const quiet = state.kind === 'silent' && !task.interrupted
      const activity = quiet
        ? [t('team.lastReportAt', { time: clock(task.updatedAt) }), latest].filter(Boolean).join(' · ')
        : latest
      const detail = activity || materialIssue(task, t) || hint(task)
      const time = lastSeen(task)
      return {
        id: task.taskId, task, identity: person, state, status, path, time, activity, hint: detail, executor, attached,
        title: [path, task.description, detail, executor + ' · ' + time, attached].filter(Boolean).join('\n'),
        focused: parentKnown, atCursor: task.taskId === actor
      }
    })
  })
  return { members, groups: computed(() => groupMembers(members.value)) }
}

