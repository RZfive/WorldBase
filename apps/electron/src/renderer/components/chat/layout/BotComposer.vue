<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import ChatInput from './ChatInput.vue'
import { buildUploadedFilesPrompt } from '../panel/attachment-utils'

const props = defineProps<{ creating?: boolean; busy?: boolean; pickerOpen?: boolean }>()
const emit = defineEmits<{ send: [text: string, images?: string[]] }>()
const editor = ref<InstanceType<typeof ChatInput>>()
let disposed = false
const { t } = useI18n()
const inputText = ref('')
const uploadFeedback = ref('')

function focus (seed?: string) {
  if (seed) inputText.value = [inputText.value.trim(), seed].filter(Boolean).join('\n')
  editor.value?.focus()
}
const folders = ref<string[]>([])
const picking = ref(false)
const canPickFolder = typeof window.electronAPI?.pickBotExtraFolder === 'function'
async function pickFolder () {
  if (!canPickFolder || picking.value) return
  picking.value = true
  uploadFeedback.value = ''
  try {
    const path = await window.electronAPI!.pickBotExtraFolder()
    if (disposed || !path || folders.value.includes(path)) return
    folders.value.push(path)
    focus()
  } catch (error) {
    uploadFeedback.value = t('chatUi.bot.preferences.extraFolderPickFailed', { error: (error as Error).message })
  } finally {
    picking.value = false
  }
}
defineExpose({ focus, pickFolder })

onBeforeUnmount(() => { disposed = true })

function send (): void {
  if (props.busy || picking.value) return
  const attachments = editor.value?.getAttachments()
  const images = attachments?.images.map(image => image.base64) || []
  const text = inputText.value.trim()
  // Choosing a directory only supplies a path. Access requires confirmation.
  const foldersText = folders.value.map(path => t('chatUi.botDesk.folderContext', { path: JSON.stringify(path) }))
  const content = [text, ...foldersText, buildUploadedFilesPrompt(attachments?.files || [])].filter(Boolean).join('\n\n')
  if (!content && !images.length) return
  if (images.length) emit('send', content, images)
  else emit('send', content)
  editor.value?.clearAttachments()
  inputText.value = ''
  folders.value = []
  uploadFeedback.value = ''
}
</script>

<template>
  <ChatInput ref="editor" v-model="inputText" class="bot-composer" embedded attachments attachment-policy="bot"
    :placeholder="t(creating ? 'chatUi.botDesk.createPrompt' : 'chatUi.botDesk.askPrompt')"
    :input-label="t(creating ? 'chatUi.newLongTermGoal' : 'chatUi.quickAdjustGoal')"
    :send-label="t('chatUi.botDesk.send')" :is-sending="busy" :send-disabled="picking"
    :upload-feedback="uploadFeedback" :has-content="!!folders.length" :force-expanded="!!folders.length || pickerOpen"
    @send="send">
    <template #context>
      <div v-if="folders.length" class="folders">
        <UiButton v-for="path in folders" :key="path" type="button" size="xs" variant="secondary"
          :title="path" :aria-label="t('chatUi.bot.preferences.extraFolderRemove') + ' ' + path"
          @click="folders = folders.filter(item => item !== path)">
          <UiIcon name="folder-open" /><span>{{ path }}</span><UiIcon name="x" />
        </UiButton>
      </div>
    </template>
    <template #execution-controls>
      <UiButton v-if="canPickFolder" type="button" size="sm" variant="ghost" class="folder-picker" :disabled="picking || busy"
        :title="t('chatUi.botDesk.pickFolder')" :aria-label="t('chatUi.botDesk.pickFolder')" @click="pickFolder">
        <UiIcon name="folder-open" /><span>{{ t('chatUi.botDesk.folderLabel') }}</span>
      </UiButton>
      <slot />
    </template>
  </ChatInput>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.folder-picker { color: var(--ui-muted); }
@container composer-tools (max-width: 300px) {
  .folder-picker { padding-inline: 7px; }
  .folder-picker span { display: none; }
}
.folders { @apply flex items-center gap-1.5 px-3 pt-2.5 overflow-x-auto; }
.folders button { @apply min-w-0 max-w-full shrink-0; }
.folders span { @apply min-w-0 truncate; }
</style>
