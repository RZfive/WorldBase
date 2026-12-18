<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { INLINE_CHAT_FILE_BYTES } from '../../../../shared/chat-attachments.js'
import { discardTemporary, prepareChatAttachment } from '../panel/attachment-state'
import { buildUploadedFilesPrompt, formatFileSize, getElectronFilePath, isImageAttachment, readFileAsDataUrl, MAX_IMAGE_ATTACHMENT_SIZE_BYTES } from '../panel/attachment-utils'
import type { PendingAttachment } from '../panel/types'

const props = defineProps<{ creating?: boolean; busy?: boolean }>()
const emit = defineEmits<{ send: [text: string, images?: string[]] }>()
const editor = ref<HTMLTextAreaElement>()
const fileInput = ref<HTMLInputElement>()
let disposed = false
const { t } = useI18n()
const inputText = ref('')
const uploading = ref(false)
const uploadFeedback = ref('')
const pendingFiles = ref<PendingAttachment[]>([])
const pendingImages = ref<Array<{ id: string; name: string; dataUrl: string }>>([])
const SUPPORTED_IMAGE_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i

function focus (seed?: string) {
  if (seed) inputText.value = [inputText.value.trim(), seed].filter(Boolean).join('\n')
  editor.value?.focus()
}
defineExpose({ focus })

function onEnter (event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return
  event.preventDefault()
  send()
}

function onFiles (event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length) void handleAddAttachments(Array.from(input.files))
  input.value = ''
}

function onPaste (event: ClipboardEvent) {
  if (!event.clipboardData?.files.length) return
  event.preventDefault()
  void handleAddAttachments(Array.from(event.clipboardData.files))
}

function onDrop (event: DragEvent) {
  if (!event.dataTransfer?.files.length) return
  event.preventDefault()
  void handleAddAttachments(Array.from(event.dataTransfer.files))
}

onBeforeUnmount(() => {
  disposed = true
  pendingFiles.value.forEach(file => { if (file.temporaryId) void discardTemporary(file.temporaryId) })
})

function send (): void {
  const text = inputText.value.trim()
  if (props.busy || uploading.value || (!text && pendingFiles.value.length === 0 && pendingImages.value.length === 0)) return
  const attachmentText = buildUploadedFilesPrompt(pendingFiles.value)
  const content = [text, attachmentText].filter(Boolean).join('\n\n')
  const images = pendingImages.value.map(image => image.dataUrl)
  if (images.length) emit('send', content, images)
  else emit('send', content)
  inputText.value = ''
  pendingFiles.value = []
  pendingImages.value = []
  uploadFeedback.value = ''
}

function removeImage (id: string): void {
  pendingImages.value = pendingImages.value.filter(image => image.id !== id)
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
        if (isImageAttachment(file)) {
          if (file.size > MAX_IMAGE_ATTACHMENT_SIZE_BYTES) throw new Error(t('chatUi.botDesk.imageTooLarge'))
          const dataUrl = await readFileAsDataUrl(file, t('chatUi.readFileFailed', { name: file.name }))
          if (!SUPPORTED_IMAGE_DATA_URL.test(dataUrl)) throw new Error(t('chatUi.botDesk.unsupportedImage'))
          if (disposed) break
          pendingImages.value.push({ id: crypto.randomUUID(), name: file.name, dataUrl })
          continue
        }
        if (file.size > INLINE_CHAT_FILE_BYTES || (file.size > 1024 * 1024 && isTextFile(file))) {
          const staged = await prepareChatAttachment(file, t)
          if (disposed) {
            if (staged.temporaryId) void discardTemporary(staged.temporaryId)
            break
          }
          pendingFiles.value.push(staged)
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
  } finally {
    uploading.value = false
  }
}
</script>

<template>
  <div class="bot-composer" :class="{ creating }" @dragover.prevent @drop="onDrop">
    <div v-if="pendingImages.length || pendingFiles.length || uploadFeedback" class="files">
      <UiButton v-for="image in pendingImages" :key="image.id" type="button" size="xs" variant="secondary"
        class="image-chip" :title="image.name" @click="removeImage(image.id)">
        <img :src="image.dataUrl" class="chip-thumb" alt="" /><span>{{ image.name }}</span><UiIcon name="x" />
      </UiButton>
      <UiButton v-for="file in pendingFiles" :key="file.id" type="button" size="xs" variant="secondary"
        :title="file.name" @click="removeFile(file.id)">
        <UiIcon name="file" /><span>{{ file.name }}</span><UiIcon name="x" />
      </UiButton>
      <span v-if="uploadFeedback" role="alert">{{ uploadFeedback }}</span>
    </div>
    <UiTextarea as-child>
      <textarea ref="editor" v-model="inputText" class="bot-text" :rows="creating ? 3 : 1"
        :placeholder="t(creating ? 'chatUi.botDesk.createPrompt' : 'chatUi.botDesk.askPrompt')"
        :aria-label="t(creating ? 'chatUi.newLongTermGoal' : 'chatUi.quickAdjustGoal')"
        @paste="onPaste" @keydown.enter="onEnter" />
    </UiTextarea>
    <div class="tools">
      <UiInput as-child><input ref="fileInput" type="file" style="display: none" multiple @change="onFiles"></UiInput>
      <UiButton type="button" size="icon-sm" variant="ghost" :title="t('chatUi.botDesk.attach')" :aria-label="t('chatUi.botDesk.attach')" :disabled="uploading" @click="fileInput?.click()">
        <UiIcon :name="uploading ? 'hourglass' : 'paperclip'" />
      </UiButton>
      <slot />
      <UiButton type="button" size="icon-sm" class="submit" :title="t('chatUi.botDesk.send')" :aria-label="t('chatUi.botDesk.send')"
        :disabled="busy || uploading || (!inputText.trim() && !pendingFiles.length && !pendingImages.length)" @click="send">
        <UiIcon :name="busy ? 'hourglass' : 'arrow-up'" />
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.bot-composer {
  @apply text-ui-body;
  background: var(--ui-floating, var(--app-input-bg));
  border: 1px solid var(--app-border-strong);
  border-radius: 18px;
  padding: 12px 10px 9px;
  transition: border-color .15s, box-shadow .15s;
  box-shadow: 0 3px 12px rgb(13 24 56 / 4%);
}
.bot-composer:focus-within {
  border-color: color-mix(in srgb, var(--app-accent-strong) 48%, var(--app-border));
  box-shadow: 0 0 0 3px var(--app-accent-soft);
}
.bot-composer textarea.bot-text {
  field-sizing: content; display: block; width: 100%; max-height: min(160px, 18vh);
  height: auto; min-height: 26px; padding: 1px 6px; resize: none; border: 0;
  background: none; outline: none; box-shadow: none; color: var(--app-text);
  font-size: 14px; line-height: 1.55; border-radius: 0;
}
.bot-composer.creating textarea.bot-text { min-height: 82px; }
.bot-text::placeholder { color: var(--app-text-muted); }
.tools, .files { display: flex; align-items: center; gap: 5px; }
.tools { margin-top: 7px; }
.submit { margin-left: auto; border-radius: 50%; }
.files { overflow-x: auto; margin: 0 4px 8px; }
.files span { max-width: 180px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.files [role="alert"] { color: var(--app-danger); font-size: 12px; white-space: normal; }
.image-chip { padding-left: 4px; }
.chip-thumb { width: 18px; height: 18px; border-radius: 4px; object-fit: cover; flex-shrink: 0; }
</style>
