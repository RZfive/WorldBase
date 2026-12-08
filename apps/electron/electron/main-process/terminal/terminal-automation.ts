import type {
  TerminalManager,
  TerminalSnapshot,
  TerminalWriteResult
} from './terminal-manager.js'

export interface TerminalAutomationHostRequest {
  conversationId?: string
  payload: Record<string, unknown>
}

export interface TerminalAutomationReadResult {
  ok: true
  sessionId: string
  cwd: string
  exited: boolean
  text: string
  truncated: boolean
}

export type TerminalAutomationResult = TerminalAutomationReadResult | TerminalWriteResult

/**
 * Routes a Rust `terminal_automation` host request strictly to the initiating
 * conversation's own active terminal session. Never falls back to a global
 * active terminal so concurrent conversations cannot cross-contaminate.
 */
export async function handleTerminalAutomationRequest (
  manager: Pick<TerminalManager, 'readTerminalForConversation' | 'writeTerminalForConversation'>,
  request: TerminalAutomationHostRequest
): Promise<TerminalAutomationResult> {
  const conversationId = typeof request.conversationId === 'string' && request.conversationId.trim()
    ? request.conversationId.trim()
    : undefined
  if (!conversationId) {
    throw new Error(
      'No conversation-scoped terminal is available for this run (this run is not attached to a desktop conversation). ' +
      'Use run_shell_command for non-interactive shell commands.'
    )
  }

  const action = request.payload.action
  if (action === 'read') {
    const snapshot: TerminalSnapshot = manager.readTerminalForConversation(conversationId, {
      lines: typeof request.payload.lines === 'number' ? request.payload.lines : undefined,
      maxChars: typeof request.payload.maxChars === 'number' ? request.payload.maxChars : undefined
    })
    return {
      ok: true,
      sessionId: snapshot.id,
      cwd: snapshot.cwd,
      exited: snapshot.exited,
      text: snapshot.text,
      truncated: snapshot.truncated
    }
  }
  if (action === 'write') {
    // Empty text is a valid wait-only poll (type nothing, wait, return the
    // incremental output); the Rust tool contract owns argument validation.
    const text = typeof request.payload.text === 'string' ? request.payload.text : ''
    return await manager.writeTerminalForConversation(conversationId, {
      text,
      execute: request.payload.execute !== false,
      waitMs: typeof request.payload.waitMs === 'number' ? request.payload.waitMs : undefined,
      maxChars: typeof request.payload.maxChars === 'number' ? request.payload.maxChars : undefined
    })
  }
  throw new Error('terminal_automation requires action "read" or "write"')
}
