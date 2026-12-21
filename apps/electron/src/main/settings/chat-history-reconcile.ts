import crypto from 'node:crypto'
import { generatedMediaResult } from '../ai-harness/generated-media-result.js'
import type { ChatMessage, Conversation, ToolRun } from './chat-history.js'

/**
 * A message row as returned by the harness `conversation.messages` bridge
 * (the Rust SQLite store). Only the fields reconciliation needs are typed;
 * provider context and tool arguments must stay private.
 */
export interface HarnessMessageRow {
  role: string
  content: string
  createdAt?: string | null
  created_at?: string | null
  toolResults?: Array<{ name: string; content: string; isError?: boolean }>
}

export interface ConversationReconcileResult {
  conversation: Conversation
  restoredCount: number
}

/** Safety bound: a single open must never flood the panel with restored rows. */
const MAX_RESTORED_MESSAGES = 50

function normalizeText (value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/**
 * Plain text of a renderer message, comparable with the harness row content.
 * The harness stores the provider-visible text, which can carry appended
 * context (document/workspace injections), so matching is prefix-based.
 */
function rendererMessageText (message: ChatMessage): string {
  const content = message.content
  const text = typeof content === 'string'
    ? content
    : content
      .filter(part => part.type === 'text')
      .map(part => part.text || '')
      .join(' ')
  return normalizeText(text)
}

function harnessRowMatchesText (row: HarnessMessageRow, text: string): boolean {
  if (normalizeText(row.content) === text) return true
  // Tolerate provider-context appended after the composed user message.
  return text.length >= 8 && normalizeText(row.content).startsWith(text)
}

// Rust persists tool results in an empty user row. Rebuild only the same
// locally addressable media cards that the live stream would have emitted.
function recoverMedia (row: HarnessMessageRow): ChatMessage | undefined {
  if (row.role !== 'user' || !Array.isArray(row.toolResults)) return
  const toolRuns: ToolRun[] = []
  for (const result of row.toolResults) {
    if (typeof result?.name !== 'string' || typeof result.content !== 'string') continue
    const receipt = generatedMediaResult(result.name, result.content, result.isError === true)
    if (!receipt) continue
    toolRuns.push({
      id: crypto.randomUUID(), name: result.name, media: receipt.media,
      status: receipt.error ? 'failed' : 'completed',
      progress: receipt.error ? [{ stage: 'error', detail: receipt.error }] : []
    })
  }
  if (toolRuns.length) return {
    id: crypto.randomUUID(), role: 'assistant', content: '', toolRuns,
    blocks: toolRuns.map(toolRun => ({ id: crypto.randomUUID(), kind: 'tool', toolRun }))
  }
}

/** Check the saved tail before fetching the provider's full message history. */
export function getHarnessRecoveryAnchor (conversation: Conversation): { lastText: string; cutoffMs: number } | null {
  const messages = conversation.messages
  const last = Array.isArray(messages) ? messages[messages.length - 1] : undefined
  if (last?.role !== 'user') return null
  const lastText = rendererMessageText(last)
  const cutoffMs = Date.parse(conversation.updatedAt)
  return lastText && Number.isFinite(cutoffMs) ? { lastText, cutoffMs } : null
}

/**
 * Restore assistant turns that were streamed into the harness SQLite store
 * but never persisted to the conversation JSON. A stream that ends abnormally
 * (app quit, reload, provider error) leaves the JSON holding only the last
 * user message - the harness rows after it are the lost turn.
 *
 * Guards keep the restore conservative:
 * - The JSON must end on a user message (the persisted-composer signature);
 *   otherwise the stores are considered intentionally in sync.
 * - The harness row carrying that user message must exist (scan from the end;
 *   content can repeat across turns).
 * - Only rows created after the conversation's last JSON save are eligible.
 *   In-place edit & resend legitimately truncates the tail and bumps
 *   `updatedAt`, so its removed rows (created earlier) stay deleted.
 * - Empty provider rows are ignored except for validated media receipts.
 */
export function restoreLostHarnessMessages (
  conversation: Conversation,
  rows: HarnessMessageRow[],
  recovery = getHarnessRecoveryAnchor(conversation)
): ConversationReconcileResult {
  if (!recovery || rows.length === 0) {
    return { conversation, restoredCount: 0 }
  }
  const { lastText, cutoffMs } = recovery

  let anchor = -1
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (row.role === 'user' && harnessRowMatchesText(row, lastText)) {
      anchor = index
      break
    }
  }
  if (anchor < 0) {
    return { conversation, restoredCount: 0 }
  }

  const restored: ChatMessage[] = []
  for (const row of rows.slice(anchor + 1)) {
    if (restored.length >= MAX_RESTORED_MESSAGES) break
    if (row.role !== 'assistant' && row.role !== 'user') continue
    const createdMs = Date.parse(row.createdAt ?? row.created_at ?? '')
    if (!Number.isFinite(createdMs) || createdMs <= cutoffMs) continue
    if (!normalizeText(row.content)) {
      const media = !conversation.groupId && recoverMedia(row)
      if (media) restored.push(media)
      continue
    }
    const messageId = crypto.randomUUID()
    restored.push({
      role: row.role,
      id: messageId,
      content: row.content.trim(),
      blocks: [{ id: crypto.randomUUID(), kind: 'content', content: row.content.trim() }]
    })
  }

  if (restored.length === 0) {
    return { conversation, restoredCount: 0 }
  }

  return {
    conversation: {
      ...conversation,
      messages: [...conversation.messages, ...restored]
    },
    restoredCount: restored.length
  }
}
