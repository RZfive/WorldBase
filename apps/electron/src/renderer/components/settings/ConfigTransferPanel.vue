<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

const FEEDBACK_DISPLAY_DURATION_MS = 2200
const { t } = useI18n()

const exporting = ref(false)
const importing = ref(false)
const feedback = ref('')

function setFeedback (message: string) {
  feedback.value = message
  window.setTimeout(() => {
    if (feedback.value === message) {
      feedback.value = ''
    }
  }, FEEDBACK_DISPLAY_DURATION_MS)
}

async function exportConfig () {
  if (!window.electronAPI?.exportAppConfig || exporting.value || importing.value) return

  exporting.value = true
  feedback.value = ''
  try {
    const result = await window.electronAPI.exportAppConfig()
    if (result.canceled) return
    setFeedback(result.success
      ? t('settings.configTransferPanel.exportDone', { path: result.filePath || t('settings.configTransferPanel.targetFile') })
      : t('settings.configTransferPanel.exportIncomplete'))
  } catch (error) {
    setFeedback(t('settings.configTransferPanel.exportFailed', { message: (error as Error).message }))
  } finally {
    exporting.value = false
  }
}

async function importConfig () {
  if (!window.electronAPI?.importAppConfig || exporting.value || importing.value) return
  if (!window.confirm(t('settings.configTransferPanel.importConfirm'))) return

  importing.value = true
  feedback.value = ''
  try {
    const result = await window.electronAPI.importAppConfig()
    if (result.canceled) return
    setFeedback(t('settings.configTransferPanel.importDone'))
    if (result.requiresReload) {
      window.setTimeout(() => {
        window.location.reload()
      }, 500)
    }
  } catch (error) {
    setFeedback(t('settings.configTransferPanel.importFailed', { message: (error as Error).message }))
  } finally {
    importing.value = false
  }
}
</script>

<template>
  <div class="ctp-root">
    <div class="ctp-header">
      <h3 class="ctp-title">{{ $t('settings.configTransferPanel.title') }}</h3>
      <p class="ctp-desc">{{ $t('settings.configTransferPanel.description') }}</p>
      <span v-if="feedback" class="ctp-feedback">{{ feedback }}</span>
    </div>

    <div class="ctp-separator" />

    <div class="ctp-actions">
      <UiButton variant="default" size="sm" class="ctp-primary" :disabled="exporting || importing" @click="exportConfig">
        {{ exporting ? $t('settings.configTransferPanel.exportActionBusy') : $t('settings.configTransferPanel.exportAction') }}
      </UiButton>
      <UiButton variant="secondary" size="sm" class="ctp-secondary" :disabled="exporting || importing" @click="importConfig">
        {{ importing ? $t('settings.configTransferPanel.importActionBusy') : $t('settings.configTransferPanel.importAction') }}
      </UiButton>
    </div>

    <div class="ctp-separator" />

    <div class="ctp-note">
      <span class="ctp-note-title">{{ $t('settings.configTransferPanel.includedTitle') }}</span>
      <p>{{ $t('settings.configTransferPanel.includedText') }}</p>
    </div>

    <div class="ctp-note">
      <span class="ctp-note-title">{{ $t('settings.configTransferPanel.noteTitle') }}</span>
      <p>{{ $t('settings.configTransferPanel.noteText') }}</p>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.ctp-root {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 20px 28px;
  overflow-y: auto;
  @apply text-foreground;
}

.ctp-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ctp-title {
  margin: 0;
  @apply text-ui-dialog text-(--app-text-strong);
}

.ctp-desc {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.6;
}

.ctp-feedback {
  @apply text-ui-caption text-ui-accent;
  margin-top: 2px;
}

.ctp-separator {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 16px 0;
}

.ctp-actions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}

.ctp-primary,
.ctp-secondary {
  min-width: 160px;
  @apply cursor-pointer;
  transition: transform 0.12s, background 0.12s, border-color 0.12s;
}

.ctp-primary:hover:not(:disabled) {
  transform: translateY(-1px);
}

.ctp-secondary:hover:not(:disabled) {
  transform: translateY(-1px);
}

.ctp-primary:disabled,
.ctp-secondary:disabled {
  opacity: 0.65;
  @apply cursor-default;
  transform: none;
}

.ctp-note {
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.6;
  margin-bottom: 14px;
}

.ctp-note-title {
  @apply font-semibold text-(--app-text-soft);
  margin-bottom: 4px;
  display: block;
}

.ctp-note p {
  margin: 0;
}
</style>
