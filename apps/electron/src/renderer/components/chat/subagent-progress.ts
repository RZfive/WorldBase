import { subagentActive, type SubagentProgress, type SubagentTask } from '../../../shared/subagents.js'
import type { ToolRun } from './types'
import { addSelectionQuote } from './panel/selection-quote-state'

/** A result becomes a compact reference. A retry stays editable until sent. */
export function appendSubagentDraft (current: string, action: 'quote' | 'retry', text: string): string {
  const addition = action === 'quote' ? addSelectionQuote(text) : text
  return [current.trimEnd(), addition].filter(Boolean).join(action === 'quote' ? ' ' : '\n\n')
}

/** The parent stream sequences updates across all children, including nested calls.
 * Keep a small, public activity log. Raw child messages never belong in chat history. */
export function applySubagentUpdate (run: ToolRun, snapshot: SubagentProgress, seq: number, now = Date.now()): void {
  if (run.name !== 'spawn_subagents' || run.status !== 'running') return
  const tasks = run.subagents ??= []
  const index = tasks.findIndex(task => task.taskId === snapshot.taskId)
  const previous = tasks[index]
  if (previous && (previous.seq >= seq || !subagentActive(previous.status))) return
  const parent = snapshot.parentTaskId && tasks.find(task => task.taskId === snapshot.parentTaskId)
  if (parent && !subagentActive(parent.status) && subagentActive(snapshot.status)) return
  const { instruction, ...progress } = snapshot
  const activity = previous?.activity.slice() ?? []
  if (snapshot.tool && snapshot.toolCount > (previous?.toolCount ?? 0)) {
    activity.push({
      kind: 'tool', seq, text: snapshot.tool, elapsedMs: snapshot.elapsedMs, summary: snapshot.toolSummary
    })
  }
  if (instruction) activity.push({ kind: 'instruction', seq, text: instruction, elapsedMs: snapshot.elapsedMs })
  const task: SubagentTask = { ...progress, seq, updatedAt: now, activity: activity.slice(-20) }
  if (previous) tasks[index] = task
  else tasks.push(task)
  if (!subagentActive(snapshot.status)) settleSubagents(run, snapshot.taskId, now)
}

/** Cancellation can end the parent stream before individual final frames arrive. */
export function settleSubagents (run: ToolRun, parentTaskId?: string, now = Date.now()): void {
  for (const task of run.subagents ?? []) {
    if ((parentTaskId && task.parentTaskId !== parentTaskId) || !subagentActive(task.status)) continue
    task.elapsedMs += Math.max(0, now - task.updatedAt)
    task.updatedAt = now
    task.status = 'cancelled'
    delete task.tool
  }
}

export function orderedSubagents (tasks: SubagentTask[]): SubagentTask[] {
  const ids = new Set(tasks.map(task => task.taskId))
  const roots: SubagentTask[] = []
  const children = new Map<string, SubagentTask[]>()
  for (const task of tasks) {
    const parentId = task.parentTaskId
    if (!parentId || !ids.has(parentId)) roots.push(task)
    else if (children.has(parentId)) children.get(parentId)!.push(task)
    else children.set(parentId, [task])
  }
  const byIndex = (a: SubagentTask, b: SubagentTask) => a.index - b.index
  const ordered: SubagentTask[] = []
  for (const root of roots.sort(byIndex)) {
    ordered.push(root)
    const nested = children.get(root.taskId)
    if (nested) ordered.push(...nested.sort(byIndex))
  }
  return ordered
}

/** Keep the representative task stable until its state changes to avoid flicker. */
export function summarizeSubagents (tasks: SubagentTask[]) {
  const count = { queued: 0, running: 0, reviewing: 0, handoff: 0, completed: 0, failed: 0, cancelled: 0 }
  for (const task of tasks) count[task.status]++
  const status = (['reviewing', 'running', 'queued', 'failed', 'handoff', 'cancelled', 'completed'] as const)
    .find(key => count[key]) ?? 'completed'
  const active = count.running + count.queued + count.reviewing
  return {
    count, status, active, total: tasks.length,
    attention: count.handoff + count.failed,
    primary: tasks.find(task => task.status === status)
  }
}
