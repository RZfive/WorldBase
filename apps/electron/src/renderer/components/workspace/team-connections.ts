import type { SubagentTask } from '../../../shared/subagents.js'
import { acceptedTask, assignmentKey, awaitingApproval, TEAM_QUIET_MS, teamBusy, type TeamRecord } from '../../../shared/team.js'
import type { SubagentIdentity } from '../subagents/identity'
import { operatorOf, publicEvents } from './team-timeline'

export type TeamLink = {
  kind: 'dispatch' | 'working' | 'checking' | 'returning' | 'waiting' | 'approval' | 'accepted' |
    'rework' | 'handoff' | 'issue' | 'unverified' | 'stopped' | 'silent'
  direction: 'in' | 'out' | 'idle'
  moving: boolean
}

export type TeamMember = {
  id: string
  task: SubagentTask
  identity: SubagentIdentity
  state: TeamLink
  status: string
  title: string
  path: string
  time: string
  hint: string
  activity: string
  executor: string
  focused: boolean
  attached: string
  atCursor?: boolean
}

export type TeamGroup = {
  lead: TeamMember
  workers: TeamMember[]
  number?: number
  totalReports?: number
}

/** "out" follows the delegation down the tree. "in" is a report or a request
 * back up. Only a fresh execution can light up a moving signal. A review is a
 * recorded verdict from the parent, never an inferred tool success. */
export function teamLink (task: SubagentTask, now: number, live: boolean): TeamLink {
  const still = (kind: TeamLink['kind'], direction: TeamLink['direction'] = 'idle'): TeamLink =>
    ({ kind, direction, moving: false })
  if (task.interrupted) return still('silent')
  const verdict = task.assignment?.review?.decision
  if (verdict === 'unverified') return still('unverified', 'out')
  if (verdict === 'retry') return still('rework', 'out')
  if (task.status === 'cancelled') return still('stopped')
  if (task.status === 'failed') return still('issue', 'in')
  if (task.status === 'handoff') return still('handoff', 'in')
  if (task.status === 'completed') {
    if (task.assignment && acceptedTask(task)) return still('accepted', 'out')
    return still('returning', 'in')
  }
  if (awaitingApproval(task)) return still('approval', 'in')
  if (task.phase === 'reviewingApproval') return { kind: 'checking', direction: 'in', moving: live }
  if (task.phase === 'waitingChildren') return still('waiting')
  if (!teamBusy(task)) return still('dispatch', 'out')
  if (live && now - task.updatedAt >= TEAM_QUIET_MS) return still('silent')
  return {
    kind: task.phase === 'checking' ? 'checking' : (task.assignment?.attempt ?? 1) > 1 ? 'rework' : 'working',
    direction: 'out', moving: live
  }
}

export function groupMembers (members: TeamMember[]): TeamGroup[] {
  const groups = new Map<string, TeamGroup>()
  const ids = new Set(members.map(member => member.id))
  for (const lead of members) {
    if (!lead.task.parentTaskId || !ids.has(lead.task.parentTaskId)) groups.set(lead.id, { lead, workers: [] })
  }
  for (const worker of members) {
    if (worker.task.parentTaskId) groups.get(worker.task.parentTaskId)?.workers.push(worker)
  }
  return [...groups.values()]
}

/** A link is for an assignment, including a return and its prior version.
 * Resolve owners against the already clipped journal, never the live tail. */
export function connectionHistory (records: TeamRecord[], task: SubagentTask) {
  const versions = new Map<string, number>()
  const rows = publicEvents(records).filter(record => {
    const snapshot = record.task
    if (snapshot && assignmentKey(snapshot) === assignmentKey(task)) {
      versions.set(snapshot.taskId, snapshot.assignment?.attempt ?? 1)
    }
    return versions.has(operatorOf(record))
  })
  return rows.map(record => ({ record, attempt: versions.get(operatorOf(record))! })).reverse()
}

/** A chat card has less room than the board. Keep one stripe per assignment
 * for small teams and a proportional summary across all assignments for large
 * ones. Index reports once even when every member is a direct report. */
export function progressStripes (tasks: SubagentTask[], now: number, live: boolean) {
  const reports = new Map<string, TeamLink[]>()
  const results: { tone: TeamLink['kind']; weight: number; task?: SubagentTask }[] = []
  const totals = new Map<TeamLink['kind'], number>()
  for (const task of tasks) {
    if (!task.parentTaskId) continue
    const group = reports.get(task.parentTaskId) ?? []
    group.push(teamLink(task, now, live))
    reports.set(task.parentTaskId, group)
  }
  const alert = (s: TeamLink) => s.kind === 'unverified' || s.kind === 'approval' || !live && s.kind === 'silent'
  for (const task of tasks) {
    if (task.parentTaskId) continue
    const direct = teamLink(task, now, live)
    const states = reports.get(task.taskId) ?? []
    const tone = direct.kind === 'accepted' ? 'accepted'
      : direct.kind === 'issue' || states.some(s => s.kind === 'issue') ? 'issue'
      : alert(direct) || states.some(alert) ? 'approval'
      : direct.kind === 'handoff' || states.some(s => s.kind === 'handoff') ? 'handoff'
      : states.some(s => s.moving) ? 'working' : states.some(s => s.kind === 'silent') ? 'silent' : direct.kind
    results.push({ tone, weight: 1, task })
    const band = ['working', 'rework', 'checking', 'silent'].includes(tone) ? 'working'
      : tone === 'handoff' ? 'returning'
      : tone === 'accepted' || tone === 'approval' || tone === 'issue' || tone === 'returning' ? tone : 'dispatch'
    totals.set(band, (totals.get(band) ?? 0) + 1)
  }
  if (results.length <= 24) return results
  const order: TeamLink['kind'][] = ['accepted', 'returning', 'working', 'dispatch', 'approval', 'issue']
  return order.filter(tone => totals.has(tone)).map(tone => ({ tone, weight: totals.get(tone)!, task: undefined }))
}

