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

export type ToolRunDetails = {
  command?: CommandSnapshot
  stats?: ToolResultStats
}

export const commandTools = ['run_shell_command', 'run_workspace_command', 'run_project_command',
  'local_run_command', 'execute_command', 'shell', 'bash']
export const commandStatusTools = ['get_command_status', 'get_workspace_command_status', 'get_project_command_status']
