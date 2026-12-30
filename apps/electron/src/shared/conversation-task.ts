/** The main process owns delivery. Only the task text crosses chat boundaries. */
export interface ConversationTask {
  taskId: string
  sourceId: string
  conversationId: string
  message: string
  createdAt: string
}

export type TaskOutcome = 'completed' | 'partial' | 'failed' | 'stopped'

/** An unsent task never left the queue. An interrupted task may have had effects. */
export type ConversationTaskStatus = 'queued' | 'starting' | 'running' | 'stopping' | TaskOutcome | 'unsent' | 'interrupted'

/** Read-only desktop overview. No prompt, answer, tool arguments or permissions. */
export interface ConversationTaskSummary {
  taskId: string
  sourceId: string
  conversationId: string
  sourceTitle: string
  targetTitle: string
  createdAt: string
  status: ConversationTaskStatus
  retryOf?: string
  retriedBy?: string
}

/** Stored on the delegated user bubble, never sent as model instructions. */
export interface ConversationTaskRecord {
  sourceId: string
  conversationId: string
  createdAt: string
  outcome?: TaskOutcome
  answerId?: string
}

export interface ConversationTaskReceipt {
  taskId: string
  outcome: TaskOutcome
}

export interface ConversationEdit {
  id: string
  title?: string
  updates?: Pick<import('./conversation-metadata.js').ConversationMetadataPatch,
    'providerId' | 'selectedModel' | 'reasoningStrength' | 'temperature' | 'persistentReasoning' | 'projectId'>
}

/** Captured before legacy message IDs are backfilled by the renderer. */
export interface ConversationVersion {
  updatedAt: string
  count: number
  lastId?: string
}
