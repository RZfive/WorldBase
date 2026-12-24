import type { WorkBurstBlock, WorkBurstEntry } from './message-segments'
import type { WorkGroupToolCounts } from './message-utils'
import { getToolCategory, toolRunStatus, type ToolCategory } from './tool-labels'

type FileResult = Extract<WorkBurstBlock, { kind: 'file_preview' }>
type WorkStep = Exclude<WorkBurstBlock, FileResult>
type StepEntry = WorkBurstEntry & { block: WorkStep; repeat?: number }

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

// The native web tools emit both a bare call and a rich result. Omit the
// redundant wrapper only when it carries no progress or failure of its own.
function hasWebResult (block: WorkBurstBlock, next?: WorkBurstBlock): boolean {
  if (block.kind !== 'tool' || block.toolRun.status !== 'completed' || block.toolRun.progress.length) return false
  const name = block.toolRun.name
  return (name === 'web_search' && next?.kind === 'web_search') ||
    ((name === 'fetch_webpage' || name === 'web_fetch') && next?.kind === 'web_fetch')
}

export function summarizeWork (entries: WorkBurstEntry[]) {
  const visible: StepEntry[] = []
  const failures: StepEntry[] = []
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
    const entry = { block, blockIndex }
    const timing = block.kind === 'tool' ? block.toolRun : block.kind === 'thinking' ? block : null
    if (timing?.startedAt != null) startedAt = Math.min(startedAt ?? timing.startedAt, timing.startedAt)
    if (timing?.endedAt != null) endedAt = Math.max(endedAt ?? timing.endedAt, timing.endedAt)

    if (block.kind === 'thinking') {
      if (block.text.trim()) visible.push(entry)
      if (block.endedAt == null && index === entries.length - 1 && !current) current = block
      continue
    }
    if (hasWebResult(block, entries[index + 1]?.block)) continue
    visible.push(entry)
    latest = block
    const status = block.kind === 'tool' ? toolRunStatus(block.toolRun)
      : block.kind === 'web_fetch' && !block.result.ok ? 'failed' : 'completed'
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
