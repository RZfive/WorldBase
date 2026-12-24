import { commandStatusTools, commandTools, type CommandSnapshot, type ToolResultStats } from '../../shared/tool-run-details.js'

type Fields = Record<string, unknown>

function record (value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined
}

function receipt (content: unknown): Fields | undefined {
  if (typeof content !== 'string') return record(content)
  try { return record(JSON.parse(content)) } catch { return undefined }
}

function integer (value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

// Only display selected command fields. Redact common credentials before
// shortening (including in the one-line title and failed command diagnostics).
function displayText (value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:authorization|cookie|set-cookie)\s*:\s*)[^'"\r\n]+/gi, '$1[redacted]')
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s'"]+/gi, '$1[redacted]')
    .replace(/((?:\b|_)(?:api[_-]?key|(?:auth)?token|password|passwd|secret|access[_-]?key|authorization|cookie)["']?\s*[:=]\s*|--(?:api[_-]?key|token|password|secret|user)(?:\s+|=))(?:"[^"\n]*"|'[^'\n]*'|[^\s&;"']+)/gi, '$1[redacted]')
    .replace(/(\s-u\s+)(?:"[^"\n]*:[^"\n]*"|'[^'\n]*:[^'\n]*'|[^\s'"]+:[^\s'"]+)/g, '$1[redacted]')
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,})\b/g, '[redacted]')
}

function commandFields (data: Fields): CommandSnapshot {
  const cmd: CommandSnapshot = {}
  const id = displayText(data.command_id ?? data.commandId).trim()
  const cwd = displayText(data.cwd).trim()
  let text = displayText(data.command)
  if (!text && typeof data.program === 'string') {
    const args = Array.isArray(data.args) ? data.args.filter(arg => typeof arg === 'string') : []
    text = displayText([data.program, ...args].map(arg => !arg || /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' '))
  }
  if (id) cmd.id = id.slice(0, 200)
  if (cwd) cmd.cwd = cwd.slice(0, 2048)
  if (text.trim()) {
    cmd.text = text.slice(0, 16_384)
    if (text.length > cmd.text.length) cmd.textTruncated = true
  }
  return cmd
}

export function commandForCall (name: string, args: unknown): CommandSnapshot | undefined {
  const data = record(args)
  if (!data) return
  if (commandStatusTools.includes(name)) {
    const id = displayText(data.command_id ?? data.commandId).trim()
    if (id) return { id: id.slice(0, 200) }
  } else if (commandTools.includes(name.toLowerCase())) {
    const cmd = commandFields(data)
    if (cmd.text || cmd.cwd) return cmd
  }
}

export function commandResult (name: string, content: unknown, isError: boolean) {
  if (!commandTools.includes(name.toLowerCase()) && !commandStatusTools.includes(name)) return
  const data = receipt(content)
  if (!data) {
    // Older servers sometimes cut through JSON while bounding large results.
    const text = displayText(content)
    if (/^\s*(?:\{|\[Tool result persisted)/.test(text)) {
      return { command: { outputTruncated: true }, ...(isError ? { error: 'Command failed' } : {}) }
    }
    if (isError) return { error: text.slice(0, 1000) || 'Command failed' }
    return text ? { command: { stdout: text.slice(0, 8192), outputTruncated: text.length > 8192 } } : {}
  }

  const cmd = commandFields(data)
  const code = data.exitCode ?? data.exit_code
  if (integer(code)) cmd.exitCode = code
  // A foreground timeout is sticky even after a successful background exit.
  const status = data.status
  if (status === 'cancelled' || status === 'canceled' || status === 'stopped') cmd.state = 'cancelled'
  else if (status === 'running' || (!status && data.background === true && cmd.exitCode == null)) cmd.state = 'running'
  else if (status === 'timed_out' || status === 'timeout' || (!status && data.timedOut === true)) cmd.state = 'timed_out'
  else if (isError || status === 'failed' || data.error || (cmd.exitCode != null && cmd.exitCode !== 0)) cmd.state = 'failed'
  else if (status === 'completed' || cmd.exitCode === 0) cmd.state = 'completed'

  if (data.outputTruncated === true) cmd.outputTruncated = true
  if (data.outputCapture === 'exit_code_only') cmd.exitCodeOnly = true
  for (const field of ['stdout', 'stderr'] as const) {
    const head = displayText(data[field])
    const tail = displayText(data[field + 'Tail'])
    if (head.length > 8192 || (tail && !head.endsWith(tail))) {
      cmd[field] = head.slice(0, 4096) + '\n…\n' + (tail || head).slice(-4096)
      cmd.outputTruncated = true
    } else if (head) cmd[field] = head
  }
  for (const field of ['stdoutFile', 'stderrFile', 'resultFile'] as const) {
    const path = displayText(data[field])
    if (path) cmd[field] = path.slice(0, 2048)
  }

  if (isError || cmd.state === 'failed' || cmd.state === 'cancelled' || cmd.state === 'timed_out') {
    cmd.error = displayText(data.error || data.message).slice(0, 1000) ||
      (cmd.exitCode != null ? 'Command exited with code ' + cmd.exitCode : 'Command failed')
    // Bot retry handling consumes the structured diagnostic, including stderr.
    // The full command and output live only on the transcript block.
    const error = JSON.stringify({ status: cmd.state, exitCode: cmd.exitCode, error: cmd.error, stderr: cmd.stderr?.slice(0, 240) })
    return { command: cmd, error }
  }
  return { command: cmd }
}

// Never copy file contents, matching lines, patches or arbitrary tool payloads
// into the transcript. Only known numeric result fields reach the row.
export function resultStats (name: string, content: unknown): ToolResultStats | undefined {
  if (!/^(?:(?:list|read|write|edit|patch)_(?:workspace|project)_files?|(?:grep|glob)_(?:workspace|search))$/.test(name)) return
  const data = receipt(content)
  if (!data) return
  const truncated = data.truncated === true ? { truncated: true } : {}
  if (name.startsWith('read_')) {
    const { start_line: start, end_line: end, next_start_line: next } = data
    if (integer(start) && integer(end) && start >= 0 && end >= start) {
      // The filesystem tools can skip the middle of a large segment even
      // when next_start_line is present. That cursor cannot prove coverage.
      const continuous = start > 0 && data.truncated === false && data.has_more === true &&
        integer(next) && next === end + 1
      return { kind: 'lines', start, end, ...truncated, ...(continuous ? { nextStartLine: next } : {}) }
    }
    return
  }
  function measurement (kind: Exclude<ToolResultStats['kind'], 'lines'>, count: unknown): ToolResultStats | undefined {
    if (integer(count) && count >= 0) return { kind, count, ...truncated }
  }
  if (name.startsWith('list_')) return measurement('entries', data.totalEntries ?? data.total_entries)
  if (name.startsWith('edit_')) return measurement('replacements', data.replacements)
  if (name.startsWith('patch_')) return measurement('patches', data.patches_applied)
  if (name.startsWith('write_')) {
    // Project writes may return just the exact post-write text for the diff.
    const size = data.bytes_written ?? (typeof data.after_content === 'string' ? Buffer.byteLength(data.after_content) : undefined)
    return measurement('bytes', size)
  }
  return measurement('matches', data.total_matches)
}
