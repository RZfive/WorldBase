import { ref, type ComputedRef, type Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import { isSideChatId, normalizeChatAuthMode } from '../../../../shared/conversation-metadata.js'
import { generateId } from './message-blocks'
import { ensureMessageIds } from './message-branching'
import { rawOnlineGroupId } from './online-group-catalog'
import { getPinnedAgentConversation, getPinnedGroupConversation } from './provider-utils'
import { DEFAULT_REASONING_STRENGTH } from './shared-state'
import { clearConversationSteering } from './steering-queue'
import { releaseDraftQuotes } from './message-sender'
import { addPluginTask, NEW_PLUGIN_ID } from './plugin-task-state'
import {
  activateWorkspaceTab,
  applyFolderWorkspaceState,
  applyWorkspaceState,
  buildCurrentDocumentWorkspaceState,
  buildCurrentFolderWorkspaceState,
  buildCurrentWorkspaceState,
  discardSideChatTabs,
  ensureWorkspaceTab,
  isConversationOnlyTab,
  isWorkspaceTabDirty,
  parkedWorkspaceEditors,
  parkSideChatTabs,
  parkWorkspaceEditors,
  releaseDocumentTab,
  removeWorkspaceTab,
  resetWorkspaceState,
  restoreSideChatTabs,
  restoreWorkspaceEditor,
  unlinkWorkspaceEditors,
  workspaceStore
} from '../../workspace/workspace-store'
import type {
  AgentDefinition,
  AgentGroupDefinition,
  AIExecutionAuthMode,
  BackgroundStreamState,
  ChatMessage,
  ConversationSummary,
  PendingAttachment,
  PendingImage,
  ReasoningStrength
} from './types'
import type { SaveConversationOptions } from './conversation-storage'

const RECENT_LOCAL_ROOM_LIMIT = 3
const PARKED_VIEW_LIMIT = 12

interface ParkedConversationView {
  visible: boolean
  input: string
  images: PendingImage[]
  files: PendingAttachment[]
  workspace?: ConversationWorkspaceState
  sideChats?: ReturnType<typeof parkSideChatTabs>
}

interface ChatConversationNavigationOptions {
  t: ComposerTranslation
  messages: Ref<ChatMessage[]>
  inputText: Ref<string>
  conversations: Ref<ConversationSummary[]>
  currentConversationId: Ref<string | null>
  targetProjectId: Ref<string | null>
  currentAuthMode: Ref<AIExecutionAuthMode>
  reasoningStrength: Ref<ReasoningStrength>
  conversationPersistentReasoning: Ref<boolean | null>
  conversationTemperature: Ref<number | null>
  selectedLongTermGoalId: Ref<string | null>
  /** Optional: cleared whenever navigation leaves the goal workspace. */
  longTermGoalWorkspaceActive?: Ref<boolean>
  selectedAgentId: Ref<string>
  selectedGroupId: Ref<string>
  selectedChannelBindingId: Ref<string>
  pendingImages: Ref<PendingImage[]>
  pendingFiles: Ref<PendingAttachment[]>
  uploadFeedback: Ref<string>
  activeProviderId: Ref<string>
  selectedModel: Ref<string>
  streamingConversationIds: Set<string>
  backgroundStreamMessages: Map<string, BackgroundStreamState>
  conversationTargets: Map<string, string | null>
  agentsById: ComputedRef<Map<string, AgentDefinition>>
  groupsById: ComputedRef<Map<string, AgentGroupDefinition>>
  shouldUseConversationProviderOverride: ComputedRef<boolean>
  getDefaultAgentId: () => string
  clearConversationUnread: (conversationId: string | null | undefined) => void
  syncProviderSelectionForAgent: (agentId: string) => void
  selectConversationProvider: (preferredProviderId?: string | null, preferredModelId?: string | null) => void
  rememberConversationContext: (conversationId: string) => void
  getPendingConversationSave: (conversationId: string) => Promise<void> | undefined
  loadConversations: () => Promise<void>
  restoreMissingSummary: (conversation: ConversationData) => void
  saveConversation: (conversationId: string, messages: ChatMessage[], options?: SaveConversationOptions) => Promise<void>
  deleteSavedConversation: (conversationId: string, source?: 'storage') => Promise<boolean>
  setConversationTarget: (conversationId: string, projectId: string | null | undefined) => void
  setConversationProject: (conversationId: string, projectId: string | null | undefined) => void
  resetTransientStreamState: () => void
}

export function createChatConversationNavigation (options: ChatConversationNavigationOptions) {
  const {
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
    streamingConversationIds,
    backgroundStreamMessages,
    conversationTargets,
    agentsById,
    groupsById,
    shouldUseConversationProviderOverride,
    getDefaultAgentId,
    clearConversationUnread,
    syncProviderSelectionForAgent,
    selectConversationProvider,
    rememberConversationContext,
    getPendingConversationSave,
    loadConversations,
    restoreMissingSummary,
    saveConversation,
    deleteSavedConversation,
    setConversationTarget,
    setConversationProject,
    resetTransientStreamState
  } = options

  const navigationVersion = ref(0)
  // UI state stays in this window. Tab changes may not have been saved yet,
  // and switching views must not trigger a full conversation write.
  const parkedViews = new Map<string, ParkedConversationView>()
  function discardParkedView (id: string): void {
    const view = parkedViews.get(id)
    if (!view) return
    parkedViews.delete(id)
    discardSideChatTabs(view.sideChats)
    releaseDraftQuotes(view.input)
  }
  function rememberParkedView (conversationId: string, view: ParkedConversationView, destination: string | null): void {
    parkedViews.delete(conversationId)
    parkedViews.set(conversationId, view)
    while (parkedViews.size > PARKED_VIEW_LIMIT) {
      // Evicting a live side chat would abort the user's running task.
      const oldestId = [...parkedViews.keys()].find(id => id !== destination &&
        !parkedViews.get(id)?.sideChats?.tabs.some(({ tab }) => streamingConversationIds.has(tab.id)))
      if (oldestId === undefined) break
      discardParkedView(oldestId)
    }
  }
  // Keep references to a few settled rooms, never copies of their attachments.
  // Running rooms have their own live backgroundStreamMessages.
  const recentRooms = new Map<string, { groupId: string; updatedAt: string; messages: ChatMessage[] }>()
  let loadedWithWorkspace = false
  const conversationDetailState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const conversationDetailError = ref<string | null>(null)

  function resetConversationMessages (): void {
    messages.value = []
    inputText.value = ''
    resetTransientStreamState()
    pendingImages.value = []
    pendingFiles.value = []
    uploadFeedback.value = ''
  }

  function beginNavigation (conversationId: string | null, goal = false): number {
    stashCurrentConversationForNavigation(conversationId)
    loadedWithWorkspace = false
    navigationVersion.value++
    if (!goal) selectedLongTermGoalId.value = null
    if (longTermGoalWorkspaceActive) longTermGoalWorkspaceActive.value = goal
    currentConversationId.value = conversationId
    conversationDetailState.value = 'idle'
    conversationDetailError.value = null
    resetConversationMessages()
    selectedAgentId.value = ''
    selectedGroupId.value = ''
    selectedChannelBindingId.value = ''
    targetProjectId.value = null
    currentAuthMode.value = 'strict'
    reasoningStrength.value = DEFAULT_REASONING_STRENGTH
    conversationPersistentReasoning.value = null
    conversationTemperature.value = null
    resetWorkspaceState()
    return navigationVersion.value
  }

  function resolveConversationAgentSelection (value: {
    agentId?: string | null
    groupId?: string | null
    channelBindingId?: string | null
  }): string {
    if (value.groupId || value.channelBindingId) return value.agentId || ''
    return value.agentId || getDefaultAgentId()
  }

  function stashCurrentConversationForNavigation (destination: string | null): void {
    const conversationId = currentConversationId.value
    parkWorkspaceEditors(conversationId)
    if (!conversationId) {
      // A draft without a main conversation id has no view we can return to.
      discardSideChatTabs(parkSideChatTabs())
      releaseDraftQuotes(inputText.value)
      return
    }
    if (conversationDetailState.value === 'loading' || conversationDetailState.value === 'error') return

    const streaming = streamingConversationIds.has(conversationId)
    const groupId = selectedGroupId.value
    if (!streaming && conversationDetailState.value === 'ready' && groupId && !rawOnlineGroupId(groupId)) {
      const summary = conversations.value.find(item => item.id === conversationId)
      if (summary?.groupId === groupId) {
        recentRooms.set(conversationId, { groupId, updatedAt: summary.updatedAt, messages: messages.value })
        if (recentRooms.size > RECENT_LOCAL_ROOM_LIMIT) {
          const oldest = recentRooms.keys().next().value
          if (oldest) recentRooms.delete(oldest)
        }
      }
    }
    const workspace = buildCurrentWorkspaceState()
    const sideChats = parkSideChatTabs()
    if (sideChats || workspaceStore.visible.value || inputText.value || pendingImages.value.length || pendingFiles.value.length ||
      (!streaming && (workspace || loadedWithWorkspace))) {
      rememberParkedView(conversationId, {
        visible: workspaceStore.visible.value,
        input: inputText.value,
        images: pendingImages.value,
        files: pendingFiles.value,
        sideChats,
        // A running stream can still change its own tabs in the background.
        // Keep an explicitly emptied strip distinct from a first visit.
        workspace: streaming ? undefined : workspace ?? { tabs: [], width: workspaceStore.width.value }
      }, destination)
    }
    if (!streaming) return

    backgroundStreamMessages.set(conversationId, {
      messages: messages.value,
      assistantIdx: messages.value.length - 1,
      targetProjectId: targetProjectId.value,
      authMode: normalizeChatAuthMode(currentAuthMode.value, !!groupId, !selectedChannelBindingId.value),
      providerId: shouldUseConversationProviderOverride.value ? (activeProviderId.value || null) : null,
      selectedModel: shouldUseConversationProviderOverride.value ? (selectedModel.value || null) : null,
      reasoningStrength: reasoningStrength.value,
      persistentReasoning: conversationPersistentReasoning.value,
      temperature: conversationTemperature.value,
      agentId: selectedAgentId.value || null,
      groupId: selectedGroupId.value || null,
      channelBindingId: selectedChannelBindingId.value || null,
      documentWorkspace: buildCurrentDocumentWorkspaceState(),
      folderWorkspace: buildCurrentFolderWorkspaceState(),
      workspace
    })
    // The running stream owns persistence. Navigation only keeps references;
    // serializing a multi-MB history here used to freeze every chat switch.
    rememberConversationContext(conversationId)
  }

  async function createWorkspaceConversation (context: {
    agentId?: string
    groupId?: string
    channelBindingId?: string
    title: string
  }): Promise<void> {
    const conversationId = generateId()
    const version = beginNavigation(conversationId)
    selectedAgentId.value = context.agentId || ''
    selectedGroupId.value = context.groupId || ''
    selectedChannelBindingId.value = context.channelBindingId || ''

    await saveConversation(conversationId, [], {
      titleOverride: context.title,
      targetProjectId: null,
      allowEmpty: true
    })
    if (version === navigationVersion.value) conversationDetailState.value = 'ready'
  }

  async function openAgentWorkspaceConversation (agentId: string): Promise<void> {
    const existingConversation = getPinnedAgentConversation(conversations.value, agentId)
    if (existingConversation) {
      await loadConversation(existingConversation.id)
      return
    }

    const agent = agentsById.value.get(agentId)
    if (!agent) return

    await createWorkspaceConversation({ agentId: agent.id, title: agent.name })
  }

  async function openGroupWorkspaceConversation (groupId: string): Promise<void> {
    const existingConversation = getPinnedGroupConversation(conversations.value, groupId)
    if (existingConversation) {
      await loadConversation(existingConversation.id)
      return
    }

    const group = groupsById.value.get(groupId)
    if (!group) return

    await createWorkspaceConversation({ groupId: group.id, title: group.name })
  }

  async function startOptimizationConversation (context: Record<string, unknown>): Promise<void> {
    const projectId = typeof context.id === 'string' ? context.id : null
    const name = String(context.name || context.id || t('chatUi.unknownProject'))
    const projectRef = projectId ? `[[project:${projectId}|${name}]]` : ''
    const conversationId = generateId()
    const version = beginNavigation(conversationId)
    targetProjectId.value = projectId
    selectedAgentId.value = getDefaultAgentId()
    syncProviderSelectionForAgent(selectedAgentId.value)
    inputText.value = `${projectRef}${projectRef ? '\n' : ''}${t('chatUi.optimizationInitialPrompt')}`
    setConversationTarget(conversationId, projectId)
    setConversationProject(conversationId, projectId)

    await saveConversation(conversationId, [], {
      titleOverride: t('chatUi.optimizationConversationTitle', { name }),
      targetProjectId: projectId,
      projectId
    })
    if (version === navigationVersion.value) conversationDetailState.value = 'ready'
  }

  async function startPluginAuthoringConversation (request: { id: string | null; name: string | null }): Promise<void> {
    const pluginId = request.id?.trim() || NEW_PLUGIN_ID
    const isUpdate = Boolean(request.id?.trim())
    const name = request.name?.trim() || (isUpdate ? pluginId : t('chatUi.pluginAuthoringCreateLabel'))
    const titleOverride = isUpdate
      ? t('chatUi.pluginAuthoringUpdateTitle', { name })
      : t('chatUi.pluginAuthoringCreateTitle')
    const prompt = isUpdate
      ? t('chatUi.pluginAuthoringUpdatePrompt')
      : t('chatUi.pluginAuthoringCreatePrompt')
    const conversationId = generateId()
    const version = beginNavigation(conversationId)
    const tag = addPluginTask({ id: pluginId, name })
    targetProjectId.value = null
    selectedAgentId.value = getDefaultAgentId()
    syncProviderSelectionForAgent(selectedAgentId.value)
    inputText.value = `${tag}\n${prompt}`
    setConversationTarget(conversationId, null)
    setConversationProject(conversationId, null)

    await saveConversation(conversationId, [], {
      titleOverride,
      targetProjectId: null,
      projectId: null,
      allowEmpty: true
    })
    if (version === navigationVersion.value) conversationDetailState.value = 'ready'
  }

  /**
   * New conversation pre-assigned to a project. `options.rootPath` (registered
   * folder project or workspace group "＋") additionally attaches the folder
   * workspace, which is what grants the AI read/write access to the directory.
   */
  async function startProjectConversation (
    projectId: string | null,
    projectName?: string,
    options?: { rootPath?: string | null }
  ): Promise<void> {
    const conversationId = generateId()
    const version = beginNavigation(conversationId)
    selectedAgentId.value = getDefaultAgentId()
    syncProviderSelectionForAgent(selectedAgentId.value)
    const rootPath = options?.rootPath?.trim()
    if (!rootPath && projectId && projectName) inputText.value = `[[project:${projectId}|${projectName}]] `
    if (projectId) setConversationProject(conversationId, projectId)
    if (rootPath) {
      // Match restored conversations. Opening the panel should show the
      // selected folders immediately without prompting for a directory again.
      ensureWorkspaceTab('folder')
      applyFolderWorkspaceState({
        rootPath,
        rootName: projectName || rootPath.split(/[\\/]/).filter(Boolean).pop() || rootPath
      })
    }
    await saveConversation(conversationId, [], { projectId, allowEmpty: true })
    if (version === navigationVersion.value) conversationDetailState.value = 'ready'
  }

  /**
   * Fresh conversation with a persisted catalog row (so sidebar features can
   * attach it to folders/projects immediately); resolves with its id.
   */
  async function startBlankConversation (onCreated?: (conversationId: string) => void): Promise<string> {
    const conversationId = generateId()
    const version = beginNavigation(conversationId)
    selectedAgentId.value = getDefaultAgentId()
    syncProviderSelectionForAgent(selectedAgentId.value)

    const saved = saveConversation(conversationId, [], { allowEmpty: true })
    onCreated?.(conversationId)
    await saved
    if (version === navigationVersion.value) conversationDetailState.value = 'ready'
    return conversationId
  }

  function newConversation (): void {
    beginNavigation(null)
    selectedAgentId.value = getDefaultAgentId()
    syncProviderSelectionForAgent(selectedAgentId.value)
  }

  // A blank composer has no sidebar destination to return to yet. Create its
  // empty history entry before switching, keeping unsent text and files local.
  async function preserveNotificationDraft (reserveEmpty = false): Promise<boolean> {
    if (longTermGoalWorkspaceActive?.value) return true
    if (currentConversationId.value) {
      await getPendingConversationSave(currentConversationId.value)
      return true
    }
    if (!reserveEmpty && !inputText.value && !pendingImages.value.length && !pendingFiles.value.length) return true
    const id = generateId()
    const version = navigationVersion.value
    currentConversationId.value = id
    try {
      await saveConversation(id, [], { allowEmpty: true, refreshSidebar: false })
      await loadConversations()
      if (navigationVersion.value !== version || currentConversationId.value !== id) return false
      if (!conversations.value.some(item => item.id === id)) throw new Error(t('chatUi.conversationLoadFailed'))
      return true
    } catch (error) {
      if (version === navigationVersion.value && currentConversationId.value === id && !messages.value.length) {
        currentConversationId.value = null
      }
      throw error
    }
  }

  function takeRoomHistory (conversationId: string) {
    const summary = conversations.value.find(item => item.id === conversationId)
    const cached = recentRooms.get(conversationId)
    recentRooms.delete(conversationId)
    if (!summary?.groupId) return
    // Online timelines come from the LAN snapshot. Only the conversation
    // settings and draft belong to this window's local record.
    if (rawOnlineGroupId(summary.groupId)) return { ...summary, messages: [] }
    if (cached?.groupId === summary.groupId && cached.updatedAt === summary.updatedAt) {
      return { ...summary, messages: cached.messages }
    }
    // Show the selected room's header and members even on a cold read.
    selectedGroupId.value = summary.groupId
  }

  async function loadConversation (conversationId: string, refresh = false): Promise<void> {
    if (!window.electronAPI) return
    if (currentConversationId.value === conversationId && conversationDetailState.value !== 'error' &&
      (!refresh || streamingConversationIds.has(conversationId))) return

    // "Return to chat" for a background computer-use request can target
    // a temporary tab. Only the owning main conversation exists on disk.
    if (isSideChatId(conversationId)) {
      for (const [ownerId, view] of parkedViews) {
        if (!view.sideChats?.tabs.some(({ tab }) => tab.id === conversationId)) continue
        await loadConversation(ownerId)
        break
      }
      if (workspaceStore.tabs.value.some(tab => tab.id === conversationId)) {
        activateWorkspaceTab(conversationId)
        workspaceStore.visible.value = true
      }
      return
    }

    // Detach the previous room, project and workspace before the history IPC.
    // A slow or failed read must never pair the new id with the old context.
    const version = beginNavigation(conversationId)
    const parked = parkedViews.get(conversationId)

    const backgroundState = backgroundStreamMessages.get(conversationId)
    try {
      const room = backgroundState ? undefined : takeRoomHistory(conversationId)
      if (!backgroundState && !room) {
        conversationDetailState.value = 'loading'
        // A finished reply can still be queued behind its last checkpoint.
        // Reading the earlier snapshot would mark an unseen result as read.
        const pendingSave = getPendingConversationSave(conversationId)
        if (pendingSave) {
          await pendingSave
          if (version !== navigationVersion.value || currentConversationId.value !== conversationId) return
        }
      }
      const detail = backgroundState || room ? undefined : await window.electronAPI.getConversation(conversationId)
      const conversation = backgroundState ?? room ?? detail
      if (version !== navigationVersion.value || currentConversationId.value !== conversationId) return
      if (!conversation) throw new Error(t('chatUi.conversationLoadFailed'))
      if (detail) restoreMissingSummary(detail)

      messages.value = room ? room.messages : ensureMessageIds(conversation.messages)
      inputText.value = parked?.input ?? ''
      pendingImages.value = parked?.images ?? []
      pendingFiles.value = parked?.files ?? []
      targetProjectId.value = conversation.targetProjectId || null
      currentAuthMode.value = normalizeChatAuthMode(conversation.authMode, !!conversation.groupId, !conversation.channelBindingId)
      reasoningStrength.value = conversation.reasoningStrength || DEFAULT_REASONING_STRENGTH
      conversationPersistentReasoning.value = conversation.persistentReasoning ?? null
      conversationTemperature.value = typeof conversation.temperature === 'number' ? conversation.temperature : null
      selectedAgentId.value = resolveConversationAgentSelection(conversation)
      selectedGroupId.value = conversation.groupId || ''
      selectedChannelBindingId.value = conversation.channelBindingId || ''
      loadedWithWorkspace = Boolean(parked?.workspace || conversation.workspace || conversation.folderWorkspace ||
        ('documentWorkspace' in conversation && conversation.documentWorkspace))
      if (parked?.workspace) applyWorkspaceState(parked.workspace)
      else applyWorkspaceState(conversation.workspace, conversation)
      for (const tab of parkedWorkspaceEditors(conversationId)) restoreWorkspaceEditor(tab)
      restoreSideChatTabs(parked?.sideChats)
      workspaceStore.visible.value = Boolean(parked?.visible)
      setConversationTarget(conversationId, targetProjectId.value)
      selectConversationProvider(conversation.providerId || null, conversation.selectedModel || null)
      parkedViews.delete(conversationId)
      if (backgroundState) backgroundStreamMessages.delete(conversationId)
      conversationDetailState.value = 'ready'
    } catch (error) {
      if (version !== navigationVersion.value || currentConversationId.value !== conversationId) return
      selectedGroupId.value = ''
      conversationDetailState.value = 'error'
      conversationDetailError.value = error instanceof Error ? error.message : t('chatUi.conversationLoadFailed')
    }
  }

  function prepareLongTermGoalWorkspace (): void {
    beginNavigation(null, true)
  }

  function resetCurrentRoomMessages (): void {
    navigationVersion.value++
    resetConversationMessages()
    for (const tab of workspaceStore.tabs.value) {
      if (isConversationOnlyTab(tab.kind)) removeWorkspaceTab(tab.id)
    }
    conversationDetailState.value = 'ready'
    conversationDetailError.value = null
  }

  async function onRoomHistoryRemoved (groupId: string, deleted: boolean): Promise<void> {
    const ids = new Set(conversations.value.filter(conversation => conversation.groupId === groupId).map(conversation => conversation.id))
    for (const [id, room] of recentRooms) {
      if (room.groupId === groupId) ids.add(id)
    }
    const activeConversationId = currentConversationId.value
    if (selectedGroupId.value === groupId || (activeConversationId && ids.has(activeConversationId))) {
      if (activeConversationId) ids.add(activeConversationId)
      if (deleted) newConversation()
      else resetCurrentRoomMessages()
    }
    for (const id of ids) {
      clearConversationSteering(id)
      recentRooms.delete(id)
      discardParkedView(id)
      backgroundStreamMessages.delete(id)
      clearConversationUnread(id)
      if (deleted) {
        conversationTargets.delete(id)
        setConversationProject(id, null)
        unlinkWorkspaceEditors(id)
      }
    }
    await loadConversations()
  }

  async function deleteConversation (conversationId: string, source?: 'storage'): Promise<boolean> {
    if (streamingConversationIds.has(conversationId)) throw new Error(t('chatUi.stopBeforeDeletingConversation'))
    const isRoom = Boolean(conversations.value.find(conversation => conversation.id === conversationId)?.groupId ||
      (currentConversationId.value === conversationId && selectedGroupId.value))
    // Deleting a room's history leaves its document workspace intact.
    const editors = isRoom ? [] : currentConversationId.value === conversationId
      ? workspaceStore.tabs.value.filter(tab => tab.kind === 'document' && isWorkspaceTabDirty(tab.id))
      : parkedWorkspaceEditors(conversationId)
    if (editors.length && !window.confirm(t('chatUi.sidebarWorkDiscard', {
      names: editors.map(tab => tab.title || tab.state?.fileName || tab.state?.filePath || tab.id).join('\n')
    }))) return false
    if (!await deleteSavedConversation(conversationId, source)) return false
    for (const tab of editors) releaseDocumentTab(tab.id)
    clearConversationSteering(conversationId)
    recentRooms.delete(conversationId)
    if (!isRoom) conversationTargets.delete(conversationId)
    backgroundStreamMessages.delete(conversationId)
    clearConversationUnread(conversationId)
    if (currentConversationId.value === conversationId) {
      if (isRoom) resetCurrentRoomMessages()
      else newConversation()
    }
    if (!isRoom) unlinkWorkspaceEditors(conversationId)
    discardParkedView(conversationId)
    await loadConversations()
    return true
  }

  function updateFolderWorkspaceState (state: ConversationFolderWorkspaceState | null, pickedFolder = false): void {
    applyFolderWorkspaceState(state)
    if (!currentConversationId.value) return
    void saveConversation(currentConversationId.value, messages.value, {
      targetProjectId: targetProjectId.value,
      pickedFolder,
      allowEmpty: true
    })
  }

  /** Persists generic (non folder/document) tab state written onto the tab instance. */
  function updateWorkspaceTabState (): void {
    if (!currentConversationId.value) return
    void saveConversation(currentConversationId.value, messages.value, {
      targetProjectId: targetProjectId.value,
      allowEmpty: true
    })
  }

  return {
    conversationDetailError,
    conversationDetailState,
    deleteConversation,
    loadConversation,
    navigationVersion,
    newConversation,
    onRoomHistoryRemoved,
    preserveNotificationDraft,
    startBlankConversation,
    openAgentWorkspaceConversation,
    openGroupWorkspaceConversation,
    prepareLongTermGoalWorkspace,
    startOptimizationConversation,
    startPluginAuthoringConversation,
    startProjectConversation,
    updateFolderWorkspaceState,
    updateWorkspaceTabState
  }
}
