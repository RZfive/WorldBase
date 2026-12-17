<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import MessageList from '../messages/MessageList.vue'
import type { ChatMessage, FilePreviewState } from '../types'

defineProps<{
  open: boolean
  title: string
  subtitle?: string
  messages: ChatMessage[]
  compact?: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const filePreview: FilePreviewState = { active: false, filePath: '', lineCount: 0, added: 0, removed: 0 }
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame :escape-dismiss="true" :open="Boolean(open)" @close="emit('close')"><template #title v-if="open">{{ title }}</template><div v-if="open" class="goal-dialog-backdrop" @click.self="emit('close')">
      <UiDialogSurface><section class="goal-dialog" :class="{ compact }" role="dialog" aria-modal="true">
        <header class="goal-dialog-head">
          <div class="goal-dialog-titleline">
            <h2>{{ title }}</h2>
            <p v-if="subtitle">{{ subtitle }}</p>
          </div>
          <div class="goal-dialog-head-controls">
            <slot name="header-actions" />
            <UiButton variant="ghost" size="icon-sm" type="button" class="goal-dialog-close" :aria-label="$t('common.close')" @click="emit('close')"><UiIcon name="x" /></UiButton>
          </div>
        </header>

        <div class="goal-dialog-messages">
          <slot name="messages">
            <MessageList
              :messages="messages"
              :is-loading="false"
              :file-preview="filePreview"
              assistant-icon="svg:bot"
              assistant-name="Bot"
            />
          </slot>
        </div>

        <slot />

      </section></UiDialogSurface>
    </div></UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.goal-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.42);
}

.goal-dialog {
  width: min(830px, 100%);
  height: min(800px, 88vh);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  grid-auto-rows: auto;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)];
  overflow: hidden;
  @apply [background:var(--app-chat-canvas)];
  box-shadow: none;
}

.goal-dialog.compact { width: min(530px, 100%); height: auto; max-height: 88vh; overflow-y: auto; grid-template-rows: auto auto; }
.goal-dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 50px;
  padding: 9px 12px 9px 16px;
  border-bottom: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-panel) 96%, transparent);
}

.goal-dialog-titleline {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex: 1 1 auto;
}

.goal-dialog-head h2 {
  margin: 0;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-body;
  letter-spacing: normal;
}

.goal-dialog-head p {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-muted-foreground text-ui-caption;
}

.goal-dialog-head-controls {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: 0 0 auto;
  min-width: 0;
}

.goal-dialog-close {
  width: 30px;
  flex: 0 0 auto;
  @apply cursor-pointer;
}

.goal-dialog-messages {
  display: flex;
  min-height: 0;
  overflow: hidden;
  --chat-message-gutter: 18px;
}

.goal-dialog-messages :deep(.message-date-divider) { display: none; }
.goal-dialog-messages :deep(.chat-messages) {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
}

@media (max-width: 760px) {
  .goal-dialog-head {
    align-items: flex-start;
  }

  .goal-dialog-titleline {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }
}
</style>
