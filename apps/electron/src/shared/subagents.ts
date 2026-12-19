export const SUBAGENT_MODES = ['auto', 'parallel', 'off'] as const
export type SubagentMode = typeof SUBAGENT_MODES[number]
export interface SubagentOptions {
  mode: SubagentMode
  maxParallel: number
}

export const DEFAULT_SUBAGENT_OPTIONS: Readonly<SubagentOptions> = { mode: 'auto', maxParallel: 4 }
export const MAX_SUBAGENT_PARALLELISM = 6

export function normalizeSubagentOptions (value: unknown): SubagentOptions {
  const options = value as Partial<SubagentOptions> | null
  const maxParallel = options?.maxParallel
  return {
    mode: options?.mode === 'parallel' || options?.mode === 'off' ? options.mode : 'auto',
    maxParallel: typeof maxParallel === 'number' && Number.isInteger(maxParallel)
      ? Math.min(MAX_SUBAGENT_PARALLELISM, Math.max(1, maxParallel))
      : DEFAULT_SUBAGENT_OPTIONS.maxParallel
  }
}

export type SubagentAction = { type: 'stop' } | { type: 'steer'; text: string }
export type SubagentStatus = 'queued' | 'running' | 'reviewing' | 'handoff' | 'completed' | 'failed' | 'cancelled'

/** Wire snapshot from the parent stream. Only the last result is public. */
export interface SubagentProgress {
  taskId: string
  parentTaskId?: string
  index: number
  description: string
  status: SubagentStatus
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

export interface SubagentTask extends SubagentProgress {
  seq: number
  updatedAt: number
  activity: Array<{ kind: 'tool' | 'instruction'; text: string; elapsedMs: number; seq: number; summary?: string }>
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
  return typeof task.taskId === 'string' && !!task.taskId && typeof task.description === 'string' &&
    typeof task.status === 'string' && ['queued', 'running', 'reviewing', 'handoff', 'completed', 'failed', 'cancelled'].includes(task.status) &&
    ['index', 'elapsedMs', 'toolCount', 'inputTokens', 'outputTokens', 'totalCost'].every(key =>
      typeof task[key] === 'number' && Number.isFinite(task[key]) && task[key] >= 0) &&
    ['parentTaskId', 'model', 'prompt', 'tool', 'toolSummary', 'instruction', 'result', 'error'].every(key =>
      task[key] === undefined || typeof task[key] === 'string')
}
