import { reactive } from 'vue'
import { generateId } from './message-blocks'

export interface SteeringEntry {
  id: string
  conversationId?: string
  sessionId: string
  content: string
  status: 'submitting' | 'queued' | 'failed'
}

// The sender outlives its composer when a chat is in the background. These
// transient entries must never enter the saved transcript or a model prompt.
const pending = reactive<SteeringEntry[]>([])

export function steeringItems (conversationId?: string | null, sessionId?: string | null): SteeringEntry[] {
  return pending.filter(entry => {
    if (!conversationId) return !entry.conversationId && entry.sessionId === sessionId
    if (entry.conversationId !== conversationId) return false
    // Undelivered text stays recoverable even after a new turn has started.
    return !sessionId || entry.sessionId === sessionId || entry.status === 'failed'
  })
}

export function beginSteering (conversationId: string | null | undefined, sessionId: string, content: string): SteeringEntry {
  const entry = reactive<SteeringEntry>({
    id: generateId(),
    conversationId: conversationId || undefined,
    sessionId,
    content: content.trim(),
    status: 'submitting'
  })
  pending.push(entry)
  return entry
}

// The ordered stream can confirm delivery before the RPC returns. A late
// acknowledgement must not recreate a row, even if the text is identical.
export function acknowledgeSteering (entry: SteeringEntry, queued: boolean): boolean {
  if (entry.status !== 'submitting' || !pending.includes(entry)) return false
  entry.status = queued ? 'queued' : 'failed'
  return true
}

export function confirmSteering (sessionId: string, content: string): void {
  // The wire protocol sends content, not a client ID. Consume just one
  // matching submission in FIFO order, including when inputs are repeated.
  const text = content.trim()
  const index = pending.findIndex(entry =>
    entry.sessionId === sessionId && entry.status !== 'failed' && entry.content === text
  )
  if (index >= 0) pending.splice(index, 1)
}

export function finishSteering (sessionId: string): void {
  for (const entry of pending) {
    if (entry.sessionId === sessionId) entry.status = 'failed'
  }
}

export function dismissSteering (entry: SteeringEntry): void {
  // Hiding an accepted but undelivered item would imply it was cancelled.
  if (entry.status !== 'failed') return
  const index = pending.indexOf(entry)
  if (index >= 0) pending.splice(index, 1)
}

export function clearConversationSteering (conversationId: string): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].conversationId === conversationId) pending.splice(i, 1)
  }
}

export function clearSteeringQueue (): void {
  pending.length = 0
}
