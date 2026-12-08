/** Shared shapes for workspace terminal sessions (main ↔ renderer). */

export interface TerminalSessionCreateOptions {
  cwd?: string
  cols?: number
  rows?: number
  /** Canvas brightness of the creating xterm surface; drives the spawn-time COLORFGBG. */
  colorScheme?: 'dark' | 'light'
  /** Owning chat conversation id for per-conversation AI terminal isolation. */
  conversationId?: string
}

export interface TerminalSessionInfo {
  id: string
  cwd: string
  cols: number
  rows: number
  active: boolean
  exited: boolean
  exitCode: number | null
  createdAt: number
  /** Owning chat conversation id, when bound to a conversation workspace. */
  conversationId?: string
}

export interface TerminalAttachResult {
  info: TerminalSessionInfo
  /** Raw PTY output buffered so far so a newly mounted xterm can replay it. */
  rawScrollback: string
}

export interface TerminalSnapshotRequest {
  lines?: number
  maxChars?: number
}

export interface TerminalSnapshot extends TerminalSessionInfo {
  text: string
  truncated: boolean
}

export interface TerminalDataEvent {
  sessionId: string
  data: string
}

export interface TerminalExitEvent {
  sessionId: string
  exitCode: number | null
}

/** Summary of the active terminal, attached to chat streams for prompt injection. */
export interface ActiveTerminalContext {
  sessionId: string
  cwd: string
}
