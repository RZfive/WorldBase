<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import { useCanvasAssistantTask } from './use-canvas-assistant'
import type { StudioLanguageModelOption } from './image-studio-utils'

const props = defineProps<{
  originalPrompt: string
  isNegative: boolean
  model?: StudioLanguageModelOption
}>()
const emit = defineEmits<{ close: []; apply: [text: string] }>()
const { t } = useI18n()
const { ui: { UiButton }, services } = useCanvasHost()
const draft = ref(props.originalPrompt)
const pending = ref(false)
const error = ref('')
const ready = ref(false)
const title = () => t('studioUi.aiPromptOptimize') + ' · ' + t(props.isNegative ? 'studioUi.negativePrompt' : 'studioUi.positivePrompt')
const canSubmit = computed(() => !!draft.value.trim() && !pending.value)
const { target, record } = useCanvasAssistantTask({
  title, prompt: draft, maxLength: 20000,
  placeholder: () => t('studioUi.optimizedPromptPlaceholder'),
  sendLabel: () => t(ready.value ? 'studioUi.applyToPrompt' : 'studioUi.aiOptimize'),
  disabled: () => pending.value,
  canSend: () => canSubmit.value,
  pending: () => pending.value,
  submit: () => ready.value ? apply() : optimize(),
  close,
})

let revision = 0
function close () {
  revision++
  emit('close')
}
function apply () {
  if (!canSubmit.value || !ready.value) return
  emit('apply', draft.value.trim())
  close()
}
async function optimize () {
  if (!canSubmit.value) return
  const option = props.model
  if (!option || !services.optimizeImagePrompt) {
    error.value = t(option ? 'studioUi.optimizeUnsupported' : 'studioUi.noTextModel')
    return
  }
  const request = ++revision
  const prompt = draft.value.trim()
  pending.value = true
  error.value = ''
  try {
    const response = await services.optimizeImagePrompt({
      providerId: option.providerId, model: option.model, prompt, isNegative: props.isNegative,
    })
    if (request !== revision) return
    if (!response.ok || !response.optimizedPrompt?.trim()) throw new Error(response.error || t('studioUi.optimizeFailed'))
    draft.value = response.optimizedPrompt
    ready.value = true
    record(prompt, draft.value, title())
  } catch (reason) {
    if (request === revision) {
      error.value = reason instanceof Error ? reason.message : t('studioUi.promptOptimizeFailed')
      record(prompt, '', title(), error.value)
    }
  } finally {
    if (request === revision) pending.value = false
  }
}
watch(() => props.originalPrompt, close)
onBeforeUnmount(() => { revision++ })
onMounted(optimize)
</script>

<template>
  <Teleport v-if="target" :to="target">
    <section class="optimize-task">
      <strong>{{ $t('studioUi.originalPrompt') }}</strong>
      <p>{{ originalPrompt }}</p>
      <span v-if="pending" role="status">{{ $t('studioUi.optimizingPrompt') }}</span>
      <span v-else-if="error" role="alert">{{ error }}</span>
      <div v-else-if="ready">
        <span>{{ $t('studioUi.editableApplyHint') }}</span>
        <UiButton type="button" variant="secondary" size="xs" :disabled="!canSubmit" @click="optimize">{{ $t('studioUi.optimizeWithSelectedModel') }}</UiButton>
      </div>
    </section>
  </Teleport>
</template>

<style scoped>
.optimize-task { display: grid; gap: 6px; padding: 10px 14px; font-size: 12px; }
.optimize-task p { max-height: 88px; overflow: auto; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.optimize-task div { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; color: var(--ui-muted); }
.optimize-task [role=alert] { color: var(--ui-danger); }
</style>
