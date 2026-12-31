import type { ComputedRef, Ref } from 'vue'
import { normalizeChatAuthMode, type ConversationMetadataPatch } from '../../../../shared/conversation-metadata.js'
import type { ComposerTranslation } from 'vue-i18n'
import { getConversationTitleText } from './message-runtime'
import { chatSnapshot } from './chat-snapshot'
import {
  buildCurrentDocumentWorkspaceState,
  buildCurrentFolderWorkspaceState,
  buildCurrentWorkspaceState
} from '../../workspace/workspace-store'
import type {
  AIExecutionAuthMode,
  ChatMessage,
  ConversationSummary,
  ReasoningStrength
} from './types'

export interface SaveConversationOptions {
  version?: import('../../../../shared/conversation-task.js').ConversationVersion
  titleOverride?: string
  targetProjectId?: string | null
  projectId?: string | null
  /** Only the folder picker moves an existing directory group. */
  pickedFolder?: boolean
  allowEmpty?: boolean
  /** Persist without replacing/reordering the live sidebar row. */
  refreshSidebar?: boolean
}

interface ChatConversationStorageOptions {
  t: ComposerTranslation
  formatAttachmentConversationTitle: (attachmentNames: string[]) => string
  conversations: Ref<ConversationSummary[]>
  conversationsLoaded: Ref<boolean>
  currentConversationId: Ref<string | null>
  currentAuthMode: Ref<AIExecutionAuthMode>
  activeProviderId: Ref<string>
  selectedModel: Ref<string>
  reasoningStrength: Ref<ReasoningStrength>
  conversationPersistentReasoning: Ref<boolean | null>
  conversationTemperature: Ref<number | null>
  selectedAgentId: Ref<string>
  selectedGroupId: Ref<string>
  selectedChannelBindingId: Ref<string>
  shouldUseConversationProviderOverride: ComputedRef<boolean>
  conversationTargets: Map<string, string | null>
  streamingConversationIds: Set<string>
  getPinnedContextTitle: () => string | null
}

export function createChatConversationStorage (options: ChatConversationStorageOptions) {
  const {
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
    getPinnedContextTitle
  } = options

  function currentMetadata (): ConversationMetadataPatch {
    return {
      authMode: normalizeChatAuthMode(currentAuthMode.value, !!selectedGroupId.value, !selectedChannelBindingId.value),
      providerId: shouldUseConversationProviderOverride.value ? (activeProviderId.value || null) : null,
      selectedModel: shouldUseConversationProviderOverride.value ? (selectedModel.value || null) : null,
      reasoningStrength: reasoningStrength.value,
      persistentReasoning: conversationPersistentReasoning.value,
      temperature: conversationTemperature.value,
      targetProjectId: currentConversationId.value ? getConversationTarget(currentConversationId.value) : null,
      agentId: selectedAgentId.value || null,
      groupId: selectedGroupId.value || null,
      channelBindingId: selectedChannelBindingId.value || null
    }
  }

  function captureContext () {
    return {
      ...currentMetadata(),
      documentWorkspace: buildCurrentDocumentWorkspaceState(),
      folderWorkspace: buildCurrentFolderWorkspaceState(),
      workspace: buildCurrentWorkspaceState(),
      pinnedTitle: getPinnedContextTitle()
    }
  }
  const backgroundContexts = new Map<string, ReturnType<typeof captureContext>>()
  const conversationProjects = new Map<string, string>()
  // A stream writes the same conversation twice: once after the user turn is
  // accepted and once after the assistant turn finishes. Keep those writes in
  // order so a slow first save cannot overwrite the completed conversation.
  const saveQueues = new Map<string, Promise<void>>()
  const queuedCheckpoints = new Map<string, { messages: ChatMessage[]; options: SaveConversationOptions }>()
  const deletingConversations = new Set<string>()
  // A startup list read can race the first optimistic save. Preserve rows that
  // have not yet been confirmed by the catalog.
  const pendingSummaries = new Map<string, ConversationSummary>()
  let catalogRevision = 0
  let listRequestId = 0
  function rememberConversationContext (id: string): void {
    backgroundContexts.set(id, captureContext())
  }

  // An incoming task can start without the user ever visiting the chat.
  // Preserve its own settings and workspace on the very first checkpoint.
  function rememberTaskContext (row: ConversationData): void {
    restoreMissingSummary(row)
    setConversationTarget(row.id, row.targetProjectId)
    setConversationProject(row.id, row.projectId)
    backgroundContexts.set(row.id, {
      authMode: row.authMode, providerId: row.providerId, selectedModel: row.selectedModel,
      agentId: row.agentId, reasoningStrength: row.reasoningStrength, persistentReasoning: row.persistentReasoning,
      temperature: row.temperature, documentWorkspace: row.documentWorkspace, folderWorkspace: row.folderWorkspace,
      workspace: row.workspace, pinnedTitle: row.title
    })
  }

  function applyConversationEdit ({ id, title, updates }: import('../../../../shared/conversation-task.js').ConversationEdit) {
    const existing = conversations.value.find(row => row.id === id)
    if (existing) {
      const next = { ...existing }
      if (title) Object.assign(next, { title, manualTitle: true })
      if (updates) {
        Object.assign(next, updates)
        if (updates.projectId === null) delete next.projectId
      }
      applySummary(next)
    }
    if (!updates) return
    if ('projectId' in updates) setConversationProject(id, updates.projectId)
    const parked = backgroundContexts.get(id)
    if (parked) Object.assign(parked, updates)
  }

  function releaseConversationContext (id: string): void {
    // The final write may be queued behind an earlier checkpoint. Keep the
    // provider and workspace until the last queued write has taken its copy.
    if (!saveQueues.has(id) && !options.streamingConversationIds.has(id)) backgroundContexts.delete(id)
  }

  /**
   * Applies an AI workspace-tab change to a background conversation's
   * persistence context (captured at stash time). Without this the stream's
   * saves keep writing the stale snapshot and a remotely opened tab vanishes
   * once the run finishes. Legacy mirrors stay coherent: they win over an
   * empty workspace on restore.
   */
  function updateBackgroundConversationWorkspace (id: string, workspace: ConversationWorkspaceState | undefined): void {
    const context = backgroundContexts.get(id)
    if (!context) return
    context.workspace = workspace

    const folderEntry = workspace?.tabs?.find(tab => tab.kind === 'folder')
    const documentEntries = (workspace?.tabs || []).filter(tab =>
      tab.kind === 'document' && typeof tab.state?.filePath === 'string' && tab.state.filePath
    )
    if (folderEntry && typeof folderEntry.state?.rootPath === 'string' && folderEntry.state.rootPath) {
      const rootPath = folderEntry.state.rootPath
      context.folderWorkspace = {
        rootPath,
        rootName: typeof folderEntry.state.rootName === 'string' && folderEntry.state.rootName
          ? folderEntry.state.rootName
          : rootPath.split(/[\\/]/).filter(Boolean).pop() || rootPath,
        ...(typeof folderEntry.state.activeRootPath === 'string'
          ? { activeRootPath: folderEntry.state.activeRootPath }
          : {}),
        ...(typeof folderEntry.state.activeFilePath === 'string' && folderEntry.state.activeFilePath
          ? { activeFilePath: folderEntry.state.activeFilePath }
          : {}),
        ...(workspace?.width ? { width: workspace.width } : {})
      }
    } else {
      context.folderWorkspace = undefined
    }
    if (documentEntries.length > 0) {
      const activeIsDocument = workspace?.activeTabId
        ? documentEntries.some(entry => entry.id === workspace.activeTabId)
        : false
      const documentFileName = (entry: ConversationWorkspaceTabState): string => {
        const raw = typeof entry.state?.fileName === 'string' && entry.state.fileName ? entry.state.fileName : ''
        if (raw) return raw
        const filePath = String(entry.state?.filePath)
        return filePath.split(/[\\/]/).filter(Boolean).pop() || filePath
      }
      context.documentWorkspace = {
        documents: documentEntries.map(entry => ({
          filePath: String(entry.state?.filePath),
          fileName: documentFileName(entry)
        })),
        activeFilePath: activeIsDocument
          ? String(documentEntries.find(entry => entry.id === workspace?.activeTabId)?.state?.filePath)
          : String(documentEntries[0].state?.filePath),
        ...(workspace?.width ? { width: workspace.width } : {})
      }
    } else {
      context.documentWorkspace = undefined
    }
  }

  function applySummary (summary: ConversationSummary): void {
    const next = conversations.value.filter(item => item.id !== summary.id)
    // listConversations returns descending timestamps. Insert the changed
    // summary without sorting (and reformatting) the entire catalog again.
    let low = 0
    let high = next.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (next[middle].updatedAt >= summary.updatedAt) low = middle + 1
      else high = middle
    }
    next.splice(low, 0, summary)
    conversations.value = next
    catalogRevision++
  }

  /** A deep link can open a saved chat before its sidebar row arrives. */
  function restoreMissingSummary (conversation: ConversationData): void {
    if (conversations.value.some(row => row.id === conversation.id)) return
    const { messages: _messages, documentWorkspace: _documents, folderWorkspace: _folder, workspace: _workspace, ...summary } = conversation
    applySummary(summary)
  }

  async function saveConversationMetadata (id: string): Promise<void> {
    const api = window.electronAPI
    if (!api?.updateConversationMetadata) return
    // This payload never traverses messages, screenshots or document contents.
    const result = await api.updateConversationMetadata(id, currentMetadata())
    if (result.summary) applySummary(result.summary)
  }

  function setConversationTarget (conversationId: string, projectId: string | null | undefined): void {
    if (!projectId) {
      conversationTargets.delete(conversationId)
      return
    }
    conversationTargets.set(conversationId, projectId)
  }

  function getConversationTarget (conversationId: string | null | undefined): string | null {
    if (!conversationId) return null
    return conversationTargets.get(conversationId) ?? null
  }

  // Grouping ownership (R2): separate from the optimization target above.
  // Unset entries fall through to the catalog row so patch-based assignments
  // made anywhere survive reloads without a second write.
  function getConversationProject (conversationId: string | null | undefined): string | null {
    if (!conversationId) return null
    return conversationProjects.get(conversationId)
      ?? conversations.value.find(conversation => conversation.id === conversationId)?.projectId
      ?? null
  }

  function setConversationProject (conversationId: string, projectId: string | null | undefined): void {
    if (projectId == null) {
      conversationProjects.delete(conversationId)
      return
    }
    conversationProjects.set(conversationId, projectId)
  }

  /** Manual/auto assignment of the grouping project. Null clears ownership. */
  async function assignConversationProject (conversationId: string, projectId: string | null): Promise<boolean> {
    const api = window.electronAPI
    if (!api?.updateConversationMetadata) return false
    setConversationProject(conversationId, projectId)
    try {
      const result = await api.updateConversationMetadata(conversationId, { projectId })
      if (result.summary) applySummary(result.summary)
      return result.success
    } catch {
      setConversationProject(conversationId, projectId === null ? undefined : projectId)
      return false
    }
  }

  async function loadConversations (): Promise<void> {
    const api = window.electronAPI
    if (!api) {
      conversationsLoaded.value = true
      return
    }

    const requestId = ++listRequestId
    try {
      // A list started before a save completed can arrive after its IPC acknowledgment.
      let loaded: ConversationSummary[]
      let revision: number
      do {
        revision = catalogRevision
        loaded = await api.listConversations()
        if (requestId !== listRequestId) return
      } while (revision !== catalogRevision)
      const confirmed = new Set(loaded.map(conversation => conversation.id))
      for (const id of confirmed) pendingSummaries.delete(id)
      conversations.value = [...loaded, ...Array.from(pendingSummaries.values()).filter(summary => !confirmed.has(summary.id))]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    } catch {
      /* ignore */
    } finally {
      if (requestId === listRequestId) conversationsLoaded.value = true
    }
  }

  async function saveConversationNow (
    conversationId: string,
    messages: ChatMessage[],
    context: ReturnType<typeof captureContext> | undefined,
    saveOptions?: SaveConversationOptions
  ): Promise<void> {
    if (!window.electronAPI) return

    const existingConversation = conversations.value.find(conversation => conversation.id === conversationId)
    if (messages.length === 0 && !saveOptions?.titleOverride && !saveOptions?.allowEmpty && !existingConversation) return

    const firstUserMessage = messages.find(message => message.role === 'user')
    const titleText = getConversationTitleText(firstUserMessage, { attachmentTitle: formatAttachmentConversationTitle })
    const shouldKeepManualTitle = Boolean(existingConversation?.manualTitle && !saveOptions?.titleOverride)
    const resolvedTitle = saveOptions?.titleOverride
      || (shouldKeepManualTitle ? existingConversation?.title : '')
      || context?.pinnedTitle
      || (titleText
        ? (titleText.length > 40 ? titleText.substring(0, 40) + '...' : titleText)
        : (existingConversation?.title || t('chatUi.newConversation')))
    const resolvedTargetProjectId = saveOptions && Object.prototype.hasOwnProperty.call(saveOptions, 'targetProjectId')
      ? (saveOptions.targetProjectId ?? null)
      : getConversationTarget(conversationId)
    const resolvedProjectId = saveOptions && Object.prototype.hasOwnProperty.call(saveOptions, 'projectId')
      ? (saveOptions.projectId ?? null)
      : getConversationProject(conversationId)

    setConversationTarget(conversationId, resolvedTargetProjectId)
    setConversationProject(conversationId, resolvedProjectId)

    const metadata: ConversationMetadataPatch = context || existingConversation || {}
    // The sidebar remembers even short-lived groups. Use the same ownership
    // for optimistic rows, stream checkpoints and the durable history.
    const keepRoot = existingConversation?.workspaceRootPath && !saveOptions?.pickedFolder
    const groupingRoot = keepRoot
      ? { workspaceRootPath: existingConversation.workspaceRootPath, workspaceRootName: existingConversation.workspaceRootName }
      : context?.folderWorkspace
        ? { workspaceRootPath: context.folderWorkspace.rootPath, workspaceRootName: context.folderWorkspace.rootName }
        : {}
    const updatedAt = new Date().toISOString()
    const createdAt = existingConversation?.createdAt || existingConversation?.updatedAt || updatedAt
    // Full saves replace the history file. Keep the original fork edge in
    // both the optimistic row and every subsequent checkpoint.
    const lineage = existingConversation?.forkedFromConversationId ? {
      forkedFromConversationId: existingConversation.forkedFromConversationId,
      forkedFromMessageId: existingConversation.forkedFromMessageId,
      rootConversationId: existingConversation.rootConversationId,
      forkDepth: existingConversation.forkDepth,
      forkedAt: existingConversation.forkedAt
    } : {}
    const optimisticSummary: ConversationSummary = {
      id: conversationId,
      ...lineage,
      title: resolvedTitle,
      createdAt,
      updatedAt,
      ...(titleText ? { previewText: titleText.length > 96 ? `${titleText.slice(0, 96)}...` : titleText } : {}),
      ...(shouldKeepManualTitle ? { manualTitle: true } : {}),
      ...(metadata.authMode ? { authMode: metadata.authMode } : {}),
      ...(metadata.providerId ? { providerId: metadata.providerId } : {}),
      ...(metadata.selectedModel ? { selectedModel: metadata.selectedModel } : {}),
      ...(metadata.reasoningStrength ? { reasoningStrength: metadata.reasoningStrength } : {}),
      ...(typeof metadata.persistentReasoning === 'boolean' ? { persistentReasoning: metadata.persistentReasoning } : {}),
      ...(typeof metadata.temperature === 'number' ? { temperature: metadata.temperature } : {}),
      ...(resolvedTargetProjectId ? { targetProjectId: resolvedTargetProjectId } : {}),
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...groupingRoot,
      ...(metadata.agentId ? { agentId: metadata.agentId } : {}),
      ...(metadata.groupId ? { groupId: metadata.groupId } : {}),
      ...(metadata.channelBindingId ? { channelBindingId: metadata.channelBindingId } : {})
    }
    // Update the renderer catalog before the IPC round trip completes. This is
    // what makes a just-submitted first turn visible while its response runs.
    // Periodic saves during streaming opt out to avoid repainting the sidebar
    // while the user is reading the response.
    const refreshSidebar = saveOptions?.refreshSidebar !== false
    if (refreshSidebar && !saveOptions?.version) {
      applySummary(optimisticSummary)
      pendingSummaries.set(conversationId, optimisticSummary)
    }

    const result = await window.electronAPI.saveConversation(chatSnapshot({
      id: conversationId,
      ...lineage,
      title: resolvedTitle,
      messages,
      createdAt,
      updatedAt,
      manualTitle: shouldKeepManualTitle || undefined,
      authMode: metadata.authMode ?? undefined,
      providerId: metadata.providerId ?? undefined,
      selectedModel: metadata.selectedModel ?? undefined,
      reasoningStrength: metadata.reasoningStrength ?? undefined,
      persistentReasoning: metadata.persistentReasoning ?? undefined,
      temperature: metadata.temperature ?? undefined,
      targetProjectId: resolvedTargetProjectId || undefined,
      projectId: resolvedProjectId || undefined,
      ...groupingRoot,
      agentId: metadata.agentId ?? undefined,
      groupId: metadata.groupId ?? undefined,
      channelBindingId: metadata.channelBindingId ?? undefined,
      documentWorkspace: context?.documentWorkspace,
      folderWorkspace: context?.folderWorkspace,
      workspace: context?.workspace
    }), saveOptions?.version)

    if (result.success === false) throw new Error('Conversation changed before save')
    if (result.summary) {
      if (refreshSidebar) {
        pendingSummaries.delete(conversationId)
        applySummary(result.summary)
      }
    }
    else if (refreshSidebar) await loadConversations() // Older preload compatibility only.
  }

  function saveConversation (
    conversationId: string,
    messages: ChatMessage[],
    saveOptions?: SaveConversationOptions
  ): Promise<void> {
    if (deletingConversations.has(conversationId)) return Promise.resolve()
    const previous = saveQueues.get(conversationId)
    // Slow IPC/disk must not build an ever longer promise chain of full
    // histories. Coalesce consecutive waiting checkpoints only. Submissions,
    // final saves and explicit writes are ordering boundaries.
    const checkpoint = previous && saveOptions?.refreshSidebar === false
      ? { messages, options: saveOptions }
      : null
    const waiting = queuedCheckpoints.get(conversationId)
    if (previous && waiting && checkpoint) {
      waiting.messages = messages
      waiting.options = checkpoint.options
      return previous
    }
    if (checkpoint) queuedCheckpoints.set(conversationId, checkpoint)
    else queuedCheckpoints.delete(conversationId)
    // Capture the owner before waiting. Reopening a finished chat sets its
    // current id immediately, but its provider and workspace are still empty.
    const context = currentConversationId.value === conversationId
      ? captureContext()
      : backgroundContexts.get(conversationId)
    // Start the first save synchronously. `saveConversationNow` applies the
    // optimistic catalog row before its first IPC await, so the caller sees a
    // new conversation in the same turn as the submitted message.
    const next = previous
      ? previous.catch(() => {}).then(() => {
          if (checkpoint && queuedCheckpoints.get(conversationId) === checkpoint) queuedCheckpoints.delete(conversationId)
          return saveConversationNow(conversationId, checkpoint?.messages ?? messages, context, checkpoint?.options ?? saveOptions)
        })
      : saveConversationNow(conversationId, messages, context, saveOptions)
    saveQueues.set(conversationId, next)
    const settled = () => {
      if (saveQueues.get(conversationId) !== next) return
      saveQueues.delete(conversationId)
      releaseConversationContext(conversationId)
    }
    void next.then(settled, settled)
    return next
  }

  function isDeletingConversation (conversationId: string | null): boolean {
    return Boolean(conversationId && deletingConversations.has(conversationId))
  }

  async function deleteSavedConversation (conversationId: string, source?: 'storage'): Promise<boolean> {
    if (!window.electronAPI || isDeletingConversation(conversationId)) return false
    deletingConversations.add(conversationId)
    try {
      await saveQueues.get(conversationId)?.catch(() => {})
      const deleted = await window.electronAPI.deleteConversation(conversationId, source)
      if (deleted) {
        pendingSummaries.delete(conversationId)
        backgroundContexts.delete(conversationId)
        conversationProjects.delete(conversationId)
        catalogRevision++
      }
      return deleted
    } finally {
      deletingConversations.delete(conversationId)
    }
  }

  async function renameConversation (conversationId: string, title: string): Promise<boolean> {
    const nextTitle = title.trim()
    if (!window.electronAPI || !nextTitle) return false

    const result = await window.electronAPI.renameConversation(conversationId, nextTitle)
    if (!result.success) return false

    conversations.value = conversations.value.map(conversation => (
      conversation.id === conversationId
        ? { ...conversation, title: nextTitle, manualTitle: true }
        : conversation
    ))
    catalogRevision++
    return true
  }

  return {
    loadConversations,
    restoreMissingSummary,
    getPendingConversationSave: (id: string) => saveQueues.get(id),
    renameConversation,
    rememberConversationContext,
    rememberTaskContext,
    applyConversationEdit,
    releaseConversationContext,
    updateBackgroundConversationWorkspace,
    saveConversationMetadata,
    saveConversation,
    deleteSavedConversation,
    isDeletingConversation,
    setConversationTarget,
    getConversationProject,
    setConversationProject,
    assignConversationProject
  }
}
