import type { FolderWorkspaceFileEntry } from './folder-workspace-types.js'

/** Maximum time a running Bot waits for an interactive decision. */
export const BOT_DECISION_TIMEOUT_MS = 5 * 60_000

/** Stable host identity for tabs, approvals and CLI sessions across Bot runs. */
export function botWorkspaceId (goalId: string): `bot:${string}` {
  return `bot:${goalId}`
}

export function isBotWorkspaceId (value: unknown): value is `bot:${string}` {
  return typeof value === 'string' && value.startsWith('bot:') && value.length > 4
}

/** Per-Bot file workspace shown in Bot settings and mounted for Bot runs. */
export interface BotWorkspaceInfo {
  goalId: string
  rootPath: string
  entries: FolderWorkspaceFileEntry[]
  totalEntries: number
  truncated: boolean
}

export interface BotWorkspaceImportResult {
  canceled: boolean
  info?: BotWorkspaceInfo
  imported: string[]
  skipped: string[]
  failed: Array<{ name: string; error: string }>
}

export interface BotWorkspaceOpenResult {
  ok: boolean
  error?: string
}
