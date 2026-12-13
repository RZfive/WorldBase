<script setup lang="ts">
import UiFloatingSurface from '../../ui/popover/FloatingSurface.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { Select as UiSelect, SelectContent as UiSelectContent, SelectItem as UiSelectItem, SelectTrigger as UiSelectTrigger, SelectValue as UiSelectValue } from '../../ui/select'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

interface ProviderItem {
  id: string
  name: string
  models: string[]
}

type ReasoningStrength = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

const props = withDefaults(defineProps<{
  providers: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
  title?: string
  automaticLabel?: string
  disabled?: boolean
  /** Show the model tuning section (reasoning strength / temperature). */
  showTuning?: boolean
  reasoningStrength?: ReasoningStrength
  /** Levels the active model declares; empty falls back to the eight standard ones. */
  reasoningEffortOptions?: string[]
  persistentReasoning?: boolean
  temperature?: number | null
  providerDefaultTemperature?: number
  isGroupConversation?: boolean
}>(), {
  title: '',
  disabled: false,
  showTuning: false,
  isGroupConversation: false
})

const emit = defineEmits<{
  (e: 'update:active-provider-id', id: string): void
  (e: 'update:selected-model', model: string): void
  /**
   * 单次原子选择事件，携带 providerId + model 一起，避免父组件需要分别处理
   * `update:active-provider-id` 与 `update:selected-model` 两个事件时的竞态。
   */
  (e: 'select', payload: { providerId: string; model: string }): void
  (e: 'update:reasoning-strength', value: ReasoningStrength): void
  (e: 'update:temperature', value: number | null): void
  (e: 'update:open', value: boolean): void
}>()

const { t } = useI18n()

const triggerRef = ref<HTMLButtonElement | null>(null)
const open = ref(false)
watch(open, value => emit('update:open', value), { flush: 'sync' })
const expandedProviderId = ref('')
const panelRef = ref<HTMLElement | null>(null)
const modelListRef = ref<HTMLElement | null>(null)
const modelScrollTop = ref(0)
const focusedModelIndex = ref(0)
// Fixed row extent and a window covering the maximum 320px picker + overscan.
const MODEL_ROW_HEIGHT = 36
const MODEL_WINDOW_SIZE = 16

const resolvedSelectedProvider = computed(() => {
  if (props.activeProviderId) {
    const exactProvider = props.providers.find(provider => provider.id === props.activeProviderId)
    if (exactProvider) {
      return exactProvider
    }
  }

  if (props.selectedModel) {
    return props.providers.find(provider => provider.models.includes(props.selectedModel || '')) || null
  }

  return null
})

const currentExpandedProvider = computed(() => {
  return props.providers.find(provider => provider.id === expandedProviderId.value)
    || resolvedSelectedProvider.value
    || props.providers[0]
    || null
})

const modelRangeStart = computed(() => {
  const count = currentExpandedProvider.value?.models.length || 0
  return Math.min(Math.max(0, count - MODEL_WINDOW_SIZE), Math.max(0, Math.floor(modelScrollTop.value / MODEL_ROW_HEIGHT) - 3))
})
const visibleModels = computed(() => {
  const start = modelRangeStart.value
  return (currentExpandedProvider.value?.models || []).slice(start, start + MODEL_WINDOW_SIZE)
    .map((model, offset) => ({ model, index: start + offset }))
})

function setModelScrollTop (top: number): void {
  modelScrollTop.value = Math.max(0, top)
  if (modelListRef.value) modelListRef.value.scrollTop = modelScrollTop.value
}

function handleModelScroll (event: Event): void {
  modelScrollTop.value = (event.currentTarget as HTMLElement).scrollTop
}

watch([open, () => currentExpandedProvider.value?.id, () => currentExpandedProvider.value?.models, () => currentExpandedProvider.value?.models.length], () => {
  if (!open.value) return
  const provider = currentExpandedProvider.value
  const selectedIndex = provider && provider.id === props.activeProviderId ? provider.models.indexOf(props.selectedModel || '') : -1
  focusedModelIndex.value = Math.max(0, selectedIndex)
  modelScrollTop.value = focusedModelIndex.value * MODEL_ROW_HEIGHT
  nextTick(() => { if (open.value) setModelScrollTop(modelScrollTop.value) })
})

function handleModelKeydown (event: KeyboardEvent): void {
  const provider = currentExpandedProvider.value
  if (!provider || provider.models.length === 0) return
  const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ']
  if (!keys.includes(event.key)) return
  event.preventDefault()
  if (event.key === 'Enter' || event.key === ' ') {
    const model = provider.models[focusedModelIndex.value]
    if (model) selectModel(provider.id, model)
    return
  }
  const last = provider.models.length - 1
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : Math.min(last, Math.max(0, focusedModelIndex.value + (event.key === 'ArrowDown' ? 1 : -1)))
  focusedModelIndex.value = index
  const height = modelListRef.value?.clientHeight || 240
  const top = index * MODEL_ROW_HEIGHT
  if (top < modelScrollTop.value) setModelScrollTop(top)
  else if (top + MODEL_ROW_HEIGHT > modelScrollTop.value + height) setModelScrollTop(top + MODEL_ROW_HEIGHT - height)
  nextTick(() => modelListRef.value?.querySelector<HTMLButtonElement>(`[data-model-index="${index}"]`)?.focus())
}

const combinedLabel = computed(() => {
  if (props.selectedModel && resolvedSelectedProvider.value?.name) {
    return `${props.selectedModel} / ${resolvedSelectedProvider.value.name}`
  }
  if (props.selectedModel) {
    return props.selectedModel
  }
  if (resolvedSelectedProvider.value?.name) {
    return resolvedSelectedProvider.value.name
  }
  return props.title || t('chatUi.providerModelTitle')
})

const triggerTitle = computed(() => {
  if (props.selectedModel && resolvedSelectedProvider.value?.name) {
    return `${props.selectedModel}\n${resolvedSelectedProvider.value.name}`
  }
  return combinedLabel.value
})

const viewportRevision = ref(0)
function updateViewport() { viewportRevision.value++ }

const panelStyle = computed(() => {
  void viewportRevision.value
  if (!open.value || !triggerRef.value) {
    return { display: 'none' }
  }

  const rect = triggerRef.value.getBoundingClientRect()
  const viewportPadding = 12
  const preferredWidth = Math.min(460, Math.max(0, window.innerWidth - viewportPadding * 2))
  const maxLeft = Math.max(viewportPadding, window.innerWidth - preferredWidth - viewportPadding)
  const left = Math.min(Math.max(viewportPadding, rect.left), maxLeft)
  const spaceBelow = window.innerHeight - rect.bottom - viewportPadding
  const spaceAbove = rect.top - viewportPadding
  const preferredHeight = 320
  const minHeight = 180
  const estimatedHeight = preferredHeight
  const placeAbove = spaceBelow < estimatedHeight && spaceAbove > spaceBelow
  const availableHeight = Math.max(120, placeAbove ? spaceAbove : spaceBelow)
  const resolvedHeight = availableHeight >= minHeight
    ? Math.min(preferredHeight, availableHeight)
    : availableHeight

  return {
    position: 'fixed' as const,
    left: `${left}px`,
    width: `${preferredWidth}px`,
    height: `${resolvedHeight}px`,
    ...(placeAbove
      ? { bottom: `${window.innerHeight - rect.top + 6}px` }
      : { top: `${rect.bottom + 6}px` })
  }
})

watch([
  () => props.activeProviderId,
  () => props.selectedModel,
  () => props.providers
], () => {
  if (!open.value) {
    expandedProviderId.value = resolvedSelectedProvider.value?.id || props.providers[0]?.id || ''
  }
}, { immediate: true })

function toggleOpen () {
  if (props.disabled || props.providers.length === 0) {
    return
  }

  open.value = !open.value
  if (open.value) {
    expandedProviderId.value = resolvedSelectedProvider.value?.id || props.providers[0]?.id || ''
    nextTick(() => {
      scrollCurrentIntoView()
    })
  }
}

function expandProvider (providerId: string) {
  expandedProviderId.value = providerId
}

function handleProviderClick (provider: ProviderItem) {
  expandedProviderId.value = provider.id

  // Selecting a provider (or one of its models) keeps the panel open — it
  // only closes on an outside click or Escape, so the reasoning-strength
  // animation for the newly selected model stays visible.
  if (provider.models.length === 0) {
    emit('update:active-provider-id', provider.id)
    emit('update:selected-model', '')
    emit('select', { providerId: provider.id, model: '' })
  }
}

function selectModel (providerId: string, model: string) {
  emit('update:active-provider-id', providerId)
  emit('update:selected-model', model)
  emit('select', { providerId, model })
}

function handlePanelKeydown (e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    open.value = false
    triggerRef.value?.focus()
  }
}

// ---- model tuning (design v1.7: reasoning strength / temperature live with
// the provider + model selection instead of a header menu) ----
const TUNING_TEMPERATURE_MIN = 0
const TUNING_TEMPERATURE_MAX = 2
const TUNING_SLIDER_THUMB_SIZE = 12
const STANDARD_REASONING_LEVELS: ReasoningStrength[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

/**
 * The strength control renders exactly the levels the active model declares;
 * models without declarations fall back to the eight standard levels. Values
 * are shown as the raw gateway strings (low/medium/high/max) — the English
 * original matches what the API accepts most directly.
 */
const tuningReasoningLevels = computed<string[]>(() => {
  const declared = props.reasoningEffortOptions || []
  return declared.length > 0 ? declared : STANDARD_REASONING_LEVELS
})

function selectReasoningLevel (level: string): void {
  if (props.isGroupConversation) return
  emit('update:reasoning-strength', level as ReasoningStrength)
}

function tuningSliderFill (ratio: number): string {
  const clamped = Math.min(Math.max(ratio, 0), 1)
  const percent = clamped * 100
  const offset = (0.5 - clamped) * TUNING_SLIDER_THUMB_SIZE
  const operator = offset >= 0 ? '+' : '-'
  return `calc(${percent.toFixed(3)}% ${operator} ${Math.abs(offset).toFixed(2)}px)`
}

const fallbackTuningTemperature = computed(() => {
  const value = props.providerDefaultTemperature
  return typeof value === 'number' && Number.isFinite(value) ? value : 0.3
})
const effectiveTuningTemperature = computed(() => {
  return typeof props.temperature === 'number' && Number.isFinite(props.temperature) ? props.temperature : fallbackTuningTemperature.value
})
const currentReasoningLabel = computed(() => props.reasoningStrength || 'max')
const groupReasoningTitle = computed(() => {
  return t('chatUi.groupReasoningTitle', { value: currentReasoningLabel.value })
})
const temperatureSliderFill = computed(() => {
  const span = Math.max(TUNING_TEMPERATURE_MAX - TUNING_TEMPERATURE_MIN, 1)
  const value = Math.min(Math.max(effectiveTuningTemperature.value, TUNING_TEMPERATURE_MIN), TUNING_TEMPERATURE_MAX)
  return tuningSliderFill((value - TUNING_TEMPERATURE_MIN) / span)
})

function onTuningTemperatureInput (e: Event) {
  const value = Number.parseFloat((e.target as HTMLInputElement).value)
  if (!Number.isFinite(value)) return
  emit('update:temperature', Math.min(Math.max(value, TUNING_TEMPERATURE_MIN), TUNING_TEMPERATURE_MAX))
}

function scrollCurrentIntoView () {
  const selectedProvider = panelRef.value?.querySelector<HTMLElement>('.provider-model-provider.selected')
  selectedProvider?.scrollIntoView({ block: 'nearest' })
}

function onDocumentPointerDown (e: MouseEvent) {
  if (!open.value) {
    return
  }

  const target = e.target as HTMLElement
  if (triggerRef.value?.contains(target)) {
    return
  }
  if (target.closest('.provider-model-panel, .provider-model-strength-menu')) {
    return
  }

  open.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  window.addEventListener('resize', updateViewport)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  window.removeEventListener('resize', updateViewport)
})
</script>

<template>
  <UiButton as-child variant="secondary" size="sm"><button
    ref="triggerRef"
    class="provider-model-trigger"
    :class="{ open, disabled }"
    type="button"
    :disabled="disabled || providers.length === 0"
    :title="triggerTitle"
    @click="toggleOpen"
  >
    <span class="provider-model-value" :title="triggerTitle">{{ combinedLabel }}</span>
    <svg class="provider-model-caret" width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </button></UiButton>

  <Teleport to="body">
    <UiFloatingSurface v-if="open"><div

      ref="panelRef"
      class="provider-model-panel"
      :style="panelStyle"
      @click.stop
      @keydown="handlePanelKeydown"
    >
      <UiButton v-if="automaticLabel" variant="ghost" size="row" type="button"
        class="provider-model-automatic" :aria-pressed="!selectedModel" @click="selectModel('', '')">
        {{ automaticLabel }}
      </UiButton>
      <div class="provider-model-main">
        <div class="provider-model-providers-column">
          <UiButton variant="secondary" size="sm"
            v-for="provider in providers"
            :key="provider.id"
            class="provider-model-provider"
            :class="{ selected: provider.id === resolvedSelectedProvider?.id, active: provider.id === currentExpandedProvider?.id }"
            type="button"
            :title="provider.name"
            @click="handleProviderClick(provider)"
            @mouseenter="expandProvider(provider.id)"
            @focus="expandProvider(provider.id)"
          >
            <span class="provider-model-provider-name">{{ provider.name }}</span>
            <svg class="provider-model-provider-caret" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M6 4L10 8L6 12" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </UiButton>
        </div>

        <div class="provider-model-models-column">
          <div class="provider-model-models-heading" :title="currentExpandedProvider?.name || props.title">
            {{ currentExpandedProvider?.name || props.title }}
          </div>

          <div
            v-if="currentExpandedProvider && currentExpandedProvider.models.length > 0"
            ref="modelListRef"
            class="provider-model-list"
            role="listbox"
            :aria-label="currentExpandedProvider.name"
            tabindex="0"
            @scroll.passive="handleModelScroll"
            @keydown="handleModelKeydown"
          >
            <div class="provider-model-list-content" :style="{ height: `${currentExpandedProvider.models.length * MODEL_ROW_HEIGHT}px` }">
              <UiButton variant="ghost" size="row"
                v-for="{ model, index } in visibleModels"
                :key="model"
                class="provider-model-item"
                :style="{ top: `${index * MODEL_ROW_HEIGHT}px`, height: `${MODEL_ROW_HEIGHT}px` }"
                :data-model-index="index"
                role="option"
                :aria-selected="currentExpandedProvider.id === activeProviderId && model === selectedModel"
                tabindex="-1"
                :class="{ selected: currentExpandedProvider.id === activeProviderId && model === selectedModel }"
                @focus="focusedModelIndex = index"
                type="button"
                :title="`${model} · ${currentExpandedProvider.name}`"
                @click="selectModel(currentExpandedProvider.id, model)"
              >
                <span class="provider-model-item-label">{{ model }}</span>
                <svg v-if="currentExpandedProvider.id === activeProviderId && model === selectedModel" class="provider-model-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </UiButton>
            </div>
          </div>

          <div v-else class="provider-model-empty">{{ $t('chatUi.noAvailableModels') }}</div>
        </div>
      </div>

      <!-- Tuning controls stay inside the panel, including models with eight levels. -->
      <div v-if="props.showTuning" class="provider-model-tuning">
        <div v-if="props.persistentReasoning" class="provider-model-tuning-cell" :title="$t('settings.provider.persistentReasoningHint')">
          <span class="provider-model-tuning-name">{{ $t('settings.provider.persistentReasoning') }}</span>
          <span class="provider-model-tuning-value">{{ $t('settings.provider.enabled') }}</span>
        </div>
        <div v-else class="provider-model-tuning-cell" :title="props.isGroupConversation ? groupReasoningTitle : ''">
          <span class="provider-model-tuning-name">{{ $t('chatUi.reasoningStrength') }}</span>
          <UiSelect :model-value="currentReasoningLabel" :disabled="props.isGroupConversation" @update:model-value="value => selectReasoningLevel(String(value))">
            <UiSelectTrigger class="provider-model-strength-select" :aria-label="$t('chatUi.reasoningStrength')"><UiSelectValue /></UiSelectTrigger>
            <UiSelectContent class="provider-model-strength-menu z-[10020]">
              <UiSelectItem v-for="level in tuningReasoningLevels" :key="level" :value="level">{{ level }}</UiSelectItem>
            </UiSelectContent>
          </UiSelect>
        </div>
        <div v-if="!props.persistentReasoning" class="provider-model-tuning-cell provider-model-tuning-temp">
          <span class="provider-model-tuning-name">
            {{ $t('chatUi.modelTemperature') }}
            <span class="provider-model-tuning-value">{{ effectiveTuningTemperature.toFixed(1) }}</span>
          </span>
          <UiInput as-child><input
            class="provider-model-slider"
            type="range"
            :min="TUNING_TEMPERATURE_MIN"
            :max="TUNING_TEMPERATURE_MAX"
            step="0.1"
            :value="effectiveTuningTemperature"
            :style="{ '--tuning-slider-fill': temperatureSliderFill }"
            @input="onTuningTemperatureInput"
          /></UiInput>
        </div>
      </div>
    </div></UiFloatingSurface>
  </Teleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.provider-model-automatic {
  flex: 0 0 auto;
  justify-content: flex-start;
  margin: 0 0 4px;
}

.provider-model-automatic[aria-pressed='true'] {
  color: var(--ui-accent-ink);
  background: var(--ui-field);
}

.provider-model-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  max-width: 220px;
  padding: 0 8px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid var(--app-input-border);
  @apply [background:var(--app-input-bg)] text-foreground text-ui-caption cursor-pointer;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}

.provider-model-trigger:hover:not(:disabled) {
  border-color: var(--app-accent);
}

.provider-model-trigger:focus {
  outline: none;
  border-color: var(--app-accent);
  box-shadow: none;
}

.provider-model-trigger.open {
  border-color: var(--app-accent);
  box-shadow: none;
}

.provider-model-trigger.disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
}

.provider-model-value {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.provider-model-caret {
  flex-shrink: 0;
  opacity: 0.6;
  transition: transform 0.18s ease;
}

.provider-model-trigger.open .provider-model-caret {
  transform: rotate(180deg);
}

.provider-model-panel {
  z-index: 10000;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
  @apply rounded-md [background:var(--app-panel-strong)];
  backdrop-filter: none;
}

.provider-model-main {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(100px, 34%) minmax(0, 1fr);
}

/* ---- model tuning section (reasoning strength / temperature) ---- */
.provider-model-tuning {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 10px 12px;
  border-top: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-panel-muted) 55%, transparent);
}

.provider-model-tuning-cell {
  flex: 1 1 100%;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.provider-model-tuning-temp {
  flex: 1 1 100%;
}

.provider-model-tuning-name {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  flex: 0 0 auto;
  @apply text-ui-caption font-semibold text-(--app-text-soft) whitespace-nowrap;
}

.provider-model-tuning-value {
  @apply text-ui-accent font-bold;
  font-variant-numeric: tabular-nums;
}

.provider-model-strength-select {
  flex: 1 1 0;
  min-width: 0;
  height: 32px;
}

.provider-model-slider {
  --tuning-slider-fill: 0%;
  flex: 1 1 0;
  min-width: 56px;
  height: 14px;
  margin: 0;
  padding: 0;
  border: none;
  @apply rounded-[999px]; corner-shape: round;
  background: transparent;
  appearance: none;
  -webkit-appearance: none;
  @apply cursor-pointer;
}

.provider-model-slider:disabled {
  opacity: 0.48;
  @apply cursor-not-allowed;
}

.provider-model-slider::-webkit-slider-runnable-track {
  height: 8px;
  @apply rounded-[999px]; corner-shape: round;
  background: linear-gradient(
    to right,
    var(--app-accent) 0%,
    var(--app-accent) var(--tuning-slider-fill),
    color-mix(in srgb, var(--app-text-muted) 24%, transparent) var(--tuning-slider-fill),
    color-mix(in srgb, var(--app-text-muted) 24%, transparent) 100%
  );
}

.provider-model-slider::-webkit-slider-thumb {
  width: 12px;
  height: 12px;
  margin-top: -2px;
  @apply rounded-[999px]; corner-shape: round;
  border: 2px solid color-mix(in srgb, var(--app-accent) 70%, white);
  @apply [background:var(--app-panel-strong)];
  box-shadow: none;
  -webkit-appearance: none;
  appearance: none;
}

.provider-model-slider::-moz-range-track {
  height: 8px;
  @apply rounded-[999px]; corner-shape: round;
  background: linear-gradient(
    to right,
    var(--app-accent) 0%,
    var(--app-accent) var(--tuning-slider-fill),
    color-mix(in srgb, var(--app-text-muted) 24%, transparent) var(--tuning-slider-fill),
    color-mix(in srgb, var(--app-text-muted) 24%, transparent) 100%
  );
}

.provider-model-slider::-moz-range-thumb {
  width: 12px;
  height: 12px;
  @apply rounded-[999px]; corner-shape: round;
  border: 2px solid color-mix(in srgb, var(--app-accent) 70%, white);
  @apply [background:var(--app-panel-strong)];
  box-shadow: none;
}

.provider-model-providers-column,
.provider-model-models-column {
  min-height: 0;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.provider-model-providers-column::-webkit-scrollbar,
.provider-model-models-column::-webkit-scrollbar,
.provider-model-list::-webkit-scrollbar {
  width: 5px;
}

.provider-model-providers-column::-webkit-scrollbar-track,
.provider-model-models-column::-webkit-scrollbar-track,
.provider-model-list::-webkit-scrollbar-track {
  background: transparent;
}

.provider-model-providers-column::-webkit-scrollbar-thumb,
.provider-model-models-column::-webkit-scrollbar-thumb,
.provider-model-list::-webkit-scrollbar-thumb {
  @apply [background:var(--app-scrollbar)] rounded-[var(--ui-radius-xs)];
}

.provider-model-providers-column {
  min-height: 0;
  padding: 6px;
  border-right: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-panel-muted) 65%, transparent);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.provider-model-models-column {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 6px;
  overflow: hidden;
}

.provider-model-provider,
.provider-model-item {
  display: flex;
  width: 100%;
  @apply cursor-pointer;
}

.provider-model-provider.selected .provider-model-provider-name {
  @apply text-(--app-accent-strong);
}

.provider-model-provider-name,
.provider-model-models-heading,
.provider-model-item-label {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.provider-model-provider-name {
  @apply text-ui-caption;
}

.provider-model-provider-caret {
  flex-shrink: 0;
  opacity: 0.55;
}

.provider-model-models-heading {
  padding: 8px 10px 10px;
  @apply text-ui-caption font-semibold text-muted-foreground;
}

.provider-model-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.provider-model-list-content {
  position: relative;
}

.provider-model-item {
  position: absolute;
  left: 0;
  box-sizing: border-box;
  padding: 8px 10px;
}

.provider-model-item.selected .provider-model-item-label {
  @apply text-(--app-accent-strong) font-semibold;
}

.provider-model-item-label {
  @apply text-ui-caption;
}

.provider-model-check {
  flex-shrink: 0;
  @apply text-ui-accent;
}

.provider-model-empty {
  padding: 8px 10px;
  @apply text-ui-caption text-muted-foreground;
}

.provider-model-trigger[data-slot='button'] { height:36px; padding:0 12px; border:0; border-radius: var(--ui-radius-control); background:var(--ui-field); color:var(--ui-ink); font-family:var(--font-ui); font-size:13px; line-height:20px; }
.provider-model-trigger[data-slot='button']:hover:not(:disabled) { background:var(--ui-field-hover); }
.provider-model-trigger[data-slot='button']:focus, .provider-model-trigger[data-slot='button'].open { border:0; box-shadow:none; }
.provider-model-trigger[data-slot='button']:focus-visible { outline:1px solid var(--ui-check-border); outline-offset:2px; }
.provider-model-panel .provider-model-providers { background:var(--ui-canvas); border-color:var(--ui-stroke); }
.provider-model-panel .provider-model-provider.selected, .provider-model-panel .provider-model-item.selected { background:var(--ui-field); color:var(--ui-ink); }

</style>
