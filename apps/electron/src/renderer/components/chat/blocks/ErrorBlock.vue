<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'error' }>
}>()
</script>

<template>
  <div class="execution-error" role="alert">
    <UiIcon name="alert" class="error-icon" />
    <div class="error-text">
      <span class="error-title">{{ $t('chatUi.executionError') }}</span>
      <span class="error-message">{{ props.block.message }}</span>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.execution-error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: min(100%, var(--chat-event-card-max, 1080px));
  padding: 5px 7px;
  @apply text-ui-body text-muted-foreground;
}

.error-icon {
  margin-top: 3px;
  color: var(--app-danger);
  font-size: 14px;
}

.error-text {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  min-width: 0;
}

.error-title {
  @apply font-semibold text-foreground;
}

.error-message {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
