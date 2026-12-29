import type { LocalAgentKind } from '../../shared/local-agent-types.js'

/** Only these public counters may leave the private text worker. */
export type WorkerProgress = {
  stage: 'ready' | 'responding' | 'writing' | 'retrying' | 'outputLimit'
  /** Visible characters in this delta, never the repeated final response. */
  chars?: number
  attempt?: number
  delayMs?: number
  status?: number
}

export interface ParsedLocalCliEvent {
  sessionId?: string
  workerProgress?: WorkerProgress
  text?: string
  thinking?: string
  responseComplete?: boolean
  truncated?: boolean
  toolName?: string
  detail?: string
  error?: string
}

function record (value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function text (value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function contentText (value: unknown): string | undefined {
  if (typeof value === 'string') return text(value)
  const item = record(value)
  if (!item) return undefined
  return text(item.text) || text(item.content)
}

function codexEvent (event: Record<string, unknown>): ParsedLocalCliEvent {
  const type = text(event.type) || ''
  const item = record(event.item)
  if (type === 'thread.started') return { sessionId: text(event.thread_id), workerProgress: { stage: 'ready' } }
  if (type === 'turn.started') return { workerProgress: { stage: 'responding' } }
  if (type === 'turn.failed') return { error: text(record(event.error)?.message) || 'Turn failed.' }
  if (item && (type === 'item.started' || type === 'item.completed')) {
    const itemType = text(item.item_type) || text(item.type)
    if (itemType === 'command_execution') {
      return { toolName: 'shell', detail: text(item.command) }
    }
    if (itemType === 'file_change') {
      return { toolName: 'file_change', detail: text(item.status) }
    }
    if (type === 'item.started' && itemType === 'agent_message') return { workerProgress: { stage: 'writing' } }
    if (type === 'item.started' && itemType === 'reasoning') return { workerProgress: { stage: 'responding' } }
    if (type === 'item.completed' && itemType === 'agent_message') {
      return { text: text(item.text), responseComplete: true }
    }
    if (type === 'item.completed' && itemType === 'reasoning') {
      return { thinking: text(item.text) }
    }
  }
  return {}
}

function bounded (value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function claudeProgress (event: Record<string, unknown>): WorkerProgress | undefined {
  if (event.type === 'system' && event.subtype === 'init') return { stage: 'ready' }
  if (event.type === 'system' && event.subtype === 'api_retry') {
    const progress: WorkerProgress = { stage: 'retrying' }
    if (bounded(event.attempt, 1, 1000)) progress.attempt = event.attempt
    if (bounded(event.retry_delay_ms, 0, 86_400_000)) progress.delayMs = event.retry_delay_ms
    if (bounded(event.error_status, 100, 599)) progress.status = event.error_status
    return progress
  }
  if (event.type !== 'stream_event') return
  const chunk = record(event.event)
  if (chunk?.type === 'message_start') return { stage: 'responding' }
  // A single API response can end at its token budget. Claude Code may
  // continue in the same CLI invocation. Only the final result is terminal.
  if (chunk?.type === 'message_delta' && record(chunk.delta)?.stop_reason === 'max_tokens') {
    return { stage: 'outputLimit' }
  }
  if (chunk?.type !== 'content_block_delta') return
  const delta = record(chunk.delta)
  if (delta?.type === 'thinking_delta') return { stage: 'responding' }
  if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length) {
    return { stage: 'writing', chars: Array.from(delta.text).length }
  }
}

function claudeEvent (event: Record<string, unknown>): ParsedLocalCliEvent {
  const type = text(event.type) || ''
  // Partial events are progress only. Never concatenate them with the
  // assistant or result events, or treat a truncated stream as a result.
  if (type === 'system' || type === 'stream_event') {
    return { sessionId: text(event.session_id), workerProgress: claudeProgress(event) }
  }
  const message = record(event.message)
  const content = Array.isArray(message?.content) ? message.content : []
  const thinking = content.map(raw => {
    const item = record(raw)
    return item?.type === 'thinking' ? text(item.thinking) : undefined
  }).filter(Boolean).join('\n\n') || undefined
  for (const raw of content) {
    const item = record(raw)
    if (!item) continue
    if (item.type === 'tool_use') {
      const input = record(item.input)
      return {
        sessionId: text(event.session_id),
        thinking,
        toolName: text(item.name),
        detail: text(input?.command) || text(input?.file_path)
      }
    }
    if (item.type === 'text' && type === 'assistant') {
      return { sessionId: text(event.session_id), thinking, text: text(item.text) }
    }
  }
  if (type === 'result') {
    if (event.is_error === true || text(event.subtype)?.startsWith('error_')) {
      return { error: contentText(event.result) || 'Turn failed.', sessionId: text(event.session_id) }
    }
    return { sessionId: text(event.session_id), text: contentText(event.result), responseComplete: true }
  }
  return { sessionId: text(event.session_id), thinking }
}

function opencodeEvent (event: Record<string, unknown>): ParsedLocalCliEvent {
  const part = record(event.part)
  const sessionId = text(part?.sessionID) || text(part?.session_id) || text(event.sessionID)
  if (event.type === 'step_start') return { sessionId, workerProgress: { stage: 'responding' } }
  if (text(event.type) === 'error') return { sessionId, error: text(record(record(event.error)?.data)?.message) || 'Turn failed.' }
  if (text(event.type) === 'text') return { sessionId, text: contentText(part?.text) }
  if (text(event.type) === 'reasoning') return { sessionId, thinking: contentText(part?.text) }
  if (text(event.type) === 'tool_use') {
    const state = record(part?.state)
    const input = record(state?.input)
    return { sessionId, toolName: text(part?.tool), detail: text(input?.command) || text(input?.filePath) }
  }
  return { sessionId }
}

/** Parse one stdout line without exposing raw event payloads to the group. */
export function parseLocalAgentCliLine (kind: LocalAgentKind, line: string, isolatedPackage = false): ParsedLocalCliEvent | null {
  if (!line.trim()) return null
  try {
    const parsed = record(JSON.parse(line))
    if (!parsed) return null
    const event = kind === 'codex' ? codexEvent(parsed) : kind === 'claude' ? claudeEvent(parsed) : opencodeEvent(parsed)
    if (isolatedPackage && kind === 'claude' && parsed.type === 'result' &&
      ['max_tokens', 'model_context_window_exceeded', 'max_output_tokens', 'length'].includes(text(parsed.stop_reason) ?? '')) {
      return { sessionId: event.sessionId, truncated: true }
    }
    if (isolatedPackage && event.thinking) {
      delete event.thinking
      if (!event.text) event.workerProgress = { stage: 'responding' }
    }
    return event
  } catch {
    return null
  }
}
