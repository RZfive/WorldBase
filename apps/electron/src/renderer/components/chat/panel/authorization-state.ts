import { computed, type Ref } from 'vue'
import { isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import { isSideChatId } from '../../../../shared/conversation-metadata.js'
import { emitAuthResolution, type AuthResolutionPayload } from '../../../utils/auth-events'
import type {
  AskUserAnswerPayload,
  AskUserRequestPayload,
  AuthRequestPayload,
  BackgroundStreamState,
  ChatMessage,
  ChatMessageBlock,
  SudoPasswordRequestPayload
} from './types'

interface ChatAuthorizationStateOptions {
  currentConversationId: Ref<string | null>
  messages: Ref<ChatMessage[]>
  activeStreamSessionIds: Map<string, string>
  backgroundStreamMessages: Map<string, BackgroundStreamState>
  pendingAuthRequestsByConversation: Map<string, AuthRequestPayload[]>
  pendingSudoPasswordRequestsByConversation: Map<string, SudoPasswordRequestPayload[]>
  pendingAskUserRequestsByConversation: Map<string, AskUserRequestPayload[]>
}

/** Reviews remain accessible for intervention, but only requests waiting
 * on the user may interrupt them or contribute to the approval badge. */
export function requiresAuthDecision (request: AuthRequestPayload): boolean {
  return Boolean(request.windowsElevation) || request.reviewStatus !== 'reviewing'
}

export function visibleAuthRequest (queue: AuthRequestPayload[]): AuthRequestPayload | null {
  return queue.find(requiresAuthDecision) ?? queue[0] ?? null
}

export function createChatAuthorizationState (options: ChatAuthorizationStateOptions) {
  const {
    currentConversationId,
    messages,
    activeStreamSessionIds,
    backgroundStreamMessages,
    pendingAuthRequestsByConversation,
    pendingSudoPasswordRequestsByConversation,
    pendingAskUserRequestsByConversation
  } = options

  function resolveConversationId (request: { conversationId?: string; sessionId?: string }): string | null {
    // A closed tab has no UI to answer late host requests. A Rust question
    // may carry the native stream id rather than the renderer session id.
    if (request.conversationId) {
      if (isSideChatId(request.conversationId) && !activeStreamSessionIds.has(request.conversationId)) return null
      return request.conversationId
    }
    if (!request.sessionId) return null

    for (const [conversationId, activeSessionId] of activeStreamSessionIds.entries()) {
      if (activeSessionId === request.sessionId) return conversationId
    }
    return null
  }

  function getPendingAuthRequests (conversationId?: string | null): AuthRequestPayload[] {
    return conversationId ? pendingAuthRequestsByConversation.get(conversationId) ?? [] : []
  }

  const currentAuthQueue = computed(() => getPendingAuthRequests(currentConversationId.value))
  const currentPendingAuthCount = computed(() => currentAuthQueue.value.filter(requiresAuthDecision).length)
  const currentPendingAuthRequest = computed(() => visibleAuthRequest(currentAuthQueue.value))

  function trackPendingAuthRequest (request: AuthRequestPayload): AuthRequestPayload | null {
    const conversationId = resolveConversationId(request)
    if (!conversationId) return null

    const normalizedRequest = { ...request, conversationId }
    const currentRequests = getPendingAuthRequests(conversationId)
    // A model review can hand the same request back to the user. Keep its
    // queue position while replacing the visible status and details.
    const index = currentRequests.findIndex(item => item.requestId === request.requestId)
    const nextRequests = [...currentRequests]
    nextRequests[index < 0 ? nextRequests.length : index] = normalizedRequest
    pendingAuthRequestsByConversation.set(conversationId, nextRequests)
    return normalizedRequest
  }

  function clearPendingAuthRequest (requestId: string): void {
    removeQueuedRequest(pendingAuthRequestsByConversation, requestId)
  }

  function getPendingSudoPasswordRequests (conversationId?: string | null): SudoPasswordRequestPayload[] {
    return conversationId ? pendingSudoPasswordRequestsByConversation.get(conversationId) ?? [] : []
  }

  const currentPendingSudoPasswordCount = computed(() => {
    return getPendingSudoPasswordRequests(currentConversationId.value).length
  })
  const currentSudoPasswordRequest = computed<SudoPasswordRequestPayload | null>(() => {
    const list = getPendingSudoPasswordRequests(currentConversationId.value)
    return list[0] || null
  })

  function trackPendingSudoPasswordRequest (request: SudoPasswordRequestPayload): SudoPasswordRequestPayload | null {
    const conversationId = resolveConversationId(request)
    if (!conversationId) return null

    const normalizedRequest = { ...request, conversationId }
    const currentRequests = getPendingSudoPasswordRequests(conversationId)
    if (!currentRequests.some(item => item.requestId === normalizedRequest.requestId)) {
      pendingSudoPasswordRequestsByConversation.set(conversationId, [...currentRequests, normalizedRequest])
    }
    return normalizedRequest
  }

  function getPendingAskUserRequests (conversationId?: string | null): AskUserRequestPayload[] {
    return conversationId ? pendingAskUserRequestsByConversation.get(conversationId) ?? [] : []
  }

  const currentAskUserRequests = computed<AskUserRequestPayload[]>(() => {
    return getPendingAskUserRequests(currentConversationId.value)
  })

  function removeQueuedRequest<T extends { requestId: string }> (requestsByConversation: Map<string, T[]>, requestId: string): void {
    for (const [conversationId, requests] of requestsByConversation.entries()) {
      const nextRequests = requests.filter(item => item.requestId !== requestId)
      if (nextRequests.length === requests.length) continue

      if (nextRequests.length > 0) {
        requestsByConversation.set(conversationId, nextRequests)
      } else {
        requestsByConversation.delete(conversationId)
      }
      return
    }
  }

  function getTrackedMessageCollections (): ChatMessage[][] {
    const collections = [messages.value]
    for (const state of backgroundStreamMessages.values()) {
      if (!collections.includes(state.messages)) collections.push(state.messages)
    }
    return collections
  }

  function handleAuthRequest (request: AuthRequestPayload): void {
    if (request.purpose) {
      const conversationId = resolveConversationId(request)
      // The host owns Bot team sessions, including background runs. They
      // have no renderer stream. The host retracts the card on session end.
      const active = conversationId && activeStreamSessionIds.get(conversationId)
      const botTeam = request.purpose === 'team_package' && isBotWorkspaceId(conversationId) && !active
      if (!conversationId || !request.sessionId || (!botTeam && active !== request.sessionId)) {
        window.electronAPI?.respondAuth(request.requestId, false)
        return
      }
    }
    if (!trackPendingAuthRequest(request)) {
      if (request.windowsElevation || isSideChatId(request.conversationId)) {
        window.electronAPI?.respondAuth(request.requestId, false)
        return
      }
      console.warn('[chat] Ignoring auth request that could not be routed to a conversation', request)
    }
  }

  function applyAuthResolution (requestId: string, approved: boolean): void {
    clearPendingAuthRequest(requestId)
    for (const chatMessages of getTrackedMessageCollections()) {
      for (const message of chatMessages) {
        if (!Array.isArray(message.blocks)) continue
        const block = message.blocks.find((item): item is Extract<ChatMessageBlock, { kind: 'auth_request' }> => {
          return item.kind === 'auth_request' && item.requestId === requestId
        })
        if (!block) continue
        block.status = approved ? 'approved' : 'denied'
        return
      }
    }
  }

  function handleAuthResolution (payload: AuthResolutionPayload): void {
    applyAuthResolution(payload.requestId, payload.approved)
  }

  function respondToAuthRequest (requestId: string, approved: boolean): void {
    // Manual and model responses can race. Only the host knows which won.
    const waitForHost = [...pendingAuthRequestsByConversation.values()].some(requests => {
      return requests.some(request => request.requestId === requestId &&
        (request.purpose !== undefined || request.reviewStatus !== undefined))
    })
    if (!waitForHost) emitAuthResolution({ requestId, approved })
    window.electronAPI?.respondAuth(requestId, approved)
  }

  function handleSudoPasswordRequest (request: SudoPasswordRequestPayload): void {
    if (!trackPendingSudoPasswordRequest(request)) {
      window.electronAPI?.respondSudoPassword(request.requestId, null)
    }
  }

  function respondToSudoPasswordRequest (requestId: string, password: string | null): void {
    removeQueuedRequest(pendingSudoPasswordRequestsByConversation, requestId)
    window.electronAPI?.respondSudoPassword(requestId, password)
  }

  function resolveAskUserConversationId (request: AskUserRequestPayload): string | null {
    if (request.conversationId || request.sessionId) return resolveConversationId(request)
    return currentConversationId.value
  }

  function handleAskUserRequest (request: AskUserRequestPayload): void {
    const conversationId = resolveAskUserConversationId(request)
    if (!conversationId) {
      window.electronAPI?.respondAskUser(request.requestId, null)
      return
    }

    const normalizedRequest = { ...request, conversationId }
    const currentRequests = getPendingAskUserRequests(conversationId)
    if (!currentRequests.some(item => item.requestId === normalizedRequest.requestId)) {
      pendingAskUserRequestsByConversation.set(conversationId, [...currentRequests, normalizedRequest])
    }
  }

  /** The host settled the tool call without this panel's answers (abort,
      timeout, window gone). Drop the panel — answering it would write into
      the void. */
  function handleAskUserCancellation (requestId: string): void {
    removeQueuedRequest(pendingAskUserRequestsByConversation, requestId)
  }

  /** A stream reached its terminal state, so no pending panel of this
      conversation can still be answered by the model. */
  function clearPendingRequests (conversationId?: string | null): void {
    if (!conversationId) return
    pendingAuthRequestsByConversation.delete(conversationId)
    pendingSudoPasswordRequestsByConversation.delete(conversationId)
    pendingAskUserRequestsByConversation.delete(conversationId)
  }

  function respondToAskUserRequest (requestId: string, answers: AskUserAnswerPayload[] | null): void {
    removeQueuedRequest(pendingAskUserRequestsByConversation, requestId)
    window.electronAPI?.respondAskUser(requestId, answers)
  }

  return {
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
  }
}
