<script setup lang="ts">
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiButton from '../../ui/button/Button.vue'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { INLINE_CHAT_FILE_BYTES } from '../../../../shared/chat-attachments.js'
import { discardTemporary, prepareChatAttachment } from '../panel/attachment-state'
import { buildUploadedFilesPrompt, formatFileSize, getElectronFilePath } from '../panel/attachment-utils'
import type { PendingAttachment } from '../panel/types'
import MessageList from '../messages/MessageList.vue'
import ChatInput from './ChatInput.vue'
import ProviderModelDropdown from './ProviderModelDropdown.vue'
import type { ChatMessage, FilePreviewState } from '../types'

interface ProviderItem {
  id: string
  name: string
  models: string[]
}

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  subtitle?: string
  messages: ChatMessage[]
  allowInput?: boolean
  inputPlaceholder?: string
  providers?: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
  availableAgents?: Array<{ id: string; name: string; icon?: string }>
  selectedAgentId?: string
  isLoading?: boolean
}>(), {
  subtitle: '',
  allowInput: false,
  inputPlaceholder: '',
  providers: () => [],
  activeProviderId: '',
  selectedModel: '',
  availableAgents: () => [],
  selectedAgentId: '',
  isLoading: false
})

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'send', text: string): void
  (e: 'addAttachments', files: File[]): void
  (e: 'update:active-provider-id', id: string): void
  (e: 'update:selected-model', model: string): void
  (e: 'select', payload: { providerId: string; model: string }): void
  (e: 'update:selected-agent-id', id: string): void
}>()

const { t } = useI18n()
const inputText = ref('')
const uploading = ref(false)
const uploadFeedback = ref('')
const pendingFiles = ref<PendingAttachment[]>([])
const pendingImages = ref<Array<{ base64: string; mimeType: string }>>([])
const filePreview = computed<FilePreviewState>(() => ({
  active: false,
  filePath: '',
  lineCount: 0,
  added: 0,
  removed: 0
}))

watch(
  () => props.open,
  (open) => {
    if (open) inputText.value = ''
  }
)

function send (): void {
  const text = inputText.value.trim()
  if (uploading.value || (!text && pendingFiles.value.length === 0)) return
  const attachmentText = buildUploadedFilesPrompt(pendingFiles.value)
  emit('send', [text, attachmentText].filter(Boolean).join('\n\n'))
  inputText.value = ''
  pendingFiles.value = []
  uploadFeedback.value = ''
}

function noop (): void {}

function removeImage (index: number): void {
  pendingImages.value.splice(index, 1)
}

function removeFile (id: string): void {
  const index = pendingFiles.value.findIndex(file => file.id === id)
  if (index < 0) return
  const [removed] = pendingFiles.value.splice(index, 1)
  if (removed.temporaryId) void discardTemporary(removed.temporaryId)
}

function isTextFile (file: File): boolean {
  if (file.type.startsWith('text/')) return true
  return /\.(md|txt|json|csv|xml|html|css|js|ts|tsx|vue|py|rb|go|rs|java|c|cpp|h|hpp|sql|log)$/i.test(file.name)
}

async function handleAddAttachments (files: File[]): Promise<void> {
  if (uploading.value) return
  uploading.value = true
  uploadFeedback.value = ''
  try {
    for (const file of files) {
      try {
        if (file.size > INLINE_CHAT_FILE_BYTES || (file.size > 1024 * 1024 && isTextFile(file))) {
          pendingFiles.value.push(await prepareChatAttachment(file, t))
          continue
        }
        // Goal messages are plain text. Preserve the previous lightweight file
        // description for non-text items without converting media to base64.
        const content = isTextFile(file) ? await file.text() : ''
        pendingFiles.value.push({
          id: crypto.randomUUID(), name: file.name, filePath: getElectronFilePath(file) || '',
          fileType: file.type || 'file', fileSizeLabel: formatFileSize(file.size),
          promptContent: content.slice(0, 20000), previewText: '',
          mode: content.length > 20000 ? 'excerpt' : undefined
        })
      } catch (error) {
        uploadFeedback.value = t('chatUi.uploadAddFailed', { name: file.name, message: (error as Error).message })
      }
    }
    emit('addAttachments', files)
  } finally {
    uploading.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(open)" @close="emit('close')"><template #title v-if="open">{{ title }}</template><div v-if="open" class="goal-dialog-backdrop" @click.self="emit('close')">
      <UiDialogSurface><section class="goal-dialog" role="dialog" aria-modal="true">
        <header class="goal-dialog-head">
          <div class="goal-dialog-titleline">
            <h2>{{ title }}</h2>
            <p v-if="subtitle">{{ subtitle }}</p>
          </div>
          <div class="goal-dialog-head-controls">
            <ProviderModelDropdown
              v-if="allowInput && providers.length > 0"
              class="goal-dialog-provider"
              :providers="providers"
              :active-provider-id="activeProviderId"
              :selected-model="selectedModel"
              :title="$t('chatUi.executionProvider')"
              @update:active-provider-id="(id) => emit('update:active-provider-id', id)"
              @update:selected-model="(model) => emit('update:selected-model', model)"
              @select="(payload) => emit('select', payload)"
            />
            <slot name="header-actions" />
            <UiButton variant="ghost" size="icon-sm" type="button" class="goal-dialog-close" @click="emit('close')">×</UiButton>
          </div>
        </header>

        <div class="goal-dialog-messages">
          <slot name="messages">
            <MessageList
              :messages="messages"
              :is-loading="isLoading"
              :file-preview="filePreview"
              assistant-icon="◎"
              assistant-name="Long-Term Goal"
            />
          </slot>
        </div>

        <slot />

        <ChatInput
          v-if="allowInput"
          v-model="inputText"
          :is-loading="isLoading"
          :pending-auth-count="0"
          :pending-images="pendingImages"
          :pending-files="pendingFiles"
          :is-uploading-files="uploading"
          :upload-feedback="uploadFeedback"
          :workspace-visible="false"
          auth-mode="strict"
          :plan-mode-active="false"
          @send="send"
          @stop="noop"
          @add-attachments="handleAddAttachments"
          @remove-image="removeImage"
          @remove-file="removeFile"
          @toggle-workspace="noop"
          @update:auth-mode="noop"
          @toggle-plan-mode="noop"
          @toggle-computer-use="noop"
        />
      </section></UiDialogSurface>
    </div></UiDialogFrame>
  </Teleport>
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
  width: min(1040px, 100%);
  height: min(860px, 92vh);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)];
  overflow: hidden;
  @apply [background:var(--app-chat-canvas)];
  box-shadow: none;
}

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

.goal-dialog-provider {
  width: min(300px, 32vw);
  min-width: 180px;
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

  .goal-dialog-provider {
    width: min(220px, 42vw);
    min-width: 140px;
  }
}
</style>
