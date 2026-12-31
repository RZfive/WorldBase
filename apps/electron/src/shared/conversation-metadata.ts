export type AIExecutionAuthMode = 'strict' | 'review' | 'auto' | 'full'

/** A coding target can supply a legacy project id only for an otherwise unassigned chat. */
export function conversationGroupingProject (row: {
  projectId?: string | null
  workspaceRootPath?: string
  targetProjectId?: string | null
}): string | undefined {
  return row.projectId || (row.workspaceRootPath ? undefined : row.targetProjectId || undefined)
}

/** Temporary workspace tab ids also route approvals and questions. */
export function isSideChatId (id?: string | null): boolean {
  return id?.startsWith('side-chat-') === true
}

/** Groups, Bots, embedded tools and external sources never receive desktop full access. */
export function normalizeAuthMode (value: unknown, isGroup = false): AIExecutionAuthMode {
  if (value === 'auto' || (value === 'review' && !isGroup)) return value
  return 'strict'
}

/** Only the local, direct chat route may restore a deliberately selected full mode. */
export function normalizeChatAuthMode (value: unknown, isGroup = false, local = true): AIExecutionAuthMode {
  if (isGroup || !local) return normalizeAuthMode(value, isGroup)
  if (value === 'full') return 'full'
  // An old auto setting approved requests but never gave access to the whole machine.
  return value === 'auto' ? 'review' : normalizeAuthMode(value)
}

export function automaticallyApproves (mode?: AIExecutionAuthMode): boolean {
  return mode === 'auto' || mode === 'full'
}

/** A small metadata-only update. Null explicitly clears a saved override. */
export interface ConversationMetadataPatch {
  authMode?: AIExecutionAuthMode | null
  providerId?: string | null
  selectedModel?: string | null
  reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | null
  persistentReasoning?: boolean | null
  temperature?: number | null
  targetProjectId?: string | null
  /** Launchpad 项目归属（按项目聚合侧栏）。null = 移出项目。 */
  projectId?: string | null
  agentId?: string | null
  groupId?: string | null
  channelBindingId?: string | null
}

const STRING_FIELDS = new Set(['providerId', 'selectedModel', 'targetProjectId', 'projectId', 'agentId', 'groupId', 'channelBindingId'])

export function validateConversationMetadata (input: unknown): ConversationMetadataPatch {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid conversation metadata')
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    const valid = STRING_FIELDS.has(key)
      ? value === null || (typeof value === 'string' && value.length <= 2048)
      : key === 'authMode'
        ? value === null || value === 'full' || value === normalizeAuthMode(value)
        : key === 'reasoningStrength'
          ? value === null || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value as string)
          : key === 'temperature'
            ? value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2)
            : key === 'persistentReasoning' && (value === null || typeof value === 'boolean')
    if (!valid) throw new Error(`Invalid conversation metadata field: ${key}`)
    patch[key] = value
  }
  return patch
}
