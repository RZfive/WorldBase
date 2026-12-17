<script setup lang="ts">
import UiPageTeleport from '../ui/PageTeleport.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiFloatingSurface from '../ui/popover/FloatingSurface.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

interface MultiSelectOption {
  value: string
  label: string
  description?: string
}

const props = withDefaults(defineProps<{
  modelValue: string[]
  options: MultiSelectOption[]
  label: string
  placeholder?: string
  searchPlaceholder?: string
  emptyText?: string
  disabled?: boolean
}>(), {
  disabled: false
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: string[]): void
}>()

const { t } = useI18n()

const query = ref('')
const open = ref(false)
const activeIndex = ref(0)
const triggerRef = ref<HTMLButtonElement | null>(null)
const panelRef = ref<HTMLDivElement | null>(null)
const searchRef = ref<HTMLInputElement | null>(null)

const selectedValues = computed(() => new Set(props.modelValue))
const placeholderText = computed(() => props.placeholder ?? t('settings.multiSelect.placeholder'))
const searchPlaceholderText = computed(() => props.searchPlaceholder ?? t('settings.multiSelect.searchPlaceholder'))
const emptyText = computed(() => props.emptyText ?? t('settings.multiSelect.emptyText'))
const filteredOptions = computed(() => {
  const normalizedQuery = query.value.trim().toLowerCase()
  if (!normalizedQuery) return props.options
  return props.options.filter(option => {
    return option.label.toLowerCase().includes(normalizedQuery)
      || option.value.toLowerCase().includes(normalizedQuery)
      || option.description?.toLowerCase().includes(normalizedQuery)
  })
})
/**
 * Trigger badge: "selected/available". Showing only the selected count read
 * as "0 models" whenever options had loaded but nothing was picked yet.
 */
const countText = computed(() => `${props.modelValue.length}/${props.options.length}`)
const countTitle = computed(() => t('settings.multiSelect.countTitle', {
  selected: props.modelValue.length,
  total: props.options.length
}))
const summaryText = computed(() => {
  if (props.modelValue.length === 0) return placeholderText.value
  const selectedLabels = props.options
    .filter(option => selectedValues.value.has(option.value))
    .map(option => option.label)

  if (selectedLabels.length === 0) return placeholderText.value
  if (selectedLabels.length <= 2) return selectedLabels.join(t('settings.multiSelect.delimiter'))
  return t('settings.multiSelect.summaryMore', {
    items: selectedLabels.slice(0, 2).join(t('settings.multiSelect.delimiter')),
    count: selectedLabels.length
  })
})
const panelStyle = computed(() => {
  if (!open.value || !triggerRef.value) return { display: 'none' }

  const rect = triggerRef.value.getBoundingClientRect()
  const viewportPadding = 12
  const availableWidth = window.innerWidth - viewportPadding * 2
  const minWidth = 280
  const preferredWidth = Math.max(rect.width, 300)
  const maxWidth = Math.max(minWidth, Math.min(420, availableWidth))
  const width = Math.min(preferredWidth, maxWidth)
  const maxLeft = Math.max(viewportPadding, window.innerWidth - width - viewportPadding)
  const left = Math.min(Math.max(viewportPadding, rect.left), maxLeft)
  const spaceBelow = window.innerHeight - rect.bottom - viewportPadding
  const spaceAbove = rect.top - viewportPadding
  const preferredHeight = 360
  const minHeight = 220
  const minAvailableHeight = 180
  const placeAbove = spaceBelow < preferredHeight && spaceAbove > spaceBelow
  const availableHeight = Math.max(minAvailableHeight, placeAbove ? spaceAbove : spaceBelow)
  const maxHeight = availableHeight >= minHeight
    ? Math.min(preferredHeight, availableHeight)
    : availableHeight

  return {
    position: 'fixed' as const,
    left: `${left}px`,
    width: `${width}px`,
    maxHeight: `${maxHeight}px`,
    ...(placeAbove
      ? { bottom: `${window.innerHeight - rect.top + 8}px` }
      : { top: `${rect.bottom + 8}px` })
  }
})

watch(() => filteredOptions.value.length, (length) => {
  if (length === 0) {
    activeIndex.value = 0
    return
  }
  if (activeIndex.value >= length) {
    activeIndex.value = length - 1
  }
})

function updateValues (nextValues: string[]): void {
  emit('update:modelValue', Array.from(new Set(nextValues)))
}

function toggleOption (value: string): void {
  if (props.disabled) return
  if (selectedValues.value.has(value)) {
    updateValues(props.modelValue.filter(item => item !== value))
    return
  }
  updateValues([...props.modelValue, value])
}

function selectAll (): void {
  if (props.disabled) return
  updateValues(props.options.map(option => option.value))
}

function clearAll (): void {
  if (props.disabled) return
  updateValues([])
}

function syncActiveIndex (): void {
  const currentIndex = filteredOptions.value.findIndex(option => selectedValues.value.has(option.value))
  activeIndex.value = currentIndex >= 0 ? currentIndex : 0
}

function scrollActiveIntoView (): void {
  const activeElement = panelRef.value?.querySelector('.multi-select-option.active') as HTMLElement | null
  activeElement?.scrollIntoView({ block: 'nearest' })
}

function closePanel (): void {
  open.value = false
}

function handleViewportChange (event: Event): void {
  const target = event.target
  if (target instanceof Node && panelRef.value?.contains(target)) return
  closePanel()
}

function toggleOpen (): void {
  if (props.disabled) return

  open.value = !open.value
  if (!open.value) return

  syncActiveIndex()
  nextTick(() => {
    searchRef.value?.focus()
    scrollActiveIntoView()
  })
}

function handlePanelKeydown (event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    closePanel()
    triggerRef.value?.focus()
    return
  }

  if (filteredOptions.value.length === 0) return

  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % filteredOptions.value.length
    nextTick(scrollActiveIntoView)
    return
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value - 1 + filteredOptions.value.length) % filteredOptions.value.length
    nextTick(scrollActiveIntoView)
    return
  }

  if (event.key === 'Enter' || event.key === ' ') {
    const option = filteredOptions.value[activeIndex.value]
    if (!option) return
    event.preventDefault()
    toggleOption(option.value)
  }
}

function onDocumentClick (event: MouseEvent): void {
  if (!open.value) return

  const target = event.target as HTMLElement
  if (triggerRef.value?.contains(target)) return
  if (panelRef.value?.contains(target)) return

  closePanel()
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick, true)
  document.removeEventListener('scroll', handleViewportChange, true)
  window.removeEventListener('resize', handleViewportChange)
})

watch(open, (isOpen) => {
  if (isOpen) {
    document.addEventListener('scroll', handleViewportChange, true)
    window.addEventListener('resize', handleViewportChange)
    return
  }

  document.removeEventListener('scroll', handleViewportChange, true)
  window.removeEventListener('resize', handleViewportChange)
})
</script>

<template>
  <div class="multi-select-root" :class="{ disabled: props.disabled }">
    <span class="multi-select-label">{{ props.label }}</span>
    <UiButton as-child variant="secondary" size="sm"><button
      ref="triggerRef"
      class="multi-select-trigger"
      :class="{ open }"
      type="button"
      :disabled="props.disabled"
      @click="toggleOpen"
    >
      <span class="multi-select-summary-text">{{ summaryText }}</span>
      <span class="multi-select-trigger-meta">
        <span class="multi-select-summary-count" :title="countTitle">{{ countText }}</span>
        <svg class="multi-select-caret" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
    </button></UiButton>

    <UiPageTeleport>
      <UiFloatingSurface v-if="open"><div

        ref="panelRef"
        class="multi-select-panel"
        :style="panelStyle"
        @click.stop
        @keydown="handlePanelKeydown"
      >
        <div class="multi-select-panel-head">
          <UiInput as-child><input
            ref="searchRef"
            v-model="query"
            class="multi-select-search"
            :placeholder="searchPlaceholderText"
          ></UiInput>
          <div class="multi-select-actions">
            <UiButton variant="ghost" size="sm" type="button" class="multi-select-action" @click.prevent="selectAll">{{ $t('settings.multiSelect.selectAll') }}</UiButton>
            <UiButton variant="ghost" size="sm" type="button" class="multi-select-action" @click.prevent="clearAll">{{ $t('settings.multiSelect.clearAll') }}</UiButton>
          </div>
        </div>

        <div class="multi-select-panel-summary">
          <span>{{ $t('settings.multiSelect.selectedCount', { count: props.modelValue.length }) }}</span>
          <span>{{ $t('settings.multiSelect.visibleCount', { count: filteredOptions.length }) }}</span>
        </div>

        <div v-if="filteredOptions.length > 0" class="multi-select-options">
          <label
            v-for="(option, idx) in filteredOptions"
            :key="option.value"
            class="multi-select-option"
            :class="{ selected: selectedValues.has(option.value), active: idx === activeIndex }"
            @mouseenter="activeIndex = idx"
          >
            <UiCheckbox as-child><input
              :checked="selectedValues.has(option.value)"
              type="checkbox"
              @change="toggleOption(option.value)"
            ></UiCheckbox>
            <div class="multi-select-option-copy">
              <span class="multi-select-option-label">{{ option.label }}</span>
              <span v-if="option.description" class="multi-select-option-description">{{ option.description }}</span>
            </div>
          </label>
        </div>

        <div v-else class="multi-select-empty">{{ emptyText }}</div>
      </div></UiFloatingSurface>
    </UiPageTeleport>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.multi-select-root {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.multi-select-root.disabled {
  opacity: 0.7;
}

.multi-select-label {
  @apply text-(--app-text-soft) text-ui-caption;
}

.multi-select-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  border: 1px solid var(--app-input-border);
  @apply rounded-md [background:var(--app-input-bg)] text-foreground cursor-pointer;
  padding: 10px 12px;
  @apply text-left;
  transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}

.multi-select-trigger:hover:not(:disabled),
.multi-select-trigger.open {
  border-color: var(--app-accent);
  box-shadow: none;
}

.multi-select-trigger:focus {
  outline: none;
  border-color: var(--app-accent);
  box-shadow: none;
}

.multi-select-trigger:disabled {
  @apply cursor-not-allowed;
}

.multi-select-trigger-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.multi-select-summary-text {
  min-width: 0;
  @apply text-foreground text-ui-caption whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.multi-select-summary-count {
  flex-shrink: 0;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  @apply rounded-[999px] [background:var(--app-panel-strong)] text-muted-foreground; corner-shape: round;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply text-ui-caption;
}

.multi-select-caret {
  opacity: 0.6;
  transition: transform 0.18s ease;
}

.multi-select-trigger.open .multi-select-caret {
  transform: rotate(180deg);
}

.multi-select-panel {
  z-index: var(--multi-select-panel-z-index, 10000);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
  @apply rounded-lg bg-popover;
  background: color-mix(in srgb, var(--app-panel-strong) 92%, transparent);
  backdrop-filter: none;
}

.multi-select-panel-head {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-bottom: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-panel-muted) 64%, transparent);
}

.multi-select-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.multi-select-search {
  flex: 1;
  min-width: 160px;
}

.multi-select-action {
  @apply cursor-pointer;
}

.multi-select-panel-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px 0;
  @apply text-(--app-text-soft) text-ui-caption;
}

.multi-select-options {
  flex: 1;
  padding: 10px 12px 12px;
  overflow-x: hidden;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.multi-select-options::-webkit-scrollbar {
  width: 5px;
}

.multi-select-options::-webkit-scrollbar-track {
  background: transparent;
}

.multi-select-options::-webkit-scrollbar-thumb {
  @apply [background:var(--app-scrollbar)] rounded-[999px]; corner-shape: round;
}

.multi-select-option {
  display: flex;
  flex: 0 0 auto;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 10px;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)];
  border: 1px solid var(--app-border);
  transition: border-color 0.15s ease, background 0.15s ease;
}

.multi-select-option.active {
  border-color: color-mix(in srgb, var(--app-accent) 45%, var(--app-border));
  background: color-mix(in srgb, var(--app-accent-soft) 76%, var(--app-panel));
}

.multi-select-option.selected {
  border-color: color-mix(in srgb, var(--app-accent) 65%, var(--app-border));
  background: color-mix(in srgb, var(--app-accent-soft) 88%, var(--app-panel));
}

.multi-select-option-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.multi-select-option-label {
  @apply text-foreground text-ui-caption;
}

.multi-select-option-description {
  @apply text-(--app-text-soft) text-ui-caption;
  line-height: 1.45;
}

.multi-select-empty {
  @apply text-(--app-text-soft) text-ui-caption;
  padding: 18px 12px;
  @apply text-center;
}
</style>
