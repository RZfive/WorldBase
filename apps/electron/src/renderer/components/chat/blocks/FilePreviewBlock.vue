<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'file_preview' }>
  inline?: boolean
}>()

const { t } = useI18n()

const fileName = computed(() => {
  const segments = props.block.filePath.split(/[\\/]/)
  return segments[segments.length - 1] || props.block.filePath
})

const hasDelta = computed(() => props.block.added > 0 || props.block.removed > 0)

const changeLabel = computed(() => {
  if (hasDelta.value) {
    return [
      props.block.added > 0 ? `+${props.block.added}` : '',
      props.block.removed > 0 ? `-${props.block.removed}` : ''
    ].filter(Boolean).join(' ')
  }
  if (props.block.lineCount > 0) return t('chatUi.lineCount', { count: props.block.lineCount })
  return ''
})

// The whole row is the open affordance; while the write is still streaming
// the file is not ready to view, so the row stays inert.
const openTargetPath = computed(() => props.block.active ? null : props.block.filePath)
</script>

<template>
  <UiButton variant="ghost" :size="inline ? 'xs' : 'row'"
    type="button"
    :class="[inline ? 'file-preview-link' : 'file-preview-row', props.block.active ? 'running' : 'completed']"
    :title="`${props.block.filePath} · ${$t(block.active ? 'chatUi.filePreviewWriting' : 'chatUi.clickToOpenHint')}`"
    :data-file-path="openTargetPath"
    :disabled="props.block.active"
  >
    <UiIcon name="document" />
    <span v-if="!inline || block.active" class="fp-title">{{ block.active ? $t('chatUi.filePreviewWriting') : $t('chatUi.filePreviewWritten') }}</span>
    <span class="fp-detail">{{ fileName }}</span>
    <span v-if="!inline && changeLabel" class="fp-meta">{{ changeLabel }}</span>
    <UiIcon v-if="!inline && !block.active" class="fp-open" name="arrow-up-right" />
  </UiButton>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.file-preview-row {
  box-sizing: border-box;
  color: var(--app-text-muted);
  width: min(100%, var(--chat-event-card-max, 1080px));
  max-width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 32px;
  padding: 6px 9px;
  @apply cursor-pointer;
}

.file-preview-link {
  max-width: 15em;
  color: var(--app-text-muted);
}
.file-preview-link:hover:not(:disabled),
.file-preview-link:focus-visible,
.file-preview-row:hover:not(:disabled) .fp-detail,
.file-preview-row:focus-visible .fp-detail { @apply text-ui-accent; text-decoration: underline; }
.file-preview-row.running, .file-preview-link.running { color: var(--app-accent-strong); }

@container (max-width: 550px) {
  .file-preview-link { max-width: 9em; }
}
@container (max-width: 320px) {
  .file-preview-link { max-width: 7em; }
}

.fp-title {
  flex: 0 0 auto;
  max-width: 42%;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-(--app-text-strong) font-semibold;
}

.fp-meta {
  flex: 0 0 auto;
  @apply text-muted-foreground whitespace-nowrap;
  font-family: 'Fira Code', 'Cascadia Code', 'Consolas', monospace;
}

.fp-detail {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.fp-open {
  flex: 0 0 auto;
  margin-left: auto;
  @apply text-(--app-text-faint) text-ui-section;
  opacity: 0.75;
}
.file-preview-row:hover:not(:disabled) .fp-open { opacity: 1; @apply text-ui-accent; }
</style>
