import { computed, type ComputedRef, type Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import type { LongTermGoalDefinition } from '../../../../shared/long-term-goal-types.js'
import { resolveRoomAddress, ROOM_ALL_MENTIONS, ROOM_DEFAULT_MENTIONS } from '../../../../shared/group-mentions.js'
import { botWorkspaceId } from '../../../../shared/bot-workspace.js'
import { isBotRunning } from './bot-settings'
import { roomLocalWorkerName } from '../../../../shared/local-agent-types.js'
import { ONLINE_GROUP_EVERYONE_TOKENS, onlineGroupAgentNamings } from '../../../../shared/online-group-mentions'
import {
  formatConversationSubtitle,
  getAgentIcon,
  getAgentModelSelection,
  getGroupIcon,
  getPinnedAgentConversation,
  getPinnedGroupConversation,
  resolveConversationIcon
} from './provider-utils'
import type {
  AgentDefinition,
  AgentGroupDefinition,
  ConversationSummary,
  GroupMentionHint,
  ProviderOption,
  ProvidersConfig,
  SidebarAgentItem,
  SidebarConversationItem,
  SidebarGroupItem,
  SidebarLongTermGoalItem
} from './types'

interface ChatSidebarStateOptions {
  t: ComposerTranslation
  locale: Ref<string>
  conversations: Ref<ConversationSummary[]>
  providers: Ref<ProviderOption[]>
  providersConfig: Ref<ProvidersConfig>
  activeProviderId: Ref<string>
  selectedModel: Ref<string>
  availableAgents: Ref<AgentDefinition[]>
  availableAgentGroups: Ref<AgentGroupDefinition[]>
  longTermGoals: Ref<LongTermGoalDefinition[]>
  selectedLongTermGoalId: Ref<string | null>
  selectedAgentId: Ref<string>
  selectedGroupId: Ref<string>
  selectedChannelBindingId: Ref<string>
  currentConversationId: Ref<string | null>
  streamingConversationIds: Set<string>
  getPendingAuthCount: (conversationId: string) => number
  getUnreadCount: (conversationId: string) => number
  /** Whether someone @-named this person in an online group and they have not opened it since. */
  isGroupMentioned?: (groupId: string) => boolean
}

function buildSidebarSearchText (parts: Array<string | null | undefined>): string {
  return parts
    .filter((value): value is string => Boolean(value && value.trim()))
    .join('\n')
}

function roomMemberIds (group: AgentGroupDefinition): string[] {
  return [...new Set([group.coordinatorAgentId, ...group.memberAgentIds].filter(Boolean))]
}

export function createChatSidebarState (options: ChatSidebarStateOptions) {
  const {
    t,
    locale,
    conversations,
    providers,
    providersConfig,
    activeProviderId,
    selectedModel,
    availableAgents,
    availableAgentGroups,
    longTermGoals,
    selectedLongTermGoalId,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    currentConversationId,
    streamingConversationIds,
    getPendingAuthCount,
    getUnreadCount,
    isGroupMentioned
  } = options

  function getDefaultAgentId (): string {
    return availableAgents.value.find(agent => agent.id === 'agent_default')?.id || ''
  }

  const isGroupConversation = computed(() => Boolean(selectedGroupId.value))
  const shouldUseConversationProviderOverride = computed(() => {
    if (selectedGroupId.value || selectedChannelBindingId.value) return false
    if (!currentConversationId.value) return true
    const defaultId = getDefaultAgentId()
    return !selectedAgentId.value || selectedAgentId.value === defaultId
  })
  const nonDefaultAgents = computed(() => {
    const defaultId = getDefaultAgentId()
    return availableAgents.value.filter(agent => agent.id !== defaultId)
  })
  const agentSelectorValue = computed(() => {
    const defaultId = getDefaultAgentId()
    return selectedAgentId.value === defaultId ? '' : selectedAgentId.value
  })
  const providersById = computed(() => {
    return new Map(providersConfig.value.providers.map(provider => [provider.id, provider]))
  })
  const agentsById = computed(() => {
    return new Map(availableAgents.value.map(agent => [agent.id, agent]))
  })
  const groupsById = computed(() => {
    return new Map(availableAgentGroups.value.map(group => [group.id, group]))
  })
  const currentAgentDefinition = computed(() => {
    return selectedAgentId.value ? agentsById.value.get(selectedAgentId.value) || null : null
  })
  const currentGroupDefinition = computed(() => {
    return selectedGroupId.value ? groupsById.value.get(selectedGroupId.value) || null : null
  })

  const agentSidebarItems = computed<SidebarAgentItem[]>(() => {
    const defaultAgentId = getDefaultAgentId()
    return availableAgents.value
      .filter(agent => agent.id !== defaultAgentId)
      .map((agent) => {
        const conversation = getPinnedAgentConversation(conversations.value, agent.id)
        const selection = getAgentModelSelection(agent, providersById.value, activeProviderId.value, t('chatUi.unconfiguredProvider'))

        return {
          id: agent.id,
          conversationId: conversation?.id || null,
          title: agent.name,
          subtitle: [
            agent.description?.trim(),
            `${selection.providerName} · ${selection.modelId || t('chatUi.unconfiguredModel')}`
          ].filter(Boolean).join('\n'),
          searchText: buildSidebarSearchText([
            agent.name,
            agent.description,
            selection.providerName,
            selection.modelId,
            conversation?.title,
            conversation?.previewText,
          ]),
          icon: getAgentIcon(agent),
          modelId: selection.modelId,
          providerName: selection.providerName,
          modelOptions: selection.modelOptions,
          isStreaming: conversation ? streamingConversationIds.has(conversation.id) : false,
          pendingAuthCount: conversation ? getPendingAuthCount(conversation.id) : 0,
          unreadCount: conversation ? getUnreadCount(conversation.id) : 0,
          isActive: Boolean(conversation && currentConversationId.value === conversation.id)
        }
      })
  })

  const groupSidebarItems = computed<SidebarGroupItem[]>(() => {
    return availableAgentGroups.value.map((group) => {
      const conversation = getPinnedGroupConversation(conversations.value, group.id)
      const memberIds = roomMemberIds(group)
      const online = group.online
      const onlineHumans = online?.members.filter(member => member.kind === 'human' && !(online.hosted && member.peerId === online.ownerPeerId)) || []
      const onlineAgents = online?.members.filter(member => member.kind === 'agent') || []
      const pendingOnlineApprovals = online?.delegations.filter(delegation => (
        delegation.status === 'pending_owner_approval'
        && delegation.toOwnerPeerId === online.selfPeerId
      )).length || 0
      const memberCount = online ? onlineHumans.length + onlineAgents.length : memberIds.length + (group.localWorkers?.length || 0)
      const pendingAuthCount = (conversation ? getPendingAuthCount(conversation.id) : 0) + pendingOnlineApprovals
      const isActive = Boolean(conversation && currentConversationId.value === conversation.id)

      return {
        id: group.id,
        conversationId: conversation?.id || null,
        title: group.name,
        subtitle: online
          ? t('onlineGroups.sidebarMemberSummary', {
              humans: onlineHumans.length,
              agents: onlineAgents.length
            })
          : t('chatUi.groupSidebarSubtitle', { count: memberCount }),
        groupType: online ? 'online' : 'local',
        humanCount: online ? onlineHumans.length : 1,
        agentCount: online ? onlineAgents.length : memberCount,
        searchText: buildSidebarSearchText([
          group.name,
          ...memberIds.map(id => agentsById.value.get(id)?.name),
          ...(group.localWorkers || []).map(worker => worker.role),
          ...onlineHumans.map(member => member.peerName),
          ...onlineAgents.map(member => member.agentName),
          conversation?.title,
          conversation?.previewText,
        ]),
        icon: getGroupIcon(group),
        isStreaming: conversation ? streamingConversationIds.has(conversation.id) : false,
        pendingAuthCount,
        unreadCount: conversation ? getUnreadCount(conversation.id) : 0,
        // The group that is open is being read; its mark is already on its way out.
        // Marks are kept under the group's own id, not the chat's.
        mentioned: Boolean(online && isGroupMentioned?.(online.groupId)) && !isActive,
        isActive
      }
    })
  })

  function formatGoalSubtitle (goal: LongTermGoalDefinition): string {
    if (goal.status === 'paused') return t('chatUi.longTermGoalPaused')
    if (goal.status === 'completed') return t('chatUi.longTermGoalCompleted')
    if (goal.status === 'archived') return t('chatUi.longTermGoalArchived')
    if (goal.openInterventions.length > 0) {
      return t('chatUi.goalSidebarNeedsInput', { count: goal.openInterventions.length })
    }
    if (goal.lastRunStatus === 'failed') return t('chatUi.executionFailed')
    if (isBotRunning(goal)) {
      return goal.currentPhase || t('chatUi.longTermGoalRunning')
    }
    const nextRun = goal.nextRunAt
      ? formatConversationSubtitle(goal.nextRunAt, locale.value)
      : t('chatUi.notScheduled')
    const statusPrefix = goal.nextRunAt ? t('chatUi.longTermGoalReady') : t('chatUi.longTermGoalActive')
    return goal.progressSummary
      ? `${statusPrefix} · ${nextRun} · ${goal.progressSummary}`
      : `${statusPrefix} · ${nextRun}`
  }

  const currentLongTermGoal = computed(() => {
    if (!selectedLongTermGoalId.value) return null
    return longTermGoals.value.find(goal => goal.id === selectedLongTermGoalId.value) || null
  })
  const longTermGoalSidebarItems = computed<SidebarLongTermGoalItem[]>(() => {
    return longTermGoals.value.map((goal) => {
      const pendingAuthCount = getPendingAuthCount(botWorkspaceId(goal.id)) + goal.openInterventions.filter(item => item.status === 'open').length
      const needsUserInput = pendingAuthCount > 0
      const isRunningGoal = isBotRunning(goal)
      return {
        id: goal.id,
        title: goal.title,
        subtitle: formatGoalSubtitle(goal),
        searchText: buildSidebarSearchText([
          goal.title,
          goal.objective,
          goal.progressSummary,
          goal.gapSummary,
          goal.currentPhase
        ]),
        icon: 'svg:bot',
        status: goal.status,
        isRunning: isRunningGoal,
        needsUserInput,
        isStreaming: isRunningGoal,
        pendingAuthCount,
        unreadCount: needsUserInput ? 1 : 0,
        isActive: selectedLongTermGoalId.value === goal.id
      }
    })
  })

  type ConversationPresentation = Pick<SidebarConversationItem, 'id' | 'title' | 'subtitle' | 'searchText' | 'icon' | 'isFork' | 'projectId' | 'createdAt' | 'updatedAt' | 'workspaceRootPath' | 'workspaceRootName'>
  const presentations = new WeakMap<ConversationSummary, ComputedRef<ConversationPresentation>>()

  function getConversationPresentation (conversation: ConversationSummary): ConversationPresentation {
    let presentation = presentations.get(conversation)
    if (!presentation) {
      presentation = computed(() => {
        const timestamp = formatConversationSubtitle(conversation.updatedAt, locale.value)
        return {
          id: conversation.id,
          title: conversation.title,
          subtitle: conversation.previewText ? `${timestamp} · ${conversation.previewText}` : timestamp,
          searchText: buildSidebarSearchText([conversation.title, conversation.previewText, timestamp]),
          icon: resolveConversationIcon(conversation, groupsById.value, agentsById.value),
          isFork: Boolean(conversation.forkedFromConversationId),
          projectId: conversation.projectId || conversation.targetProjectId || undefined,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
          workspaceRootPath: conversation.workspaceRootPath,
          workspaceRootName: conversation.workspaceRootName
        }
      })
      presentations.set(conversation, presentation)
    }
    return presentation.value
  }

  // Membership does not depend on the selected chat/provider or unread badges.
  // In particular, don't derive it from agentSidebarItems (which does).
  const regularConversations = computed(() => {
    const defaultAgentId = getDefaultAgentId()
    return conversations.value.filter(conversation => {
      if (conversation.groupId && groupsById.value.has(conversation.groupId)) return false
      if (conversation.agentId && conversation.agentId !== defaultAgentId && agentsById.value.has(conversation.agentId)) return false
      return true
    })
  })

  let previousConversationRows = new Map<string, { presentation: ConversationPresentation; item: SidebarConversationItem }>()
  const conversationSidebarItems = computed<SidebarConversationItem[]>(() => {
    const activeId = currentConversationId.value
    const nextRows = new Map<string, { presentation: ConversationPresentation; item: SidebarConversationItem }>()
    const items = regularConversations.value.map(conversation => {
      const presentation = getConversationPresentation(conversation)
      const isActive = activeId === conversation.id
      const isStreaming = streamingConversationIds.has(conversation.id)
      const pendingAuthCount = getPendingAuthCount(conversation.id)
      const unreadCount = getUnreadCount(conversation.id)
      const previous = previousConversationRows.get(conversation.id)
      // Stable props let Vue skip every unaffected card. Switching chats only
      // changes two rows, not thousands of date labels and 6 KB search strings.
      const entry = previous && previous.presentation === presentation
        && previous.item.isActive === isActive && previous.item.isStreaming === isStreaming
        && previous.item.pendingAuthCount === pendingAuthCount && previous.item.unreadCount === unreadCount
        ? previous
        : { presentation, item: { ...presentation, isActive, isStreaming, pendingAuthCount, unreadCount } }
      nextRows.set(conversation.id, entry)
      return entry.item
    })
    previousConversationRows = nextRows
    return items
  })

  const currentContextLabel = computed(() => {
    if (currentLongTermGoal.value) return currentLongTermGoal.value.title
    if (currentGroupDefinition.value) return `${getGroupIcon(currentGroupDefinition.value)} ${currentGroupDefinition.value.name}`
    if (currentAgentDefinition.value) return `${getAgentIcon(currentAgentDefinition.value)} ${currentAgentDefinition.value.name}`
    return `💬 ${t('chatUi.newConversation')}`
  })
  const showCurrentContextLabel = computed(() => {
    if (currentLongTermGoal.value || currentGroupDefinition.value) return true
    const agent = currentAgentDefinition.value
    if (!agent) return false
    const defaultId = getDefaultAgentId()
    return !defaultId || agent.id !== defaultId
  })
  const currentAssistantIcon = computed(() => {
    if (currentLongTermGoal.value) return 'svg:bot'
    if (currentGroupDefinition.value) return getGroupIcon(currentGroupDefinition.value)
    if (currentAgentDefinition.value) return getAgentIcon(currentAgentDefinition.value)
    return '🤖'
  })
  const currentAssistantName = computed(() => {
    if (currentLongTermGoal.value) return currentLongTermGoal.value.title
    if (currentGroupDefinition.value) return currentGroupDefinition.value.name
    if (currentAgentDefinition.value) return currentAgentDefinition.value.name
    return 'WorldBase AI'
  })
  const directModelLabel = computed(() => {
    const defaultAgentId = getDefaultAgentId()
    const isNonDefaultAgent = Boolean(selectedAgentId.value) && selectedAgentId.value !== defaultAgentId
    if (currentAgentDefinition.value && isNonDefaultAgent) {
      const selection = getAgentModelSelection(currentAgentDefinition.value, providersById.value, activeProviderId.value, t('chatUi.unconfiguredProvider'))
      const labelParts = [selection.modelId, selection.providerName].filter(Boolean)
      return labelParts.length > 0 ? labelParts.join(' · ') : currentAgentDefinition.value.name
    }

    const provider = providers.value.find(item => item.id === activeProviderId.value)
    const labelParts = [selectedModel.value, provider?.name].filter(Boolean)
    return labelParts.length > 0 ? labelParts.join(' · ') : 'WorldBase AI'
  })
  const currentModelLabel = computed(() => {
    if (!currentGroupDefinition.value) return directModelLabel.value
    if (currentGroupDefinition.value.online) return t('onlineGroups.title')
    return t('chatUi.groupCollaborationLabel', { name: currentGroupDefinition.value.name })
  })
  const currentContextDetail = computed(() => {
    if (currentLongTermGoal.value) {
      if (currentLongTermGoal.value.status === 'paused') return t('chatUi.longTermGoalPaused')
      if (currentLongTermGoal.value.status === 'completed') return t('chatUi.longTermGoalCompleted')
      if (currentLongTermGoal.value.status === 'archived') return t('chatUi.longTermGoalArchived')
      if (currentLongTermGoal.value.openInterventions.length > 0) return t('chatUi.longTermGoalNeedsInput')
      if (isBotRunning(currentLongTermGoal.value)) return t('chatUi.longTermGoalRunning')
      return currentLongTermGoal.value.nextRunAt
        ? t('chatUi.longTermGoalReady')
        : (currentLongTermGoal.value.progressSummary || t('chatUi.longTermGoalAutoAdvancing'))
    }
    if (currentGroupDefinition.value) {
      const group = currentGroupDefinition.value
      if (group.online) {
        return t('onlineGroups.sidebarMemberSummary', {
          humans: group.online.members.filter(member => member.kind === 'human' && !(group.online!.hosted && member.peerId === group.online!.ownerPeerId)).length,
          agents: group.online.members.filter(member => member.kind === 'agent').length
        })
      }
      return t('chatUi.groupContextDetail', { count: roomMemberIds(group).length + (group.localWorkers?.length || 0) })
    }
    return currentModelLabel.value
  })

  const groupMentionHints = computed<GroupMentionHint[]>(() => {
    const group = currentGroupDefinition.value
    if (!group) return []
    if (group.online) {
      const online = group.online
      const hints: GroupMentionHint[] = []
      const seen = new Set<string>()
      // People first: in an online group people talk to each other, and a
      // person who is @-named sees it in the chat list. Oneself is left out.
      for (const member of online.members) {
        if (member.kind !== 'human' || member.peerId === online.selfPeerId) continue
        const label = member.peerName.trim()
        if (!label) continue
        const token = `@${label}`
        if (seen.has(token)) continue
        seen.add(token)
        hints.push({
          token,
          label,
          kind: 'human',
          note: member.peerId === online.ownerPeerId
            ? t('onlineGroups.roleOwner')
            : member.accessRole === 'admin' ? t('onlineGroups.roleAdmin') : t('onlineGroups.roleMember'),
          aliases: [member.peerId]
        })
      }
      // Every other person at once. This word reaches people and nothing else;
      // "@全员" and "@all" also hand the message to every Agent.
      const everyone = `@${t('onlineGroups.mentionEveryone')}`
      if (!seen.has(everyone)) {
        seen.add(everyone)
        hints.push({
          token: everyone,
          label: t('onlineGroups.mentionEveryone'),
          kind: 'human',
          note: t('onlineGroups.mentionEveryoneNote'),
          aliases: [...ONLINE_GROUP_EVERYONE_TOKENS]
        })
      }
      // An Agent whose name another goes by is offered twice: by that name,
      // which names all of them, as the text cannot tell them apart; and by
      // the name with its owner after it, which names it alone.
      for (const { member, name, shared, alone } of onlineGroupAgentNamings(online.members)) {
        const label = name.trim()
        if (!label) continue
        const aliases = [member.agentName, member.role, member.id].filter((value): value is string => Boolean(value))
        const token = `@${label}`
        if (!seen.has(token)) {
          seen.add(token)
          hints.push({
            token,
            // One Agent only where the name is this Agent's alone.
            ...(shared
              ? { note: t('onlineGroups.mentionSharedNameNote') }
              : { agentId: member.id, note: t('onlineGroups.agentBadge') }),
            label,
            kind: 'agent',
            aliases
          })
        }
        const aloneToken = `@${alone}`
        if (alone && !seen.has(aloneToken)) {
          seen.add(aloneToken)
          hints.push({ token: aloneToken, agentId: member.id, label: alone, kind: 'agent', note: t('onlineGroups.agentBadge'), aliases })
        }
      }
      return hints
    }

    const hints: GroupMentionHint[] = [{
      token: '@all',
      label: t('chatUi.groupAllDiscussionLabel'),
      aliases: ROOM_ALL_MENTIONS
    }]

    const seenTokens = new Set(hints.map(item => item.token))
    for (const memberId of roomMemberIds(group)) {
      const agent = agentsById.value.get(memberId)
      const token = `@${agent?.name || memberId}`
      if (seenTokens.has(token)) continue
      seenTokens.add(token)
      hints.push({
        token,
        agentId: memberId,
        label: agent?.name || memberId,
        aliases: [memberId, ...(memberId === group.coordinatorAgentId ? ROOM_DEFAULT_MENTIONS : [])]
      })
    }
    for (const worker of group.localWorkers || []) {
      const name = roomLocalWorkerName(worker)
      hints.push({ token: `@${name}`, agentId: worker.id, label: name, aliases: [worker.role, worker.kind, worker.id] })
    }
    return hints
  })

  function resolveAssistantSpeaker (sourceText: string): { speakerName: string; speakerIcon?: string } {
    const group = currentGroupDefinition.value
    if (group) {
      const workers = (group.localWorkers || []).map(worker => ({ id: worker.id, name: roomLocalWorkerName(worker), icon: '⌘' }))
      const members = [...roomMemberIds(group).flatMap(id => agentsById.value.get(id) || []), ...workers]
      const address = resolveRoomAddress(sourceText, members, group.coordinatorAgentId)
      const agent = address.agentIds.length === 1 ? members.find(member => member.id === address.agentIds[0]) : undefined
      return {
        speakerName: agent?.name || group.name,
        speakerIcon: agent ? getAgentIcon(agent) : getGroupIcon(group)
      }
    }
    return { speakerName: currentAgentDefinition.value?.name || 'WorldBase AI' }
  }

  return {
    agentSelectorValue,
    agentSidebarItems,
    agentsById,
    conversationSidebarItems,
    regularConversations,
    currentAgentDefinition,
    currentAssistantIcon,
    currentAssistantName,
    currentContextDetail,
    currentContextLabel,
    currentGroupDefinition,
    currentLongTermGoal,
    currentModelLabel,
    directModelLabel,
    getDefaultAgentId,
    groupMentionHints,
    groupSidebarItems,
    groupsById,
    isGroupConversation,
    longTermGoalSidebarItems,
    nonDefaultAgents,
    providersById,
    resolveAssistantSpeaker,
    showCurrentContextLabel,
    shouldUseConversationProviderOverride
  }
}
