<script setup lang="ts">
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiInput from '../ui/input/Input.vue'
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { loadAIExecutionPreferences, persistAIExecutionPreferences } from '../../utils/ai-execution-preferences'

const FEEDBACK_DISPLAY_DURATION_MS = 1800
const { t } = useI18n()
const executionPreferences = ref<AIExecutionPreferences>({
  notifyOnTaskComplete: true,
  enableAiLogging: false
})
const loading = ref(true)
const saving = ref(false)
const feedback = ref('')

async function loadPreferences () {
  loading.value = true
  try {
    executionPreferences.value = await loadAIExecutionPreferences()
  } catch {
    executionPreferences.value = {
      notifyOnTaskComplete: true,
      enableAiLogging: false
    }
  } finally {
    loading.value = false
  }
}

async function savePreferences (notifyOnTaskComplete: boolean) {
  if (saving.value) return

  const previousNotifyOnTaskComplete = executionPreferences.value.notifyOnTaskComplete
  executionPreferences.value = {
    ...executionPreferences.value,
    notifyOnTaskComplete
  }

  saving.value = true
  feedback.value = ''

  try {
    await persistAIExecutionPreferences(executionPreferences.value)
    feedback.value = t('settings.executionPanel.saved')
  } catch (err) {
    executionPreferences.value = {
      ...executionPreferences.value,
      notifyOnTaskComplete: previousNotifyOnTaskComplete
    }
    feedback.value = t('common.saveFailed', { message: (err as Error).message })
  } finally {
    saving.value = false
    window.setTimeout(() => {
      feedback.value = ''
    }, FEEDBACK_DISPLAY_DURATION_MS)
  }
}

onMounted(async () => {
  await loadPreferences()
})
</script>

<template>
  <div class="ep-root">
    <div class="ep-header">
      <h3 class="ep-title">{{ $t('settings.executionPanel.title') }}</h3>
      <p class="ep-desc">{{ $t('settings.executionPanel.description') }}</p>
      <span v-if="feedback" class="ep-feedback">{{ feedback }}</span>
    </div>

    <div class="ep-separator" />

    <label class="ep-toggle">
      <div class="ep-toggle-copy">
        <span class="ep-toggle-title">{{ $t('settings.executionPanel.notifyTitle') }}</span>
        <span class="ep-toggle-hint">{{ $t('settings.executionPanel.notifyHint') }}</span>
      </div>
        <UiCheckbox as-child><input
          type="checkbox"
          class="ep-toggle-input"
          :checked="executionPreferences.notifyOnTaskComplete"
          :disabled="loading || saving"
          @change="savePreferences(($event.target as HTMLInputElement).checked)"
        ></UiCheckbox>
      </label>

      <div class="ep-separator" />

      <div class="ep-note">
        <span class="ep-note-title">{{ $t('settings.executionPanel.noteTitle') }}</span>
        <p>{{ $t('settings.executionPanel.noteText') }}</p>
      </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.ep-root {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 20px 28px;
  overflow-y: auto;
  @apply text-foreground;
}

.ep-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ep-title {
  margin: 0;
  @apply text-ui-dialog text-(--app-text-strong);
}

.ep-desc {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
}

.ep-feedback {
  @apply text-ui-caption text-ui-accent;
  margin-top: 2px;
}

.ep-separator {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 16px 0;
}

.ep-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.ep-toggle-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ep-toggle-title {
  @apply text-ui-caption font-medium text-foreground;
}

.ep-toggle-hint {
  @apply text-ui-caption text-(--app-text-faint);
  line-height: 1.5;
}

.ep-toggle-input {
  flex-shrink: 0;
}

.ep-note {
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.5;
}

.ep-note-title {
  @apply font-semibold text-(--app-text-soft);
  margin-bottom: 4px;
  display: block;
}

.ep-note p {
  margin: 0;
}
</style>
