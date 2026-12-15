import { ref, shallowRef } from 'vue'
import type { OnlineGroup, OnlineGroupState } from '../../../../shared/online-group-types.js'
import type { AgentGroupDefinition } from './types'

export const ONLINE_GROUP_CONVERSATION_PREFIX = 'online:'

export const onlineGroupCatalog = {
  /** Durable local agent groups, kept separate so online refreshes never erase them. */
  localGroups: ref<AgentGroupDefinition[]>([]),
  // IPC replaces whole snapshots. Walking a large timeline needs no nested proxies.
  state: shallowRef<OnlineGroupState | null>(null),
  /**
   * Groups in which someone @-named this person and they have not opened the
   * group since. The main process keeps this: it is what a message arriving
   * while this panel was elsewhere comes back to. Every state read replaces it.
   */
  mentionedGroupIds: ref<ReadonlySet<string>>(new Set<string>())
}

export function onlineGroupConversationId (groupId: string): string {
  return `${ONLINE_GROUP_CONVERSATION_PREFIX}${groupId}`
}

export function rawOnlineGroupId (conversationGroupId: string): string {
  return conversationGroupId.startsWith(ONLINE_GROUP_CONVERSATION_PREFIX)
    ? conversationGroupId.slice(ONLINE_GROUP_CONVERSATION_PREFIX.length)
    : ''
}

export function buildOnlineGroupDefinition (
  group: OnlineGroup,
  state: OnlineGroupState
): AgentGroupDefinition {
  return {
    id: onlineGroupConversationId(group.id),
    name: group.name,
    icon: group.icon || '🌐',
    description: group.description,
    coordinatorAgentId: '',
    memberAgentIds: [],
    maxRounds: 1,
    maxParallelWorkers: 1,
    sharedMemoryScopes: [],
    visibility: 'summary_only',
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    online: {
      hosted: group.hosted,
      groupId: group.id,
      ownerPeerId: group.ownerPeerId,
      ownerName: group.ownerName,
      accessRole: group.accessRole,
      selfPeerId: state.identity.instanceId,
      members: group.members,
      delegations: group.delegations,
      updatedAt: group.updatedAt
    }
  }
}

export function mergeAgentGroupCatalog (
  localGroups: AgentGroupDefinition[],
  state: OnlineGroupState | null
): AgentGroupDefinition[] {
  if (!state) return localGroups.slice()
  return [
    ...localGroups,
    ...state.groups.map(group => buildOnlineGroupDefinition(group, state))
  ]
}

let catalogVersion = 0

export async function readOnlineGroupCatalog (availableAgentGroups: { value: AgentGroupDefinition[] }): Promise<void> {
  if (!window.electronAPI?.getOnlineGroupState) return
  const version = ++catalogVersion
  try {
    const state = await window.electronAPI.getOnlineGroupState()
    if (version === catalogVersion) applyOnlineGroupCatalogState(state, availableAgentGroups)
  } catch {
    // Keep the last snapshot usable while the harness reconnects.
  }
}

export function applyOnlineGroupCatalogState (
  state: OnlineGroupState | null,
  availableAgentGroups: { value: AgentGroupDefinition[] }
): void {
  catalogVersion++
  onlineGroupCatalog.state.value = state
  onlineGroupCatalog.mentionedGroupIds.value = new Set(state?.mentionGroupIds || [])
  availableAgentGroups.value = mergeAgentGroupCatalog(onlineGroupCatalog.localGroups.value, state)
}

export function replaceOnlineGroupInCatalog (
  group: OnlineGroup,
  identity: OnlineGroupState['identity'],
  availableAgentGroups: { value: AgentGroupDefinition[] }
): boolean {
  const current = onlineGroupCatalog.state.value
  if (!current) return false
  const groups = current.groups.filter(item => item.id !== group.id)
  groups.push(group)
  applyOnlineGroupCatalogState({ ...current, identity, groups }, availableAgentGroups)
  return true
}
