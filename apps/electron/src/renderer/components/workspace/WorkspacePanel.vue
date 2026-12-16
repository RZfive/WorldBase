<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import './tab-registry-entries'
import { DEFAULT_WORKSPACE_WIDTH, workspaceWidths } from './workspace-width'
import {
  getDocumentTabFilePath, hasDirtyWorkspaceTabs, isWorkspaceTabDirty, normalizeDocumentFileKey,
  workspaceBrowserSurfaces, workspaceBrowserSurfacesKey, type WorkspaceBrowserSurface
} from './workspace-store'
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
  editableFolders?: boolean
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
  (e: 'addTab', kind: string, payload?: Record<string, unknown>): void
  (e: 'updateWidth', width: number): void
  (e: 'insertSelectionTag', tag: string): void
  (e: 'updateTabState', tab: WorkspaceTabInstance, state: unknown): void
  (e: 'editWorkspace'): void
}>()

const { t } = useI18n()
provide(workspaceBrowserSurfacesKey, props.browserSurfaces ?? workspaceBrowserSurfaces)

const panelRoot = ref<HTMLElement | null>(null)
const showAddMenu = ref(false)
const showTabActions = ref(false)
const showSwitcher = ref(false)
const switcherInput = ref<HTMLInputElement | null>(null)
const switcherList = ref<HTMLElement | null>(null)
const switcherListId = useId()
const switcherQuery = ref('')
const switcherIndex = ref(0)
const recentDocuments = ref<ConversationDocumentReference[]>([])
/** Live instance of the active tab body; action ids map to its exposed methods. */
const tabBodyRef = ref<{ [key: string]: () => unknown } | null>(null)
const tabContextMenu = ref<{ tab: WorkspaceTabInstance; x: number; y: number } | null>(null)

// The actions menu sits 6px below its button; without a grace timer the menu
// closes the instant the pointer crosses that gap, making it unreachable.
let tabActionsCloseTimer = 0

function openTabActions (): void {
  if (showSwitcher.value || showAddMenu.value) return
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

const hostWidth = ref(0)
const DEFAULT_COMPACT_WORKSPACE_WIDTH = 360
let previousCursor = ''
let previousUserSelect = ''
let resizeStartX = 0
let resizeStartWidth = 0
const resizing = ref(false)
let layoutObserver: ResizeObserver | null = null
let tabsScrollObserver: ResizeObserver | null = null

const activeTab = computed<WorkspaceTabInstance | null>(() => {
  return props.tabs.find(tab => tab.id === props.activeTabId) || null
})

const activeDefinition = computed(() => {
  return activeTab.value ? getWorkspaceTabDefinition(activeTab.value.kind) : null
})

const bounds = computed(() => workspaceWidths(
  props.workspaceWidth ?? (props.compact ? DEFAULT_COMPACT_WORKSPACE_WIDTH : DEFAULT_WORKSPACE_WIDTH),
  hostWidth.value, activeDefinition.value, props.compact
))
const workspaceWidth = computed(() => bounds.value.width)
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
    ...(tab.kind === 'folder' ? { onOpenDocument: openDocument, allowMultiSelect: props.editableFolders } : {}),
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
  if (tab.kind === 'folder' && props.editableFolders && !props.isolated && activeTabProps.value.rootPath) {
    return [{ id: 'editWorkspace', labelKey: 'chatUi.editWorkspace' }, ...actions]
  }
  return props.isolated ? actions.filter(action => action.id !== 'aiOperate' && !action.id.startsWith('insert')) : actions
})

function getTabDefinition (tab: WorkspaceTabInstance) {
  return getWorkspaceTabDefinition(tab.kind)
}

function getTabLabel (tab: WorkspaceTabInstance): string {
  return tab.title || t(getTabDefinition(tab)?.titleKey || 'chatUi.workspaceTabUnknown')
}

function getTabDetail (tab: WorkspaceTabInstance): string {
  const path = tab.state?.filePath || tab.state?.rootPath || tab.state?.cwd
  if (typeof path === 'string') return path
  const url = tab.state?.url
  if (typeof url === 'string') {
    try { return new URL(url).hostname } catch { /* Empty address bar. */ }
  }
  return t(getTabDefinition(tab)?.titleKey || 'chatUi.workspaceTabUnknown')
}

function openDocument (document: ConversationDocumentReference): void {
  if (props.isolated) return
  emit('addTab', 'document', { filePath: document.filePath, fileName: document.fileName })
}

// Keep only explicitly closed local document references in memory. Never
// persist edit buffers, browser state or terminal sessions in the switcher.
function closeTabs (tabs: WorkspaceTabInstance[]): void {
  const dirty = tabs.filter(tab => isWorkspaceTabDirty(tab.id))
  if (dirty.length && !window.confirm(t('chatUi.sidebarWorkDiscard', { names: dirty.map(getTabLabel).join('\n') }))) return
  for (const tab of tabs) {
    rememberClosedDocument(tab)
    emit('closeTab', tab.id)
  }
}

function rememberClosedDocument (tab: WorkspaceTabInstance): void {
  const path = getDocumentTabFilePath(tab)
  if (!props.isolated && tab.kind === 'document' && !tab.state?.ephemeral && path) {
    const fileName = typeof tab.state?.fileName === 'string' ? tab.state.fileName : getTabLabel(tab)
    recentDocuments.value = [
      { filePath: path, fileName },
      ...recentDocuments.value.filter(doc => normalizeDocumentFileKey(doc.filePath) !== normalizeDocumentFileKey(path))
    ].slice(0, 8)
  }
}

function dismissMenus (): void {
  hideTabActionsNow()
  showAddMenu.value = false
  showSwitcher.value = false
  switcherQuery.value = ''
  tabContextMenu.value = null
}

watch(() => props.conversationId, () => {
  dismissMenus()
  recentDocuments.value = []
})

const switcherItems = computed(() => {
  const query = switcherQuery.value.trim().toLowerCase()
  const openPaths = new Set(props.tabs.filter(tab => tab.kind === 'document').map(tab => normalizeDocumentFileKey(getDocumentTabFilePath(tab))))
  const open = props.tabs.map(tab => ({
    id: tab.id, kind: tab.kind, title: getTabLabel(tab), detail: getTabDetail(tab), recent: false
  }))
  const closed = recentDocuments.value
    .filter(doc => !openPaths.has(normalizeDocumentFileKey(doc.filePath)))
    .map(doc => ({ id: 'closed-' + doc.filePath, kind: 'document', title: doc.fileName, detail: doc.filePath, recent: true }))
  return [...open, ...closed].filter(item => !query || [item.title, item.detail, item.kind].join(' ').toLowerCase().includes(query))
})

function openSwitcher (): void {
  dismissMenus()
  showSwitcher.value = true
  switcherIndex.value = Math.max(0, props.tabs.findIndex(tab => tab.id === props.activeTabId))
  void nextTick(() => {
    switcherInput.value?.focus()
    scrollSwitcherOption()
  })
}

function scrollSwitcherOption (): void {
  switcherList.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
}

watch([switcherIndex, switcherQuery], scrollSwitcherOption, { flush: 'post' })
watch(switcherQuery, () => { switcherIndex.value = 0 })

function selectSwitcherItem (index: number): void {
  const item = switcherItems.value[index]
  if (!item) return
  dismissMenus()
  if (item.recent) openDocument({ fileName: item.title, filePath: item.detail })
  else emit('activateTab', item.id)
  void nextTick(focusActiveTab)
}

function onSwitcherKeydown (event: KeyboardEvent): void {
  if (event.isComposing) return
  const count = switcherItems.value.length
  if (event.key === 'Enter') {
    event.preventDefault()
    selectSwitcherItem(switcherIndex.value)
  } else if (count && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault()
    switcherIndex.value = (switcherIndex.value + (event.key === 'ArrowDown' ? 1 : -1) + count) % count
  } else if (event.key === 'Tab') dismissMenus()
}

function onMenuEscape (event: KeyboardEvent): void {
  if (event.isComposing || !(showSwitcher.value || showAddMenu.value || showTabActions.value)) return
  event.preventDefault()
  event.stopPropagation()
  const trigger = showSwitcher.value ? '.workspace-switch-btn' : showAddMenu.value ? '.workspace-add-btn' : '.workspace-actions-btn'
  dismissMenus()
  panelRoot.value?.querySelector<HTMLElement>(trigger)?.focus()
}

function focusActiveTab (): void {
  tabsScrollRef.value?.querySelector<HTMLElement>('.workspace-tab.active [role=tab]')?.focus({ preventScroll: true })
}

function onTabKeydown (event: KeyboardEvent, index: number): void {
  const count = props.tabs.length
  if (!count || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
  const target = { ArrowLeft: (index - 1 + count) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key]
  if (target === undefined) return
  event.preventDefault()
  emit('activateTab', props.tabs[target].id)
  void nextTick(focusActiveTab)
}

function clampWidth (value: number): number {
  const { min, max } = bounds.value
  return Math.min(max, Math.max(min, Math.round(value)))
}

function startResize (event: MouseEvent): void {
  if (resizing.value || event.button !== 0) return
  resizeStartX = event.clientX
  resizeStartWidth = workspaceWidth.value
  resizing.value = true
  document.addEventListener('mousemove', onResizeMove)
  document.addEventListener('mouseup', stopResize)
  window.addEventListener('blur', stopResize)
  previousCursor = document.body.style.cursor
  previousUserSelect = document.body.style.userSelect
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
  if (!resizing.value) return
  window.removeEventListener('blur', stopResize)
  document.removeEventListener('mousemove', onResizeMove)
  document.removeEventListener('mouseup', stopResize)
  document.body.style.cursor = previousCursor
  document.body.style.userSelect = previousUserSelect
  resizing.value = false
}

function bindLayoutObserver (): void {
  const parent = panelRoot.value?.parentElement
  if (!parent) return
  const measure = () => {
    if (props.visible && parent.clientWidth) hostWidth.value = parent.clientWidth
  }
  measure()
  if (typeof ResizeObserver === 'undefined') return
  layoutObserver?.disconnect()
  layoutObserver = new ResizeObserver(measure)
  layoutObserver.observe(parent)
}

// A tab can restrict the visible width without changing the saved split.
watch(
  () => props.activeTabId,
  async () => {
    dismissMenus()
    if (!props.visible) return
    await nextTick()
    void scrollActiveTabIntoView()
  }
)

watch(
  () => props.visible,
  async (visible) => {
    if (!visible) {
      stopResize()
      dismissMenus()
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
  if (actionId === 'editWorkspace') return emit('editWorkspace')
  void tabBodyRef.value?.[actionId]?.()
}

// --- Tab quick close: middle click + right-click context menu ---

/** Middle-click closes the tab, matching the common browser/editor convention. */
function onTabMouseDown (event: MouseEvent, tab: WorkspaceTabInstance): void {
  if (event.button !== 1) return
  event.preventDefault()
  closeTabs([tab])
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
  if (tab) closeTabs([tab])
}

/** Closes every other tab through the same closeTab pipeline; the anchor stays. */
function handleContextCloseOtherTabs (): void {
  const keepTabId = tabContextMenu.value?.tab.id
  closeTabContextMenu()
  if (!keepTabId) return
  closeTabs(props.tabs.filter(tab => tab.id !== keepTabId))
}

function handleContextCloseTabsToRight (): void {
  const menu = tabContextMenu.value
  closeTabContextMenu()
  if (!menu) return
  const index = props.tabs.findIndex(tab => tab.id === menu.tab.id)
  if (index < 0) return
  closeTabs(props.tabs.slice(index + 1))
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
    v-if="visible || (!isolated && hasDirtyWorkspaceTabs())"
    v-show="visible"
    ref="panelRoot"
    class="workspace-panel"
    :class="{ 'workspace-panel-compact': compact, 'workspace-panel-resizing': resizing }"
    :style="{ width: `${workspaceWidth}px`, flexBasis: `${workspaceWidth}px`, maxWidth: `${workspaceWidth}px`, '--workspace-content-width': `${workspaceWidth}px` }"
  >
    <div
      class="workspace-resize-handle"
      tabindex="0"
      role="separator"
      aria-orientation="vertical"
      :aria-label="t('chatUi.sidebarWorkResize')"
      :aria-valuenow="workspaceWidth"
      :aria-valuemin="bounds.min"
      :aria-valuemax="bounds.max"
      @keydown.home.prevent="emit('updateWidth', bounds.min)"
      @keydown.end.prevent="emit('updateWidth', bounds.max)"
      @keydown.left.prevent="emit('updateWidth', clampWidth(workspaceWidth + 32))"
      @keydown.right.prevent="emit('updateWidth', clampWidth(workspaceWidth - 32))"
      @keydown.enter.prevent="resetToDefaultWidth"
      @mousedown.prevent="startResize"
      @dblclick.prevent="resetToDefaultWidth"
    ></div>

    <div class="workspace-panel-shell">
      <header class="workspace-tab-strip" @keydown.esc="onMenuEscape">
        <div
          ref="tabsScrollRef"
          class="workspace-tabs-scroll"
          role="tablist"
          :aria-label="t('chatUi.sidebarWorkTabs')"
          :style="tabsScrollStyle"
          @scroll.passive="updateTabsScrollState"
        >
          <div
            v-for="(tab, index) in tabs"
            :key="tab.id"
            :class="['workspace-tab', { active: tab.id === activeTabId }]"
            role="presentation"
            :title="getTabDetail(tab) === getTabLabel(tab) ? getTabLabel(tab) : getTabLabel(tab) + '\n' + getTabDetail(tab)"
            @mousedown="onTabMouseDown($event, tab)"
            @contextmenu.prevent="openTabContextMenu(tab, $event)"
          >
            <UiButton variant="ghost" size="inline" type="button" class="workspace-tab-trigger"
              role="tab"
              :tabindex="tab.id === activeTabId || (!activeTabId && !index) ? 0 : -1"
              :aria-selected="tab.id === activeTabId"
              @click="emit('activateTab', tab.id)"
              @keydown="onTabKeydown($event, index)"
            >
              <svg class="workspace-tab-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="getTabDefinition(tab)?.icon || ''"></svg>
              <span class="workspace-tab-label">{{ getTabLabel(tab) }}</span>
              <span v-if="isWorkspaceTabDirty(tab.id)" class="workspace-unsaved" :title="t('chatUi.sidebarWorkUnsaved')"><span class="sr-only">{{ t('chatUi.sidebarWorkUnsaved') }}</span></span>
            </UiButton>
            <UiButton variant="ghost" size="icon-xs"
              class="workspace-tab-close"
              type="button"
              :title="t('common.close')"
              :tabindex="tab.id === activeTabId ? 0 : -1"
              :aria-label="t('chatUi.sidebarWorkClose', { name: getTabLabel(tab) })"
              @click.stop="closeTabs([tab])"
            >×</UiButton>
          </div>
        </div>

        <div class="workspace-tab-strip-actions">
          <UiButton v-if="tabs.length > 1 || recentDocuments.length" variant="ghost" size="icon-sm"
            class="workspace-switch-btn"
            type="button"
            :aria-label="t('chatUi.sidebarWorkTabs')"
            :title="t('chatUi.sidebarWorkTabs')"
            :aria-expanded="showSwitcher"
            @click="openSwitcher"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6"/>
            </svg>
          </UiButton>
          <template v-if="showSwitcher">
            <div class="workspace-add-backdrop" @click="dismissMenus"></div>
            <div class="workspace-switcher">
              <UiInput variant="search" as-child>
                <input ref="switcherInput" v-model="switcherQuery" type="search" role="combobox"
                  :placeholder="t('chatUi.sidebarWorkFind')" :aria-label="t('chatUi.sidebarWorkFind')"
                  :aria-controls="switcherListId" aria-expanded="true"
                  :aria-activedescendant="switcherItems[switcherIndex] ? switcherListId + '-' + switcherIndex : undefined"
                  @keydown="onSwitcherKeydown"
                >
              </UiInput>
              <div ref="switcherList" :id="switcherListId" class="workspace-switch-list" role="listbox" :aria-label="t('chatUi.sidebarWorkTabs')">
                <template v-for="(item, index) in switcherItems" :key="item.id">
                  <div v-if="item.recent && !switcherItems[index - 1]?.recent" class="workspace-switch-caption">{{ t('chatUi.sidebarWorkRecent') }}</div>
                  <div :id="switcherListId + '-' + index" role="option" class="workspace-switch-option"
                    :aria-selected="index === switcherIndex" :aria-current="item.id === activeTabId || undefined"
                    :title="item.detail" @mousedown.prevent @click="selectSwitcherItem(index)"
                  >
                    <svg class="workspace-tab-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="getWorkspaceTabDefinition(item.kind)?.icon || ''"></svg>
                    <span class="workspace-switch-copy">
                      <span>{{ item.title }}</span>
                      <small v-if="item.detail !== item.title">{{ item.detail }}</small>
                    </span>
                    <span v-if="!item.recent && isWorkspaceTabDirty(item.id)" class="workspace-unsaved" :title="t('chatUi.sidebarWorkUnsaved')"><span class="sr-only">{{ t('chatUi.sidebarWorkUnsaved') }}</span></span>
                    <svg v-if="item.id === activeTabId" class="workspace-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>
                  </div>
                </template>
                <div v-if="!switcherItems.length" class="workspace-switch-caption" role="status">{{ t('chatUi.sidebarWorkNoMatch') }}</div>
              </div>
            </div>
          </template>
          <div class="workspace-add-wrap">
            <UiButton variant="secondary" size="sm"
              class="workspace-add-btn"
              type="button"
              :title="t('chatUi.addWorkspaceTab')"
              :aria-label="t('chatUi.addWorkspaceTab')"
              :aria-expanded="showAddMenu"
              :disabled="addableDefinitions.length === 0"
              @click="hideTabActionsNow(); showAddMenu = !showAddMenu"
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
              :aria-label="t('chatUi.workspaceTabActions')"
              :aria-expanded="showTabActions"
              :disabled="activeTabActions.length === 0"
              @click="showTabActions = $event.detail > 0 || !showTabActions"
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

          <UiButton variant="ghost" size="icon-sm" class="workspace-panel-close" type="button" :title="t('chatUi.closeWorkspace')" :aria-label="t('chatUi.closeWorkspace')" @click="emit('close')">×</UiButton>
        </div>
      </header>

      <div class="workspace-panel-content" role="tabpanel" :aria-label="activeTab && getTabLabel(activeTab) || undefined">
        <KeepAlive :max="isolated ? 1 : undefined">
          <component
            :is="activeTabComponent"
            v-if="visible && activeTab && activeTabComponent"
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
.workspace-resize-handle:focus-visible::before,
.workspace-resize-handle:active::before {
  width: 2px;
  background: color-mix(in srgb, var(--app-accent-strong, #3b82f6) 62%, transparent);
}

/* An embedded page must not swallow the release when dragging to the right. */
.workspace-panel-resizing .workspace-panel-shell { pointer-events: none; }

.workspace-panel-shell {
  width: var(--workspace-content-width);
  flex-shrink: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-width: 0;
  container: compact-workspace / inline-size;
}

.workspace-tab-strip {
  position: relative;
  z-index: 10;
  flex: 0 0 auto;
  /* Mirrors ChatHeader's 49px so both top bars and their hairlines align
     across the divider when the workspace is open. */
  height: 49px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--app-border) 55%, transparent);
  background: var(--app-panel-subtle);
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
  max-width: min(206px, 100%);
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 33px;
  padding-right: 4px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid transparent;
  @apply text-muted-foreground cursor-pointer;
  user-select: none;
}

.workspace-tab .workspace-tab-trigger {
  min-width: 0;
  flex: 1 1 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 3px 0 9px;
  height: 100%;
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.workspace-tab:hover {
  background: color-mix(in srgb, var(--app-panel-muted) 72%, transparent);
  @apply text-foreground;
}

.workspace-tab.active {
  border-color: color-mix(in srgb, var(--app-border) 84%, transparent);
  background: var(--app-panel);
  box-shadow: 0 1px 2px #00000008;
  @apply text-(--app-text-strong);
}

.workspace-tab:focus-within {
  border-color: var(--app-accent);
}

.workspace-unsaved {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--app-accent);
}

.workspace-tab-icon {
  width: 15px;
  height: 15px;
  flex: 0 0 auto;
}

.workspace-tab-label {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption font-medium;
}

.workspace-tab-close {
  flex: 0 0 auto;
  width: 21px;
  height: 21px;
  opacity: 0;
  @apply cursor-pointer;
}

.workspace-tab:hover .workspace-tab-close,
.workspace-tab:focus-within .workspace-tab-close,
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
  gap: 2px;
}

.workspace-switch-btn {
  width: 26px;
}

.workspace-switcher {
  position: absolute;
  z-index: 21;
  top: calc(100% - 3px);
  right: 8px;
  width: min(360px, calc(100% - 16px));
  padding: 8px;
  border: 1px solid var(--app-border);
  background: var(--app-panel);
  box-shadow: 0 8px 24px #00000014, 0 2px 5px #00000008;
  @apply rounded-md text-foreground;
}

.workspace-switch-list {
  margin-top: 6px;
  overflow: auto;
  overscroll-behavior: contain;
  max-height: min(48vh, 364px);
  scrollbar-width: thin;
}

.workspace-switch-caption {
  padding: 9px 8px 6px;
  @apply text-ui-caption text-muted-foreground;
}

.workspace-switch-option {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px;
  @apply rounded-sm text-ui-body cursor-pointer;
}

.workspace-switch-option:hover {
  background: var(--app-panel-muted);
}

.workspace-switch-option[aria-selected="true"] {
  background: var(--app-accent-soft);
}

.workspace-switch-option[aria-current="true"] .workspace-tab-icon:last-child {
  color: var(--app-accent);
}

.workspace-switch-copy {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}

.workspace-switch-copy > * {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.workspace-switch-copy small {
  @apply text-muted-foreground text-ui-caption;
}

@container compact-workspace (max-width: 340px) {
  .workspace-tab-strip { padding-right: 4px; gap: 1px }
  .workspace-tab-strip-actions { gap: 0 }
  .workspace-tab .workspace-tab-trigger { padding-left: 5px; gap: 4px }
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
  padding: 0;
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

.workspace-actions-menu,
.workspace-add-menu,
.workspace-tab-context-menu {
  max-height: calc(100vh - 70px);
  overflow-y: auto;
  background: var(--app-panel);
  box-shadow: 0 6px 18px #00000012;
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
