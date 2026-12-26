/** Local transcript metadata. Keep output out of the progress log, which is
 * also used to construct follow-up model context and transcript search. */
export interface CommandSnapshot {
  text?: string
  id?: string
  cwd?: string
  state?: 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out'
  exitCode?: number
  stdout?: string
  stderr?: string
  error?: string
  textTruncated?: boolean
  outputTruncated?: boolean
  exitCodeOnly?: boolean
  stdoutFile?: string
  stderrFile?: string
  resultFile?: string
}

export type ToolResultStats =
  | { kind: 'lines'; start: number; end: number; truncated?: boolean; nextStartLine?: number }
  | { kind: 'entries' | 'matches' | 'replacements' | 'patches' | 'bytes'; count: number; truncated?: boolean }

// Only these small, display-only facts can be carried alongside a tool call.
// Never persist the raw arguments or result as a generic fallback.
const toolFactKeys = [
  'target', 'path', 'project', 'scope', 'filter', 'pattern', 'range', 'mode', 'action', 'format',
  'model', 'limit', 'items', 'fields', 'characters', 'server', 'agent', 'task', 'query', 'operation',
  'sheet', 'lines', 'totalLines', 'files', 'matches', 'rows', 'columns', 'sheets', 'slides', 'pages', 'changes',
  'tools', 'messages', 'errors', 'warnings', 'truncated', 'httpStatus', 'bytes', 'state', 'host', 'port', 'nextRunAt'
] as const

export type ToolFactKey = typeof toolFactKeys[number]
export type ToolFact = { key: ToolFactKey; value: string | number }

export function isToolFactKey (key: unknown): key is ToolFactKey {
  return typeof key === 'string' && (toolFactKeys as readonly string[]).includes(key)
}

export type ToolRunDetails = {
  callId?: string
  input?: ToolFact[]
  output?: ToolFact[]
  command?: CommandSnapshot
  stats?: ToolResultStats
  /** Local tool-result cache key. Never a file path or inline image payload. */
  previewId?: string
}

export function isToolPreviewId (id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(png|jpg|webp|gif)$/.test(id)
}

export const TOOL_PREVIEW_PREFIX = 'studio-img://preview/'

export const commandTools = ['run_shell_command', 'run_workspace_command', 'run_project_command',
  'local_run_command', 'execute_command', 'shell', 'bash']
export const commandStatusTools = ['get_command_status', 'get_workspace_command_status', 'get_project_command_status']

type ToolExecution = ToolRunDetails & { summary?: string; filePath?: string }

export function applyToolDetails (run: ToolExecution & { name: string }, event: ToolExecution, runs: ToolExecution[]): void {
  if (event.callId && /^[\w.:-]{1,200}$/.test(event.callId)) run.callId = event.callId
  if (event.input?.length) run.input = event.input
  if (event.output?.length) run.output = event.output
  if (event.summary) run.summary = event.summary
  if (event.filePath) run.filePath = event.filePath
  if (event.stats) run.stats = event.stats
  if (event.previewId) run.previewId = event.previewId
  if (!event.command) return
  const { id } = event.command
  // Show the original command while polling, even if the lookup later fails.
  // Each check keeps its own output and status at the time of the call.
  if (id && !run.command?.text && !event.command.text && commandStatusTools.includes(run.name)) {
    for (let index = runs.length - 1; index >= 0; index--) {
      const prior = runs[index].command
      if (prior?.id !== id || !prior.text) continue
      run.command = { text: prior.text, textTruncated: prior.textTruncated, cwd: prior.cwd }
      break
    }
  }
  run.command = { ...run.command, ...event.command }
}
