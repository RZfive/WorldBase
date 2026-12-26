import {
  normalizeSubagentOptions, subagentActive, subagentRoot,
  type SubagentActivity, type SubagentOptions, type SubagentProgress, type SubagentTask, type TeamTurn
} from './subagents.js'
import type { LocalAgentKind } from './local-agent-types.js'

// A demo can be continued only from the immediately preceding, unsent
// assignment. This is deliberately narrower than ordinary conversation repair.
const nativeCorrection = /^(?:请|直接|就)?用(?:你|你们|WorldBase)?自己(?:的)?(?:原生|内置)?能力(?:来|再)?(?:执行|演示|做|跑)?(?:一次|一下)?[。！!]?$/iu

export function demoIntent (draft: string, pending?: string): string {
  return pending && nativeCorrection.test(draft.trim()) ? pending + '\n' + draft.trim() : draft
}

function workerNumber (raw: string): number | undefined {
  const value = raw.normalize('NFKC').replace(/两/g, '二')
  if (/^\d+$/u.test(value)) return Number(value)
  const digits = '零一二三四五六七八九'
  const n = /^([一二三四五六七八九]百)?零?([一二三四五六七八九]?十)?([一二三四五六七八九])?$/u.exec(value)
  if (!n) return
  return (n[1] ? digits.indexOf(n[1][0]) * 100 : 0) +
    (n[2] ? (n[2] === '十' ? 1 : digits.indexOf(n[2][0])) * 10 : 0) +
    (n[3] ? digits.indexOf(n[3]) : 0)
}

/** A direct invitation in the fresh composer draft can preselect a worker.
 * This is one turn only. Package authorization uses the host's current mode.
 * Match a command at the start, not names in prose, examples or logs. */
function invitation (draft: string): { kinds: LocalAgentKind[]; demoCount?: number } | undefined {
  const [command, correction, ...more] = draft.trim().replace(/^\/team\s+/iu, '').trimStart().split(/\r?\n/u)
  if (!command || /[?？]|(?:为什么|如何|怎么|能否|不需要|不用|无需|不让|禁止|取消|停止|避免|关闭)|\b(?:never|without|don['’]t|not)\b/iu.test(command)) return
  if (/(?:不要?|(?<!分)别)\s*(?:再|真[正的]?|实际)?\s*(?:使用|用|让|加|调|派|启|开|控制|拉起|执行|运行|参与)|(?:只|仅)(?:需|要|做)?(?:说明|讲解|解释|模拟)/u.test(command)) return
  const start = command.replace(/^(?:(?:请|帮我|给我|麻烦|也|再|同时|这次|这轮|本轮|直接|试着|一起|并行|并发|演示(?:一?下)?)\s*)+/u, '')
  const verb = /^(?:加入|加上|叫上|带上|拉上|邀请|派给|交给|调用|调度|控制|指挥|启动|运行|执行|拉起|派出|启用|使用|用|让|请|把|(?:please\s+)?(?:add|invite|include|use|ask|run|launch|spawn|start|assign\s+to|delegate\s+to|bring\s+in)\s+)\s*/iu.exec(start)
  let rest = start.slice(verb?.[0].length ?? 0)
  // Count belongs to the assignment request. Enable each kind once, without
  // interpreting a requested number of workers as a new concurrency limit.
  const local = /^(?:本地|本机)的?\s*/u
  const count = /^([1-9１-９][\d０-９]*|[一二两三四五六七八九十百千][零一二两三四五六七八九十百千]*)\s*(?:[个路位名台]\s*)?/u
  const kinds = new Set<LocalAgentKind>()
  let quantity: number | undefined
  let mentions = 0
  while (rest) {
    const target = rest.replace(local, '')
    const requested = count.exec(target)
    const candidate = target.slice(requested?.[0].length ?? 0).replace(local, '')
    const name = /^@?(claude[ _-]*code|claude(?![ _-]*code)|codex|open[ _-]*code)(?:[ _-]*cli)?(?![a-z0-9_.\/-])\s*/iu.exec(candidate)
    if (!name) break
    mentions++
    quantity = requested && workerNumber(requested[1]) || undefined
    const kind = name[1].toLowerCase().replace(/[ _-]/g, '')
    kinds.add(kind === 'claudecode' || kind === 'claude' ? 'claude' : kind === 'codex' ? 'codex' : 'opencode')
    rest = candidate.slice(name[0].length)
    const separator = /^(?:、|，|,|和|与|及|还有|以及|\+|&|and\b)\s*/iu.exec(rest)
    if (!separator) break
    rest = rest.slice(separator[0].length)
  }
  // A name followed by an explanation or a problem report is not an invitation.
  const action = rest.replace(/^(?:(?:也|都|一并|一起|同时|来|给我|帮我)\s*)+/u, '')
  const context = action.replace(/^(?:并发|并行)(?:执行|运行)?(?:的?演示)?\s*/u, '')
  if (!kinds.size || /^(?:还是|仍然|依然|又)?(?:没有|没能|失败|报错|出错|无法|不)/u.test(context)) return
  if (/^(?:的|时|后|之前|之后|这个词|这个名字|为例|作为例|文档|教程|配置|说明|是|支持|插件|选项|按钮|功能|接入|命令|安装|登录|版本|参数|--|API\b|SDK\b|docs?\b|as (?:an? )?example\b)/iu.test(context)) return
  if ((!verb || verb[0].trim() === '把') && !/^(?:拉进|加进|加到|加入|参与|协作|工作|运行|执行|负责|并行|并发|跑|演示|做|处理|检查|看看|审查|复核|验证|分析|完成|写|修复|测试|实现)/u.test(action)) return
  // Only a standalone, explicitly numbered demonstration has an exact roster.
  // A real task ("演示控制4个 Claude Code 审查项目") keeps the general planner.
  const demo = mentions === 1 && quantity && quantity <= 65535 && !more.length &&
    (correction === undefined || nativeCorrection.test(correction)) &&
    /演示|展示|demo\b/iu.test(command) &&
    /^(?:并行|并发|同时|执行|运行|工作|任务|的|演示|展示|做|跑|一下|一次|协作|[。！!\s])*$/u.test(action)
  return { kinds: [...kinds], demoCount: demo ? quantity : undefined }
}

export function requestedLocalExecutors (draft: string): LocalAgentKind[] {
  return invitation(draft)?.kinds ?? []
}

export function requestedDemoCount (draft: string, selected?: LocalAgentKind[]): number | undefined {
  const request = invitation(draft)
  if (selected && (selected.length !== 1 || request?.kinds[0] !== selected[0])) return
  return request?.demoCount
}

/** Only a fresh, ordinary user turn can request a local package. A manual
 * selection (including an explicit deselection) always wins over the draft. */
export function teamTurn (
  settings: SubagentOptions, input: TeamTurn | undefined, originalDraft: string, ordinary: boolean
): TeamTurn {
  const defaults = normalizeSubagentOptions(settings)
  const base: TeamTurn = { mode: defaults.mode, maxParallel: defaults.maxParallel, proposals: false, executors: [] }
  if (!ordinary || defaults.mode === 'off') {
    return { ...base, mode: defaults.mode === 'team' ? 'auto' : defaults.mode }
  }
  if (!input) {
    const requested = requestedLocalExecutors(originalDraft)
    if (requested.length) return { ...base, mode: 'team', executors: requested.map(kind => ({ kind })) }
    if (!/(?:不要?|无需|别|避免|禁止|取消|停止|关闭)(?:再|按|使用|开启|用|启用|以|进入|采用|走|进行|执行|的|这种|方式|做|来|模式|\s){0,6}(?:放羊|分级协作)/u.test(originalDraft) &&
      /按放羊|放羊了|开启分级协作|用分级协作|^放羊[，,。！!：:\s]|^\/team(?:\s|$)/iu.test(originalDraft.trim())) {
      base.mode = 'team'
    }
    return base
  }
  const options = normalizeSubagentOptions(input)
  const turn = { ...base, mode: options.mode, maxParallel: Math.min(defaults.maxParallel, options.maxParallel) }
  if (turn.mode !== 'team' || !Array.isArray(input.executors)) return turn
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
  action?: 'followup' | 'answered' | 'followupFailed' | 'followupStopped' | 'granted' | 'autoGranted' | 'reviewGranted' | 'denied' | 'requested' | 'stop' | 'steer' | 'received' | 'unavailable' | 'adopted' | 'finished' | 'interrupted'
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

/** One reader per open view. The archive only appends immutable records.
 * Keep the prefix already folded so 36 active workers don't replay their
 * entire history on every tool progress frame. Rewind or a different
 * journal invalidates the prefix. Previously returned snapshots stay intact. */
export function createTeamProjection () {
  const attempts = new Map<string, SubagentTask>()
  let offset = 0
  let first: TeamRecord | undefined
  let last: TeamRecord | undefined
  let finished = false
  return (records: TeamRecord[], status: TeamRunStatus, through = Infinity): SubagentTask[] => {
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
      if (!record.task) continue
      const id = record.task.taskId
      const task = reduceTask(attempts.get(id), record.task, record.seq, record.at, Infinity)
      if (task) attempts.set(id, task)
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
export const quietWorker = (task: SubagentTask, now: number) =>
  !!task.assignment && teamBusy(task) && now - task.updatedAt >= 90_000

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
