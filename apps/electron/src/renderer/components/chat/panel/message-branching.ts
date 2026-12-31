import { ref, type Ref } from 'vue'
import { isCompanionThread } from '../../../../shared/companion'
import type { ComposerTranslation } from 'vue-i18n'
import { createContentBlock, generateId } from './message-blocks'
import { getMessageTextContent } from './message-runtime'
import { chatSnapshot } from './chat-snapshot'
import { createWorkspaceTabId } from '../../workspace/tab-registry'
import { isConversationOnlyTab } from '../../workspace/workspace-store'
import type { PreparedUserMessage, SendMessageOptions } from './message-sender'
import type { ChatMessage, ChatMessageBlock, ConversationSummary } from './types'

/** One-shot interactive blocks that have no meaning in a copied branch (PRD R6). */
const DROPPED_BLOCK_KINDS = new Set(['auth_request', 'sudo_password_request'])

/** Preserve files and paths without reconnecting the source's live tabs or terminal session. */
function forkWorkspace (source?: ConversationWorkspaceState): ConversationWorkspaceState | undefined {
  if (!source?.tabs) return source
  let activeTabId: string | null = null
  const tabs = source.tabs.filter(tab => !isConversationOnlyTab(tab.kind) && tab.kind !== 'coding-diff').map(tab => {
    const id = createWorkspaceTabId(tab.kind)
    if (tab.id && tab.id === source.activeTabId) activeTabId = id
    const state = tab.kind === 'terminal' ? { cwd: tab.state?.cwd } : tab.state
    return { ...tab, id, state }
  })
  return { ...source, tabs, activeTabId }
}

/**
 * Backfill stable ids onto legacy messages that predate message identity.
 * Runs in-memory on every conversation load; ids persist on the next save so
 * branching (which anchors on ids) works on old conversations too.
 */
export function ensureMessageIds (messages: ChatMessage[]): ChatMessage[] {
  for (const message of messages) {
    if (!message.id) {
      message.id = generateId()
    }
  }
  return messages
}

export type EditResendMode = 'fork' | 'inplace'

interface ChatMessageBranchingOptions {
  t: ComposerTranslation
  messages: Ref<ChatMessage[]>
  currentConversationId: Ref<string | null>
  conversations: Ref<ConversationSummary[]>
  streamingConversationIds: Set<string>
  navigationVersion?: Ref<number>
  getPendingConversationSave?: (id: string) => Promise<void> | undefined
  isDeletingConversation?: (id: string) => boolean
  /** Omitted in temporary chats, which can edit in place but never create a saved fork. */
  loadConversation?: (conversationId: string) => Promise<void>
  loadConversations?: () => Promise<void>
  sendMessage: (prepared?: PreparedUserMessage, options?: SendMessageOptions) => Promise<void>
}

/**
 * Message-level branching (PRD docs/archive/design/message-fork-edit-prd.md): fork a new
 * conversation from any user message, or edit a sent user message and resend
 * it - either as a fork (source preserved) or in place (tail truncated).
 */
export function createChatMessageBranching (options: ChatMessageBranchingOptions) {
  const {
    t,
    messages,
    currentConversationId,
    conversations,
    streamingConversationIds,
    navigationVersion,
    getPendingConversationSave,
    isDeletingConversation,
    loadConversation,
    loadConversations,
    sendMessage
  } = options

  /** Message id currently open in the inline editor, if any. */
  const editingMessageId = ref<string | null>(null)
  const pendingForks = new Set<string>()

  function isMessageBranchable (message: ChatMessage): boolean {
    return message.role === 'user' && Boolean(message.id)
  }

  function isBranchingBlocked (): boolean {
    const conversationId = currentConversationId.value
    return !conversationId || streamingConversationIds.has(conversationId) || !!isDeletingConversation?.(conversationId)
  }

  function resolveMessageIndexById (messageId: string): number {
    return messages.value.findIndex(message => message.id === messageId)
  }

  /** Editable text for the inline editor: the model-visible text of the message. */
  function getMessageEditableText (message: ChatMessage): string {
    return getMessageTextContent(message.content)
  }

  function startEditMessage (messageId: string): void {
    if (isBranchingBlocked()) return
    const index = resolveMessageIndexById(messageId)
    if (index < 0 || !isMessageBranchable(messages.value[index])) return
    editingMessageId.value = messageId
  }

  function cancelEditMessage (): void {
    editingMessageId.value = null
  }

  /** A message fork ends at a user turn. A title-menu fork includes the final reply. */
  function forkFromMessage (messageId: string): Promise<string | null> {
    return messageId ? forkHistory(messageId) : Promise.resolve(null)
  }

  function forkConversation (): Promise<string | null> {
    return forkHistory(null)
  }

  async function forkHistory (messageId: string | null): Promise<string | null> {
    const sourceId = currentConversationId.value
    if (!sourceId || isCompanionThread(sourceId) || !messages.value.length || isBranchingBlocked() || pendingForks.has(sourceId)) return null
    if (!window.electronAPI || !loadConversation || !loadConversations) return null

    const version = navigationVersion?.value
    const displayed = messages.value
    const count = displayed.length
    const stillCurrent = () => currentConversationId.value === sourceId && navigationVersion?.value === version &&
      displayed === messages.value && displayed.length === count && !isBranchingBlocked()

    pendingForks.add(sourceId)
    try {
      // The final reply may still be queued behind a streaming checkpoint.
      const pending = getPendingConversationSave?.(sourceId)
      if (pending) await pending
      if (!stillCurrent()) return null
      const source = await window.electronAPI.getConversation(sourceId)
      if (!stillCurrent() || !source?.messages.length || source.id !== sourceId) return null

      // Legacy ids can exist only in the loaded view. Reuse those identities
      // on the copy without writing back to the source or copying live blocks.
      const history = source.messages as ChatMessage[]
      const savedId = (message: ChatMessage, index: number) => {
        if (message.id) return message.id
        const visible = displayed[index]
        if (history.length === count && visible.role === message.role &&
          getMessageTextContent(visible.content) === getMessageTextContent(message.content)) return visible.id
      }
      const end = messageId === null ? history.length - 1 : history.findIndex((message, i) => savedId(message, i) === messageId)
      if (end < 0 || (messageId !== null && history[end].role !== 'user')) return null
      const copied = history.slice(0, end + 1).map((message, index) => ({
        ...message,
        id: savedId(message, index) || generateId(),
        blocks: message.blocks?.filter(block => !DROPPED_BLOCK_KINDS.has(block.kind))
      }))

      const newId = generateId()
      const now = new Date().toISOString()
      // Older histories can have a closed folder whose membership survives
      // only in the catalog. Copy its identity without granting folder access.
      const catalog = conversations.value.find(row => row.id === sourceId)
      const saved = await window.electronAPI.saveConversation(chatSnapshot({
        id: newId,
        title: `${source.title} · ${t('chatUi.forkTitleSuffix')}`,
        messages: copied,
        createdAt: now,
        updatedAt: now,
        manualTitle: true,
        authMode: source.authMode === 'full' ? 'review' : source.authMode,
        providerId: source.providerId,
        selectedModel: source.selectedModel,
        reasoningStrength: source.reasoningStrength,
        persistentReasoning: source.persistentReasoning,
        temperature: source.temperature,
        projectId: source.projectId ?? catalog?.projectId,
        targetProjectId: source.targetProjectId,
        workspaceRootPath: source.workspaceRootPath ?? catalog?.workspaceRootPath,
        workspaceRootName: source.workspaceRootName ?? catalog?.workspaceRootName,
        agentId: source.agentId,
        // Forks are plain conversations. Group/channel identity belongs to the source.
        documentWorkspace: source.documentWorkspace,
        folderWorkspace: source.folderWorkspace,
        workspace: forkWorkspace(source.workspace),
        forkedFromConversationId: sourceId,
        forkedFromMessageId: copied[end].id,
        rootConversationId: source.rootConversationId ?? sourceId,
        forkDepth: (source.forkDepth ?? 0) + 1,
        forkedAt: now
      }))
      if (!saved.success) return null
      await loadConversations()
      // Keep a saved fork discoverable without overriding a later navigation.
      if (!stillCurrent()) return null
      await loadConversation(newId)
      return currentConversationId.value === newId ? newId : null
    } finally {
      pendingForks.delete(sourceId)
    }
  }

  /**
   * Build the prepared resend from an edited text, preserving images and
   * display-only blocks. The block layout mirrors a fresh send: the edited text
   * gets its own content block and the images get a second one. Putting the
   * edited text into a single images-only content block used to keep the image
   * but drop the text from the resent bubble.
   */
  function buildPreparedFromEdited (original: ChatMessage, editedText: string): PreparedUserMessage {
    const imageParts = Array.isArray(original.content)
      ? original.content.filter(part => part.type === 'image_url' && part.image_url)
      : []

    const content = imageParts.length > 0
      ? [{ type: 'text', text: editedText }, ...imageParts]
      : editedText

    // Keep display-only blocks (attachments); rebuild the text + image blocks.
    const blocks: ChatMessageBlock[] = [createContentBlock(editedText)]
    for (const block of original.blocks || []) {
      if (block.kind !== 'content') blocks.push(block)
    }
    if (imageParts.length > 0) {
      blocks.push(createContentBlock(imageParts))
    }

    return {
      id: original.id || generateId(),
      content: content as ChatMessage['content'],
      blocks,
      text: editedText
    }
  }

  /**
   * Apply an edit and resend: 'fork' keeps the source conversation and runs
   * the edited message in a new branch; 'inplace' truncates the current
   * conversation at the anchor and reruns there.
   */
  async function submitEdit (messageId: string, editedText: string, mode: EditResendMode): Promise<void> {
    const trimmed = editedText.trim()
    if (!trimmed) return
    if (isBranchingBlocked()) return

    const anchorIndex = resolveMessageIndexById(messageId)
    if (anchorIndex < 0) return
    const original = messages.value[anchorIndex]
    if (!isMessageBranchable(original)) return

    editingMessageId.value = null
    const prepared = buildPreparedFromEdited(original, trimmed)

    if (mode === 'fork') {
      // The fork includes the original anchor. Keep it until the resend is accepted.
      const newId = await forkFromMessage(messageId)
      if (!newId || newId !== currentConversationId.value) return
      const lastMessage = messages.value[messages.value.length - 1]
      if (lastMessage?.id !== messageId) return
      await sendMessage(prepared, { replaceFrom: lastMessage })
      return
    }

    // In-place: destructive, confirm first. File/command side effects that
    // already happened in the truncated tail are NOT rolled back.
    const conversationId = currentConversationId.value
    if (!conversationId) return
    const removedCount = messages.value.length - anchorIndex
    const replyCount = messages.value.slice(anchorIndex + 1).filter(message => message.role === 'assistant').length
    if (!window.confirm(t('chatUi.editInPlaceConfirm', { messages: removedCount, replies: replyCount }))) {
      return
    }

    await sendMessage(prepared, { replaceFrom: original })
  }

  /** Number of direct forks of a conversation (sidebar badge, PRD R2). */
  function getConversationForkCount (conversationId: string | null | undefined): number {
    if (!conversationId) return 0
    return conversations.value.filter(conversation => conversation.forkedFromConversationId === conversationId).length
  }

  return {
    editingMessageId,
    cancelEditMessage,
    forkConversation,
    forkFromMessage,
    getConversationForkCount,
    getMessageEditableText,
    isBranchingBlocked,
    isMessageBranchable,
    resolveMessageIndexById,
    startEditMessage,
    submitEdit
  }
}
