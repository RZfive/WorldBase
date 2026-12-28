<script setup lang="ts">
import CatalogDeleteDialog from '../../CatalogDeleteDialog.vue'
import { deleteCatalogEntry, moveModels, moveProviders, updateCatalog, type CatalogTarget } from '../../provider-catalog'
import { useCatalogDrag } from '../../useCatalogDrag'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import UiFloatingSurface from '../../ui/popover/FloatingSurface.vue'
import { usePageInteraction } from '../../ui/page-interaction'
import UiButton from '../../ui/button/Button.vue'
import ModelTuningBar, { effortLabel } from './ModelTuningBar.vue'
import { Check, ChevronDown, GripVertical, Infinity as InfinityIcon, Trash2, Zap } from '@lucide/vue'
import type { ReasoningChoice, ReasoningStrength } from '../panel/types'
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'

interface ProviderItem {
  id: string
  name: string
  models: string[]
}

const props = withDefaults(defineProps<{
  providers: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
  title?: string
  automaticLabel?: string
  disabled?: boolean
  /** Text trigger in the expanded chat toolbar. */
  composer?: boolean
  /** Show the model tuning section (reasoning strength / temperature). */
  showTuning?: boolean
  reasoningStrength?: ReasoningStrength
  persistentReasoning?: boolean
  /** Allowed fixed levels and, only for opted-in models, the persistent mode. */
  reasoningEffortOptions?: string[]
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
  (e: 'update:reasoning-strength', value: ReasoningChoice): void
  (e: 'update:temperature', value: number | null): void
  (e: 'update:open', value: boolean): void
}>()

const { t } = useI18n()
const panelId = useId()
const pageInteractive = usePageInteraction()

const triggerRef = ref<HTMLButtonElement | null>(null)
const open = ref(false)
watch(open, value => emit('update:open', value), { flush: 'sync' })
watch([pageInteractive, () => props.disabled, () => props.providers.length], ([interactive, disabled, count]) => {
  if (!interactive || disabled || !count) open.value = false
})
const expandedProviderId = ref('')
const panelRef = ref<HTMLElement | null>(null)
const modelListRef = ref<HTMLElement | null>(null)
const modelScrollTop = ref(0)
const focusedModelIndex = ref(0)
// Virtualize long catalogs while keeping a few rows of overscan.
const MODEL_ROW_HEIGHT = 30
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

const canManage = computed(() => !!window.electronAPI?.getProviders && !!window.electronAPI.saveProviders)
const saving = ref(false)
const saveError = ref('')
const pendingDelete = ref<CatalogTarget | null>(null)
const menu = ref<{ target: CatalogTarget; x: number; y: number } | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const draggable = computed(() => canManage.value && !saving.value && !pendingDelete.value)

async function saveChange (change: (config: AIProvidersConfig) => boolean) {
  if (saving.value) return
  saving.value = true
  saveError.value = ''
  try {
    await updateCatalog(change, t('settings.provider.title'))
  } catch (error) {
    saveError.value = t('common.saveFailed', { message: (error as Error).message })
  } finally {
    saving.value = false
  }
}

const providerDrag = useCatalogDrag(move => {
  const visible = props.providers.map(provider => provider.id)
  void saveChange(config => moveProviders(config, visible, move))
})
const modelDrag = useCatalogDrag(move => {
  const current = currentExpandedProvider.value
  if (!current) return
  void saveChange(config => {
    const provider = config.providers.find(item => item.id === current.id)
    return !!provider && moveModels(provider, current.models, move)
  })
})

function openMenu (event: MouseEvent, provider: ProviderItem, model?: string) {
  if (!canManage.value || saving.value) return
  const anchor = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const { clientX, clientY } = event
  menu.value = {
    target: { providerId: provider.id, providerName: provider.name, model },
    x: clientX || anchor.left,
    y: clientY || anchor.bottom
  }
  nextTick(() => {
    const node = menuRef.value
    if (!node || !menu.value) return
    menu.value.x = Math.max(6, Math.min(menu.value.x, window.innerWidth - node.offsetWidth - 6))
    menu.value.y = Math.max(6, Math.min(menu.value.y, window.innerHeight - node.offsetHeight - 6))
    node.querySelector('button')?.focus({ preventScroll: true })
  })
}

function requestDelete () {
  pendingDelete.value = menu.value?.target ?? null
  menu.value = null
}

function confirmDelete (target: CatalogTarget) {
  if (!pendingDelete.value) return
  pendingDelete.value = null
  void saveChange(config => {
    if (!deleteCatalogEntry(config, target)) throw new Error(t('settings.provider.catalogChanged'))
    return true
  })
}

watch(open, visible => {
  saveError.value = ''
  if (visible) return
  menu.value = null
  pendingDelete.value = null
  providerDrag.reset()
  modelDrag.reset()
})
watch(() => currentExpandedProvider.value?.id, modelDrag.reset)

const modelRangeStart = computed(() => {
  const count = currentExpandedProvider.value?.models.length || 0
  return Math.min(Math.max(0, count - MODEL_WINDOW_SIZE), Math.max(0, Math.floor(modelScrollTop.value / MODEL_ROW_HEIGHT) - 3))
})
const visibleModels = computed(() => {
  const start = modelRangeStart.value
  const models = currentExpandedProvider.value?.models ?? []
  const rows = models.slice(start, start + MODEL_WINDOW_SIZE)
    .map((model, offset) => ({ model, index: start + offset }))
  // Keep Chromium's drag source mounted even when scrolling across the catalog.
  const source = modelDrag.dragging.value
  if (source && !rows.some(row => row.model === source)) {
    const index = models.indexOf(source)
    if (index >= 0) rows.push({ model: source, index })
  }
  return rows
})

function setModelScrollTop (top: number): void {
  modelScrollTop.value = Math.max(0, top)
  if (modelListRef.value) {
    modelListRef.value.scrollTop = modelScrollTop.value
    modelScrollTop.value = modelListRef.value.scrollTop
  }
}

function handleModelScroll (event: Event): void {
  modelScrollTop.value = (event.currentTarget as HTMLElement).scrollTop
}

watch([open, () => currentExpandedProvider.value?.id, () => currentExpandedProvider.value?.models, () => currentExpandedProvider.value?.models.length], (_, [wasOpen, lastId, lastModels]) => {
  if (!open.value) return
  const provider = currentExpandedProvider.value
  // Catalog broadcasts should not scroll a freshly dropped row out of view.
  if (wasOpen && provider && provider.id === lastId) {
    const focused = lastModels?.[focusedModelIndex.value]
    const index = focused ? provider.models.indexOf(focused) : -1
    focusedModelIndex.value = index >= 0 ? index : Math.max(0, provider.models.indexOf(props.selectedModel ?? ''))
    return
  }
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

const viewportRevision = ref(0)
function updateViewport () { viewportRevision.value++ }

// Freeze the height of the upward-opening list while navigating providers.
// Otherwise hovering over a shorter list moves its rows out from under the pointer.
const initialModelCount = ref(0)
const listHeight = computed(() => {
  const modelCount = !props.showTuning ? Math.max(...props.providers.map(provider => provider.models.length))
    : props.composer ? initialModelCount.value : currentExpandedProvider.value?.models.length ?? 0
  return Math.min(7, Math.max(1, props.providers.length, modelCount)) * MODEL_ROW_HEIGHT + 10
})
const panelStyle = computed(() => {
  void viewportRevision.value
  if (!open.value || !triggerRef.value) return { display: 'none' }

  const rect = triggerRef.value.getBoundingClientRect()
  const pad = 12
  const gap = 6
  const width = Math.min(props.showTuning ? 392 : 460, window.innerWidth - pad * 2)
  const anchor = props.showTuning ? rect.right - width : rect.left
  const left = Math.max(pad, Math.min(anchor, window.innerWidth - width - pad))
  const below = window.innerHeight - rect.bottom - pad - gap
  const above = rect.top - pad - gap
  const height = listHeight.value + (props.showTuning ? 45 : 0) + (props.automaticLabel ? 36 : 0) + 2
  const placeAbove = props.composer
    ? above >= height || above > below
    : below < height && above > below
  return {
    position: 'fixed' as const,
    left: left + 'px',
    width: width + 'px',
    maxHeight: Math.max(0, placeAbove ? above : below) + 'px',
    ...(placeAbove
      ? { bottom: (window.innerHeight - rect.top + gap) + 'px' }
      : { top: (rect.bottom + gap) + 'px' })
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

function toggleOpen (event: MouseEvent) {
  if (props.disabled || props.providers.length === 0) {
    return
  }

  open.value = !open.value
  if (open.value) {
    expandedProviderId.value = resolvedSelectedProvider.value?.id || props.providers[0]?.id || ''
    initialModelCount.value = currentExpandedProvider.value?.models.length ?? 0
    nextTick(() => {
      scrollCurrentIntoView()
      if (event.detail === 0) {
        const target = panelRef.value?.querySelector<HTMLElement>('.provider-model-tuning input:not(:disabled), .provider-model-provider.selected')
        const focusTarget = target || modelListRef.value
        focusTarget?.focus({ preventScroll: true })
      }
    })
  }
}

function expandProvider (providerId: string) {
  if (providerDrag.dragging.value || modelDrag.dragging.value || menu.value || pendingDelete.value) return
  expandedProviderId.value = providerId
}

function handleProviderClick (provider: ProviderItem) {
  expandedProviderId.value = provider.id

  // Keep the panel open for tuning after selection.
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
  if (open.value && e.key === 'Escape') {
    e.preventDefault()
    if (props.composer) e.stopPropagation()
    open.value = false
    triggerRef.value?.focus({ preventScroll: true })
  }
}

const persistentAvailable = computed(() => !props.isGroupConversation && props.reasoningEffortOptions?.includes('persistent') === true)
const isPersistent = computed(() => persistentAvailable.value && props.persistentReasoning === true)
const currentLevel = computed(() => isPersistent.value ? 'persistent' : props.reasoningStrength ?? 'max')

function clampTemperature (value: number) {
  return Number.isFinite(value) ? Math.min(2, Math.max(0, value)) : 0.3
}
const defaultTemperature = computed(() => clampTemperature(props.providerDefaultTemperature ?? 0.3))
const temperatureValue = computed(() => clampTemperature(props.temperature ?? defaultTemperature.value))
const triggerTitle = computed(() => {
  if (!props.showTuning) return combinedLabel.value
  const details = [combinedLabel.value, t('chatUi.reasoningStrength') + ' · ' + effortLabel(currentLevel.value)]
  if (!isPersistent.value) details.push(t('chatUi.modelTemperature') + ' · ' + temperatureValue.value)
  return details.join('\n')
})
watch([open, currentLevel, () => props.activeProviderId, () => props.selectedModel], updateViewport, { flush: 'post' })

// The toolbar animates into place and may move with a canvas node or split pane
// without a window resize. Only track the anchor while its portal is visible.
watch(open, (visible, _, cleanup) => {
  if (!visible || !props.composer) return
  let last: DOMRect | undefined
  let frame: number
  function trackAnchor () {
    const rect = triggerRef.value?.getBoundingClientRect()
    if (!rect?.width) {
      open.value = false
      return
    }
    if (rect.top !== last?.top || rect.right !== last.right || rect.left !== last.left || rect.bottom !== last.bottom) {
      last = rect
      updateViewport()
    }
    frame = window.requestAnimationFrame(trackAnchor)
  }
  frame = window.requestAnimationFrame(trackAnchor)
  cleanup(() => window.cancelAnimationFrame(frame))
})

function scrollCurrentIntoView () {
  const selectedProvider = panelRef.value?.querySelector<HTMLElement>('.provider-model-provider.selected')
  selectedProvider?.scrollIntoView({ block: 'nearest' })
}

function onDocumentPointerDown (e: MouseEvent) {
  const target = e.target as HTMLElement
  if (pendingDelete.value || menuRef.value?.contains(target)) return
  menu.value = null
  if (triggerRef.value?.contains(target)) {
    return
  }
  if (panelRef.value?.contains(target)) {
    return
  }

  // Commit a typed temperature before unmounting its native number field.
  if (props.composer) panelRef.value?.querySelector<HTMLInputElement>('input[type="number"]:focus')?.blur()
  open.value = false
}

// Enter and Escape inside the temperature field blur it to commit/cancel the
// edit. The next Escape should still close the picker, even with focus on body.
function onDocumentKeydown (event: KeyboardEvent) {
  if (event.target === document.body && !event.defaultPrevented) handlePanelKeydown(event)
}

watch(open, (visible, _, cleanup) => {
  if (!visible) return
  // Let the composer focus the next toolbar control before closing the portal.
  const capture = !props.composer
  document.addEventListener('pointerdown', onDocumentPointerDown, capture)
  if (props.composer) document.addEventListener('keydown', onDocumentKeydown)
  window.addEventListener('resize', updateViewport)
  cleanup(() => {
    document.removeEventListener('pointerdown', onDocumentPointerDown, capture)
    document.removeEventListener('keydown', onDocumentKeydown)
    window.removeEventListener('resize', updateViewport)
  })
})

onBeforeUnmount(() => {
  if (props.composer && open.value) emit('update:open', false)
})
</script>

<template>
  <UiButton as-child :variant="composer ? 'ghost' : 'secondary'" size="sm"><button
    ref="triggerRef"
    class="provider-model-trigger"
    :class="{ open, 'is-composer': composer, 'has-tuning': showTuning && !composer }"
    type="button"
    :disabled="disabled || providers.length === 0"
    :title="triggerTitle"
    :aria-label="triggerTitle"
    aria-haspopup="dialog"
    :aria-expanded="open"
    :aria-controls="open ? panelId : undefined"
    @click="toggleOpen"
    @keydown.esc="handlePanelKeydown"
  >
    <span class="provider-model-value">{{ (composer || showTuning) && selectedModel ? selectedModel : combinedLabel }}</span>
    <span v-if="!composer && showTuning && selectedModel && resolvedSelectedProvider" class="provider-model-source">{{ resolvedSelectedProvider.name }}</span>
    <span v-if="showTuning && !isGroupConversation" class="provider-model-effort">
      <template v-if="!composer">
        <InfinityIcon v-if="isPersistent" class="size-4" aria-hidden="true" />
        <Zap v-else class="size-3.5" aria-hidden="true" />
      </template>{{ effortLabel(currentLevel) }}
    </span>
    <ChevronDown class="provider-model-caret size-3.5" aria-hidden="true" />
  </button></UiButton>

  <UiPageTeleport>
    <UiFloatingSurface v-if="open"><div
      :id="panelId"
      ref="panelRef"
      class="provider-model-panel"
      :style="panelStyle"
      role="dialog"
      :aria-label="title || t('chatUi.providerModelTitle')"
      @click.stop
      @keydown="handlePanelKeydown"
    >
      <ModelTuningBar
        v-if="showTuning"
        :key="JSON.stringify([activeProviderId, selectedModel])"
        :strength="reasoningStrength ?? 'max'"
        :levels="reasoningEffortOptions"
        :group="isGroupConversation"
        :persistent-available="persistentAvailable"
        :persistent="isPersistent"
        :temperature="temperatureValue"
        :default-temperature="defaultTemperature"
        :can-reset="temperature != null"
        @update:strength="emit('update:reasoning-strength', $event)"
        @update:temperature="emit('update:temperature', $event)"
      />

      <UiButton v-if="automaticLabel" variant="ghost" size="row" type="button"
        class="provider-model-automatic" :aria-pressed="!selectedModel" @click="selectModel('', '')">
        {{ automaticLabel }}
      </UiButton>
      <div class="provider-model-main" :style="{ height: listHeight + 'px' }">
        <div class="provider-model-providers-column">
          <UiButton variant="ghost" size="sm"
            v-for="provider in providers"
            :key="provider.id"
            class="provider-model-provider"
            v-bind="providerDrag.row(provider.id, draggable && providers.length > 1)"
            @contextmenu.stop.prevent="openMenu($event, provider)"
            :class="{ selected: provider.id === resolvedSelectedProvider?.id, active: provider.id === currentExpandedProvider?.id }"
            type="button"
            :title="provider.name"
            :aria-pressed="provider.id === currentExpandedProvider?.id"
            @click="handleProviderClick(provider)"
            @mouseenter="expandProvider(provider.id)"
            @focus="expandProvider(provider.id)"
          >
            <span class="provider-model-provider-name">{{ provider.name }}</span>
            <span class="provider-model-count">{{ provider.models.length }}</span>
            <span v-if="draggable && providers.length > 1" class="catalog-grip" :title="t('settings.provider.dragToSort')"><GripVertical class="size-3.5" aria-hidden="true" /></span>
          </UiButton>
        </div>

        <div class="provider-model-models-column">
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
                v-bind="modelDrag.row(model, draggable && currentExpandedProvider.models.length > 1)"
                @contextmenu.stop.prevent="openMenu($event, currentExpandedProvider, model)"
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
                <span v-if="draggable && currentExpandedProvider.models.length > 1" class="catalog-grip" :title="t('settings.provider.dragToSort')"><GripVertical class="size-3.5" aria-hidden="true" /></span>
                <Check v-if="currentExpandedProvider.id === activeProviderId && model === selectedModel" class="provider-model-check size-3.5" aria-hidden="true" />
              </UiButton>
            </div>
          </div>

          <div v-else class="provider-model-empty">{{ $t('chatUi.noAvailableModels') }}</div>
        </div>
      </div>

      <div v-if="saveError" class="catalog-error" role="alert">{{ saveError }}</div>
      <CatalogDeleteDialog v-if="pendingDelete" :target="pendingDelete" @cancel="pendingDelete = null" @confirm="confirmDelete" />
    </div></UiFloatingSurface>

    <UiFloatingSurface v-if="open && menu"><div ref="menuRef" class="provider-model-menu" role="menu"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @contextmenu.prevent.stop @click.stop
      @keydown.esc.prevent.stop="menu = null" @keydown.tab.prevent="menu = null">
      <UiButton variant="ghost" size="row" role="menuitem" type="button" @click="requestDelete">
        <Trash2 class="size-3.5" aria-hidden="true" />
        {{ menu.target.model !== undefined ? t('settings.provider.deleteModel') : t('settings.provider.deleteProvider') }}
      </UiButton>
    </div></UiFloatingSurface>
  </UiPageTeleport>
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

.provider-model-trigger[data-slot='button'] {
  min-width: 0;
  max-width: 220px;
  height: 36px;
  padding: 0 12px;
  border-radius: var(--ui-radius-control);
  font-size: 13px;
}

.provider-model-trigger.has-tuning {
  max-width: 100%;
  height: 28px;
  gap: 7px;
  padding: 0 9px 0 11px;
  border-radius: 999px;
  corner-shape: round;
  background: color-mix(in srgb, var(--ui-field) 45%, transparent);
  box-shadow: inset 0 0 0 1px var(--ui-stroke);
  @apply text-ui-caption;
}

.provider-model-trigger.has-tuning:is(:hover, .open) {
  background: var(--ui-field);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-primary) 35%, transparent);
}

.provider-model-value, .provider-model-source,
.provider-model-provider-name, .provider-model-item-label {
  @apply min-w-0 truncate;
}

.provider-model-source {
  max-width: 88px;
  color: var(--ui-muted);
  font-weight: 400;
}

.provider-model-effort {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 4px;
  padding-left: 8px;
  border-left: 1px solid var(--ui-stroke);
  color: var(--ui-accent-ink);
  line-height: 14px;
}

.provider-model-trigger.is-composer {
  flex: 0 1 auto;
  max-width: 100%;
  height: 32px;
  padding-inline: 6px;
  gap: 5px;
  color: var(--ui-ink);
  border-radius: var(--ui-radius-sm);
}
.provider-model-trigger.is-composer:is(:hover, .open) {
  background: var(--ui-field-hover);
}
.is-composer .provider-model-effort {
  display: block;
  max-width: 50%;
  padding: 0;
  border: 0;
  color: var(--ui-muted);
  @apply truncate text-ui-caption font-normal;
}

.provider-model-caret {
  color: var(--ui-muted);
  transition: transform 160ms ease;
}
.provider-model-trigger.open .provider-model-caret { transform: rotate(180deg); }

.provider-model-panel {
  --inset: color-mix(in srgb, var(--ui-canvas) 70%, var(--ui-floating));
  z-index: 10000;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: auto;
  overscroll-behavior: contain;
  container: model-panel / inline-size;
}

.provider-model-main {
  flex: 0 1 auto;
  min-height: 40px;
  display: grid;
  grid-template-columns: minmax(92px, 32%) minmax(0, 1fr);
}

.provider-model-providers-column, .provider-model-list {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.provider-model-providers-column {
  padding: 5px;
  border-right: 1px solid var(--ui-stroke);
  background: color-mix(in srgb, var(--inset) 48%, transparent);
}
.provider-model-models-column {
  display: flex;
  flex-direction: column;
  padding: 5px;
  overflow: hidden;
}

.provider-model-provider, .provider-model-item {
  justify-content: space-between;
  gap: 5px;
  width: 100%;
  min-height: 0;
  height: 30px;
  padding: 0 8px;
  color: var(--ui-ink);
  border-radius: 9px;
  @apply text-ui-caption;
}
.provider-model-provider:focus-visible, .provider-model-item:focus-visible { outline-offset: -2px; }
@container model-panel (max-width: 350px) {
  .provider-model-provider { gap: 4px; padding-inline: 5px; }
}
.provider-model-provider:hover, .provider-model-item:hover { background: var(--ui-hover); }
.provider-model-provider.active { background: var(--ui-field-hover); }
.provider-model-provider.selected, .provider-model-item.selected {
  color: var(--ui-accent-ink);
  font-weight: 600;
}
.provider-model-item.selected { background: var(--app-accent-wash); }
.provider-model-item-label { margin-right: auto; }
.catalog-grip { display: none; cursor: grab; color: var(--ui-muted); }
:is(.provider-model-provider, .provider-model-item):hover .catalog-grip { display: inline-flex; }
.provider-model-provider:hover:has(.catalog-grip) .provider-model-count { display: none; }
.provider-model-main [data-dragging] { opacity: 0.45; }
.provider-model-main [data-drop-side='before'] { box-shadow: inset 0 2px var(--ui-primary); }
.provider-model-main [data-drop-side='after'] { box-shadow: inset 0 -2px var(--ui-primary); }

.provider-model-menu { position: fixed; z-index: 10001; min-width: 144px; padding: 4px; }
.provider-model-menu button { width: 100%; color: var(--app-danger); }
.provider-model-menu button:hover { background: color-mix(in srgb, var(--app-danger) 10%, transparent); }
.catalog-error { padding: 6px 10px; color: var(--app-danger); overflow-wrap: anywhere; @apply text-ui-caption; }
.provider-model-count {
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
  font-weight: 400;
}
.provider-model-list { flex: 1; }
.provider-model-list-content { position: relative; }
.provider-model-item { position: absolute; left: 0; box-sizing: border-box; }
.provider-model-empty { padding: 5px 8px; @apply text-ui-caption text-muted-foreground; }
</style>
