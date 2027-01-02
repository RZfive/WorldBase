import { computed, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBrowserPageCleanup } from '../../workspace/bot-pages'
import { bindTeamSessions, useTeamArchive } from '../../workspace/team-archive'
import { computerUsePermissions } from '../../../utils/computer-use-permissions'
import { createChatAttachmentState } from './attachment-state'
import { createChatAuthorizationState } from './authorization-state'
import { createChatConversationNavigation } from './conversation-navigation'
import { createThreadMemory } from './thread-memory'
import { createChatConversationStorage } from './conversation-storage'
import { ensureSharedChatPanelLifecycleBindings } from './lifecycle-bindings'
import { botWorkspaceId, isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import { isSideChatId } from '../../../../shared/conversation-metadata.js'
import { isCompanionThread } from '../../../../shared/companion.js'
import { createLongTermGoalState } from './long-term-goal-state'
import { createChatMessageSender, type ChatMessageSenderOptions } from './message-sender'
import { sideChatHostKey } from './side-chat-sessions'
import { createChatMessageBranching, ensureMessageIds } from './message-branching'
import { getAgentIcon } from './provider-utils'
import { onlineGroupCatalog, rawOnlineGroupId } from './online-group-catalog'
import { desktopChatOpenRequest, useDesktopChatActivity, withDesktopResults } from './desktop-activity'
import { createOnlineGroupChatState } from './online-group-chat'
import { createChatProviderState } from './provider-state'
import { clearCodingState } from './coding-status-storage'
import { getLatestVisibleTodoItems } from './message-runtime'
import { addSelectionQuote } from './selection-quote-state'
import { DEFAULT_REASONING_STRENGTH, hydrateCodingStateForConversation, sharedChatPanelState } from './shared-state'
import { createChatSidebarState } from './sidebar-state'
import { useConversationReadState } from './conversation-results'
import { createChatWorkspaceOptionsState } from './workspace-options-state'
import { buildActiveCodeViewContext } from '../../workspace/workspace-store'
import type { ChatPanelProps } from './types'
import type { MessageAnnotationLocator, MessageAnnotationTurn } from '../types'

interface UseChatPanelBindings {
  onContextConsumed: () => void
  isWorkspaceVisible: () => boolean
  isReadingLatest: () => boolean
  isReadingBotLatest?: () => boolean
}

export function useChatPanel (props: ChatPanelProps, bindings: UseChatPanelBindings) {
  const { t, locale } = useI18n()
  const formatAttachmentConversationTitle = (attachmentNames: string[]) => {
    const names = attachmentNames.join(t('chatUi.attachmentNameSeparator'))
    return t('chatUi.attachmentConversationTitle', { names })
  }
  const {
    messages,
    inputText,
    conversations,
    conversationsLoaded,
    currentConversationId,
    targetProjectId,
    providers,
    providersConfig,
    activeProviderId,
    selectedModel,
    reasoningStrength,
    conversationPersistentReasoning,
    conversationTemperature,
    currentAuthMode,
    pendingImages,
    pendingFiles,
    isUploadingFiles,
    uploadFeedback,
    filePreview,
    availableSkills,
    activeSkillIds,
    availableAgents,
    availableAgentGroups,
    availableChannelBindings,
    longTermGoals,
    longTermGoalSnapshot,
    selectedLongTermGoalId,
    longTermGoalWorkspaceActive,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    showSkillPicker,
    computerUseEnabled,
    computerUsePermissionGranted,
    activeComputerUseConversationId,
    syncingProviderOptions
  } = sharedChatPanelState

  const {
    streamingConversationIds: streamingConvIds,
    pendingAuthRequestsByConversation,
    pendingSudoPasswordRequestsByConversation,
    pendingAskUserRequestsByConversation,
    conversationResults,
    backgroundStreamMessages,
    activeCleanups,
    activeStreamSessionIds,
    activeGroupSessionIds,
    codingStatusByConversation,
    codingDiffByConversation,
    conversationTargets
  } = sharedChatPanelState
  const teamArchive = useTeamArchive(() => selectedLongTermGoalId.value
    ? botWorkspaceId(selectedLongTermGoalId.value)
    : !selectedGroupId.value && !selectedChannelBindingId.value ? currentConversationId.value ?? undefined : undefined)
  const isLoading = computed(() => {
    const id = currentConversationId.value
    return !!id && (streamingConvIds.has(id) || teamArchive.active.value.some(entry => entry.conversationId === id))
  })
  const activeStreamSessionId = computed(() => {
    if (!isLoading.value || !currentConversationId.value) return undefined
    return activeStreamSessionIds.get(currentConversationId.value)
  })
  const activeGroupSessionId = computed(() => {
    const sessionId = activeStreamSessionId.value
    return sessionId && activeGroupSessionIds.has(sessionId) ? sessionId : undefined
  })

  const {
    currentAskUserRequests,
    currentPendingAuthCount,
    currentPendingAuthRequest,
    currentPendingSudoPasswordCount,
    currentSudoPasswordRequest,
    clearPendingRequests,
    handleAskUserCancellation,
    handleAskUserRequest,
    handleAuthRequest,
    handleAuthResolution,
    handleSudoPasswordRequest,
    respondToAskUserRequest,
    respondToAuthRequest,
    respondToSudoPasswordRequest
  } = createChatAuthorizationState({
    currentConversationId: computed(() => selectedLongTermGoalId.value ? botWorkspaceId(selectedLongTermGoalId.value) : currentConversationId.value),
    messages,
    activeStreamSessionIds,
    backgroundStreamMessages,
    pendingAuthRequestsByConversation,
    pendingSudoPasswordRequestsByConversation,
    pendingAskUserRequestsByConversation
  })

  bindTeamSessions(teamArchive, activeStreamSessionIds, streamingConvIds, (id, root) => {
    clearPendingRequests(id)
    void teamArchive.api?.list(id).then(runs => {
      const status = runs.find(run => run.rootId === root)?.status
      if (!status || status === 'live' || streamingConvIds.has(id)) return
      conversationResults.set(id, { outcome: status === 'completed' || status === 'stopped' || status === 'partial' ? status : 'failed', unread: true })
    }).catch(() => {})
  })

  function clearConversationUnread (id: string | null | undefined): void {
    if (id) conversationResults.delete(id)
  }

  watch(currentConversationId, (id) => {
    if (id) hydrateCodingStateForConversation(id)
  }, { immediate: true })

  const activeTodoItems = computed(() => selectedGroupId.value ? [] : getLatestVisibleTodoItems(messages.value, isLoading.value))
  const currentCodingStatus = computed(() => {
    const id = currentConversationId.value
    return id ? codingStatusByConversation.get(id) || null : null
  })
  const currentCodingDiff = computed(() => {
    const id = currentConversationId.value
    return id ? codingDiffByConversation.get(id) || null : null
  })

  const {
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
    showCurrentContextLabel,
    longTermGoalSidebarItems: savedGoalSidebarItems,
    nonDefaultAgents,
    providersById,
    resolveAssistantSpeaker,
    shouldUseConversationProviderOverride
  } = createChatSidebarState({
    observingTeams: teamArchive.active,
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
    streamingConversationIds: streamingConvIds,
    pendingAuthRequestsByConversation,
    pendingAskUserRequestsByConversation,
    pendingSudoPasswordRequestsByConversation,
    conversationResults,
    botAskUserRequests: sharedChatPanelState.botAskUserRequests,
    isGroupMentioned: groupId => onlineGroupCatalog.mentionedGroupIds.value.has(groupId)
  })

  function getPinnedContextTitle (): string | null {
    if (currentGroupDefinition.value) {
      return currentGroupDefinition.value.name
    }

    if (selectedAgentId.value && selectedAgentId.value !== getDefaultAgentId() && currentAgentDefinition.value) {
      return currentAgentDefinition.value.name
    }

    return null
  }

  const {
    loadConversations,
    restoreMissingSummary,
    renameConversation,
    getPendingConversationSave,
    rememberConversationContext,
    rememberTaskContext,
    applyConversationEdit,
    releaseConversationContext,
    updateBackgroundConversationWorkspace,
    saveConversationMetadata,
    saveConversation: doSaveConversation,
    deleteSavedConversation,
    isDeletingConversation,
    setConversationTarget,
    getConversationProject,
    setConversationProject,
    assignConversationProject
  } = createChatConversationStorage({
    t,
    formatAttachmentConversationTitle,
    conversations,
    conversationsLoaded,
    currentConversationId,
    currentAuthMode,
    activeProviderId,
    selectedModel,
    reasoningStrength,
    conversationPersistentReasoning,
    conversationTemperature,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    shouldUseConversationProviderOverride,
    conversationTargets,
    streamingConversationIds: streamingConvIds,
    getPinnedContextTitle
  })

  // A background run can finish without a final write (for example a
  // replacement whose first save failed). Clean up that path as well.
  watch([currentConversationId, () => [...streamingConvIds]], ([current], [, previous]) => {
    for (const id of previous) {
      if (!streamingConvIds.has(id)) releaseConversationContext(id)
    }
    // Full diffs contain both versions of each changed file. Keep recent
    // results and live runs, and rehydrate older chats from their checkpoints.
    // Side-chat data is private to the tab and is released on tab close.
    const ids = new Set([...codingStatusByConversation.keys(), ...codingDiffByConversation.keys()])
    const idle = [...ids].filter(id => id !== current && !streamingConvIds.has(id) && !isSideChatId(id))
    const updated = (id: string) => Math.max(codingStatusByConversation.get(id)?.updatedAt ?? 0, codingDiffByConversation.get(id)?.updatedAt ?? 0)
    for (const id of idle.sort((a, b) => updated(b) - updated(a)).slice(4)) {
      codingStatusByConversation.delete(id)
      codingDiffByConversation.delete(id)
    }
  })

  const {
    activeModelReasoning,
    persistentReasoning,
    applyProvidersConfig,
    handleAgentSelectionChange,
    handleAuthModeChange,
    handleChannelBindingSelectionChange,
    handleGroupSelectionChange,
    handleModelSelectionChange,
    handleProviderSelectionChange,
    handleProviderModelSelectionChange,
    handleReasoningStrengthChange,
    handleTemperatureChange,
    loadProviders,
    providerDefaultTemperature,
    selectConversationProvider,
    syncProviderSelectionForAgent
  } = createChatProviderState({
    conversations,
    currentConversationId,
    providers,
    providersConfig,
    activeProviderId,
    selectedModel,
    reasoningStrength,
    conversationPersistentReasoning,
    conversationTemperature,
    currentAuthMode,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    syncingProviderOptions,
    activeStreamSessionIds,
    agentsById,
    providersById,
    getDefaultAgentId,
    saveConversationMetadata
  })

  const {
    addAttachments,
    insertDocumentTag,
    removeFile,
    removeImage
  } = createChatAttachmentState({
    t,
    inputText,
    pendingImages,
    pendingFiles,
    isUploadingFiles,
    uploadFeedback
  })

  const {
    clearSkills,
    loadAgentWorkspaceOptions,
    refreshOnlineGroupCatalog,
    loadSkills,
    selectAllSkills,
    toggleSkill
  } = createChatWorkspaceOptionsState({
    availableSkills,
    activeSkillIds,
    availableAgents,
    availableAgentGroups,
    availableChannelBindings,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    currentConversationId,
    getDefaultAgentId,
    syncProviderSelectionForAgent
  })

  function resetTransientStreamState () {
    filePreview.value = {
      active: false,
      filePath: '',
      lineCount: 0,
      added: 0,
      removed: 0
    }
  }

  /** Parks the selected conversation text and appends its quote tag to the draft. */
  function addSelectionQuoteToInput (text: string): void {
    const tag = addSelectionQuote(text)
    const current = inputText.value
    inputText.value = current.trim().length > 0 ? `${current.trimEnd()} ${tag}` : tag
  }

  function findMessageForAnnotation (messageId: string | null, messageIndex: number) {
    if (messageId) {
      const byId = messages.value.find(message => message.id === messageId)
      if (byId) return byId
    }
    return messageIndex >= 0 && messageIndex < messages.value.length ? messages.value[messageIndex] : undefined
  }

  function persistAnnotationChange (): void {
    const conversationId = currentConversationId.value
    // While a stream is running its final save owns the file; annotating a
    // settled message is the normal path, so saving here would only race.
    if (!conversationId || streamingConvIds.has(conversationId)) return
    void doSaveConversation(conversationId, messages.value)
  }

  /** Creates the annotation on first ask, then appends/replaces its thread.
      Writes are immutable (new arrays) so annotation consumers re-render
      reliably. Pending ('generating') turns are created with persist=false so
      an app exit mid-flight never persists a stuck generating turn. */
  function upsertAnnotationTurns (payload: { messageId: string | null; messageIndex: number; annotationId: string; text: string; locator?: MessageAnnotationLocator; turns: MessageAnnotationTurn[] }, persist = true): void {
    const message = findMessageForAnnotation(payload.messageId, payload.messageIndex)
    if (!message) return
    const annotations = message.annotations || []
    const nextAnnotations = annotations.some(item => item.id === payload.annotationId)
      ? annotations.map(item => item.id === payload.annotationId
          ? { ...item, text: item.text || payload.text, locator: item.locator || payload.locator, turns: payload.turns }
          : item)
      : [...annotations, {
          id: payload.annotationId,
          text: payload.text,
          locator: payload.locator,
          turns: payload.turns,
          createdAt: Date.now()
        }]
    message.annotations = nextAnnotations
    if (persist) persistAnnotationChange()
  }

  function removeMessageAnnotation (payload: { messageId: string | null; messageIndex: number; annotationId: string }): void {
    const message = findMessageForAnnotation(payload.messageId, payload.messageIndex)
    if (!message?.annotations) return
    message.annotations = message.annotations.filter(item => item.id !== payload.annotationId)
    persistAnnotationChange()
  }

  const {
    conversationDetailError,
    conversationDetailState,
    deleteConversation: deleteConversationRecord,
    loadConversation,
    navigationVersion,
    newConversation,
    onRoomHistoryRemoved,
    preserveNotificationDraft,
    startBlankConversation,
    openAgentWorkspaceConversation,
    openGroupWorkspaceConversation: openGroupFromCatalog,
    prepareLongTermGoalWorkspace,
    startOptimizationConversation,
    startPluginAuthoringConversation,
    startProjectConversation,
    updateFolderWorkspaceState,
    updateWorkspaceTabState
  } = createChatConversationNavigation({
    t,
    messages,
    inputText,
    conversations,
    currentConversationId,
    targetProjectId,
    currentAuthMode,
    reasoningStrength,
    conversationPersistentReasoning,
    conversationTemperature,
    selectedLongTermGoalId,
    longTermGoalWorkspaceActive,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    pendingImages,
    pendingFiles,
    uploadFeedback,
    activeProviderId,
    selectedModel,
    streamingConversationIds: streamingConvIds,
    backgroundStreamMessages,
    conversationTargets,
    agentsById,
    groupsById,
    shouldUseConversationProviderOverride,
    getDefaultAgentId,
    clearConversationUnread,
    syncProviderSelectionForAgent,
    selectConversationProvider,
    getPendingConversationSave,
    rememberConversationContext,
    loadConversations,
    restoreMissingSummary,
    saveConversation: doSaveConversation,
    deleteSavedConversation,
    setConversationTarget,
    setConversationProject,
    resetTransientStreamState
  })

  const onlineGroupChat = createOnlineGroupChatState({
    t,
    messages,
    inputText,
    pendingImages,
    pendingFiles,
    uploadFeedback,
    currentConversationId,
    navigationVersion,
    selectedGroupId,
    currentGroupDefinition,
    availableAgents,
    availableAgentGroups,
    // The shell keeps this panel mounted while it hides it behind another page.
    panelVisible: computed(() => props.visible !== false)
  })

  let initialConversations: Promise<void> | undefined
  let pendingGroupRequest = 0
  async function openGroupWorkspaceConversation (groupId: string): Promise<void> {
    // A group can appear before the local conversation index on startup.
    // Don't create a duplicate empty chat while its saved id is in flight.
    if (!conversationsLoaded.value && initialConversations) {
      const request = ++pendingGroupRequest
      const version = navigationVersion.value
      await initialConversations
      if (request !== pendingGroupRequest || version !== navigationVersion.value) return
    }
    await openGroupFromCatalog(groupId)
  }

  const cleanupBrowserPages = useBrowserPageCleanup()
  async function removeConversation (conversationId: string, source?: 'storage'): Promise<boolean> {
    if (!await deleteConversationRecord(conversationId, source)) return false
    cleanupBrowserPages?.(conversationId)
    clearCodingState(conversationId)
    codingStatusByConversation.delete(conversationId)
    codingDiffByConversation.delete(conversationId)
    return true
  }

  async function deleteConversation (conversationId: string): Promise<void> {
    try {
      await removeConversation(conversationId)
    } catch (error) {
      window.alert(t('chatUi.conversationDeleteFailed', { detail: error instanceof Error ? error.message : String(error) }))
    }
  }

  async function deleteConversationFromStorage (id: string): Promise<boolean> {
    // Recheck the live panel when confirming. A room deletion clears the entire room.
    const conversation = conversations.value.find(item => item.id === id)
    if (!conversation || conversation.groupId || conversation.channelBindingId || isBotWorkspaceId(id)) return false
    if (currentConversationId.value === id && (selectedGroupId.value || selectedChannelBindingId.value)) return false
    if (streamingConvIds.has(id) || activeStreamSessionIds.has(id)) return false
    return removeConversation(id, 'storage')
  }

  const {
    answerLongTermGoalIntervention,
    readableBotConversationId,
    startingBotIds,
    botError,
    creationDraft,
    draftSidebarItems,
    confirmingCreation,
    applyLongTermGoalChangeSet,
    applyLongTermGoalCreation,
    archiveLongTermGoal,
    cancelLongTermGoalChangeSet,
    cancelLongTermGoalCreation,
    clearGoalAutoOpenRunId,
    compactLongTermGoalMemory,
    createConversationHistory,
    createLongTermGoal,
    deleteLongTermGoal,
    deleteLongTermGoalMemory,
    goalAutoOpenRunId,
    loadLongTermGoals,
    loadLongTermGoalSnapshot,
    memoryCompaction,
    mergeGoalTitleState,
    openLongTermGoal,
    pauseLongTermGoal,
    stopLongTermGoalStream,
    pendingCreationConfirm,
    resetLongTermGoalCreation,
    reviseBotCreation,
    setLongTermGoalStatus,
    resumeLongTermGoal,
    runLongTermGoalNow,
    saveLongTermGoalPatch,
    sendLongTermGoalMessage,
    startLongTermGoalCreation,
    streamingAdjust,
    streamingCreate,
    streamingReplan,
    streamingRun
  } = createLongTermGoalState({
    t,
    conversationsLoaded,
    conversationResults,
    streamingConversationIds: streamingConvIds,
    botReportRequest: sharedChatPanelState.botReportRequest,
    requestReport: (id, reportId) => { desktopChatOpenRequest.value = { kind: 'bot', id, reportId } },
    hasPendingInput: id => savedGoalSidebarItems.value.some(item => item.id === id && item.needsUserInput),
    longTermGoals,
    longTermGoalSnapshot,
    selectedLongTermGoalId,
    longTermGoalWorkspaceActive,
    activeProviderId,
    selectedModel,
    prepareGoalWorkspace: prepareLongTermGoalWorkspace,
    startNewConversation: newConversation
  })
  const longTermGoalSidebarItems = computed(() => [...draftSidebarItems.value, ...savedGoalSidebarItems.value])

  const visibleConversationId = computed(() => longTermGoalWorkspaceActive.value
    ? readableBotConversationId.value : currentConversationId.value)
  const readingLatest = () => !desktopChatOpenRequest.value && props.visible !== false && (longTermGoalWorkspaceActive.value
    ? bindings.isReadingBotLatest?.() === true
    : conversationDetailState.value !== 'loading' && conversationDetailState.value !== 'error' && bindings.isReadingLatest())
  const focused = useConversationReadState(conversationResults, visibleConversationId, readingLatest)
  // Restore both kinds of persisted chat results before establishing the
  // initial notification baseline. A late Bot list must not replay old alerts.
  const botListReady = ref(false)
  useDesktopChatActivity(() => conversationsLoaded.value && botListReady.value ? {
    agents: agentSidebarItems.value,
    groups: groupSidebarItems.value,
    goals: longTermGoalSidebarItems.value,
    conversations: conversationSidebarItems.value,
    companions: companionActivity.value,
    mentions: onlineGroupCatalog.mentionedGroupIds.value,
    teams: teamArchive.active.value
  } : null, () => {
    if (!focused.value || !readingLatest()) return null
    if (longTermGoalWorkspaceActive.value) {
      const id = selectedLongTermGoalId.value || creationDraft.value?.id
      return id ? { kind: 'bot', id } : null
    }
    const group = rawOnlineGroupId(selectedGroupId.value)
    if (group) return { kind: 'group', id: group }
    return currentConversationId.value ? { kind: 'conversation', id: currentConversationId.value } : null
  })

  const nextTeamTurn = ref<import('../../../../shared/subagents.js').TeamTurn>()
  watch([currentConversationId, selectedGroupId, selectedAgentId, selectedChannelBindingId], () => {
    nextTeamTurn.value = undefined
  }, { flush: 'sync' })
  const threadMemory = createThreadMemory({
    id: currentConversationId,
    navigation: navigationVersion,
    eligible: computed(() => {
      const id = currentConversationId.value
      return !!window.electronAPI?.conversationMemory && !selectedGroupId.value && !selectedChannelBindingId.value &&
        !longTermGoalWorkspaceActive.value && !isCompanionThread(id) && !isSideChatId(id) && !isBotWorkspaceId(id)
    }),
    streaming: isLoading,
    reserve: () => preserveNotificationDraft(true),
    request: (id, mode) => window.electronAPI!.conversationMemory(id, mode),
    review: id => window.electronAPI!.conversationMemoryReview(id)
  })
  const senderOptions: ChatMessageSenderOptions = {
    memoryChanging: () => threadMemory.changing,
    nextTeamTurn,
    t,
    isWorkspaceVisible: bindings.isWorkspaceVisible,
    getActivePageContext: () => props.activePageContext,
    getActiveTerminalContext: () => props.activeTerminalContext,
    getActiveCodeContext: () => buildActiveCodeViewContext(),
    messages,
    inputText,
    currentConversationId,
    targetProjectId,
    currentAuthMode,
    reasoningStrength,
    persistentReasoning,
    conversationTemperature,
    pendingImages,
    pendingFiles,
    computerUseEnabled,
    activeComputerUseConversationId,
    verifyComputerUse,
    isUploadingFiles,
    uploadFeedback,
    filePreview,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    activeProviderId,
    selectedModel,
    isLoading,
    shouldUseConversationProviderOverride,
    currentModelLabel,
    isDeletingConversation,
    streamingConversationIds: streamingConvIds,
    activeCleanups,
    activeStreamSessionIds,
    activeGroupSessionIds,
    backgroundStreamMessages,
    conversationResults,
    codingStatusByConversation,
    codingDiffByConversation,
    setConversationTarget,
    resolveAssistantSpeaker,
    saveConversation: (conversationId, chatMessages, options) => doSaveConversation(conversationId, chatMessages, options),
    resetTransientStreamState,
    clearPendingRequests
  }
  const { sendMessage, stopCurrentStream, retryLastUserMessage } = createChatMessageSender(senderOptions)
  provide(sideChatHostKey, {
    senderOptions: { ...senderOptions, currentModelLabel: directModelLabel },
    currentAssistantName: computed(() => currentAgentDefinition.value?.name || 'WorldBase AI'),
    currentAssistantIcon: computed(() => getAgentIcon(currentAgentDefinition.value)),
    verifyComputerUse,
    toggleSkill, selectAllSkills, clearSkills
  })

  // Workspace diagnostic tabs live outside this composable; expose the same
  // stop/retry path through shared state instead of duplicating stream logic.
  watch(
    currentConversationId,
    (conversationId, _, onCleanup) => {
      if (!conversationId) return
      const actions = {
        cancel: () => stopCurrentStream(conversationId),
        retry: () => retryLastUserMessage(conversationId)
      }
      const registry = sharedChatPanelState.codingRunActionsByConversation
      registry.set(conversationId, actions)
      onCleanup(() => {
        if (registry.get(conversationId)?.cancel === actions.cancel) registry.delete(conversationId)
      })
    },
    { immediate: true }
  )

  const {
    editingMessageId,
    cancelEditMessage,
    forkConversation,
    forkFromMessage,
    startEditMessage,
    submitEdit
  } = createChatMessageBranching({
    t,
    messages,
    currentConversationId,
    conversations,
    streamingConversationIds: streamingConvIds,
    navigationVersion,
    getPendingConversationSave,
    isDeletingConversation,
    loadConversation,
    loadConversations,
    sendMessage
  })

  watch(() => props.projectContext, (ctx) => {
    if (!ctx) return

    void startOptimizationConversation(ctx).finally(() => {
      bindings.onContextConsumed()
    })
  }, { immediate: true })

  let stopConversationEdits: (() => void) | undefined
  let stopConversationTasks: (() => void) | undefined
  let stopHistoryUpdates: (() => void) | undefined
  onMounted(async () => {
    sharedChatPanelState.deleteConversationFromStorage.value = deleteConversationFromStorage
    // Bind configuration updates before startup reads can complete out of order.
    ensureSharedChatPanelLifecycleBindings({
      activeProviderId,
      selectedModel,
      longTermGoals,
      longTermGoalSnapshot,
      selectedLongTermGoalId,
      streamingRun,
      applyProvidersConfig,
      handleAuthRequest,
      handleSudoPasswordRequest,
      handleAskUserRequest,
      handleAskUserCancellation,
      handleAuthResolution,
      loadSkills,
      loadAgentWorkspaceOptions,
      onRoomHistoryRemoved,
      loadLongTermGoals,
      loadLongTermGoalSnapshot,
      mergeGoalTitleState
    })
    // These startup snapshots are independent. Loading them in parallel avoids
    // making the renderer appear blank while each store waits for the previous
    // native read to finish.
    initialConversations = loadConversations()
    // Keep the active stream and draft in place. Only the next turn should
    // pick up a changed model, even if the chat is currently in the background.
    stopConversationEdits = window.electronAPI?.onConversationEdit?.(edit => {
      const { id, updates } = edit
      if (isCompanionThread(id)) return
      applyConversationEdit(edit)
      if (updates) {
        const background = backgroundStreamMessages.get(id)
        if (background) Object.assign(background, updates)
        if (id === currentConversationId.value) {
          if (updates.providerId && updates.selectedModel) selectConversationProvider(updates.providerId, updates.selectedModel)
          if (updates.reasoningStrength) reasoningStrength.value = updates.reasoningStrength
          if (typeof updates.temperature === 'number') conversationTemperature.value = updates.temperature
          if (typeof updates.persistentReasoning === 'boolean') conversationPersistentReasoning.value = updates.persistentReasoning
        }
      }
      void loadConversations()
    })
    stopConversationTasks = window.electronAPI?.onConversationTask?.(async task => {
      const { conversationId: id, taskId } = task
      const reject = () => window.electronAPI?.resolveConversationTask({ taskId, outcome: 'failed' })
      if (isCompanionThread(id)) return reject()
      try {
        const pending = getPendingConversationSave(id)
        if (pending) await pending
        const row = await window.electronAPI!.getConversation(id)
        if (disposed || !row || row.id !== id || row.groupId || row.channelBindingId || isSideChatId(id) ||
            isBotWorkspaceId(id) || streamingConvIds.has(id) || isDeletingConversation(id) || getPendingConversationSave(id)) return reject()
        const here = currentConversationId.value === id
        if (here && (conversationDetailState.value !== 'ready' || selectedGroupId.value || selectedChannelBindingId.value)) return reject()
        const version = { updatedAt: row.updatedAt, count: row.messages.length, lastId: row.messages.at(-1)?.id }
        if (!here) rememberTaskContext(row)
        const target = here ? messages.value : ref(ensureMessageIds(row.messages)).value
        await sendMessage({ id: taskId, text: task.message, content: task.message }, {
          handoff: { task, row, target, version, agentId: row.agentId || getDefaultAgentId(),
            reasoningStrength: row.reasoningStrength || DEFAULT_REASONING_STRENGTH }
        })
      } catch { reject() }
    })
    stopHistoryUpdates = window.electronAPI?.desktopNotifications?.onHistoryChanged(id => {
      void loadConversations()
      if (id === currentConversationId.value) void loadConversation(id, true)
    })
    await Promise.all([
      initialConversations,
      loadLongTermGoals().finally(() => { botListReady.value = true }),
      loadProviders(),
      loadSkills(),
      loadAgentWorkspaceOptions(),
      refreshOnlineGroupCatalog()
    ])
  })

  let disposed = false
  let togglingComputerUse = false
  const computerPermissionDialogOpen = ref(false)
  const backgroundComputerUseId = computed(() => activeComputerUseConversationId.value !== currentConversationId.value
    ? activeComputerUseConversationId.value : null)

  // A draft receiving its first id is not navigation. Other conversations must opt in separately.
  watch(navigationVersion, () => {
    computerUseEnabled.value = !!activeComputerUseConversationId.value && !backgroundComputerUseId.value
    computerPermissionDialogOpen.value = false
  })
  watch(() => props.visible, () => { computerPermissionDialogOpen.value = false })
  watch(computerUsePermissions.granted, granted => {
    if (granted) return
    computerUseEnabled.value = false
    if (activeComputerUseConversationId.value) void stopCurrentStream(activeComputerUseConversationId.value)
  }, { flush: 'sync' })

  onUnmounted(() => {
    disposed = true
    stopHistoryUpdates?.()
    stopConversationTasks?.()
    stopConversationEdits?.()
    if (sharedChatPanelState.deleteConversationFromStorage.value === deleteConversationFromStorage) {
      sharedChatPanelState.deleteConversationFromStorage.value = null
    }
  })

  async function verifyComputerUse (dialog = computerPermissionDialogOpen): Promise<boolean> {
    const version = navigationVersion.value
    const conversation = currentConversationId.value
    const stillHere = () => !disposed && version === navigationVersion.value &&
      conversation === currentConversationId.value && props.visible !== false
    const cached = await computerUsePermissions.initialize()
    if (!stillHere() || backgroundComputerUseId.value) return false
    // Recheck an existing grant before enabling and before sending an opted-in turn.
    const status = cached?.granted && cached.platform === 'darwin'
      ? await computerUsePermissions.refresh()
      : cached
    if (!stillHere() || backgroundComputerUseId.value) return false
    if (status?.granted) return true
    dialog.value = true
    return false
  }

  async function toggleComputerUse (): Promise<void> {
    if (computerUseEnabled.value) {
      computerUseEnabled.value = false
      const running = activeComputerUseConversationId.value
      if (running && running === currentConversationId.value) await stopCurrentStream(running)
      return
    }
    if (togglingComputerUse || computerPermissionDialogOpen.value || backgroundComputerUseId.value) return
    togglingComputerUse = true
    try {
      if (await verifyComputerUse()) computerUseEnabled.value = true
    } finally {
      togglingComputerUse = false
    }
  }

  return {
    teamArchive,
    nextTeamTurn,
    activeStreamSessionId,
    activeGroupSessionId,
    activeProviderId,
    activeSkillIds,
    activeTodoItems,
    agentSelectorValue,
    showCurrentContextLabel,
    agentSidebarItems,
    availableAgents,
    availableChannelBindings,
    availableSkills,
    conversationsLoaded,
    conversationSidebarItems: computed(() => withDesktopResults(conversationSidebarItems.value, 'conversation')),
    regularConversations,
    conversationDetailError,
    conversationDetailState,
    createLongTermGoal,
    currentAuthMode,
    currentAssistantIcon,
    currentAssistantName,
    currentContextDetail,
    currentContextLabel,
    currentCodingDiff,
    currentCodingStatus,
    currentConversationId,
    currentLongTermGoal,
    currentPendingAuthCount,
    currentPendingAuthRequest,
    currentPendingSudoPasswordCount,
    currentSudoPasswordRequest,
    deleteConversation,
    deleteLongTermGoal,
    cancelEditMessage,
    editUserMessage: submitEdit,
    editingMessageId,
    filePreview,
    forkConversation,
    forkFromMessage,
    groupMentionHints,
    roomLocalWorkers: computed(() => currentGroupDefinition.value?.online ? [] : currentGroupDefinition.value?.localWorkers),
    currentGroupDefinition,
    groupSidebarItems,
    longTermGoalSidebarItems: computed(() => withDesktopResults(longTermGoalSidebarItems.value, 'bot')),
    longTermGoalSnapshot,
    streamingAdjust,
    streamingCreate,
    creationDraft,
    streamingRun,
    streamingReplan,
    memoryCompaction,
    createConversationHistory,
    goalAutoOpenRunId,
    handleAgentSelectionChange,
    handleAuthModeChange,
    handleChannelBindingSelectionChange,
    handleModelSelectionChange,
    handleProviderSelectionChange,
    handleProviderModelSelectionChange,
    handleReasoningStrengthChange,
    handleTemperatureChange,
    inputText,
    insertDocumentTag,
    isGroupConversation,
    threadMemory,
    isLoading,
    isUploadingFiles,
    loadConversation,
    loadConversations,
    loadLongTermGoals,
    preserveNotificationDraft,
    longTermGoalWorkspaceActive,
    openLongTermGoal,
    messages,
    navigationVersion,
    newConversation,
    nonDefaultAgents,
    openAgentWorkspaceConversation,
    openGroupWorkspaceConversation,
    pauseLongTermGoal,
    stopLongTermGoalStream,
    pendingFiles,
    pendingImages,
    computerUseEnabled,
    computerUsePermissionGranted,
    computerPermissionDialogOpen,
    computerUsePendingGrant: computed(() => !!computerUsePermissions.status.value?.inactive?.length),
    activeComputerUseConversationId,
    backgroundComputerUseId,
    providers,
    providersConfig,
    providerDefaultTemperature,
    activeModelReasoning,
    conversationTemperature,
    reasoningStrength,
    renameConversation,
    removeFile,
    removeImage,
    resumeLongTermGoal,
    runLongTermGoalNow,
    clearGoalAutoOpenRunId,
    archiveLongTermGoal,
    saveLongTermGoalPatch,
    respondToAuthRequest,
    respondToSudoPasswordRequest,
    respondToAskUserRequest,
    currentAskUserRequests,
    selectedChannelBindingId,
    selectedGroupId,
    selectedModel,
    selectAllSkills,
    sendMessage,
    sendLongTermGoalMessage,
    startLongTermGoalCreation,
    compactLongTermGoalMemory,
    deleteLongTermGoalMemory,
    applyLongTermGoalChangeSet,
    cancelLongTermGoalChangeSet,
    applyLongTermGoalCreation,
    cancelLongTermGoalCreation,
    resetLongTermGoalCreation,
    reviseBotCreation,
    setLongTermGoalStatus,
    pendingCreationConfirm,
    answerLongTermGoalIntervention,
    startingBotIds,
    botError,
    confirmingCreation,
    shouldUseConversationProviderOverride,
    showSkillPicker,
    startEditUserMessage: startEditMessage,
    stopCurrentStream,
    retryLastUserMessage,
    toggleComputerUse,
    toggleSkill,
    clearSkills,
    updateFolderWorkspaceState,
    updateWorkspaceTabState,
    uploadFeedback,
    addAttachments,
    addSelectionQuoteToInput,
    upsertAnnotationTurns,
    removeMessageAnnotation,
    getConversationProject,
    assignConversationProject,
    startProjectConversation,
    startBlankConversation,
    targetProjectId,
    startOptimizationConversation,
    startPluginAuthoringConversation,
    backgroundStreamMessages,
    updateBackgroundConversationWorkspace,
    ...onlineGroupChat,
    onlineGroupSending: onlineGroupChat.sending,
    onlineGroupBusy: onlineGroupChat.busy,
    pendingOnlineGroupApprovals: onlineGroupChat.pendingApprovals,
    decideOnlineGroupDelegation: onlineGroupChat.decideDelegation,
    deleteOnlineGroup: onlineGroupChat.deleteGroup,
    leaveOnlineGroup: onlineGroupChat.leaveGroup,
    addOnlineGroupAgent: onlineGroupChat.addAgent,
    removeOnlineGroupAgent: onlineGroupChat.removeAgent,
    refreshOnlineGroupCatalog
  }
}
