import { applySubagentUpdate, settleSubagents } from '../subagent-progress'
import type { ConversationTask, ConversationVersion } from '../../../../shared/conversation-task.js'
import type { TeamTurn } from '../../../../shared/subagents.js'
import { LIGHT_APP_ACTION, actionReferences } from '../../lightapps/action-ref'
import { lightAppResult } from '../../lightapps/links'
import { isLightAppId } from '../../../../shared/lightapps.js'
import type { Ref } from 'vue'
import type { ConversationOutcome, ConversationResult } from '../layout/conversation-activity'
import type { ComposerTranslation } from 'vue-i18n'
import type { RoomMemberMessage } from '../../../../shared/agent-workspace-types.js'
import {
  boundedAttachments,
  buildUploadedFilesPrompt,
  extractCodeTagRefs,
  extractDocumentTagRefs,
  extractProjectTagRefs
} from './attachment-utils'
import { DOCFILE_TAG_PATTERN, extractDocfileTagRefs } from '../../../../shared/document-context-tag.js'
import { isSideChatId, normalizeChatAuthMode } from '../../../../shared/conversation-metadata.js'
import { isDocumentFile } from '../../../../shared/work-file-kind.js'
import type { ActiveCodeViewContext } from '../../../../shared/folder-workspace-types.js'
import { confirmSteering, finishSteering } from './steering-queue'
import { chatSnapshot } from './chat-snapshot'
import {
  getSelectionQuoteText,
  removeSelectionQuote,
  SELECTION_QUOTE_TAG_PATTERN
} from './selection-quote-state'
import {
  buildWebQuotesPrompt,
  extractWebQuoteRefs,
  removeWebQuote,
  WEB_QUOTE_TAG_PATTERN
} from './web-quote-state'
import {
  buildPluginTasksPrompt,
  extractPluginTaskRefs,
  PLUGIN_TASK_TAG_PATTERN,
  removePluginTask
} from './plugin-task-state'
import {
  appendFinalContentBlock,
  applyToolDetails,
  createAttachmentBlock,
  createContentBlock,
  createFilePreviewBlock,
  createThinkingBlock,
  createToolBlock,
  createToolRun,
  createWebFetchBlock,
  createWebSearchBlock,
  closeOpenThinkingBlocks,
  ensureBlocks,
  ensureStreamingContentBlock,
  ensureThinkingBlock,
  findLastRunningToolRun,
  generateId,
  getLastActivePreviewBlock,
  positionGroupMetaBlocks,
  setAssistantErrorState,
  syncLegacyToolRuns,
  syncTodoBlock,
  appendGroupPeerMessageBlock,
  appendGroupUserInjectionBlock,
  upsertGroupProgressBlock
} from './message-blocks'
import {
  buildOutgoingChatMessages,
  finalizePendingAuthBlocks,
  getMessageTextContent,
  hasRenderableContent,
  markAssistantMessageStopped,
  type AssistantStopCopy
} from './message-runtime'
import {
  buildCurrentFolderWorkspaceState,
  buildOutgoingMessagesWithDocumentWorkspaceContext,
  captureDocumentWorkspaceContext,
  getActiveWorkspaceTab,
  normalizeDocumentFileKey,
  workspaceStore
} from '../../workspace/workspace-store'
import { codingStatusForCancelledRun, type CodingDiffState, type CodingStatus } from '../../../../shared/coding-status-types.js'
import {
  flushCodingStateSave,
  saveCodingStateNow,
  scheduleCodingStateSave
} from './coding-status-storage'
import type {
  AIExecutionAuthMode,
  BackgroundStreamState,
  ChatMessage,
  ChatMessageBlock,
  ChatPanelProps,
  FilePreviewState,
  PendingAttachment,
  PendingImage,
  ReasoningStrength,
  ToolRun,
  WebFetchResultEntry
} from './types'

export interface ChatMessageSenderOptions {
  /** Only temporary side chats prepend a live main thread. Never mutate the source. */
  mainThread?: Ref<ChatMessage[]>
  nextTeamTurn?: Ref<TeamTurn | undefined>
  t: ComposerTranslation
  isWorkspaceVisible?: () => boolean
  getActivePageContext: () => ChatPanelProps['activePageContext']
  getActiveTerminalContext: () => ChatPanelProps['activeTerminalContext']
  /** 当前代码查看上下文（文件 + 勾选行区间），随请求带给 AI。 */
  getActiveCodeContext: () => ActiveCodeViewContext | null
  messages: Ref<ChatMessage[]>
  inputText: Ref<string>
  currentConversationId: Ref<string | null>
  targetProjectId: Ref<string | null>
  currentAuthMode: Ref<AIExecutionAuthMode>
  reasoningStrength: Ref<ReasoningStrength>
  persistentReasoning: Readonly<Ref<boolean>>
  conversationTemperature: Ref<number | null>
  pendingImages: Ref<PendingImage[]>
  pendingFiles: Ref<PendingAttachment[]>
  computerUseEnabled: Ref<boolean>
  activeComputerUseConversationId: Ref<string | null>
  verifyComputerUse: () => Promise<boolean>
  isUploadingFiles: Ref<boolean>
  uploadFeedback: Ref<string>
  filePreview: Ref<FilePreviewState>
  selectedAgentId: Ref<string>
  selectedGroupId: Ref<string>
  selectedChannelBindingId: Ref<string>
  activeProviderId: Ref<string>
  selectedModel: Ref<string>
  isLoading: Readonly<Ref<boolean>>
  memoryChanging?: () => boolean
  shouldUseConversationProviderOverride: Readonly<Ref<boolean>>
  currentModelLabel: Readonly<Ref<string>>
  isDeletingConversation: (conversationId: string | null) => boolean
  streamingConversationIds: Set<string>
  activeCleanups: Map<string, () => void>
  activeStreamSessionIds: Map<string, string>
  activeGroupSessionIds: Set<string>
  backgroundStreamMessages: Map<string, BackgroundStreamState>
  conversationResults: Map<string, ConversationResult>
  codingStatusByConversation: Map<string, CodingStatus>
  codingDiffByConversation: Map<string, CodingDiffState>
  setConversationTarget: (conversationId: string, projectId: string | null | undefined) => void
  resolveAssistantSpeaker: (sourceText: string) => Pick<ChatMessage, 'speakerName' | 'speakerIcon'>
  saveConversation: (conversationId: string, messages: ChatMessage[], options?: { refreshSidebar?: boolean; version?: ConversationVersion }) => Promise<void>
  resetTransientStreamState: () => void
  /** Drops prompts that can no longer be answered once a stream ends. */
  clearPendingRequests: (conversationId?: string | null) => void
}

const DOCUMENT_TAG_PATTERN = /\[\[doc:([A-Za-z0-9_-]+)(?:\|([^\]]*))?\]\]/g
const PROJECT_TAG_PATTERN = /\[\[project:([^\]|]+)(?:\|([^\]]*))?\]\]/g
const CODE_TAG_PATTERN = /\[\[code:([^\]#|]+)#L(\d+)(?:-L?(\d+))?(?:\|([^\]]*))?\]\]/g
const STREAM_RENDER_FLUSH_INTERVAL_MS = 50
const activeStreamStops = new Map<string, () => void>()

// Use the submitted file objects and tab snapshot only. Pasted text and
// replayed message content can contain arbitrary local paths.
function documentPathsForTurn (files: PendingAttachment[], tabs: ConversationDocumentReference[]): string[] {
  const paths = new Map<string, string>()
  for (const { filePath } of [...files.filter(file => !file.temporaryId), ...tabs]) {
    if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(filePath) || filePath.includes('\0') || !isDocumentFile(filePath)) continue
    const key = normalizeDocumentFileKey(filePath)
    if (!paths.has(key)) paths.set(key, filePath)
  }
  return [...paths.values()]
}

/**
 * A user message built outside the composer - used by edit & resend, so the
 * edited message re-enters the exact same streaming pipeline as a fresh send.
 */
export interface PreparedUserMessage {
  /** Stable message id (editing reuses the original anchor id). */
  id: string
  /** Model-visible content (string, or parts when images are present). */
  content: ChatMessage['content']
  /** Display blocks for the user bubble. */
  blocks?: ChatMessageBlock[]
  /** Plain text used for assistant speaker-name resolution. */
  text: string
}

export interface SendMessageOptions {
  handoff?: {
    task: ConversationTask
    version: ConversationVersion
    row: ConversationData
    target: ChatMessage[]
    agentId: string
    reasoningStrength: ReasoningStrength
  }
  /** Optional coding root for this run; work mode itself is chosen by the model. */
  codingWorkspaceRoot?: string | null
  /** Only replace the old turn once the new request has passed preflight. */
  replaceFrom?: ChatMessage
}

export function extractSelectionQuoteRefs (text: string, pattern: RegExp): { quoteIds: string[]; normalizedText: string } {
  const quoteIds: string[] = []
  const normalizedText = text.replace(pattern, (_match, quoteId: string, rawLabel?: string) => {
    if (!quoteIds.includes(quoteId)) quoteIds.push(quoteId)
    const label = rawLabel?.trim() || '对话引用'
    return `对话引用「${label}」`
  }).replace(/\n{3,}/g, '\n\n')

  return { quoteIds, normalizedText }
}

/** Builds the prompt block that carries quoted conversation text into the model context. */
export function buildSelectionQuotesPrompt (quoteIds: string[]): string {
  const blocks: string[] = []
  for (const id of quoteIds) {
    const text = getSelectionQuoteText(id)
    if (!text) continue
    blocks.push(`【引用的对话片段】\n${text}\n【引用片段结束】`)
  }
  return blocks.join('\n\n')
}

/** Each composer owns its quotes, including drafts in inactive side tabs. */
export function releaseDraftQuotes (draft: string): void {
  for (const [, id] of draft.matchAll(SELECTION_QUOTE_TAG_PATTERN)) removeSelectionQuote(id)
  for (const [, id] of draft.matchAll(WEB_QUOTE_TAG_PATTERN)) removeWebQuote(id)
  for (const [, id] of draft.matchAll(PLUGIN_TASK_TAG_PATTERN)) removePluginTask(id)
}

export function createChatMessageSender (options: ChatMessageSenderOptions) {
  const {
    t,
    getActivePageContext,
    getActiveTerminalContext,
    getActiveCodeContext,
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
    mainThread,
    resetTransientStreamState,
    clearPendingRequests
  } = options

  // Side chats have no conversation record. Keep the same stream, tools,
  // and approvals, but never write messages or coding checkpoints to disk.
  const doSaveConversation = mainThread ? async () => {} : options.saveConversation

  // Snapshot before permissions or attachment reads can outlive a tab switch.
  // The app's file context, data and source stay in its own tab.
  function captureSurface () {
    const page = getActivePageContext()
    const terminal = getActiveTerminalContext()
    const visible = options.isWorkspaceVisible?.() ?? workspaceStore.visible.value
    const tab = !mainThread && !page && !terminal && visible ? getActiveWorkspaceTab() : null
    const id = tab?.kind === 'lightapp' ? tab.state?.appId : undefined
    return {
      rootPath: buildCurrentFolderWorkspaceState()?.rootPath,
      additionalRoots: [...workspaceStore.folderAdditionalRoots.value],
      page: page ? { ...page } : undefined,
      terminal: terminal ? { ...terminal } : undefined,
      code: tab?.kind === 'folder' ? getActiveCodeContext() ?? undefined : undefined,
      documents: mainThread ? undefined : captureDocumentWorkspaceContext(visible && !page && !terminal),
      lightAppId: !selectedGroupId.value && !selectedChannelBindingId.value && isLightAppId(id) ? id : undefined
    }
  }

  function captureOutgoingMessages (turn: ChatMessage[], documents: ReturnType<typeof captureSurface>['documents']) {
    if (!mainThread) {
      return () => documents ? buildOutgoingMessagesWithDocumentWorkspaceContext(turn, documents) : buildOutgoingChatMessages(turn)
    }
    // A still-running main turn may end in an empty assistant placeholder.
    const messages = buildOutgoingChatMessages([...mainThread.value, ...turn])
    return () => messages.filter(message => message.role !== 'assistant' || message.content.length > 0)
  }

  const getAssistantStopCopy = (): AssistantStopCopy => ({
    stage: t('chatUi.toolStageStopped'),
    detail: t('chatUi.generationStoppedByUser'),
    content: t('chatUi.stoppedMessage')
  })
  const getNoResponseText = () => t('chatUi.noResponse')
  const isSendBlocked = () => isLoading.value || isUploadingFiles.value || options.memoryChanging?.() ||
    isDeletingConversation(currentConversationId.value)

  const persistCodingState = (convId: string): void => {
    if (mainThread) return
    scheduleCodingStateSave(convId, {
      status: codingStatusByConversation.get(convId) ?? null,
      diff: codingDiffByConversation.get(convId) ?? null
    })
  }

  function releaseStreamSession (convId: string, sessionId: string): void {
    finishSteering(sessionId)
    const cleanup = activeCleanups.get(sessionId)
    if (cleanup) {
      cleanup()
      activeCleanups.delete(sessionId)
    }

    activeGroupSessionIds.delete(sessionId)
    if (activeStreamSessionIds.get(convId) !== sessionId) return
    if (activeComputerUseConversationId.value === convId) activeComputerUseConversationId.value = null
    activeStreamSessionIds.delete(convId)
    streamingConvIds.delete(convId)
    backgroundStreamMessages.delete(convId)
  }

  async function stopCurrentStream (conversationId?: string) {
    const convId = conversationId || currentConversationId.value
    if (!window.electronAPI || !convId) return
    const sessionId = activeStreamSessionIds.get(convId)
    if (!sessionId) return
    if (activeComputerUseConversationId.value === convId) {
      // Revoke the pending dispatch synchronously even if workspace context is still loading.
      activeComputerUseConversationId.value = null
    }
    try {
      await window.electronAPI.stopChatStream(sessionId)
    } catch (err) {
      console.warn('[chat] Failed to request stream stop:', (err as Error).message)
    }

    activeStreamStops.get(sessionId)?.()
  }

  /**
   * Retry the last coding request through the normal send path: truncate the
   * failed turn, then re-send the same user message so the runner starts a
   * fresh stream instead of inventing a second runtime.
   */
  async function retryLastUserMessage (conversationId?: string): Promise<void> {
    const convId = conversationId || currentConversationId.value
    if (!convId || convId !== currentConversationId.value) return
    if (isSendBlocked()) return

    let lastUserIndex = -1
    for (let index = messages.value.length - 1; index >= 0; index -= 1) {
      if (messages.value[index].role === 'user') {
        lastUserIndex = index
        break
      }
    }
    if (lastUserIndex < 0) return

    const original = messages.value[lastUserIndex]
    const prepared: PreparedUserMessage = {
      id: original.id || generateId(),
      content: original.content,
      blocks: original.blocks && original.blocks.length > 0 ? original.blocks : undefined,
      text: getMessageTextContent(original.content)
    }
    await sendMessage(prepared, { replaceFrom: original })
  }

  async function sendMessage (prepared?: PreparedUserMessage, sendOptions?: SendMessageOptions) {
    const handoff = sendOptions?.handoff
    if (handoff) {
      if (mainThread || !prepared || sendOptions?.replaceFrom || streamingConvIds.has(handoff.row.id) ||
          isDeletingConversation(handoff.row.id)) throw new Error('Target unavailable')
    } else if (isSendBlocked()) return
    const previousMessages = messages.value
    const previousConversationId = currentConversationId.value
    // A handoff never borrows the foreground draft, browser, documents,
    // computer access, project, or editor selection from another conversation.
    const surface: ReturnType<typeof captureSurface> = handoff ? {
      rootPath: handoff.row.folderWorkspace?.rootPath, additionalRoots: [],
      page: undefined, terminal: undefined, code: undefined, documents: undefined, lightAppId: undefined
    } : captureSurface()
    const documentPaths = surface.documents
      ? documentPathsForTurn(prepared ? [] : pendingFiles.value, surface.documents.documents) : []
    // Opt-in is captured at submit time. Later toggles cannot upgrade a pending turn.
    const useComputer = !handoff && !selectedGroupId.value && !selectedChannelBindingId.value &&
      !activeComputerUseConversationId.value && computerUseEnabled.value
    const draft = useComputer && !prepared
      ? { text: inputText.value, images: [...pendingImages.value], files: [...pendingFiles.value] }
      : null
    const draftChanged = () => draft && (inputText.value !== draft.text ||
      pendingImages.value.length !== draft.images.length || draft.images.some((image, i) => image !== pendingImages.value[i]) ||
      pendingFiles.value.length !== draft.files.length || draft.files.some((file, i) => file !== pendingFiles.value[i]))
    if (useComputer) {
      if (activeComputerUseConversationId.value || !await verifyComputerUse() || !computerUseEnabled.value) return
      if (currentConversationId.value !== previousConversationId || messages.value !== previousMessages || isSendBlocked() || draftChanged()) return
    }

    let messageContent: ChatMessage['content']
    let text: string
    // Replayed messages can already include file or page contents in their text.
    // Only the fresh draft gives us an independent source of user intent.
    let approvalIntent = ''
    const userBlocks: ChatMessageBlock[] = []

    if (prepared) {
      messageContent = prepared.content
      if (prepared.blocks && prepared.blocks.length > 0) {
        userBlocks.push(...prepared.blocks)
      }
      text = prepared.text
    } else {
      const composerText = inputText.value.trim()
      if (!composerText && pendingImages.value.length === 0 && pendingFiles.value.length === 0) return
      approvalIntent = composerText
        .replace(PROJECT_TAG_PATTERN, '')
        .replace(DOCUMENT_TAG_PATTERN, '')
        .replace(DOCFILE_TAG_PATTERN, '')
        .replace(CODE_TAG_PATTERN, '')
        .replace(SELECTION_QUOTE_TAG_PATTERN, '')
        .replace(WEB_QUOTE_TAG_PATTERN, '')
        .replace(PLUGIN_TASK_TAG_PATTERN, '')
        .replace(LIGHT_APP_ACTION, '')
        .trim()

      const attachments = boundedAttachments(pendingFiles.value, t('chatUi.attachmentExcerpt'))
      const filePrompt = buildUploadedFilesPrompt(attachments)
      const { projectId: taggedProjectId, normalizedText: textAfterProject } = extractProjectTagRefs(composerText, PROJECT_TAG_PATTERN)
      if (taggedProjectId && !targetProjectId.value) {
        targetProjectId.value = taggedProjectId
        setConversationTarget(currentConversationId.value || '', taggedProjectId)
      }
      const { regionIds: referencedDocumentRegionIds, normalizedText: textAfterDocuments } = extractDocumentTagRefs(textAfterProject, DOCUMENT_TAG_PATTERN)
      const docfileExtract = extractDocfileTagRefs(textAfterDocuments)
      const codeExtract = extractCodeTagRefs(docfileExtract.normalizedText, CODE_TAG_PATTERN)
      const quoteExtract = extractSelectionQuoteRefs(codeExtract.normalizedText, SELECTION_QUOTE_TAG_PATTERN)
      const webQuoteExtract = extractWebQuoteRefs(quoteExtract.normalizedText, WEB_QUOTE_TAG_PATTERN)
      const pluginExtract = extractPluginTaskRefs(webQuoteExtract.normalizedText, PLUGIN_TASK_TAG_PATTERN)
      const { normalizedText, tags: appActions } = actionReferences(pluginExtract.normalizedText, t)
      const actionPrompt = appActions.map(action => action.instruction).join('\n')

      let docSelectionsPrompt = ''
      if (referencedDocumentRegionIds.length > 0 && window.electronAPI?.buildDocumentSelectionsPrompt) {
        try {
          docSelectionsPrompt = await window.electronAPI.buildDocumentSelectionsPrompt(referencedDocumentRegionIds)
        } catch { /* ignore */ }
      }

      let docfileContextPrompt = ''
      if (docfileExtract.artifactIds.length > 0 && window.electronAPI?.buildDocumentFileContextPrompt) {
        try {
          docfileContextPrompt = await window.electronAPI.buildDocumentFileContextPrompt(docfileExtract.artifactIds)
        } catch { /* ignore */ }
      }

      const quotesPrompt = buildSelectionQuotesPrompt(quoteExtract.quoteIds)
      const webQuotesPrompt = buildWebQuotesPrompt(webQuoteExtract.quoteIds)
      const pluginPrompt = buildPluginTasksPrompt(pluginExtract.pluginIds)

      const combinedText = [quotesPrompt, webQuotesPrompt, pluginPrompt, actionPrompt, normalizedText, filePrompt, docSelectionsPrompt, docfileContextPrompt].filter(Boolean).join('\n\n')

      if (normalizedText) {
        userBlocks.push(createContentBlock(normalizedText))
      }
      for (const file of attachments) {
        userBlocks.push(createAttachmentBlock(file))
      }

      if (pendingImages.value.length > 0) {
        const parts: Array<{ type: string; text?: string; image_url?: { url: string } }> = []
        if (combinedText) {
          parts.push({ type: 'text', text: combinedText })
        }
        for (const img of pendingImages.value) {
          parts.push({ type: 'image_url', image_url: { url: img.base64 } })
        }
        messageContent = parts
        userBlocks.push(createContentBlock(parts.filter(part => part.type === 'image_url')))
      } else {
        messageContent = combinedText
      }

      text = normalizedText
    }

    if (!handoff && (currentConversationId.value !== previousConversationId || messages.value !== previousMessages || isSendBlocked())) return
    if (useComputer && (!computerUseEnabled.value || activeComputerUseConversationId.value || draftChanged())) return
    if (sendOptions?.replaceFrom) {
      const anchor = previousMessages.indexOf(sendOptions.replaceFrom)
      if (!prepared || anchor < 0 || previousMessages[anchor].role !== 'user') return
      messages.value = previousMessages.slice(0, anchor)
    }
    // Consume only a fresh, explicit user turn, never a replay or side chat.
    const teamTurn = !mainThread && !prepared && !selectedGroupId.value && !selectedChannelBindingId.value &&
      options.nextTeamTurn?.value ? chatSnapshot(options.nextTeamTurn.value) : undefined
    if (teamTurn && options.nextTeamTurn) options.nextTeamTurn.value = undefined
    const convId = handoff?.row.id || currentConversationId.value || generateId()
    if (!handoff) currentConversationId.value = convId
    // Saving a replacement and resolving documents can both outlive navigation.
    // A background turn must keep the originating chat's route and surfaces.
    const { rootPath, additionalRoots } = surface
    const override = shouldUseConversationProviderOverride.value
    const groupId = handoff ? undefined : selectedGroupId.value || undefined
    const run = handoff ? {
      providerId: handoff.row.providerId, model: handoff.row.selectedModel, projectId: handoff.row.targetProjectId,
      authMode: 'strict' as const, reasoningStrength: handoff.reasoningStrength, agentId: handoff.agentId,
      temperature: handoff.row.temperature, persistentReasoning: handoff.row.persistentReasoning
    } : {
      providerId: override ? activeProviderId.value || undefined : undefined,
      model: override ? selectedModel.value || undefined : undefined,
      projectId: targetProjectId.value ?? undefined,
      authMode: currentAuthMode.value,
      reasoningStrength: reasoningStrength.value,
      agentId: selectedAgentId.value || undefined,
      channelBindingId: selectedChannelBindingId.value || undefined,
      temperature: conversationTemperature.value ?? undefined,
      codingWorkspaceRoot: sendOptions?.codingWorkspaceRoot ?? undefined,
      persistentReasoning: override ? persistentReasoning.value : undefined
    }

    const targetMessages = handoff?.target ?? messages.value
    // One clock per submitted stream, including waits, retries and in-flight corrections.
    const turnStartedAt = performance.now()
    if (handoff) userBlocks.push(createContentBlock(handoff.task.message))
    targetMessages.push({
      role: 'user',
      ...(handoff ? { handoff: { sourceId: handoff.task.sourceId, conversationId: convId, createdAt: handoff.task.createdAt } } : {}),
      id: prepared?.id ?? generateId(),
      content: messageContent,
      blocks: userBlocks.length > 0 ? userBlocks : undefined
    })
    if (!prepared) {
      releaseDraftQuotes(inputText.value)
      inputText.value = ''
      pendingImages.value = []
      pendingFiles.value = []
      uploadFeedback.value = ''
    }
    if (!handoff) resetTransientStreamState()

    const submitted = targetMessages.at(-1)!
    const speaker = handoff ? {} : resolveAssistantSpeaker(text)
    const initialModelLabel = handoff ? run.model : currentModelLabel.value
    let modelLabel = initialModelLabel
    const newAssistant = (): ChatMessage => ({
      role: 'assistant',
      id: generateId(),
      content: '',
      thinking: '',
      ...speaker,
      modelLabel,
      toolRuns: [],
      blocks: []
    })

    targetMessages.push(newAssistant())
    if (handoff && currentConversationId.value !== convId) {
      const { row } = handoff
      backgroundStreamMessages.set(convId, {
        messages: targetMessages, assistantIdx: targetMessages.length - 1, targetProjectId: row.targetProjectId ?? null,
        authMode: normalizeChatAuthMode(row.authMode), providerId: row.providerId ?? null, selectedModel: row.selectedModel ?? null,
        reasoningStrength: handoff.reasoningStrength, temperature: row.temperature ?? null,
        persistentReasoning: row.persistentReasoning, agentId: handoff.agentId || null, groupId: null, channelBindingId: null,
        documentWorkspace: row.documentWorkspace, folderWorkspace: row.folderWorkspace, workspace: row.workspace
      })
    }
    let assistantMessage = targetMessages[targetMessages.length - 1]
    const sessionId = handoff?.task.taskId ?? generateId()
    const ownsStream = () => activeStreamSessionIds.get(convId) === sessionId
    let roomReplyCount = 0
    let contentAccum = ''
    let confirmedContent = ''
    const toolRuns: ToolRun[] = []
    const runningCalls = new Map<string, ToolRun>()
    // A later review or retry updates the original assignment card, even
    // after that batch has returned to the model.
    const assignmentCalls = new Map<string, ToolRun>()
    let pendingThinkingText = ''
    let pendingContentText = ''
    let streamFlushTimer: number | null = null
    // Persist the assistant turn incrementally while streaming: the turn used
    // to be saved only when the stream ended cleanly, so quitting or reloading
    // mid-run discarded everything generated after the user message.
    const STREAM_SAVE_INTERVAL_MS = 3000
    let streamSaveTimer: number | null = null
    let streamSaveDirty = false

    const clearPendingStreamSave = () => {
      if (streamSaveTimer != null) {
        window.clearTimeout(streamSaveTimer)
        streamSaveTimer = null
      }
      streamSaveDirty = false
    }

    const scheduleStreamingSave = () => {
      if (mainThread) return
      streamSaveDirty = true
      if (streamSaveTimer != null) return
      streamSaveTimer = window.setTimeout(() => {
        streamSaveTimer = null
        if (!streamSaveDirty || !ownsStream()) return
        streamSaveDirty = false
        flushPendingStreamText()
        void doSaveConversation(convId, targetMessages, { refreshSidebar: false })
      }, STREAM_SAVE_INTERVAL_MS)
    }

    const syncAssistantToolRuns = () => {
      syncLegacyToolRuns(assistantMessage, toolRuns)
    }

    const clearPendingStreamFlush = () => {
      if (streamFlushTimer != null) {
        window.clearTimeout(streamFlushTimer)
        streamFlushTimer = null
      }
    }

    const flushPendingStreamText = () => {
      clearPendingStreamFlush()

      if (pendingThinkingText) {
        const thinkingBlock = ensureThinkingBlock(assistantMessage)
        thinkingBlock.text += pendingThinkingText
        assistantMessage.thinking = thinkingBlock.text
        pendingThinkingText = ''
      }

      if (pendingContentText) {
        contentAccum += pendingContentText
        assistantMessage.content = contentAccum
        const contentBlock = ensureStreamingContentBlock(assistantMessage)
        const existingBlockContent = typeof contentBlock.content === 'string' ? contentBlock.content : ''
        contentBlock.content = `${existingBlockContent}${pendingContentText}`
        pendingContentText = ''
      }
    }

    const schedulePendingStreamFlush = () => {
      if (streamFlushTimer != null) return

      streamFlushTimer = window.setTimeout(() => {
        streamFlushTimer = null
        flushPendingStreamText()
      }, STREAM_RENDER_FLUSH_INTERVAL_MS)
    }

    const enqueueThinkingText = (chunk: string) => {
      pendingThinkingText += chunk
      schedulePendingStreamFlush()
    }

    const enqueueContentText = (chunk: string) => {
      pendingContentText += chunk
      schedulePendingStreamFlush()
    }

    const startTool = (name: string, event: StreamEvent) => {
      confirmedContent = contentAccum
      closeOpenThinkingBlocks(assistantMessage)
      const toolRun = createToolRun(name)
      // A receipt restored without its start has no known elapsed time.
      if (event.type === 'tool_end') delete toolRun.startedAt
      if (event.callId && event.type === 'tool_start') {
        runningCalls.set(event.callId, toolRun)
        if (name === 'spawn_subagents') assignmentCalls.set(event.callId, toolRun)
      }
      toolRuns.push(toolRun)
      ensureBlocks(assistantMessage).push(createToolBlock(toolRun))
      return toolRun
    }

    const ensureActiveToolRun = () => {
      const name = t('chatUi.toolStageRunning')
      const existing = findLastRunningToolRun(toolRuns, name) || findLastRunningToolRun(toolRuns)
      if (existing) return existing
      const created = createToolRun(name)
      toolRuns.push(created)
      if (assistantMessage.roomReplyStatus) {
        closeOpenThinkingBlocks(assistantMessage)
        ensureBlocks(assistantMessage).push(createToolBlock(created))
      }
      syncAssistantToolRuns()
      return created
    }

    const finishRunningTools = (error?: string, stage = t('chatUi.toolStageError')) => {
      for (const toolRun of toolRuns) {
        if (toolRun.status !== 'running') continue
        settleSubagents(toolRun)
        toolRun.status = error ? 'failed' : 'completed'
        toolRun.endedAt = Date.now()
        if (error) toolRun.progress.push({ stage, detail: error })
      }
      runningCalls.clear()
      syncAssistantToolRuns()
    }

    // Only the stream's ordered confirmation inserts a bubble. The RPC
    // response can arrive before or after it, including during navigation.
    const appendCorrection = (content: string) => {
      flushPendingStreamText()
      closeOpenThinkingBlocks(assistantMessage)
      finalizePendingAuthBlocks(assistantMessage)
      finishRunningTools()
      if (!hasRenderableContent(assistantMessage) && !ensureBlocks(assistantMessage).length &&
          targetMessages.at(-1) === assistantMessage) {
        targetMessages.pop()
      }
      targetMessages.push({
        role: 'user', id: generateId(), content, blocks: [createContentBlock(content)]
      }, newAssistant())
      assistantMessage = targetMessages[targetMessages.length - 1]
      contentAccum = ''
      confirmedContent = ''
      toolRuns.length = 0
      const background = backgroundStreamMessages.get(convId)
      if (background) background.assistantIdx = targetMessages.length - 1
      clearPendingStreamSave()
      void doSaveConversation(convId, targetMessages.slice(0, -1), { refreshSidebar: false })
    }

    const appendRoomReply = (reply: RoomMemberMessage) => {
      if (!reply.content.trim()) return
      flushPendingStreamText()
      if (roomReplyCount) {
        targetMessages.push({ ...reply, id: generateId(), role: 'assistant', blocks: [createContentBlock(reply.content)] })
      } else {
        if (reply.speakerName !== assistantMessage.speakerName) delete assistantMessage.roomReplyStatus
        Object.assign(assistantMessage, reply)
        delete assistantMessage.modelLabel
        if (assistantMessage.roomReplyStatus) {
          closeOpenThinkingBlocks(assistantMessage)
          finishRunningTools()
          ensureBlocks(assistantMessage).push(createContentBlock(reply.content))
          if (assistantMessage.roomReplyStatus === 'queued' || assistantMessage.roomReplyStatus === 'running') {
            assistantMessage.roomReplyStatus = 'completed'
          }
        } else {
          ensureBlocks(assistantMessage).unshift(createContentBlock(reply.content))
        }
      }
      roomReplyCount++
    }

    const finishStream = (event: StreamEvent = { type: 'done' }, errorStage = t('chatUi.toolStageError')) => {
      if (!ownsStream()) return
      const turnDurationMs = Math.floor(performance.now() - turnStartedAt)
      let outcome: ConversationOutcome = event.type === 'stopped' ? 'stopped' : 'failed'
      try {
        flushPendingStreamText()
        closeOpenThinkingBlocks(assistantMessage)
        finalizePendingAuthBlocks(assistantMessage)
        const isRoomMemberPending = assistantMessage.roomReplyStatus === 'queued' || assistantMessage.roomReplyStatus === 'running'

        if (event.type === 'stopped') {
          if (isRoomMemberPending) assistantMessage.roomReplyStatus = 'stopped'
          markAssistantMessageStopped(assistantMessage, getAssistantStopCopy())
          const cancelledStatus = codingStatusForCancelledRun(codingStatusByConversation.get(convId))
          if (cancelledStatus) {
            codingStatusByConversation.set(convId, cancelledStatus)
            if (!mainThread) saveCodingStateNow(convId, { status: cancelledStatus, diff: codingDiffByConversation.get(convId) ?? null })
          }
        } else if (event.type === 'error') {
          if (isRoomMemberPending) assistantMessage.roomReplyStatus = 'failed'
          const error = event.error || t('chatUi.streamFailedUnknown')
          finishRunningTools(error, errorStage)
          setAssistantErrorState(assistantMessage, error, getMessageTextContent)
        } else {
          finishRunningTools()

          if (!roomReplyCount && event.message?.content !== undefined) {
            assistantMessage.content = event.message.content
            appendFinalContentBlock(assistantMessage, event.message.content)
          }
          const hasReply = hasRenderableContent(assistantMessage) || toolRuns.some(run => run.previewId || run.media?.length || lightAppResult(run))
          if (hasReply) outcome = event.teamPartial ? 'partial' : 'completed'
          if (isRoomMemberPending) assistantMessage.roomReplyStatus = hasReply ? 'completed' : 'failed'
          if (!hasReply) {
            const noResponseText = getNoResponseText()
            assistantMessage.content = noResponseText
            ensureBlocks(assistantMessage).push(createContentBlock(noResponseText))
          }
          if (event.thinking && !assistantMessage.thinking) {
            assistantMessage.thinking = event.thinking
            ensureBlocks(assistantMessage).push(createThinkingBlock(event.thinking))
          }
          if (!roomReplyCount) positionGroupMetaBlocks(assistantMessage)
        }
      } finally {
        // A room can emit several replies. Only its final row owns the total.
        const lastReply = roomReplyCount > 1 ? targetMessages.at(-1) : assistantMessage
        if (lastReply?.role === 'assistant') lastReply.turnDurationMs = turnDurationMs
        clearPendingStreamSave()
        if (!mainThread) flushCodingStateSave(convId)
        releaseStreamSession(convId, sessionId)
        clearPendingRequests(convId)
        if (!mainThread) conversationResults.set(convId, { outcome, unread: true })
        if (submitted.handoff) {
          submitted.handoff.outcome = outcome
          submitted.handoff.answerId = assistantMessage.id
        }
        const saved = doSaveConversation(convId, targetMessages)
        if (handoff) {
          const receipt = (status: ConversationOutcome) => window.electronAPI?.resolveConversationTask({ taskId: sessionId, outcome: status })
          void saved.then(() => receipt(outcome), () => receipt('failed'))
        }
        if (currentConversationId.value === convId) resetTransientStreamState()
      }
    }

    if (!mainThread) conversationResults.delete(convId)
    streamingConvIds.add(convId)
    activeStreamSessionIds.set(convId, sessionId)
    if (useComputer) activeComputerUseConversationId.value = convId

    // Persist the user message right away so a brand-new conversation shows up
    // in the sidebar while the response is still streaming, not only after the
    // run finishes. The empty assistant placeholder is excluded from this save;
    // the stream's final save owns the assistant turn.
    const submittedMessages = targetMessages.slice(0, -1)
    const firstSave = doSaveConversation(convId, submittedMessages, handoff && { version: handoff.version })

    try {
      const outgoingMessages = captureOutgoingMessages(submittedMessages, surface.documents)
      if (window.electronAPI) {
        const cleanup = window.electronAPI.onStreamEvent(sessionId, (event) => {
          if (!ownsStream()) return
          const isForeground = currentConversationId.value === convId
          scheduleStreamingSave()

          try {
            if (event.type === 'thinking' && event.content) {
              enqueueThinkingText(event.content)
            } else if (event.type === 'steered' && event.content) {
              confirmSteering(sessionId, event.content)
              appendCorrection(event.content)
            } else if (event.type === 'reset') {
              pendingThinkingText = ''
              if (!groupId) {
                // A rejected stream can already have reached the render and
                // autosave timers. Roll back only the unconfirmed model turn.
                clearPendingStreamFlush()
                pendingContentText = ''
                const blocks = ensureBlocks(assistantMessage)
                for (let i = blocks.length - 1; i >= 0 && blocks[i].kind !== 'tool'; i--) {
                  if (blocks[i].kind === 'content' || blocks[i].kind === 'thinking') blocks.splice(i, 1)
                }
                assistantMessage.content = confirmedContent
                assistantMessage.thinking = ''
              } else if (assistantMessage.roomReplyStatus) {
                for (const block of ensureBlocks(assistantMessage)) {
                  if (block.kind === 'thinking' && block.endedAt == null) block.text = ''
                }
                assistantMessage.thinking = ''
              }
              flushPendingStreamText()
              if (!assistantMessage.roomReplyStatus) closeOpenThinkingBlocks(assistantMessage)
              contentAccum = typeof assistantMessage.content === 'string' ? assistantMessage.content : ''
              if (isForeground) {
                resetTransientStreamState()
              }
            } else if (event.type === 'token' && event.content) {
              enqueueContentText(event.content)
            } else if (event.type === 'file_preview_start' && event.filePath) {
              flushPendingStreamText()
              // File results have their own block. Attributing them to the most
              // recent running tool mislabels parallel calls and can synthesize
              // a second tool when a preview arrives after the call has ended.
              const messageBlocks = ensureBlocks(assistantMessage)
              const lastBlock = messageBlocks[messageBlocks.length - 1]
              if (lastBlock && lastBlock.kind === 'file_preview' && lastBlock.filePath === event.filePath) {
                // Consecutive writes to the same file update the card in place
                // instead of stacking duplicate rows.
                lastBlock.active = true
                lastBlock.lineCount = 0
                lastBlock.added = 0
                lastBlock.removed = 0
              } else {
                messageBlocks.push(createFilePreviewBlock(event.filePath))
              }
              if (isForeground) {
                filePreview.value = {
                  active: true,
                  filePath: event.filePath,
                  lineCount: 0,
                  added: 0,
                  removed: 0
                }
              }
            } else if (event.type === 'file_preview_end') {
              const lineCount = Number(event.lineCount ?? 0)
              const added = Number(event.added ?? 0)
              const removed = Number(event.removed ?? 0)
              const previewBlock = getLastActivePreviewBlock(assistantMessage, event.filePath)
              if (previewBlock) {
                previewBlock.active = false
                previewBlock.lineCount = lineCount
                previewBlock.added = added
                previewBlock.removed = removed
              }
              if (isForeground && filePreview.value.filePath === event.filePath) {
                filePreview.value = {
                  ...filePreview.value,
                  active: false,
                  lineCount,
                  added,
                  removed
                }
              }
            } else if (event.type === 'web_search_result' && event.query) {
              flushPendingStreamText()
              ensureBlocks(assistantMessage).push(createWebSearchBlock(event))
            } else if (event.type === 'web_fetch_result' && event.result) {
              flushPendingStreamText()
              ensureBlocks(assistantMessage).push(createWebFetchBlock(event.result as WebFetchResultEntry, event.query, event.callId))
            } else if (event.type === 'room_member_status' && event.roomMemberStatus) {
              const { speakerName, speakerIcon, status } = event.roomMemberStatus
              if (!roomReplyCount) {
                Object.assign(assistantMessage, { speakerName, speakerIcon, roomReplyStatus: status })
                if (status === 'running') ensureThinkingBlock(assistantMessage)
              }
            } else if (event.type === 'room_message' && event.roomMessage) {
              appendRoomReply(event.roomMessage)
            } else if (event.type === 'group_session_state' && event.groupId) {
              flushPendingStreamText()
              if (event.active) activeGroupSessionIds.add(sessionId)
              else activeGroupSessionIds.delete(sessionId)
            } else if (event.type === 'group_progress' && event.groupProgress) {
              flushPendingStreamText()
              upsertGroupProgressBlock(assistantMessage, event.groupProgress)
            } else if (event.type === 'group_user_injection' && event.injection) {
              flushPendingStreamText()
              confirmSteering(sessionId, event.injection.content)
              appendGroupUserInjectionBlock(assistantMessage, event.injection)
            } else if (event.type === 'group_peer_message' && event.peerMessage) {
              flushPendingStreamText()
              appendGroupPeerMessageBlock(assistantMessage, event.peerMessage)
            } else if (event.type === 'coding_status' && event.codingStatus) {
              codingStatusByConversation.set(convId, event.codingStatus)
              persistCodingState(convId)
            } else if (event.type === 'coding_diff' && event.codingDiff) {
              codingDiffByConversation.set(convId, event.codingDiff)
              persistCodingState(convId)
            } else if (event.type === 'tool_start' && event.name) {
              flushPendingStreamText()
              if (event.callId && runningCalls.has(event.callId)) return
              applyToolDetails(startTool(event.name, event), event, toolRuns)
              syncAssistantToolRuns()
            } else if (event.type === 'subagent_update' && event.callId && event.task && event.seq != null) {
              const run = runningCalls.get(event.callId) ?? (event.task.assignment && assignmentCalls.get(event.callId))
              if (run) applySubagentUpdate(run, event.task, event.seq)
            } else if (event.type === 'todo_update' && Array.isArray(event.items)) {
              flushPendingStreamText()
              syncTodoBlock(assistantMessage, event.items)
            } else if (event.type === 'progress' && event.stage === 'reasoning_fallback') {
              // Keep the label on later bubbles in this run, including after steering.
              modelLabel = [initialModelLabel, t('chatUi.reasoningFallback')].filter(Boolean).join(' · ')
              assistantMessage.modelLabel = modelLabel
            } else if (event.type === 'progress' && event.stage) {
              flushPendingStreamText()
              const activeToolRun = event.callId ? runningCalls.get(event.callId)
                : event.name ? findLastRunningToolRun(toolRuns, event.name) : ensureActiveToolRun()
              if (!activeToolRun) return
              activeToolRun.progress.push({ stage: event.stage, detail: event.detail })
              syncAssistantToolRuns()
            } else if (event.type === 'tool_end') {
              flushPendingStreamText()
              // A missing start must not settle an unrelated parallel call.
              let activeToolRun = event.callId ? runningCalls.get(event.callId) : findLastRunningToolRun(toolRuns, event.name)
              if (!activeToolRun && event.name) {
                if (event.callId && toolRuns.some(run => run.callId === event.callId)) return
                activeToolRun = startTool(event.name, event)
              }
              const callId = event.callId || activeToolRun?.callId
              if (callId) runningCalls.delete(callId)
              if (activeToolRun) {
                settleSubagents(activeToolRun)
                applyToolDetails(activeToolRun, event, toolRuns)
                if (event.media?.length) activeToolRun.media = event.media
                if (event.error !== undefined) {
                  activeToolRun.status = 'failed'
                  activeToolRun.progress.push({ stage: 'error', detail: event.command?.error || event.error })
                } else {
                  activeToolRun.status = 'completed'
                  if (event.detail) activeToolRun.progress.push({ stage: t('chatUi.toolStatusCompleted'), detail: event.detail })
                  if (lightAppResult(activeToolRun)) window.dispatchEvent(new Event('worldbase:lightapps-changed'))
                }
                activeToolRun.endedAt = Date.now()
                syncAssistantToolRuns()
              }
            } else if (event.type === 'done' || event.type === 'error' || event.type === 'stopped') {
              finishStream(event)
            }
          } catch (err) {
            console.error('[chat] Failed to handle stream event:', event, err)
            finishStream({ type: 'error', error: (err as Error).message }, t('chatUi.toolStageRenderError'))
          }
        })

        let releaseTerminalWait: (() => void) | undefined
        activeStreamStops.set(sessionId, () => finishStream({ type: 'stopped' }))
        activeCleanups.set(sessionId, () => {
          releaseTerminalWait?.()
          cleanup()
          clearPendingStreamFlush()
          clearPendingStreamSave()
          activeStreamStops.delete(sessionId)
        })

        if (handoff) {
          try {
            await firstSave
          } catch {
            if (ownsStream()) {
              targetMessages.splice(submittedMessages.length - 1, 2)
              releaseStreamSession(convId, sessionId)
              window.electronAPI.resolveConversationTask({ taskId: sessionId, outcome: 'failed' })
            }
            return
          }
          if (!ownsStream()) return
        }
        if (sendOptions?.replaceFrom && !mainThread) {
          // Commit the replacement in one save, never a prefix missing the user's message.
          try {
            await firstSave
          } catch (error) {
            if (ownsStream()) {
              targetMessages.splice(0, targetMessages.length, ...previousMessages)
              releaseStreamSession(convId, sessionId)
              console.warn('[chat] Could not save replacement message:', error)
            }
            return
          }
          if (!ownsStream()) return
        }
        const outgoing = outgoingMessages()
        const chatMessages = chatSnapshot(Array.isArray(outgoing) ? outgoing : await outgoing)
        if (!ownsStream() || (useComputer && activeComputerUseConversationId.value !== convId)) return
        // Authorization can change during preparation, but only for this chat.
        const authMode = currentConversationId.value === convId
          ? currentAuthMode.value
          : backgroundStreamMessages.get(convId)?.authMode ?? run.authMode
        const surfaceArgs: [sideChat?: boolean, activeLightAppId?: string, team?: typeof teamTurn, documentPaths?: string[]] = mainThread
          ? [true] : surface.lightAppId && !groupId && !run.channelBindingId ? [undefined, surface.lightAppId] : []
        if (teamTurn) surfaceArgs[2] = teamTurn
        if (documentPaths.length && !isSideChatId(convId) && !groupId && !run.channelBindingId) surfaceArgs[3] = documentPaths
        const result = await window.electronAPI.chatStream(
          chatMessages,
          sessionId,
          convId,
          run.providerId,
          run.model,
          run.projectId,
          handoff ? 'strict' : normalizeChatAuthMode(authMode, !!groupId, !run.channelBindingId && !mainThread),
          run.reasoningStrength,
          run.agentId,
          groupId,
          run.channelBindingId,
          surface.page,
          run.temperature,
          rootPath && !groupId && additionalRoots.length ? { rootPath, additionalRoots } : rootPath,
          useComputer,
          surface.terminal,
          surface.code,
          run.codingWorkspaceRoot,
          run.persistentReasoning,
          groupId ? undefined : approvalIntent,
          ...surfaceArgs
        )

        // The invoke reply can overtake the last stream events. Leave the
        // listener alive for the terminal frame, which carries the final text.
        // Bound the wait if the channel closes without delivering the frame.
        if (result?.terminalEventSent && ownsStream()) {
          await new Promise<void>(resolve => {
            const timer = window.setTimeout(resolve, 5000)
            releaseTerminalWait = () => {
              window.clearTimeout(timer)
              resolve()
            }
          })
        }
        if (!ownsStream()) return
        for (const reply of result?.roomReplies?.slice(roomReplyCount) || []) appendRoomReply(reply)
        finishStream()
      } else {
        const chatMessages = await outgoingMessages()
        const res = await fetch('/api/ai/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: chatMessages })
        })
        const response = await res.json() as { content?: string }
        finishStream({ type: 'done', message: { role: 'assistant', content: response.content ?? '' } })
      }
    } catch (err) {
      finishStream({ type: 'error', error: (err as Error).message })
    }
  }

  return {
    sendMessage,
    stopCurrentStream,
    retryLastUserMessage
  }
}
