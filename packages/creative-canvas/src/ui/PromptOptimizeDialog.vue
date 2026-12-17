<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import StudioPortal from './StudioPortal.vue'

interface TextModelOption {
  providerId: string
  providerName: string
  model: string
  value: string
  label: string
}

const props = defineProps<{
  visible: boolean
  originalPrompt: string
  isNegative: boolean
  modelOptions: TextModelOption[]
  defaultModelValue: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'apply', optimizedPrompt: string): void
}>()

const optimizing = ref(false)
const errorMsg = ref('')
const optimizedPrompt = ref('')
const editablePrompt = ref('')
const selectedValue = ref('')
const { t } = useI18n()
const { ui: { UiIcon, UiDialogFrame, UiDialogSurface, UiButton, UiNativeSelect, UiTextarea }, services } = useCanvasHost()

const selectedOption = computed(() => {
  return props.modelOptions.find(option => option.value === selectedValue.value) ?? null
})

watch(() => props.modelOptions, () => {
  if (!selectedOption.value) selectedValue.value = props.defaultModelValue
})

async function doOptimize () {
  if (!services.optimizeImagePrompt) {
    errorMsg.value = t('studioUi.optimizeUnsupported')
    return
  }
  if (!props.originalPrompt.trim()) {
    errorMsg.value = t('studioUi.enterPromptFirst')
    return
  }
  if (!selectedOption.value) {
    errorMsg.value = t('studioUi.noTextModel')
    return
  }

  optimizing.value = true
  errorMsg.value = ''
  optimizedPrompt.value = ''
  editablePrompt.value = ''

  try {
    const result = await services.optimizeImagePrompt({
      providerId: selectedOption.value.providerId,
      model: selectedOption.value.model,
      prompt: props.originalPrompt.trim(),
      isNegative: props.isNegative
    })

    if (result.ok && result.optimizedPrompt) {
      optimizedPrompt.value = result.optimizedPrompt
      editablePrompt.value = result.optimizedPrompt
    } else {
      errorMsg.value = result.error || t('studioUi.optimizeFailed')
    }
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : t('studioUi.promptOptimizeFailed')
  } finally {
    optimizing.value = false
  }
}

function applyPrompt () {
  emit('apply', editablePrompt.value.trim())
  emit('close')
}

function onOpen () {
  optimizedPrompt.value = ''
  editablePrompt.value = ''
  errorMsg.value = ''
  selectedValue.value = props.defaultModelValue
  if (!selectedValue.value) {
    errorMsg.value = t('studioUi.noTextModel')
    return
  }
  doOptimize()
}

// Auto-optimize when dialog opens
defineExpose({ onOpen })
</script>

<template>
  <StudioPortal>
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(props.visible)" @close="emit('close')"><template #title v-if="props.visible"><UiIcon name="sparkles" /> {{ $t('studioUi.aiPromptOptimize') }}</template><div v-if="props.visible" class="opt-overlay" @click.self="emit('close')">
      <UiDialogSurface><div class="opt-dialog">
        <header class="opt-header">
          <h3><UiIcon name="sparkles" /> {{ $t('studioUi.aiPromptOptimize') }}</h3>
          <span class="opt-type-badge">{{ isNegative ? $t('studioUi.negativePrompt') : $t('studioUi.positivePrompt') }}</span>
          <UiButton variant="ghost" size="icon-sm" class="opt-close" type="button" @click="emit('close')" :title="$t('common.close')">✕</UiButton>
        </header>

        <div class="opt-body">
          <div class="opt-section">
            <span class="opt-label">{{ $t('studioUi.optimizeModel') }}</span>
            <UiNativeSelect as-child><select v-model="selectedValue" class="opt-select" :disabled="optimizing || props.modelOptions.length === 0">
              <option v-for="option in props.modelOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select></UiNativeSelect>
            <span class="opt-hint">{{ $t('studioUi.optimizeModelHint') }}</span>
          </div>

          <div class="opt-section">
            <span class="opt-label">{{ $t('studioUi.originalPrompt') }}</span>
            <p class="opt-original">{{ props.originalPrompt || $t('studioUi.emptyValue') }}</p>
          </div>

          <div v-if="optimizing" class="opt-loading">
            <span class="opt-spinner"><UiIcon name="hourglass" /></span>
            <p>{{ $t('studioUi.optimizingPrompt') }}</p>
          </div>

          <div v-else-if="errorMsg" class="opt-error">
            <p>{{ errorMsg }}</p>
            <UiButton variant="secondary" size="sm" class="opt-btn" type="button" @click="doOptimize">{{ $t('common.retry') }}</UiButton>
          </div>

          <div v-else-if="optimizedPrompt" class="opt-section">
            <span class="opt-label">{{ $t('studioUi.optimizedPrompt') }} <span class="opt-hint">{{ $t('studioUi.editableApplyHint') }}</span></span>
            <UiTextarea as-child><textarea
              v-model="editablePrompt"
              class="opt-textarea"
              rows="6"
              :placeholder="$t('studioUi.optimizedPromptPlaceholder')"
            ></textarea></UiTextarea>
          </div>
        </div>

        <footer class="opt-footer">
          <UiButton variant="secondary" size="sm" class="opt-btn" type="button" @click="emit('close')">{{ $t('common.cancel') }}</UiButton>
          <UiButton variant="secondary" size="sm" class="opt-btn opt-btn-retry" type="button" :disabled="optimizing || !props.originalPrompt.trim()" @click="doOptimize">
            ↻ {{ $t('studioUi.optimizeWithSelectedModel') }}
          </UiButton>
          <UiButton variant="default" size="sm"
            class="opt-btn opt-btn-primary"
            type="button"
            :disabled="!editablePrompt.trim()"
            @click="applyPrompt"
          >
            ✓ {{ $t('studioUi.applyToPrompt') }}
          </UiButton>
        </footer>
      </div></UiDialogSurface>
    </div></UiDialogFrame>
  </StudioPortal>
</template>

<style scoped>
@reference './studio-theme.css';

.opt-overlay {
  position: fixed;
  inset: 0;
  z-index: 10300;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: none;
  padding: 24px;
}

.opt-dialog {
  width: min(580px, 94vw);
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  @apply rounded-lg;
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel-strong)];
  overflow: hidden;
}

.opt-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--app-border);
}

.opt-header h3 {
  margin: 0;
  @apply text-ui-body text-(--app-text-strong);
  flex: 1;
}

.opt-type-badge {
  @apply text-ui-caption;
  padding: 2px 8px;
  @apply rounded-[999px] [background:var(--app-accent-soft)] text-(--app-text-strong); corner-shape: round;
}

.opt-close {
  width: 28px;
  @apply cursor-pointer;
}
.opt-close:hover { @apply text-(--app-text-strong); }

.opt-body {
  flex: 1;
  overflow-y: auto;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.opt-section { display: flex; flex-direction: column; gap: 6px; }
.opt-label { @apply text-ui-caption font-semibold text-(--app-text-soft); }
.opt-hint { @apply font-normal text-(--app-text-faint) text-ui-caption; }

.opt-original {
  margin: 0;
  padding: 10px 12px;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-muted)] text-(--app-text-soft) text-ui-caption;
  white-space: pre-wrap;
  word-break: break-word;
}

.opt-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
}

.opt-select, :deep([data-native-select-trigger].opt-select) {
  width: 100%;
  box-sizing: border-box;
}

.opt-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 30px;
  @apply text-muted-foreground;
}
.opt-loading p { margin: 0; @apply text-ui-caption; }
.opt-spinner { display: inline-block; animation: opt-spin 1.2s linear infinite; @apply text-ui-dialog; }
@keyframes opt-spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }

.opt-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 20px;
  @apply rounded-[var(--ui-radius-control)];
  background: rgba(220, 38, 38, 0.08);
  border: 1px solid rgba(220, 38, 38, 0.25);
}
.opt-error p { margin: 0; @apply text-(--app-danger) text-ui-caption; }

.opt-footer {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
  padding: 14px 20px;
  border-top: 1px solid var(--app-border);
}

.opt-btn {
  @apply cursor-pointer;
  transition: all 0.12s ease;
}

.opt-btn:hover:not(:disabled) { @apply text-(--app-text-strong); }
.opt-btn:disabled { opacity: 0.45; @apply cursor-not-allowed; }
.opt-btn-primary:hover:not(:disabled) { filter: brightness(1.08); }
</style>
