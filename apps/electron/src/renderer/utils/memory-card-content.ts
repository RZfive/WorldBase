import type { MemoryEntry } from '../../shared/agent-workspace-types.js'

type MemoryCardText = Pick<MemoryEntry, 'summary' | 'details' | 'sourceText'>

/** Suppress duplicate legacy excerpts in the UI without changing stored text. */
export function hasAdditionalMemoryDetails (entry: MemoryCardText): boolean {
  const normalize = (value?: string) => (value || '').trim().replace(/\s+/g, ' ')
  const details = normalize(entry.details)
  return Boolean(details && details !== normalize(entry.summary) && details !== normalize(entry.sourceText))
}

export const memoryTypes = ['knowledge', 'user_trait', 'agent_skill', 'step'] as const
export const memoryScopes = ['user', 'agent', 'project', 'group', 'channel'] as const

export function memoryState (entry: Pick<MemoryEntry, 'status' | 'expiresAt' | 'needsRepair'>, now: number) {
  if (entry.status && entry.status !== 'active') return entry.status
  if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return 'expired'
  return entry.needsRepair ? 'needs_repair' : 'active'
}
