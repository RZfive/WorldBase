<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiPageTeleport from '../ui/PageTeleport.vue'
import UiDialogFrame from '../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../ui/dialog/DialogSurface.vue'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiInput from '../ui/input/Input.vue'
import UiTextarea from '../ui/textarea/Textarea.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import { hasAdditionalMemoryDetails, memoryTypes } from '../../utils/memory-card-content.js'

const props = defineProps<{
  entry: MemoryEntry
  scopeLabel: string
  compacting: boolean
}>()
const emit = defineEmits<{ close: []; saved: [] }>()
const { t } = useI18n()
const saving = ref(false)
const error = ref('')
const original = props.entry
const draft = reactive({
  title: original.title,
  summary: original.summary,
  details: hasAdditionalMemoryDetails(original) ? original.details || '' : '',
  tags: original.tags.join(', '),
  memoryType: original.memoryType,
  pinned: original.pinned
})
const initial = JSON.stringify(draft)
const dirty = computed(() => initial !== JSON.stringify(draft))
const canSubmit = computed(() => !saving.value && !props.compacting && dirty.value &&
  Boolean(original.id?.trim() && original.scopeId?.trim() && draft.summary.trim()))
const correcting = computed(() => draft.summary.trim() !== original.summary || draft.memoryType !== original.memoryType)
const title = computed(() => t('settings.memory.edit'))
function close () {
  if (!saving.value && (!dirty.value || window.confirm(t('settings.memory.discard')))) emit('close')
}
async function submit () {
  if (!canSubmit.value || !window.electronAPI?.saveMemory) return
  const summary = draft.summary.trim()
  const oldTitle = original.title
  const title = draft.title.trim()
  const generatedTitle = correcting.value && title === oldTitle &&
    [24, 60].some(limit => Array.from(original.summary).slice(0, limit).join('') === oldTitle)
  saving.value = true
  error.value = ''
  try {
    // IPC cannot clone Vue proxies. A corrected statement is authored by the
    // user here, so its old transcript cannot be presented as supporting it.
    const tags = draft.tags === original.tags.join(', ')
      ? [...original.tags]
      : [...new Set(draft.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))]
    const details = draft.details.trim()
    const preserveHiddenDetails = !correcting.value && !hasAdditionalMemoryDetails(original) && !details
    await window.electronAPI.saveMemory({
      id: original.id,
      title: !title || generatedTitle ? Array.from(summary).slice(0, 24).join('') : title,
      summary, scopeId: original.scopeId, tags: correcting.value ? tags.filter(tag => tag !== 'user-stated') : tags,
      scopeType: original.scopeType,
      memoryType: draft.memoryType,
      details: preserveHiddenDetails ? original.details : details || undefined,
      pinned: draft.pinned,
      importance: original.importance,
      confidence: correcting.value ? 1 : original.confidence,
      createdAt: original.createdAt,
      updatedAt: original.updatedAt,
      lastUsedAt: original.lastUsedAt,
      sourceText: correcting.value ? undefined : original.sourceText,
      sourceConversationId: original.sourceConversationId,
      sourceSessionId: original.sourceSessionId,
      sourceMessageIds: [...(original.sourceMessageIds || [])]
    })
    emit('saved')
  } catch (cause) {
    const message = (cause as Error).message
    if (message.includes('memory changed while editing')) error.value = t('settings.memory.changed')
    else if (message.includes('memory capacity reached')) error.value = t('settings.memory.full')
    else if (message.includes('memory exceeds 16 KiB')) error.value = t('settings.memory.tooLong')
    else error.value = t('common.saveFailed', { message })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="close">
      <template #title>{{ title }}</template>
      <div class="backdrop" @click.self="close">
        <UiDialogSurface>
          <form class="editor" @submit.prevent="submit">
            <header>
              <h3>{{ title }}</h3>
              <UiButton type="button" variant="ghost" size="icon-sm" :aria-label="t('common.close')" :disabled="saving" @click="close"><UiIcon name="x" /></UiButton>
            </header>
            <div class="fields">
              <label class="wide">{{ t('settings.memory.memoryTitle') }}
                <UiInput v-model="draft.title" :placeholder="t('settings.memory.memoryTitlePlaceholder')" />
              </label>
              <label class="wide">{{ t('settings.memory.summary') }}
                <UiTextarea v-model="draft.summary" :placeholder="t('settings.memory.summaryPlaceholder')" rows="3" required />
              </label>
              <label>{{ t('settings.memory.type') }}
                <UiNativeSelect as-child><select v-model="draft.memoryType">
                  <option v-for="type in memoryTypes" :key="type" :value="type">{{ t('settings.memory.types.' + type) }}</option>
                </select></UiNativeSelect>
              </label>
              <label>{{ t('settings.memory.scope') }}
                <UiInput :model-value="scopeLabel" :title="original.scopeId" readonly />
              </label>
              <p v-if="correcting && original.sourceText" class="wide">{{ t('settings.memory.correctionHint') }}</p>
              <label class="wide">{{ t('settings.memory.details') }}
                <UiTextarea v-model="draft.details" class="min-h-16" :placeholder="t('settings.memory.detailsPlaceholder')" rows="2" />
              </label>
              <label class="wide">{{ t('settings.memory.tags') }}
                <UiInput v-model="draft.tags" :placeholder="t('settings.memory.tagsPlaceholder')" />
              </label>
              <label class="wide pin"><UiCheckbox as-child><input v-model="draft.pinned" type="checkbox" /></UiCheckbox>{{ t('settings.memory.pin') }}</label>
            </div>
            <p v-if="error || compacting" class="error" role="alert">{{ error || t('settings.memory.compacting') }}</p>
            <footer>
              <UiButton type="button" variant="ghost" size="sm" :disabled="saving" @click="close">{{ t('common.cancel') }}</UiButton>
              <UiButton type="submit" size="sm" :disabled="!canSubmit">{{ saving ? t('common.saving') : t('settings.memory.saveEntry') }}</UiButton>
            </footer>
          </form>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../tailwind.css';
.backdrop {
  position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center;
  grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr);
  padding: clamp(12px, 3vw, 32px); background: rgb(14 19 34 / 28%); backdrop-filter: blur(4px);
  -webkit-app-region: no-drag;
}
.editor { width: min(540px,100%); max-height: 100%; display: flex; flex-direction: column; padding: 18px 22px; gap: 14px; }
header, footer { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
h3 { @apply text-ui-section font-semibold; margin: 0; }
.fields { overflow: auto; display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 14px; padding: 3px; }
label { @apply ui-form-label; display: grid; gap: 6px; min-width: 0; }
.wide { grid-column: 1 / -1; }
.pin { display: flex; gap: 8px; align-items: center; cursor: pointer; }
p { @apply text-ui-caption text-ui-muted; margin: 0; overflow-wrap: anywhere; }
.error { color: var(--app-danger-strong); max-height: 64px; overflow: auto; }
footer { justify-content: flex-end; }
@media (max-width: 410px) {
  .fields { grid-template-columns: minmax(0,1fr); }
}
</style>
