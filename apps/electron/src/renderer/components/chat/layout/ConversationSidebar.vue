<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiSelect from '../../ui/select/Select.vue'
import UiSelectContent from '../../ui/select/SelectContent.vue'
import UiSelectItem from '../../ui/select/SelectItem.vue'
import UiSelectTrigger from '../../ui/select/SelectTrigger.vue'
import UiSelectValue from '../../ui/select/SelectValue.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ConversationSidebarFolder from './ConversationSidebarFolder.vue'
import ConversationSidebarItemCard from './ConversationSidebarItemCard.vue'
import SidebarIcon from './SidebarIcon.vue'
import { activityFilter, activityFilters, countActivity, type ActivityFilter, type ConversationActivity } from './conversation-activity'
import Popover from '../../ui/popover/Popover.vue'
import PopoverContent from '../../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../../ui/popover/PopoverTrigger.vue'
import { Check, Eye, EyeOff, Settings } from '@lucide/vue'
import SidebarQuickSwitch from './SidebarQuickSwitch.vue'
import SidebarNotifications from './SidebarNotifications.vue'
import SidebarShortcutRow from './SidebarShortcutRow.vue'
import SidebarGroups from './SidebarGroups.vue'
import { useSidebarAccountGroups, type SidebarGroupAction } from './sidebar-groups'
import {
  botBucket, botBuckets, commonSections, loadSidebarPreferences, normalizeQuery, recordVisit, saveSidebarPreferences,
  shortcuts, sidebarViews, type SidebarTarget, type SidebarView
} from './sidebar-views'
import {
  type AgentSidebarItem,
  type ConversationGroupingMode,
  type ConversationSidebarEntry,
  type ConversationSidebarSectionKey,
  type ConversationSidebarItem,
  type GroupSidebarItem,
  type LongTermGoalSidebarItem
} from './ConversationSidebar.types'
import { useConversationSidebarFolders, type useConversationSidebarLayout } from './useConversationSidebarFolders'
import {
  useConversationSidebarGrouping,
  type ConversationProjectGroupNames,
  type SidebarProjectInfo
} from './useConversationSidebarGrouping'

const props = defineProps<{
  collapsed?: boolean
  parkingDraft?: boolean
  agentItems: AgentSidebarItem[]
  groupItems: GroupSidebarItem[]
  longTermGoalItems: LongTermGoalSidebarItem[]
  conversationItems: ConversationSidebarItem[]
  conversationListLoaded: boolean
  conversationLayout?: ReturnType<typeof useConversationSidebarLayout>
  projectItems?: SidebarProjectInfo[]
  projectGroupNames?: ConversationProjectGroupNames
  workspaceFolders?: Record<string, string[]>
  groupingMode?: ConversationGroupingMode
  addingProjectFolder?: boolean
  showOnlineGroups?: boolean
  onlineGroupCount?: number
}>()

const emit = defineEmits<{
  (e: 'newConversation'): void
  (e: 'toggleCollapse'): void
  (e: 'selectConversation', id: string): void
  (e: 'openAgent', agentId: string): void
  (e: 'newAgent'): void
  (e: 'manageAgents'): void
  (e: 'openGroup', groupId: string, revealMembers?: boolean): void
  (e: 'groupAction', action: SidebarGroupAction, groupId?: string, itemId?: string): void
  (e: 'openNotificationSettings'): void
  (e: 'openOnlineGroups'): void
  (e: 'openLongTermGoal', goalId: string): void
  (e: 'newLongTermGoal'): void
  (e: 'deleteLongTermGoal', goalId: string): void
  (e: 'deleteConversation', id: string): void
  (e: 'renameConversation', id: string, title: string): void
  (e: 'update:groupingMode', mode: ConversationGroupingMode): void
  (e: 'assignConversationProject', conversationId: string, projectId: string | null): void
  (e: 'updateProjectGroupName', groupId: string, name: string | null): void
  (e: 'editWorkspace', groupId: string, name: string, rootPath: string): void
  (e: 'newConversationInProject', projectId: string, rootPath: string | null): void
  (e: 'newConversationInWorkspace', rootPath: string, name: string): void
  (e: 'addProjectFolder'): void
  (e: 'openProject', projectId: string): void
  (e: 'openProjectCode', group: SidebarGroup): void
  (e: 'newConversationInFolder', folderId: string): void
  (e: 'organizeConversations'): void
}>()

const { t, locale } = useI18n()
const searchQuery = ref('')
const selectedActivity = ref<ActivityFilter | null>(null)
const activityCounts = computed(() => countActivity(
  props.agentItems, props.groupItems, props.longTermGoalItems, props.conversationItems
))
const visibleFilters = computed(() => activityFilters.filter(key => activityCounts.value[key] > 0))
const activitySummary = computed(() => t('chatUi.conversationActivity.summary', activityCounts.value))
watch(visibleFilters, filters => {
  if (selectedActivity.value && !filters.includes(selectedActivity.value)) selectedActivity.value = null
})

function filterHint (key: ActivityFilter): string {
  return selectedActivity.value === key ? t('chatUi.conversationActivity.showAll')
    : t('chatUi.conversationActivity.filter', {
        label: t(`chatUi.conversationActivity.filters.${key}`), count: activityCounts.value[key]
      })
}

const searchInputEl = ref<HTMLInputElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const inlineSearch = ref(false)
const quickSwitch = ref<InstanceType<typeof SidebarQuickSwitch>>()
const bell = ref<InstanceType<typeof SidebarNotifications>>()
const searchAnnouncement = ref('')
let currentResult: HTMLElement | null = null
const renamingConversationId = ref<string | null>(null)
const conversationRenameInput = ref('')
const renamingProjectGroupId = ref<string | null>(null)
const projectGroupRenameInput = ref('')
const projectGroupRenameInputs = ref<HTMLInputElement[]>([])
const defaultFolderName = computed(() => t('launchpad.newFolder'))

// List search remains available for filtering in place inside the existing
// grouping. Quick switch owns the shortcut unless this field is mounted.
function onSearchShortcut (event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey || props.collapsed) return
  if (event.key === 'Escape' && contextMenuState.value) {
    event.preventDefault()
    closeConversationMenu()
    return
  }
  const field = searchInputEl.value
  if (!field || field.closest('[inert]') || !field.checkVisibility({ visibilityProperty: true })) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !document.querySelector('[aria-modal="true"], [role="alertdialog"]')) {
    event.preventDefault()
    focusSearch()
  }
}

onMounted(() => window.addEventListener('keydown', onSearchShortcut))
onBeforeUnmount(() => window.removeEventListener('keydown', onSearchShortcut))

function focusSearch (): void {
  searchInputEl.value?.focus()
  searchInputEl.value?.select()
}

function clearSearch (): void {
  searchQuery.value = ''
  inlineSearch.value = false
}

function resetResult (): void {
  currentResult?.removeAttribute('data-search-current')
  currentResult = null
  searchAnnouncement.value = ''
}

let unfilteredScrollTop = 0
let lastHistoryScroll = 0
watch([searchQuery, selectedActivity], async ([query, filter], [oldQuery, previous]) => {
  resetResult()
  if (!listEl.value) return
  if (!previous && !oldQuery) {
    unfilteredScrollTop = listEl.value.clientHeight ? listEl.value.scrollTop : lastHistoryScroll
  }
  await nextTick()
  if (listEl.value && selectedActivity.value === filter && searchQuery.value === query) {
    listEl.value.scrollTop = filter || query ? 0 : unfilteredScrollTop
  }
})

// Navigate only mounted results in their visual order. Nested conversation
// cards share the same selection path as a click, including folder results.
function handleSearchKeydown (event: KeyboardEvent): void {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
  if (event.key === 'Escape' && (inlineSearch.value || searchQuery.value || selectedActivity.value)) {
    event.preventDefault()
    event.stopPropagation()
    if (inlineSearch.value || searchQuery.value) clearSearch()
    else selectedActivity.value = null
    return
  }
  if (!isSearching.value || !listEl.value || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return
  const items = Array.from(listEl.value.querySelectorAll<HTMLElement>('.conv-section-body:not(.collapsed) .conv-item'))
  if (!items.length) return
  event.preventDefault()
  const index = currentResult ? items.indexOf(currentResult) : -1
  if (event.key === 'Enter') {
    items[Math.max(0, index)].click()
    return
  }
  const next = event.key === 'ArrowDown' ? (index + 1) % items.length : (index <= 0 ? items.length : index) - 1
  resetResult()
  currentResult = items[next]
  currentResult.setAttribute('data-search-current', '')
  currentResult.scrollIntoView({ block: 'nearest' })
  searchAnnouncement.value = [
    `${next + 1} / ${items.length}`,
    currentResult.querySelector('.conv-title')?.textContent,
    currentResult.querySelector('.conv-status')?.textContent
  ].filter(Boolean).join('  ')
}

const SECTION_COLLAPSE_STORAGE_KEY = 'conversation-sidebar-sections'

function loadCollapsedSections (): Record<ConversationSidebarSectionKey, boolean> {
  const fallback: Record<ConversationSidebarSectionKey, boolean> = {
    agents: false,
    groups: false,
    longTermGoals: false,
    conversations: false
  }
  if (typeof window === 'undefined') return fallback

  try {
    const raw = window.localStorage.getItem(SECTION_COLLAPSE_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<Record<ConversationSidebarSectionKey, unknown>>
    return {
      agents: parsed.agents === true,
      groups: parsed.groups === true,
      longTermGoals: parsed.longTermGoals === true,
      conversations: parsed.conversations === true
    }
  } catch {
    return fallback
  }
}

// Restore the last expand/collapse state so the list opens as the user left it.
const collapsedSections = reactive<Record<ConversationSidebarSectionKey, boolean>>(loadCollapsedSections())

watch(collapsedSections, () => {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(SECTION_COLLAPSE_STORAGE_KEY, JSON.stringify({
      agents: collapsedSections.agents,
      groups: collapsedSections.groups,
      longTermGoals: collapsedSections.longTermGoals,
      conversations: collapsedSections.conversations
    }))
  } catch {
    // Ignore local persistence failures.
  }
})

const normalizeSearchValue = normalizeQuery

function filterItems<T extends ConversationActivity & { title: string; subtitle: string; searchText: string }> (items: T[]): T[] {
  const query = normalizeSearchValue(searchQuery.value)
  const filter = selectedActivity.value
  if (!query && !filter) return items
  return items.filter((item) => {
    if (filter && activityFilter(item) !== filter) return false
    if (!query) return true
    const haystack = normalizeSearchValue([item.title, item.subtitle, item.searchText].join(' '))
    return haystack.includes(query)
  })
}

const filteredAgentItems = computed(() => filterItems(props.agentItems))
const filteredGroupItems = computed(() => filterItems(props.groupItems))
const filteredLongTermGoalItems = computed(() => filterItems(props.longTermGoalItems))

const {
  conversationEntries,
  conversationFolders,
  isSearching: hasSearchQuery,
  renamingFolderId,
  renameInput,
  dragItem,
  pinnedIds: pinnedIdsRef,
  createEmptyFolder,
  ensureFolder,
  appendConversationToFolderEnd,
  addNewConversationToFolder,
  startRenameFolder,
  commitRenameFolder,
  cancelRenameFolder,
  toggleFolderCollapsed,
  ungroupFolder,
  deleteFolder,
  isFolderExpanded,
  togglePinConversation,
  togglePinFolder,
  onConversationDragStart,
  onFolderDragStart,
  onTopLevelDragOver,
  onFolderConversationDragOver,
  onConversationSectionDragOver,
  onFolderBodyDragOver,
  onDragLeave,
  onTopLevelDrop,
  onFolderConversationDrop,
  onConversationSectionDrop,
  onFolderBodyDrop,
  topLevelDropClass,
  folderBodyDropClass,
  conversationSectionDropClass,
  resetDragState
} = useConversationSidebarFolders(
  computed(() => props.conversationItems),
  searchQuery,
  normalizeSearchValue,
  toRef(props, 'conversationListLoaded'),
  defaultFolderName,
  props.conversationLayout
)

const isSearching = computed(() => hasSearchQuery.value || Boolean(selectedActivity.value))
const view = ref<SidebarView>('all')
const preferences = reactive(loadSidebarPreferences())
const configuring = ref(false)
const tabs = computed(() => sidebarViews.filter(key => !preferences.hidden.includes(key)))
const hiddenView = computed(() => !tabs.value.includes(view.value))
const secondary = ref<HTMLElement>()
const positions = new Map<SidebarView, number>()
const { items: onlineGroups } = useSidebarAccountGroups()
const specialRows = computed(() => shortcuts(props, props.showOnlineGroups === false ? [] : onlineGroups.value))
const pinnedShortcuts = computed(() => {
  if (!preferences.shortcuts.length || isSearching.value) return []
  const rows = new Map(specialRows.value.map(target => [target.key, target]))
  return preferences.shortcuts.flatMap(key => {
    const row = rows.get(key)
    return row ? [row] : []
  })
})
const agentRows = computed(() => specialRows.value.filter(row => row.kind === 'agent'))
const botSections = computed(() => botBuckets.map(bucket => ({
  bucket,
  rows: specialRows.value.filter(row => row.kind === 'bot' && 'status' in row.item && botBucket(row.item) === bucket)
})).filter(section => section.rows.length))
const sources = computed(() => ({
  agentItems: props.agentItems, groupItems: props.groupItems, longTermGoalItems: props.longTermGoalItems,
  conversationItems: props.conversationItems
}))
watch(preferences, saveSidebarPreferences, { deep: true })
watch(() => {
  const goal = props.longTermGoalItems.find(item => item.isActive)
  if (goal) return 'bot:' + goal.id
  const agent = props.agentItems.find(item => item.isActive)
  if (agent) return 'agent:' + agent.id
  const group = props.groupItems.find(item => item.isActive)
  if (group) return 'group:' + group.id
  const chat = props.conversationItems.find(item => item.isActive)
  return chat ? 'chat:' + chat.id : null
}, key => { if (key) recordVisit(key) }, { immediate: true })

function showView (next: SidebarView) {
  configuring.value = false
  if (view.value === next) return
  // The history stays mounted while a secondary view is active. Its folder
  // editor, scroll position, draft filter and drop state all remain intact.
  if (view.value === 'all' && listEl.value && !isSearching.value) lastHistoryScroll = listEl.value.scrollTop
  if (secondary.value && view.value !== 'all') positions.set(view.value, secondary.value.scrollTop)
  view.value = next
  closeConversationMenu()
  void nextTick(() => {
    if (secondary.value && view.value === next) secondary.value.scrollTop = positions.get(next) || 0
  })
}
function toggleTab (key: SidebarView) {
  if (key === 'all') return
  if (preferences.hidden.includes(key)) preferences.hidden = preferences.hidden.filter(item => item !== key)
  else preferences.hidden.push(key)
}
function toggleCommon (key: typeof commonSections[number]) {
  if (preferences.sections.includes(key)) preferences.sections = preferences.sections.filter(item => item !== key)
  else preferences.sections.push(key)
}
function toggleShortcut (key: string) {
  if (preferences.shortcuts.includes(key)) preferences.shortcuts = preferences.shortcuts.filter(item => item !== key)
  else {
    preferences.shortcuts.push(key)
    if (!preferences.sections.includes('pinned')) preferences.sections.push('pinned')
    preferences.foldedPins = false
  }
}
function chooseTarget (target: SidebarTarget) {
  if (target.kind === 'chat') emit('selectConversation', target.item.id)
  if (target.kind === 'agent') emit('openAgent', target.item.id)
  if (target.kind === 'bot') emit('openLongTermGoal', target.item.id)
  if (target.kind === 'group') emit('openGroup', target.item.id)
  if (target.kind === 'online') groupAction('open-online', target.item.id)
}
function groupAction (action: SidebarGroupAction, groupId?: string, itemId?: string) {
  if (action === 'open-online' && groupId) recordVisit('online:' + groupId)
  emit('groupAction', action, groupId, itemId)
}
function removeShortcutHistory (target: SidebarTarget) {
  if (target.kind === 'bot') emit('deleteLongTermGoal', target.item.id)
  else if ('conversationId' in target.item && target.item.conversationId) emit('deleteConversation', target.item.conversationId)
}
function applyActivity (filter: ActivityFilter | null) {
  showView('all')
  selectedActivity.value = filter
}
function applyInlineSearch (query: string) {
  showView('all')
  inlineSearch.value = true
  searchQuery.value = query
  void nextTick(focusSearch)
}
function createChat () {
  showView('all')
  emit('newConversation')
}
watch(() => props.collapsed, collapsed => {
  if (collapsed) {
    configuring.value = false
    closeConversationMenu()
    quickSwitch.value?.dismiss()
    bell.value?.close()
  }
})

const AGENT_PREVIEW_LIMIT = 4
const showAllAgents = ref(false)
const agentsExpanded = computed(() => isSectionExpanded('agents', filteredAgentItems.value.length))
const visibleAgentItems = computed(() => {
  const items = filteredAgentItems.value
  if (isSearching.value || showAllAgents.value || items.length <= AGENT_PREVIEW_LIMIT) return items

  // Keep the current conversation in view, without reordering the other rows.
  const preview = items.slice(0, AGENT_PREVIEW_LIMIT)
  const active = items.find(item => item.isActive)
  if (active && !preview.includes(active)) preview[AGENT_PREVIEW_LIMIT - 1] = active
  return preview
})

// ── Grouping modes (time / project / folders) ──────────────────────────────
// The mode lives here but is mirrored to the parent (collapsed-capsule flyout
// needs it too); the parent may also set it (Launchpad "view conversations").
const groupingLabels = reactive({
  today: t('chatUi.groupToday'),
  yesterday: t('chatUi.groupYesterday'),
  last7Days: t('chatUi.groupLast7Days'),
  last30Days: t('chatUi.groupLast30Days'),
  older: t('chatUi.groupOlder'),
  ungrouped: t('chatUi.groupUngrouped'),
  deletedProjects: t('chatUi.groupDeletedProjects')
})
watch(() => locale.value, () => {
  Object.assign(groupingLabels, {
    today: t('chatUi.groupToday'),
    yesterday: t('chatUi.groupYesterday'),
    last7Days: t('chatUi.groupLast7Days'),
    last30Days: t('chatUi.groupLast30Days'),
    older: t('chatUi.groupOlder'),
    ungrouped: t('chatUi.groupUngrouped'),
    deletedProjects: t('chatUi.groupDeletedProjects')
  })
})

const {
  groupingMode,
  setGroupingMode: applyGroupingMode,
  groupedEntries,
  toggleGroupCollapsed,
  isGroupCollapsed
} = useConversationSidebarGrouping({
  conversationItems: computed(() => props.conversationItems),
  searchQuery,
  selectedActivity,
  normalizeSearchValue,
  conversationListLoaded: toRef(props, 'conversationListLoaded'),
  folderEntries: conversationEntries,
  pinnedIds: pinnedIdsRef,
  projects: computed(() => props.projectItems || []),
  projectGroupNames: computed(() => props.projectGroupNames || {}),
  labels: groupingLabels
})

watch(() => props.groupingMode, (mode) => {
  if (mode && mode !== groupingMode.value) applyGroupingMode(mode)
}, { immediate: true })

// Split the existing leading pins for display. Never reorder or duplicate the
// user's folders. In project mode a pinned conversation belongs to its project.
const historySections = computed(() => {
  const entries = groupedEntries.value
  if (isSearching.value && !entries.length) return []
  let boundary = 0
  const showPins = preferences.sections.includes('pinned') && !isSearching.value
  if (showPins) {
    for (const entry of entries) {
      if (entry.kind === 'group' || !(entry.kind === 'folder' ? entry.isPinned : entry.item.isPinned)) break
      boundary++
    }
  }
  const sections = [{
    pinned: false, entries: boundary ? entries.slice(boundary) : entries,
    expanded: isSectionExpanded('conversations', entries.length)
  }]
  if (showPins && (boundary || pinnedShortcuts.value.length)) {
    sections.unshift({ pinned: true, entries: entries.slice(0, boundary), expanded: !preferences.foldedPins })
  }
  return sections
})

function searchLabels () {
  const labels = new Map<string, string>()
  for (const folder of conversationFolders.value) {
    for (const id of folder.conversationIds) labels.set('chat:' + id, folder.name)
  }
  const names = new Map(props.projectItems?.map(item => [item.id, item.name]))
  for (const chat of props.conversationItems) {
    const key = 'chat:' + chat.id
    const projectName = chat.projectId && (props.projectGroupNames?.['proj:' + chat.projectId] || names.get(chat.projectId))
    const workspaceName = chat.workspaceRootPath && props.projectGroupNames?.['ws:' + chat.workspaceRootPath]
    labels.set(key, [labels.get(key), projectName, workspaceName, chat.workspaceRootName, chat.workspaceRootPath].filter(Boolean).join(' '))
  }
  return labels
}

function switchTab (event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
  const options = tabs.value
  const index = options.indexOf(view.value)
  const next = event.key === 'ArrowRight' ? (index + 1) % options.length
    : event.key === 'ArrowLeft' ? (index + options.length - 1) % options.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : -1
  if (next < 0) return
  event.preventDefault()
  showView(options[next])
  ;(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
}

const groupingModes = computed(() => [
  { key: 'time' as const, title: t('chatUi.sidebar.time') },
  { key: 'project' as const, title: t('chatUi.sidebar.project') },
  { key: 'folders' as const, title: t('chatUi.sidebar.folders') }
])

function requestGroupingMode (value: unknown): void {
  const mode = groupingModes.value.find(option => option.key === value)?.key
  if (!mode) return
  applyGroupingMode(mode)
  emit('update:groupingMode', mode)
}

function projectInitial (name: string): string {
  const trimmed = (name || '').trim()
  return trimmed ? Array.from(trimmed)[0].toUpperCase() : '?'
}

type ContextMenuState = {
  x: number
  y: number
} & (
  | { view: 'main' | 'projects'; conversationId: string }
  | { view: 'projectGroup'; groupId: string }
)
const contextMenuState = ref<ContextMenuState | null>(null)
type SidebarGroup = Extract<ConversationSidebarEntry, { kind: 'group' }>
const menuProjectGroup = computed(() => {
  const state = contextMenuState.value
  if (state?.view !== 'projectGroup') return
  return groupedEntries.value.find((entry): entry is SidebarGroup => entry.kind === 'group' && entry.groupId === state.groupId)
})

function browseProjectCode (group: SidebarGroup): void {
  closeConversationMenu()
  emit('openProjectCode', group)
}

function editWorkspace (group: SidebarGroup): void {
  const root = group.workspaceRoot || group.project?.rootPath
  closeConversationMenu()
  if (root) emit('editWorkspace', group.groupId, group.label, root)
}

function workspaceActionTitle (group: SidebarGroup): string {
  const folders = props.workspaceFolders?.[group.groupId]
  return folders?.length
    ? [t('chatUi.editWorkspace'), t('chatUi.workspaceFolderCount', { count: folders.length + 1 }), group.workspaceRoot || group.project?.rootPath, ...folders].join('\n')
    : t('chatUi.editWorkspace')
}

function contextMenuItem (): ConversationSidebarItem | null {
  const state = contextMenuState.value
  if (!state || state.view === 'projectGroup') return null
  return props.conversationItems.find(item => item.id === state.conversationId) || null
}

function openConversationMenu (event: MouseEvent, item: ConversationSidebarItem): void {
  contextMenuState.value = {
    conversationId: item.id,
    view: 'main',
    x: event.clientX,
    y: event.clientY
  }
}

function openProjectGroupMenu (event: MouseEvent, group: SidebarGroup): void {
  if (group.groupKind !== 'project' && group.groupKind !== 'workspace') return
  event.preventDefault()
  contextMenuState.value = { view: 'projectGroup', groupId: group.groupId, x: event.clientX, y: event.clientY }
}

function closeConversationMenu (): void {
  contextMenuState.value = null
}

const contextMenuStyle = computed(() => {
  const state = contextMenuState.value
  if (!state) return {}
  const menuWidth = 176
  const menuHeight = { main: 172, projects: 220, projectGroup: 158 }[state.view]
  const x = Math.max(6, Math.min(state.x, window.innerWidth - menuWidth - 8))
  const y = Math.max(6, Math.min(state.y, window.innerHeight - menuHeight - 8))
  return { left: `${x}px`, top: `${y}px` }
})

function menuTogglePin (): void {
  const item = contextMenuItem()
  if (item) togglePinConversation(item.id)
  closeConversationMenu()
}

function startMenuRename (): void {
  const item = contextMenuItem()
  if (item) startRenameConversation(item)
  closeConversationMenu()
}

function menuDelete (): void {
  const item = contextMenuItem()
  if (item) emit('deleteConversation', item.id)
  closeConversationMenu()
}

function menuAssignProject (projectId: string | null): void {
  const state = contextMenuState.value
  if (state?.view === 'projects') emit('assignConversationProject', state.conversationId, projectId)
  closeConversationMenu()
}

async function startProjectGroupRename (): Promise<void> {
  const group = menuProjectGroup.value
  if (!group) return
  closeConversationMenu()
  renamingProjectGroupId.value = group.groupId
  projectGroupRenameInput.value = group.label
  await nextTick()
  projectGroupRenameInputs.value[0]?.focus()
  projectGroupRenameInputs.value[0]?.select()
}

function cancelProjectGroupRename (): void {
  renamingProjectGroupId.value = null
  projectGroupRenameInput.value = ''
}

function commitProjectGroupRename (groupId: string, currentName: string, event?: KeyboardEvent): void {
  if (renamingProjectGroupId.value !== groupId || event?.isComposing) return
  event?.preventDefault()
  const name = projectGroupRenameInput.value.trim()
  cancelProjectGroupRename()
  if (name && name !== currentName) emit('updateProjectGroupName', groupId, name)
}

function deleteProjectGroup (): void {
  const state = contextMenuState.value
  closeConversationMenu()
  if (state?.view === 'projectGroup') emit('updateProjectGroupName', state.groupId, null)
}

// ── Imperative helpers for the shell (folder-attached creation, AI organize) ──
function addConversationToFolder (conversationId: string, folderId: string): void {
  appendConversationToFolderEnd({ id: conversationId, type: 'conversation', source: 'top-level' }, folderId)
}

function getUnfiledConversations (): ConversationSidebarItem[] {
  const filed = new Set(conversationFolders.value.flatMap(folder => folder.conversationIds))
  return props.conversationItems.filter(item => !filed.has(item.id))
}

function getFolderNames (): Array<{ id: string; name: string }> {
  return conversationFolders.value.map(folder => ({ id: folder.id, name: folder.name }))
}

function revealGroup (groupId: string): void {
  showView('all')
  inlineSearch.value = false
  searchQuery.value = ''
  selectedActivity.value = null
  collapsedSections.conversations = false
  if (isGroupCollapsed(groupId)) toggleGroupCollapsed(groupId)
}

let catalogReady = props.conversationListLoaded
watch(() => props.conversationListLoaded, loaded => { catalogReady = loaded }, { flush: 'post' })
watch(() => props.conversationItems, async (items, previousItems) => {
  if (!catalogReady || !props.conversationListLoaded || props.parkingDraft) return
  const active = items.find(item => item.isActive)
  if (!active || previousItems.some(item => item.id === active.id)) return
  showView('all')
  inlineSearch.value = false

  searchQuery.value = ''
  selectedActivity.value = null
  collapsedSections.conversations = false
  const group = groupedEntries.value.find(entry => entry.kind === 'group' && entry.items.some(item => item.id === active.id))
  if (group?.kind === 'group' && group.collapsed) toggleGroupCollapsed(group.groupId)

  await nextTick()
  const list = listEl.value
  if (!list || !props.conversationItems.some(item => item.id === active.id && item.isActive)) return
  const row = list.querySelector<HTMLElement>('.conv-history .conv-item.active')
  if (!row) return
  const viewport = list.getBoundingClientRect()
  const bounds = row.getBoundingClientRect()
  if (bounds.top < viewport.top) list.scrollTop += bounds.top - viewport.top
  else if (bounds.bottom > viewport.bottom) list.scrollTop += bounds.bottom - viewport.bottom
})

defineExpose({
  applyActivity,
  applyInlineSearch,
  chooseTarget,
  searchLabels,
  showView,
  selectedActivity,
  addNewConversationToFolder,
  addConversationToFolder,
  ensureFolder: (name: string) => ensureFolder(name)?.id ?? null,
  getUnfiledConversations,
  getFolderNames,
  revealGroup
})

const hasVisibleItems = computed(() => {
  return filteredAgentItems.value.length > 0
    || filteredGroupItems.value.length > 0
    || filteredLongTermGoalItems.value.length > 0
    || groupedEntries.value.length > 0
})

function toggleSection (key: ConversationSidebarSectionKey) {
  if (isSearching.value) return
  collapsedSections[key] = !collapsedSections[key]
}

function isSectionExpanded (key: ConversationSidebarSectionKey, itemsCount: number): boolean {
  if (isSearching.value) {
    return itemsCount > 0
  }
  return !collapsedSections[key]
}

function startRenameConversation (item: ConversationSidebarItem) {
  renamingConversationId.value = item.id
  conversationRenameInput.value = item.title
}

function commitRenameConversation (id: string) {
  if (renamingConversationId.value !== id) return

  const nextTitle = conversationRenameInput.value.trim()
  const currentTitle = props.conversationItems.find(item => item.id === id)?.title || ''

  renamingConversationId.value = null
  conversationRenameInput.value = ''

  if (!nextTitle || nextTitle === currentTitle) return
  emit('renameConversation', id, nextTitle)
}

function cancelRenameConversation () {
  renamingConversationId.value = null
  conversationRenameInput.value = ''
}
</script>

<template>
  <div class="conv-sidebar">
    <header class="conv-toolbar ui-window-drag">
      <div class="conv-toolbar-row">
        <UiButton variant="ghost" size="icon-sm"
          class="conv-tool-btn"
          type="button"
          :title="$t('chatUi.collapseConversationList')"
          :aria-label="$t('chatUi.collapseConversationList')"
          @click="emit('toggleCollapse')"
        >
          <SidebarIcon name="panel" :size="15" />
        </UiButton>
        <Popover v-model:open="configuring">
          <PopoverTrigger as-child>
            <UiButton variant="ghost" size="sm" class="conv-toolbar-title" type="button"
              :aria-label="$t('chatUi.sidebar.configure')" :title="$t('chatUi.sidebar.configure')">
              {{ $t('chatUi.sidebar.title') }}
              <SidebarIcon name="chevron" :size="13" />
            </UiButton>
          </PopoverTrigger>
          <PopoverContent align="start" class="conv-customize" :aria-label="$t('chatUi.sidebar.configure')">
            <h4>{{ $t('chatUi.sidebar.views') }}</h4>
            <div v-for="option in sidebarViews" :key="option" class="conv-custom-view">
              <UiButton type="button" size="row" variant="ghost" :aria-pressed="option === view" :data-open-view="option"
                @click="showView(option)">
                <SidebarIcon :name="option === 'all' ? 'bubble' : option === 'agents' ? 'robot' : option === 'groups' ? 'people' : 'target'" :size="16" />
                {{ $t('chatUi.sidebar.' + option) }}
                <Check v-if="option === view" :size="14" />
              </UiButton>
              <UiButton v-if="option !== 'all'" type="button" size="icon-sm" variant="ghost" :data-toggle-tab="option"
                :aria-pressed="!preferences.hidden.includes(option)"
                :aria-label="$t(preferences.hidden.includes(option) ? 'chatUi.sidebar.show' : 'chatUi.sidebar.hide', { label: $t('chatUi.sidebar.' + option) })"
                @click="toggleTab(option)">
                <component :is="preferences.hidden.includes(option) ? EyeOff : Eye" :size="15" />
              </UiButton>
            </div>
            <h4>{{ $t('chatUi.sidebar.sections') }}</h4>
            <UiButton v-for="key in commonSections" :key="key" class="common-toggle" type="button" size="row" variant="ghost"
              :data-toggle-common="key" role="checkbox" :aria-checked="preferences.sections.includes(key)" @click="toggleCommon(key)">
              <span><Check v-if="preferences.sections.includes(key)" :size="12" /></span>{{ $t('chatUi.sidebar.' + key) }}
            </UiButton>
          </PopoverContent>
        </Popover>
        <SidebarNotifications v-if="!collapsed" ref="bell" v-bind="sources" :selected-activity="selectedActivity"
          @select-conversation="emit('selectConversation', $event)" @open-agent="emit('openAgent', $event)"
          @open-group="(id, members) => emit('openGroup', id, members)" @open-long-term-goal="emit('openLongTermGoal', $event)"
          @open-settings="emit('openNotificationSettings')" @group-action="groupAction" @filter="applyActivity" />
        <UiButton variant="default" size="sm"
          class="conv-new-btn"
          type="button"
          @click="createChat"
        >
          <SidebarIcon name="plus" :size="14" />
          {{ $t('chatUi.newConversation') }}
        </UiButton>
      </div>
      <SidebarQuickSwitch v-if="!(inlineSearch && view === 'all') && !collapsed" ref="quickSwitch" v-bind="sources"
        :show-online-groups="showOnlineGroups" :labels="searchLabels" @choose="chooseTarget" @filter="applyInlineSearch" />
      <UiInput v-else-if="inlineSearch && view === 'all'" variant="search" as-child class="conv-search-shell">
        <input
          ref="searchInputEl"
          v-model="searchQuery"
          type="search"
          :placeholder="$t('chatUi.sidebarWorkSearch')"
          :title="$t('chatUi.searchConversationsPlaceholder')"
          :aria-label="$t('chatUi.searchConversationsPlaceholder')"
          :aria-description="$t('chatUi.sidebarWorkSearchHint')"
          aria-keyshortcuts="Meta+K Control+K"
          @keydown="handleSearchKeydown"
          @blur="resetResult"
        >
        <template #trailing>
          <UiButton variant="ghost" size="icon-sm"
            class="conv-search-clear"
            type="button"
            :title="$t('chatUi.clearSearch')"
            :aria-label="$t('chatUi.clearSearch')"
            @click.prevent.stop="clearSearch"
          >
            <SidebarIcon name="close" :size="10" />
          </UiButton>
        </template>
      </UiInput>
      <div v-if="tabs.length > 1" class="conv-view-tabs" role="tablist" :aria-label="$t('chatUi.sidebar.views')" @keydown="switchTab">
        <UiButton size="inline" variant="ghost" v-for="key in tabs" :key="key" role="tab" type="button" :data-view="key"
          :aria-selected="view === key" :tabindex="view === key || (hiddenView && key === 'all') ? 0 : -1" @click="showView(key)">
          {{ $t('chatUi.sidebar.' + key) }}
        </UiButton>
      </div>
      <UiButton v-if="hiddenView" type="button" size="sm" variant="ghost" class="conv-view-back" @click="showView('all')">
        <SidebarIcon name="chevronLeft" :size="14" />{{ $t('chatUi.sidebar.returnAll') }}
        <span>{{ $t('chatUi.sidebar.' + view) }}</span>
      </UiButton>
      <div v-if="view === 'all' && (selectedActivity || inlineSearch) && visibleFilters.length" class="conv-activity-filters" role="group" :aria-label="activitySummary">
        <UiButton
          v-for="key in visibleFilters" :key="key"
          variant="ghost" size="xs" type="button"
          :class="['conv-activity-filter', key]"
          :aria-pressed="selectedActivity === key"
          :title="filterHint(key)"
          @click="selectedActivity = selectedActivity === key ? null : key"
        >
          <span class="filter-dot" aria-hidden="true" />
          {{ $t(`chatUi.conversationActivity.filters.${key}`) }}
          <span class="filter-count">{{ activityCounts[key] }}</span>
        </UiButton>
      </div>
    </header>
    <span class="sr-only" role="status">{{ visibleFilters.length ? activitySummary : '' }}</span>
    <span class="sr-only" role="status">{{ searchAnnouncement }}</span>
    <div v-if="view !== 'all'" ref="secondary" class="conv-secondary" :data-current-view="view">
      <SidebarGroups v-if="view === 'groups' && !collapsed" :group-items="groupItems" :show-online-groups="showOnlineGroups"
        :pinned-ids="preferences.shortcuts" @pin="toggleShortcut" @open-group="emit('openGroup', $event)"
        @group-action="groupAction" @delete-conversation="emit('deleteConversation', $event)" />
      <template v-else-if="view === 'agents'">
        <UiButton type="button" variant="secondary" size="sm" class="new-secondary new-agent" @click="emit('newAgent')">
          <SidebarIcon name="plus" :size="15" />{{ $t('chatUi.sidebar.newAgent') }}
        </UiButton>
        <div class="secondary-heading">
          <h3>{{ $t('chatUi.sidebar.myAgents') }}</h3>
          <UiButton variant="ghost" size="icon-sm" class="conv-agent-manage" type="button"
            :aria-label="$t('chatUi.sidebar.manage')" :title="$t('chatUi.sidebar.manage')" @click="emit('manageAgents')">
            <Settings :size="16" />
          </UiButton>
        </div>
        <SidebarShortcutRow v-for="row in agentRows" :key="row.key" :target="row" :pinned="preferences.shortcuts.includes(row.key)"
          @choose="chooseTarget" @pin="toggleShortcut" @remove="removeShortcutHistory" />
        <p v-if="!agentRows.length" class="conv-history-empty">{{ $t('chatUi.sidebar.emptyAgents') }}</p>
      </template>
      <template v-else-if="view === 'longTermGoals'">
        <UiButton type="button" variant="secondary" size="sm" class="new-secondary new-bot" @click="emit('newLongTermGoal')">
          <SidebarIcon name="plus" :size="15" />{{ $t('chatUi.sidebar.newBot') }}
        </UiButton>
        <section v-for="part in botSections" :key="part.bucket" :data-bot-bucket="part.bucket">
          <h3 class="secondary-heading">{{ $t('chatUi.sidebar.' + part.bucket) }}</h3>
          <SidebarShortcutRow v-for="row in part.rows" :key="row.key" :target="row" :pinned="preferences.shortcuts.includes(row.key)"
            @choose="chooseTarget" @pin="toggleShortcut" @remove="removeShortcutHistory" />
        </section>
        <p v-if="!botSections.length" class="conv-history-empty">{{ $t('chatUi.sidebar.emptyBots') }}</p>
      </template>
    </div>
    <div v-show="view === 'all'" ref="listEl" class="conv-list" :class="{ searching: isSearching }">
      <section v-if="isSearching ? filteredAgentItems.length : preferences.sections.includes('agents')" class="conv-section conv-agents">
        <div class="conv-section-toggle-shell">
          <UiButton variant="ghost" size="row"
            class="conv-section-toggle conv-section-toggle-embedded"
            :class="{ collapsed: !agentsExpanded }"
            :aria-expanded="agentsExpanded"
            :aria-disabled="isSearching"
            type="button"
            @click="toggleSection('agents')"
          >
            <span class="conv-section-toggle-copy">
              <SidebarIcon name="robot" class="conv-section-icon" :size="15" />
              <span class="conv-section-title">Agent</span>
            </span>
            <span v-if="filteredAgentItems.length" class="conv-section-meta">{{ filteredAgentItems.length }}<template v-if="isSearching">/{{ props.agentItems.length }}</template></span>
          </UiButton>
          <UiButton variant="ghost" size="icon-xs"
            class="conv-agent-manage"
            type="button"
            :aria-label="$t('settings.nav.agentWorkspace')"
            :title="$t('settings.nav.agentWorkspace')"
            @click="emit('manageAgents')"
          >
            <SidebarIcon name="settings" :size="15" class="size-[15px]" />
          </UiButton>
          <UiButton variant="ghost" size="icon-xs"
            class="conv-agent-create"
            type="button"
            :aria-label="$t('settings.agentWorkspace.newAgent')"
            :title="$t('settings.agentWorkspace.newAgent')"
            @click="emit('newAgent')"
          >
            <SidebarIcon name="plus" :size="15" class="size-[15px]" />
          </UiButton>
          <UiButton variant="ghost" size="icon-sm"
            class="conv-section-caret-btn"
            :class="{ collapsed: !agentsExpanded }"
            type="button"
            aria-hidden="true"
            tabindex="-1"
            @click="toggleSection('agents')"
          >
            <span class="conv-section-caret-shell">
              <SidebarIcon name="chevron" class="conv-section-caret" :size="14" />
            </span>
          </UiButton>
        </div>
        <div class="conv-section-body" :class="{ collapsed: !agentsExpanded }" :inert="!agentsExpanded">
          <div class="conv-section-body-inner">
            <ConversationSidebarItemCard
              v-for="item in visibleAgentItems"
              :key="`agent-${item.id}`"
              :item="item"
              variant="agent"
              :show-delete="Boolean(item.conversationId)"
              :delete-title="$t('chatUi.deleteAgentConversation')"
              @click="emit('openAgent', item.id)"
              @delete="item.conversationId && emit('deleteConversation', item.conversationId)"
            />
            <UiButton v-if="!props.agentItems.length" variant="ghost" size="sm"
              class="conv-empty-action conv-agent-first"
              type="button"
              @click="emit('newAgent')"
            >
              <SidebarIcon name="plus" :size="14" />
              {{ $t('chatUi.createFirstAgent') }}
            </UiButton>
            <UiButton v-else-if="!isSearching && filteredAgentItems.length > AGENT_PREVIEW_LIMIT"
              variant="ghost" size="xs" class="conv-agent-more"
              type="button"
              :aria-expanded="showAllAgents"
              @click="showAllAgents = !showAllAgents"
            >
              {{ showAllAgents ? $t('chatUi.showFewerAgents') : $t('chatUi.showAllAgents', { count: filteredAgentItems.length }) }}
              <SidebarIcon name="chevron" :size="12" :class="{ 'rotate-180': showAllAgents }" />
            </UiButton>
          </div>
        </div>
      </section>

      <section v-if="isSearching ? filteredGroupItems.length : preferences.sections.includes('groups') && (groupItems.length || showOnlineGroups !== false)" class="conv-section">
        <div class="conv-section-toggle-shell">
          <UiButton variant="ghost" size="row"
            class="conv-section-toggle conv-section-toggle-embedded"
            :class="{ collapsed: !isSectionExpanded('groups', filteredGroupItems.length) }"
            :aria-expanded="isSectionExpanded('groups', filteredGroupItems.length)"
            :aria-disabled="isSearching"
            type="button"
            @click="toggleSection('groups')"
          >
            <span class="conv-section-toggle-copy">
              <SidebarIcon name="people" class="conv-section-icon" :size="15" />
              <span class="conv-section-title">{{ $t('chatUi.groups') }}</span>
            </span>
            <span v-if="filteredGroupItems.length" class="conv-section-meta">{{ filteredGroupItems.length }}<template v-if="isSearching">/{{ props.groupItems.length }}</template></span>
          </UiButton>
          <UiButton variant="ghost" size="xs"
            v-if="props.showOnlineGroups !== false"
            class="conv-online-btn"
            type="button"
            :title="$t('onlineGroups.sidebarHint')"
            :aria-label="$t('onlineGroups.sidebarEntry')"
            @click.stop="emit('openOnlineGroups')"
          >
            <SidebarIcon name="groupPlus" :size="13" />
            <span class="conv-online-btn-label">{{ $t('onlineGroups.sidebarEntry') }}</span>
            <span v-if="props.onlineGroupCount" class="conv-online-btn-count">{{ props.onlineGroupCount }}</span>
          </UiButton>
          <UiButton variant="ghost" size="icon-sm"
            class="conv-section-caret-btn"
            :class="{ collapsed: !isSectionExpanded('groups', filteredGroupItems.length) }"
            type="button"
            aria-hidden="true"
            tabindex="-1"
            @click="toggleSection('groups')"
          >
            <span class="conv-section-caret-shell">
              <svg class="conv-section-caret" viewBox="0 0 16 16" fill="none">
                <path d="M4.5 6.25L8 9.75L11.5 6.25" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
          </UiButton>
        </div>
        <div
          class="conv-section-body"
          :class="{ collapsed: !isSectionExpanded('groups', filteredGroupItems.length) }"
          :inert="!isSectionExpanded('groups', filteredGroupItems.length)"
        >
          <div class="conv-section-body-inner">
            <ConversationSidebarItemCard
              v-for="item in filteredGroupItems"
              :key="`group-${item.id}`"
              :item="item"
              variant="group"
              :show-delete="Boolean(item.conversationId)"
              :delete-title="$t('chatUi.deleteGroupConversation')"
              @click="emit('openGroup', item.id)"
              @delete="item.conversationId && emit('deleteConversation', item.conversationId)"
            />
          </div>
        </div>
      </section>

      <section v-if="isSearching ? filteredLongTermGoalItems.length : preferences.sections.includes('longTermGoals')" class="conv-section">
        <div class="conv-section-toggle-shell">
          <UiButton variant="ghost" size="row"
            class="conv-section-toggle conv-section-toggle-embedded"
            :class="{ collapsed: !isSectionExpanded('longTermGoals', filteredLongTermGoalItems.length) }"
            :aria-expanded="isSectionExpanded('longTermGoals', filteredLongTermGoalItems.length)"
            :aria-disabled="isSearching"
            type="button"
            @click="toggleSection('longTermGoals')"
          >
            <span class="conv-section-toggle-copy">
              <SidebarIcon name="target" class="conv-section-icon" :size="15" />
              <span class="conv-section-title">{{ $t('chatUi.longTermGoalsShort') }}</span>
            </span>
            <span v-if="filteredLongTermGoalItems.length" class="conv-section-meta">{{ filteredLongTermGoalItems.length }}<template v-if="isSearching">/{{ props.longTermGoalItems.length }}</template></span>
          </UiButton>
          <UiButton v-if="props.longTermGoalItems.length" variant="ghost" size="icon-sm" class="conv-folder-add-btn" type="button" :aria-label="$t('chatUi.newLongTermGoal')" :title="$t('chatUi.newLongTermGoal')" @click.stop="emit('newLongTermGoal')">
            <SidebarIcon name="plus" :size="14" />
          </UiButton>
          <UiButton variant="ghost" size="icon-sm"
            class="conv-section-caret-btn"
            :class="{ collapsed: !isSectionExpanded('longTermGoals', filteredLongTermGoalItems.length) }"
            type="button"
            aria-hidden="true"
            tabindex="-1"
            @click="toggleSection('longTermGoals')"
          >
            <span class="conv-section-caret-shell">
              <svg class="conv-section-caret" viewBox="0 0 16 16" fill="none">
                <path d="M4.5 6.25L8 9.75L11.5 6.25" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
          </UiButton>
        </div>
        <div
          class="conv-section-body"
          :class="{ collapsed: !isSectionExpanded('longTermGoals', filteredLongTermGoalItems.length) }"
          :inert="!isSectionExpanded('longTermGoals', filteredLongTermGoalItems.length)"
        >
          <div class="conv-section-body-inner">
            <ConversationSidebarItemCard
              v-for="item in filteredLongTermGoalItems"
              :key="`goal-${item.id}`"
              :item="item"
              variant="conversation"
              :show-delete="!item.confirmingCreation"
              :delete-title="$t(item.status === 'draft' ? 'chatUi.discardBotDraft' : 'chatUi.deleteLongTermGoal')"
              @click="emit('openLongTermGoal', item.id)"
              @delete="emit('deleteLongTermGoal', item.id)"
            />
            <UiButton variant="ghost" size="sm"
              v-if="props.longTermGoalItems.length === 0"
              class="conv-empty-action"
              type="button"
              @click="emit('newLongTermGoal')"
            >
              {{ $t('chatUi.createFirstLongTermGoal') }}
            </UiButton>
          </div>
        </div>
      </section>

      <section v-for="part of historySections" :key="part.pinned ? 'pinned' : 'history'" class="conv-section conv-history"
        :class="{ 'conv-pinned': part.pinned }">
        <div class="conv-section-toggle-shell conv-grouping-header">
          <UiButton variant="ghost" size="row"
            class="conv-section-toggle conv-section-toggle-embedded"
            :class="{ collapsed: !part.expanded }"
            :aria-expanded="part.expanded"
            :aria-disabled="isSearching"
            type="button"
            @click="part.pinned ? preferences.foldedPins = !preferences.foldedPins : toggleSection('conversations')"
          >
            <span class="conv-section-toggle-copy">
              <SidebarIcon v-if="part.pinned" name="pin" :size="16" />
              <span class="conv-section-title">{{ $t(part.pinned ? 'chatUi.sidebar.pinned' : groupingMode === 'time' ? 'chatUi.sidebar.recent' : 'chatUi.conversationHistory') }}</span>
              <SidebarIcon name="chevron" class="conv-section-caret conv-history-caret" :size="13" />
            </span>
          </UiButton>
          <div v-if="!part.pinned && !selectedActivity" class="conv-grouping-controls">
            <UiSelect :model-value="groupingMode" @update:model-value="requestGroupingMode">
              <UiSelectTrigger class="conv-mode-select" :aria-label="$t('chatUi.conversationGrouping')">
                <UiSelectValue>{{ groupingModes.find(mode => mode.key === groupingMode)?.title }}</UiSelectValue>
              </UiSelectTrigger>
              <UiSelectContent align="end">
                <UiSelectItem v-for="mode in groupingModes" :key="mode.key" :value="mode.key">
                  {{ mode.title }}
                </UiSelectItem>
              </UiSelectContent>
            </UiSelect>
            <template v-if="groupingMode === 'folders'">
              <UiButton variant="ghost" size="icon-xs"
                class="conv-folder-add-btn"
                type="button"
                :data-tip="$t('chatUi.newEmptyFolder')"
                :aria-label="$t('chatUi.newEmptyFolder')"
                @click.stop="createEmptyFolder"
              >
                <SidebarIcon name="folderPlus" :size="14" />
              </UiButton>
              <UiButton variant="ghost" size="icon-xs"
                class="conv-folder-add-btn"
                type="button"
                :data-tip="$t('chatUi.organizeConversations')"
                :aria-label="$t('chatUi.organizeConversations')"
                @click.stop="emit('organizeConversations')"
              >
                <SidebarIcon name="wand" :size="14" />
              </UiButton>
            </template>
            <UiButton variant="ghost" size="icon-xs"
              v-else-if="groupingMode === 'project'"
              class="conv-folder-add-btn"
              type="button"
              :data-tip="$t('chatUi.addProjectFolder')"
              :aria-label="$t('chatUi.addProjectFolder')"
              :disabled="props.addingProjectFolder"
              @click.stop="emit('addProjectFolder')"
            >
              <SidebarIcon name="folderPlus" :size="14" />
            </UiButton>
          </div>
        </div>
        <div
          class="conv-section-body"
          :class="{ collapsed: !part.expanded }"
          :inert="!part.expanded"
        >
          <div
            :class="['conv-section-body-inner', 'conv-section-body-conversations', conversationSectionDropClass()]"
            @dragover.self="onConversationSectionDragOver"
            @dragleave.self="onDragLeave"
            @drop.self="onConversationSectionDrop"
          >
            <template v-if="part.pinned">
              <SidebarShortcutRow v-for="row in pinnedShortcuts" :key="row.key" :target="row" pinned compact
                @choose="chooseTarget" @pin="toggleShortcut" />
            </template>
            <div v-if="!part.pinned && props.conversationListLoaded && !groupedEntries.length" class="conv-history-empty">
              {{ $t('chatUi.noConversationRecords') }}
            </div>
            <template v-for="entry in part.entries" :key="entry.kind === 'group' ? `group-${entry.groupId}` : entry.kind === 'folder' ? `folder-${entry.folder.id}` : entry.item.id">
              <ConversationSidebarItemCard
                v-if="entry.kind === 'conversation'"
                :item="entry.item"
                variant="conversation"
                compact
                :draggable="!isSearching"
                :is-dragging="dragItem?.type === 'conversation' && dragItem.id === entry.item.id"
                :drop-class="topLevelDropClass(entry.item.id, 'conversation')"
                :renaming="renamingConversationId === entry.item.id"
                :rename-input="conversationRenameInput"
                show-delete
                show-pin
                :delete-title="$t('common.delete')"
                @click="emit('selectConversation', entry.item.id)"
                @contextmenu.prevent="openConversationMenu($event, entry.item)"
                @update:rename-input="conversationRenameInput = $event"
                @commit-rename="commitRenameConversation(entry.item.id)"
                @cancel-rename="cancelRenameConversation"
                @delete="emit('deleteConversation', entry.item.id)"
                @pin="togglePinConversation(entry.item.id)"
                @dragstart="onConversationDragStart($event, entry.item.id)"
                @dragover="onTopLevelDragOver($event, entry.item.id, 'conversation')"
                @dragleave="onDragLeave"
                @drop="onTopLevelDrop($event, entry.item.id, 'conversation')"
                @dragend="resetDragState"
              />

              <ConversationSidebarFolder
                v-else-if="entry.kind === 'folder'"
                :entry="entry"
                :is-expanded="isFolderExpanded(entry.folder, entry.visibleItems.length)"
                :is-searching="isSearching"
                :renaming-folder-id="renamingFolderId"
                :rename-input="renameInput"
                :folder-drop-class="topLevelDropClass(entry.folder.id, 'folder')"
                :folder-body-drop-class="folderBodyDropClass(entry.folder.id)"
                :drag-item="dragItem"
                :conversation-drop-class="(conversationId) => topLevelDropClass(conversationId, 'conversation')"
                :renaming-conversation-id="renamingConversationId"
                :conversation-rename-input="conversationRenameInput"
                @update:rename-input="renameInput = $event"
                @update:conversation-rename-input="conversationRenameInput = $event"
                @toggle="toggleFolderCollapsed(entry.folder.id)"
                @start-rename="startRenameFolder(entry.folder)"
                @toggle-pin="togglePinFolder(entry.folder.id)"
                @start-rename-conversation="startRenameConversation"
                @commit-rename="commitRenameFolder(entry.folder.id)"
                @commit-conversation-rename="commitRenameConversation"
                @cancel-rename="cancelRenameFolder"
                @cancel-conversation-rename="cancelRenameConversation"
                @dragstart-folder="onFolderDragStart($event, entry.folder.id)"
                @dragover-folder="onTopLevelDragOver($event, entry.folder.id, 'folder')"
                @dragleave="onDragLeave"
                @drop-folder="onTopLevelDrop($event, entry.folder.id, 'folder')"
                @dragend="resetDragState"
                @dragover-body="onFolderBodyDragOver($event, entry.folder.id)"
                @drop-body="onFolderBodyDrop(entry.folder.id)"
                @select-conversation="emit('selectConversation', $event)"
                @delete-conversation="emit('deleteConversation', $event)"
                @add-conversation="emit('newConversationInFolder', entry.folder.id)"
                @ungroup="ungroupFolder(entry.folder.id)"
                @delete-folder="deleteFolder(entry.folder.id)"
                @dragstart-conversation="onConversationDragStart($event.event, $event.conversationId, 'folder', entry.folder.id)"
                @dragover-conversation="onFolderConversationDragOver($event.event, $event.conversationId, entry.folder.id)"
                @drop-conversation="onFolderConversationDrop($event.event, $event.conversationId, entry.folder.id)"
              />

              <div v-else class="conv-group" :class="{ collapsed: entry.collapsed, 'has-active-conversation': entry.items.some(item => item.isActive) }">
                <div
                  class="conv-group-head"
                  :class="{ 'conv-group-head-project': entry.groupKind === 'project' || entry.groupKind === 'workspace', 'conv-time-head': entry.groupKind === 'time' }"
                  role="button"
                  tabindex="0"
                  :aria-expanded="!entry.collapsed"
                  @click="toggleGroupCollapsed(entry.groupId)"
                  @contextmenu="openProjectGroupMenu($event, entry)"
                  @keydown.enter.self.prevent="toggleGroupCollapsed(entry.groupId)"
                  @keydown.space.self.prevent="toggleGroupCollapsed(entry.groupId)"
                >
                  <span class="conv-group-caret" aria-hidden="true"><SidebarIcon name="chevron" :size="12" /></span>
                  <SidebarIcon
                    v-if="entry.project || entry.workspaceRoot"
                    :name="entry.workspaceRoot || entry.project?.rootPath ? 'folder' : 'cube'"
                    class="conv-group-icon"
                    :size="15"
                  />
                  <UiInput v-if="renamingProjectGroupId === entry.groupId" as-child>
                    <input
                      ref="projectGroupRenameInputs"
                      v-model="projectGroupRenameInput"
                      class="conv-group-rename-input"
                      type="text"
                      :aria-label="$t('common.rename')"
                      @keydown.enter="commitProjectGroupRename(entry.groupId, entry.label, $event)"
                      @keydown.escape.stop="!$event.isComposing && cancelProjectGroupRename()"
                      @blur="commitProjectGroupRename(entry.groupId, entry.label)"
                      @click.stop
                    >
                  </UiInput>
                  <span v-else class="conv-group-name" :title="entry.label">{{ entry.label }}</span>
                  <span class="conv-group-count">
                    <span>{{ entry.items.length }}</span>
                    <UiButton v-if="entry.project || entry.workspaceRoot"
                      type="button" variant="ghost" size="icon-xs"
                      class="conv-group-btn conv-group-code"
                      :title="$t('chatUi.browseProjectCode')"
                      :aria-label="$t('chatUi.browseProjectCode')"
                      @click.stop="browseProjectCode(entry)"
                    >
                      <SidebarIcon name="code" :size="14" />
                    </UiButton>
                  </span>
                  <UiButton v-if="entry.project && !entry.project.rootPath"
                    variant="ghost" size="icon-xs"
                    class="conv-group-btn conv-group-open"
                    type="button"
                    :data-tip="$t('chatUi.openProject')"
                    :aria-label="$t('chatUi.openProject')"
                    @click.stop="emit('openProject', entry.project.id)"
                  >
                    <SidebarIcon name="arrowUpRight" :size="11" />
                  </UiButton>
                  <UiButton
                    v-else-if="entry.workspaceRoot || entry.project?.rootPath"
                    type="button" variant="ghost" size="icon-xs"
                    class="conv-group-btn conv-workspace-edit"
                    :class="{ 'has-folders': workspaceFolders?.[entry.groupId]?.length }"
                    :title="workspaceActionTitle(entry)"
                    :aria-label="$t('chatUi.editWorkspace')"
                    @click.stop="editWorkspace(entry)"
                  >
                    <span v-if="workspaceFolders?.[entry.groupId]?.length">{{ workspaceFolders[entry.groupId].length + 1 }}</span>
                    <UiIcon name="settings" />
                  </UiButton>
                  <UiButton v-if="entry.project"
                    variant="ghost" size="icon-xs"
                    class="conv-group-btn conv-group-add-btn"
                    type="button"
                    :data-tip="$t('chatUi.newConversationInProject')"
                    :aria-label="$t('chatUi.newConversationInProject')"
                    @click.stop="emit('newConversationInProject', entry.project.id, entry.project.rootPath || null)"
                  >
                    <SidebarIcon name="plus" :size="11" />
                  </UiButton>
                  <UiButton variant="ghost" size="icon-xs"
                    v-else-if="entry.groupKind === 'workspace' && entry.workspaceRoot"
                    class="conv-group-btn conv-group-add-btn"
                    type="button"
                    :data-tip="$t('chatUi.newConversationInWorkspace')"
                    :aria-label="$t('chatUi.newConversationInWorkspace')"
                    @click.stop="emit('newConversationInWorkspace', entry.workspaceRoot, entry.label)"
                  >
                    <SidebarIcon name="plus" :size="11" />
                  </UiButton>
                </div>
                <div v-if="!entry.collapsed" class="conv-group-body">
                  <ConversationSidebarItemCard
                    v-for="groupedItem in entry.items"
                    :key="groupedItem.id"
                    :item="groupedItem"
                    variant="conversation"
                    compact
                    :renaming="renamingConversationId === groupedItem.id"
                    :rename-input="renamingConversationId === groupedItem.id ? conversationRenameInput : ''"
                    show-delete
                    show-pin
                    :delete-title="$t('common.delete')"
                    @click="emit('selectConversation', groupedItem.id)"
                    @contextmenu.prevent="openConversationMenu($event, groupedItem)"
                    @update:rename-input="conversationRenameInput = $event"
                    @commit-rename="commitRenameConversation(groupedItem.id)"
                    @cancel-rename="cancelRenameConversation"
                    @delete="emit('deleteConversation', groupedItem.id)"
                    @pin="togglePinConversation(groupedItem.id)"
                  />
                  <div v-if="entry.items.length === 0" class="conv-group-empty">{{ $t('chatUi.groupEmpty') }}</div>
                </div>
              </div>
            </template>
          </div>
        </div>
      </section>

      <div v-if="isSearching && !hasVisibleItems" class="conv-empty">{{ $t('chatUi.noMatchingConversations') }}</div>
    </div>

    <teleport to="body">
      <div
        v-if="contextMenuState"
        class="conv-ctx-overlay"
        @click="closeConversationMenu"
        @contextmenu.prevent="closeConversationMenu"
      >
        <div class="conv-ctx-menu" :style="contextMenuStyle" role="menu" @click.stop>
          <template v-if="contextMenuState.view === 'main'">
            <UiButton variant="ghost" size="row" class="conv-ctx-item" type="button" role="menuitem" @click="menuTogglePin">
              <SidebarIcon name="pin" :size="12" />
              {{ pinnedIdsRef.includes(contextMenuState.conversationId) ? $t('chatUi.unpin') : $t('chatUi.pin') }}
            </UiButton>
            <UiButton variant="ghost" size="row" class="conv-ctx-item" type="button" role="menuitem" @click="contextMenuState.view = 'projects'">
              <SidebarIcon name="folder" :size="12" />
              {{ $t('chatUi.moveToProject') }}
            </UiButton>
            <UiButton variant="ghost" size="row" class="conv-ctx-item" type="button" role="menuitem" @click="startMenuRename">
              <SidebarIcon name="pencil" :size="12" />
              {{ $t('common.rename') }}
            </UiButton>
            <div class="conv-ctx-sep" />
            <UiButton variant="destructive" size="row" class="conv-ctx-item conv-ctx-danger" type="button" role="menuitem" @click="menuDelete">
              <SidebarIcon name="close" :size="12" />
              {{ $t('common.delete') }}
            </UiButton>
          </template>
          <template v-else-if="contextMenuState.view === 'projectGroup'">
            <UiButton
              v-if="menuProjectGroup && (menuProjectGroup.project || menuProjectGroup.workspaceRoot)"
              variant="ghost" size="row" class="conv-ctx-item" type="button" role="menuitem"
              @click="browseProjectCode(menuProjectGroup)"
            >
              <SidebarIcon name="code" :size="13" />
              {{ $t('chatUi.browseProjectCode') }}
            </UiButton>
            <UiButton
              v-if="menuProjectGroup && (menuProjectGroup.workspaceRoot || menuProjectGroup.project?.rootPath)"
              variant="ghost" size="row" class="conv-ctx-item" type="button" role="menuitem"
              @click="editWorkspace(menuProjectGroup)"
            >
              <UiIcon name="settings" />
              {{ $t('chatUi.editWorkspace') }}
            </UiButton>
            <UiButton variant="ghost" size="row" class="conv-ctx-item" type="button" role="menuitem" @click="startProjectGroupRename">
              <SidebarIcon name="pencil" :size="12" />
              {{ $t('common.rename') }}
            </UiButton>
            <div class="conv-ctx-sep" />
            <UiButton variant="destructive" size="row" class="conv-ctx-item conv-ctx-danger" type="button" role="menuitem" @click="deleteProjectGroup">
              <SidebarIcon name="close" :size="12" />
              {{ $t('common.delete') }}
            </UiButton>
          </template>
          <template v-else>
            <div class="conv-ctx-label">{{ $t('chatUi.moveToProject') }}</div>
            <UiButton variant="ghost" size="row"
              v-for="project in projectItems || []"
              :key="project.id"
              class="conv-ctx-item"
              type="button"
              role="menuitem"
              @click="menuAssignProject(project.id)"
            >
              <span class="conv-ctx-avatar" aria-hidden="true">{{ projectInitial(projectGroupNames?.[`proj:${project.id}`] || project.name) }}</span>
              <span class="conv-ctx-name">{{ projectGroupNames?.[`proj:${project.id}`] || project.name }}</span>
              <span v-if="contextMenuItem()?.projectId === project.id" class="conv-ctx-check" aria-hidden="true">✓</span>
            </UiButton>
            <div class="conv-ctx-sep" />
            <UiButton variant="ghost" size="row"
              class="conv-ctx-item"
              type="button"
              role="menuitem"
              :disabled="!contextMenuItem()?.projectId"
              @click="menuAssignProject(null)"
            >
              {{ $t('chatUi.removeFromProject') }}
            </UiButton>
          </template>
        </div>
      </div>
    </teleport>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.conv-sidebar {
  --sidebar-primary:#414aeb;
  --sidebar-highlight:var(--ui-accent-ink);
  --conv-folder-surface: color-mix(in srgb, var(--ui-field) 72%, transparent);
  --conv-folder-hover: var(--ui-field-hover);
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  @apply [background:var(--app-chat-list-surface)];
  border-right: 1px solid var(--app-border);
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}

:global([data-theme="light"] .conv-sidebar) { --sidebar-highlight:#3845d9; }

.conv-toolbar {
  display:flex;
  flex:none;
  flex-direction:column;
  gap:8px;
  padding:10px 10px 0;
}
.conv-toolbar-row {
  display:flex;
  align-items:center;
  gap:4px;
  min-width:0;
  min-height:31px;
}
.conv-toolbar :deep(button), .conv-toolbar :deep(input), .conv-customize {
  -webkit-app-region:no-drag;
}
.conv-tool-btn {
  @apply size-7;
  margin-left:-3px;
  color:var(--ui-ink);
}
.conv-toolbar-title {
  margin-right:auto;
  min-width:0;
  gap:4px;
  padding:0 2px;
  color:var(--ui-ink);
  font-size:15px;
  font-weight:650;
}
.conv-new-btn[data-slot="button"] {
  height:31px;
  margin-left:2px;
  padding:0 9px;
  gap:4px;
  border:0;
  border-radius:9px;
  background:var(--sidebar-primary);
  color:white;
  font-size:13px;
  font-weight:600;
  box-shadow:none;
}
.conv-new-btn[data-slot="button"]:hover { background:color-mix(in srgb,var(--sidebar-primary) 90%,black); }
.conv-view-tabs {
  display:flex;
  margin-top:-5px;
  border-bottom:1px solid var(--ui-stroke);
}
.conv-view-tabs button[data-slot="button"] {
  position:relative;
  background:transparent;
  border:0;
  flex:1;
  padding:7px 0 10px;
  color:var(--ui-muted);
  font-size:13px;
  font-weight:550;
  cursor:pointer;
}
.conv-view-tabs button[data-slot="button"]:hover { color:var(--ui-ink); }
.conv-view-tabs button[data-slot="button"][aria-selected="true"] { background:transparent; color:var(--sidebar-highlight); font-weight:650; }
.conv-view-tabs button[aria-selected="true"]::after {
  content:""; position:absolute; bottom:-1px; left:50%; transform:translateX(-50%);
  width:31px; height:3px; border-radius:3px; background:currentColor;
}
.conv-view-back { justify-content:flex-start; }
.conv-view-back span { margin-left:auto; font-weight:600; }
:global(.conv-customize[data-slot="popover-content"]) { width:224px; max-height:var(--reka-popover-content-available-height); overflow-y:auto; padding:7px; background:var(--ui-floating); color:var(--ui-ink); }
.conv-customize h4 { padding:6px 8px; font-weight:550; color:var(--ui-muted); font-size:12px; }
.conv-customize h4:not(:first-child) { border-top:1px solid var(--ui-stroke); padding-top:10px; margin-top:5px; }
.conv-custom-view { display:flex; align-items:center; gap:4px; }
.conv-custom-view button:first-child, .common-toggle {
  flex:1; min-width:0; width:100%; height:32px; display:flex; align-items:center;
  justify-content:flex-start; gap:9px; font-size:13px; border-radius:var(--ui-radius-sm);
}
.conv-custom-view button[aria-pressed=true]:first-child { color:var(--ui-accent-ink); }
.conv-custom-view button[aria-pressed=true]:first-child :last-child { margin-left:auto; }
.common-toggle span {
  display:grid; place-items:center; width:15px; height:15px; border-radius:4px;
  border:1px solid var(--ui-check-border);
}
.common-toggle[aria-checked=true] span { background:var(--ui-primary); border-color:var(--ui-primary); color:white; }
.conv-secondary {
  -webkit-app-region:no-drag; min-height:0; flex:1; overflow-y:auto; overflow-x:hidden;
  padding:13px 10px 20px; overscroll-behavior:contain;
}
.conv-secondary .new-secondary, .conv-secondary :deep(.start-room) {
  width:100%; height:32px; display:flex; gap:6px; align-items:center; justify-content:center;
  color:var(--sidebar-highlight); background:color-mix(in srgb, var(--sidebar-primary) 11%, transparent);
  font-weight:600; font-size:13px;
}
.conv-secondary .new-secondary:hover,.conv-secondary :deep(.start-room:hover) {
  background:color-mix(in srgb,var(--sidebar-primary) 17%,transparent);
}
.conv-secondary :deep(.start-room) { width:auto; }
.secondary-heading {
  display:flex; align-items:center; justify-content:space-between;
  min-height:28px; margin:12px 1px 6px 5px; color:var(--ui-muted); font-size:12px; font-weight:600;
}
.conv-secondary .conv-history-empty { margin-top:16px; }

.conv-search-shell[data-slot='search-field'] {
  height: 34px;
  padding-inline: 9px;
}

.conv-search-shell:focus-within {
  outline: 1px solid color-mix(in srgb, var(--app-accent) 54%, transparent);
  outline-offset: -1px;
}

.conv-activity-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  margin: -3px -4px 0;
  -webkit-app-region: no-drag;
}

.conv-activity-filter {
  --state-color: var(--app-warning);
  padding: 0 5px;
  gap: 4px;
  height: 26px;
  @apply text-ui-ink;
}
.conv-activity-filter.running { --state-color: var(--app-accent-strong); }
.conv-activity-filter.unread { --state-color: var(--app-success); }
.conv-activity-filter[aria-pressed=true] {
  background: color-mix(in srgb, var(--state-color) 13%, transparent);
  color: var(--state-color);
}
.filter-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--state-color);
}
.filter-count {
  font-variant-numeric: tabular-nums;
  font-weight: 650;
  color: var(--state-color);
}

.conv-list.searching .conv-section-toggle {
  cursor: default;
}

.conv-list.searching :is(.conv-section-caret-shell, .conv-section-caret-btn, .conv-history-caret) {
  display: none;
}

.conv-list :deep(.conv-item[data-search-current]) {
  background: color-mix(in srgb, var(--app-accent-soft) 68%, var(--app-panel));
  outline: 1px solid color-mix(in srgb, var(--app-accent) 66%, transparent);
  outline-offset: -1px;
}

.conv-search-clear {
  flex-shrink: 0;
  display: inline-flex;
  width: 16px;
  @apply cursor-pointer;
}

.conv-search-clear:hover {
  @apply text-(--app-danger);
}

.conv-list {
  -webkit-app-region: no-drag;
  flex: 1 1 0;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 8px 0 12px;
  scrollbar-gutter: stable;
}

.conv-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 10px;
  padding: 4px 0 8px;
  min-width: 0;
}

.conv-section + .conv-section {
  padding-top: 8px;
  border-top: 1px solid var(--ui-stroke);
}

.conv-section-toggle {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 5px;
  @apply cursor-pointer;
  transition: background 0.18s ease, color 0.18s ease;
}

.conv-section-toggle-shell {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  @apply rounded-sm;
}

.conv-grouping-header {
  position: relative;
  z-index: 1;
  flex-wrap: wrap;
}

.conv-grouping-header .conv-section-toggle {
  flex: 1 0 auto;
  width: auto;
  max-width: 100%;
}

.conv-grouping-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-inline-start: auto;
}

.conv-section-toggle-embedded {
  flex: 1;
  min-width: 0;
  padding-right: 0;
}

.conv-folder-add-btn {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  background: transparent;
}

.conv-folder-add-btn svg {
  width: 14px;
  height: 14px;
}

.conv-folder-add-btn:hover {
  @apply text-foreground;
}

.conv-section-caret-btn {
  flex-shrink: 0;
  width: 24px;
  margin-right: 0;
  @apply cursor-pointer;
  display: inline-flex;
}

.conv-section-caret-btn .conv-section-caret {
  transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}

.conv-section-caret-btn.collapsed .conv-section-caret {
  transform: rotate(-90deg);
}

.conv-section-toggle-copy {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.conv-section-icon {
  flex-shrink: 0;
  @apply text-ui-muted;
}

.conv-section-title {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-body font-semibold text-ui-ink;
}

.conv-section-meta {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  @apply text-ui-muted text-ui-caption;
}

.conv-section-caret-shell {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[999px]; corner-shape: round;
  border: 1px solid transparent;
  background: transparent;
  @apply text-muted-foreground;
  flex-shrink: 0;
}

.conv-section-caret {
  width: 14px;
  height: 14px;
  transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}

.conv-section-toggle.collapsed .conv-section-caret {
  transform: rotate(-90deg);
}

.conv-history-caret {
  flex-shrink: 0;
  @apply text-ui-muted;
}

.conv-mode-select[data-slot='select-trigger'] {
  width: auto;
  @apply h-7 shrink-0 gap-1.5 rounded-[var(--ui-radius-sm)] px-1 py-0 text-ui-caption font-medium;
  background:transparent;
  border:0;
  box-shadow:none;
}

.conv-mode-select :deep(svg) {
  @apply size-3;
}

.conv-section-body {
  display: block;
  min-width: 0;
}

.conv-section-body.collapsed {
  display: none;
}

.conv-section-body-inner {
  box-sizing: border-box;
  min-width: 0;
  min-height: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: opacity 0.2s ease;
  width: 100%;
}

.conv-section-body-conversations {
  position: relative;
  gap: 4px;
  padding-bottom: 6px;
}

.conv-section-body-conversations::after {
  content: '';
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 0;
  height: 2px;
  @apply rounded-[999px]; corner-shape: round;
  background: transparent;
  pointer-events: none;
  transition: background 0.18s ease, opacity 0.18s ease;
  opacity: 0;
}

.conv-section-body-conversations.drop-append::after {
  opacity: 1;
  @apply [background:var(--app-accent-strong)];
}

.conv-empty {
  @apply text-center text-(--app-text-faint) text-ui-caption;
  padding: 20px 12px;
  margin: 0 8px;
  border: 1px dashed color-mix(in srgb, var(--app-border) 68%, transparent);
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-panel-muted) 42%, transparent);
}

.conv-online-btn-count {
  min-width: 14px;
  padding: 0 4px;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-accent-strong) 18%, transparent);
  @apply text-ui-caption text-center;
}

.conv-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.conv-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 26px;
  padding: 2px 7px;
  @apply rounded-[var(--ui-radius-sm)];
  border: none;
  background: transparent;
  @apply cursor-pointer text-ui-muted text-left;
  transition: background 0.16s ease;
}

.conv-group-head-project {
  min-height: 32px;
  background: var(--conv-folder-surface);
  @apply text-ui-ink;
}

.conv-group-head:hover {
  background: var(--conv-folder-hover);
}

.conv-group-head:focus-visible {
  outline: 1px solid color-mix(in srgb, var(--app-accent) 45%, transparent);
}

.conv-group-caret {
  display: inline-flex;
  flex-shrink: 0;
}

.conv-group-caret svg {
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}

.conv-group.collapsed .conv-group-caret svg {
  transform: rotate(-90deg);
}

.conv-group-icon {
  flex-shrink: 0;
  @apply text-ui-muted;
}

.has-active-conversation .conv-group-head-project {
  background: color-mix(in srgb, var(--app-accent-wash) 65%, var(--ui-field));
}

.has-active-conversation .conv-group-icon {
  @apply text-ui-accent;
}

.conv-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption font-semibold;
}

.conv-group-head-project .conv-group-name {
  @apply text-ui-body;
}

.conv-group-rename-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding-inline: 4px;
}

.conv-group-count {
  position: relative;
  flex-shrink: 0;
  min-width: 3ch;
  text-align: right;
  font-variant-numeric: tabular-nums;
  @apply text-ui-caption font-semibold text-(--app-text-faint);
}

.conv-group-head-project:is(:hover, :focus-within) .conv-group-count > span {
  opacity: 0;
}

.conv-group-head-project .conv-group-count {
  min-width: max(20px, 3ch);
  text-align: center;
}

.conv-group-count .conv-group-code {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
}

.conv-group-btn {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  background: transparent;
  opacity: 0;
  pointer-events: none;
  outline-offset: -2px;
}

.conv-group-head:hover .conv-group-btn,
.conv-group-head:focus-within .conv-group-btn,
.conv-workspace-edit.has-folders,
.conv-group-add-btn {
  opacity: 1;
  pointer-events: auto;
}

.conv-workspace-edit.has-folders {
  width: auto;
  gap: 3px;
  @apply px-1 text-ui-caption text-ui-accent;
}

.conv-group-btn:hover {
  @apply text-ui-accent;
}

.conv-group-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 3px;
  padding: 0 0 2px 8px;
  margin-left: 13px;
  border-left: 1px solid var(--app-border);
}

.conv-group.collapsed .conv-group-body {
  display: none;
}

.conv-group-empty,
.conv-history-empty {
  @apply text-ui-muted text-ui-caption;
  padding: 6px 10px;
}

/* ── Row context menu (pin / move-to-project / rename / delete) ── */
.conv-ctx-overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
}

.conv-ctx-menu {
  position: fixed;
  min-width: 168px;
  max-width: 220px;
  padding: 5px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)];
}

.conv-ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  @apply cursor-pointer;
}

.conv-ctx-item:hover:not(:disabled) {
  @apply text-foreground;
}

.conv-ctx-item:disabled {
  opacity: 0.45;
  @apply cursor-default;
}

.conv-ctx-item svg {
  flex-shrink: 0;
  @apply text-(--app-text-faint);
}

.conv-ctx-label {
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  @apply uppercase text-(--app-text-faint);
  padding: 5px 8px 3px;
}

.conv-ctx-avatar {
  flex-shrink: 0;
  width: 15px;
  height: 15px;
  @apply rounded-[var(--ui-radius-xs)];
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply text-[length:0.55rem] font-bold;
  background: color-mix(in srgb, var(--app-accent) 20%, transparent);
  @apply text-(--app-accent-strong);
}

.conv-ctx-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.conv-ctx-check {
  flex-shrink: 0;
  @apply text-(--app-accent-strong) text-ui-caption;
}

.conv-ctx-sep {
  height: 1px;
  margin: 4px 6px;
  @apply [background:var(--app-border)];
}

.conv-empty-action {
  width: 100%;
  @apply cursor-pointer;
}

.conv-agents .conv-section-body-inner {
  gap: 2px;
}

.conv-agent-first {
  @apply justify-start px-2 text-ui-caption text-ui-accent;
}

.conv-agent-more {
  @apply justify-start pl-10;
}

/* Hover and focus labels for the icon buttons. */
[data-tip] {
  position: relative;
}

[data-tip]::after {
  content: attr(data-tip);
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 45;
  @apply whitespace-nowrap;
  padding: 4px 9px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)] text-foreground text-ui-caption font-normal;
  letter-spacing: normal;
  text-transform: none;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-2px);
  transition: opacity 0.14s ease 0.18s, transform 0.14s ease 0.18s;
}

[data-tip]:hover::after,
[data-tip]:focus-visible::after {
  opacity: 1;
  transform: translateY(0);
}

@media (max-width: 880px) {
  .conv-sidebar {
    width: 100%;
  }

  .conv-section-toggle-shell {
    width: 100%;
  }

  .conv-folder-add-btn {
    width: 30px;
  }
}

.conv-grouping-header .conv-section-title { color:var(--ui-ink); font-size:13px; font-weight:620; }
.conv-time-head .conv-group-caret { order:2; margin-left:auto; }
.conv-time-head:not(:hover):not(:focus-visible) .conv-group-count,
.conv-time-head:not(:hover):not(:focus-visible) .conv-group-caret,
.conv-grouping-header:not(:hover):not(:focus-within) .conv-history-caret { opacity:0; }
.conv-time-head + .conv-group-body { border-left:0; padding-left:0; margin-left:0; gap:2px; }
.conv-time-head + .conv-group-body :deep(.conv-item), .conv-pinned :deep(.conversation-item-compact) {
  min-height:35px;
  border-radius:var(--ui-radius-control);
}
.conv-time-head + .conv-group-body :deep(.active::before) {
  left:-3px; width:3px; background:var(--sidebar-highlight);
}
.conv-time-head + .conv-group-body :deep(.conv-item.active) { background:color-mix(in srgb,var(--sidebar-primary) 9%,transparent); }
.conv-history :deep(.conv-item.active .history-icon) { color:var(--sidebar-highlight); }
/* Section headers are labels with separate actions, not one large hover card. */
.conv-section-toggle-shell:hover { background:transparent; }
.conv-section-toggle[data-slot='button']:hover, .conv-section-toggle[data-slot='button']:active { background:transparent; color:var(--ui-ink); }

</style>
