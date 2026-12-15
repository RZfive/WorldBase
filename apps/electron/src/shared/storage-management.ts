export const CLEANUP_TARGETS = ['webCache', 'previews', 'installers', 'hot', 'logs'] as const
export const LOG_RETENTION_DAYS = 7

export type CleanupTarget = typeof CLEANUP_TARGETS[number]
export type StorageCategory = 'projects' | 'snapshots' | 'media' | 'conversations' | 'other' | CleanupTarget

export interface ConversationStorageSize {
  id: string
  historyBytes: number
  metadataBytes: number
  logBytes: number
  inputTokens?: number
  outputTokens?: number
}

export interface ConversationStorageDetails {
  messageCount: number
  attachmentCount: number
  /** Estimated UTF-8 JSON size of user attachment blocks and embedded images, excluding display mirrors. */
  attachmentBytes: number
}

export interface StorageUsage {
  dataPath: string
  disk: { totalBytes: number, freeBytes: number } | null
  bytes: Record<StorageCategory, number>
  largestFolders: { name: string, bytes: number }[]
  projectSizes: { id: string, bytes: number }[]
  conversationSizes: ConversationStorageSize[]
  partial: boolean
}

export interface StorageCleanupResult {
  freedBytes: number
  failed: CleanupTarget[]
}
