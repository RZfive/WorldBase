<script setup lang="ts">
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'error' }>
}>()
</script>

<template>
  <div class="message-event-card error-event-card" role="alert">
    <div class="error-title">{{ $t('chatUi.executionError') }}</div>
    <div class="error-message">{{ props.block.message }}</div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-event-card {
  width: min(100%, var(--chat-event-card-max, 1080px));
  @apply rounded-[var(--ui-radius-control)];
  overflow: hidden;
}

.error-event-card {
  padding: 14px 16px;
  border: 1px solid rgba(239, 68, 68, 0.28);
  background: var(--ui-surface);
  box-shadow: none;
}

.error-title {
  @apply text-ui-caption font-bold text-[#b91c1c];
}

.error-message {
  margin-top: 6px;
  @apply text-ui-caption;
  line-height: 1.55;
  @apply text-[#7f1d1d];
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
