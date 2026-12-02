<script setup lang="ts">
import { computed, inject, ref, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatRoomHandoffMessage } from '../../../../shared/group-mentions'
import { renderMarkdown } from '../markdown'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'group_peer_message' }>
}>()

const { t } = useI18n()
const chatMentionNames = inject<Readonly<Ref<string[]>>>('chatMentionNames', ref([]))
const msg = computed(() => props.block.peerMessage)
const isHandoff = computed(() => msg.value.kind === 'handoff')
const requestHtml = computed(() => renderMarkdown(msg.value.request))
const handoffHtml = computed(() => renderMarkdown(
  formatRoomHandoffMessage(msg.value.toAgentName, msg.value.request),
  { mentionNames: [...chatMentionNames.value, msg.value.toAgentName] }
))
const responseHtml = computed(() => renderMarkdown(msg.value.response || (msg.value.status === 'pending' ? t('chatUi.groupPeerPending') : t('chatUi.groupPeerNoReply'))))
const statusLabel = computed(() => {
  if (msg.value.status === 'completed') return t('chatUi.groupStatusCompleted')
  if (msg.value.status === 'failed') return t('chatUi.groupStatusFailed')
  if (msg.value.status === 'timeout') return t('chatUi.groupStatusFailed')
  if (msg.value.status === 'rejected') return t('chatUi.groupStatusFailed')
  return t(isHandoff.value ? 'chatUi.groupStatusQueued' : 'chatUi.groupStatusRunning')
})
</script>

<template>
  <div v-if="isHandoff" class="peer-mention-message">
    <div class="markdown-body peer-message-turn-body" v-html="handoffHtml" />
    <p v-if="msg.error" class="peer-message-error">{{ msg.error }}</p>
  </div>
  <section v-else class="peer-message-card" :class="msg.status">
    <div class="peer-message-header">
      <span class="peer-message-badge">{{ $t('chatUi.groupPeerLabel') }}</span>
      <span class="peer-message-route">{{ msg.fromAgentName }} → {{ msg.toAgentName }}</span>
      <span class="peer-message-status" :data-status="msg.status">{{ statusLabel }}</span>
    </div>
    <div class="peer-message-exchange">
      <div class="peer-message-turn">
        <div class="peer-message-turn-label">{{ msg.fromAgentName }}</div>
        <div class="markdown-body peer-message-turn-body" v-html="requestHtml" />
      </div>
      <div v-if="msg.response || msg.status !== 'pending'" class="peer-message-turn response">
        <div class="peer-message-turn-label">{{ msg.toAgentName }}</div>
        <div class="markdown-body peer-message-turn-body" v-html="responseHtml" />
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.peer-mention-message {
  width: 100%;
}
.peer-mention-message .peer-message-turn-body {
  font-size: inherit;
  line-height: inherit;
}
.peer-message-card {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  @apply rounded-sm;
  background: var(--app-panel-2, var(--app-panel));
  @apply text-foreground;
}
.peer-message-card.failed,
.peer-message-card.timeout,
.peer-message-card.rejected {
  border-color: color-mix(in srgb, #b25a1e 40%, var(--app-border));
}
.peer-message-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.peer-message-badge {
  @apply text-ui-caption;
  font-weight: 800;
  letter-spacing: normal;
  @apply uppercase text-(--app-accent-strong);
}
.peer-message-route {
  @apply text-ui-caption font-bold text-(--app-text-strong);
}
.peer-message-error { @apply text-(--app-danger) text-ui-caption; overflow-wrap: anywhere; }
.peer-message-status {
  @apply text-ui-caption text-muted-foreground;
}
.peer-message-status[data-status="completed"] { @apply text-[#2f7a4a]; }
.peer-message-exchange {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.peer-message-turn {
  padding: 8px 0 0;
  border-top: 1px solid var(--app-border);
}
.peer-message-turn.response {
  border-top-color: color-mix(in srgb, var(--app-accent) 25%, var(--app-border));
}
.peer-message-turn-label {
  @apply text-ui-caption font-bold text-(--app-accent-strong);
  margin-bottom: 4px;
}
.peer-message-turn-body {
  @apply text-ui-caption;
  line-height: 1.55;
}
</style>
