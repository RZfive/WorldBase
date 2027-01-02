import { subagentActive, type SubagentProgress } from '../../../shared/subagents.js'
import { assignmentKey, type TeamRecord } from '../../../shared/team.js'

export function operatorOf (record: TeamRecord) {
  return record.task?.taskId ?? record.owner ?? ''
}
export function isIssue (record: TeamRecord) {
  return record.task?.step?.state === 'failed' || record.task?.status === 'failed' || record.task?.status === 'handoff' ||
    record.task?.assignment?.review?.decision === 'retry' || record.task?.assignment?.review?.decision === 'unverified' ||
    record.action === 'denied' || record.action === 'followupFailed' || record.action === 'unavailable' || record.action === 'interrupted'
}

// A handoff remains a replay stop even when it has no failure to report.
export function eventSignal (record: TeamRecord) {
  if (!isIssue(record)) return undefined
  const task = record.task
  return task?.status === 'handoff' && !task.assignment?.review && task.step?.state !== 'failed' ? 'handoff' : 'issue'
}

export function isDecision (record: TeamRecord) {
  return !!record.task?.assignment?.review || !!record.task?.instruction ||
    !!record.action && !['finished', 'interrupted', 'workerProgress', 'reviewPart'].includes(record.action)
}

export type Segment = { state: string; start: number; end: number; order: number }

function activePhase (task: SubagentProgress) {
  return task.phase ?? task.status
}

/** Each lane uses the same clock. Events are ordered by host receipt, and
 * several changes in one millisecond can occupy the same point on the chart. */
export function timelineLanes (records: TeamRecord[], until: number) {
  const lanes = new Map<string, Segment[]>()
  const open = new Map<string, Segment>()
  for (const record of records) {
    if (record.action === 'finished' || record.action === 'interrupted') {
      for (const segment of open.values()) segment.end = Math.max(record.at, segment.start)
      open.clear()
    }
    const task = record.task
    if (!task) continue
    const id = assignmentKey(task)
    const previous = open.get(id)
    const state = activePhase(task)
    if (previous?.state === state) continue
    if (previous) previous.end = Math.max(previous.start, record.at)
    open.delete(id)
    const lane = lanes.get(id) ?? []
    const segment: Segment = { start: record.at, end: record.at, state, order: record.order }
    if (subagentActive(task.status)) {
      segment.end = Math.max(record.at, until)
      open.set(id, segment)
    }
    if (task.assignment?.review) segment.state = task.assignment.review.decision
    lane.push(segment)
    lanes.set(id, lane)
  }
  return lanes
}

/** Keep starts, ends and decisions. Drop repeated token-only snapshots. */
export function publicEvents (records: TeamRecord[]) {
  const last = new Map<string, string>()
  const progress = new Map<string, string | undefined>()
  return records.filter(record => {
    // A periodic heartbeat updates the live clock. Keep only changes
    // in the timeline so long waits do not bury reviews or retries.
    const owner = operatorOf(record)
    if (record.action === 'workerProgress') {
      if (progress.has(owner) && progress.get(owner) === record.detail) return false
      progress.set(owner, record.detail)
    } else progress.delete(owner)
    const task = record.task
    if (!task) return true
    const state = activePhase(task)
    const changed = state !== last.get(task.taskId)
    last.set(task.taskId, state)
    return changed || task.step || task.assignment?.review || task.instruction
  })
}
