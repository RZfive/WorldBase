<script setup lang="ts">
import { computed, watch } from 'vue'
import { canvasWorkspaceId, type CanvasAgentTodo } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import ChatAttentionPanel from '../components/chat/layout/ChatAttentionPanel.vue'
import { sharedChatPanelState } from '../components/chat/panel/shared-state'
import { requiresAuthDecision, visibleAuthRequest } from '../components/chat/panel/authorization-state'
import type { AskUserAnswerPayload } from '../components/chat/panel/types'

const props = defineProps<{ projectId: string; todos: CanvasAgentTodo[]; running: boolean }>()
const emit = defineEmits<{ attention: [] }>()
const conversationId = computed(() => canvasWorkspaceId(props.projectId))
const authRequests = computed(() => sharedChatPanelState.pendingAuthRequestsByConversation.get(conversationId.value) ?? [])
const manualAuth = computed(() => authRequests.value.filter(requiresAuthDecision))
const questions = computed(() => sharedChatPanelState.pendingAskUserRequestsByConversation.get(conversationId.value) ?? [])

watch([() => manualAuth.value[0]?.requestId, () => questions.value[0]?.requestId], ([auth, question]) => {
  if (auth || question) emit('attention')
}, { immediate: true })

function respondToQuestion (requestId: string, answers: AskUserAnswerPayload[] | null) {
  const remaining = questions.value.filter(request => request.requestId !== requestId)
  if (remaining.length) sharedChatPanelState.pendingAskUserRequestsByConversation.set(conversationId.value, remaining)
  else sharedChatPanelState.pendingAskUserRequestsByConversation.delete(conversationId.value)
  window.electronAPI?.respondAskUser(requestId, answers)
}

function respondToAuth (requestId: string, approved: boolean) {
  window.electronAPI?.respondAuth(requestId, approved)
}
</script>

<template>
  <div v-if="authRequests.length || questions.length || todos.length" class="canvas-agent-attention" aria-live="polite">
    <ChatAttentionPanel :requests="questions" :items="todos" :is-loading="running"
      :auth-request="visibleAuthRequest(authRequests)" :auth-count="manualAuth.length" @respond-auth="respondToAuth"
      @submit="respondToQuestion" @cancel="id => respondToQuestion(id, null)" />
  </div>
</template>

<style scoped>
@reference '../../tailwind.css';
.canvas-agent-attention { @apply grid flex-none min-w-0; grid-template-columns: minmax(0, 1fr); }
</style>
