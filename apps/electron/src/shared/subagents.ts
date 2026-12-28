import type { LocalAgentKind } from './local-agent-types.js'

export const SUBAGENT_MODES = ['auto', 'parallel', 'team', 'off'] as const
export type SubagentMode = typeof SUBAGENT_MODES[number]
export interface SubagentOptions {
  mode: SubagentMode
  maxParallel: number
  /** Desktop-wide budget controlled only by the user's saved preferences. */
  sharedMaxParallel?: number
}

export const DEFAULT_SUBAGENT_OPTIONS: Readonly<SubagentOptions> = { mode: 'auto', maxParallel: 4 }
// Matches the u8 transported by the native run protocol. This only limits
// simultaneous executions. Queued assignments and the roster are independent.
export const MAX_SUBAGENT_PARALLELISM = 255
export const MAX_REVIEW_FILES = 24

export function optionalTeamLimit (value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value)
    ? Math.min(MAX_SUBAGENT_PARALLELISM, Math.max(1, value)) : undefined
}

export function normalizeSubagentOptions (value: unknown): SubagentOptions {
  const options = value as Partial<SubagentOptions> | null
  const maxParallel = options?.maxParallel
  const shared = optionalTeamLimit(options?.sharedMaxParallel)
  return {
    mode: options?.mode === 'parallel' || options?.mode === 'team' || options?.mode === 'off' ? options.mode : 'auto',
    maxParallel: optionalTeamLimit(maxParallel) ?? DEFAULT_SUBAGENT_OPTIONS.maxParallel,
    ...(shared ? { sharedMaxParallel: shared } : {})
  }
}

export type SubagentAction = { type: 'stop' } | { type: 'steer'; text: string }
export type SubagentStatus = 'queued' | 'running' | 'reviewing' | 'handoff' | 'completed' | 'failed' | 'cancelled'

export type LocalSelection = { kind: LocalAgentKind; model?: string }
/** Never persisted to settings. The selection expires with the current turn. */
export interface TeamTurn {
  mode: SubagentMode
  maxParallel: number
  /** Managed mode can use an AI roster too. An explicit empty list alone stays internal. */
  aiSelection?: boolean
  executors: LocalSelection[]
  proposals: boolean
}

export interface SubagentAssignment {
  id: string
  attempt: number
  executor: 'worldbase' | LocalAgentKind
  scope: string
  acceptance: string
  materials?: string[]
  review?: {
    reviewer: string
    decision: 'accept' | 'retry' | 'unverified'
    evidence: string
  }
}

export interface SubagentStep {
  callId: string
  name: string
  state: 'started' | 'succeeded' | 'failed'
  summary?: string
  exitCode?: number
  artifact?: string
}

/** Wire snapshot from the parent stream. Only the last result is public. */
export interface SubagentProgress {
  taskId: string
  parentTaskId?: string
  index: number
  description: string
  status: SubagentStatus
  assignment?: SubagentAssignment
  phase?: 'waitingChildren' | 'awaitingApproval' | 'checking' | 'reviewingApproval' | 'reviewApproved' | 'preparing'
  step?: SubagentStep
  elapsedMs: number
  toolCount: number
  inputTokens: number
  outputTokens: number
  totalCost: number
  model?: string
  prompt?: string
  tool?: string
  toolSummary?: string
  instruction?: string
  result?: string
  error?: string
}

export interface SubagentActivity {
  kind: 'tool' | 'instruction'
  text: string
  elapsedMs: number
  seq: number
  summary?: string
  callId?: string
  state?: SubagentStep['state']
  endMs?: number
  exitCode?: number
  artifact?: string
}

export interface SubagentTask extends SubagentProgress {
  seq: number
  updatedAt: number
  queuedAt?: number
  startedAt?: number
  endedAt?: number
  interrupted?: boolean
  activity: SubagentActivity[]
}

export function subagentActive (status: SubagentStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'reviewing'
}

/** Only descendants of the current Rust stream can receive child actions. */
export function subagentRoot (taskId: string): string | undefined {
  if (typeof taskId !== 'string') return
  const start = taskId.indexOf(':subagent:')
  if (start <= 0 || !/^:subagent:1:[a-f0-9]{32}(:subagent:2:[a-f0-9]{32})?$/.test(taskId.slice(start))) return
  return taskId.slice(0, start)
}

export function isSubagentProgress (value: unknown): value is SubagentProgress {
  if (!value || typeof value !== 'object') return false
  const task = value as Record<string, unknown>
  if (task.phase !== undefined && !['waitingChildren', 'awaitingApproval', 'checking', 'reviewingApproval', 'reviewApproved', 'preparing'].includes(String(task.phase))) return false
  if (task.assignment !== undefined && !isAssignment(task.assignment)) return false
  if (task.step !== undefined) {
    const step = task.step as SubagentStep
    if (!step || typeof step.callId !== 'string' || typeof step.name !== 'string' ||
      !['started', 'succeeded', 'failed'].includes(step.state) ||
      step.exitCode !== undefined && !Number.isInteger(step.exitCode) ||
      step.summary !== undefined && typeof step.summary !== 'string' ||
      step.artifact !== undefined && typeof step.artifact !== 'string') return false
  }
  return typeof task.taskId === 'string' && !!task.taskId && typeof task.description === 'string' &&
    typeof task.status === 'string' && ['queued', 'running', 'reviewing', 'handoff', 'completed', 'failed', 'cancelled'].includes(task.status) &&
    ['index', 'elapsedMs', 'toolCount', 'inputTokens', 'outputTokens', 'totalCost'].every(key =>
      typeof task[key] === 'number' && Number.isFinite(task[key]) && task[key] >= 0) &&
    ['parentTaskId', 'model', 'prompt', 'tool', 'toolSummary', 'instruction', 'result', 'error'].every(key =>
      task[key] === undefined || typeof task[key] === 'string')
}

export function isAssignment (value: unknown): value is SubagentAssignment {
  const item = value as SubagentAssignment | undefined
  if (!item || typeof item.id !== 'string' || !Number.isInteger(item.attempt) || item.attempt < 1 || item.attempt > 3 ||
    !['worldbase', 'codex', 'claude', 'opencode'].includes(item.executor) ||
    typeof item.scope !== 'string' || typeof item.acceptance !== 'string' ||
    item.materials !== undefined && (!Array.isArray(item.materials) || !item.materials.every(s => typeof s === 'string'))) return false
  const review = item.review
  return review === undefined || !!review && typeof review.reviewer === 'string' &&
    ['accept', 'retry', 'unverified'].includes(review.decision) && typeof review.evidence === 'string'
}
