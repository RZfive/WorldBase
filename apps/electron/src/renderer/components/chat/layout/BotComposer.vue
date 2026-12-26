<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import LightAppPicker from '../../lightapps/LightAppPicker.vue'
import type { AppActionSelection } from '../../lightapps/action-ref'
import { botApplicationInstruction } from '../../../../shared/bot-application-actions'
import ChatInput from './ChatInput.vue'
import type { AIExecutionAuthMode, ReasoningChoice } from '../panel/types'
import { buildUploadedFilesPrompt } from '../panel/attachment-utils'

export interface BotComposerDraft {
  text: string
  actions: AppActionSelection[]
}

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
const { t, locale } = useI18n()
// Keep unsent text and app references in this Bot's draft when navigating away.
const drafts = inject<Map<string, BotComposerDraft> | null>('botComposerDrafts', null)
const draft = props.draftKey ? drafts?.get(props.draftKey) : undefined
const inputText = ref(draft?.text ?? '')
const actions = ref<AppActionSelection[]>(draft?.actions ?? [])
const actionPickerOpen = ref(false)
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
const hasContext = computed(() => folders.value.length > 0 || actions.value.length > 0)
function addAction (_text: string, selection?: AppActionSelection) {
  if (!selection || props.busy || props.saving) return
  if (!actions.value.some(item => item.appId === selection.appId && item.capabilityId === selection.capabilityId)) {
    actions.value.push(selection)
  }
  focus()
}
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
  if (props.draftKey && (inputText.value || actions.value.length)) {
    drafts?.set(props.draftKey, { text: inputText.value, actions: actions.value })
  }
})

function send (): void {
  if (props.busy || props.saving || picking.value) return
  const attachments = editor.value?.getAttachments()
  const images = attachments?.images.map(image => image.base64) || []
  const text = inputText.value.trim()
  const instructions = actions.value.map(({ appId, capabilityId }) =>
    botApplicationInstruction(appId, capabilityId, locale.value.startsWith('zh'))).join('\n')
  // Choosing a directory only supplies a path. Access requires confirmation.
  const foldersText = folders.value.map(path => t('chatUi.botDesk.folderContext', { path: JSON.stringify(path) }))
  const content = [text, instructions, ...foldersText, buildUploadedFilesPrompt(attachments?.files || [])].filter(Boolean).join('\n\n')
  if (!content && !images.length) return
  if (images.length) emit('send', content, images)
  else emit('send', content)
  editor.value?.clearAttachments()
  inputText.value = ''
  actions.value = []
  folders.value = []
  uploadFeedback.value = ''
}
</script>

<template>
  <ChatInput ref="editor" v-model="inputText" class="bot-composer" embedded attachments attachment-policy="bot"
    :placeholder="creationPrompt || t('chatUi.botDesk.askPrompt')"
    :input-label="t(creationPrompt ? 'chatUi.newLongTermGoal' : 'chatUi.quickAdjustGoal')"
    :send-label="t('chatUi.botDesk.send')" :is-loading="streaming" :is-sending="busy && !streaming" :send-disabled="picking || saving"
    :upload-feedback="uploadFeedback" :has-content="hasContext" :force-expanded="hasContext || (actionPickerOpen && !busy && !saving)"
    :model-picker="modelPicker" :auth-mode="authMode ?? 'strict'" :auth-disabled="busy || saving"
    :auth-mode-hints="{ review: t('chatUi.bot.preferences.reviewAuthHint'), auto: t('chatUi.bot.preferences.autoAuthHint') }"
    @select-provider-model="emit('selectProviderModel', $event)"
    @update:reasoning-strength="emit('update:reasoning-strength', $event)"
    @update:temperature="emit('update:temperature', $event)"
    @update:auth-mode="emit('update:auth-mode', $event)"
    @stop="emit('stop')" @send="send">
    <template #context>
      <div v-if="actions.length" class="app-actions">
        <UiButton v-for="(action, index) in actions" :key="action.appId + '/' + action.capabilityId"
          type="button" size="xs" variant="secondary" :title="action.label + ' · ' + action.appId + '/' + action.capabilityId"
          :aria-label="t('common.remove') + ' ' + action.label" @click="actions.splice(index, 1)">
          <UiIcon name="puzzle" /><span>{{ action.label }}</span><UiIcon name="x" />
        </UiButton>
      </div>
      <div v-if="folders.length" class="folders">
        <UiButton v-for="path in folders" :key="path" type="button" size="xs" variant="secondary"
          :title="path" :aria-label="t('chatUi.bot.preferences.extraFolderRemove') + ' ' + path"
          @click="folders = folders.filter(item => item !== path)">
          <UiIcon name="folder-open" /><span>{{ path }}</span><UiIcon name="x" />
        </UiButton>
      </div>
    </template>
    <template #execution-controls>
      <LightAppPicker v-if="!busy && !saving" surface="bot" @insert="addAction" @update:open="actionPickerOpen = $event" />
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
.folders, .app-actions { @apply flex items-center gap-1.5 px-3 pt-2.5 overflow-x-auto; }
.folders button, .app-actions button { @apply min-w-0 max-w-full shrink-0; }
.folders span, .app-actions span { @apply min-w-0 truncate; }
</style>
