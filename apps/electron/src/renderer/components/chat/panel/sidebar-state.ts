import { computed, type ComputedRef, type Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import type { BotAskUserPendingRequest } from '../../../../shared/bot-ask-user-types.js'
import type { LongTermGoalDefinition } from '../../../../shared/long-term-goal-types.js'
import { resolveRoomAddress, ROOM_ALL_MENTIONS, ROOM_DEFAULT_MENTIONS } from '../../../../shared/group-mentions.js'
import { botWorkspaceId } from '../../../../shared/bot-workspace.js'
import { isCompanionThread } from '../../../../shared/companion.js'
import { conversationGroupingProject } from '../../../../shared/conversation-metadata.js'
import { isBotRunning } from './bot-settings'
import { requiresAuthDecision } from './authorization-state'
import { pendingDecisionCount, type ConversationActivity, type ConversationResult, type PendingRequests } from '../layout/conversation-activity'
import type { SidebarNoticeSource } from '../layout/ConversationSidebar.types'
import { onlineGroupCatalog } from './online-group-catalog'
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
  AskUserRequestPayload,
  AuthRequestPayload,
  SudoPasswordRequestPayload,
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
  observingTeams?: { value: { conversationId: string }[] }
  pendingAuthRequestsByConversation: Map<string, AuthRequestPayload[]>
  pendingAskUserRequestsByConversation: Map<string, AskUserRequestPayload[]>
  pendingSudoPasswordRequestsByConversation: Map<string, SudoPasswordRequestPayload[]>
  conversationResults: Map<string, ConversationResult>
  botAskUserRequests?: Ref<BotAskUserPendingRequest[]>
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
    pendingAuthRequestsByConversation,
    pendingAskUserRequestsByConversation,
    pendingSudoPasswordRequestsByConversation,
    conversationResults,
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

  // Index only live requests. Selecting another row in a large history
  // should not rescan every queue or subscribe to text in request payloads.
  const pendingById = computed(() => {
    const pending = new Map<string, PendingRequests>()
    for (const [id, requests] of pendingAuthRequestsByConversation) {
      const auth = requests.filter(requiresAuthDecision).length
      pending.set(id, { reviewing: requests.length - auth, auth })
    }
    for (const [id, requests] of pendingSudoPasswordRequestsByConversation) {
      pending.set(id, { ...pending.get(id), password: requests.length })
    }
    for (const [id, requests] of pendingAskUserRequestsByConversation) {
      const ask = requests.reduce((count, request) => count + (request.questions.length || 1), 0)
      pending.set(id, { ...pending.get(id), ask })
    }
    // The global Bot dialog owns these responses. Only mirror its counts.
    for (const request of options.botAskUserRequests?.value || []) {
      const id = botWorkspaceId(request.goalId)
      const queued = pending.get(id)
      pending.set(id, { ...queued, ask: (queued?.ask || 0) + (request.questions.length || 1) })
    }
    return pending
  })

  function notificationRequest (id: string): SidebarNoticeSource['notificationRequest'] {
    // Mirror the visible head of each queue. Selecting a notification must
    // never reorder pending decisions, collect command text or read answers.
    const auth = pendingAuthRequestsByConversation.get(id)?.find(requiresAuthDecision)
    if (auth?.requestId) return { kind: 'request', panel: 'auth', id: auth.requestId, conversationId: id }
    const sudo = pendingSudoPasswordRequestsByConversation.get(id)?.[0]
    if (sudo?.requestId) return { kind: 'request', panel: 'sudo', id: sudo.requestId, conversationId: id }
    const ask = pendingAskUserRequestsByConversation.get(id)?.[0]
    if (ask?.requestId) return { kind: 'request', panel: 'ask', id: ask.requestId, conversationId: id }
  }

  function activityFor (id?: string, approvals = 0, goal?: LongTermGoalDefinition): ConversationActivity & SidebarNoticeSource {
    let pending = id ? pendingById.value.get(id) : undefined
    let notificationInterventions: SidebarNoticeSource['notificationInterventions']
    if (approvals) pending = { ...pending, auth: (pending?.auth || 0) + approvals }
    if (goal) {
      for (const item of goal.openInterventions) {
        if (item.status !== 'open') continue
        const kind = item.severity === 'authorization' ? 'auth' : item.questions?.length ? 'ask' : 'intervention'
        const count = kind === 'ask' ? item.questions.length : 1
        pending = { ...pending, [kind]: (pending?.[kind] || 0) + count }
        if (item.id) {
          notificationInterventions ??= []
          notificationInterventions.push({ id: item.id, kind, count, title: item.title, createdAt: item.createdAt })
        }
      }
    }
    const result = id ? conversationResults.get(id) : undefined
    return {
      isStreaming: Boolean(id && (streamingConversationIds.has(id) || options.observingTeams?.value.some(run => run.conversationId === id))),
      pending,
      ...(pending && id ? { notificationRequest: notificationRequest(id) } : {}),
      ...(notificationInterventions ? { notificationInterventions } : {}),
      pendingAuthCount: pending ? Object.values(pending).reduce((sum, count) => sum + count, 0) : 0,
      unreadCount: result?.unread ? 1 : 0,
      outcome: result?.outcome
    }
  }

  // Split before resolving shortcuts or building searchable labels. A placeholder
  // for a new thread has the same id as its eventual persisted summary.
  const catalog = computed(() => {
    const ordinary: ConversationSummary[] = []
    const companions = new Map<string, ConversationSummary>()
    for (const row of conversations.value) {
      if (isCompanionThread(row.id)) companions.set(row.id, row)
      else ordinary.push(row)
    }
    return { ordinary, companions }
  })

  // The Dock and the companion workspace observe desktop activity even before
  // a first save. Publish the destination and status without any chat metadata.
  const companionActivity = computed(() => {
    const { companions } = catalog.value
    const ids = new Set(companions.keys())
    for (const id of streamingConversationIds) if (isCompanionThread(id)) ids.add(id)
    for (const id of pendingById.value.keys()) if (isCompanionThread(id)) ids.add(id)
    for (const { conversationId } of options.observingTeams?.value ?? []) if (isCompanionThread(conversationId)) ids.add(conversationId)
    const title = locale.value.startsWith('zh') ? '我的管家' : 'My companion'
    return Array.from(ids, id => {
      const { isStreaming, pending, pendingAuthCount, unreadCount, outcome } = activityFor(id)
      return { id, title, updatedAt: companions.get(id)?.updatedAt, isStreaming, pending, pendingAuthCount, unreadCount, outcome }
    })
  })

  // A shortcut represents one conversation. Branches of the same Agent or
  // room must still be reachable when they have their own requests/results.
  const agentConversations = computed(() => new Map(nonDefaultAgents.value.map(agent =>
    [agent.id, getPinnedAgentConversation(catalog.value.ordinary, agent.id)]
  )))
  const groupConversations = computed(() => new Map(availableAgentGroups.value.map(group =>
    [group.id, getPinnedGroupConversation(catalog.value.ordinary, group.id)]
  )))
  const agentSidebarItems = computed<SidebarAgentItem[]>(() => {
    return nonDefaultAgents.value
      .map((agent) => {
        const conversation = agentConversations.value.get(agent.id)
        const selection = getAgentModelSelection(agent, providersById.value, activeProviderId.value, t('chatUi.unconfiguredProvider'))

        return {
          id: agent.id,
          conversationId: conversation?.id || null,
          updatedAt: conversation?.updatedAt,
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
          ...activityFor(conversation?.id),
          isActive: Boolean(conversation && currentConversationId.value === conversation.id)
        }
      })
  })

  const groupSidebarItems = computed<SidebarGroupItem[]>(() => {
    return availableAgentGroups.value.map((group) => {
      const conversation = groupConversations.value.get(group.id)
      const memberIds = roomMemberIds(group)
      const online = group.online
      const onlineHumans = online?.members.filter(member => member.kind === 'human' && !(online.hosted && member.peerId === online.ownerPeerId)) || []
      const onlineAgents = online?.members.filter(member => member.kind === 'agent') || []
      const pendingOnlineApprovals = online?.delegations.filter(delegation => (
        delegation.status === 'pending_owner_approval'
        && delegation.toOwnerPeerId === online.selfPeerId
      )).length || 0
      const memberCount = online ? onlineHumans.length + onlineAgents.length : memberIds.length + (group.localWorkers?.length || 0)
      const pendingJoins = online && (online.ownerPeerId === online.selfPeerId || online.accessRole === 'admin')
        ? onlineGroupCatalog.state.value?.inbox?.filter(item => item.groupId === online.groupId
          && item.type === 'join-request' && item.direction === 'incoming' && item.status === 'pending').length || 0
        : 0
      const isActive = Boolean(conversation && currentConversationId.value === conversation.id)

      return {
        id: group.id,
        conversationId: conversation?.id || null,
        title: group.name,
        updatedAt: online?.updatedAt || conversation?.updatedAt || group.updatedAt,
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
        ...activityFor(conversation?.id, pendingOnlineApprovals + pendingJoins),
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
    if (goal.automationMode === 'on_demand') {
      return [t('chatUi.botAutomation.on_demand'), goal.progressSummary].filter(Boolean).join(' · ')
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
      const activity = activityFor(botWorkspaceId(goal.id), goal.pendingApprovalCount, goal)
      const needsUserInput = pendingDecisionCount(activity) > 0
      const isRunningGoal = isBotRunning(goal)
      return {
        id: goal.id,
        title: goal.title,
        updatedAt: goal.lastRunAt || goal.updatedAt,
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
        ...activity,
        isStreaming: activity.isStreaming || isRunningGoal,
        outcome: activity.outcome ?? (goal.lastRunStatus === 'failed' && goal.status === 'active' ? 'failed' : undefined),
        isActive: selectedLongTermGoalId.value === goal.id
      }
    })
  })

  type ConversationPresentation = Pick<SidebarConversationItem, 'id' | 'groupId' | 'title' | 'subtitle' | 'searchText' | 'icon' | 'isFork' | 'projectId' | 'createdAt' | 'updatedAt' | 'workspaceRootPath' | 'workspaceRootName'>
  const presentations = new WeakMap<ConversationSummary, ComputedRef<ConversationPresentation>>()

  function getConversationPresentation (conversation: ConversationSummary): ConversationPresentation {
    let presentation = presentations.get(conversation)
    if (!presentation) {
      presentation = computed(() => {
        const timestamp = formatConversationSubtitle(conversation.updatedAt, locale.value)
        return {
          id: conversation.id,
          groupId: conversation.groupId,
          title: conversation.title,
          subtitle: conversation.previewText ? `${timestamp} · ${conversation.previewText}` : timestamp,
          searchText: buildSidebarSearchText([conversation.title, conversation.previewText, timestamp]),
          icon: resolveConversationIcon(conversation, groupsById.value, agentsById.value),
          isFork: Boolean(conversation.forkedFromConversationId),
          projectId: conversationGroupingProject(conversation),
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
    const shortcuts = new Set([...agentConversations.value.values(), ...groupConversations.value.values()])
    return catalog.value.ordinary.filter(conversation => !shortcuts.has(conversation))
  })

  let previousConversationRows = new Map<string, { presentation: ConversationPresentation; item: SidebarConversationItem }>()
  const conversationSidebarItems = computed<SidebarConversationItem[]>(() => {
    const activeId = currentConversationId.value
    const nextRows = new Map<string, { presentation: ConversationPresentation; item: SidebarConversationItem }>()
    const items = regularConversations.value.map(conversation => {
      const presentation = getConversationPresentation(conversation)
      const isActive = activeId === conversation.id
      const activity = activityFor(conversation.id)
      const previous = previousConversationRows.get(conversation.id)
      // Stable props let Vue skip every unaffected card. Switching chats only
      // changes two rows, not thousands of date labels and 6 KB search strings.
      const entry = previous && previous.presentation === presentation
        && previous.item.isActive === isActive && previous.item.isStreaming === activity.isStreaming
        && previous.item.pending === activity.pending && previous.item.unreadCount === activity.unreadCount
        && previous.item.outcome === activity.outcome
        ? previous
        : { presentation, item: { ...presentation, isActive, ...activity } }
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
    companionActivity,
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
