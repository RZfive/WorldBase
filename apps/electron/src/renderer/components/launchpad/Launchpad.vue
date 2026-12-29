<script setup lang="ts">
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { ref, shallowRef, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ContextMenu from './ContextMenu.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import LaunchpadGrid from './LaunchpadGrid.vue'
import ApplicationCreator from './ApplicationCreator.vue'
import ApplicationFilters from './ApplicationFilters.vue'
import LightAppDetails from '../lightapps/LightAppDetails.vue'
import type { LightAppSummary } from '../../../shared/lightapps'
import { openLightApp } from '../lightapps/links'
import { readLightAppBundle, type SharedLightApp } from '../lightapps/bundle'
import { getElectronFilePath } from '../chat/panel/attachment-utils'
import {
  launchpadUrl, libraryCounts, libraryIcons, libraryMatches, lightAppEntry, loadProjectEntries, visibleGridItems,
  type AppKind, type LibraryFilter
} from './library'
import FolderBubble from './FolderBubble.vue'
import ProjectAppearanceDialog from './ProjectAppearanceDialog.vue'
import { createWebAppId, getWebAppNameFromUrl } from '../../utils/web-app'
import type {
  LaunchFolder,
  LaunchpadDragItem,
  LaunchpadDropTarget,
  LaunchpadGridItem,
  Project
} from './types'

const props = defineProps<{ startCreating?: boolean }>()
const emit = defineEmits<{
  (e: 'select', project: Project): void
  (e: 'viewSource', project: Project): void
  (e: 'optimizeInChat', project: Project): void
  (e: 'appStarted'): void
  (e: 'close'): void
}>()

const { t } = useI18n()

const projects = ref<Project[]>([])
const folders = ref<LaunchFolder[]>([])
const topLevelOrder = ref<string[]>([])
const isLoading = ref(true)
const error = ref<string | null>(null)
const isPackageActionPending = ref(false)
const isPackageDragActive = ref(false)
const packageDragDepth = ref(0)
const searchQuery = ref('')
const searchRef = ref<HTMLInputElement | null>(null)
const gridContainer = ref<HTMLElement>()
const filter = ref<LibraryFilter>('all')
const creation = ref<AppKind | undefined>(props.startCreating ? 'light' : undefined)
const importInput = ref<HTMLInputElement>()
const preview = shallowRef<SharedLightApp>()
const selectedId = ref('')
const selected = computed(() => projects.value.find(project => project.id === selectedId.value)?.lightApp)
const importedName = ref('')
const loadErrors = ref<string[]>([])
let generation = 0
let disposed = false

const openFolderId = ref<string | null>(null)

const dragItem = ref<LaunchpadDragItem | null>(null)
const dropTarget = ref<LaunchpadDropTarget | null>(null)

const ctxMenu = ref<{ visible: boolean; x: number; y: number; target: Project | LaunchFolder | null; kind: 'project' | 'folder' | 'blank' }>({
  visible: false, x: 0, y: 0, target: null, kind: 'blank'
})

const renamingId = ref<string | null>(null)
const renameInput = ref('')

const confirmDialog = ref<{ visible: boolean; message: string; onConfirm: (() => void) | null }>({
  visible: false, message: '', onConfirm: null
})

const appearanceDialog = ref<{ visible: boolean; project: Project | null }>({
  visible: false,
  project: null
})

let projectChangedCleanup: (() => void) | null = null
let launcherChangedCleanup: (() => void) | undefined

function packageFiles (transfer: DataTransfer | null) {
  return Array.from(transfer?.files ?? []).filter(file => /\.(twapp|wbapp\.json)$/i.test(file.name))
}

function hasProjectPackageDrag (transfer: DataTransfer | null): boolean {
  // Chromium protects the file list until drop.
  return Boolean(transfer?.types.includes('Files')) || packageFiles(transfer).length > 0
}

function projectKey (projectId: string): string {
  return 'project:' + projectId
}

function resetProjectPackageDragState () {
  packageDragDepth.value = 0
  isPackageDragActive.value = false
}

function handleProjectPackageDragOver (e: DragEvent): boolean {
  if (dragItem.value || !hasProjectPackageDrag(e.dataTransfer)) return false

  e.preventDefault()
  e.stopPropagation()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  isPackageDragActive.value = true
  return true
}

function handleProjectPackageDrop (e: DragEvent): boolean {
  if (dragItem.value) return false

  const files = packageFiles(e.dataTransfer)
  if (!files.length && !hasProjectPackageDrag(e.dataTransfer)) return false

  e.preventDefault()
  e.stopPropagation()
  resetProjectPackageDragState()
  if (files.length) void importFiles(files)
  else error.value = t('appLibrary.importHint')
  return true
}

function folderKey (folderId: string): string {
  return `folder:${folderId}`
}

function getFolderById (folderId: string): LaunchFolder | null {
  return folders.value.find(folder => folder.id === folderId) || null
}

function getFolderByProject (projectId: string): LaunchFolder | null {
  return folders.value.find(folder => folder.projectIds.includes(projectId)) || null
}

function sameArray (left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function dedupeOrder (order: string[]): string[] {
  const seen = new Set<string>()
  return order.filter((key) => {
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const folderedIds = computed(() => {
  const ids = new Set<string>()
  folders.value.forEach(folder => folder.projectIds.forEach(projectId => ids.add(projectId)))
  return ids
})

const orderedTopLevelItems = computed<LaunchpadGridItem[]>(() => {
  const items = new Map<string, LaunchpadGridItem>()
  const unfolderedProjects = projects.value.filter(project => !folderedIds.value.has(project.id))

  folders.value.forEach(folder => {
    items.set(folderKey(folder.id), { kind: 'folder', data: folder })
  })

  unfolderedProjects.forEach(project => {
    items.set(projectKey(project.id), { kind: 'project', data: project })
  })

  const ordered: LaunchpadGridItem[] = []
  const used = new Set<string>()

  topLevelOrder.value.forEach((key) => {
    const item = items.get(key)
    if (!item) return
    ordered.push(item)
    used.add(key)
  })

  folders.value.forEach((folder) => {
    const key = folderKey(folder.id)
    if (used.has(key)) return
    ordered.push({ kind: 'folder', data: folder })
  })

  unfolderedProjects.forEach((project) => {
    const key = projectKey(project.id)
    if (used.has(key)) return
    ordered.push({ kind: 'project', data: project })
  })

  return ordered
})

const query = computed(() => searchQuery.value.trim())
const matches = computed(() => projects.value.filter(project => libraryMatches(project, query.value, t)))
const counts = computed(() => libraryCounts(matches.value))
const gridItems = computed(() => visibleGridItems(orderedTopLevelItems.value, matches.value, filter.value, query.value))
const canReorder = computed(() => !query.value && filter.value === 'all' && !loadErrors.value.length)
const emptyLibrary = computed(() => !isLoading.value && !loadErrors.value.length && !projects.value.length && !folders.value.length)
const showCreation = computed(() => !query.value && (Boolean(creation.value) || emptyLibrary.value))
const createKind = computed<AppKind>(() => filter.value === 'fullstack' || filter.value === 'service' ? filter.value : 'light')

watch([query, filter, showCreation], () => {
  if (gridContainer.value) gridContainer.value.scrollTop = 0
  resetDragState()
  hideCtxMenu()
})

function showApps () {
  creation.value = undefined
  searchQuery.value = ''
  filter.value = 'all'
}

function showCreator (kind: AppKind) {
  searchQuery.value = ''
  creation.value = kind
}

function selectApp (project: Project) {
  if (project.lightApp) {
    if (project.lightApp.enabled !== false) openLightApp(project.lightApp.id)
  } else emit('select', project)
}

function appDetails (project: Project) {
  closeFolder()
  selectedId.value = project.id
}

const searchUrlCandidate = computed(() => {
  if (gridItems.value.length && !/^https?:\/\//i.test(query.value)) return null
  return launchpadUrl(query.value)
})

const openFolderData = computed(() => {
  if (!openFolderId.value) return null
  return getFolderById(openFolderId.value)
})

const openFolderProjects = computed(() => {
  if (!openFolderData.value) return []
  return openFolderData.value.projectIds
    .map(projectId => projects.value.find(project => project.id === projectId))
    .filter(Boolean) as Project[]
})

function persistLayout () {
  const layout = {
    folders: folders.value.map(folder => ({
      id: folder.id,
      name: folder.name,
      projectIds: [...folder.projectIds]
    })),
    topLevelOrder: [...topLevelOrder.value]
  }

  try {
    localStorage.setItem('launchpad-layout', JSON.stringify(layout))
    localStorage.setItem('launchpad-folders', JSON.stringify(layout.folders))
  } catch {
    // Ignore local persistence failures.
  }

  if (window.electronAPI?.saveLaunchpadLayout) {
    void window.electronAPI.saveLaunchpadLayout(layout).catch((err) => {
      console.error('Failed to persist launchpad layout:', err)
    })
  }
}

async function loadLayout (fromAgent = false) {
  if (window.electronAPI?.getLaunchpadLayout) {
    try {
      const layout = await window.electronAPI.getLaunchpadLayout()
      folders.value = Array.isArray(layout?.folders) ? layout.folders : []
      topLevelOrder.value = Array.isArray(layout?.topLevelOrder) ? layout.topLevelOrder : []
      if (fromAgent || folders.value.length > 0 || topLevelOrder.value.length > 0) {
        return
      }
    } catch (err) {
      console.error('Failed to load launchpad layout:', err)
    }
  }

  try {
    const rawLayout = localStorage.getItem('launchpad-layout')
    if (rawLayout) {
      const layout = JSON.parse(rawLayout) as { folders?: LaunchFolder[]; topLevelOrder?: string[] }
      folders.value = Array.isArray(layout.folders) ? layout.folders : []
      topLevelOrder.value = Array.isArray(layout.topLevelOrder) ? layout.topLevelOrder : []
      return
    }

    const rawFolders = localStorage.getItem('launchpad-folders')
    if (rawFolders) {
      folders.value = JSON.parse(rawFolders) as LaunchFolder[]
      topLevelOrder.value = []
      persistLayout()
    }
  } catch {
    folders.value = []
    topLevelOrder.value = []
  }
}

function syncLayoutWithProjects (nextProjects: Project[]) {
  const validIds = new Set(nextProjects.map(project => project.id))
  const assigned = new Set<string>()
  let changed = false

  const nextFolders = folders.value.map((folder) => {
    const nextProjectIds = folder.projectIds.filter((projectId) => {
      if (!validIds.has(projectId) || assigned.has(projectId)) {
        changed = true
        return false
      }
      assigned.add(projectId)
      return true
    })

    if (nextProjectIds.length !== folder.projectIds.length) {
      changed = true
    }

    return {
      ...folder,
      projectIds: nextProjectIds
    }
  })

  folders.value = nextFolders

  if (openFolderId.value && !folders.value.some(folder => folder.id === openFolderId.value)) {
    openFolderId.value = null
  }

  const nextFolderedIds = new Set<string>()
  folders.value.forEach(folder => folder.projectIds.forEach(projectId => nextFolderedIds.add(projectId)))

  const validTopLevelKeys = new Set<string>()
  folders.value.forEach(folder => validTopLevelKeys.add(folderKey(folder.id)))
  nextProjects.forEach((project) => {
    if (!nextFolderedIds.has(project.id)) {
      validTopLevelKeys.add(projectKey(project.id))
    }
  })

  const nextOrder = topLevelOrder.value.filter(key => validTopLevelKeys.has(key))
  const seen = new Set(nextOrder)

  folders.value.forEach((folder) => {
    const key = folderKey(folder.id)
    if (!seen.has(key)) {
      nextOrder.push(key)
      seen.add(key)
      changed = true
    }
  })

  nextProjects.forEach((project) => {
    if (nextFolderedIds.has(project.id)) return
    const key = projectKey(project.id)
    if (!seen.has(key)) {
      nextOrder.push(key)
      seen.add(key)
      changed = true
    }
  })

  const dedupedOrder = dedupeOrder(nextOrder)
  if (!sameArray(topLevelOrder.value, dedupedOrder)) {
    topLevelOrder.value = dedupedOrder
    changed = true
  }

  if (changed) persistLayout()
}

async function loadProjects () {
  const current = ++generation
  const api = window.electronAPI
  isLoading.value = true
  error.value = null
  const [light, managed, web] = await Promise.allSettled([
    api?.lightapps?.list() ?? Promise.resolve({ apps: [] }),
    loadProjectEntries(),
    api?.getWebApps?.() ?? Promise.resolve([])
  ])
  if (current !== generation) return

  const errors: string[] = []
  const entries: Project[] = []
  if (light.status === 'fulfilled') entries.push(...light.value.apps.map(lightAppEntry))
  else errors.push('lightAppUi.loadError')
  if (managed.status === 'fulfilled') entries.push(...managed.value)
  else errors.push('appLibrary.loadProjectsError')
  if (web.status === 'fulfilled') entries.push(...web.value.map(app => ({ ...app, kind: 'web' as const, lightApp: undefined })))
  else errors.push('appLibrary.loadWebError')

  projects.value = entries
  loadErrors.value = errors
  // An unavailable source must never purge saved folders or custom order.
  if (!errors.length) syncLayoutWithProjects(entries)
  if (filter.value === 'web' && web.status === 'fulfilled' && !web.value.length) filter.value = 'all'
  isLoading.value = false
}

function openTypedUrl () {
  if (!searchUrlCandidate.value) return

  const url = searchUrlCandidate.value
  emit('select', {
    id: createWebAppId(url),
    kind: 'web',
    type: 'browser',
    name: getWebAppNameFromUrl(url),
    url,
    icon: 'svg:globe',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  })
}

function handleSearchEnter (event: KeyboardEvent) {
  if (event.isComposing || !query.value) return
  event.preventDefault()
  if (searchUrlCandidate.value) return openTypedUrl()
  const first = gridItems.value[0]
  if (first?.kind === 'project') selectApp(first.data)
  else if (first) openFolderId.value = first.data.id
}

function cleanupFolderAfterMove (folderId: string): { collapsed: boolean; remainingProjectIds: string[] } {
  const folder = getFolderById(folderId)
  if (!folder || folder.projectIds.length > 1) {
    return { collapsed: false, remainingProjectIds: folder ? [...folder.projectIds] : [] }
  }

  const remainingProjectIds = [...folder.projectIds]
  const key = folderKey(folderId)
  const orderIndex = topLevelOrder.value.indexOf(key)
  folders.value = folders.value.filter(entry => entry.id !== folderId)

  const nextOrder = topLevelOrder.value.filter(entryKey => entryKey !== key)
  if (remainingProjectIds.length === 1) {
    const remainingKey = projectKey(remainingProjectIds[0])
    if (!nextOrder.includes(remainingKey)) {
      const insertIndex = orderIndex >= 0 ? Math.min(orderIndex, nextOrder.length) : nextOrder.length
      nextOrder.splice(insertIndex, 0, remainingKey)
    }
  }

  topLevelOrder.value = dedupeOrder(nextOrder)

  if (openFolderId.value === folderId) {
    openFolderId.value = null
  }

  return { collapsed: true, remainingProjectIds }
}

function detachProjectFromCurrentLocation (projectId: string) {
  const sourceFolder = getFolderByProject(projectId)
  if (sourceFolder) {
    sourceFolder.projectIds = sourceFolder.projectIds.filter(id => id !== projectId)
    cleanupFolderAfterMove(sourceFolder.id)
    return
  }

  topLevelOrder.value = topLevelOrder.value.filter(key => key !== projectKey(projectId))
}

function createFolderWith (draggedProjectId: string, targetProjectId: string) {
  const targetKey = projectKey(targetProjectId)
  const id = 'folder_' + Date.now().toString(36)
  const name = t('launchpad.newFolder')

  detachProjectFromCurrentLocation(draggedProjectId)

  const targetIndex = topLevelOrder.value.indexOf(targetKey)
  topLevelOrder.value = topLevelOrder.value.filter(key => key !== targetKey)
  folders.value.push({ id, name, projectIds: [targetProjectId, draggedProjectId] })

  const nextOrder = [...topLevelOrder.value]
  const insertIndex = targetIndex >= 0 ? Math.min(targetIndex, nextOrder.length) : nextOrder.length
  nextOrder.splice(insertIndex, 0, folderKey(id))
  topLevelOrder.value = dedupeOrder(nextOrder)

  persistLayout()
  openFolderId.value = id
  renamingId.value = id
  renameInput.value = name
}

function createEmptyFolder () {
  showApps()
  const id = 'folder_' + Date.now().toString(36)
  const name = t('launchpad.newFolder')
  folders.value.push({ id, name, projectIds: [] })
  topLevelOrder.value = dedupeOrder([...topLevelOrder.value, folderKey(id)])
  persistLayout()
  renamingId.value = id
  renameInput.value = name
}

function deleteFolder (folderId: string) {
  const folder = getFolderById(folderId)
  if (!folder) return

  const key = folderKey(folderId)
  const orderIndex = topLevelOrder.value.indexOf(key)
  folders.value = folders.value.filter(entry => entry.id !== folderId)

  const nextOrder = topLevelOrder.value.filter(entryKey => entryKey !== key)
  const projectKeys = folder.projectIds
    .map(projectId => projectKey(projectId))
    .filter(entryKey => !nextOrder.includes(entryKey))
  const insertIndex = orderIndex >= 0 ? Math.min(orderIndex, nextOrder.length) : nextOrder.length
  nextOrder.splice(insertIndex, 0, ...projectKeys)
  topLevelOrder.value = dedupeOrder(nextOrder)

  persistLayout()
  openFolderId.value = null
}

function startRenameFolder (folder: LaunchFolder) {
  renamingId.value = folder.id
  renameInput.value = folder.name
}

function commitRename (folderId: string) {
  const folder = getFolderById(folderId)
  if (folder && renamingId.value === folderId && renameInput.value.trim()) {
    folder.name = renameInput.value.trim()
    persistLayout()
  }
  renamingId.value = null
}

function moveToFolder (projectId: string, folderId: string) {
  const targetFolder = getFolderById(folderId)
  if (!targetFolder) return

  const sourceFolder = getFolderByProject(projectId)
  if (sourceFolder?.id === folderId) {
    if (targetFolder.projectIds[targetFolder.projectIds.length - 1] !== projectId) {
      targetFolder.projectIds = targetFolder.projectIds.filter(id => id !== projectId)
      targetFolder.projectIds.push(projectId)
      persistLayout()
    }
    return
  }

  if (sourceFolder) {
    sourceFolder.projectIds = sourceFolder.projectIds.filter(id => id !== projectId)
    cleanupFolderAfterMove(sourceFolder.id)
  } else {
    topLevelOrder.value = topLevelOrder.value.filter(key => key !== projectKey(projectId))
  }

  targetFolder.projectIds = targetFolder.projectIds.filter(id => id !== projectId)
  targetFolder.projectIds.push(projectId)
  persistLayout()
}

function removeFromFolder (projectId: string) {
  const sourceFolder = getFolderByProject(projectId)
  if (!sourceFolder) return

  const sourceOrderIndex = topLevelOrder.value.indexOf(folderKey(sourceFolder.id))
  const nextCount = sourceFolder.projectIds.filter(id => id !== projectId).length

  sourceFolder.projectIds = sourceFolder.projectIds.filter(id => id !== projectId)
  cleanupFolderAfterMove(sourceFolder.id)

  const nextOrder = [...topLevelOrder.value]
  const entryKey = projectKey(projectId)
  if (!nextOrder.includes(entryKey)) {
    const insertIndex = sourceOrderIndex >= 0
      ? Math.min(sourceOrderIndex + (nextCount > 0 ? 1 : 0), nextOrder.length)
      : nextOrder.length
    nextOrder.splice(insertIndex, 0, entryKey)
    topLevelOrder.value = dedupeOrder(nextOrder)
  }

  persistLayout()
}

async function startProject (project: Project) {
  if (project.kind === 'web') return
  if (!window.electronAPI) return
  try {
    await window.electronAPI.startProject(project.id)
    emit('appStarted')
    await loadProjects()
  } catch (err) {
    console.error('Failed to start project:', err)
  }
}

async function stopProject (project: Project) {
  if (project.kind === 'web') return
  if (!window.electronAPI) return
  try {
    await window.electronAPI.stopProject(project.id)
    await loadProjects()
  } catch (err) {
    console.error('Failed to stop project:', err)
  }
}

async function exportProjectPackage (project: Project) {
  if (project.kind === 'web' || !window.electronAPI?.exportProjectPackage) return

  isPackageActionPending.value = true
  error.value = null
  try {
    await window.electronAPI.exportProjectPackage(project.id)
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    isPackageActionPending.value = false
  }
}

function importSelection () {
  const input = importInput.value
  if (!input?.files?.length) return
  const files = Array.from(input.files)
  input.value = ''
  void importFiles(files)
}

async function importFiles (files: File[]) {
  if (isPackageActionPending.value || !files.length) return
  isPackageActionPending.value = true
  importedName.value = ''
  error.value = null
  try {
    if (files.length === 1 && /\.json$/i.test(files[0].name)) {
      preview.value = await readLightAppBundle(files[0]).catch(() => {
        throw new Error(t('lightAppUi.invalidPackage'))
      })
      return
    }
    if (!files.every(file => /\.twapp$/i.test(file.name))) throw new Error(t('appLibrary.oneAtATime'))
    const paths = new Set(files.map(getElectronFilePath))
    if (paths.has(null) || !window.electronAPI?.importProjectPackageFromFile) throw new Error(t('appLibrary.importHint'))
    for (const path of paths) {
      if (path) await window.electronAPI.importProjectPackageFromFile(path)
    }
    showApps()
    await loadProjects()
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    isPackageActionPending.value = false
    resetProjectPackageDragState()
  }
}

function imported (app: LightAppSummary) {
  preview.value = undefined
  importedName.value = app.name
  showApps()
}

async function openInWindow (project: Project) {
  if (project.kind === 'web') return
  if (!window.electronAPI) return
  const status = await window.electronAPI.getProjectStatus(project.id) as { status: string }
  if (status.status !== 'running') {
    await window.electronAPI.startProject(project.id)
    emit('appStarted')
    await loadProjects()
  }
  await window.electronAPI.openProjectWindow(project.id)
}

function openSourceCode (project: Project) {
  if (project.kind === 'web') return
  emit('viewSource', project)
}

async function deleteProject (project: Project) {
  if (project.kind === 'web') return
  confirmDialog.value = {
    visible: true,
    message: t('launchpad.deleteProjectConfirm', { name: project.name || project.id }),
    onConfirm: async () => {
      if (window.electronAPI?.deleteProject) {
        try {
          await window.electronAPI.deleteProject(project.id)
        } catch (err) {
          console.error('Failed to delete project:', err)
        }
      }
      removeFromFolder(project.id)
      topLevelOrder.value = topLevelOrder.value.filter(key => key !== projectKey(project.id))
      await loadProjects()
      confirmDialog.value.visible = false
    }
  }
}

async function deleteWebApp (appId: string) {
  if (!window.electronAPI?.getWebApps || !window.electronAPI?.saveWebApps) return
  try {
    const currentApps = await window.electronAPI.getWebApps()
    const nextApps = currentApps.filter(app => app.id !== appId)
    await window.electronAPI.saveWebApps(nextApps)
    removeFromFolder(appId)
    topLevelOrder.value = topLevelOrder.value.filter(key => key !== projectKey(appId))
    await loadProjects()
  } catch (err) {
    console.error('Failed to delete web app:', err)
  }
}

function openEditProject (project: Project) {
  appearanceDialog.value = {
    visible: true,
    project
  }
}

function closeEditProject () {
  appearanceDialog.value = {
    visible: false,
    project: null
  }
}

async function saveProjectAppearance (payload: { projectId: string; name: string; icon: string }) {
  if (!window.electronAPI?.updateProjectAppearance) return
  try {
    await window.electronAPI.updateProjectAppearance(payload.projectId, {
      name: payload.name,
      icon: payload.icon
    })
    await loadProjects()
  } catch (err) {
    console.error('Failed to update project appearance:', err)
  } finally {
    closeEditProject()
  }
}

function confirmDialogCancel () {
  confirmDialog.value.visible = false
  confirmDialog.value.onConfirm = null
}

function resolveTopLevelDropTarget (e: DragEvent, targetId: string, targetType: 'project' | 'folder'): LaunchpadDropTarget | null {
  if (!dragItem.value) return null
  if (dragItem.value.id === targetId && dragItem.value.type === targetType) return null

  const element = e.currentTarget as HTMLElement | null
  if (!element) return null
  const rect = element.getBoundingClientRect()
  const relativeX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5

  if (relativeX <= 0.24) {
    return { id: targetId, type: targetType, action: 'before' }
  }

  if (relativeX >= 0.76) {
    return { id: targetId, type: targetType, action: 'after' }
  }

  if (dragItem.value.type === 'project') {
    return {
      id: targetId,
      type: targetType,
      action: targetType === 'folder' ? 'into-folder' : 'merge'
    }
  }

  return {
    id: targetId,
    type: targetType,
    action: relativeX < 0.5 ? 'before' : 'after'
  }
}

function resolveFolderDropTarget (e: DragEvent, targetProjectId: string, folderId: string): LaunchpadDropTarget | null {
  if (!dragItem.value || dragItem.value.type !== 'project') return null
  if (dragItem.value.id === targetProjectId && dragItem.value.folderId === folderId) return null

  const element = e.currentTarget as HTMLElement | null
  if (!element) return null
  const rect = element.getBoundingClientRect()
  const relativeX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5

  return {
    id: targetProjectId,
    type: 'project',
    action: relativeX < 0.5 ? 'before' : 'after',
    folderId
  }
}

function reorderTopLevelItem (item: LaunchpadDragItem, targetId: string, targetType: 'project' | 'folder', position: 'before' | 'after') {
  const movingKey = item.type === 'folder' ? folderKey(item.id) : projectKey(item.id)
  const targetKey = targetType === 'folder' ? folderKey(targetId) : projectKey(targetId)
  if (movingKey === targetKey) return

  if (item.type === 'project' && item.source === 'folder' && item.folderId) {
    const sourceFolder = getFolderById(item.folderId)
    if (!sourceFolder) return
    sourceFolder.projectIds = sourceFolder.projectIds.filter(projectId => projectId !== item.id)
    cleanupFolderAfterMove(sourceFolder.id)
  }

  const nextOrder = topLevelOrder.value.filter(key => key !== movingKey)
  let targetIndex = nextOrder.indexOf(targetKey)
  if (targetIndex === -1) targetIndex = nextOrder.length
  if (position === 'after') targetIndex += 1
  nextOrder.splice(targetIndex, 0, movingKey)
  topLevelOrder.value = dedupeOrder(nextOrder)
  persistLayout()
}

function reorderProjectWithinFolder (item: LaunchpadDragItem, targetProjectId: string, folderId: string, position: 'before' | 'after') {
  if (item.type !== 'project') return

  const targetFolder = getFolderById(folderId)
  if (!targetFolder) return

  if (item.source === 'folder' && item.folderId === folderId) {
    const reorderedIds = targetFolder.projectIds.filter(projectId => projectId !== item.id)
    let targetIndex = reorderedIds.indexOf(targetProjectId)
    if (targetIndex === -1) targetIndex = reorderedIds.length
    if (position === 'after') targetIndex += 1
    reorderedIds.splice(targetIndex, 0, item.id)
    targetFolder.projectIds = reorderedIds
    persistLayout()
    return
  }

  if (item.source === 'folder' && item.folderId) {
    const sourceFolder = getFolderById(item.folderId)
    if (!sourceFolder) return
    sourceFolder.projectIds = sourceFolder.projectIds.filter(projectId => projectId !== item.id)
    cleanupFolderAfterMove(sourceFolder.id)
  } else {
    topLevelOrder.value = topLevelOrder.value.filter(key => key !== projectKey(item.id))
  }

  const nextIds = targetFolder.projectIds.filter(projectId => projectId !== item.id)
  let targetIndex = nextIds.indexOf(targetProjectId)
  if (targetIndex === -1) targetIndex = nextIds.length
  if (position === 'after') targetIndex += 1
  nextIds.splice(targetIndex, 0, item.id)
  targetFolder.projectIds = nextIds
  persistLayout()
}

function appendToTopLevel (item: LaunchpadDragItem) {
  const key = item.type === 'folder' ? folderKey(item.id) : projectKey(item.id)

  if (item.type === 'project' && item.source === 'folder' && item.folderId) {
    const sourceFolder = getFolderById(item.folderId)
    if (!sourceFolder) return
    sourceFolder.projectIds = sourceFolder.projectIds.filter(projectId => projectId !== item.id)
    cleanupFolderAfterMove(sourceFolder.id)
  }

  const nextOrder = topLevelOrder.value.filter(entryKey => entryKey !== key)
  nextOrder.push(key)
  topLevelOrder.value = dedupeOrder(nextOrder)
  persistLayout()
}

function appendProjectToFolderEnd (item: LaunchpadDragItem, folderId: string) {
  if (item.type !== 'project') return

  const targetFolder = getFolderById(folderId)
  if (!targetFolder) return

  if (item.source === 'folder' && item.folderId === folderId) {
    targetFolder.projectIds = targetFolder.projectIds.filter(projectId => projectId !== item.id)
    targetFolder.projectIds.push(item.id)
    persistLayout()
    return
  }

  if (item.source === 'folder' && item.folderId) {
    const sourceFolder = getFolderById(item.folderId)
    if (!sourceFolder) return
    sourceFolder.projectIds = sourceFolder.projectIds.filter(projectId => projectId !== item.id)
    cleanupFolderAfterMove(sourceFolder.id)
  } else {
    topLevelOrder.value = topLevelOrder.value.filter(key => key !== projectKey(item.id))
  }

  targetFolder.projectIds = targetFolder.projectIds.filter(projectId => projectId !== item.id)
  targetFolder.projectIds.push(item.id)
  persistLayout()
}

function resetDragState () {
  dragItem.value = null
  dropTarget.value = null
}

function onDragStart (e: DragEvent, itemId: string, itemType: 'project' | 'folder', source: 'top-level' | 'folder' = 'top-level', folderId: string | null = null) {
  if (!canReorder.value) return e.preventDefault()
  dragItem.value = { id: itemId, type: itemType, source, folderId }
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', itemId)
  }
}

function onGridContainerDragOver (e: DragEvent) {
  if (handleProjectPackageDragOver(e)) return

  if (!dragItem.value) return
  e.preventDefault()
  dropTarget.value = { id: '__grid__', type: 'grid', action: 'append' }
}

function onGridContainerDragEnter (e: DragEvent) {
  if (dragItem.value || !hasProjectPackageDrag(e.dataTransfer)) return
  e.preventDefault()
  e.stopPropagation()
  packageDragDepth.value += 1
  isPackageDragActive.value = true
}

function onGridContainerDragLeave (e: DragEvent) {
  if (dragItem.value || !hasProjectPackageDrag(e.dataTransfer)) return
  e.preventDefault()
  e.stopPropagation()
  packageDragDepth.value = Math.max(0, packageDragDepth.value - 1)
  if (packageDragDepth.value === 0) {
    isPackageDragActive.value = false
  }
}

function onGridContainerDrop (e: DragEvent) {
  if (handleProjectPackageDrop(e)) return

  if (!dragItem.value) return
  e.preventDefault()
  appendToTopLevel(dragItem.value)
  resetDragState()
}

function onDragOver (e: DragEvent, targetId: string, targetType: 'project' | 'folder') {
  if (handleProjectPackageDragOver(e)) return

  e.preventDefault()
  e.stopPropagation()
  dropTarget.value = resolveTopLevelDropTarget(e, targetId, targetType)
}

function onFolderProjectDragOver (e: DragEvent, targetProjectId: string, folderId: string) {
  if (handleProjectPackageDragOver(e)) return

  e.preventDefault()
  e.stopPropagation()
  dropTarget.value = resolveFolderDropTarget(e, targetProjectId, folderId)
}

function onDragLeave () {
  dropTarget.value = null
}

function onDrop (e: DragEvent, targetId: string, targetType: 'project' | 'folder') {
  if (handleProjectPackageDrop(e)) return

  if (!dragItem.value) return
  e.preventDefault()
  e.stopPropagation()

  const target = dropTarget.value && dropTarget.value.id === targetId
    ? dropTarget.value
    : resolveTopLevelDropTarget(e, targetId, targetType)

  if (!target) {
    resetDragState()
    return
  }

  switch (target.action) {
    case 'before':
    case 'after':
      reorderTopLevelItem(dragItem.value, targetId, targetType, target.action)
      break
    case 'into-folder':
      moveToFolder(dragItem.value.id, targetId)
      break
    case 'merge':
      if (dragItem.value.type === 'project' && targetType === 'project') {
        createFolderWith(dragItem.value.id, targetId)
      }
      break
  }

  resetDragState()
}

function onFolderProjectDrop (e: DragEvent, targetProjectId: string, folderId: string) {
  if (handleProjectPackageDrop(e)) return

  if (!dragItem.value) return
  e.preventDefault()
  e.stopPropagation()

  const target = dropTarget.value && dropTarget.value.id === targetProjectId
    ? dropTarget.value
    : resolveFolderDropTarget(e, targetProjectId, folderId)

  if (!target || (target.action !== 'before' && target.action !== 'after')) {
    resetDragState()
    return
  }

  reorderProjectWithinFolder(dragItem.value, targetProjectId, folderId, target.action)
  resetDragState()
}

function onFolderBodyDragOver (e: DragEvent) {
  if (handleProjectPackageDragOver(e)) return

  if (!dragItem.value || !openFolderData.value || dragItem.value.type !== 'project') return
  e.preventDefault()
  e.stopPropagation()
  dropTarget.value = {
    id: openFolderData.value.id,
    type: 'folder',
    action: 'append',
    folderId: openFolderData.value.id
  }
}

function onFolderBodyDrop (e: DragEvent) {
  if (handleProjectPackageDrop(e)) return

  if (!dragItem.value || !openFolderData.value || dragItem.value.type !== 'project') return
  e.preventDefault()
  e.stopPropagation()
  appendProjectToFolderEnd(dragItem.value, openFolderData.value.id)
  resetDragState()
}

function onDragEnd () {
  resetDragState()
}

function showCtxMenu (e: MouseEvent, target: Project | LaunchFolder | null, kind: 'project' | 'folder' | 'blank') {
  e.preventDefault()
  e.stopPropagation()
  const anchor = e.type === 'click' ? (e.currentTarget as HTMLElement).getBoundingClientRect() : null
  ctxMenu.value = { visible: true, x: anchor?.left ?? e.clientX, y: anchor?.bottom ?? e.clientY, target, kind }
}

function hideCtxMenu () {
  ctxMenu.value.visible = false
}

function closeFolder () {
  openFolderId.value = null
}

function cancelRename () {
  renamingId.value = null
}

function onFolderOverlayDragOver (e: DragEvent) {
  if (handleProjectPackageDragOver(e)) return

  if (!dragItem.value || !openFolderData.value || dragItem.value.type !== 'project') return
  if (!openFolderData.value.projectIds.includes(dragItem.value.id)) return
  e.preventDefault()
}

function onFolderOverlayDrop (e: DragEvent) {
  if (handleProjectPackageDrop(e)) return

  if (e.target !== e.currentTarget || !dragItem.value || !openFolderData.value) return
  if (dragItem.value.type !== 'project') return
  if (!openFolderData.value.projectIds.includes(dragItem.value.id)) return

  e.preventDefault()
  removeFromFolder(dragItem.value.id)
  resetDragState()
  closeFolder()
}

function onKeydown (e: KeyboardEvent) {
  if (e.key === 'Escape' && !e.isComposing) {
    if (e.defaultPrevented || selected.value || preview.value || (e.target instanceof Element && e.target.closest('.lightapp-details'))) return
    if (appearanceDialog.value.visible) {
      closeEditProject()
      return
    }
    if (confirmDialog.value.visible) {
      confirmDialogCancel()
      return
    }
    if (ctxMenu.value.visible) {
      hideCtxMenu()
      return
    }
    if (openFolderId.value) {
      closeFolder()
      return
    }
    if (query.value) {
      searchQuery.value = ''
      return
    }
    if (creation.value || filter.value !== 'all') return showApps()
    emit('close')
  }
}

function onDocClick () {
  hideCtxMenu()
}

async function initializeLaunchpad () {
  launcherChangedCleanup = window.electronAPI?.onAppPreferencesChanged?.(async section => {
    if (section !== 'launcher') return
    generation++
    await loadLayout(true)
    if (!disposed) await loadProjects()
  })
  await loadLayout()
  if (disposed) return
  window.addEventListener('worldbase:lightapps-changed', loadProjects)
  projectChangedCleanup = window.electronAPI?.onProjectChanged?.(() => { void loadProjects() }) ?? null
  await loadProjects()
  await nextTick()
  if (!showCreation.value) searchRef.value?.focus()
}

onMounted(() => {
  void initializeLaunchpad()
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  disposed = true
  generation++
  window.removeEventListener('worldbase:lightapps-changed', loadProjects)
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onKeydown)
  projectChangedCleanup?.()
  launcherChangedCleanup?.()
  resetProjectPackageDragState()
})
</script>

<template>
  <div class="lp-overlay" @click.self="emit('close')">
    <div class="lp-content">
      <!-- Search bar -->
      <div class="lp-search-bar">
        <div class="lp-toolbar">
          <h1>{{ t('appShell.launchpad') }}</h1>
          <UiInput variant="search" class="lp-search-box" as-child><input
              ref="searchRef"
              v-model="searchQuery"
              type="text"
              :placeholder="$t('launchpad.searchPlaceholder')"
              :aria-label="$t('launchpad.searchPlaceholder')"
              class="lp-search-input"
              @click.stop
              @input="creation = undefined"
              @keydown.enter="handleSearchEnter"
            />
            <template #trailing>
              <UiButton v-if="searchQuery" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="searchQuery = ''; searchRef?.focus()"><UiIcon name="x" /></UiButton>
            </template>
          </UiInput>
          <UiInput as-child>
            <input ref="importInput" hidden type="file" accept=".wbapp.json,.json,.twapp" multiple @change="importSelection" />
          </UiInput>
          <UiButton
            variant="secondary" class="lp-import-btn" type="button" :disabled="isPackageActionPending"
            :title="t('appLibrary.importHint')" @click="importInput?.click()"
          >
            <UiIcon name="arrow-down-to-line" />{{ t(isPackageActionPending ? 'launchpad.processing' : 'appLibrary.import') }}
          </UiButton>
          <UiButton v-if="!showCreation" class="lp-create" @click="showCreator(createKind)">
            <UiIcon name="sparkles" />{{ t('appLibrary.create') }}
          </UiButton>
          <UiButton v-else-if="!emptyLibrary" class="lp-back" variant="ghost" @click="showApps">
            <UiIcon name="arrow-left" />{{ t('appLibrary.back') }}
          </UiButton>
        </div>
        <div v-if="!showCreation && (projects.length || folders.length)" class="lp-filter-bar">
          <ApplicationFilters
            v-model="filter" :counts="counts" :show-web="projects.some(app => app.kind === 'web')"
          />
          <UiButton variant="ghost" size="sm" class="show-templates" @click="showCreator('light')">
            <UiIcon name="layers" />{{ t('lightAppUi.templates') }}
          </UiButton>
        </div>
      </div>

      <UiButton variant="ghost" size="sm"
        v-if="searchUrlCandidate"
        class="lp-search-action"
        type="button"
        @click="openTypedUrl"
      >
        <span class="lp-search-action-icon"><UiIcon name="globe" /></span>
        <span class="lp-search-action-copy">{{ $t('launchpad.openWebUrl', { url: searchUrlCandidate }) }}</span>
      </UiButton>

      <!-- Grid -->
      <div
        ref="gridContainer" class="lp-grid-container"
        @contextmenu="showCtxMenu($event, null, 'blank')"
        @dragenter="onGridContainerDragEnter"
        @dragover="onGridContainerDragOver"
        @dragleave="onGridContainerDragLeave"
        @drop="onGridContainerDrop"
      >
        <div v-if="isPackageDragActive" class="lp-import-drop-overlay">
          <div class="lp-import-drop-card">
            {{ isPackageActionPending ? $t('launchpad.installingApp') : $t('appLibrary.drop') }}
          </div>
        </div>

        <div v-if="importedName" role="status" class="lp-note">
          <UiIcon name="success" /><span class="truncate">{{ t('lightAppUi.imported', { name: importedName }) }}</span>
          <UiButton size="icon-xs" variant="ghost" :aria-label="t('common.close')" @click="importedName = ''"><UiIcon name="x" /></UiButton>
        </div>
        <div v-if="error || loadErrors.length" class="lp-error lp-note" role="alert">
          <UiIcon name="error" />{{ error || loadErrors.map(key => t(key)).join(' · ') }}
          <UiButton v-if="loadErrors.length" variant="secondary" size="xs" @click="loadProjects">{{ t('common.retry') }}</UiButton>
          <UiButton v-else size="icon-xs" variant="ghost" :aria-label="t('common.close')" @click="error = null"><UiIcon name="x" /></UiButton>
        </div>
        <div v-if="isLoading && !projects.length" class="lp-status" role="status">
          <span class="lp-spinner"><UiIcon name="hourglass" /></span>{{ t('common.loading') }}
        </div>
        <ApplicationCreator v-else-if="showCreation" :initial-kind="creation || 'light'" />
        <div v-else-if="!gridItems.length && !searchUrlCandidate && !loadErrors.length" class="lp-empty">
          <UiIcon :name="query || filter === 'all' ? 'search' : libraryIcons[filter]" />
          <strong role="status">{{ query ? t('lightAppUi.noResults') : t('appLibrary.noKind', { kind: t('appLibrary.kind.' + filter) }) }}</strong>
          <template v-if="!query && filter !== 'web' && filter !== 'all'">
            <span>{{ t('appLibrary.intro.' + filter) }} · {{ t('appLibrary.tech.' + filter) }}</span>
            <UiButton size="sm" @click="showCreator(createKind)">
              <UiIcon name="sparkles" />{{ t('appLibrary.createKind', { kind: t('appLibrary.kind.' + filter) }) }}
            </UiButton>
          </template>
          <UiButton v-else variant="secondary" size="sm" @click="showApps">{{ t('appLibrary.clear') }}</UiButton>
        </div>
        <LaunchpadGrid
          v-else-if="gridItems.length" :can-reorder="canReorder"
          :grid-items="gridItems"
          :projects="projects"
          :drop-target="dropTarget"
          :renaming-id="openFolderData ? null : renamingId"
          :rename-input="renameInput"
          @dragstart="onDragStart($event.event, $event.itemId, $event.itemType)"
          @dragover="onDragOver($event.event, $event.targetId, $event.targetType)"
          @dragleave="onDragLeave"
          @drop="onDrop($event.event, $event.targetId, $event.targetType)"
          @dragend="onDragEnd"
          @open-folder="openFolderId = $event.id"
          @select-project="selectApp"
          @show-menu="showCtxMenu($event.event, $event.target, $event.kind)"
          @update:rename-input="renameInput = $event"
          @commit-rename="commitRename"
          @cancel-rename="cancelRename"
        />
        <ApplicationCreator
          v-if="query && !searchUrlCandidate && (filter === 'all' || filter === 'light')"
          initial-kind="light" :query="query"
        />
      </div>

    </div>

    <LightAppDetails v-if="preview" :app="preview" importing @close="preview = undefined" @imported="imported" />
    <LightAppDetails v-else-if="selected" :app="selected" @close="selectedId = ''" @deleted="selectedId = ''; importedName = ''" />
    <FolderBubble
      :open-folder-data="openFolderData"
      :open-folder-projects="openFolderProjects"
      :can-reorder="canReorder"
      :drop-target="dropTarget"
      :renaming-id="renamingId"
      :rename-input="renameInput"
      @close="closeFolder"
      @dragover-overlay="onFolderOverlayDragOver"
      @drop-overlay="onFolderOverlayDrop"
      @dragstart="onDragStart($event.event, $event.itemId, $event.itemType, $event.source, $event.folderId)"
      @dragover-project="onFolderProjectDragOver($event.event, $event.targetProjectId, $event.folderId)"
      @drop-project="onFolderProjectDrop($event.event, $event.targetProjectId, $event.folderId)"
      @dragover-body="onFolderBodyDragOver"
      @drop-body="onFolderBodyDrop"
      @dragend="onDragEnd"
      @select-project="selectApp"
      @show-menu="showCtxMenu($event.event, $event.target, $event.kind)"
      @update:rename-input="renameInput = $event"
      @commit-rename="commitRename"
      @cancel-rename="cancelRename"
      @start-rename="startRenameFolder"
    />

    <!-- Context Menu -->
    <ContextMenu
      :visible="ctxMenu.visible"
      :x="ctxMenu.x"
      :y="ctxMenu.y"
      :target="ctxMenu.target"
      :kind="ctxMenu.kind"
      :folders="folders"
      :foldered-ids="folderedIds"
      @hide="hideCtxMenu"
      @edit-project="openEditProject($event)"
      @open-project="selectApp"
      @details="appDetails"
      @view-source="openSourceCode($event)"
      @export-project="exportProjectPackage($event)"
      @open-in-window="openInWindow($event)"
      @start-project="startProject($event)"
      @stop-project="stopProject($event)"
      @optimize-in-chat="emit('optimizeInChat', $event)"
      @delete-web-app="deleteWebApp($event)"
      @move-to-folder="(projectId, folderId) => moveToFolder(projectId, folderId)"
      @remove-from-folder="removeFromFolder($event)"
      @delete-project="deleteProject($event)"
      @rename-folder="startRenameFolder($event)"
      @delete-folder="deleteFolder($event)"
      @create-folder="createEmptyFolder"
      @import-package="importInput?.click()"
      @refresh="loadProjects"
    />

    <ProjectAppearanceDialog
      :visible="appearanceDialog.visible"
      :project="appearanceDialog.project"
      @save="saveProjectAppearance"
      @cancel="closeEditProject"
    />

    <!-- Confirm dialog -->
    <ConfirmDialog
      :visible="confirmDialog.visible"
      :message="confirmDialog.message"
      @confirm="confirmDialog.onConfirm?.()"
      @cancel="confirmDialogCancel"
    />
  </div>
</template>

<style>
@reference '../../../tailwind.css';

.lp-overlay {
  --lp-accent: var(--app-accent);
  --lp-accent-soft: var(--app-accent-soft);
  --lp-accent-strong: var(--app-accent-glow);
  --lp-folder-soft: rgba(245, 158, 11, 0.18);
  --lp-folder-border: rgba(245, 158, 11, 0.26);
  position: absolute;
  inset: 0;
  /* Match the main content frame so the overlay cannot paint over the shell
     at the rounded top-left corner. */
  border-top-left-radius: var(--app-frame-corner-radius, 16px);
  z-index: 20;
  @apply text-foreground;
  /* Solid base layer instead of a full-screen 40px backdrop-filter: the
     overlay already covers the window, so blurring what is underneath
     bought nothing visible while re-running a screen-sized blur on every
     frame the shell repainted (streaming text, dock hover, etc.). */
  background:
    radial-gradient(circle at 18% 18%, var(--lp-accent-soft), transparent 24%),
    radial-gradient(circle at 82% 12%, rgba(245, 158, 11, 0.1), transparent 20%),
    linear-gradient(180deg, var(--app-main-surface), var(--app-shell-bg)),
    var(--app-main-surface);
  display: flex;
  flex-direction: column;
  animation: lp-fade-in 0.25s ease;
  overflow: hidden;
}

@keyframes lp-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.lp-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: clamp(16px, 3vw, 40px) clamp(10px, 3vw, 40px) 16px;
  container: launcher / inline-size;
  box-sizing: border-box;
  overflow: hidden;
}

/* ============ Search ============ */
.lp-search-action {
  flex-shrink: 0;
  width: min(520px, calc(100% - 32px));
  display: flex;
  margin-bottom: 16px;
  @apply cursor-pointer;
}

.lp-search-action-icon {
  @apply text-[length:1rem];
  line-height: 1;
}

.lp-search-action-copy {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.lp-search-bar {
  width: min(100%, 1080px);
  padding: 0 8px;
  flex-shrink: 0;
  margin-bottom: 20px;
}

.lp-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
}

.lp-toolbar h1 { @apply m-0 mr-auto shrink-0 text-2xl font-semibold text-ui-ink; }
.lp-toolbar .lp-search-box { width: min(360px, 40%); }
.lp-filter-bar { @apply mt-6 flex flex-wrap items-center justify-between gap-2 pb-3; border-bottom: 1px solid var(--ui-stroke); }
.lp-filter-bar .show-templates { @apply ml-auto; }
.lp-status, .lp-note { @apply mb-3 flex items-center gap-2 text-ui-body text-ui-muted; }
.lp-error { @apply text-(--app-danger); }
.lp-empty { @apply flex flex-col items-center gap-3 py-16 text-center text-ui-body text-ui-muted; }
.lp-empty:has(+ .app-creator) { display: none; }
.lp-empty > svg { @apply mb-1 text-3xl; }
.lp-empty strong { @apply text-ui-section font-semibold text-ui-ink; }
@container launcher (max-width: 640px) {
  .lp-toolbar { @apply flex-wrap gap-2; }
  .lp-toolbar h1 { @apply text-xl; }
  .lp-toolbar .lp-search-box { @apply order-last mt-2 w-full; }
  .lp-filter-bar { @apply mt-3; }
}
.lp-spinner { animation: spin 1s linear infinite; display: inline-block; }
@keyframes spin { to { transform: rotate(360deg); } }

/* ============ Grid container ============ */
.lp-grid-container {
  position: relative;
  flex: 1;
  width: 100%;
  max-width: 1080px;
  padding: 0 8px 8px;
  overflow-y: auto;
  overflow-x: hidden;
}
.lp-grid-container::-webkit-scrollbar { width: 4px; }
.lp-grid-container::-webkit-scrollbar-thumb { @apply [background:var(--app-scrollbar)] rounded-[var(--ui-radius-xs)]; }

.lp-import-drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: color-mix(in srgb, var(--app-shell-bg) 46%, transparent);
  backdrop-filter: none;
  pointer-events: none;
}

.lp-import-drop-card {
  padding: 18px 22px;
  @apply rounded-[var(--ui-radius-dialog)];
  border: 1px dashed var(--lp-accent-strong);
  background: var(--ui-surface);
  @apply text-(--app-text-strong) text-ui-body font-semibold;
}

</style>
