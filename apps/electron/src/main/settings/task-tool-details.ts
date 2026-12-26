import { displayText } from '../../shared/tool-display-text.js'
import type { TaskToolDetails } from '../../shared/scheduled-task-trace.js'
import { isToolFactKey, type CommandSnapshot, type ToolFact, type ToolResultStats } from '../../shared/tool-run-details.js'

function count (value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function facts (value: unknown): ToolFact[] {
  const result: ToolFact[] = []
  if (!Array.isArray(value)) return result
  for (const item of value.slice(0, 8)) {
    if (!isToolFactKey(item?.key)) continue
    const text = displayText(item.value).trim()
    if (text) result.push({ key: item.key, value: text.length <= 256 ? text : text.slice(0, 255) + '…' })
    else if (count(item.value)) result.push({ key: item.key, value: item.value })
  }
  return result
}

function stats (value: unknown): ToolResultStats | undefined {
  if (!value || typeof value !== 'object') return
  const { kind, start, end, count: size, truncated, nextStartLine } = value as Record<string, unknown>
  const suffix = truncated === true ? { truncated: true } : {}
  if (kind === 'lines' && count(start) && count(end) && end >= start) {
    const resume = start > 0 && !truncated && count(nextStartLine) && nextStartLine === end + 1
    return { kind, start, end, ...suffix, ...(resume ? { nextStartLine } : {}) }
  }
  if ((kind === 'entries' || kind === 'matches' || kind === 'replacements' || kind === 'patches' || kind === 'bytes') && count(size)) {
    return { kind, count: size, ...suffix }
  }
}

// Task logs are retained across many runs and distributed in snapshots. Keep
// command identification and status, never a second copy of stdout/stderr.
function command (value: unknown): CommandSnapshot | undefined {
  if (!value || typeof value !== 'object') return
  const source = value as Record<string, unknown>
  const { state, exitCode } = source
  const result: CommandSnapshot = {}
  const text = displayText(source.text)
  if (text) {
    result.text = text.slice(0, 1024)
    if (text.length > 1024 || source.textTruncated === true) result.textTruncated = true
  }
  if (typeof source.id === 'string' && /^[\w.:-]{1,200}$/.test(source.id)) result.id = source.id
  if (typeof source.cwd === 'string' && source.cwd.length <= 512) result.cwd = displayText(source.cwd)
  if (state === 'running' || state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'timed_out') result.state = state
  if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) result.exitCode = exitCode
  if (source.exitCodeOnly === true) result.exitCodeOnly = true
  if (source.stdout || source.stderr || source.outputTruncated === true) result.outputTruncated = true
  return Object.keys(result).length ? result : undefined
}

/** The same projection runs on live events and on reading a saved report.
 * Never spread an entire event, arguments object or receipt into history. */
export function taskToolDetails (value: unknown): TaskToolDetails | undefined {
  if (!value || typeof value !== 'object') return
  const source = value as Record<string, unknown>
  const result: TaskToolDetails = {}
  const summary = displayText(source.summary).trim()
  if (summary) result.summary = summary.length <= 200 ? summary : summary.slice(0, 199) + '…'
  if (typeof source.callId === 'string' && /^[\w.:-]{1,200}$/.test(source.callId)) result.callId = source.callId
  const path = typeof source.filePath === 'string' ? source.filePath.trim() : ''
  if (path && path.length <= 2048 && !/^(?:data:|[a-z]+:\/\/)|[\r\n\0]/i.test(path) && displayText(path) === path) result.filePath = path
  const input = facts(source.input)
  const output = facts(source.output)
  const resultStats = stats(source.stats)
  const cmd = command(source.command)
  if (input.length) result.input = input
  if (output.length) result.output = output
  if (resultStats) result.stats = resultStats
  if (cmd) result.command = cmd
  return Object.keys(result).length ? result : undefined
}
