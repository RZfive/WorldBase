<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import './tab-registry-entries'
import { DEFAULT_WORKSPACE_WIDTH, workspaceBrowserSurfaces, workspaceBrowserSurfacesKey, type WorkspaceBrowserSurface } from './workspace-store'
import {
  getWorkspaceTabDefinition,
  listUserAddableWorkspaceTabDefinitions,
  type WorkspaceTabInstance
} from './tab-registry'

const props = withDefaults(defineProps<{
  visible: boolean
  tabs: WorkspaceTabInstance[]
  activeTabId?: string | null
  workspaceWidth?: number
  conversationId?: string | null
  isolated?: boolean
  compact?: boolean
  browserSurfaces?: Map<string, WorkspaceBrowserSurface>
  addableKinds?: string[]
}>(), {
  activeTabId: null,
  conversationId: null
})

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'closeTab', tabId: string): void
  (e: 'activateTab', tabId: string): void
  (e: 'addTab', kind: string): void
  (e: 'updateWidth', width: number): void
  (e: 'insertSelectionTag', tag: string): void
  (e: 'updateTabState', tab: WorkspaceTabInstance, state: unknown): void
}>()

const { t } = useI18n()
provide(workspaceBrowserSurfacesKey, props.browserSurfaces ?? workspaceBrowserSurfaces)

const panelRoot = ref<HTMLElement | null>(null)
const showAddMenu = ref(false)
const showTabActions = ref(false)
/** Live instance of the active tab body; action ids map to its exposed methods. */
const tabBodyRef = ref<{ [key: string]: () => unknown } | null>(null)
const tabContextMenu = ref<{ tab: WorkspaceTabInstance; x: number; y: number } | null>(null)

// The actions menu sits 6px below its button; without a grace timer the menu
// closes the instant the pointer crosses that gap, making it unreachable.
let tabActionsCloseTimer = 0

function openTabActions (): void {
  window.clearTimeout(tabActionsCloseTimer)
  if (activeTabActions.value.length > 0) showTabActions.value = true
}

function scheduleCloseTabActions (): void {
  window.clearTimeout(tabActionsCloseTimer)
  tabActionsCloseTimer = window.setTimeout(() => {
    showTabActions.value = false
  }, 200)
}

function hideTabActionsNow (): void {
  window.clearTimeout(tabActionsCloseTimer)
  showTabActions.value = false
}

const CONVERSATION_SIDEBAR_WIDTH = 252
const MIN_CHAT_MAIN_WIDTH = 640
const MIN_COMPACT_MAIN_WIDTH = 360
const MIN_COMPACT_WORKSPACE_WIDTH = 260
const DEFAULT_COMPACT_WORKSPACE_WIDTH = 360
const FALLBACK_MIN_WIDTH = 720
const FALLBACK_MAX_WIDTH = 1320

const workspaceWidth = computed(() => props.workspaceWidth ?? (props.compact ? DEFAULT_COMPACT_WORKSPACE_WIDTH : DEFAULT_WORKSPACE_WIDTH))

let resizeStartX = 0
let resizeStartWidth = 0
let resizing = false
let layoutObserver: ResizeObserver | null = null
let tabsScrollObserver: ResizeObserver | null = null

const activeTab = computed<WorkspaceTabInstance | null>(() => {
  return props.tabs.find(tab => tab.id === props.activeTabId) || null
})

const activeDefinition = computed(() => {
  return activeTab.value ? getWorkspaceTabDefinition(activeTab.value.kind) : null
})

const activeTabComponent = computed(() => activeDefinition.value?.component || null)

/** Reactive prop bag resolved by the active tab kind (folder/document read the workspace store). */
const activeTabProps = computed<Record<string, unknown>>(() => {
  const tab = activeTab.value
  if (!tab) return {}
  const onUpdateWorkspace = (state: unknown) => emit('updateTabState', tab, state)
  if (props.isolated && tab.kind === 'folder') {
    return {
      onUpdateWorkspace,
      rootPath: tab.state?.rootPath,
      rootName: tab.state?.rootName,
      activeFilePath: tab.state?.activeFilePath,
      trackChatContext: false
    }
  }
  return {
    ...activeDefinition.value?.resolveProps?.(tab),
    ...(props.isolated && ['browser', 'project', 'terminal'].includes(tab.kind) ? { trackChatContext: false } : {}),
    onUpdateWorkspace
  }
})

const addableDefinitions = computed(() => {
  return listUserAddableWorkspaceTabDefinitions()
    .filter(definition => {
      if (props.addableKinds && !props.addableKinds.includes(definition.kind)) return false
      if (!definition.singleton) return true
      return !props.tabs.some(tab => tab.kind === definition.kind)
    })
})

const activeTabActions = computed(() => {
  const tab = activeTab.value
  if (!tab) return []
  const actions = activeDefinition.value?.getActions?.(tab) ?? []
  return props.isolated ? actions.filter(action => action.id !== 'aiOperate' && !action.id.startsWith('insert')) : actions
})

function getTabDefinition (tab: WorkspaceTabInstance) {
  return getWorkspaceTabDefinition(tab.kind)
}

function getTabLabel (tab: WorkspaceTabInstance): string {
  return tab.title || t(getTabDefinition(tab)?.titleKey || 'chatUi.workspaceTabUnknown')
}

function getChatLayoutWidth (): number {
  return panelRoot.value?.parentElement?.clientWidth || Math.max(0, window.innerWidth - CONVERSATION_SIDEBAR_WIDTH)
}

function getMaxWorkspaceWidth (): number {
  const maxByParent = getChatLayoutWidth() - (props.compact ? MIN_COMPACT_MAIN_WIDTH : MIN_CHAT_MAIN_WIDTH)
  const kindMax = activeDefinition.value?.maxWidth ?? FALLBACK_MAX_WIDTH
  return Math.max(props.compact ? MIN_COMPACT_WORKSPACE_WIDTH : 320, Math.min(kindMax, Math.round(maxByParent)))
}

function clampWidth (value: number): number {
  const kindMin = props.compact ? MIN_COMPACT_WORKSPACE_WIDTH : (activeDefinition.value?.minWidth ?? FALLBACK_MIN_WIDTH)
  const maxWorkspaceWidth = getMaxWorkspaceWidth()
  const minWorkspaceWidth = Math.min(kindMin, maxWorkspaceWidth)
  return Math.min(maxWorkspaceWidth, Math.max(minWorkspaceWidth, Math.round(value)))
}

function startResize (event: MouseEvent): void {
  resizeStartX = event.clientX
  resizeStartWidth = clampWidth(workspaceWidth.value)
  resizing = true
  document.addEventListener('mousemove', onResizeMove)
  document.addEventListener('mouseup', stopResize)
  document.body.style.cursor = 'ew-resize'
  document.body.style.userSelect = 'none'
}

function resetToDefaultWidth (): void {
  const defaultWidth = props.compact ? DEFAULT_COMPACT_WORKSPACE_WIDTH : activeDefinition.value?.defaultWidth
  if (typeof defaultWidth === 'number') {
    emit('updateWidth', clampWidth(defaultWidth))
  }
}

function onResizeMove (event: MouseEvent): void {
  const delta = resizeStartX - event.clientX
  emit('updateWidth', clampWidth(resizeStartWidth + delta))
}

function stopResize (): void {
  document.removeEventListener('mousemove', onResizeMove)
  document.removeEventListener('mouseup', stopResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  resizing = false
}

function bindLayoutObserver (): void {
  if (typeof ResizeObserver === 'undefined') return
  const parent = panelRoot.value?.parentElement
  if (!parent) return

  layoutObserver?.disconnect()
  layoutObserver = new ResizeObserver(() => {
    if (resizing || !props.visible) return
    const next = clampWidth(workspaceWidth.value)
    if (next !== workspaceWidth.value) emit('updateWidth', next)
  })
  layoutObserver.observe(parent)
}

// Activating a tab with different bounds re-clamps the shared panel width.
watch(
  () => props.activeTabId,
  async () => {
    showAddMenu.value = false
    showTabActions.value = false
    tabContextMenu.value = null
    if (!props.visible) return
    await nextTick()
    const next = clampWidth(workspaceWidth.value)
    if (next !== workspaceWidth.value) emit('updateWidth', next)
    void scrollActiveTabIntoView()
  }
)

watch(
  () => props.visible,
  async (visible) => {
    if (!visible) {
      stopResize()
      showAddMenu.value = false
      tabContextMenu.value = null
      layoutObserver?.disconnect()
      layoutObserver = null
      unbindTabsScrollObserver()
      return
    }
    await nextTick()
    bindLayoutObserver()
    bindTabsScrollObserver()
    updateTabsScrollState()
    void scrollActiveTabIntoView()
  },
  { immediate: true }
)

onMounted(() => {
  if (!props.visible) return
  void nextTick(() => {
    bindLayoutObserver()
    bindTabsScrollObserver()
    updateTabsScrollState()
  })
})

onBeforeUnmount(() => {
  stopResize()
  window.clearTimeout(tabActionsCloseTimer)
  window.removeEventListener('keydown', onContextMenuKeydown)
  layoutObserver?.disconnect()
  layoutObserver = null
  unbindTabsScrollObserver()
})

function handleAddTab (kind: string): void {
  showAddMenu.value = false
  emit('addTab', kind)
}

/** Dispatches a page action to the active tab body's exposed method. */
function runTabAction (actionId: string): void {
  hideTabActionsNow()
  void tabBodyRef.value?.[actionId]?.()
}

// --- Tab quick close: middle click + right-click context menu ---

/** Middle-click closes the tab, matching the common browser/editor convention. */
function onTabMouseDown (event: MouseEvent, tabId: string): void {
  if (event.button !== 1) return
  event.preventDefault()
  emit('closeTab', tabId)
}

const CONTEXT_MENU_MIN_WIDTH = 176
const CONTEXT_MENU_EST_HEIGHT = 116

function openTabContextMenu (tab: WorkspaceTabInstance, event: MouseEvent): void {
  tabContextMenu.value = {
    tab,
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - CONTEXT_MENU_MIN_WIDTH - 8)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - CONTEXT_MENU_EST_HEIGHT - 8))
  }
}

function closeTabContextMenu (): void {
  tabContextMenu.value = null
}

function onContextMenuKeydown (event: KeyboardEvent): void {
  if (event.key === 'Escape') closeTabContextMenu()
}

watch(tabContextMenu, (menu) => {
  if (menu) window.addEventListener('keydown', onContextMenuKeydown)
  else window.removeEventListener('keydown', onContextMenuKeydown)
})

const contextTabCountToRight = computed(() => {
  const menu = tabContextMenu.value
  if (!menu) return 0
  const index = props.tabs.findIndex(tab => tab.id === menu.tab.id)
  return index < 0 ? 0 : props.tabs.length - 1 - index
})

function handleContextCloseTab (): void {
  const tab = tabContextMenu.value?.tab
  closeTabContextMenu()
  if (tab) emit('closeTab', tab.id)
}

/** Closes every other tab through the same closeTab pipeline; the anchor stays. */
function handleContextCloseOtherTabs (): void {
  const keepTabId = tabContextMenu.value?.tab.id
  closeTabContextMenu()
  if (!keepTabId) return
  for (const tab of props.tabs) {
    if (tab.id !== keepTabId) emit('closeTab', tab.id)
  }
}

function handleContextCloseTabsToRight (): void {
  const menu = tabContextMenu.value
  closeTabContextMenu()
  if (!menu) return
  const index = props.tabs.findIndex(tab => tab.id === menu.tab.id)
  if (index < 0) return
  for (const tab of props.tabs.slice(index + 1)) emit('closeTab', tab.id)
}

// --- Tab strip overflow: edge fade hints + keep active tab in view ---

const TABS_FADE_WIDTH = 24

const tabsScrollRef = ref<HTMLElement | null>(null)
const tabsCanScrollLeft = ref(false)
const tabsCanScrollRight = ref(false)

function updateTabsScrollState (): void {
  const el = tabsScrollRef.value
  if (!el) return
  tabsCanScrollLeft.value = el.scrollLeft > 1
  tabsCanScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
}

/** Mask vars drive the edge fade; a 0px stop renders as a hard (invisible) edge. */
const tabsScrollStyle = computed(() => ({
  '--tabs-fade-left': `${tabsCanScrollLeft.value ? TABS_FADE_WIDTH : 0}px`,
  '--tabs-fade-right': `${tabsCanScrollRight.value ? TABS_FADE_WIDTH : 0}px`
}))

function bindTabsScrollObserver (): void {
  if (typeof ResizeObserver === 'undefined') return
  const el = tabsScrollRef.value
  if (!el) return
  tabsScrollObserver?.disconnect()
  tabsScrollObserver = new ResizeObserver(() => updateTabsScrollState())
  tabsScrollObserver.observe(el)
}

function unbindTabsScrollObserver (): void {
  tabsScrollObserver?.disconnect()
  tabsScrollObserver = null
}

/** Scrolls the activated tab into view when the strip overflows. */
async function scrollActiveTabIntoView (): Promise<void> {
  await nextTick()
  const strip = tabsScrollRef.value
  const activeEl = strip?.querySelector<HTMLElement>('.workspace-tab.active')
  if (!strip || !activeEl) return
  const stripRect = strip.getBoundingClientRect()
  const rect = activeEl.getBoundingClientRect()
  const start = rect.left - stripRect.left + strip.scrollLeft
  const end = start + rect.width
  if (start - 12 < strip.scrollLeft) {
    strip.scrollTo({ left: Math.max(0, start - 12), behavior: 'smooth' })
  } else if (end + 12 > strip.scrollLeft + strip.clientWidth) {
    strip.scrollTo({ left: Math.min(strip.scrollWidth - strip.clientWidth, end - strip.clientWidth + 12), behavior: 'smooth' })
  }
}

watch(
  () => props.tabs,
  async () => {
    await nextTick()
    updateTabsScrollState()
  },
  { deep: true }
)
</script>

<template>
  <Transition name="workspace-drawer" appear>
  <aside
    v-if="visible"
    ref="panelRoot"
    class="workspace-panel"
    :class="{ 'workspace-panel-compact': compact }"
    :style="{ width: `${workspaceWidth}px`, flexBasis: `${workspaceWidth}px`, maxWidth: `${workspaceWidth}px`, '--workspace-content-width': `${workspaceWidth}px` }"
  >
    <div
      class="workspace-resize-handle"
      @mousedown.prevent="startResize"
      @dblclick.prevent="resetToDefaultWidth"
    ></div>

    <div class="workspace-panel-shell">
      <header class="workspace-tab-strip">
        <div
          ref="tabsScrollRef"
          class="workspace-tabs-scroll"
          :style="tabsScrollStyle"
          @scroll.passive="updateTabsScrollState"
        >
          <div
            v-for="tab in tabs"
            :key="tab.id"
            :class="['workspace-tab', { active: tab.id === activeTabId }]"
            role="button"
            tabindex="0"
            :title="getTabLabel(tab)"
            @click="emit('activateTab', tab.id)"
            @keydown.enter.prevent="emit('activateTab', tab.id)"
            @mousedown="onTabMouseDown($event, tab.id)"
            @contextmenu.prevent="openTabContextMenu(tab, $event)"
          >
            <svg class="workspace-tab-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="getTabDefinition(tab)?.icon || ''"></svg>
            <span class="workspace-tab-label">{{ getTabLabel(tab) }}</span>
            <UiButton variant="ghost" size="icon-sm"
              class="workspace-tab-close"
              type="button"
              :title="t('common.close')"
              @click.stop="emit('closeTab', tab.id)"
            >×</UiButton>
          </div>
        </div>

        <div class="workspace-tab-strip-actions">
          <div class="workspace-add-wrap">
            <UiButton variant="secondary" size="sm"
              class="workspace-add-btn"
              type="button"
              :title="t('chatUi.addWorkspaceTab')"
              :disabled="addableDefinitions.length === 0"
              @click="showAddMenu = !showAddMenu"
            >+</UiButton>
            <div v-if="showAddMenu" class="workspace-add-backdrop" @click="showAddMenu = false"></div>
            <div v-if="showAddMenu" class="workspace-add-menu">
              <UiButton variant="ghost" size="row"
                v-for="definition in addableDefinitions"
                :key="definition.kind"
                class="workspace-add-option"
                type="button"
                @click="handleAddTab(definition.kind)"
              >
                <svg class="workspace-add-option-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="definition.icon"></svg>
                <span>{{ t(definition.titleKey) }}</span>
              </UiButton>
            </div>
          </div>

          <div
            class="workspace-actions-wrap"
            @mouseenter="openTabActions"
            @mouseleave="scheduleCloseTabActions"
          >
            <UiButton variant="ghost" size="icon-sm"
              class="workspace-actions-btn"
              type="button"
              :title="t('chatUi.workspaceTabActions')"
              :disabled="activeTabActions.length === 0"
              @click="showTabActions = !showTabActions"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/>
              </svg>
            </UiButton>
            <div
              v-if="showTabActions"
              class="workspace-actions-menu"
              @mouseenter="openTabActions"
              @mouseleave="scheduleCloseTabActions"
            >
              <UiButton variant="ghost" size="row"
                v-for="action in activeTabActions"
                :key="action.id"
                class="workspace-actions-option"
                type="button"
                @mousedown.prevent
                @click="runTabAction(action.id)"
              >{{ t(action.labelKey) }}</UiButton>
            </div>
          </div>

          <UiButton variant="ghost" size="icon-sm" class="workspace-panel-close" type="button" :title="t('chatUi.closeWorkspace')" @click="emit('close')">×</UiButton>
        </div>
      </header>

      <div class="workspace-panel-content">
        <KeepAlive :max="isolated ? 1 : undefined">
          <component
            :is="activeTabComponent"
            v-if="activeTab && activeTabComponent"
            ref="tabBodyRef"
            :key="activeTab.id"
            :tab="activeTab"
            :workspace-width="workspaceWidth"
            :conversation-id="conversationId"
            v-bind="activeTabProps"
            @insert-selection-tag="(tag: string) => emit('insertSelectionTag', tag)"
          />
        </KeepAlive>

        <div v-if="!activeTab" class="workspace-panel-empty">
          <div class="workspace-panel-empty-title">{{ t('chatUi.workspaceEmpty') }}</div>
          <div class="workspace-panel-empty-actions">
            <UiButton variant="secondary" size="sm"
              v-for="definition in addableDefinitions"
              :key="definition.kind"
              class="workspace-panel-empty-btn"
              type="button"
              @click="handleAddTab(definition.kind)"
            >
              <svg class="workspace-panel-empty-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="definition.icon"></svg>
              <span>{{ t(definition.titleKey) }}</span>
            </UiButton>
          </div>
        </div>
      </div>
    </div>

    <template v-if="tabContextMenu">
      <div
        class="workspace-tab-context-backdrop"
        @click="closeTabContextMenu"
        @contextmenu.prevent="closeTabContextMenu"
      ></div>
      <div
        class="workspace-tab-context-menu"
        :style="{ left: `${tabContextMenu.x}px`, top: `${tabContextMenu.y}px` }"
      >
        <UiButton variant="ghost" size="row" class="workspace-tab-context-option" type="button" @click="handleContextCloseTab">
          {{ t('chatUi.closeWorkspaceTab') }}
        </UiButton>
        <UiButton variant="ghost" size="row"
          class="workspace-tab-context-option"
          type="button"
          :disabled="tabs.length <= 1"
          @click="handleContextCloseOtherTabs"
        >{{ t('chatUi.closeOtherWorkspaceTabs') }}</UiButton>
        <UiButton variant="ghost" size="row"
          class="workspace-tab-context-option"
          type="button"
          :disabled="contextTabCountToRight === 0"
          @click="handleContextCloseTabsToRight"
        >{{ t('chatUi.closeRightWorkspaceTabs') }}</UiButton>
      </div>
    </template>
  </aside>
  </Transition>
</template>

<style scoped>
@reference '../../../tailwind.css';

.workspace-panel {
  position: relative;
  flex: 0 0 auto;
  min-width: 0;
  height: 100%;
  /* The divider is drawn by .workspace-resize-handle (single 1px hairline that
     doubles as the drag affordance) instead of a border here. */
  @apply [background:var(--app-panel)] text-foreground;
  overflow: hidden;
  transform-origin: right center;
}

.workspace-drawer-enter-active {
  transition: width 420ms cubic-bezier(.16, 1, .3, 1), flex-basis 420ms cubic-bezier(.16, 1, .3, 1), opacity 320ms ease;
}
.workspace-drawer-leave-active {
  pointer-events: none;
  transition: width 360ms cubic-bezier(.4, 0, .2, 1), flex-basis 360ms cubic-bezier(.4, 0, .2, 1), opacity 300ms ease;
}
.workspace-drawer-enter-from,
.workspace-drawer-leave-to {
  width: 0 !important;
  flex-basis: 0 !important;
  opacity: 0;
}
.workspace-drawer-enter-active .workspace-resize-handle { pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
  .workspace-drawer-enter-active,
  .workspace-drawer-leave-active { transition: none; }
}

.workspace-resize-handle {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  z-index: 6;
  /* The ::before hairline below is the visible divider; this invisible
     full-height band overlays it so the drag can start anywhere along the seam.
     Narrow enough (8px) to stay clear of the tab strip's 10px inset. */
  width: 8px;
  cursor: ew-resize;
  touch-action: none;
}

/* Hover affordance: the hairline tints accent and thickens to 2px in place. */
.workspace-resize-handle::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 1px;
  @apply [background:var(--app-border)];
  transition: width 0.14s ease, background 0.14s ease;
}

.workspace-resize-handle:hover::before,
.workspace-resize-handle:active::before {
  width: 2px;
  background: color-mix(in srgb, var(--app-accent-strong, #3b82f6) 62%, transparent);
}

.workspace-panel-shell {
  width: var(--workspace-content-width);
  flex-shrink: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.workspace-panel-compact .workspace-panel-shell {
  container: compact-workspace / inline-size;
}

.workspace-tab-strip {
  flex: 0 0 auto;
  /* Mirrors ChatHeader's 49px so both top bars and their hairlines align
     across the divider when the workspace is open. */
  height: 49px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--app-border) 55%, transparent);
  background: linear-gradient(180deg, var(--app-panel-subtle), var(--app-panel));
}

.workspace-tabs-scroll {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: none;
  /* Edge fade hints that more tabs lie beyond the visible strip; the custom
     properties jump between 0px (hard edge) and the fade width as overflow
     appears/disappears on each side. Masks paint only — hit targets stay whole. */
  --tabs-fade-left: 0px;
  --tabs-fade-right: 0px;
  -webkit-mask-image: linear-gradient(to right, transparent, #000 var(--tabs-fade-left), #000 calc(100% - var(--tabs-fade-right)), transparent);
  mask-image: linear-gradient(to right, transparent, #000 var(--tabs-fade-left), #000 calc(100% - var(--tabs-fade-right)), transparent);
}

.workspace-tabs-scroll::-webkit-scrollbar {
  display: none;
}

.workspace-tab {
  flex: 0 0 auto;
  max-width: 180px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 6px 0 10px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid color-mix(in srgb, var(--app-border) 62%, transparent);
  @apply text-muted-foreground cursor-pointer;
  user-select: none;
}

.workspace-panel-compact .workspace-tab {
  max-width: min(180px, 100%);
}

.workspace-tab:hover {
  background: color-mix(in srgb, var(--app-panel-muted) 72%, transparent);
  @apply text-foreground;
}

.workspace-tab.active {
  border-color: color-mix(in srgb, var(--app-accent) 46%, transparent);
  background: color-mix(in srgb, var(--app-accent-soft) 46%, var(--app-panel));
  @apply text-(--app-text-strong);
}

.workspace-tab-icon {
  width: 15px;
  height: 15px;
  flex: 0 0 auto;
}

.workspace-tab-label {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption font-bold;
}

.workspace-tab-close {
  flex: 0 0 auto;
  width: 18px;
  opacity: 0;
  @apply cursor-pointer;
}

.workspace-tab:hover .workspace-tab-close,
.workspace-tab.active .workspace-tab-close {
  opacity: 0.75;
}

.workspace-tab-close:hover {
  opacity: 1;
  @apply text-(--app-text-strong);
}

.workspace-tab-strip-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
}

.workspace-add-wrap,
.workspace-actions-wrap {
  position: relative;
}

.workspace-actions-btn {
  width: 26px;
  @apply cursor-pointer;
  display: inline-flex;
}

.workspace-actions-btn:hover:not(:disabled) {
  @apply text-(--app-text-strong);
}

.workspace-actions-btn:disabled {
  @apply cursor-default;
  opacity: 0.4;
}

.workspace-actions-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 21;
  min-width: 170px;
  padding: 5px;
  @apply rounded-md;
  border: 1px solid color-mix(in srgb, var(--app-border) 82%, transparent);
  background: color-mix(in srgb, var(--app-panel) 97%, transparent);
  backdrop-filter: none;
  box-shadow: none;
}

/* Bridges the 6px gap above the menu so the hover target is continuous. */
.workspace-actions-menu::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: -7px;
  height: 7px;
}

.workspace-actions-option {
  width: 100%;
  display: flex;
  align-items: center;
  padding: 8px 10px;
  @apply cursor-pointer whitespace-nowrap;
}

.workspace-tab-context-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
}

.workspace-tab-context-menu {
  position: fixed;
  z-index: 41;
  min-width: 176px;
  padding: 5px;
  @apply rounded-md;
  border: 1px solid color-mix(in srgb, var(--app-border) 82%, transparent);
  background: color-mix(in srgb, var(--app-panel) 97%, transparent);
  backdrop-filter: none;
  box-shadow: none;
}

.workspace-tab-context-option {
  width: 100%;
  display: flex;
  align-items: center;
  padding: 8px 10px;
  @apply cursor-pointer whitespace-nowrap;
}

.workspace-tab-context-option:disabled {
  @apply cursor-default;
  opacity: 0.4;
}

.workspace-add-btn {
  width: 26px;
  @apply cursor-pointer;
}

.workspace-add-btn:hover:not(:disabled) {
  @apply text-(--app-text-strong);
}

.workspace-add-btn:disabled {
  @apply cursor-not-allowed;
  opacity: 0.45;
}

.workspace-add-backdrop {
  position: fixed;
  inset: 0;
  z-index: 20;
}

.workspace-add-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 21;
  min-width: 180px;
  padding: 5px;
  @apply rounded-md;
  border: 1px solid color-mix(in srgb, var(--app-border) 82%, transparent);
  background: color-mix(in srgb, var(--app-panel) 97%, transparent);
  backdrop-filter: none;
  box-shadow: none;
}

.workspace-add-option {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 10px;
  @apply cursor-pointer;
}

.workspace-add-option-icon {
  width: 16px;
  height: 16px;
  @apply text-muted-foreground;
}

.workspace-panel-close {
  width: 28px;
  @apply cursor-pointer;
}

.workspace-panel-close:hover {
  @apply text-(--app-text-strong);
}

.workspace-panel-content {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.workspace-panel-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 24px;
}

.workspace-panel-empty-title {
  @apply text-muted-foreground text-ui-caption font-bold;
}

.workspace-panel-empty-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.workspace-panel-empty-btn {
  min-width: 200px;
  display: inline-flex;
  @apply cursor-pointer;
}

.workspace-panel-empty-icon {
  width: 16px;
  height: 16px;
  @apply text-muted-foreground;
}
</style>
