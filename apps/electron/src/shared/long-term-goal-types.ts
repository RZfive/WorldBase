import type { ScheduledTaskProgressEntry, TaskToolDetails } from './scheduled-task-trace.js'
import type { ToolRunDetails } from './tool-run-details.js'
import type { AIExecutionAuthMode } from './conversation-metadata.js'
import type { ReasoningEffortLevel } from './reasoning-effort.js'
import type { BotAcceptanceCheck, BotAcceptanceRunResult } from './bot-acceptance-types.js'
import type { BotCapabilityRequest } from './bot-capability-request-types.js'
import type { BotExtraWorkspaceFolder } from './bot-workspace-extension-types.js'
import type { BotApplicationAction } from './bot-application-actions.js'

export const BOT_RUN_CANCELLED = 'Bot run cancelled'
/** Desktop timers may wake late. Check again immediately before dispatch. */
export const BOT_FIXED_SCHEDULE_GRACE_MS = 60_000

export type BotMemoryShareScope = 'agent' | 'project' | 'user'

export type LongTermGoalStatus = 'active' | 'paused' | 'completed' | 'archived'
export type LongTermGoalRunStatus = 'running' | 'reviewing' | 'completed' | 'failed'
export type LongTermGoalNotificationLevel = 'silent' | 'badge' | 'notify'
export type LongTermGoalActivityActor = 'ai' | 'user' | 'system' | 'tool'
export type LongTermGoalActivityType =
  | 'goal_created'
  | 'goal_changed'
  | 'run_started'
  | 'task_completed'
  | 'gap_found'
  | 'plan_updated'
  | 'memory_written'
  | 'memory_compacted'
  | 'user_decision'
  | 'blocked'
  | 'milestone_completed'
  | 'review_completed'
  | 'project_bound'
  | 'replan'
  | 'capability_requested'
  | 'capability_resolved'
  | 'handoff_created'
  | 'handoff_completed'
  | 'trigger_wake'

export type LongTermGoalMemoryKind =
  | 'goal_profile'
  | 'execution_brief'
  | 'achievement'
  | 'skill'
  | 'progress_summary'
  | 'daily_review'
  | 'decision'
  | 'blocker'
  | 'plan'
  | 'artifact'

export type LongTermGoalSchedule =
  | {
    kind: 'once'
    runAt: string
  }
  | {
    kind: 'interval'
    everyMinutes: number
    startAt?: string
  }
  | {
    kind: 'daily'
    timeOfDay: string
  }
  | {
    kind: 'weekly'
    weekdays: number[]
    timeOfDay: string
  }
  | {
    kind: 'dates'
    dates: string[]
  }

export interface LongTermGoalNextTask {
  id: string
  title: string
  reason?: string
  priority: 'high' | 'medium' | 'low'
  status: 'todo' | 'running' | 'done' | 'skipped'
  dueAt?: string | null
  createdAt: string
  updatedAt: string
}

/**
 * 未来执行时间表的一个槽位。`source:'ai'` 由 run/复盘/重规划直接产出，
 * `source:'task'` 由 nextTasks 补齐以保证未来 24h 有可读安排。
 */
export interface LongTermGoalScheduleSlot {
  id: string
  at: string
  title: string
  reason?: string
  source: 'ai' | 'task'
}

export interface LongTermGoalInterventionQuestion {
  id: string
  question: string
  options: string[]
  reason?: string
}

export interface LongTermGoalIntervention {
  id: string
  goalId: string
  status: 'open' | 'answered' | 'dismissed'
  severity: 'decision' | 'blocked' | 'authorization' | 'info'
  title: string
  summary: string
  questions: LongTermGoalInterventionQuestion[]
  createdAt: string
  resolvedAt?: string | null
}

export interface BotMetricTarget {
  name: string
  target: number
  unit?: string
  direction: 'at_least' | 'at_most'
}

export interface BotMetricReading {
  value: number
  evidence: string
  verificationTool: string
}

export interface BotSettings {
  /** On demand keeps the saved schedule inactive, including daily reviews. */
  automationMode?: 'scheduled' | 'on_demand'
  /** Use only user-selected time slots, without adaptive retries or reviews. */
  fixedSchedule?: boolean
  authMode?: AIExecutionAuthMode
  keepAppOpen?: boolean
  selectedLocalAgentIds?: string[]
  browserUseEnabled?: boolean
  computerUseEnabled?: boolean
  successCriteria?: string
  completionPolicy?: 'continuous' | 'until_verified'
  /** Omit to retain a saved target, pass null to remove it. */
  metricTarget?: BotMetricTarget | null
  /** Optional per-Bot provider/model selection. Unset follows the active provider/model. */
  providerId?: string | null
  modelId?: string | null
  /** Optional per-Bot model tuning. Unset follows the provider/model default. */
  reasoningEffort?: ReasoningEffortLevel | null
  temperature?: number | null
  /** Allow local CLI agents backing this Bot to write inside the Bot workspace. */
  localAgentWriteEnabled?: boolean
  /** Only the user can opt a saved Bot into managed delegation. */
  teamEnabled?: boolean
  /** Inherit the current desktop limit when unset. */
  teamMaxParallel?: number
  /** Extra folders bound to this Bot (read = read-only host tools, read-write = workspace roots). */
  extraWorkspaceFolders?: BotExtraWorkspaceFolder[]
  /** Structured acceptance checks evaluated by the host before a run can complete. */
  acceptanceChecks?: BotAcceptanceCheck[]
  /** Which shared memory scopes this Bot can search (default agent + project). */
  memoryShareScopes?: BotMemoryShareScope[]
}

export interface BotCreationOptions extends BotSettings {
  draftGoalId?: string
  /** This turn only. Ask for a reviewable draft, never save or schedule it. */
  requestProposal?: boolean
  providerId?: string | null
  modelId?: string | null
  selectedMcpServerIds?: string[]
  selectedSkillIds?: string[]
  targetProjectIds?: string[]
  /** Inline image data URLs attached to this creation message. */
  images?: string[]
}

/** Editable defaults for the confirmation card. Never applied from the model's plan. */
export type BotCreationSuggestion = Pick<BotSettings, 'completionPolicy' | 'metricTarget' | 'fixedSchedule'>

/** Only user choices made on the creation card. Model proposals cannot opt in to a run. */
export interface BotLaunchOptions extends BotCreationSuggestion {
  runNow?: boolean
  automationMode?: 'scheduled' | 'on_demand'
  schedule?: LongTermGoalSchedule
}

/** Launch feedback travels back to the requesting window, never into Bot settings. */
export interface BotCreationResult extends LongTermGoalDefinition {
  launchReportId?: string
  launchError?: string
}

export interface LongTermGoalDefinition extends BotSettings {
  /** User-selected search hints for the approved plan. Never grant tool access. */
  applicationActions?: BotApplicationAction[]
  lastEvidence?: string[]
  /** Most recent verified measurement for the current target, even after a missed check. */
  lastMetricReading?: BotMetricReading & { measuredAt: string }
  stalledRuns?: number
  consecutiveFailures?: number
  id: string
  title: string
  objective: string
  status: LongTermGoalStatus
  providerId?: string | null
  modelId?: string | null
  schedule: LongTermGoalSchedule
  scheduleTaskId?: string | null
  reviewScheduleTaskId?: string | null
  dailyReviewTimeOfDay?: string
  selectedSkillIds: string[]
  selectedMcpServerIds: string[]
  /** 绑定的项目 id 列表（可多个）。定时执行与调整对话都会限定在这些项目上操作。 */
  targetProjectIds: string[]
  notificationPolicy: 'minimal' | 'normal'
  currentPhase?: string
  progressSummary?: string
  gapSummary?: string
  todayFocus?: string
  nextRunAt?: string | null
  nextReviewAt?: string | null
  lastRunAt?: string | null
  lastReviewAt?: string | null
  lastRunStatus?: LongTermGoalRunStatus | null
  nextTasks: LongTermGoalNextTask[]
  upcomingSchedule: LongTermGoalScheduleSlot[]
  openInterventions: LongTermGoalIntervention[]
  /** Derived from pending capability requests and draft plans, excluding open interventions. */
  pendingApprovalCount?: number
  memorySummary?: string
  /** Earlier reports remain viewable but are no longer evidence for this target. */
  targetChangedAt?: string
  createdAt: string
  updatedAt: string
}

export interface LongTermGoalActivityArtifact {
  kind: 'file' | 'url' | 'report' | 'memory' | 'conversation' | 'task'
  title: string
  ref: string
}

export interface LongTermGoalActivityEvent {
  id: string
  goalId: string
  runId?: string | null
  actor: LongTermGoalActivityActor
  type: LongTermGoalActivityType
  title: string
  summary: string
  details?: string
  artifacts: LongTermGoalActivityArtifact[]
  createdAt: string
}

export interface LongTermGoalMemoryEntry {
  id: string
  goalId: string
  kind: LongTermGoalMemoryKind
  title: string
  content: string
  importance: number
  sourceRunId?: string | null
  createdAt: string
  updatedAt: string
}

export interface LongTermGoalDailyReview {
  id: string
  goalId: string
  date: string
  runId?: string | null
  progressSummary: string
  gapAnalysis: string
  nextPlan: string[]
  blockers: string[]
  notificationLevel: LongTermGoalNotificationLevel
  needsUserInput: boolean
  createdAt: string
  updatedAt: string
}

export type LongTermGoalRunProgressEntry = Omit<ScheduledTaskProgressEntry, 'tool'>

export interface LongTermGoalRunToolRun extends TaskToolDetails {
  startedAt?: number
  endedAt?: number
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  progress: Array<{
    stage: string
    detail?: string
  }>
}

export interface BotOutputFile {
  /** Relative to the Bot's managed workspace, or absolute for authorized external writes. */
  path: string
  size: number
  mtimeMs: number
  /** Bounded local history copy. It can expire independently of the report. */
  snapshotPath?: string
}

export interface BotRunOutputs {
  /** Absent on historical records that predate file tracking. */
  outputFiles?: BotOutputFile[]
  outputFilesTruncated?: boolean
}

export interface LongTermGoalRun extends BotRunOutputs {
  id: string
  goalId: string
  scheduledReportId?: string | null
  evidence?: string[]
  verificationTool?: string
  /** Preserve the threshold used for this run even after the user changes the target. */
  metricTarget?: BotMetricTarget
  metricReading?: BotMetricReading
  status: LongTermGoalRunStatus
  startedAt: string
  finishedAt?: string | null
  progressSummary: string
  gapToGoal: string
  resultText?: string
  thinkingText?: string
  progress: LongTermGoalRunProgressEntry[]
  toolRuns: LongTermGoalRunToolRun[]
  error?: string
  notificationLevel: LongTermGoalNotificationLevel
  acceptanceChecks?: BotAcceptanceRunResult | null
  triggerEventIds?: string[]
  createdAt: string
  updatedAt: string
}

export interface LongTermGoalConversationTurn extends BotRunOutputs {
  id: string
  goalId: string
  role: 'user' | 'assistant'
  content: string
  /** Inline data URLs attached to a user turn (images). */
  images?: string[]
  thinking?: string
  toolRuns?: LongTermGoalRunToolRun[]
  createdAt: string
  appliedChangeId?: string | null
}

export interface LongTermGoalChangeSet {
  id: string
  goalId: string
  sourceTurnId: string
  summary: string
  before: Partial<LongTermGoalDefinition>
  after: Partial<LongTermGoalDefinition>
  requiresConfirmation: boolean
  status: 'draft' | 'applied' | 'cancelled'
  createdAt: string
  appliedAt?: string | null
}

export interface BotMemoryStats {
  entryCount: number
  entryLimit: number
  storedBytes: number
  storageLimitBytes: number
  contextBytes: number
  contextLimitBytes: number
  selectedIds: string[]
}

export interface LongTermGoalSnapshot {
  /** Derived on read. Byte counts use UTF-8, including the serialized entry metadata. */
  memoryStats?: Record<string, BotMemoryStats>
  goals: LongTermGoalDefinition[]
  runs: LongTermGoalRun[]
  reviews: LongTermGoalDailyReview[]
  activities: LongTermGoalActivityEvent[]
  memories: LongTermGoalMemoryEntry[]
  conversations: LongTermGoalConversationTurn[]
  changeSets: LongTermGoalChangeSet[]
  /** Pending / resolved capability requests (model may request, only the user approves). */
  capabilityRequests?: BotCapabilityRequest[]
}

export type LongTermGoalSaveInput = Partial<LongTermGoalDefinition> & {
  title: string
  objective: string
  schedule?: LongTermGoalSchedule
}

export interface LongTermGoalMessageResult {
  turn: LongTermGoalConversationTurn
  assistantTurn: LongTermGoalConversationTurn
  /** Pending setting changes proposed by this reply. */
  capabilityRequests?: BotCapabilityRequest[]
  changeSet?: LongTermGoalChangeSet | null
  goal: LongTermGoalDefinition
  phase?: 'clarifying' | 'proposal'
  thinking?: string
  toolRuns?: LongTermGoalRunToolRun[]
  proposal?: {
    title: string
    objective: string
    summary: string
    before: Partial<LongTermGoalDefinition>
    after: Partial<LongTermGoalDefinition>
    creationSuggestion?: BotCreationSuggestion
    questions: Array<{ id: string; question: string; options: string[]; reason?: string }>
  } | null
}

export interface LongTermGoalStreamEvent extends ToolRunDetails {
  summary?: string
  filePath?: string
  type: 'thinking' | 'token' | 'reset' | 'tool_start' | 'tool_end' | 'progress' | 'web_search_result' | 'web_fetch_result' | 'done' | 'error'
  content?: string
  name?: string
  callId?: string
  message?: { role?: string; content?: string }
  thinking?: string
  error?: string
  stage?: string
  detail?: string
  query?: string
  engine?: string
  access?: import('./web-search.js').WebSearchDetails['access']
  results?: import('./web-search.js').WebSearchResultItem[]
  result?: { url: string; title?: string; [key: string]: unknown }
}

/** 轻量重规划（replan）产出：不执行工作，只更新执行安排与可选目标 patch。 */
export interface LongTermGoalReplanResult {
  summary: string
  nextRunAt?: string | null
  upcomingSchedule: Array<{ at: string; title: string; reason?: string }>
  nextTasks: string[]
  goalPatch?: {
    objective?: string
    todayFocus?: string
    currentPhase?: string
  }
}
