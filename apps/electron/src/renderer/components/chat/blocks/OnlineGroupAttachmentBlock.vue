<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import { computed, onMounted, ref } from 'vue'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'online_group_attachment' }>
}>()

const downloading = ref(false)
const previewLoading = ref(false)
const previewUrl = ref('')
const error = ref('')
const isImage = computed(() => props.block.attachment.mimeType.startsWith('image/'))

const emit = defineEmits<{
  (event: 'openImagePreview', imageUrl: string): void
}>()

function formatSize (bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function readAttachment () {
  if (!window.electronAPI?.readOnlineGroupAttachment) return null
  return window.electronAPI.readOnlineGroupAttachment(props.block.groupId, props.block.attachment.id)
}

async function loadPreview (): Promise<void> {
  if (!isImage.value || previewLoading.value || previewUrl.value) return
  previewLoading.value = true
  error.value = ''
  try {
    const data = await readAttachment()
    if (data) previewUrl.value = `data:${data.mimeType};base64,${data.dataBase64}`
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    previewLoading.value = false
  }
}

onMounted(() => {
  void loadPreview()
})

async function download (): Promise<void> {
  if (downloading.value || !window.electronAPI?.readOnlineGroupAttachment) return
  downloading.value = true
  error.value = ''
  try {
    const data = await readAttachment()
    if (!data) return
    const binary = atob(data.dataBase64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    const url = URL.createObjectURL(new Blob([bytes], { type: data.mimeType }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = data.name
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    downloading.value = false
  }
}
</script>

<template>
  <div class="online-attachment-block">
    <UiButton
      v-if="isImage && previewUrl"
      variant="ghost"
      size="row"
      class="online-attachment-preview-trigger"
      type="button"
      :aria-label="$t('chatUi.imagePreview')"
      @click="emit('openImagePreview', previewUrl)"
    >
      <img class="online-attachment-preview" :src="previewUrl" :alt="block.attachment.name" loading="lazy" />
    </UiButton>
    <p v-else-if="isImage && previewLoading" class="online-attachment-status">{{ $t('onlineGroups.imagePreviewLoading') }}</p>
    <UiButton variant="ghost" size="row" class="online-attachment-card" type="button" :disabled="downloading" @click="download">
      <span class="online-attachment-icon" aria-hidden="true"><UiIcon name="paperclip" /></span>
      <span class="online-attachment-copy">
        <strong>{{ block.attachment.name }}</strong>
        <small>{{ formatSize(block.attachment.size) }} · {{ downloading ? $t('onlineGroups.downloading') : $t('onlineGroups.download') }}</small>
      </span>
    </UiButton>
    <p v-if="error" class="online-attachment-error">{{ error }}</p>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.online-attachment-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.online-attachment-card {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  max-width: 360px;
  padding: 9px 11px;
  @apply cursor-pointer;
}
.online-attachment-card:disabled {
  opacity: 0.65;
  cursor: wait;
}
.online-attachment-preview {
  display: block;
  max-width: min(360px, 100%);
  max-height: 320px;
  object-fit: contain;
  border-radius: 10px;
}
.online-attachment-preview-trigger {
  display: block;
  max-width: min(360px, 100%);
  padding: 0;
  @apply cursor-zoom-in;
}
.online-attachment-status {
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
}
.online-attachment-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  @apply rounded-[9px] [background:var(--app-panel-muted)];
}
.online-attachment-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.online-attachment-copy strong {
  overflow: hidden;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.online-attachment-copy small {
  @apply text-(--app-text-faint) text-ui-caption;
}
.online-attachment-error {
  margin: 0;
  @apply text-(--app-danger) text-ui-caption;
}
</style>
