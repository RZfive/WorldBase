import { computed, ref, shallowReactive, type InjectionKey, type Ref } from 'vue'
import { normalizeAuthMode } from '../../../../shared/conversation-metadata.js'
import { workspaceStore } from '../../workspace/workspace-store'
import { createChatAttachmentState, discardTemporary } from './attachment-state'
import { createChatAuthorizationState } from './authorization-state'
import { createChatMessageBranching } from './message-branching'
import { createChatMessageSender, releaseDraftQuotes, type ChatMessageSenderOptions } from './message-sender'
import { sharedChatPanelState as shared } from './shared-state'
import { clearConversationSteering } from './steering-queue'
import { appendSubagentDraft } from '../subagent-progress'
import type { AIExecutionAuthMode, ChatMessage, PendingAttachment, PendingImage } from './types'

interface SideChatHost {
  senderOptions: ChatMessageSenderOptions
  currentAssistantName: Readonly<Ref<string>>
  currentAssistantIcon: Readonly<Ref<string>>
  toggleSkill: (id: string) => void
  selectAllSkills: () => void
  clearSkills: () => void
  verifyComputerUse: (dialog: Ref<boolean>) => Promise<boolean>
}

export const sideChatHostKey: InjectionKey<SideChatHost> = Symbol('sideChatHost')

function emptyPreview () {
  return { active: false, filePath: '', lineCount: 0, added: 0, removed: 0 }
}

// Keep only tab-owned data here. The view can unmount on every activation,
// and a stream may finish while another conversation is in the foreground.
function createSession (tabId: string) {
  return {
    currentConversationId: ref<string | null>(tabId),
    messages: ref<ChatMessage[]>([]),
    inputText: ref(''),
    focusDraft: ref(false),
    currentAuthMode: ref(shared.currentAuthMode.value),
    taggedProjectId: ref<string | null>(null),
    pendingImages: ref<PendingImage[]>([]),
    pendingFiles: ref<PendingAttachment[]>([]),
    isUploadingFiles: ref(false),
    uploadFeedback: ref(''),
    filePreview: ref(emptyPreview()),
    computerUseEnabled: ref(false),
    stagedAttachments: new Set<string>()
  }
}

const sessions = shallowReactive(new Map<string, ReturnType<typeof createSession>>())

export function sideChatSubagentSource (tabId: string) {
  const state = sessions.get(tabId)
  if (!state) return
  return { id: tabId, messages: state.messages.value, sessionId: shared.activeStreamSessionIds.get(tabId) }
}

export function appendSideChatTaskDraft (tabId: string, action: 'quote' | 'retry', text: string): boolean {
  const state = sessions.get(tabId)
  if (!state) return false
  state.inputText.value = appendSubagentDraft(state.inputText.value, action, text)
  state.focusDraft.value = true
  return true
}

function clearSideChatRequests (tabId: string) {
  shared.pendingAuthRequestsByConversation.delete(tabId)
  shared.pendingAskUserRequestsByConversation.delete(tabId)
  shared.pendingSudoPasswordRequestsByConversation.delete(tabId)
}

export function disposeSideChat (tabId: string): void {
  const state = sessions.get(tabId)
  if (!state) return
  sessions.delete(tabId)
  clearConversationSteering(tabId)
  // Revoke ownership synchronously, including pending attachment/preflight
  // reads. Never let a late event or stop acknowledgement recreate the tab.
  const sessionId = shared.activeStreamSessionIds.get(tabId)
  if (sessionId) {
    shared.activeStreamSessionIds.delete(tabId)
    shared.activeCleanups.get(sessionId)?.()
    shared.activeCleanups.delete(sessionId)
    void window.electronAPI?.stopChatStream(sessionId).catch(() => {})
  }
  if (shared.activeComputerUseConversationId.value === tabId) shared.activeComputerUseConversationId.value = null
  shared.streamingConversationIds.delete(tabId)
  clearSideChatRequests(tabId)
  shared.unreadConversationIds.delete(tabId)
  shared.codingStatusByConversation.delete(tabId)
  shared.codingDiffByConversation.delete(tabId)
  for (const file of state.pendingFiles.value) {
    if (file.temporaryId) state.stagedAttachments.add(file.temporaryId)
  }
  for (const id of state.stagedAttachments) void discardTemporary(id)
  releaseDraftQuotes(state.inputText.value)
  state.inputText.value = ''
  state.pendingFiles.value = []
  state.pendingImages.value = []
  state.messages.value.length = 0
}

export function useSideChat (tabId: string, host: SideChatHost) {
  const state = sessions.get(tabId) ?? createSession(tabId)
  sessions.set(tabId, state)
  const main = host.senderOptions
  const isLoading = computed(() => shared.streamingConversationIds.has(tabId))
  const activeStreamSessionId = computed(() => shared.activeStreamSessionIds.get(tabId))
  const computerPermissionDialogOpen = ref(false)
  const isActive = () => sessions.get(tabId) === state && workspaceStore.activeTabId.value === tabId
  const verifyComputerUse = async () => await host.verifyComputerUse(computerPermissionDialogOpen) && isActive()
  const authorization = createChatAuthorizationState({
    ...shared, messages: state.messages, currentConversationId: state.currentConversationId
  })
  const sender = createChatMessageSender({
    ...main,
    ...state,
    mainThread: main.messages,
    // Follow later main-chat project bindings without writing a tag from
    // the side composer back to the main conversation.
    targetProjectId: computed({
      get: () => state.taggedProjectId.value ?? main.targetProjectId.value,
      set: value => { state.taggedProjectId.value = value }
    }),
    isLoading,
    verifyComputerUse,
    // A private question in a room must never be posted to the room or channel.
    selectedGroupId: ref(''),
    selectedChannelBindingId: ref(''),
    resolveAssistantSpeaker: () => ({
      speakerName: host.currentAssistantName.value,
      speakerIcon: host.currentAssistantIcon.value
    }),
    getActiveCodeContext: () => null,
    getActiveTerminalContext: () => null,
    getActivePageContext: () => null,
    isDeletingConversation: () => !isActive() || main.isDeletingConversation(main.currentConversationId.value),
    setConversationTarget: () => {},
    clearPendingAskUserRequests: () => clearSideChatRequests(tabId),
    resetTransientStreamState: () => { state.filePreview.value = emptyPreview() }
  })

  const { editingMessageId, startEditMessage, cancelEditMessage, submitEdit } = createChatMessageBranching({
    t: main.t,
    messages: state.messages,
    currentConversationId: state.currentConversationId,
    conversations: shared.conversations,
    streamingConversationIds: shared.streamingConversationIds,
    sendMessage: sender.sendMessage
  })

  function changeAuthMode (value: AIExecutionAuthMode) {
    const mode = normalizeAuthMode(value, false)
    state.currentAuthMode.value = mode
    const id = activeStreamSessionId.value
    if (id) void window.electronAPI?.updateChatSessionAuthMode(id, mode).catch(() => {})
  }

  async function toggleComputerUse () {
    if (state.computerUseEnabled.value) {
      state.computerUseEnabled.value = false
      if (shared.activeComputerUseConversationId.value === tabId) await sender.stopCurrentStream()
    } else if (!shared.activeComputerUseConversationId.value && await verifyComputerUse()) {
      state.computerUseEnabled.value = true
    }
  }

  function send () {
    for (const file of state.pendingFiles.value) {
      if (file.temporaryId) state.stagedAttachments.add(file.temporaryId)
    }
    return sender.sendMessage()
  }

  return {
    ...state, ...authorization, ...sender,
    editingMessageId, startEditMessage, cancelEditMessage, submitEdit,
    ...createChatAttachmentState({ ...state, t: main.t }),
    activeStreamSessionId, isLoading, send, changeAuthMode,
    computerPermissionDialogOpen, toggleComputerUse
  }
}
