<script setup lang="ts">
import { computed } from 'vue'
import { canvasWorkspaceId, type CanvasAgentTodo } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import AuthPermissionPanel from '../components/chat/layout/AuthPermissionPanel.vue'
import AskUserPanel from '../components/chat/layout/AskUserPanel.vue'
import PinnedTodoPanel from '../components/chat/layout/PinnedTodoPanel.vue'
import { createAttentionAccordion, type AttentionPanelId } from '../components/chat/panel/attention-accordion'
import { sharedChatPanelState } from '../components/chat/panel/shared-state'
import type { AskUserAnswerPayload } from '../components/chat/panel/types'

const props = defineProps<{ projectId: string; todos: CanvasAgentTodo[]; running: boolean }>()
const conversationId = computed(() => canvasWorkspaceId(props.projectId))
const authRequests = computed(() => sharedChatPanelState.pendingAuthRequestsByConversation.get(conversationId.value) ?? [])
const questions = computed(() => sharedChatPanelState.pendingAskUserRequestsByConversation.get(conversationId.value) ?? [])
const { expandedPanel, togglePanel } = createAttentionAccordion(() => {
  const panels: AttentionPanelId[] = []
  if (authRequests.value.length) panels.push('auth')
  if (questions.value.length) panels.push('ask')
  if (props.todos.length) panels.push('todo')
  return panels
}, () => JSON.stringify([authRequests.value.map(request => request.requestId), questions.value.map(request => request.requestId), Boolean(props.todos.length)]))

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
    <AuthPermissionPanel v-if="authRequests[0]" :request="authRequests[0]" :pending-count="authRequests.length"
      :expanded="expandedPanel === 'auth'" @toggle="togglePanel('auth')"
      @respond="respondToAuth" />
    <AskUserPanel v-if="questions.length" :requests="questions" :expanded="expandedPanel === 'ask'"
      @toggle="togglePanel('ask')" @submit="respondToQuestion" @cancel="id => respondToQuestion(id, null)" />
    <PinnedTodoPanel v-if="todos.length" :items="todos" :is-loading="running"
      :expanded="expandedPanel === 'todo'" @toggle="togglePanel('todo')" />
  </div>
</template>

<style scoped>
.canvas-agent-attention { display: grid; flex: none; gap: 4px; --chat-message-gutter: 0px; }
</style>
