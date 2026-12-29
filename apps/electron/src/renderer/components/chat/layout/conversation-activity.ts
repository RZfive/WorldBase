export type ConversationOutcome = 'completed' | 'partial' | 'failed' | 'stopped'
export interface ConversationResult {
  outcome: ConversationOutcome
  unread: boolean
}

// Match the order of the controls in ChatAttentionPanel. Automatic review
// doesn't need a decision and should never obscure a question.
export const requestKinds = ['auth', 'password', 'ask', 'intervention', 'reviewing'] as const
export type RequestKind = typeof requestKinds[number]
export type PendingRequests = Partial<Record<RequestKind, number>>
export type ConversationStatus = RequestKind | 'streaming' | 'unread' | 'failed' | 'partial' | 'stopped' | 'idle'
export type ActivityFilter = 'attention' | 'running' | 'unread'

export interface ConversationActivity {
  isStreaming: boolean
  /** Total queued requests, including questions and Bot interventions. */
  pendingAuthCount: number
  pending?: PendingRequests
  unreadCount: number
  outcome?: ConversationOutcome
}

/** Background reviews are progress, even when a decision is queued beside them. */
export function pendingDecisionCount (item: ConversationActivity): number {
  return Math.max(0, item.pendingAuthCount - (item.pending?.reviewing ?? 0))
}

export function conversationStatus (item: ConversationActivity): ConversationStatus {
  if (item.pendingAuthCount) return requestKinds.find(kind => item.pending?.[kind]) ?? 'auth'
  if (item.isStreaming) return 'streaming'
  if (item.outcome === 'failed' || item.outcome === 'stopped' || item.outcome === 'partial') return item.outcome
  return item.unreadCount ? 'unread' : 'idle'
}

export function activityFilter (item: ConversationActivity): ActivityFilter | undefined {
  const status = conversationStatus(item)
  if (status === 'streaming' || status === 'reviewing') return 'running'
  if (item.pendingAuthCount) return 'attention'
  if (item.unreadCount) return 'unread'
}

export const activityFilters: ActivityFilter[] = ['attention', 'running', 'unread']

export function countActivity (...lists: ConversationActivity[][]): Record<ActivityFilter, number> {
  const counts = { attention: 0, running: 0, unread: 0 }
  for (const list of lists) {
    for (const item of list) {
      const filter = activityFilter(item)
      if (filter) counts[filter]++
    }
  }
  return counts
}
