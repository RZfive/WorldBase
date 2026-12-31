<script setup lang="ts">
import { ChevronDown, Ellipsis, FolderOpen, Plus, X } from '@lucide/vue'
import ChatHeaderBackdrop from '../chat/layout/ChatHeaderBackdrop.vue'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { lightAppFileContext, lightAppPickerKey } from '../lightapps/file-context'
import { providePageInteraction } from '../ui/page-interaction'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, useId, watch } from 'vue'
import { subagentWorkspaceKey } from './subagent-workspace'
import { useI18n } from 'vue-i18n'
import './tab-registry-entries'
import LocalFileOverview from './tabs/LocalFileOverview.vue'
import { canOpenLocally, isWorkbenchFile } from '../../../shared/local-file-link.js'
import { isCompanionThread } from '../../../shared/companion.js'
import { copyTextToClipboard } from '../chat/export-utils'
import { DEFAULT_WORKSPACE_WIDTH, workspaceWidths } from './workspace-width'
import {
  getDocumentTabFilePath, hasDirtyWorkspaceTabs, isWorkspaceTabDirty, normalizeDocumentFileKey,
  parkedWorkspaceEditors, restoreWorkspaceEditor,
  workspaceBrowserSurfaces, workspaceBrowserSurfacesKey, type WorkspaceBrowserSurface
} from './workspace-store'
import {
  getWorkspaceTabDefinition,
  listUserAddableWorkspaceTabDefinitions,
  type WorkspaceTabInstance
} from './tab-registry'

const props = withDefaults(defineProps<{
  visible: boolean
  hostedPage?: { manual: boolean; blocked: boolean; status?: 'loading' | 'failed' | 'ready' }
  tabs: WorkspaceTabInstance[]
  projectLabels?: ReadonlyMap<string, string>
  codeProjectName?: string
  activeTabId?: string | null
  workspaceWidth?: number
  conversationId?: string | null
  isolated?: boolean
  previewOnly?: boolean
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
  (e: 'toggleControl'): void
  (e: 'closeTab', tabId: string): void
  (e: 'activateTab', tabId: string): void
  (e: 'addTab', kind: string, payload?: Record<string, unknown>): void
  (e: 'updateWidth', width: number): void
  (e: 'insertSelectionTag', tag: string): void
  (e: 'updateTabState', tab: WorkspaceTabInstance, state: unknown): void
  (e: 'editWorkspace'): void
}>()

const { t } = useI18n()
const taskWorkspace = inject(subagentWorkspaceKey, null)
const taskProgress = computed(() => taskWorkspace?.summary.value)
const interactive = providePageInteraction(() => props.visible)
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

// Each visited tab owns its KeepAlive. Switching hides just its child; removing
// the id unmounts the cache too. Navigation resets the strip but retains dirty
// editors, whereas an explicit close clears their dirty flag before removal.
const tabBodyIds = computed<string[]>((previous = []) => {
  const activeId = props.hostedPage ? undefined : activeTab.value?.id
  if (props.isolated) return activeId ? [activeId] : []
  const open = new Set(props.tabs.map(tab => tab.id))
  const ids = previous.filter(id => open.has(id) || isWorkspaceTabDirty(id))
  if (activeId && !ids.includes(activeId)) ids.push(activeId)
  return ids
})

const activeDefinition = computed(() => {
  return activeTab.value ? getWorkspaceTabDefinition(activeTab.value.kind) : null
})

const bounds = computed(() => workspaceWidths(
  props.workspaceWidth ?? (props.compact ? DEFAULT_COMPACT_WORKSPACE_WIDTH : DEFAULT_WORKSPACE_WIDTH),
  hostWidth.value, activeDefinition.value, props.compact
))
const workspaceWidth = computed(() => bounds.value.width)
const activeTabComponent = computed(() => {
  // Live AI pages already have a persistent guest owned by the app shell.
  if (props.hostedPage) return null
  const file = activeTab.value?.kind === 'document' && getDocumentTabFilePath(activeTab.value)
  return file && !isWorkbenchFile(file) ? LocalFileOverview : activeDefinition.value?.component || null
})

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
    ...((props.isolated || props.previewOnly) && ['browser', 'project', 'terminal'].includes(tab.kind) ? { trackChatContext: false } : {}),
    onUpdateWorkspace
  }
})

const addableDefinitions = computed(() => {
  return listUserAddableWorkspaceTabDefinitions()
    .filter(definition => {
      if (props.isolated && (definition.kind === 'side-chat' || definition.kind === 'lightapp')) return false
      if (definition.kind === 'side-chat' && isCompanionThread(props.conversationId)) return false
      if (props.addableKinds && !props.addableKinds.includes(definition.kind)) return false
      if (!definition.singleton) return true
      return !props.tabs.some(tab => tab.kind === definition.kind)
    })
    .map(definition => definition.kind === 'project' ? { ...definition, titleKey: 'appLibrary.open' } : definition)
    .sort((a, b) => Number(b.kind === 'project') - Number(a.kind === 'project'))
})

const startEntries = computed(() => addableDefinitions.value.map(definition => ({
  ...definition,
  description: definition.kind === 'folder' && props.codeProjectName
    ? t('chatUi.workspaceBrowseProject', { name: props.codeProjectName })
    : definition.descriptionKey ? t(definition.descriptionKey) : ''
})))

const activeTabActions = computed(() => {
  if (props.hostedPage) return []
  const tab = activeTab.value
  if (!tab) return []
  const actions = activeDefinition.value?.getActions?.(tab) ?? []
  if (tab.kind === 'folder' && props.editableFolders && !props.isolated && activeTabProps.value.rootPath) {
    return [{ id: 'editWorkspace', labelKey: 'chatUi.editWorkspace' }, ...actions]
  }
  return props.isolated || props.previewOnly
    ? actions.filter(action => action.id !== 'aiOperate' && !action.id.startsWith('insert'))
    : actions
})

function getTabDefinition (tab: WorkspaceTabInstance) {
  return getWorkspaceTabDefinition(tab.kind)
}

function getTabLabel (tab: WorkspaceTabInstance): string {
  // Tabs opened from tools or restored before the project index arrives
  // may only carry an internal id. Keep any explicitly supplied title.
  const projectId = tab.state?.projectId
  if (tab.kind === 'project' && typeof projectId === 'string' && (!tab.title || tab.title === projectId)) {
    const name = props.projectLabels?.get(projectId)
    if (name && name !== projectId) return name
  }
  const label = tab.title || t(getTabDefinition(tab)?.titleKey || 'chatUi.workspaceTabUnknown')
  return tab.kind === 'side-chat' && tab.state?.number ? `${label} ${tab.state.number}` : label
}

const tabStatuses = computed(() => {
  const statuses = new Map<string, 'waiting' | 'running'>()
  for (const tab of props.tabs) {
    if (tab.state?.browserBlocked) {
      statuses.set(tab.id, 'waiting')
      continue
    }
    const status = tab.kind === 'subagents' && taskProgress.value?.active
      ? 'running' : getTabDefinition(tab)?.getStatus?.(tab.id)
    if (status) statuses.set(tab.id, status)
  }
  return statuses
})

function getTabDetail (tab: WorkspaceTabInstance): string {
  if (tab.state?.browserBlocked) return t('chatUi.botPages.needsUser')
  const progress = tab.kind === 'subagents' && taskProgress.value
  if (progress && taskWorkspace?.displayed.value?.replay) return t('team.replay')
  if (progress && progress.team) {
    const { accepted, groups, attention, busy, waiting } = progress.team
    return [t('team.total', { passed: accepted, groups }), busy && t('team.inProgress', { n: busy }),
      waiting && t('team.waiting', { n: waiting }), attention && t('team.attention', { n: attention })].filter(Boolean).join(' · ')
  }
  if (progress) return t('chatUi.subagents.headline.' + progress.status, progress.count[progress.status])
  const status = tabStatuses.value.get(tab.id)
  if (status) return t(status === 'waiting' ? 'chatUi.authReviewManual' : 'chatUi.runningShort')
  if (tab.kind === 'side-chat') return getTabLabel(tab)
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

const recoverableEditors = computed(() =>
  props.isolated || (props.addableKinds && !props.addableKinds.includes('document')) ? [] : parkedWorkspaceEditors(null))
const switcherItems = computed(() => {
  const query = switcherQuery.value.trim().toLowerCase()
  const openPaths = new Set(props.tabs.filter(tab => tab.kind === 'document').map(tab => normalizeDocumentFileKey(getDocumentTabFilePath(tab))))
  const open = [...props.tabs, ...recoverableEditors.value].map(tab => ({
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
    if (!interactive.value) return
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
  else {
    const editor = recoverableEditors.value.find(tab => tab.id === item.id)
    if (editor) restoreWorkspaceEditor(editor)
    emit('activateTab', item.id)
  }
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
  if (!interactive.value) return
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
  if (!interactive.value || resizing.value || event.button !== 0) return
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

watch(interactive, (active) => {
  if (active) return
  stopResize()
  dismissMenus()
}, { flush: 'sync' })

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

// Function refs avoid v-for's ref array; the old body may clear its ref last.
type TabActions = Record<string, () => unknown>
let tabBody: { id: string; actions: TabActions } | null = null
function bindTabBody (id: string, body: unknown): void {
  if (body) tabBody = { id, actions: body as TabActions }
  else if (tabBody?.id === id) tabBody = null
}

/** Dispatches a page action to the active tab body's exposed method. */
function runTabAction (actionId: string): void {
  hideTabActionsNow()
  if (actionId === 'editWorkspace') return emit('editWorkspace')
  if (tabBody && tabBody.id === props.activeTabId) void tabBody.actions[actionId]?.()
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
const chooseLightApp = inject(lightAppPickerKey, null)
const tabActionError = ref('')
const contextFile = computed(() => {
  const tab = tabContextMenu.value?.tab
  return tab?.kind === 'document' ? getDocumentTabFilePath(tab) : null
})

async function handleContextFile (action: 'copy' | 'open' | 'reveal' | 'lightapp') {
  const path = contextFile.value
  const menu = tabContextMenu.value
  if (!path || !menu) return
  try {
    if (action === 'lightapp') chooseLightApp?.(lightAppFileContext(path))
    else if (action === 'copy') await copyTextToClipboard(path)
    else if (window.electronAPI?.localFileAction) await window.electronAPI.localFileAction(path, action)
    else throw new Error(t('chatUi.fileInvalid'))
    if (menu === tabContextMenu.value) closeTabContextMenu()
  } catch (error) {
    if (menu === tabContextMenu.value) tabActionError.value = (error as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  }
}

function openTabContextMenu (tab: WorkspaceTabInstance, event: MouseEvent): void {
  tabActionError.value = ''
  const height = CONTEXT_MENU_EST_HEIGHT + (getDocumentTabFilePath(tab) ? 116 + (chooseLightApp && !props.isolated ? 38 : 0) : 0)
  tabContextMenu.value = {
    tab,
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - CONTEXT_MENU_MIN_WIDTH - 8)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8))
  }
}

function closeTabContextMenu (): void {
  tabContextMenu.value = null
}

function onContextMenuKeydown (event: KeyboardEvent): void {
  if (interactive.value && event.key === 'Escape') closeTabContextMenu()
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
  if (taskWorkspace && !props.isolated) {
    const tab = el.querySelector<HTMLElement>('[data-kind=subagents]')?.getBoundingClientRect()
    const strip = el.getBoundingClientRect()
    taskWorkspace.tabInView.value = !!tab && tab.width > 0 && tab.left >= strip.left - 1 && tab.right <= strip.right + 1
  }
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
  tabsScrollObserver = new ResizeObserver(() => {
    // Cover divider drags, sidebar expansion and changes to the action buttons.
    // An animated scroll here would keep restarting as the strip shrinks.
    scrollActiveTabIntoView('instant')
    updateTabsScrollState()
  })
  tabsScrollObserver.observe(el)
}

function unbindTabsScrollObserver (): void {
  if (taskWorkspace && !props.isolated) taskWorkspace.tabInView.value = false
  tabsScrollObserver?.disconnect()
  tabsScrollObserver = null
}

/** Scrolls the activated tab into view when the strip overflows. */
function scrollActiveTabIntoView (behavior: ScrollBehavior = 'smooth'): void {
  const strip = tabsScrollRef.value
  if (!strip || strip.scrollWidth <= strip.clientWidth) return
  const activeEl = strip.querySelector<HTMLElement>('.workspace-tab.active')
  if (!activeEl) return
  const stripRect = strip.getBoundingClientRect()
  const rect = activeEl.getBoundingClientRect()
  const start = rect.left - stripRect.left + strip.scrollLeft
  const end = start + rect.width
  const margin = Math.max(0, Math.min(TABS_FADE_WIDTH, (strip.clientWidth - rect.width) / 2))
  if (start - margin < strip.scrollLeft) {
    strip.scrollTo({ left: Math.max(0, start - margin), behavior })
  } else if (end + margin > strip.scrollLeft + strip.clientWidth) {
    strip.scrollTo({ left: Math.min(strip.scrollWidth - strip.clientWidth, end - strip.clientWidth + margin), behavior })
  }
}

// The tab strip only needs a new measurement when displayed items change,
// not on every nested update to a document, browser or preview.
watch(
  () => props.tabs.map(tab => [getTabLabel(tab), tabStatuses.value.get(tab.id), isWorkspaceTabDirty(tab.id)]),
  updateTabsScrollState,
  { flush: 'post' }
)
</script>

<template>
  <Transition name="workspace-drawer" appear>
  <aside
    v-if="visible || (!isolated && hasDirtyWorkspaceTabs())"
    v-show="visible"
    :inert="!interactive"
    ref="panelRoot"
    class="workspace-panel"
    :data-testid="visible && hostedPage ? 'browser-workspace' : undefined"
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
      <header class="workspace-tab-strip" :class="{ 'over-chat': activeTab?.kind === 'side-chat' }" @keydown.esc="onMenuEscape">
        <ChatHeaderBackdrop v-if="activeTab?.kind === 'side-chat'" />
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
            :data-kind="tab.kind"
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
              <ApplicationMark v-if="tab.appIcon" :icon="tab.appIcon" :size="18" />
              <svg v-else class="workspace-tab-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="getTabDefinition(tab)?.icon || ''"></svg>
              <span class="workspace-tab-label">{{ getTabLabel(tab) }}</span>
              <span v-if="tab.kind === 'subagents' && tab.id !== activeTabId && taskProgress?.active" class="workspace-task-count">
                <span aria-hidden="true">{{ taskProgress.team?.accepted ?? taskProgress.count.completed }}/{{ taskProgress.team?.groups ?? taskProgress.total }}</span>
                <span class="sr-only">{{ getTabDetail(tab) }}<template v-if="!taskProgress.team"> · {{ t('chatUi.subagents.progress', { done: taskProgress.count.completed, total: taskProgress.total }) }}</template></span>
              </span>
              <span v-else-if="tabStatuses.has(tab.id)" class="workspace-status" :class="tabStatuses.get(tab.id)"><span class="sr-only">{{ getTabDetail(tab) }}</span></span>
              <span v-if="isWorkspaceTabDirty(tab.id)" class="workspace-unsaved" :title="t('chatUi.sidebarWorkUnsaved')"><span class="sr-only">{{ t('chatUi.sidebarWorkUnsaved') }}</span></span>
            </UiButton>
            <UiButton variant="ghost" size="icon-xs"
              class="workspace-tab-close"
              :data-testid="hostedPage && tab.id === activeTabId ? 'browser-close-tab' : undefined"
              type="button"
              :title="t('common.close')"
              :tabindex="tab.id === activeTabId ? 0 : -1"
              :aria-label="t('chatUi.sidebarWorkClose', { name: getTabLabel(tab) })"
              @click.stop="closeTabs([tab])"
            ><X class="size-3.5" aria-hidden="true" /></UiButton>
          </div>
        </div>

        <div class="workspace-tab-strip-actions">
          <UiButton v-if="hostedPage" type="button" size="sm" :variant="hostedPage.manual ? 'default' : 'secondary'"
            class="workspace-browser-takeover" data-testid="browser-takeover"
            :aria-pressed="hostedPage.manual" :title="t(hostedPage.manual ? 'chatUi.botPages.resume' : 'chatUi.botPages.take')"
            @click="emit('toggleControl')">
            <UiIcon :name="hostedPage.manual ? 'play' : 'pause'" />
            <span>{{ t(hostedPage.manual ? 'chatUi.botPages.resume' : 'chatUi.botPages.take') }}</span>
          </UiButton>
          <UiButton v-if="tabs.length > 1 || recentDocuments.length || recoverableEditors.length" variant="ghost" size="icon-sm"
            class="workspace-switch-btn"
            type="button"
            :aria-label="t('chatUi.sidebarWorkTabs')"
            :title="t('chatUi.sidebarWorkTabs')"
            :aria-expanded="showSwitcher"
            @click="openSwitcher"
          >
            <ChevronDown aria-hidden="true" />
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
          <div v-if="!previewOnly && (!hostedPage || addableDefinitions.length)" class="workspace-add-wrap">
            <UiButton variant="ghost" size="icon-sm"
              class="workspace-add-btn"
              type="button"
              :title="t('chatUi.addWorkspaceTab')"
              :aria-label="t('chatUi.addWorkspaceTab')"
              :aria-expanded="showAddMenu"
              :disabled="addableDefinitions.length === 0"
              @click="hideTabActionsNow(); showAddMenu = !showAddMenu"
            ><Plus aria-hidden="true" /></UiButton>
            <div v-if="showAddMenu" class="workspace-add-backdrop" @click="showAddMenu = false"></div>
            <div v-if="showAddMenu" class="workspace-add-menu">
              <UiButton variant="ghost" size="row"
                v-for="definition in addableDefinitions"
                :key="definition.kind"
                class="workspace-add-option" :data-kind="definition.kind"
                type="button"
                @click="handleAddTab(definition.kind)"
              >
                <UiIcon v-if="definition.kind === 'project'" name="layers" class="workspace-add-option-icon" />
                <svg v-else class="workspace-add-option-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="definition.icon"></svg>
                <span>{{ t(definition.titleKey) }}</span>
              </UiButton>
            </div>
          </div>

          <div
            v-if="activeTabActions.length"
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
              @click="showTabActions = $event.detail > 0 || !showTabActions"
            >
              <Ellipsis aria-hidden="true" />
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
                class="workspace-actions-option" :data-action="action.id"
                type="button"
                @mousedown.prevent
                @click="runTabAction(action.id)"
              >{{ t(action.labelKey) }}</UiButton>
            </div>
          </div>

          <UiButton variant="ghost" size="icon-sm" class="workspace-panel-close" :data-testid="hostedPage ? 'browser-workspace-hide' : undefined" type="button" :title="t('chatUi.closeWorkspace')" :aria-label="t('chatUi.closeWorkspace')" @click="emit('close')">
            <X aria-hidden="true" />
          </UiButton>
        </div>
      </header>

      <div class="workspace-panel-content" role="tabpanel" :aria-label="activeTab && getTabLabel(activeTab) || undefined">
        <template v-if="hostedPage">
          <div v-if="hostedPage.manual || hostedPage.blocked" class="workspace-browser-notice" role="status">
            {{ t(hostedPage.manual ? 'chatUi.botPages.manualHint' : 'chatUi.botPages.blockedHint') }}
          </div>
          <div class="workspace-browser-page">
            <span v-if="hostedPage.status === 'failed'" role="status">{{ t('chatUi.botPages.failed') }}</span>
            <span v-else-if="hostedPage.status === 'loading'" role="status">{{ t('chatUi.botPages.loading') }}</span>
          </div>
        </template>
        <KeepAlive v-for="id in tabBodyIds" :key="id" exclude="SideChatTab,SubagentsTab,LightAppTab">
          <component
            :is="activeTabComponent"
            v-if="visible && activeTab && activeTab.id === id && activeTabComponent"
            :ref="(body: unknown) => bindTabBody(id, body)"
            :key="activeTab.id"
            :tab="activeTab"
            :workspace-width="workspaceWidth"
            :conversation-id="conversationId"
            v-bind="activeTabProps"
            @insert-selection-tag="(tag: string) => emit('insertSelectionTag', tag)"
          />
        </KeepAlive>

        <div v-if="!activeTab" class="workspace-panel-empty">
          <section class="workspace-start">
            <div class="workspace-start-heading">
              <h2 class="workspace-panel-empty-title">{{ t('chatUi.workspaceEmpty') }}</h2>
              <UiButton
                v-if="codeProjectName && startEntries.some(entry => entry.kind === 'folder')"
                type="button" variant="ghost" size="xs"
                class="workspace-other-folder"
                @click="emit('addTab', 'folder', { chooseFolder: true })"
              >
                <FolderOpen aria-hidden="true" />
                {{ t('chatUi.workspaceOtherFolder') }}
              </UiButton>
            </div>
            <div class="workspace-panel-empty-actions">
              <UiButton variant="secondary" size="row"
                v-for="entry in startEntries"
                :key="entry.kind"
                class="workspace-panel-empty-btn"
                type="button"
                :data-kind="entry.kind"
                :aria-label="t(entry.titleKey)"
                :aria-description="entry.description"
                @click="handleAddTab(entry.kind)"
              >
                <span class="workspace-entry-glyph">
                  <UiIcon v-if="entry.kind === 'project'" name="layers" class="workspace-panel-empty-icon" />
                  <svg v-else class="workspace-panel-empty-icon" viewBox="0 0 24 24" aria-hidden="true" v-html="entry.icon"></svg>
                </span>
                <span class="workspace-entry-copy">
                  <span class="workspace-entry-label">{{ t(entry.titleKey) }}</span>
                  <span v-if="entry.description" class="workspace-entry-description" :title="entry.description">{{ entry.description }}</span>
                </span>
              </UiButton>
            </div>
          </section>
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
        <template v-if="contextFile">
          <UiButton v-if="chooseLightApp && !isolated" variant="ghost" size="row" class="workspace-tab-context-option" @click="handleContextFile('lightapp')">
            {{ t('lightAppUi.openWith') }}
          </UiButton>
          <UiButton v-if="canOpenLocally(contextFile)" variant="ghost" size="row" class="workspace-tab-context-option" @click="handleContextFile('open')">
            {{ t('chatUi.fileOpenLocal') }}
          </UiButton>
          <UiButton variant="ghost" size="row" class="workspace-tab-context-option" @click="handleContextFile('reveal')">
            {{ t('chatUi.fileReveal') }}
          </UiButton>
          <UiButton variant="ghost" size="row" class="workspace-tab-context-option" @click="handleContextFile('copy')">
            {{ t('chatUi.docCopyPath') }}
          </UiButton>
          <div v-if="tabActionError" role="alert" class="max-w-56 p-2 break-words text-destructive">{{ tabActionError }}</div>
          <hr class="my-1 border-border" />
        </template>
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
  @apply [background:var(--app-chat-canvas)] text-foreground;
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
  outline: none;
  touch-action: none;
}

/* Hover affordance: the hairline tints accent and thickens to 2px in place. */
.workspace-resize-handle::before {
  content: '';
  position: absolute;
  left: 0;
  top: 10px;
  bottom: 12px;
  width: 1px;
  background: color-mix(in srgb, var(--ui-muted) 15%, transparent);
  transition: width 0.14s ease, background 0.14s ease;
}

.workspace-panel-resizing .workspace-resize-handle::before,
.workspace-resize-handle:hover::before,
.workspace-resize-handle:focus-visible::before,
.workspace-resize-handle:active::before {
  width: 2px;
  background: color-mix(in srgb, var(--app-accent-strong) 62%, transparent);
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
  height: var(--chat-toolbar-height);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 0 12px;
}

/* Both transcripts scroll under the same fading toolbar. Other tab bodies
   keep the whole toolbar height clear for their own controls. */
.workspace-tab-strip.over-chat {
  margin-bottom: calc(-1 * var(--chat-toolbar-height));
}

.workspace-tabs-scroll {
  position: relative;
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
  max-width: min(100%, clamp(130px, 36cqi, 212px));
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 30px;
  padding-right: 4px;
  border-radius: var(--ui-radius-sm);
  @apply text-muted-foreground cursor-pointer;
  user-select: none;
  transition: background-color 130ms ease, color 130ms ease;
}

.workspace-tab[data-kind=subagents] { max-width: min(100%, 172px); }
.workspace-task-count {
  color: var(--ui-accent-ink);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
}

.workspace-tab .workspace-tab-trigger {
  min-width: 0;
  flex: 1 1 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 2px 0 10px;
  height: 100%;
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.workspace-tab:hover {
  background: color-mix(in srgb, var(--ui-ink) 5%, transparent);
  @apply text-foreground;
}

.workspace-tab.active {
  background: var(--ui-field);
  color: var(--ui-ink);
}

.workspace-tab.active .workspace-tab-icon {
  color: var(--ui-accent-ink);
}

.workspace-tab:has(:focus-visible) {
  box-shadow: inset 0 0 0 2px var(--ui-focus);
}

.workspace-unsaved,
.workspace-status {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--app-accent);
}

.workspace-status.waiting {
  background: var(--app-warning-strong);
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
  width: 20px;
  height: 20px;
  border-radius: var(--ui-radius-xs);
  opacity: 0;
  @apply cursor-pointer;
}

.workspace-tab:hover .workspace-tab-close,
.workspace-tab:focus-within .workspace-tab-close,
.workspace-tab.active .workspace-tab-close {
  opacity: 0.75;
}

.workspace-tab .workspace-tab-close:hover {
  opacity: 1;
  background: color-mix(in srgb, var(--ui-ink) 9%, transparent);
  @apply text-(--app-text-strong);
}

.workspace-tab-strip-actions {
  isolation: isolate;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 2px;
}

.workspace-tab-strip-actions :is(.workspace-switch-btn, .workspace-add-btn, .workspace-actions-btn, .workspace-panel-close) {
  width: 28px;
  height: 28px;
  border-radius: var(--ui-radius-sm);
}

.workspace-tab-strip-actions button[aria-expanded="true"] {
  color: var(--ui-ink);
  background: var(--ui-field);
}

.workspace-add-wrap, .workspace-actions-wrap {
  display: flex;
  position: relative;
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
  color: var(--app-accent-strong);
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
  @apply rounded-[var(--ui-radius-panel)];
  border: 1px solid var(--ui-stroke);
}

.workspace-add-option {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 10px;
  @apply cursor-pointer;
}

.workspace-add-option[data-kind=project] {
  @apply mb-1 bg-(--app-accent-soft) font-medium text-ui-accent;
}
.workspace-add-option[data-kind=project]:hover { @apply bg-ui-field-hover; }
.workspace-add-option-icon {
  width: 16px;
  height: 16px;
  @apply text-muted-foreground;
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

.workspace-browser-page {
  anchor-name: --workspace-browser-page;
  flex: 1;
  min-height: 0;
  margin-left: 4px;
  @apply flex items-center justify-center text-ui-caption text-muted-foreground;
}
.workspace-browser-notice {
  margin-left: 4px;
  padding: 6px 12px;
  background: var(--app-accent-soft);
  color: var(--app-accent-strong);
  @apply text-ui-caption;
}
.workspace-browser-takeover { flex: none; -webkit-app-region: no-drag; }
@container compact-workspace (max-width: 370px) {
  .workspace-browser-takeover { padding-inline: 8px; }
  .workspace-browser-takeover :deep(svg) { display: none; }
}
.workspace-panel-empty {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  container: workspace-start / inline-size;
  display: flex;
  flex-direction: column;
}

.workspace-start {
  flex: none;
  width: min(100%, 552px);
  margin: auto;
  padding: 24px clamp(16px, 5cqi, 28px) 54px;
}

.workspace-start-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  margin: 0 2px 16px;
}

.workspace-panel-empty-title {
  margin: 0;
  line-height: 28px;
  @apply text-ui-ink text-ui-section font-semibold;
}

.workspace-other-folder {
  margin-inline: -8px;
  @apply text-ui-accent;
}

.workspace-panel-empty-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.workspace-panel-empty-btn {
  min-width: 0;
  min-height: 72px;
  gap: 12px;
  padding: 12px 14px;
  background: color-mix(in srgb, var(--ui-field) 74%, var(--ui-canvas));
}

.workspace-panel-empty-btn:is(:hover, :focus-visible) {
  background: var(--ui-field-hover);
}

.workspace-panel-empty-btn[data-kind=project] {
  background: linear-gradient(115deg, var(--app-accent-soft), var(--ui-field));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-accent-ink) 22%, transparent);
}
.workspace-panel-empty-btn[data-kind=project]:is(:hover, :focus-visible) {
  box-shadow: inset 0 0 0 1px var(--ui-accent-ink);
}
.workspace-panel-empty-btn[data-kind=project] .workspace-entry-glyph {
  @apply bg-ui-primary text-primary-foreground;
}
.workspace-entry-glyph {
  display: grid;
  place-items: center;
  flex: none;
  width: 34px;
  height: 34px;
  @apply rounded-[var(--ui-radius-sm)] bg-ui-surface text-ui-accent;
}

.workspace-panel-empty-icon {
  width: 20px;
  height: 20px;
}

.workspace-entry-copy {
  min-width: 0;
  display: grid;
  gap: 3px;
}

.workspace-entry-label {
  @apply text-ui-body font-semibold text-ui-ink;
}

.workspace-entry-description {
  @apply truncate text-ui-caption text-ui-muted;
}

@container workspace-start (width < 456px) {
  .workspace-start {
    max-width: 380px;
    padding-block: 16px 28px;
  }
  .workspace-panel-empty-actions {
    grid-template-columns: minmax(0, 1fr);
    gap: 7px;
  }
  .workspace-panel-empty-btn {
    min-height: 58px;
    padding-block: 9px;
  }
}
</style>
