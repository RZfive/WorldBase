import {
  normalizeSubagentOptions, subagentActive, subagentRoot,
  type SubagentActivity, type SubagentOptions, type SubagentProgress, type SubagentTask, type TeamTurn
} from './subagents.js'
import type { LocalAgentKind } from './local-agent-types.js'

export function aiChoosesWorkers (turn?: TeamTurn): boolean {
  return !turn || turn.mode === 'auto' || turn.mode === 'parallel' ||
    (turn.mode === 'team' && turn.aiSelection === true && turn.executors?.length === 0)
}

/** The picker can explicitly constrain a team. Otherwise supply installed
 * candidates to the planner, without interpreting names, counts or intent. */
export function teamTurn (
  settings: SubagentOptions, input: TeamTurn | undefined, originalDraft: string, ordinary: boolean,
  available: readonly LocalAgentKind[] = []
): TeamTurn {
  const defaults = normalizeSubagentOptions(settings)
  const base: TeamTurn = { mode: defaults.mode, maxParallel: defaults.maxParallel, proposals: false, executors: [] }
  if (!ordinary || defaults.mode === 'off') {
    return { ...base, mode: defaults.mode === 'team' ? 'auto' : defaults.mode }
  }
  const options = input ? normalizeSubagentOptions(input) : defaults
  const turn = { ...base, mode: options.mode, maxParallel: Math.min(defaults.maxParallel, options.maxParallel) }
  // /team is a mode switch. It neither names a worker nor authorizes execution.
  if (!input && /^\/team(?:\s|$)/iu.test(originalDraft.trimStart())) turn.mode = 'team'
  if (turn.mode === 'off') return turn
  if (!input || aiChoosesWorkers(input)) {
    if (originalDraft.trim()) turn.executors = [...new Set(available)].map(kind => ({ kind }))
    return turn
  }
  if (!Array.isArray(input.executors)) return turn
  for (const worker of input.executors) {
    if (!worker || !['codex', 'claude', 'opencode'].includes(worker.kind) ||
        turn.executors.some(entry => entry.kind === worker.kind)) continue
    if (worker.model !== undefined && (typeof worker.model !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9/@._:+-]{0,159}$/.test(worker.model))) {
      throw new Error('Invalid local model selection.')
    }
    turn.executors.push({ kind: worker.kind, ...(worker.model ? { model: worker.model } : {}) })
  }
  turn.proposals = input.proposals === true
  return turn
}

/** Never trust a renderer turn or a Bot draft to alter the cross-run budget. */
export function runOptions (settings: SubagentOptions, turn: TeamTurn): SubagentOptions {
  const defaults = normalizeSubagentOptions(settings)
  return { ...defaults, mode: turn.mode, maxParallel: Math.min(defaults.maxParallel, turn.maxParallel) }
}

export type TeamRunStatus = 'live' | 'partial' | 'interrupted' | 'stopped' | 'failed' | 'completed'
export interface TeamRun {
  rootId: string
  label: string
  createdAt: number
  updatedAt: number
  maxParallel: number
  sharedMaxParallel?: number
  status: TeamRunStatus
  /** Only returned to the owning renderer, while attached to an actual run. */
  sessionId?: string
  /** The most recent visible result, never a partial token stream. */
  report?: string
  /** The chat's original transcript writer left before this report arrived. */
  backgroundReport?: boolean
  lastOrder: number
  mode: SubagentOptions['mode']
  retained: boolean
  contactCount?: number
}

export interface TeamRecord {
  order: number
  at: number
  seq: number
  callId: string
  task?: SubagentProgress
  owner?: string
  todo?: Array<{ title: string; status: string }>
  action?: 'followup' | 'answered' | 'followupFailed' | 'followupStopped' | 'granted' | 'autoGranted' | 'reviewGranted' | 'denied' | 'requested' | 'reviewPart' | 'workerProgress' | 'stop' | 'steer' | 'received' | 'unavailable' | 'adopted' | 'finished' | 'interrupted'
  detail?: string
}

export interface TeamArtifact {
  taskId: string
  file: string
  baseline: string
  version: string
  status: 'staged' | 'applied' | 'changed' | 'missing' | 'matched' | 'reverted'
}

export interface TeamPage {
  run: TeamRun
  records: TeamRecord[]
  more: boolean
  artifacts: TeamArtifact[]
  /** Public task keys only. The CLI binding itself never leaves the host. */
  retainedTasks?: Array<{ taskId: string; model?: string; busy: boolean }>
}

export interface TeamReadRequest {
  conversationId: string
  rootId: string
  after?: number
}

export interface TeamContact extends TeamReadRequest { taskId: string }
export type TeamQuestion = TeamContact & { question: string }
export type TeamReply = 'answered' | 'declined' | 'stopped' | 'invalid' | 'unavailable' | 'busy' | 'failed'

export interface TeamFileRequest extends TeamReadRequest {
  taskId: string
  file: string
  version: string
}

export type TeamChange = { conversationId: string; rootId: string }
export type TeamActive = TeamChange & {
  label: string
  attention: number
  running: number
  members?: number
  queued?: number
  quiet?: number
  waiting?: number
}
/** A project-level index, deliberately free of session IDs, paths and transcripts. */
export interface TeamInboxItem extends TeamActive {
  project?: string
  updatedAt: number
  lastOrder: number
  status: TeamRunStatus
  staged: number
  pending: boolean
  backgroundReport: boolean
}
export type TeamSeen = TeamChange & { lastOrder: number }
export interface TeamAPI {
  installed: () => Promise<Array<{ kind: import('./local-agent-types.js').LocalAgentKind; name: string; agentId: string }>>
  active: () => Promise<TeamActive[]>
  inbox: () => Promise<TeamInboxItem[]>
  acknowledge: (request: TeamSeen) => Promise<boolean>
  attach: (request: TeamReadRequest) => Promise<string | null>
  list: (conversationId: string) => Promise<TeamRun[]>
  read: (request: TeamReadRequest) => Promise<TeamPage | null>
  ask: (request: TeamQuestion) => Promise<TeamReply>
  stopQuestion: (request: TeamContact) => Promise<boolean>
  release: (request: TeamReadRequest) => Promise<boolean>
  preview: (request: TeamFileRequest) => Promise<TeamFilePreview>
  apply: (request: TeamFileRequest) => Promise<boolean>
  onChanged: (listener: (change: TeamChange) => void) => () => void
}

export interface TeamFilePreview {
  before: string
  after: string
  status: TeamArtifact['status']
}

const executorNames = { worldbase: 'WorldBase', claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' } as const
export const executorName = (kind: keyof typeof executorNames) => executorNames[kind]

/** Count current assignments once. A selected CLI is not a worker until
 * the native stream records an assignment, and a retry keeps its identity. */
export function localTeamCounts (roster: SubagentProgress[]) {
  const counts = new Map<LocalAgentKind, number>()
  for (const task of roster) {
    const kind = task.assignment?.executor
    if (kind && kind !== 'worldbase') counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return Array.from(counts, ([kind, count]) => ({ kind, count, name: executorName(kind) }))
}

export const assignmentKey = (task: SubagentProgress) => task.assignment?.id ?? task.taskId
export const awaitingApproval = (task: SubagentProgress) =>
  task.status === 'reviewing' || (task.status === 'queued' || task.status === 'running') && task.phase === 'awaitingApproval'
export const reviewingPackage = (task: SubagentProgress) => task.status === 'queued' && task.phase === 'reviewingApproval'
export const teamQueued = (task: SubagentProgress) =>
  task.status === 'queued' && !awaitingApproval(task) && !reviewingPackage(task)
export const teamBusy = (task: SubagentProgress) =>
  task.status === 'running' && task.phase !== 'waitingChildren' && !awaitingApproval(task)
export const acceptedTask = (task: SubagentProgress) =>
  task.status === 'completed' && (!task.assignment || task.assignment.review?.decision === 'accept')
export const needsAttention = (task: SubagentProgress) =>
  awaitingApproval(task) || task.status === 'failed' || task.status === 'handoff' ||
  task.assignment?.review?.decision === 'unverified'

/** A finished attempt is immutable except for a single authenticated review
 * transition from its actual parent. Do not allow stale success to resurrect
 * cancelled work, or a nested result to be attributed to another batch. */
export function validTransition (previous: SubagentProgress | undefined, snapshot: SubagentProgress): boolean {
  const decision = snapshot.assignment?.review
  if (decision && (!decision.evidence.trim() ||
      decision.reviewer !== (snapshot.parentTaskId ?? subagentRoot(snapshot.taskId)) ||
      decision.decision === 'accept' && snapshot.status !== 'completed' ||
      subagentActive(snapshot.status))) return false
  if (!previous) return true
  if (previous.taskId !== snapshot.taskId || previous.parentTaskId !== snapshot.parentTaskId ||
      previous.assignment?.id !== snapshot.assignment?.id ||
      previous.assignment?.attempt !== snapshot.assignment?.attempt ||
      previous.assignment?.executor !== snapshot.assignment?.executor ||
      previous.assignment?.scope !== snapshot.assignment?.scope ||
      previous.assignment?.acceptance !== snapshot.assignment?.acceptance ||
      JSON.stringify(previous.assignment?.materials ?? []) !== JSON.stringify(snapshot.assignment?.materials ?? [])) return false
  if (!subagentActive(previous.status)) {
    return !!decision && !previous.assignment?.review && previous.status === snapshot.status
  }
  return !decision
}

export function reduceTask (
  previous: SubagentTask | undefined, snapshot: SubagentProgress, seq: number, at: number, limit = 20
): SubagentTask | undefined {
  if (previous && seq <= previous.seq || !validTransition(previous, snapshot)) return
  if (previous && !subagentActive(previous.status)) {
    return { ...previous, seq, updatedAt: at, assignment: { ...previous.assignment!, review: snapshot.assignment!.review } }
  }
  const { instruction, step, ...progress } = snapshot
  const activity: SubagentActivity[] = previous?.activity.slice() ?? []
  if (step) {
    let open = -1
    if (step.state !== 'started') {
      for (let i = activity.length - 1; i >= 0; i--) {
        if (activity[i].callId === step.callId && activity[i].state === 'started') { open = i; break }
      }
    }
    const item: SubagentActivity = {
      kind: 'tool', seq, text: step.name, elapsedMs: snapshot.elapsedMs,
      summary: step.summary, callId: step.callId, state: step.state,
      exitCode: step.exitCode, artifact: step.artifact
    }
    if (step.state !== 'started') item.endMs = snapshot.elapsedMs
    if (open < 0) activity.push(item)
    else {
      const start = activity[open]
      activity[open] = {
        ...start, ...item, seq: start.seq, elapsedMs: start.elapsedMs,
        summary: item.summary ?? start.summary, artifact: item.artifact ?? start.artifact
      }
    }
  } else if (snapshot.tool && snapshot.toolCount > (previous?.toolCount ?? 0)) {
    // Older harnesses only sent a tool label. Do not invent a success.
    activity.push({ kind: 'tool', seq, text: snapshot.tool, elapsedMs: snapshot.elapsedMs, summary: snapshot.toolSummary })
  }
  if (instruction) activity.push({ kind: 'instruction', seq, text: instruction, elapsedMs: snapshot.elapsedMs })
  return {
    ...progress, prompt: progress.prompt ?? previous?.prompt, seq, updatedAt: at, activity: activity.length > limit ? activity.slice(-limit) : activity,
    queuedAt: previous?.queuedAt ?? at,
    startedAt: previous?.startedAt ?? (snapshot.status !== 'queued' && (subagentActive(snapshot.status) || snapshot.elapsedMs > 0)
      ? at - snapshot.elapsedMs : undefined),
    endedAt: subagentActive(snapshot.status) ? undefined : at
  }
}

/** Only projected attempts have a dispatch. It comes from the journal's
 * outer tool call, never an executor-supplied step or a tool argument. */
export type TeamAttempt = SubagentTask & { dispatchId: string }

/** One reader per open view. The archive only appends immutable records.
 * Keep the prefix already folded so 36 active workers don't replay their
 * entire history on every tool progress frame. Rewind or a different
 * journal invalidates the prefix. Previously returned snapshots stay intact. */
export function createTeamProjection () {
  const attempts = new Map<string, TeamAttempt>()
  let offset = 0
  let first: TeamRecord | undefined
  let last: TeamRecord | undefined
  let finished = false
  return (records: TeamRecord[], status: TeamRunStatus, through = Infinity): TeamAttempt[] => {
    if (last && (last.order > through || records[0] !== first || records[offset - 1] !== last)) {
      attempts.clear()
      offset = 0
      finished = false
      last = undefined
    }
    first = records[0]
    while (offset < records.length && records[offset].order <= through) {
      const record = records[offset++]
      last = record
      if (record.action === 'finished' || record.action === 'interrupted') finished = true
      if ((record.action === 'reviewPart' || record.action === 'workerProgress') && record.owner) {
        // Local progress never replaces the Rust status, sequence or tool step.
        const active = attempts.get(record.owner)
        if (active?.status === 'running' && !finished && record.detail) {
          const updatedAt = Math.max(active.updatedAt, record.at)
          attempts.set(record.owner, {
            ...active, updatedAt, elapsedMs: active.elapsedMs + updatedAt - active.updatedAt, toolSummary: record.detail
          })
        }
      }
      if (!record.task) continue
      const id = record.task.taskId
      const previous = attempts.get(id)
      const task = reduceTask(previous, record.task, record.seq, record.at, Infinity)
      if (!task) continue
      // A review can arrive after a newer dispatch. Neither that receipt,
      // a retry nor a nested call creates another group of desks.
      const dispatchId = previous?.dispatchId ?? attempts.get(assignmentKey(task))?.dispatchId ??
        (task.parentTaskId ? attempts.get(task.parentTaskId)?.dispatchId : undefined) ?? record.callId
      attempts.set(id, { ...task, dispatchId })
    }
    const result = [...attempts.values()]
    // Before the terminal event, a historical cursor must not inherit a
    // future verdict. At the live edge, also handle old runs missing a footer.
    if (status === 'live' || through !== Infinity && !finished) return result
    return result.map(task => !subagentActive(task.status) ? task : {
      ...task, status: 'cancelled' as const, interrupted: status !== 'stopped', phase: undefined, tool: undefined
    })
  }
}

export function attemptsAt (records: TeamRecord[], through = Infinity): SubagentTask[] {
  return createTeamProjection()(records, 'live', through)
}

/** One entry per logical assignment. A superseded lead's old subtree stays
 * inspectable in history but never inflates the current roster. */
export function currentAssignments<T extends SubagentProgress> (tasks: T[]): T[] {
  const current = new Map<string, T>()
  for (const task of tasks) {
    const key = assignmentKey(task)
    const known = current.get(key)
    if (!known || (known.assignment?.attempt ?? 0) < (task.assignment?.attempt ?? 0)) current.set(key, task)
  }
  const retired = new Set(tasks.filter(task => current.get(assignmentKey(task))?.taskId !== task.taskId).map(task => task.taskId))
  return [...current.values()].filter(task => !task.parentTaskId || !retired.has(task.parentTaskId))
}

/** A replay is a point-in-time view. Never apply the eventual end status
 * before its event, nor treat an interrupted task as still executing. */
export function tasksForRun (records: TeamRecord[], status: TeamRunStatus, through = Infinity) {
  return createTeamProjection()(records, status, through)
}

export function teamStatus (task: SubagentTask): string {
  if (task.interrupted) return 'team.lost'
  if (task.phase && subagentActive(task.status)) return 'team.' + task.phase
  if (task.status === 'cancelled' || task.status === 'failed' || task.status === 'handoff') return 'chatUi.subagents.status.' + task.status
  if (task.assignment?.review) return 'team.' + task.assignment.review.decision
  if (task.assignment && task.status === 'completed') return 'team.submitted'
  return 'chatUi.subagents.status.' + task.status
}

export function teamStatusLabel (task: SubagentTask, t: (key: string) => string): string {
  const state = teamStatus(task)
  const verdict = task.assignment?.review?.decision
  return verdict && state !== 'team.' + verdict ? t(state) + ' · ' + t('team.' + verdict) : t(state)
}

// Keep the last reported state, but a long tool call is not a heartbeat.
// Silence never settles a task, reduces occupied slots or suggests a retry.
export const TEAM_QUIET_MS = 90_000
export const quietWorker = (task: SubagentTask, now: number) =>
  !!task.assignment && teamBusy(task) && now - task.updatedAt >= TEAM_QUIET_MS

export function avatarState (task: SubagentTask, now?: number) {
  if (task.interrupted || now !== undefined && quietWorker(task, now)) return undefined
  if (!subagentActive(task.status) && task.status !== 'completed') return task.status
  if (task.phase === 'waitingChildren') return 'queued'
  if (task.phase === 'awaitingApproval' || task.assignment?.review?.decision === 'unverified') return 'handoff'
  if (task.assignment && task.status === 'completed' && !acceptedTask(task)) return 'reviewing'
  return task.status
}

export function teamCounts (tasks: SubagentTask[], now?: number) {
  const roster = currentAssignments(tasks)
  const groups = roster.filter(task => !task.parentTaskId)
  return {
    people: roster.length + 1,
    groups: groups.length,
    accepted: groups.filter(acceptedTask).length,
    busy: roster.filter(t => teamBusy(t) && (now === undefined || !quietWorker(t, now))).length,
    quiet: now === undefined ? 0 : roster.filter(t => quietWorker(t, now)).length,
    reviewing: roster.filter(reviewingPackage).length,
    queued: roster.filter(teamQueued).length,
    waiting: roster.filter(t => t.phase === 'waitingChildren').length,
    attention: roster.filter(task => needsAttention(task) || task.interrupted).length,
    unverified: roster.filter(t => t.assignment?.review?.decision === 'unverified').length
  }
}
