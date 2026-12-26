import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { activityFilter, type ActivityFilter } from './conversation-activity'
import { conversationGroupingProject } from '../../../../shared/conversation-metadata.js'
import { normalizeAdditionalRoots, workspacePathKey } from '../../../../shared/workspace-folders.js'
import type {
  ConversationGroupingMode,
  ConversationSidebarEntry,
  ConversationSidebarItem
} from './ConversationSidebar.types'

const GROUPING_STORAGE_KEY = 'conversation-sidebar-grouping'
const PROJECT_GROUP_NAMES_KEY = 'conversation-sidebar-project-groups'
const WORKSPACE_FOLDERS_KEY = 'conversation-sidebar-workspace-folders'

/** An empty label keeps the original name. Only null means explicitly removed. */
export type ConversationProjectGroupNames = Partial<Record<string, string | null>>
type ConversationGroupBinding = Pick<ConversationSidebarItem, 'projectId' | 'workspaceRootPath' | 'workspaceRootName'> & {
  targetProjectId?: string | null
}

export function useConversationProjectGroupNames (projects: Ref<SidebarProjectInfo[]>) {
  const projectGroupNames = ref<ConversationProjectGroupNames>({})
  // Keep the original id for labels, collapse state and removed groups. A
  // normalized key is only for comparison, never for opening the directory.
  const workspaceIds = new Map<string, string>()
  function workspaceId (path: string, key = workspacePathKey(path)): string {
    const existing = workspaceIds.get(key)
    if (existing) return existing
    const id = `ws:${path}`
    workspaceIds.set(key, id)
    return id
  }

  // Directory membership belongs to the workspace, never to a message or
  // conversation snapshot. Removing a folder takes effect on the next turn
  // even for conversations that were parked before the edit.
  const rootsByPath = ref<Record<string, string[]>>({})
  try {
    const stored = JSON.parse(window.localStorage.getItem(PROJECT_GROUP_NAMES_KEY) || '{}')
    for (const [id, name] of Object.entries(stored)) {
      if (typeof name !== 'string' && name !== null) continue
      if (id.startsWith('proj:') || (id.startsWith('ws:') && workspaceId(id.slice(3)) === id)) {
        projectGroupNames.value[id] = name
      }
    }
  } catch {
    // Start with default project names when local preferences are unavailable.
  }
  try {
    const stored = JSON.parse(window.localStorage.getItem(WORKSPACE_FOLDERS_KEY) || '{}')
    for (const [root, folders] of Object.entries(stored)) {
      const roots = normalizeAdditionalRoots(root, folders)
      if (roots.length) rootsByPath.value[root] = roots
    }
  } catch {
    // A damaged folder list must not invalidate existing names or deletions.
  }

  const registeredByPath = computed(() => new Map(projects.value.flatMap(project =>
    project.rootPath ? [[workspacePathKey(project.rootPath), project.id] as const] : []
  )))

  function groupForPath (path: string): string {
    const key = workspacePathKey(path)
    const id = registeredByPath.value.get(key)
    return id ? `proj:${id}` : workspaceId(path, key)
  }

  const workspaceFolders = computed(() => Object.fromEntries(
    Object.entries(rootsByPath.value).map(([path, roots]) => [groupForPath(path), roots])
  ))
  const storedPaths = computed(() => new Map(Object.keys(rootsByPath.value).map(path => [workspacePathKey(path), path])))

  function additionalRootsFor (rootPath: string): string[] {
    const storedPath = storedPaths.value.get(workspacePathKey(rootPath))
    return storedPath ? rootsByPath.value[storedPath] : []
  }

  function setWorkspaceFolders (rootPath: string, folders: string[]): void {
    const key = storedPaths.value.get(workspacePathKey(rootPath)) || rootPath
    const roots = normalizeAdditionalRoots(rootPath, folders)
    if (roots.length) rootsByPath.value[key] = roots
    else delete rootsByPath.value[key]
    try {
      window.localStorage.setItem(WORKSPACE_FOLDERS_KEY, JSON.stringify(rootsByPath.value))
    } catch {
      // Keep the updated layout for the current session.
    }
  }

  /** Seed older, conversation-derived groups once, including in time mode. */
  function rememberProjectGroups (items: ConversationGroupBinding[]): void {
    let changed = false
    const names = projectGroupNames.value
    for (const item of items) {
      const path = item.workspaceRootPath
      const projectId = conversationGroupingProject(item)
      const key = projectId ? `proj:${projectId}` : path && groupForPath(path)
      if (!key || names[key] !== undefined) continue
      names[key] = key.startsWith('ws:') ? item.workspaceRootName || '' : ''
      changed = true
    }
    if (changed) saveProjectGroupNames()
  }

  function setProjectGroupName (groupId: string, name: string | null): void {
    if (groupId.startsWith('ws:')) groupId = workspaceId(groupId.slice(3))
    if (name === null) {
      const root = groupId.startsWith('ws:') ? groupId.slice(3)
        : projects.value.find(project => `proj:${project.id}` === groupId)?.rootPath
      if (root) {
        setWorkspaceFolders(root, [])
        projectGroupNames.value[workspaceId(root)] = null
      }
    }
    projectGroupNames.value[groupId] = name
    saveProjectGroupNames()
  }

  function restoreProjectGroup (groupId: string): void {
    if (groupId.startsWith('ws:')) groupId = workspaceId(groupId.slice(3))
    if (projectGroupNames.value[groupId] !== null) return
    projectGroupNames.value[groupId] = ''
    saveProjectGroupNames()
  }

  function saveProjectGroupNames (): void {
    try {
      window.localStorage.setItem(PROJECT_GROUP_NAMES_KEY, JSON.stringify(projectGroupNames.value))
    } catch {
      // Keep the updated layout for the current session.
    }
  }

  // Folder projects can appear in the sidebar before their first conversation.
  watch(projects, (entries) => {
    rememberProjectGroups(entries.filter(project => project.rootPath).map(project => ({ projectId: project.id })))
  }, { immediate: true, flush: 'sync' })

  return {
    projectGroupNames, setProjectGroupName, restoreProjectGroup, rememberProjectGroups,
    workspaceFolders, additionalRootsFor, setWorkspaceFolders, groupForPath
  }
}

export interface SidebarProjectInfo {
  id: string
  name: string
  /** Registered folder projects group by directory as well as by id. */
  rootPath?: string
}

/** Group identity for conversations tied to a code directory but no Launchpad project. */
export interface SidebarWorkspaceRootInfo {
  path: string
  name: string
}

export interface ConversationGroupingLabels {
  today: string
  yesterday: string
  last7Days: string
  last30Days: string
  older: string
  ungrouped: string
  deletedProjects: string
}

const DAY_MS = 86_400_000

type TimeBucketKey = 'today' | 'yesterday' | 'last7Days' | 'last30Days' | 'older'

function startOfDay (value: Date): number {
  const copy = new Date(value)
  copy.setHours(0, 0, 0, 0)
  return copy.getTime()
}

export function conversationCreationDate (item: ConversationSidebarItem): string {
  return item.createdAt || item.updatedAt || ''
}

// Creation determines the time bucket. A new reply can move a row up inside
// that bucket or project, including when older records lack an update time.
function lastActivityTime (item: ConversationSidebarItem): number {
  const updated = Date.parse(item.updatedAt || '')
  return Number.isFinite(updated) ? updated : Date.parse(item.createdAt || '') || 0
}

export function compareNewestConversationFirst (left: ConversationSidebarItem, right: ConversationSidebarItem): number {
  return lastActivityTime(right) - lastActivityTime(left)
    || (Date.parse(right.createdAt || '') || 0) - (Date.parse(left.createdAt || '') || 0)
    || left.id.localeCompare(right.id)
}

/** Local-calendar buckets; `now` injectable so tests can pin the boundary. */
export function resolveTimeBucket (date: string, now: Date = new Date()): TimeBucketKey {
  const timestamp = Date.parse(date)
  if (Number.isNaN(timestamp)) return 'older'
  const todayStart = startOfDay(now)
  const yesterdayStart = todayStart - DAY_MS
  if (timestamp >= todayStart) return 'today'
  if (timestamp >= yesterdayStart) return 'yesterday'
  if (timestamp >= yesterdayStart - 7 * DAY_MS) return 'last7Days'
  if (timestamp >= yesterdayStart - 30 * DAY_MS) return 'last30Days'
  return 'older'
}

interface GroupingStorage {
  mode?: unknown
  collapsedGroups?: unknown
}

function loadGroupingState (): { mode: ConversationGroupingMode; collapsedGroups: Record<string, boolean> } {
  const fallback = { mode: 'time' as ConversationGroupingMode, collapsedGroups: {} as Record<string, boolean> }
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(GROUPING_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as GroupingStorage
    const collapsedGroups: Record<string, boolean> = {}
    if (parsed.collapsedGroups && typeof parsed.collapsedGroups === 'object') {
      for (const [key, value] of Object.entries(parsed.collapsedGroups)) {
        if (typeof key === 'string' && key && value === true) collapsedGroups[key] = true
      }
    }
    return {
      mode: parsed.mode === 'project' || parsed.mode === 'folders' || parsed.mode === 'time' ? parsed.mode : 'time',
      collapsedGroups
    }
  } catch {
    return fallback
  }
}

/** Initial mode for the parent shell so the collapsed flyout groups identically. */
export function loadConversationGroupingMode (): ConversationGroupingMode {
  return loadGroupingState().mode
}

export function useConversationSidebarGrouping (options: {
  conversationItems: ComputedRef<ConversationSidebarItem[]>
  searchQuery: Ref<string>
  selectedActivity?: Ref<ActivityFilter | null>
  normalizeSearchValue: (value: string) => string
  conversationListLoaded: Ref<boolean>
  /** Folder-mode entries from useConversationSidebarFolders (passthrough). */
  folderEntries: ComputedRef<ConversationSidebarEntry[]>
  pinnedIds: Ref<string[]>
  projects: Ref<SidebarProjectInfo[]>
  projectGroupNames?: Ref<ConversationProjectGroupNames>
  labels: ConversationGroupingLabels
}) {
  const {
    conversationItems,
    searchQuery,
    normalizeSearchValue,
    conversationListLoaded,
    folderEntries,
    pinnedIds,
    projects,
    projectGroupNames,
    labels
  } = options

  const initialState = loadGroupingState()
  const groupingMode = ref<ConversationGroupingMode>(initialState.mode)
  const collapsedGroups = ref<Record<string, boolean>>(initialState.collapsedGroups)
    // Prune collapse keys that no longer resolve once the catalog settles, so the
    // stored record cannot grow without bound across churned group ids.
    watch([groupingMode, conversationListLoaded], () => {
      if (!conversationListLoaded.value) return
      let changed = false
      for (const key of Object.keys(collapsedGroups.value)) {
        if (key.startsWith('time:') || key.startsWith('proj:') || key.startsWith('ws:') || key === 'ungrouped' || key === 'deleted') continue
        delete collapsedGroups.value[key]
        changed = true
      }
      if (changed) persistGroupingState()
    })

  function persistGroupingState () {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(GROUPING_STORAGE_KEY, JSON.stringify({
        mode: groupingMode.value,
        collapsedGroups: collapsedGroups.value
      }))
    } catch {
      // Ignore local persistence failures.
    }
  }

  function setGroupingMode (mode: ConversationGroupingMode): void {
    if (groupingMode.value === mode) return
    groupingMode.value = mode
    persistGroupingState()
  }

  function toggleGroupCollapsed (groupId: string): void {
    if (collapsedGroups.value[groupId]) delete collapsedGroups.value[groupId]
    else collapsedGroups.value[groupId] = true
    // Reassign so Vue's reactive record change is observed.
    collapsedGroups.value = { ...collapsedGroups.value }
    persistGroupingState()
  }

  function isGroupCollapsed (groupId: string): boolean {
    return collapsedGroups.value[groupId] === true
  }

  function matchesQuery (item: ConversationSidebarItem, query: string): boolean {
    if (!query) return true
    return normalizeSearchValue([item.title, item.subtitle, item.searchText].join(' ')).includes(query)
  }

  const bucketOrder: TimeBucketKey[] = ['today', 'yesterday', 'last7Days', 'last30Days', 'older']
  const bucketLabels: Record<TimeBucketKey, string> = {
    today: labels.today,
    yesterday: labels.yesterday,
    last7Days: labels.last7Days,
    last30Days: labels.last30Days,
    older: labels.older
  }

  /**
   * Unified chat-section entries. Time/project modes build their groups here;
   * folder mode passes the manual layout through untouched. Search flattens
   * every mode into matched rows (matches the legacy behavior).
   */
  const groupedEntries = computed<ConversationSidebarEntry[]>(() => {
    const query = normalizeSearchValue(searchQuery.value)

    const filter = options.selectedActivity?.value
    if (groupingMode.value === 'folders' && !filter) return folderEntries.value

    const pinnedSet = new Set(pinnedIds.value)
    const matched = conversationItems.value.filter(item =>
      (!filter || activityFilter(item) === filter) && matchesQuery(item, query)
    )
    if (groupingMode.value === 'project' && !query && !filter) {
      return buildConversationProjectGroups(matched, projects.value, labels, projectGroupNames?.value, pinnedSet, isGroupCollapsed)
    }
    const matchedById = new Map(matched.map(item => [item.id, item]))
    const pinnedItems = pinnedIds.value.flatMap(id => {
      const item = matchedById.get(id)
      return item ? [{ ...item, isPinned: true }] : []
    })
    const unpinned = matched.filter(item => !pinnedSet.has(item.id)).sort(compareNewestConversationFirst)

    const pinnedEntries: ConversationSidebarEntry[] = pinnedItems.map(item => ({ kind: 'conversation', item }))
    if (query || filter) return [...pinnedEntries, ...unpinned.map(item => ({ kind: 'conversation' as const, item }))]

    const entries: ConversationSidebarEntry[] = [...pinnedEntries]
    const itemsByBucket = new Map<TimeBucketKey, ConversationSidebarItem[]>()
    const now = new Date()
    for (const item of unpinned) {
      const bucket = resolveTimeBucket(conversationCreationDate(item), now)
      const items = itemsByBucket.get(bucket)
      if (items) items.push(item)
      else itemsByBucket.set(bucket, [item])
    }
    for (const bucket of bucketOrder) {
      const items = itemsByBucket.get(bucket)
      if (!items) continue
      const groupId = `time:${bucket}`
      entries.push({
        kind: 'group',
        groupId,
        groupKind: 'time',
        label: bucketLabels[bucket],
        items,
        collapsed: isGroupCollapsed(groupId)
      })
    }
    return entries
  })

  return {
    groupingMode,
    setGroupingMode,
    groupedEntries,
    toggleGroupCollapsed,
    isGroupCollapsed
  }
}

export function buildConversationProjectGroups (
  items: ConversationSidebarItem[],
  projects: SidebarProjectInfo[],
  labels: Pick<ConversationGroupingLabels, 'ungrouped' | 'deletedProjects'>,
  names: ConversationProjectGroupNames = {},
  pinnedIds: ReadonlySet<string> = new Set(),
  isCollapsed: (groupId: string) => boolean = () => false
): Extract<ConversationSidebarEntry, { kind: 'group' }>[] {
  type Group = Extract<ConversationSidebarEntry, { kind: 'group' }>
  const projectGroups: Group[] = []
  const projectMembers = new Map<string, ConversationSidebarItem[]>()
  const projectIdsByPath = new Map<string, string>()
  const workspaceGroups = new Map<string, { path: string; name: string; items: ConversationSidebarItem[] }>()
  const ungrouped: ConversationSidebarItem[] = []
  const deleted: ConversationSidebarItem[] = []

  for (const project of projects) {
    projectMembers.set(project.id, [])
    if (project.rootPath) projectIdsByPath.set(workspacePathKey(project.rootPath), project.id)
  }
  for (const [groupId, name] of Object.entries(names)) {
    if (!groupId.startsWith('ws:')) continue
    const path = groupId.slice(3)
    const key = workspacePathKey(path)
    if (!path || projectIdsByPath.has(key) || workspaceGroups.has(key)) continue
    // Include removed roots so alternate spellings also go to Ungrouped.
    workspaceGroups.set(key, { path, name: name || path.split(/[\\/]/).filter(Boolean).pop() || path, items: [] })
  }

  function orderGroup (members: ConversationSidebarItem[]): ConversationSidebarItem[] {
    return members.sort((left, right) => (
      Number(pinnedIds.has(right.id)) - Number(pinnedIds.has(left.id))
      || compareNewestConversationFirst(left, right)
    )).map(item => pinnedIds.has(item.id) ? { ...item, isPinned: true } : item)
  }

  function addProjectGroup (group: Group): void {
    const name = names[group.groupId]
    if (name === null) {
      ungrouped.push(...group.items)
      return
    }
    projectGroups.push({ ...group, label: name || group.label, items: orderGroup(group.items) })
  }

  for (const item of items) {
    const key = workspacePathKey(item.workspaceRootPath || '')
    const projectId = item.projectId || projectIdsByPath.get(key)
    if (projectId) {
      const members = projectMembers.get(projectId)
      if (members) members.push(item)
      else deleted.push(item)
    } else if (item.workspaceRootPath) {
      const path = item.workspaceRootPath
      let group = workspaceGroups.get(key)
      if (!group) {
        group = { path, name: item.workspaceRootName || path.split(/[\\/]/).filter(Boolean).pop() || path, items: [] }
        workspaceGroups.set(key, group)
      }
      group.items.push(item)
    } else {
      ungrouped.push(item)
    }
  }

  for (const project of projects) {
    const members = projectMembers.get(project.id) || []
    const groupId = `proj:${project.id}`
    if (members.length === 0 && !project.rootPath && names[groupId] == null) continue
    addProjectGroup({
      kind: 'group',
      groupId,
      groupKind: 'project',
      label: project.name,
      project,
      items: members,
      collapsed: isCollapsed(groupId)
    })
  }

  for (const group of workspaceGroups.values()) {
    const { path } = group
    const groupId = `ws:${path}`
    addProjectGroup({
      kind: 'group',
      groupId,
      groupKind: 'workspace',
      label: group.name,
      workspaceRoot: path,
      items: group.items,
      collapsed: isCollapsed(groupId)
    })
  }

  // The catalog preserves discovery order, including when a workspace becomes a registered project.
  const groupIds = Object.keys(names)
  const groupOrder = new Map<string, number>()
  groupIds.forEach((id, index) => {
    const projectId = id.startsWith('ws:') && projectIdsByPath.get(workspacePathKey(id.slice(3)))
    const key = projectId ? `proj:${projectId}` : id
    if (!groupOrder.has(key)) groupOrder.set(key, index)
  })
  const orderOf = (group: Group) => groupOrder.get(group.groupId) ?? groupIds.length
  projectGroups.sort((left, right) => orderOf(left) - orderOf(right))

  if (ungrouped.length > 0) {
    projectGroups.push({
      kind: 'group',
      groupId: 'ungrouped',
      groupKind: 'ungrouped',
      label: labels.ungrouped,
      items: orderGroup(ungrouped),
      collapsed: isCollapsed('ungrouped')
    })
  }
  if (deleted.length > 0) {
    projectGroups.push({
      kind: 'group',
      groupId: 'deleted',
      groupKind: 'deleted',
      label: labels.deletedProjects,
      items: orderGroup(deleted),
      collapsed: isCollapsed('deleted')
    })
  }
  return projectGroups
}
