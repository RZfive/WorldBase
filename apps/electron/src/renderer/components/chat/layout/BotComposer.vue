<script setup lang="ts">
import { inject, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import LightAppPicker from '../../lightapps/LightAppPicker.vue'
import ChatInput from './ChatInput.vue'
import type { AIExecutionAuthMode, ReasoningChoice } from '../panel/types'
import { buildUploadedFilesPrompt } from '../panel/attachment-utils'

const props = defineProps<{
  draftKey?: string
  creationPrompt?: string
  busy?: boolean
  streaming?: boolean
  saving?: boolean
  modelPicker?: InstanceType<typeof ChatInput>['$props']['modelPicker']
  authMode?: AIExecutionAuthMode
}>()
const emit = defineEmits<{
  send: [text: string, images?: string[]]
  stop: []
  selectProviderModel: [selection: { providerId: string; model: string }]
  'update:reasoning-strength': [value: ReasoningChoice]
  'update:temperature': [value: number | null]
  'update:auth-mode': [value: AIExecutionAuthMode]
}>()
const editor = ref<InstanceType<typeof ChatInput>>()
let disposed = false
const { t } = useI18n()
// Notification navigation may unmount this desk. Retain only its unsent text
// in the owning chat shell, without sharing it with another Bot or the panel.
const drafts = inject<Map<string, string> | null>('botComposerDrafts', null)
const inputText = ref(props.draftKey && drafts?.get(props.draftKey) || '')
if (props.draftKey) drafts?.delete(props.draftKey)
const uploadFeedback = ref('')

function focus (seed?: string, previousSample?: string) {
  if (seed && !inputText.value.includes(seed)) {
    const text = inputText.value.trim()
    inputText.value = text === previousSample ? seed : [text, seed].filter(Boolean).join('\n')
  }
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

onBeforeUnmount(() => {
  disposed = true
  if (props.draftKey && inputText.value) drafts?.set(props.draftKey, inputText.value)
})

function send (): void {
  if (props.busy || props.saving || picking.value) return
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
    :placeholder="creationPrompt || t('chatUi.botDesk.askPrompt')"
    :input-label="t(creationPrompt ? 'chatUi.newLongTermGoal' : 'chatUi.quickAdjustGoal')"
    :send-label="t('chatUi.botDesk.send')" :is-loading="streaming" :is-sending="busy && !streaming" :send-disabled="picking || saving"
    :upload-feedback="uploadFeedback" :has-content="!!folders.length" :force-expanded="!!folders.length"
    :model-picker="modelPicker" :auth-mode="authMode ?? 'strict'" :auth-disabled="busy || saving"
    :auth-mode-hints="{ review: t('chatUi.bot.preferences.reviewAuthHint'), auto: t('chatUi.bot.preferences.autoAuthHint') }"
    @select-provider-model="emit('selectProviderModel', $event)"
    @update:reasoning-strength="emit('update:reasoning-strength', $event)"
    @update:temperature="emit('update:temperature', $event)"
    @update:auth-mode="emit('update:auth-mode', $event)"
    @stop="emit('stop')" @send="send">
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
      <LightAppPicker v-if="!busy && !saving" surface="bot" @insert="focus" />
      <UiButton v-if="canPickFolder" type="button" size="sm" variant="ghost" class="folder-picker" :disabled="picking || busy"
        :title="t('chatUi.botDesk.pickFolder')" :aria-label="t('chatUi.botDesk.pickFolder')" @click="pickFolder">
        <UiIcon name="folder-open" /><span>{{ t('chatUi.botDesk.folderLabel') }}</span>
      </UiButton>
    </template>
  </ChatInput>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.folder-picker { flex: none; color: var(--ui-muted); }
@container composer-tools (max-width: 400px) {
  .folder-picker { padding-inline: 7px; }
  .folder-picker span { display: none; }
}
.folders { @apply flex items-center gap-1.5 px-3 pt-2.5 overflow-x-auto; }
.folders button { @apply min-w-0 max-w-full shrink-0; }
.folders span { @apply min-w-0 truncate; }
</style>
