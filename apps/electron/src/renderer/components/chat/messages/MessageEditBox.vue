<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  initialText: string
  hasImages: boolean
  busy: boolean
  inPlaceOnly?: boolean
}>()

const emit = defineEmits<{
  (e: 'submit', text: string, mode: 'fork' | 'inplace'): void
  (e: 'cancel'): void
}>()

const { t } = useI18n()
const text = ref(props.initialText)
const textareaRef = ref<HTMLTextAreaElement | null>(null)

const canSubmit = computed(() => text.value.trim().length > 0 && !props.busy)

onMounted(async () => {
  await nextTick()
  const textarea = textareaRef.value
  if (!textarea) return
  textarea.focus()
  textarea.setSelectionRange(textarea.value.length, textarea.value.length)
})

function submit (mode: 'fork' | 'inplace'): void {
  if (!canSubmit.value) return
  emit('submit', text.value, mode)
}

function onKeyDown (event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('cancel')
    return
  }
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    submit(props.inPlaceOnly ? 'inplace' : 'fork')
  }
}
</script>

<template>
  <div class="message-edit-box">
    <UiTextarea as-child><textarea
      ref="textareaRef"
      v-model="text"
      class="message-edit-textarea"
      rows="4"
      :disabled="props.busy"
      @keydown="onKeyDown"
    /></UiTextarea>
    <div v-if="props.hasImages" class="message-edit-hint">{{ $t('chatUi.editImagesKeptHint') }}</div>
    <div class="message-edit-actions">
      <UiButton v-if="!inPlaceOnly" variant="default" size="sm"
        class="message-edit-btn primary"
        type="button"
        :disabled="!canSubmit"
        @click="submit('fork')"
      >
        {{ $t('chatUi.editResendFork') }}
      </UiButton>
      <UiButton :variant="inPlaceOnly ? 'default' : 'secondary'" size="sm"
        class="message-edit-btn"
        type="button"
        :disabled="!canSubmit"
        @click="submit('inplace')"
      >
        {{ $t('chatUi.editResendInPlace') }}
      </UiButton>
      <UiButton variant="ghost" size="sm"
        class="message-edit-btn ghost"
        type="button"
        :disabled="props.busy"
        @click="emit('cancel')"
      >
        {{ $t('chatUi.editCancel') }}
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-edit-box {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--app-accent);
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-input-bg)];
}

.message-edit-textarea {
  box-sizing: border-box;
  width: 100%;
  resize: vertical;
}

.message-edit-hint {
  @apply text-ui-caption text-muted-foreground;
}

.message-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.message-edit-btn {
  @apply cursor-pointer;
}

.message-edit-btn:disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
}
</style>
