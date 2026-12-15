import { randomUUID } from 'node:crypto'
import type { mainState } from './state.js'

type Sources = Pick<typeof mainState, 'longTermGoalService' | 'terminalManager' | 'listCreativeCanvasVideos'>
type Action = 'run' | 'pause' | 'resume'
type State = 'ready' | 'running' | 'paused' | 'completed' | 'failed' | 'queued' | 'stopped'
interface Row {
  kind: 'bot' | 'terminal' | 'studio' | 'video'
  id: string
  title: string
  status: State
  actions?: Action[]
}

// The harness already owns the chat, room, project, scheduler and saved
// Studio queues. Only transient IPC requests need a lifetime here.
const studio = new Set<string>()
export async function trackStudioGeneration<T> (generate: () => Promise<T>): Promise<T> {
  const id = randomUUID()
  studio.add(id)
  try {
    return await generate()
  } finally {
    studio.delete(id)
  }
}

function bot (goal: { id: string, title: string, status: string, lastRunStatus?: string | null }): Row | null {
  if (goal.status === 'archived') return null
  const running = goal.lastRunStatus === 'running' || goal.lastRunStatus === 'reviewing'
  const status: State = goal.status === 'completed' ? 'completed'
    : goal.status === 'paused' ? 'paused'
      : running ? 'running'
        : goal.lastRunStatus === 'failed' ? 'failed' : 'ready'
  const actions: Action[] = status === 'completed' ? [] : status === 'paused' ? ['resume']
    : running ? ['pause'] : ['run', 'pause']
  return { id: goal.id, title: goal.title || 'Bot', kind: 'bot', status, actions }
}

/** Return only user-facing task metadata. No settings, files, command lines or message bodies. */
export async function desktopTaskRows (sources: Sources): Promise<Row[]> {
  const rows: Row[] = []
  for (const goal of sources.longTermGoalService?.listGoals() ?? []) {
    const row = bot(goal)
    if (row) rows.push(row)
  }
  let index = 0
  for (const id of studio) rows.push({ id, kind: 'studio', title: 'Studio · ' + ++index, status: 'running' })
  for (const [i, session] of (sources.terminalManager?.listSessions() ?? []).entries()) {
    rows.push({
      id: session.id, kind: 'terminal', title: 'Terminal · ' + (i + 1),
      status: session.exited ? (session.exitCode ? 'failed' : 'stopped') : 'running'
    })
  }
  for (const [i, job] of (await sources.listCreativeCanvasVideos?.() ?? []).entries()) {
    rows.push({
      id: job.id, kind: 'video', title: job.title?.trim() || 'Video · ' + (i + 1),
      status: job.status === 'success' ? 'completed' : job.status === 'error' ? 'failed' : job.status
    })
  }
  return rows
}

/** A scheduled goal may have finished since the phone read it. Re-check
 * before using the exact same lifecycle calls as the desktop panel. */
export function controlDesktopBot (sources: Sources, input: Record<string, unknown>): boolean {
  const service = sources.longTermGoalService
  if (!service || input.kind !== 'bot' || typeof input.id !== 'string') return false
  const goal = service.getGoal(input.id)
  if (!goal || !bot(goal)?.actions?.some(action => action === input.action)) return false
  switch (input.action) {
    case 'run': return service.runGoalNow(input.id).status !== 'failed'
    case 'pause': return service.setGoalStatus(input.id, 'paused').status === 'paused'
    case 'resume': return service.setGoalStatus(input.id, 'active').status === 'active'
    default: return false
  }
}
