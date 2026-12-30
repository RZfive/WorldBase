<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BrowserSitePrompt } from '../../../shared/browser-control'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'

const props = defineProps<{ manual: boolean }>()
const { t } = useI18n()
const panel = ref<HTMLDialogElement>()
const field = ref<HTMLInputElement>()
const current = ref<Extract<BrowserSitePrompt, { cancelled: false }>>()
let dispose: (() => void) | undefined

// The response only lives in this input and the one-shot reply to the site.
function finish (submit = false, notify = true) {
  const request = current.value
  if (!request) return
  const reply = submit && props.manual && panel.value?.open ? field.value?.value ?? null : null
  if (field.value) field.value.value = ''
  panel.value?.close()
  current.value = undefined
  if (notify) window.electronAPI?.answerBrowserSitePrompt(request.requestId, reply)
}

onMounted(() => {
  dispose = window.electronAPI?.onBrowserSitePrompt?.(async event => {
    if (event.cancelled) {
      if (event.requestId === current.value?.requestId) finish(false, false)
      return
    }
    if (!props.manual || current.value) {
      window.electronAPI?.answerBrowserSitePrompt(event.requestId, null)
      return
    }
    current.value = event
    await nextTick()
    if (current.value?.requestId !== event.requestId) return
    if (!props.manual || !panel.value || !field.value || !document.querySelector('.workspace-browser-page')) {
      finish()
      return
    }
    try {
      field.value.value = event.defaultValue
      panel.value.showModal()
      field.value.select()
    } catch { finish() }
  })
})
watch(() => props.manual, enabled => { if (!enabled) finish() })
onUnmounted(() => { dispose?.(); finish() })
</script>

<template>
  <dialog ref="panel" data-slot="native-dialog" class="browser-prompt"
    aria-labelledby="browser-prompt-title" aria-describedby="browser-prompt-notice"
    @cancel.stop.prevent="finish()" @keydown.stop @click.stop>
    <form v-if="current" autocomplete="off" @submit.prevent="finish(true)">
      <strong id="browser-prompt-title" dir="ltr">{{ t('mainDialog.browserSiteMessage', { origin: current.origin }) }}</strong>
      <p v-if="current.question" dir="auto">{{ current.question }}</p>
      <UiInput as-child>
        <input ref="field" autofocus maxlength="4096" spellcheck="false" autocomplete="off"
          :aria-label="t('mainDialog.browserPromptReply')" />
      </UiInput>
      <span id="browser-prompt-notice">{{ t('mainDialog.browserPromptNotice') }}</span>
      <div class="flex justify-end gap-2">
        <UiButton type="button" variant="secondary" @click="finish()">{{ t('common.cancel') }}</UiButton>
        <UiButton type="submit">{{ t('mainDialog.browserPromptReply') }}</UiButton>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
@reference '../../../tailwind.css';
.browser-prompt {
  width: min(420px, 90vw);
  margin: auto;
  padding: 20px;
  border: 0;
  border-radius: var(--ui-radius-dialog);
  background: var(--ui-floating);
  color: var(--ui-ink);
  box-shadow: var(--ui-shadow-floating);
  -webkit-app-region: no-drag;
}
.browser-prompt::backdrop { background: rgb(0 0 0 / 32%); }
.browser-prompt form { @apply flex flex-col gap-3 text-ui-body; overflow-wrap: anywhere; }
.browser-prompt p { @apply whitespace-pre-wrap overflow-auto; max-height: 28vh; }
.browser-prompt span { @apply text-ui-caption text-muted-foreground; }
</style>
