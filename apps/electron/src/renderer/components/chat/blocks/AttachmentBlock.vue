<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'attachment' }>
}>()
</script>

<template>
  <div class="message-event-card attachment-card">
    <div class="attachment-card-header">
      <span class="attachment-card-icon"><UiIcon name="paperclip" /></span>
      <div class="attachment-card-meta">
        <div class="attachment-card-name">{{ props.block.fileName }}</div>
        <div class="attachment-card-detail">{{ props.block.fileType.toUpperCase() }} · {{ props.block.fileSizeLabel }}</div>
      </div>
    </div>
    <div v-if="props.block.previewText" class="attachment-card-preview">{{ props.block.previewText }}</div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-event-card {
  width: min(100%, var(--chat-event-card-max, 1080px));
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-dialog)];
  background: var(--ui-surface);
  box-shadow: none;
  overflow: hidden;
}

.attachment-card {
  padding: 14px 16px;
}

.attachment-card-header {
  display: flex;
  align-items: center;
  gap: 12px;
}

.attachment-card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  @apply rounded-md [background:var(--app-accent-soft)];
  flex-shrink: 0;
}

.attachment-card-meta {
  min-width: 0;
}

.attachment-card-name {
  @apply text-(--app-text-strong) font-semibold whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.attachment-card-detail {
  @apply text-ui-caption text-muted-foreground;
}

.attachment-card-preview {
  margin-top: 10px;
  @apply text-(--app-text-soft) text-ui-caption;
  line-height: 1.6;
  word-break: break-word;
}
</style>
