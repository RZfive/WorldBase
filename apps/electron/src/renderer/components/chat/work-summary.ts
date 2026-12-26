import type { WorkBurstBlock, WorkBurstEntry } from './message-segments'
import type { ToolRun } from './types'
import type { WorkGroupToolCounts } from './message-utils'
import { getToolCategory, toolRunStatus, type ToolCategory } from './tool-labels'

type FileResult = Extract<WorkBurstBlock, { kind: 'file_preview' }>
type WorkStep = Exclude<WorkBurstBlock, FileResult>
type StepEntry = WorkBurstEntry & { block: WorkStep; repeat?: number; sourceRun?: ToolRun }

function imageConflict (step: StepEntry) {
  if (step.block.kind !== 'tool') return
  const run = step.block.toolRun
  if (run.name !== 'view_image' || run.status !== 'failed' || run.progress.length !== 1) return
  const [error] = run.progress
  if (error.stage === 'error' && error.detail?.startsWith('Provide only one image source per call.')) {
    return JSON.stringify([run.filePath, run.summary, error.detail])
  }
}

/** Compact repeated validation failures in the disclosure only. Keep all
 * attempts for the summary, timestamps, persistence and per-call actions. */
export function foldImageRetries (steps: StepEntry[]): StepEntry[] {
  const rows: StepEntry[] = []
  let previous: string | undefined
  for (const step of steps) {
    const last = rows.at(-1)
    const conflict = imageConflict(step)
    if (last && conflict && previous === conflict && last.blockIndex + (last.repeat ?? 1) === step.blockIndex) {
      rows[rows.length - 1] = { ...last, repeat: (last.repeat ?? 1) + 1 }
    } else rows.push(step)
    previous = conflict
  }
  return rows
}

// A batch fetch emits several cards for one call. Only legacy cards without
// an ID can rely on adjacency. Preserve wrappers with their own diagnostics.
function webSources (entries: WorkBurstEntry[]) {
  const calls = new Map<string, WorkBurstBlock>()
  const sources = new Map<WorkBurstBlock, ToolRun>()
  for (const [index, { block }] of entries.entries()) {
    if (block.kind === 'tool') {
      const { callId, name } = block.toolRun
      if (callId && (name === 'web_search' || name === 'web_fetch' || name === 'fetch_webpage')) calls.set(callId, block)
      continue
    }
    if (block.kind !== 'web_search' && block.kind !== 'web_fetch') continue
    const call = block.callId ? calls.get(block.callId) : entries[index - 1]?.block
    if (call?.kind !== 'tool') continue
    const run = call.toolRun
    if (run.status !== 'completed' || run.progress.length) continue
    if (run.name !== block.kind && !(run.name === 'fetch_webpage' && block.kind === 'web_fetch')) continue
    sources.set(call, run)
    sources.set(block, run)
  }
  return sources
}

export function summarizeWork (entries: WorkBurstEntry[]) {
  const visible: StepEntry[] = []
  const failures: StepEntry[] = []
  const sources = webSources(entries)
  const files = new Map<string, FileResult>()
  const counts: WorkGroupToolCounts = { running: 0, failed: 0, completed: 0 }
  const categories: Record<ToolCategory, number> = { read: 0, search: 0, edit: 0, run: 0, web: 0, other: 0 }
  let current: WorkStep | undefined
  let latest: WorkStep | undefined
  let startedAt: number | undefined
  let endedAt: number | undefined
  let stopped = 0

  for (const [index, { block, blockIndex }] of entries.entries()) {
    // A preview is a result, not another invocation. Keep the latest version
    // per full path, even when parallel tools deliver their results out of order.
    if (block.kind === 'file_preview') {
      if (block.filePath) files.set(block.filePath, block)
      continue
    }
    const entry: StepEntry = { block, blockIndex }
    const timing = block.kind === 'tool' ? block.toolRun : block.kind === 'thinking' ? block : null
    if (timing?.startedAt != null) startedAt = Math.min(startedAt ?? timing.startedAt, timing.startedAt)
    if (timing?.endedAt != null) endedAt = Math.max(endedAt ?? timing.endedAt, timing.endedAt)

    if (block.kind === 'thinking') {
      if (block.text.trim()) visible.push(entry)
      if (block.endedAt == null && index === entries.length - 1 && !current) current = block
      continue
    }
    const source = sources.get(block)
    if (source && block.kind === 'tool') continue
    if (source) entry.sourceRun = source
    visible.push(entry)
    latest = block
    const webFailed = (block.kind === 'web_fetch' && !block.result.ok) ||
      (block.kind === 'web_search' && block.access === 'blocked')
    const status = block.kind === 'tool' ? toolRunStatus(block.toolRun) : webFailed ? 'failed' : 'completed'
    if (status === 'neutral') stopped++
    else counts[status]++
    if (status === 'failed') failures.push(entry)
    if (status === 'running') current = block
    const category = block.kind === 'tool' ? getToolCategory(block.toolRun.name) : 'web'
    categories[category]++
  }

  return {
    visible, failures, files: [...files.values()], counts, categories, current, latest, startedAt, endedAt,
    stopped, total: counts.running + counts.failed + counts.completed + stopped
  }
}
