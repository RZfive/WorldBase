<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { Check, CheckSquare, Download, ExternalLink, FolderPlus, Globe2, ImagePlus, Images, Plus, RefreshCw, SearchX, Sparkles, Upload, X } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import type { ImageLibraryItem, StudioMediaAsset } from '../contracts/image-studio-types'
import { platformLabel } from '../material-collection'
import { materialSourceUrl } from '../contracts/material-collection'
import { useCanvasHost } from '../host-ui'
import StudioPortal from './StudioPortal.vue'
import { buildMediaLibraryIndex, type AssetBrowserPosition, type MediaLibraryFilter, type MediaLibraryFolderCard } from '../media-library'
import ImagePreview from './ImagePreview.vue'

const props = defineProps<{
  entries: ImageLibraryItem[]
  loading: boolean
  /** Persisted folder names (includes empty folders). */
  folderNames?: string[]
  media?: StudioMediaAsset[]
  picker: boolean
  referencePicker?: boolean
  initialPosition?: AssetBrowserPosition
  canCollect?: boolean
  revealCollection?: number
  collectionStatus?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'refresh'): void
  (e: 'rememberPosition', position: AssetBrowserPosition): void
  (e: 'delete', ids: string[]): void
  (e: 'download', ids: string[]): void
  (e: 'regenerate', entry: ImageLibraryItem): void
  (e: 'load', entry: ImageLibraryItem): void
  (e: 'useAsInput', entry: ImageLibraryItem): void
  (e: 'addToCanvas', entry: ImageLibraryItem): void
  (e: 'collect', button: HTMLElement): void
  (e: 'importMedia'): void
  (e: 'sendImages', images: ImageLibraryItem[]): void
  (e: 'quick', kind: StudioMediaAsset['kind']): void
  (e: 'quickReference', image: ImageLibraryItem | StudioMediaAsset): void
  (e: 'useMedia', asset: StudioMediaAsset): void
  (e: 'previewMedia', asset: StudioMediaAsset): void
  (e: 'removeMedia', asset: StudioMediaAsset): void
  (e: 'saveToFile', entry: ImageLibraryItem): void
  (e: 'updateFolder', ids: string[], folder: string | undefined): void
  (e: 'updateTags', id: string, tags: string[]): void
  (e: 'createFolder', name: string): void
  (e: 'exportFolder', name: string): void
  (e: 'renameFolder', oldName: string, newName: string): void
  (e: 'deleteFolder', name: string): void
}>()

const { t, locale } = useI18n()
const addAssetLabel = computed(() => !props.picker ? label('加入项目', 'Add to project') : props.referencePicker
  ? (locale.value.startsWith('zh') ? '添加为参考图' : 'Add as reference')
  : t('studioUi.addToCanvas'))
const {
  ui: { UiIcon, UiIconText, UiFloatingSurface, UiDialogFrame, UiDialogSurface, UiButton, UiInput },
  services
} = useCanvasHost()

/** Current folder being browsed; null = root (folders + unfiled assets). */
const initialPosition = !props.picker ? props.initialPosition : undefined
const currentFolder = ref<string | null>(initialPosition?.folder ?? null)
const searchQuery = ref(initialPosition?.query ?? '')
const removingMediaId = ref<string | null>(null)
const mediaKind = ref<MediaLibraryFilter>(initialPosition?.kind ?? 'all')
const label = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en

/** Image selection (ids). Cleared when navigating. */
const selectedIds = ref<Set<string>>(new Set())
/** Cut clipboard — paste moves these into the current folder. */
const clipboard = ref<string[]>([])

/** Drag state: ids being dragged, and the folder key currently hovered as drop target. */
const draggingIds = ref<string[]>([])
const dragOverKey = ref<string | null>(null) // folder name, '' for root/unfiled

/** Right-click context menu. */
type MenuKind = 'image' | 'folder' | 'blank'
const contextMenu = ref<{ kind: MenuKind; x: number; y: number; folderName?: string } | null>(null)

const lightbox = ref<ImageLibraryItem | null>(null)
const mediaPreview = ref<StudioMediaAsset | null>(null)
const mediaPreviewPlayer = ref<HTMLMediaElement | null>(null)
const mediaPreviewDetails = ref('')
const mediaPreviewError = ref(false)
/** Whether the lightbox image is shown in the fullscreen maximize overlay. */
const maximize = ref(false)
/** Source/input images (edit mode) for the open lightbox, fetched on demand. */
const lightboxSources = ref<string[]>([])
const editingTags = ref(false)
const tagInput = ref('')

const selectedCount = computed(() => selectedIds.value.size)
const canSelectImages = computed(() => props.picker || !props.referencePicker)

const collectionOnly = ref(false)
const collected = computed(() => (props.media ?? []).filter(asset => asset.webSource))
function sourceName (asset: StudioMediaAsset) {
  const source = asset.webSource
  if (!source) return ''
  const platform = source.platform === 'web' ? label('网络', 'Web') : platformLabel(source.platform, locale.value.startsWith('zh'))
  if (source.rendition === 'platform') return platform + label(' · 平台下载', ' · Site download')
  if (source.rendition === 'linked') return platform + label(' · 授权链接', ' · Provided link')
  if (source.rendition === 'local') return platform + label(' · 本地原件', ' · Local file')
  return platform + (source.rendition === 'sample' ? label(' · 试听版', ' · Sample') : source.rendition === 'cover' ? label(' · 封面', ' · Cover') : '')
}
const libraryIndex = computed(() => collectionOnly.value
  ? buildMediaLibraryIndex([], collected.value, [], 'all')
  : buildMediaLibraryIndex(props.entries, props.media ?? [], props.folderNames ?? [], mediaKind.value))

function showCollected () {
  goRoot()
  closeContextMenu()
  mediaKind.value = 'all'
  collectionOnly.value = true
}
watch(() => props.revealCollection, () => showCollected())
watch(() => collected.value.length, count => { if (!count) collectionOnly.value = false })
const allFolderNames = computed(() => libraryIndex.value.allFolderNames)

function matchesQuery (entry: ImageLibraryItem, q: string): boolean {
  if (entry.prompt.toLowerCase().includes(q)) return true
  if (entry.negativePrompt?.toLowerCase().includes(q)) return true
  if (entry.tags?.some(t => t.toLowerCase().includes(q))) return true
  if (entry.folder?.toLowerCase().includes(q)) return true
  return false
}

const query = computed(() => searchQuery.value.trim().toLowerCase())
const isSearching = computed(() => Boolean(query.value))

/** Images shown in the current view. */
const visibleEntries = computed(() => {
  const { matchingEntries, entriesByFolder } = libraryIndex.value
  if (isSearching.value) return matchingEntries.filter(entry => matchesQuery(entry, query.value))
  return entriesByFolder.get(currentFolder.value) ?? []
})

const visibleMedia = computed(() => {
  const { matchingMedia, mediaByFolder } = libraryIndex.value
  if (isSearching.value) {
    return matchingMedia.filter(asset =>
      [asset.title, asset.folder, asset.webSource?.author, asset.webSource?.license, sourceName(asset)]
        .some(field => field?.toLowerCase().includes(query.value)))
  }
  return mediaByFolder.get(currentFolder.value) ?? []
})

/** Folder grid is only shown at the root and when not searching. */
const showFolders = computed(() => currentFolder.value === null && !isSearching.value)

const counts = computed(() => {
  const count = { image: props.entries.length, video: 0, audio: 0, all: props.entries.length }
  for (const asset of props.media ?? []) {
    count[asset.kind]++
    count.all++
  }
  return count
})

const visibleAssetCount = computed(() => visibleEntries.value.length + visibleMedia.value.length)

/* ---- Navigation ---- */

function openFolder (name: string) {
  currentFolder.value = name
  selectedIds.value = new Set()
  closeContextMenu()
  resetScroll()
}

function goRoot () {
  searchQuery.value = ''
  currentFolder.value = null
  selectedIds.value = new Set()
  resetScroll()
}

function setMediaKind (kind: MediaLibraryFilter) {
  if (mediaKind.value === kind && !collectionOnly.value) return
  collectionOnly.value = false
  mediaKind.value = kind
  if (currentFolder.value !== null && !isSearching.value && visibleAssetCount.value === 0) currentFolder.value = null
  clearSelection()
  closeContextMenu()
  resetScroll()
}

/* ---- Selection ---- */

function selectOnly (id: string) {
  selectedIds.value = new Set([id])
}

function toggleSelection (id: string) {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

function onImageClick (entry: ImageLibraryItem, event: MouseEvent) {
  if (suppressClick) return // a marquee just ended; ignore its trailing click
  if (canSelectImages.value && (event.metaKey || event.ctrlKey)) {
    toggleSelection(entry.id)
  } else {
    activateImage(entry)
  }
}

function activateImage (entry: ImageLibraryItem) {
  if (props.referencePicker) emit('load', entry)
  else openLightbox(entry)
}

function activateMedia (asset: StudioMediaAsset) {
  if (props.referencePicker) {
    emit('previewMedia', asset)
    return
  }
  closeContextMenu()
  mediaPreviewDetails.value = ''
  mediaPreviewError.value = false
  mediaPreview.value = asset
}

function setMediaPreviewDetails (event: Event) {
  const player = event.currentTarget as HTMLMediaElement
  const resolution = player instanceof HTMLVideoElement && player.videoWidth && player.videoHeight
    ? `${player.videoWidth} × ${player.videoHeight}`
    : ''
  const duration = Number.isFinite(player.duration) ? `${player.duration.toFixed(1)} ${label('秒', 's')}` : ''
  mediaPreviewDetails.value = [resolution, duration].filter(Boolean).join(' · ')
}

function removePreview (asset: StudioMediaAsset) {
  if (!window.confirm(label(`从素材库删除「${asset.title}」？`, `Remove “${asset.title}” from the library?`))) return
  closeMediaPreview()
  emit('removeMedia', asset)
}

function closeMediaPreview () {
  mediaPreviewPlayer.value?.pause()
  mediaPreview.value = null
}

/** The always-visible corner checkbox toggles selection without opening the preview. */
function onCheckClick (entry: ImageLibraryItem) {
  toggleSelection(entry.id)
}

function clearSelection () {
  selectedIds.value = new Set()
}

/** Click on empty grid space (viewport or sizer background) clears the selection. */
function onViewportClick (event: MouseEvent) {
  if (suppressClick) return
  if (isGridBackground(event.target)) {
    clearSelection()
    closeContextMenu()
  }
}

function onViewportContextMenu (event: MouseEvent) {
  if (!props.picker || !isGridBackground(event.target)) return // cards handle their own menus
  event.preventDefault()
  openBlankMenu(event)
}

/* ---- Select all (button + ⌘/Ctrl-A) ---- */

/** True when every image in the current view is already selected. */
const allVisibleSelected = computed(() =>
  visibleEntries.value.length > 0 && visibleEntries.value.every(e => selectedIds.value.has(e.id))
)

function selectAllVisible () {
  selectedIds.value = new Set(visibleEntries.value.map(e => e.id))
}

function toggleSelectAll () {
  if (allVisibleSelected.value) clearSelection()
  else selectAllVisible()
}

/* ---- Virtualized grid ---- */

/** Layout constants — must match the card sizing in CSS. */
const GAP = props.picker ? 12 : 16
const MIN_COL_W = 190
const PICKER_MIN_COL_W = 96
const OVERSCAN_ROWS = 2

const viewportRef = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportWidth = ref(0)
const viewportHeight = ref(0)
let resizeObserver: ResizeObserver | null = null

function clamp (value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value))
}

/** A single grid cell: the new-folder editor, a folder card, or an image card. */
interface GridCell {
  kind: 'new-folder' | 'folder' | 'image' | 'media'
  key: string
  folder?: MediaLibraryFolderCard
  entry?: ImageLibraryItem
  media?: StudioMediaAsset
}

/** Folders (root view only) followed by the current view's images, as one flat list. */
const gridCells = computed<GridCell[]>(() => {
  const cells: GridCell[] = []
  if (showFolders.value) {
    if (editingFolder.value && editingFolder.value.original === null) {
      cells.push({ kind: 'new-folder', key: '__new_folder__' })
    }
    for (const folder of libraryIndex.value.folderCards) {
      cells.push({ kind: 'folder', key: `folder-${folder.name}`, folder })
    }
  }
  for (const entry of visibleEntries.value) {
    cells.push({ kind: 'image', key: entry.id, entry })
  }
  for (const media of visibleMedia.value) {
    cells.push({ kind: 'media', key: `media-${media.origin}-${media.id}`, media })
  }
  return cells
})

const cols = computed(() => {
  const w = viewportWidth.value
  if (w <= 0) return 1
  const min = props.picker ? PICKER_MIN_COL_W : MIN_COL_W
  return Math.max(1, Math.floor((w + GAP) / (min + GAP)))
})
/** Thumbnails remain square in the compact picker. */
const colW = computed(() => {
  const w = viewportWidth.value
  if (w <= 0) return MIN_COL_W
  return Math.max(1, (w - (cols.value - 1) * GAP) / cols.value)
})
const cellHeight = computed(() => props.picker ? colW.value : Math.round(colW.value * 0.66) + 42)
const pitch = computed(() => cellHeight.value + GAP)
const columnPitch = computed(() => colW.value + GAP)
const totalRows = computed(() => Math.ceil(gridCells.value.length / cols.value))
const totalHeight = computed(() => Math.max(0, totalRows.value * pitch.value - GAP))

const startRow = computed(() => Math.max(0, Math.floor(scrollTop.value / pitch.value) - OVERSCAN_ROWS))
const endRow = computed(() => {
  const rowsInView = Math.ceil(viewportHeight.value / pitch.value) + OVERSCAN_ROWS * 2 + 1
  return Math.min(totalRows.value, startRow.value + rowsInView)
})

interface PositionedCell { cell: GridCell; top: number; left: number }

/** Only the cells inside the window [startRow, endRow), each with its absolute offset. */
const visibleCells = computed<PositionedCell[]>(() => {
  const c = cols.value
  const p = pitch.value
  const cells = gridCells.value
  const out: PositionedCell[] = []
  const from = startRow.value * c
  const to = Math.min(cells.length, endRow.value * c)
  for (let i = from; i < to; i++) {
    out.push({ cell: cells[i], top: Math.floor(i / c) * p, left: (i % c) * columnPitch.value })
  }
  return out
})

function cellStyle (pc: PositionedCell): Record<string, string> {
  const side = `${colW.value}px`
  return { top: `${pc.top}px`, left: `${pc.left}px`, width: side, height: `${cellHeight.value}px` }
}

function onScroll (event: Event) {
  scrollTop.value = (event.target as HTMLElement).scrollTop
}

function measureViewport () {
  const el = viewportRef.value
  if (!el) return
  viewportWidth.value = el.clientWidth
  viewportHeight.value = el.clientHeight
}

function resetScroll () {
  scrollTop.value = 0
  if (viewportRef.value) viewportRef.value.scrollTop = 0
}

/* ---- Marquee (box) selection ---- */

const marquee = reactive({ active: false, x0: 0, y0: 0, x1: 0, y1: 0 })
let marqueePending = false
let marqueeStartClientX = 0
let marqueeStartClientY = 0
let marqueePointerX = 0
let marqueePointerY = 0
let marqueeBase = new Set<string>()
let marqueeRaf = 0
/** Set briefly when a marquee ends so the trailing click doesn't open/clear. */
let suppressClick = false

/** Rectangle in content (scrolled) coordinates. */
const marqueeRect = computed(() => ({
  left: Math.min(marquee.x0, marquee.x1),
  top: Math.min(marquee.y0, marquee.y1),
  width: Math.abs(marquee.x1 - marquee.x0),
  height: Math.abs(marquee.y1 - marquee.y0)
}))

/** True only for the scroll container itself or the sizer backdrop (not a card). */
function isGridBackground (target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el === viewportRef.value || el.classList.contains('lib-grid-sizer')
}

function onGridMouseDown (event: MouseEvent) {
  if (!canSelectImages.value || event.button !== 0 || !isGridBackground(event.target)) return
  const el = viewportRef.value
  if (!el) return
  event.preventDefault() // suppress native text/selection drag
  const rect = el.getBoundingClientRect()
  const x = clamp(event.clientX - rect.left, 0, el.clientWidth)
  const y = clamp(event.clientY - rect.top + el.scrollTop, 0, totalHeight.value)
  marquee.x0 = marquee.x1 = x
  marquee.y0 = marquee.y1 = y
  marquee.active = false
  marqueePending = true
  marqueeStartClientX = event.clientX
  marqueeStartClientY = event.clientY
  marqueePointerX = event.clientX
  marqueePointerY = event.clientY
  // Shift / ⌘ / Ctrl add to the existing selection; a plain drag replaces it.
  marqueeBase = (event.shiftKey || event.metaKey || event.ctrlKey) ? new Set(selectedIds.value) : new Set()
  window.addEventListener('mousemove', onMarqueeMouseMove)
  window.addEventListener('mouseup', onMarqueeMouseUp)
  marqueeRaf = requestAnimationFrame(marqueeTick)
}

function onMarqueeMouseMove (event: MouseEvent) {
  marqueePointerX = event.clientX
  marqueePointerY = event.clientY
  if (marqueePending && !marquee.active &&
    (Math.abs(event.clientX - marqueeStartClientX) > 4 || Math.abs(event.clientY - marqueeStartClientY) > 4)) {
    marquee.active = true
  }
}

/** Per-frame: edge auto-scroll + recompute the rectangle and its hit set. */
function marqueeTick () {
  const el = viewportRef.value
  if (!el || (!marquee.active && !marqueePending)) { marqueeRaf = 0; return }
  if (marquee.active) {
    const rect = el.getBoundingClientRect()
    const EDGE = 48
    const MAX_SPEED = 24
    if (marqueePointerY < rect.top + EDGE) {
      el.scrollTop -= MAX_SPEED * Math.min(1, (rect.top + EDGE - marqueePointerY) / EDGE)
    } else if (marqueePointerY > rect.bottom - EDGE) {
      el.scrollTop += MAX_SPEED * Math.min(1, (marqueePointerY - (rect.bottom - EDGE)) / EDGE)
    }
    scrollTop.value = el.scrollTop
    marquee.x1 = clamp(marqueePointerX - rect.left, 0, el.clientWidth)
    marquee.y1 = clamp(marqueePointerY - rect.top + el.scrollTop, 0, totalHeight.value)
    applyMarqueeSelection()
  }
  marqueeRaf = requestAnimationFrame(marqueeTick)
}

/** Select every image card whose box intersects the marquee rectangle. */
function applyMarqueeSelection () {
  const r = marqueeRect.value
  const minX = r.left, maxX = r.left + r.width
  const minY = r.top, maxY = r.top + r.height
  const c = cols.value
  const p = pitch.value
  const side = colW.value
  const cells = gridCells.value
  const next = new Set(marqueeBase)
  const colA = clamp(Math.floor(minX / columnPitch.value), 0, c - 1)
  const colB = clamp(Math.floor(maxX / columnPitch.value), 0, c - 1)
  const rowA = Math.max(0, Math.floor(minY / p))
  const rowB = Math.floor(maxY / p)
  for (let row = rowA; row <= rowB; row++) {
    const top = row * p
    if (top > maxY || top + cellHeight.value < minY) continue
    for (let col = colA; col <= colB; col++) {
      const left = col * columnPitch.value
      if (left > maxX || left + side < minX) continue
      const idx = row * c + col
      if (idx >= cells.length) continue
      const cell = cells[idx]
      if (cell.kind === 'image' && cell.entry) next.add(cell.entry.id)
    }
  }
  selectedIds.value = next
}

function onMarqueeMouseUp () {
  window.removeEventListener('mousemove', onMarqueeMouseMove)
  window.removeEventListener('mouseup', onMarqueeMouseUp)
  if (marqueeRaf) { cancelAnimationFrame(marqueeRaf); marqueeRaf = 0 }
  const wasActive = marquee.active
  marquee.active = false
  marqueePending = false
  if (wasActive) {
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 0)
  }
}

/* ---- Drag images into folders ---- */

function effectiveIds (entryId: string): string[] {
  return selectedIds.value.has(entryId) ? [...selectedIds.value] : [entryId]
}

function onImageDragStart (entry: ImageLibraryItem, event: DragEvent) {
  const ids = effectiveIds(entry.id)
  if (!selectedIds.value.has(entry.id)) selectOnly(entry.id)
  draggingIds.value = ids
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', ids.join(','))
  }
}

function onImageDragEnd () {
  draggingIds.value = []
  dragOverKey.value = null
}

function onFolderDragOver (key: string) {
  if (draggingIds.value.length === 0) return
  dragOverKey.value = key
}

function onFolderDragLeave (key: string) {
  if (dragOverKey.value === key) dragOverKey.value = null
}

function dropOnFolder (folder: string | undefined) {
  if (draggingIds.value.length > 0) {
    emit('updateFolder', [...draggingIds.value], folder)
    selectedIds.value = new Set()
  }
  draggingIds.value = []
  dragOverKey.value = null
}

/* ---- Folder operations ---- */

function uniqueFolderName (base = t('launchpad.newFolder')): string {
  const names = new Set(allFolderNames.value)
  if (!names.has(base)) return base
  let i = 2
  while (names.has(`${base} (${i})`)) i += 1
  return `${base} (${i})`
}

/** Inline folder-name editing. `original === null` ⇒ creating a new folder. */
const editingFolder = ref<{ original: string | null } | null>(null)
/** Text bound to the inline rename/create input (kept separate so v-model is never null). */
const editingFolderName = ref('')

/** Autofocus + select the inline input when it mounts. */
const vFocus = {
  mounted: (el: HTMLInputElement) => { el.focus(); el.select() }
}

function isEditingFolder (name: string): boolean {
  return editingFolder.value?.original === name
}

function startCreateFolder () {
  closeContextMenu()
  // New folders live at the root; leave any folder/search view so the editing card shows.
  currentFolder.value = null
  searchQuery.value = ''
  setMediaKind('all')
  editingFolderName.value = uniqueFolderName()
  editingFolder.value = { original: null }
  resetScroll() // the editor card sits at the top of the grid
}

function startRenameFolder (name: string) {
  closeContextMenu()
  editingFolderName.value = name
  editingFolder.value = { original: name }
}

function commitFolderEdit () {
  const edit = editingFolder.value
  if (!edit) return // already committed/cancelled (e.g. blur after Enter/Esc)
  editingFolder.value = null
  const next = editingFolderName.value.trim()
  if (!next) return
  if (edit.original === null) {
    if (!allFolderNames.value.includes(next)) emit('createFolder', next)
  } else if (next !== edit.original) {
    emit('renameFolder', edit.original, next)
    if (currentFolder.value === edit.original) currentFolder.value = next
  }
}

function cancelFolderEdit () {
  editingFolder.value = null
}

function deleteFolder (name: string) {
  if (window.confirm(t('studioUi.deleteFolderConfirm', { name }))) {
    emit('deleteFolder', name)
    if (currentFolder.value === name) currentFolder.value = null
  }
  closeContextMenu()
}

function exportFolder (name: string) {
  emit('exportFolder', name)
  closeContextMenu()
}

/* ---- Cut / paste (move) ---- */

function cutSelection (ids: string[]) {
  clipboard.value = [...ids]
  closeContextMenu()
}

const canPaste = computed(() => clipboard.value.length > 0)

function paste () {
  if (clipboard.value.length === 0) return
  emit('updateFolder', [...clipboard.value], currentFolder.value ?? undefined)
  clipboard.value = []
  selectedIds.value = new Set()
  closeContextMenu()
}

function moveTo (ids: string[], folder: string | undefined) {
  emit('updateFolder', ids, folder)
  selectedIds.value = new Set()
  closeContextMenu()
}

function deleteImages (ids: string[]) {
  if (ids.length === 0) return
  if (!props.picker && !window.confirm(label(`永久删除所选的 ${ids.length} 张图片？`, `Permanently delete ${ids.length} selected image(s)?`))) return
  emit('delete', ids)
  selectedIds.value = new Set()
  closeContextMenu()
}

function addSelectionToCanvas () {
  const entries = props.entries.filter(entry => selectedIds.value.has(entry.id))
  if (entries.length === 0) return
  if (props.picker) {
    for (const entry of entries) emit('addToCanvas', entry)
  } else {
    emit('sendImages', entries)
  }
  selectedIds.value = new Set()
  closeContextMenu()
}

/** Batch-download every selected image (mirrors the context-menu delete). */
function downloadSelection () {
  if (selectedIds.value.size === 0) return
  emit('download', [...selectedIds.value])
  closeContextMenu()
}

/* ---- Context menu ---- */

function openImageMenu (entry: ImageLibraryItem, event: MouseEvent) {
  if (!props.picker) return
  if (!selectedIds.value.has(entry.id)) selectOnly(entry.id)
  contextMenu.value = { kind: 'image', x: event.clientX, y: event.clientY }
}

function openFolderMenu (name: string, event: MouseEvent) {
  contextMenu.value = { kind: 'folder', x: event.clientX, y: event.clientY, folderName: name }
}

function openBlankMenu (event: MouseEvent) {
  contextMenu.value = { kind: 'blank', x: event.clientX, y: event.clientY }
}

function closeContextMenu () {
  contextMenu.value = null
}

/** Menu helpers operating on the current selection. */
const menuIds = computed(() => [...selectedIds.value])
const menuSingleEntry = computed<ImageLibraryItem | null>(() => {
  if (selectedIds.value.size !== 1) return null
  const id = [...selectedIds.value][0]
  return props.entries.find(e => e.id === id) ?? null
})
/** Folders an image can be moved to (exclude the current one). */
const moveTargets = computed(() => allFolderNames.value.filter(n => n !== currentFolder.value))

/* ---- Lightbox ---- */

/** Show an image in the lightbox, (re)fetching its edit-mode source images on demand. */
function setLightbox (entry: ImageLibraryItem) {
  lightbox.value = entry
  editingTags.value = false
  tagInput.value = entry.tags?.join(', ') ?? ''
  // Edit-mode source images are not part of the lightweight item; fetch on demand.
  lightboxSources.value = []
  if (entry.mode === 'edit' && services.getImageLibraryData) {
    const targetId = entry.id
    void services.getImageLibraryData(targetId).then((data) => {
      if (lightbox.value?.id === targetId) {
        lightboxSources.value = data?.sourceDataUrls ?? []
      }
    }).catch(() => { /* ignore */ })
  }
}

function openLightbox (entry: ImageLibraryItem) {
  setLightbox(entry)
}

function closeLightbox () {
  lightbox.value = null
  maximize.value = false
}

function openMaximize () {
  if (lightbox.value) maximize.value = true
}

function closeMaximize () {
  maximize.value = false
}

/* ---- Lightbox prev/next within the current view (same folder / search / unfiled) ---- */

const lightboxIndex = computed(() =>
  lightbox.value ? visibleEntries.value.findIndex(e => e.id === lightbox.value!.id) : -1
)
const hasPrevImage = computed(() => lightboxIndex.value > 0)
const hasNextImage = computed(() =>
  lightboxIndex.value >= 0 && lightboxIndex.value < visibleEntries.value.length - 1
)

function showPrevImage () {
  if (hasPrevImage.value) setLightbox(visibleEntries.value[lightboxIndex.value - 1])
}

function showNextImage () {
  if (hasNextImage.value) setLightbox(visibleEntries.value[lightboxIndex.value + 1])
}

function startEditTags () {
  editingTags.value = true
  tagInput.value = lightbox.value?.tags?.join(', ') ?? ''
}

function saveTags () {
  if (!lightbox.value) return
  const tags = tagInput.value.split(/[,，]/).map(t => t.trim()).filter(t => t.length > 0)
  emit('updateTags', lightbox.value.id, tags)
  lightbox.value = { ...lightbox.value, tags: tags.length ? tags : undefined }
  editingTags.value = false
}

function cancelEditTags () {
  editingTags.value = false
  tagInput.value = lightbox.value?.tags?.join(', ') ?? ''
}

function formatTime (iso: string): string {
  try {
    return new Date(iso).toLocaleString(locale.value, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    return iso
  }
}

/** The panel is detached (clientWidth 0) while cached by <KeepAlive>; ignore global keys then. */
function isPanelVisible (): boolean {
  return !!viewportRef.value && viewportRef.value.clientWidth > 0
}

function onWindowKeydown (event: KeyboardEvent) {
  if (!isPanelVisible() || event.defaultPrevented || mediaPreview.value || (event.target as HTMLElement)?.closest?.('.task-panel')) return
  if (event.key === 'Escape') {
    if (contextMenu.value) { closeContextMenu(); return }
    if (maximize.value) { closeMaximize(); return }
    if (lightbox.value) { closeLightbox(); return }
    if (selectedIds.value.size) clearSelection()
    return
  }
  // Arrow keys page through images while the lightbox is open.
  if (lightbox.value) {
    if (event.key === 'ArrowRight') { event.preventDefault(); showNextImage() }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); showPrevImage() }
    return
  }
  // ⌘/Ctrl-A selects every image in the current view (only when the panel is visible
  // and the user isn't typing in a field).
  if ((event.metaKey || event.ctrlKey) && (event.key === 'a' || event.key === 'A')) {
    if (!canSelectImages.value || visibleEntries.value.length === 0) return
    const target = event.target as HTMLElement | null
    if (!target?.closest('.lib')) return
    const tag = target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return
    event.preventDefault()
    selectAllVisible()
  }
}

// Reset scroll when the search query changes the result set.
watch(() => searchQuery.value, () => { resetScroll() })

// Batch actions belong to the current results. The cut clipboard intentionally
// survives navigation so images can be pasted into another folder.
watch(visibleEntries, entries => {
  if (!selectedIds.value.size && !draggingIds.value.length && !marqueePending) return
  const visible = new Set(entries.map(entry => entry.id))
  const stillVisible = (id: string) => visible.has(id)
  const remaining = [...selectedIds.value].filter(stillVisible)
  if (remaining.length !== selectedIds.value.size) {
    selectedIds.value = new Set(remaining)
    if (contextMenu.value?.kind === 'image') closeContextMenu()
  }
  if (marqueePending) marqueeBase = new Set([...marqueeBase].filter(stillVisible))
  if (draggingIds.value.length) draggingIds.value = draggingIds.value.filter(stillVisible)
})

// If the browsed folder disappears (renamed/deleted upstream), fall back to root.
watch(allFolderNames, (names) => {
  if (currentFolder.value !== null && !names.includes(currentFolder.value)) {
    goRoot()
  }
})

onDeactivated(() => {
  closeMediaPreview()
  closeContextMenu()
  onMarqueeMouseUp()
  onImageDragEnd()
})
onBeforeUnmount(() => {
  closeMediaPreview()
  if (!props.picker) emit('rememberPosition', {
    folder: currentFolder.value, query: searchQuery.value, kind: mediaKind.value, scrollTop: scrollTop.value,
  })
})

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown)
  window.addEventListener('click', closeContextMenu)
  measureViewport()
  if (initialPosition) {
    if (currentFolder.value !== null && !allFolderNames.value.includes(currentFolder.value)) currentFolder.value = null
    else if (initialPosition.scrollTop) void nextTick(() => {
      const viewport = viewportRef.value
      if (!viewport) return
      viewport.scrollTop = initialPosition.scrollTop
      scrollTop.value = viewport.scrollTop
    })
  }
  if (viewportRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => measureViewport())
    resizeObserver.observe(viewportRef.value)
  }
})

onUnmounted(() => {
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('click', closeContextMenu)
  window.removeEventListener('mousemove', onMarqueeMouseMove)
  window.removeEventListener('mouseup', onMarqueeMouseUp)
  if (marqueeRaf) cancelAnimationFrame(marqueeRaf)
  resizeObserver?.disconnect()
  resizeObserver = null
})
</script>

<template>
  <section class="lib" :class="picker ? 'lib-picker' : 'asset-browser'">
    <header v-if="!picker" class="lib-header library-overview">
      <h2>{{ label('素材库', 'Assets') }} <span>{{ counts.all }}</span></h2>
      <div class="lib-actions">
        <UiButton variant="ghost" size="icon" class="lib-refresh" :title="$t('launchpad.refresh')" :aria-label="$t('launchpad.refresh')" :disabled="loading" @click="emit('refresh')"><RefreshCw /></UiButton>
        <UiButton v-if="!collectionOnly" variant="secondary" size="sm" class="lib-new-folder" @click="startCreateFolder"><FolderPlus />{{ $t('launchpad.newFolder') }}</UiButton>
        <UiButton v-if="canCollect" variant="secondary" size="sm" class="lib-collect" @click="emit('collect', $event.currentTarget as HTMLElement)"><Sparkles />{{ collectionStatus || label('AI 搜集', 'AI discovery') }}</UiButton>
        <UiButton variant="default" size="sm" class="lib-import" @click="emit('importMedia')"><Upload />{{ label('导入素材', 'Import assets') }}</UiButton>
      </div>
    </header>
    <header v-else class="lib-header">
      <div class="lib-title">
        <UiButton variant="secondary" size="sm" v-if="currentFolder !== null" class="lib-back" type="button" :title="$t('common.back')" @click="goRoot">←</UiButton>
        <span><UiIcon name="image" /> {{ media ? label('素材库', 'Assets') : $t('studioUi.imageLibrary') }}</span>
        <span class="lib-count">{{ visibleAssetCount }}</span>
        <UiButton v-if="picker" variant="ghost" size="icon-xs" type="button" class="lib-picker-close"
          :title="$t('common.close')" :aria-label="label('关闭素材边栏', 'Close assets sidebar')" @click="emit('close')"><UiIcon name="x" /></UiButton>
      </div>
      <div class="lib-actions">
        <UiButton v-if="picker && media" variant="default" size="xs" type="button" class="lib-import" @click="emit('importMedia')">＋ {{ label('导入', 'Import') }}</UiButton>
        <UiInput as-child><input v-model="searchQuery" class="lib-search" type="text" :placeholder="$t('studioUi.librarySearchPlaceholder')" /></UiInput>
        <UiButton v-if="canSelectImages && visibleEntries.length > 0" variant="ghost" size="icon-xs"
          class="lib-btn"
          type="button"
          :disabled="visibleEntries.length === 0"
          :title="allVisibleSelected ? $t('studioUi.cancelSelectAll') : $t('studioUi.selectAllCurrentView')"
          :aria-label="allVisibleSelected ? $t('studioUi.cancelSelectAll') : $t('studioUi.selectAllCurrentView')"
          @click="toggleSelectAll"
        ><UiIcon name="check" /></UiButton>
        <UiButton v-if="picker" variant="ghost" size="icon-xs" class="lib-btn" type="button" :title="$t('launchpad.newFolder')" :aria-label="$t('launchpad.newFolder')" @click="startCreateFolder"><UiIcon name="folder" /></UiButton>
        <UiButton :variant="picker ? 'ghost' : 'secondary'" :size="picker ? 'icon-xs' : 'sm'" class="lib-btn" type="button"
          :title="$t('launchpad.refresh')" :aria-label="$t('launchpad.refresh')" :disabled="props.loading" @click="emit('refresh')"><UiIcon name="refresh" /><span v-if="!picker">{{ $t('launchpad.refresh') }}</span></UiButton>
      </div>
    </header>

    <!-- Breadcrumb -->
    <nav class="lib-breadcrumb">
      <UiButton v-if="currentFolder !== null || (picker && isSearching)" variant="secondary" :size="picker ? 'xs' : 'sm'"
        class="lib-crumb"
        :class="{ active: currentFolder === null && !isSearching, 'drag-over': dragOverKey === '' }"
        type="button"
        @click="goRoot"
        @dragover.prevent="onFolderDragOver('')"
        @dragleave="onFolderDragLeave('')"
        @drop.prevent="dropOnFolder(undefined)"
      ><UiIcon name="folder-open" /> {{ media ? label('全部素材', 'All assets') : $t('studioUi.allImages') }}</UiButton>
      <template v-if="isSearching && picker">
        <span class="lib-crumb-sep">/</span>
        <span class="lib-crumb-current">{{ $t('studioUi.searchResults') }}</span>
      </template>
      <template v-else-if="currentFolder !== null && !isSearching">
        <span class="lib-crumb-sep">/</span>
        <span class="lib-crumb-current"><UiIcon name="folder" /> {{ currentFolder }} <span class="lib-crumb-count">{{ visibleAssetCount }}</span></span>
      </template>
      <div v-if="media && !referencePicker" class="asset-filters">
        <UiButton v-for="filter in (['all', 'image', 'video', 'audio'] as const)" :key="filter" variant="ghost" :size="picker ? 'xs' : 'sm'" type="button"
          :data-kind="filter" :aria-pressed="!collectionOnly && mediaKind === filter" @click="setMediaKind(filter)">
          {{ filter === 'all' ? label('全部', 'All') : filter === 'image' ? label('图片', 'Images') : filter === 'video' ? label('视频', 'Videos') : label('音频', 'Audio') }}
          <small v-if="!picker">{{ counts[filter] }}</small>
        </UiButton>
        <UiButton v-if="!picker && collected.length" variant="ghost" size="sm" class="lib-collected" :aria-pressed="collectionOnly" @click="showCollected">
          <Globe2 />{{ label('网络搜集', 'Collected') }}<small>{{ collected.length }}</small>
        </UiButton>
      </div>
      <div v-if="!picker" class="asset-tools">
        <UiInput as-child variant="search" class="studio-search">
          <input v-model="searchQuery" class="lib-search" type="search" :placeholder="collected.length ? label('搜索名称、作者、平台或标签', 'Name, creator, site or tag') : label('搜索名称、提示词或标签', 'Name, prompt or tag')" :aria-label="label('搜索素材', 'Search assets')" @keydown.esc="searchQuery = ''" />
        </UiInput>
        <UiButton v-if="visibleEntries.length" variant="ghost" size="icon" class="lib-select-all"
          :aria-pressed="allVisibleSelected" :title="allVisibleSelected ? $t('studioUi.cancelSelectAll') : label('全选当前图片', 'Select all images here')"
          :aria-label="allVisibleSelected ? $t('studioUi.cancelSelectAll') : label('全选当前图片', 'Select all images here')" @click="toggleSelectAll">
          <CheckSquare />
        </UiButton>
      </div>
    </nav>

    <!-- Selection quick actions: the context-menu operations surfaced as toolbar buttons -->
    <nav v-if="canSelectImages && selectedCount > 0" class="lib-selection-bar">
      <span class="lib-sel-label">{{ $t('studioUi.selectedCountLabel', { count: selectedCount }) }}</span>
      <UiButton variant="default" size="sm" class="lib-btn lib-batch-add" type="button" @click="addSelectionToCanvas">
        <Plus /> {{ addAssetLabel }}
      </UiButton>
      <UiButton variant="secondary" size="sm"
        class="lib-btn"
        type="button"
        :title="$t('studioUi.batchDownloadHint')"
        @click="downloadSelection"
      ><Download /> {{ $t('studioUi.downloadCount', { count: selectedCount }) }}</UiButton>
      <UiButton variant="destructive" size="sm" class="lib-btn lib-btn-danger" type="button" @click="deleteImages(menuIds)"><UiIcon name="trash" /> {{ $t('studioUi.deleteCount', { count: selectedCount }) }}</UiButton>
      <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="clearSelection"><X /> {{ $t('studioUi.cancelSelection') }}</UiButton>
    </nav>

    <div
      ref="viewportRef"
      class="lib-grid-viewport"
      @scroll="onScroll"
      @mousedown="onGridMouseDown"
      @click="onViewportClick"
      @contextmenu="onViewportContextMenu"
      @dragover.prevent
      @drop.prevent="dropOnFolder(currentFolder ?? undefined)"
    >
      <div class="lib-grid-sizer" :style="{ height: `${totalHeight}px` }">
        <template v-for="pc in visibleCells" :key="pc.cell.key">
          <!-- New folder being created (inline name input) -->
          <div
            v-if="pc.cell.kind === 'new-folder'"
            class="lib-cell lib-folder-card editing"
            :style="cellStyle(pc)"
          >
            <div class="lib-folder-cover">
              <div class="lib-folder-cover-empty"><UiIcon name="folder" /></div>
              <div class="lib-folder-meta">
                <UiInput as-child><input
                  v-model="editingFolderName"
                  v-focus
                  class="lib-folder-name-input"
                  type="text"
                  maxlength="40"
                  :placeholder="$t('studioUi.folderNamePlaceholder')"
                  @click.stop
                  @keydown.enter.stop.prevent="commitFolderEdit"
                  @keydown.esc.stop.prevent="cancelFolderEdit"
                  @blur="commitFolderEdit"
                /></UiInput>
              </div>
            </div>
          </div>

          <!-- Folder card -->
          <div
            v-else-if="pc.cell.kind === 'folder'"
            class="lib-cell lib-folder-card"
            :class="{ 'drag-over': dragOverKey === pc.cell.folder!.name, editing: isEditingFolder(pc.cell.folder!.name) }"
            :style="cellStyle(pc)"
            :role="picker ? undefined : 'button'"
            :tabindex="picker ? undefined : 0"
            @click="isEditingFolder(pc.cell.folder!.name) ? null : openFolder(pc.cell.folder!.name)"
            @keydown.enter.self.prevent="openFolder(pc.cell.folder!.name)"
            @keydown.space.self.prevent="openFolder(pc.cell.folder!.name)"
            @contextmenu.prevent.stop="openFolderMenu(pc.cell.folder!.name, $event)"
            @dragover.prevent="onFolderDragOver(pc.cell.folder!.name)"
            @dragleave="onFolderDragLeave(pc.cell.folder!.name)"
            @drop.prevent.stop="dropOnFolder(pc.cell.folder!.name)"
          >
            <div class="lib-folder-cover">
              <template v-if="pc.cell.folder!.covers.length">
                <img v-for="(src, i) in pc.cell.folder!.covers" :key="i" :src="src" alt="" draggable="false" />
              </template>
              <div v-else class="lib-folder-cover-empty"><UiIcon name="folder" /></div>
              <div class="lib-folder-meta">
                <UiInput as-child v-if="isEditingFolder(pc.cell.folder!.name)"><input

                  v-model="editingFolderName"
                  v-focus
                  class="lib-folder-name-input"
                  type="text"
                  maxlength="40"
                  :placeholder="$t('studioUi.folderNamePlaceholder')"
                  @click.stop
                  @keydown.enter.stop.prevent="commitFolderEdit"
                  @keydown.esc.stop.prevent="cancelFolderEdit"
                  @blur="commitFolderEdit"
                /></UiInput>
                <span v-else class="lib-folder-name" :title="pc.cell.folder!.name"><UiIcon name="folder" /> {{ pc.cell.folder!.name }}</span>
                <span class="lib-folder-num">{{ pc.cell.folder!.count }}</span>
              </div>
            </div>
          </div>

          <div v-else-if="pc.cell.kind === 'media' && pc.cell.media" class="lib-cell lib-card lib-extra-asset" :style="cellStyle(pc)">
            <UiButton variant="custom" class="lib-extra-preview" type="button" :aria-label="`${$t('studioUi.view')}：${pc.cell.media.title}`"
              :title="pc.cell.media.title" @click.stop="activateMedia(pc.cell.media!)">
              <video v-if="pc.cell.media.kind === 'video'" class="lib-thumb" :src="pc.cell.media.src" preload="metadata" muted playsinline aria-hidden="true" />
              <span v-else-if="pc.cell.media.kind === 'audio'" class="lib-audio-icon" aria-hidden="true"><UiIcon name="headphones" /></span>
              <img v-else class="lib-thumb" :src="pc.cell.media.src" alt="" loading="lazy" />
              <span v-if="!picker" class="lib-badge">{{ pc.cell.media.webSource ? sourceName(pc.cell.media) : pc.cell.media.kind === 'image' ? label('导入图片', 'Imported') : pc.cell.media.kind === 'video' ? label('视频', 'Video') : label('音频', 'Audio') }}</span>
              <span v-if="pc.cell.media.kind !== 'image'" class="lib-media-play" aria-hidden="true"><UiIcon name="play" /></span>
            </UiButton>
            <div class="lib-extra-footer">
              <span :title="pc.cell.media.title">{{ pc.cell.media.title }}</span>
              <div v-if="picker" class="lib-extra-actions">
                <UiButton variant="default" size="icon-xs" type="button" :title="addAssetLabel"
                  :aria-label="`${addAssetLabel}: ${pc.cell.media.title}`" @click.stop="emit('useMedia', pc.cell.media!)">＋</UiButton>
                <UiButton v-if="pc.cell.media.origin === 'imported' && !referencePicker" variant="secondary" size="icon-xs" type="button"
                  :title="removingMediaId === pc.cell.media.id ? label('确认删除', 'Confirm') : label('删除导入素材', 'Remove imported asset')"
                  :aria-label="removingMediaId === pc.cell.media.id ? label('确认删除', 'Confirm') : label('删除导入素材', 'Remove imported asset')"
                  @click="removingMediaId === pc.cell.media!.id ? (emit('removeMedia', pc.cell.media!), removingMediaId = null) : removingMediaId = pc.cell.media!.id">
                  <UiIcon :name="removingMediaId === pc.cell.media.id ? 'check' : 'trash'" />
                </UiButton>
              </div>
              <UiButton v-else variant="ghost" size="icon-sm" class="lib-project-action" :title="addAssetLabel" :aria-label="addAssetLabel + ' · ' + pc.cell.media.title" @click.stop="emit('useMedia', pc.cell.media!)"><Plus /></UiButton>
            </div>
          </div>

          <!-- Image card -->
          <div
            v-else
            class="lib-cell lib-card"
            :class="{ selected: selectedIds.has(pc.cell.entry!.id), dragging: draggingIds.includes(pc.cell.entry!.id) }"
            :style="cellStyle(pc)"
            draggable="true"
            :role="!picker || referencePicker ? 'button' : undefined"
            :tabindex="!picker || referencePicker ? 0 : undefined"
            :title="referencePicker ? $t('studioUi.loadParams') : undefined"
            @click.stop="onImageClick(pc.cell.entry!, $event)"
            @keydown.enter.self.prevent="activateImage(pc.cell.entry!)"
            @keydown.space.self.prevent="activateImage(pc.cell.entry!)"
            @contextmenu.prevent.stop="openImageMenu(pc.cell.entry!, $event)"
            @dragstart="onImageDragStart(pc.cell.entry!, $event)"
            @dragend="onImageDragEnd"
          >
            <img :src="pc.cell.entry!.thumbUrl" :alt="pc.cell.entry!.prompt" class="lib-thumb" decoding="async" draggable="false" />
            <span class="lib-badge">{{ pc.cell.entry!.mode === 'edit' ? $t('studioUi.editModeShort') : $t('studioUi.generateModeShort') }}</span>
            <span v-if="pc.cell.entry!.folder && isSearching" class="lib-folder-badge"><UiIcon name="folder" /> {{ pc.cell.entry!.folder }}</span>
            <UiButton v-if="picker" variant="default" size="icon-xs" class="lib-add-canvas" type="button"
              :aria-label="`${addAssetLabel}: ${pc.cell.entry!.prompt || $t('studioUi.noPrompt')}`"
              :title="addAssetLabel"
              @click.stop="emit('addToCanvas', pc.cell.entry!)">
              ＋
            </UiButton>
            <UiButton v-if="canSelectImages" variant="secondary" size="sm"
              class="lib-check"
              :aria-pressed="selectedIds.has(pc.cell.entry!.id)"
              :aria-label="selectedIds.has(pc.cell.entry!.id) ? $t('studioUi.cancelSelection') : $t('studioUi.select')"
              :class="{ on: selectedIds.has(pc.cell.entry!.id) }"
              type="button"
              :title="selectedIds.has(pc.cell.entry!.id) ? $t('studioUi.cancelSelection') : $t('studioUi.select')"
              @click.stop="onCheckClick(pc.cell.entry!)"
              @dblclick.stop
            ><Check v-if="selectedIds.has(pc.cell.entry!.id)" /></UiButton>
            <div class="lib-card-caption">
              <span v-if="pc.cell.entry!.tags?.length" class="lib-card-tags">{{ pc.cell.entry!.tags!.join(' · ') }}</span>
              <span v-else :title="pc.cell.entry!.prompt">{{ pc.cell.entry!.prompt || $t('studioUi.noPrompt') }}</span>
              <UiButton v-if="!picker" variant="ghost" size="icon-sm" class="lib-project-action" :title="addAssetLabel" :aria-label="addAssetLabel + ' · ' + pc.cell.entry!.prompt" @click.stop="emit('sendImages', [pc.cell.entry!])"><Plus /></UiButton>
            </div>
          </div>
        </template>

        <!-- Marquee (box) selection rectangle -->
        <div
          v-if="marquee.active"
          class="lib-marquee"
          :style="{ left: `${marqueeRect.left}px`, top: `${marqueeRect.top}px`, width: `${marqueeRect.width}px`, height: `${marqueeRect.height}px` }"
        ></div>
      </div>

      <!-- Empty state -->
      <div v-if="gridCells.length === 0" class="lib-empty">
        <template v-if="!picker && !loading">
          <div class="library-symbol"><SearchX v-if="isSearching" /><Images v-else /></div>
          <p>{{ isSearching ? label('没有找到匹配的素材', 'No matching assets') : currentFolder ? $t('studioUi.folderEmptyTitle') : label('这里还没有素材', 'No assets yet') }}</p>
          <span>{{ isSearching ? label('尝试其他关键词或类型。', 'Try another term or type.') : currentFolder ? $t('studioUi.folderEmptyHint') : label('导入图片、视频或音频，生成的作品也会保存在这里。', 'Import images, videos or audio. Your generations will also appear here.') }}</span>
          <div class="lib-actions">
            <UiButton v-if="isSearching" size="sm" variant="secondary" @click="goRoot(); setMediaKind('all')">{{ label('清空筛选', 'Clear filters') }}</UiButton>
            <UiButton v-else-if="currentFolder" size="sm" variant="secondary" @click="goRoot">{{ label('全部素材', 'All assets') }}</UiButton>
            <template v-else>
              <UiButton size="sm" variant="secondary" @click="emit('importMedia')"><Upload />{{ label('导入素材', 'Import assets') }}</UiButton>
              <UiButton size="sm" variant="default" class="lib-to-quick" @click="emit('quick', mediaKind === 'all' ? 'image' : mediaKind)"><Sparkles />{{ label('快速生成', 'Quick Generate') }}</UiButton>
            </template>
          </div>
        </template>
        <template v-else-if="loading"><p>{{ label('正在加载素材…', 'Loading assets…') }}</p></template>
        <template v-else-if="media && (mediaKind !== 'all' || isSearching)">
          <p>{{ label('没有符合条件的素材', 'No matching assets') }}</p>
        </template>
        <template v-else-if="props.entries.length === 0 && !media?.length">
          <p>{{ $t('studioUi.libraryEmptyTitle') }}</p>
          <span v-if="picker">{{ label('导入图片、视频或音频，或添加已生成的素材。', 'Import images, videos, or audio, or add generated assets.') }}</span>
        </template>
        <template v-else-if="isSearching">
          <p>{{ $t('studioUi.noMatchingImages') }}</p>
          <span>{{ $t('studioUi.adjustSearchHint') }}</span>
        </template>
        <template v-else>
          <p>{{ $t('studioUi.folderEmptyTitle') }}</p>
          <span>{{ $t('studioUi.folderEmptyHint') }}</span>
        </template>
      </div>
    </div>

    <!-- Context menu -->
    <StudioPortal>
      <UiFloatingSurface v-if="contextMenu && (picker || contextMenu.kind === 'folder')"><div

        class="lib-menu studio-portal"
        :style="{ top: `${contextMenu.y}px`, left: `${contextMenu.x}px` }"
        @click.stop
        @contextmenu.prevent
      >
        <!-- Image menu -->
        <template v-if="contextMenu.kind === 'image'">
          <UiButton variant="ghost" size="row" v-if="menuSingleEntry" class="lib-menu-item" type="button" @click="openLightbox(menuSingleEntry!); closeContextMenu()"><UiIcon name="search" /> {{ $t('studioUi.view') }}</UiButton>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" @click="cutSelection(menuIds)"><UiIcon name="scissors" /> {{ $t('studioUi.cut') }}</UiButton>
          <div class="lib-menu-sub">
            <UiButton variant="ghost" size="row" class="lib-menu-item" type="button">➦ {{ $t('studioUi.moveTo') }} ▸</UiButton>
            <div class="lib-menu-flyout">
              <UiButton variant="ghost" size="row" v-if="currentFolder !== null" class="lib-menu-item" type="button" @click="moveTo(menuIds, undefined)"><UiIcon name="folder-open" /> {{ $t('studioUi.allImagesMoveOut') }}</UiButton>
              <UiButton variant="ghost" size="row" v-for="name in moveTargets" :key="name" class="lib-menu-item" type="button" @click="moveTo(menuIds, name)"><UiIcon name="folder" /> {{ name }}</UiButton>
              <span v-if="moveTargets.length === 0 && currentFolder === null" class="lib-menu-hint">{{ $t('studioUi.noOtherFolders') }}</span>
            </div>
          </div>
          <UiButton variant="ghost" size="row" v-if="menuSingleEntry" class="lib-menu-item" type="button" @click="emit('addToCanvas', menuSingleEntry!); closeContextMenu()">＋ {{ addAssetLabel }}</UiButton>
          <UiButton variant="ghost" size="row" v-if="menuSingleEntry && !referencePicker" class="lib-menu-item" type="button" @click="emit('useAsInput', menuSingleEntry!); closeContextMenu()">⇲ {{ $t('studioUi.useAsInput') }}</UiButton>
          <UiButton variant="ghost" size="row" v-if="menuSingleEntry" class="lib-menu-item" type="button" @click="emit('saveToFile', menuSingleEntry!); closeContextMenu()">⤓ {{ $t('studioUi.saveToFile') }}</UiButton>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" :title="$t('studioUi.batchDownloadHint')" @click="downloadSelection"><Download /> {{ $t('studioUi.downloadCount', { count: selectedCount }) }}</UiButton>
          <div class="lib-menu-divider"></div>
          <UiButton variant="destructive" size="row" class="lib-menu-item danger" type="button" @click="deleteImages(menuIds)"><UiIcon name="trash" /> {{ selectedCount > 1 ? $t('studioUi.deleteCount', { count: selectedCount }) : $t('common.delete') }}</UiButton>
        </template>

        <!-- Folder menu -->
        <template v-else-if="contextMenu.kind === 'folder'">
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" @click="openFolder(contextMenu.folderName!)"><UiIcon name="folder-open" /> {{ $t('common.open') }}</UiButton>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" @click="startRenameFolder(contextMenu.folderName!)"><UiIcon name="pencil" /> {{ $t('common.rename') }}</UiButton>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" @click="exportFolder(contextMenu.folderName!)">⤓ {{ $t('studioUi.exportZip') }}</UiButton>
          <div class="lib-menu-divider"></div>
          <UiButton variant="destructive" size="row" class="lib-menu-item danger" type="button" @click="deleteFolder(contextMenu.folderName!)"><UiIcon name="trash" /> {{ $t('launchpad.deleteFolder') }}</UiButton>
        </template>

        <!-- Blank menu -->
        <template v-else>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" @click="startCreateFolder"><UiIcon name="folder" /> {{ $t('launchpad.newFolder') }}</UiButton>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" :disabled="!canPaste" @click="paste"><UiIcon name="clipboard" /> {{ canPaste ? $t('studioUi.pasteCount', { count: clipboard.length }) : $t('studioUi.paste') }}</UiButton>
          <UiButton variant="ghost" size="row" class="lib-menu-item" type="button" @click="emit('refresh'); closeContextMenu()">↻ {{ $t('launchpad.refresh') }}</UiButton>
        </template>
      </div></UiFloatingSurface>
    </StudioPortal>

    <!-- Lightbox -->
    <StudioPortal>
      <UiDialogFrame :escape-dismiss="false" :open="Boolean(lightbox)" @close="closeLightbox"><template #title v-if="lightbox">{{ $t('studioUi.imageDetails') }}</template><div v-if="lightbox" class="lib-lightbox-overlay studio-portal" @click.self="closeLightbox">
        <UiDialogSurface><div class="lib-lightbox" @click.stop>
          <header class="lib-lightbox-header">
            <div class="lib-lightbox-heading">
              <span class="lib-lightbox-title">{{ $t('studioUi.imageDetails') }}</span>
              <span class="lib-lightbox-subtitle">
                <span v-if="lightboxIndex >= 0" class="lib-lightbox-pos">{{ lightboxIndex + 1 }} / {{ visibleEntries.length }}</span>
                {{ lightbox.size }}<template v-if="lightbox.aspectRatio"> · {{ lightbox.aspectRatio }}</template>
              </span>
            </div>
            <div class="lib-lightbox-toolbar">
              <UiButton variant="ghost" size="icon-sm"
                class="lib-lightbox-icon-btn"
                type="button"
                :title="$t('studioUi.maximizeImage')"
                :aria-label="$t('studioUi.maximizeImage')"
                @click="openMaximize"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                  <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                  <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                  <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
                </svg>
              </UiButton>
              <UiButton variant="ghost" size="icon-sm" class="lib-lightbox-close" type="button" @click="closeLightbox">{{ $t('common.close') }}</UiButton>
            </div>
          </header>
          <div class="lib-lightbox-body">
            <div class="lib-lightbox-stage">
              <ImagePreview class="lib-lightbox-preview" :src="lightbox.fullUrl" :alt="lightbox.prompt" />
              <UiButton variant="secondary" size="sm"
                v-if="hasPrevImage"
                class="lib-lightbox-nav prev"
                type="button"
                :title="$t('studioUi.previousImageShortcut')"
                @click.stop="showPrevImage"
              >‹</UiButton>
              <UiButton variant="secondary" size="sm"
                v-if="hasNextImage"
                class="lib-lightbox-nav next"
                type="button"
                :title="$t('studioUi.nextImageShortcut')"
                @click.stop="showNextImage"
              >›</UiButton>
            </div>
            <div class="lib-meta">
              <div class="lib-meta-row"><span class="lib-meta-key">{{ $t('studioUi.mode') }}</span><span>{{ lightbox.mode === 'edit' ? $t('studioUi.imageEdit') : $t('studioUi.textToImage') }}</span></div>
              <div class="lib-meta-row"><span class="lib-meta-key">{{ $t('studioUi.model') }}</span><span>{{ lightbox.model }}</span></div>
              <div class="lib-meta-row"><span class="lib-meta-key">{{ $t('studioUi.size') }}</span><span>{{ lightbox.size }}<template v-if="lightbox.aspectRatio"> · {{ lightbox.aspectRatio }}</template></span></div>
              <div v-if="lightbox.quality || lightbox.outputFormat" class="lib-meta-row"><span class="lib-meta-key">{{ $t('studioUi.quality') }}</span><span><template v-if="lightbox.quality">{{ $t(`studioUi.quality_${lightbox.quality}`) }}</template><template v-if="lightbox.quality && lightbox.outputFormat"> · </template><template v-if="lightbox.outputFormat">{{ lightbox.outputFormat.toUpperCase() }}</template></span></div>
              <div class="lib-meta-row"><span class="lib-meta-key">{{ $t('studioUi.time') }}</span><span>{{ formatTime(lightbox.createdAt) }}</span></div>
              <div v-if="lightbox.folder" class="lib-meta-row"><span class="lib-meta-key">{{ $t('studioUi.folder') }}</span><span><UiIcon name="folder" /> {{ lightbox.folder }}</span></div>
              <div class="lib-meta-block">
                <span class="lib-meta-key">{{ $t('studioUi.prompt') }}</span>
                <p class="lib-meta-text">{{ lightbox.prompt || $t('studioUi.none') }}</p>
              </div>
              <div v-if="lightbox.negativePrompt" class="lib-meta-block">
                <span class="lib-meta-key">{{ $t('studioUi.negativePrompt') }}</span>
                <p class="lib-meta-text">{{ lightbox.negativePrompt }}</p>
              </div>
              <div class="lib-meta-block">
                <span class="lib-meta-key">
                  {{ $t('studioUi.tags') }}
                  <UiButton v-if="picker && !editingTags" variant="secondary" size="sm" class="lib-tag-edit-btn" type="button" @click="startEditTags"><UiIcon name="pencil" /></UiButton>
                </span>
                <div v-if="editingTags" class="lib-tag-editor">
                  <UiInput as-child><input v-model="tagInput" class="lib-tag-input" type="text" :placeholder="$t('studioUi.tagInputPlaceholder')" @keydown.enter="saveTags" /></UiInput>
                  <div class="lib-tag-editor-actions">
                    <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="saveTags">{{ $t('common.save') }}</UiButton>
                    <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="cancelEditTags">{{ $t('common.cancel') }}</UiButton>
                  </div>
                </div>
                <div v-else class="lib-tags-display">
                  <template v-if="lightbox.tags?.length">
                    <span v-for="tag in lightbox.tags" :key="tag" class="lib-tag-chip">{{ tag }}</span>
                  </template>
                  <span v-else class="lib-tag-empty"><UiIconText :text="picker ? $t('studioUi.noTagsAddHint') : label('无标签', 'No tags')" /></span>
                </div>
              </div>
              <div v-if="lightboxSources.length" class="lib-meta-block">
                <span class="lib-meta-key">{{ $t('studioUi.editInputImages') }}</span>
                <div class="lib-source-row">
                  <img v-for="(src, i) in lightboxSources" :key="i" :src="src" class="lib-source-thumb" alt="" />
                </div>
              </div>
              <div v-if="!picker" class="lib-lightbox-actions">
                <UiButton variant="default" size="sm" class="lib-send-project" @click="emit('sendImages', [lightbox!]); closeLightbox()"><Plus />{{ addAssetLabel }}</UiButton>
                <UiButton variant="secondary" size="sm" class="lib-reference" @click="emit('quickReference', lightbox!); closeLightbox()"><ImagePlus />{{ label('用作参考图', 'Use as reference') }}</UiButton>
                <UiButton variant="secondary" size="sm" class="lib-reuse" @click="emit('load', lightbox!); closeLightbox()"><Sparkles />{{ $t('studioUi.loadParams') }}</UiButton>
                <UiButton variant="secondary" size="sm" @click="emit('saveToFile', lightbox!)"><Download />{{ $t('studioUi.saveToFile') }}</UiButton>
              </div>
              <div v-else class="lib-lightbox-actions">
                <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="emit('regenerate', lightbox!); closeLightbox()">↻ {{ $t('studioUi.regenerate') }}</UiButton>
                <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="emit('load', lightbox!); closeLightbox()"><UiIcon name="pencil" /> {{ $t('studioUi.loadParams') }}</UiButton>
                <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="emit('addToCanvas', lightbox!); closeLightbox()">＋ {{ addAssetLabel }}</UiButton>
                <UiButton v-if="!referencePicker" variant="secondary" size="sm" class="lib-btn" type="button" @click="emit('useAsInput', lightbox!); closeLightbox()">⇲ {{ $t('studioUi.useAsInput') }}</UiButton>
                <UiButton variant="secondary" size="sm" class="lib-btn" type="button" @click="emit('saveToFile', lightbox!)">⤓ {{ $t('studioUi.saveToFile') }}</UiButton>
              </div>
            </div>
          </div>
        </div></UiDialogSurface>
      </div></UiDialogFrame>
    </StudioPortal>

    <StudioPortal>
      <UiDialogFrame :open="Boolean(mediaPreview)" @close="closeMediaPreview">
        <template #title>{{ mediaPreview?.title }}</template>
        <div v-if="mediaPreview" class="lib-lightbox-overlay studio-portal" @click.self="closeMediaPreview">
          <UiDialogSurface>
            <div class="lib-lightbox lib-media-lightbox" :class="{ 'lib-audio-lightbox': mediaPreview.kind === 'audio' }">
              <header class="lib-lightbox-header">
                <div class="lib-lightbox-heading">
                  <span class="lib-lightbox-title" :title="mediaPreview.title">{{ mediaPreview.title }}</span>
                  <span class="lib-lightbox-subtitle">
                    {{ mediaPreview.kind === 'video' ? label('视频详情', 'Video details') : mediaPreview.kind === 'audio' ? label('音频预览', 'Audio preview') : $t('studioUi.imageDetails') }}
                    <template v-if="mediaPreview.webSource"> · {{ [sourceName(mediaPreview), mediaPreview.webSource.author, mediaPreview.webSource.license].filter(Boolean).join(' · ') }}</template>
                    <template v-if="mediaPreview.folder"> · {{ mediaPreview.folder }}</template>
                    <template v-if="mediaPreviewDetails"> · {{ mediaPreviewDetails }}</template>
                  </span>
                </div>
                <UiButton variant="ghost" size="icon-sm" type="button" class="lib-lightbox-close" :title="$t('common.close')" :aria-label="$t('common.close')" @click="closeMediaPreview"><UiIcon name="x" /></UiButton>
              </header>
              <div class="lib-media-stage">
                <p v-if="mediaPreviewError" class="lib-media-error" role="status">{{ label('无法预览此素材', 'This asset could not be previewed') }}</p>
                <video v-else-if="mediaPreview.kind === 'video'" ref="mediaPreviewPlayer" :src="mediaPreview.src" :aria-label="mediaPreview.title" controls playsinline preload="metadata"
                  @loadedmetadata="setMediaPreviewDetails" @error="mediaPreviewError = true" />
                <div v-else-if="mediaPreview.kind === 'audio'" class="lib-audio-player">
                  <span class="lib-audio-icon" aria-hidden="true"><UiIcon name="headphones" /></span>
                  <audio ref="mediaPreviewPlayer" :src="mediaPreview.src" :aria-label="mediaPreview.title" controls preload="metadata" @loadedmetadata="setMediaPreviewDetails" @error="mediaPreviewError = true" />
                </div>
                <img v-else :src="mediaPreview.src" :alt="mediaPreview.title" @error="mediaPreviewError = true" />
              </div>
              <div v-if="!picker" class="lib-media-commands">
                <UiButton v-if="mediaPreview.origin === 'imported'" variant="ghost" size="sm" class="lib-media-remove"
                  @click="removePreview(mediaPreview)"><UiIcon name="trash" />{{ $t('common.delete') }}</UiButton>
                <UiButton v-if="mediaPreview.webSource?.url && services.openExternalUrl" variant="ghost" size="sm" class="lib-source"
                  @click="services.openExternalUrl(materialSourceUrl(mediaPreview.webSource.url))"><ExternalLink />{{ label('查看来源', 'Source') }}</UiButton>
                <UiButton v-if="mediaPreview.kind === 'image'" variant="secondary" size="sm" class="lib-reference" @click="emit('quickReference', mediaPreview!); closeMediaPreview()"><ImagePlus />{{ label('用作参考图', 'Use as reference') }}</UiButton>
                <UiButton variant="default" size="sm" class="lib-send-project" @click="emit('useMedia', mediaPreview!); closeMediaPreview()"><Plus />{{ addAssetLabel }}</UiButton>
              </div>
            </div>
          </UiDialogSurface>
        </div>
      </UiDialogFrame>
    </StudioPortal>

    <!-- Fullscreen maximize preview -->
    <StudioPortal>
      <div v-if="maximize && lightbox" class="lib-maximize-overlay" @click.self="closeMaximize">
        <UiButton variant="ghost" size="icon-sm"
          class="lib-maximize-close"
          type="button"
          :title="$t('studioUi.exitMaximize')"
          :aria-label="$t('studioUi.exitMaximize')"
          @click="closeMaximize"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </UiButton>
        <ImagePreview class="lib-maximize-preview" :src="lightbox.fullUrl" :alt="lightbox.prompt" />
      </div>
    </StudioPortal>
  </section>
</template>

<style scoped>
@reference './studio-theme.css';

.lib {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  gap: 10px;
}

.lib-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.lib-title {
  display: flex;
  align-items: center;
  gap: 8px;
  @apply font-semibold text-(--app-text-strong);
}

.lib-back {
  width: 26px;
  @apply cursor-pointer;
}
.lib-back:hover { @apply text-(--app-text-strong); }

.lib-count {
  @apply text-ui-caption;
  padding: 1px 8px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-muted-foreground; corner-shape: round;
}

.lib-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.lib-picker .lib-header { gap: 8px; }
.lib-picker .lib-title, .lib-picker .lib-actions { width: 100%; }
.lib-picker .lib-actions { gap: 4px; }
.lib-picker-close { margin-inline-start: auto; }

.lib-search {
  width: 180px;
}
.lib-picker .lib-search { flex: 1 1 80px; width: auto; min-width: 0; height: 28px; }

.lib-btn {
  @apply cursor-pointer;
  transition: all 0.12s ease;
}

.lib-btn:hover:not(:disabled) { @apply text-(--app-text-strong); }
.lib-btn:disabled { opacity: 0.45; @apply cursor-not-allowed; }
.lib-btn-danger:hover:not(:disabled) { @apply text-[#fff]; }

/* Breadcrumb */
.lib-breadcrumb { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; @apply text-ui-caption; }
.lib-picker .lib-breadcrumb { gap: 4px; }
.lib-breadcrumb [aria-pressed='true'] { background: var(--ui-field); color: var(--ui-accent-ink); }
.lib-crumb {
  @apply cursor-pointer;
  transition: all 0.12s ease;
}
.lib-crumb:hover { @apply text-(--app-text-strong); }
.lib-crumb.active { @apply text-(--app-text-strong); }
.lib-crumb-sep { @apply text-(--app-text-faint); }
.lib-crumb-current { @apply text-(--app-text-strong); display: flex; align-items: center; gap: 6px; }
.lib-crumb-count { @apply text-ui-caption text-(--app-text-faint); }

/* Selection quick-action bar (appears above the grid while images are selected) */
.lib-selection-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.lib-sel-label {
  @apply text-ui-caption;
  padding: 4px 10px;
  @apply rounded-[999px] [background:var(--app-accent-soft)] text-(--app-text-strong) whitespace-nowrap; corner-shape: round;
}

.lib-empty {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 40px 16px;
  @apply text-(--app-text-faint) text-center;
}
.lib-empty p { margin: 0; @apply text-ui-body text-muted-foreground; }
.lib-empty span { @apply text-ui-caption; }

/*
 * Virtualized grid. The viewport scrolls; the sizer is a full-height spacer whose
 * children are absolutely positioned, so only the windowed cells (≈ a screenful +
 * overscan) ever exist in the DOM regardless of library size. Each cell is
 * positioned by JS — no CSS grid, so positions never drift across rows.
 */
.lib-grid-viewport {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding-bottom: 4px;
}

.lib-grid-sizer {
  position: relative;
  width: 100%;
}

.lib-cell {
  position: absolute;
  box-sizing: border-box;
}

/* Marquee (box) selection rectangle, drawn in content coordinates. */
.lib-marquee {
  position: absolute;
  z-index: 6;
  border: 1px solid var(--app-accent);
  @apply [background:var(--app-accent-soft)];
  opacity: 0.55;
  @apply rounded-[var(--ui-radius-xs)];
  pointer-events: none;
}

/* Folder cards — same size / shape as image cards */
.lib-folder-card {
  @apply rounded-md;
  overflow: hidden;
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel)] cursor-pointer;
  transition: transform 0.14s ease, border-color 0.14s ease;
}
.lib-folder-card:hover {
  transform: translateY(-2px);
  border-color: var(--app-border-strong);
  box-shadow: none;
}
.lib-folder-card.drag-over {
  border-color: var(--app-accent);
  box-shadow: none;
}

.lib-folder-cover {
  height: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 6px;
  padding: 16px;
  @apply [background:var(--app-panel-subtle)];
}
.lib-folder-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  @apply rounded-[var(--ui-radius-sm)];
  box-shadow: none;
}
.lib-folder-cover img:only-child {
  grid-column: 1 / -1;
  grid-row: 1 / -1;
}
.lib-folder-cover-empty {
  grid-column: 1 / -1;
  grid-row: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: center;
  @apply text-ui-title;
  opacity: 0.5;
}

.lib-folder-meta {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 14px 8px 6px;
  background: linear-gradient(180deg, transparent, rgba(15, 23, 42, 0.82));
}
.lib-folder-name {
  @apply text-ui-caption text-[#f1f5f9] whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
  min-width: 0;
}
.lib-folder-num {
  flex-shrink: 0;
  @apply text-ui-caption;
  padding: 0 6px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(255, 255, 255, 0.14);
  @apply text-[#e2e8f0];
}

.lib-folder-card.editing { @apply cursor-default; }
.lib-folder-card.editing:hover { transform: none; box-shadow: none; border-color: var(--app-accent); }

.lib-folder-name-input {
  flex: 1;
  min-width: 0;
}

/* Image cards */
.lib-card {
  @apply rounded-md;
  overflow: hidden;
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel)] cursor-pointer;
  transition: transform 0.14s ease, border-color 0.14s ease;
}
.lib-card:hover {
  transform: translateY(-2px);
  border-color: var(--app-border-strong);
  box-shadow: none;
}
.lib-card.selected { border-color: var(--app-accent); box-shadow: none; }
.lib-card.dragging { opacity: 0.5; }

.lib-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  @apply [background:var(--app-panel-subtle)];
}

.lib-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  @apply text-ui-caption;
  padding: 2px 7px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(15, 23, 42, 0.74);
  @apply text-[#fff];
}

.lib-folder-badge {
  position: absolute;
  top: 6px;
  left: 50px;
  @apply text-ui-caption;
  padding: 2px 6px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(15, 23, 42, 0.74);
  @apply text-[#e2e8f0];
}

.lib-check {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 20px;
  display: flex;
  @apply cursor-pointer;
  /* Always visible so images can be multi-selected without a modifier key. */
  opacity: 0.85;
  transition: opacity 0.12s ease, background 0.12s ease, border-color 0.12s ease;
}
.lib-check:hover { opacity: 1; }
.lib-check.on { @apply text-[#fff]; opacity: 1; }
.lib-card:hover .lib-check { opacity: 1; }
.lib-add-canvas { position: absolute; z-index: 1; top: 5px; right: 31px; width: 24px; opacity: .88; }
.lib-add-canvas:hover, .lib-card:hover .lib-add-canvas, .lib-add-canvas:focus-visible { opacity: 1; }

.lib-card-caption {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  padding: 14px 8px 6px;
  @apply text-ui-caption text-[#f1f5f9];
  background: var(--ui-surface);
  @apply whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}
.lib-card-tags { @apply text-[#93c5fd]; }
.lib-picker .lib-card-caption { padding: 6px; color: var(--ui-ink); }
.lib-picker .lib-badge { top: 37px; }
.lib-picker .lib-folder-badge { display: none; }

/* Context menu */
.lib-menu {
  position: fixed;
  z-index: 10300;
  min-width: 170px;
  padding: 6px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)];
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.lib-menu-item {
  position: relative;
  width: 100%;
  padding: 8px 10px;
  @apply cursor-pointer;
  transition: all 0.12s ease;
}
.lib-menu-item:hover:not(:disabled) { @apply text-(--app-text-strong); }
.lib-menu-item:disabled { opacity: 0.4; @apply cursor-not-allowed; }
.lib-menu-divider { height: 1px; margin: 4px 6px; @apply [background:var(--app-border)]; }

.lib-menu-sub { position: relative; }
.lib-menu-flyout {
  display: none;
  position: absolute;
  top: 0;
  left: 100%;
  min-width: 170px;
  max-height: 320px;
  overflow-y: auto;
  margin-left: 4px;
  padding: 6px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)];
  flex-direction: column;
  gap: 2px;
}
.lib-menu-sub:hover .lib-menu-flyout { display: flex; }
.lib-menu-hint { padding: 6px 10px; @apply text-ui-caption text-(--app-text-faint); }

/* Lightbox */
.lib-lightbox-overlay {
  --lib-lightbox-top-offset: var(--app-titlebar-height, 38px);
  position: fixed;
  inset: var(--lib-lightbox-top-offset) 0 0 0;
  z-index: 10200;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 16px 24px 24px;
}

.lib-lightbox-overlay::before {
  content: '';
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.32);
  backdrop-filter: none;
  pointer-events: none;
}

/* Prev/next image navigation, flanking the image inside the preview stage. */
.lib-lightbox-stage {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.lib-lightbox-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  z-index: 2;
  width: 44px;
  display: flex;
  /* Resting state: bare translucent glyph, no chrome, to stay out of the way. */
  @apply cursor-pointer;
  opacity: 0.5;
  transition: opacity 0.16s ease, background 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
/* Hover: reveal a semi-transparent frosted-glass button. */
.lib-lightbox-nav:hover {
  opacity: 1;
  -webkit-backdrop-filter: none;
}
.lib-lightbox-nav.prev { left: 10px; }
.lib-lightbox-nav.next { right: 10px; }

.lib-lightbox {
  position: relative;
  width: min(1320px, calc(100vw - 48px));
  height: min(820px, calc(100vh - var(--lib-lightbox-top-offset) - 40px));
  overflow: hidden;
  display: flex;
  flex-direction: column;
  @apply rounded-[var(--ui-radius-large)];
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel-strong)];
  isolation: isolate;
}

.lib-lightbox-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 20px;
  border-bottom: 1px solid var(--app-border);
}
.lib-lightbox-heading { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.lib-lightbox-title { @apply text-ui-body font-semibold text-(--app-text-strong); }
.lib-lightbox-subtitle { @apply text-ui-caption text-muted-foreground; }
.lib-lightbox-pos {
  margin-right: 8px;
  padding: 1px 8px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-(--app-text-soft); corner-shape: round;
}
.lib-lightbox-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.lib-lightbox-close {
  @apply cursor-pointer;
}
.lib-lightbox-icon-btn {
  width: 32px;
  display: inline-flex;
  @apply cursor-pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}

/* Fullscreen maximize preview overlay. */
.lib-maximize-overlay {
  position: fixed;
  inset: 0;
  z-index: 10300;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.92);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.lib-maximize-close {
  position: absolute;
  top: 18px;
  right: 22px;
  z-index: 2;
  width: 44px;
  display: inline-flex;
  @apply cursor-pointer;
  -webkit-backdrop-filter: none;
  transition: background 0.16s ease, border-color 0.16s ease, transform 0.16s ease;
}
.lib-maximize-close:hover {
  transform: scale(1.05);
}
.lib-maximize-preview {
  width: calc(100vw - 96px);
  height: calc(100vh - 96px);
  max-width: none;
  max-height: none;
  @apply rounded-md;
  overflow: hidden;
}

.lib-lightbox-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  gap: 20px;
  padding: 20px;
  overflow: hidden;
}

.lib-lightbox-preview {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.lib-meta {
  min-width: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  @apply text-ui-caption;
}
.lib-meta-row { display: flex; justify-content: space-between; gap: 12px; @apply text-(--app-text-soft); }
.lib-meta-key { @apply text-muted-foreground text-ui-caption; display: flex; align-items: center; gap: 6px; }
.lib-meta-block { display: flex; flex-direction: column; gap: 4px; }
.lib-meta-text {
  margin: 0;
  padding: 8px 10px;
  @apply rounded-sm [background:var(--app-panel-muted)] text-(--app-text-soft);
  white-space: pre-wrap;
  word-break: break-word;
}

.lib-tag-edit-btn {
  @apply cursor-pointer;
}
.lib-tag-edit-btn:hover { @apply text-ui-accent; }
.lib-tag-editor { display: flex; flex-direction: column; gap: 6px; }
.lib-tag-editor-actions { display: flex; gap: 6px; }
.lib-tags-display { display: flex; flex-wrap: wrap; gap: 4px; }
.lib-tag-chip {
  padding: 2px 8px;
  @apply rounded-[999px] [background:var(--app-accent-soft)] text-(--app-text-strong) text-ui-caption; corner-shape: round;
}
.lib-tag-empty { @apply text-ui-caption text-(--app-text-faint); }

.lib-source-row { display: flex; gap: 6px; flex-wrap: wrap; }
.lib-source-thumb { width: 54px; height: 54px; object-fit: cover; @apply rounded-sm; border: 1px solid var(--app-border); }

.lib-lightbox-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }

.lib-extra-asset { display: grid; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); cursor: default; }
.lib-extra-preview { position: relative; min-height: 0; display: grid; place-items: center; overflow: hidden; background: var(--ui-content-surface); }
.lib-extra-preview:focus-visible { outline-offset: -2px; }
.lib-media-play { position: absolute; right: 8px; bottom: 8px; display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: rgba(15, 23, 42, 0.78); color: #fff; }
.lib-extra-footer { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-height: 28px; padding: 2px 4px; background: var(--ui-surface); color: var(--ui-ink); @apply text-ui-caption; }
.lib-extra-footer > span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.lib-extra-actions { display: flex; gap: 2px; }
.lib-extra-actions > button { width: 22px; height: 22px; }
.lib-audio-icon { font-size: 32px; color: var(--ui-muted); }

.lib-media-lightbox .lib-lightbox-title, .lib-media-lightbox .lib-lightbox-subtitle { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.lib-media-lightbox.lib-audio-lightbox { width: min(560px, 100%); height: auto; }
.lib-media-stage { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; padding: 16px; background: var(--ui-content-surface); }
.lib-media-stage > :is(video, img) { width: 100%; height: 100%; min-height: 0; object-fit: contain; }
.lib-media-error { margin: 0; color: var(--ui-muted); text-align: center; }
.lib-audio-player { display: grid; width: 100%; justify-items: center; gap: 16px; padding-block: 12px; }
.lib-audio-player audio { width: 100%; }


/* The full library has room for landscape previews and a distinct caption.
   The embedded picker keeps its smaller square grid and compact controls. */
.asset-browser { container: assets / inline-size; gap: 18px; }
.library-overview h2 { display: flex; align-items: center; gap: 9px; margin: 0; font-size: 21px; font-weight: 620; letter-spacing: -.025em; }
.library-overview h2 span { color: var(--ui-muted); font-size: 14px; font-weight: 450; }
.library-overview button { height: 34px; gap: 7px; }
.library-overview .lib-collect { color: var(--ui-accent-ink); background: var(--studio-selection); }
.library-overview .lib-collect:hover { background: color-mix(in srgb, var(--ui-accent-ink) 12%, var(--studio-selection)); }
.lib-collected svg { width: 14px; height: 14px; }
.asset-filters, .asset-tools { display: flex; gap: 5px; align-items: center; min-width: 0; flex-wrap: wrap; }
.asset-browser .lib-breadcrumb { gap: 10px; }
.asset-browser .asset-filters button, .asset-browser .lib-select-all { background: transparent; color: var(--ui-muted); gap: 7px; font-weight: 500; height: 32px; }
.asset-browser .asset-filters button:hover, .asset-browser .lib-select-all:hover { background: var(--ui-hover); color: var(--ui-ink); }
.asset-browser .lib-breadcrumb [aria-pressed=true] { background: var(--studio-selection); color: var(--ui-accent-ink); font-weight: 600; }
.asset-filters small { font-size: 11px; font-weight: 450; font-variant-numeric: tabular-nums; }
.asset-browser .lib-crumb-current { max-width: 175px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.asset-tools { margin-left: auto; flex-wrap: nowrap; }
.asset-tools .studio-search { width: clamp(210px, 24cqw, 320px); }
.asset-tools .lib-search { width: 100%; min-width: 0; }
.asset-browser .lib-empty { min-height: 82%; justify-content: center; color: var(--ui-muted); gap: 10px; }
.asset-browser .lib-empty p { font-size: 17px; font-weight: 600; color: var(--ui-ink); }
.asset-browser .lib-empty span { font-size: 13px; }
.asset-browser .lib-empty .lib-actions { margin-top: 10px; justify-content: center; }
.library-symbol { display: grid; place-items: center; width: 64px; height: 64px; margin-bottom: 10px; border-radius: 18px; color: var(--ui-accent-ink); background: var(--studio-selection); }
.library-symbol svg { width: 30px; height: 30px; stroke-width: 1.5; }
.asset-browser .lib-grid-viewport { padding-bottom: 24px; }
.asset-browser .lib-cell { border: 1px solid var(--ui-stroke); border-radius: 12px; background: var(--ui-surface); }
.asset-browser .lib-cell:hover { border-color: var(--app-border-strong); box-shadow: 0 3px 12px #141b3512; transform: none; }
.asset-browser .lib-cell:focus-visible, .asset-browser .lib-card.selected, .asset-browser .lib-folder-card:is(.editing,.drag-over) { border-color: var(--ui-accent-ink); outline: 1px solid var(--ui-accent-ink); outline-offset: -2px; }
.asset-browser .lib-folder-cover { height: calc(100% - 40px); background: var(--ui-content-inset); padding: 12px; gap: 4px; grid-template: repeat(2, minmax(0, 1fr)) / repeat(2,minmax(0,1fr)); }
.asset-browser .lib-folder-cover img { min-width: 0; min-height: 0; }
.asset-browser .lib-folder-cover img:first-child:nth-last-child(-n+3) { grid-row: 1 / -1; }
.asset-browser .lib-folder-cover img:first-child:nth-last-child(2) + img { grid-row: 1 / -1; }
.asset-browser .lib-folder-cover img:first-child:nth-last-child(1) { grid-column: 1 / -1; }
.asset-browser .lib-folder-cover-empty { color: var(--ui-accent-ink); opacity: 1; }
.asset-browser .lib-folder-cover-empty :deep(svg), .asset-browser .lib-audio-icon :deep(svg) { width: 34px; height: 34px; stroke-width: 1.5; }
.asset-browser .lib-card > .lib-thumb { height: calc(100% - 40px); }
.asset-browser .lib-badge { top: 9px; left: 9px; border-radius: 5px; background: #0b1024a8; backdrop-filter: blur(10px); font-size: 11px; }
.asset-browser .lib-folder-badge { display: none; }
.asset-browser :is(.lib-extra-footer, .lib-card-caption, .lib-folder-meta) { display: flex; align-items: center; justify-content: space-between; gap: 6px; height: 40px; padding: 4px 7px 4px 12px; color: var(--ui-ink); background: var(--ui-surface); font-size: 13px; font-weight: 500; }
.asset-browser .lib-card-caption span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.asset-browser :is(.lib-folder-name,.lib-card-tags) { color: var(--ui-ink); font-size: 13px; }
.asset-browser .lib-folder-num { color: var(--ui-muted); background: var(--ui-field); }
.asset-browser .lib-project-action { flex: none; color: var(--ui-muted); height: 27px; width: 27px; }
.asset-browser .lib-project-action:hover { color: var(--ui-accent-ink); background: var(--studio-selection); }
.lib-extra-preview[data-slot=button] { border: 0; padding: 0; background: var(--ui-field); cursor: pointer; }
.lib-check[data-slot=button] { width: 20px; height: 20px; padding: 0; border-radius: 6px; background: #15182942; border: 1.5px solid #fffe; box-shadow: 0 0 3px #0004; color: #fff; }
.lib-check[data-slot=button]:hover { background: #15182985; }
.lib-check.on[data-slot=button] { background: var(--ui-primary); color: var(--app-on-accent); }
.lib-check[data-slot=button] :deep(svg) { width: 13px; height: 13px; stroke-width: 2.7; }
.asset-browser .lib-check { top: 9px; right: 9px; }
.lib-media-commands { display: flex; align-items: center; justify-content: flex-end; gap: 9px; flex-wrap: wrap; padding: 12px 16px; border-top: 1px solid var(--ui-stroke); }
.lib-media-remove { margin-right: auto; color: var(--app-danger); }
.lib-lightbox { border-radius: 15px; background: var(--ui-surface); box-shadow: var(--ui-shadow-floating); }
.lib-lightbox .lib-lightbox-actions { gap: 9px; padding-top: 14px; border-top: 1px solid var(--ui-stroke); }
.lib-lightbox-overlay::before { background: var(--studio-scrim); backdrop-filter: blur(6px); }
.lib-lightbox-overlay { align-items: center; }
@container assets (max-width: 680px) {
  .asset-tools { flex: 1 1 100%; }
  .asset-tools .studio-search { flex: 1; }
  .asset-browser .lib-breadcrumb { gap: 8px; }
  .asset-browser .asset-filters button { padding-inline: 8px; }
  .library-overview h2 { font-size: 18px; }
}
@container assets (max-width: 435px) {
  .asset-filters small { display: none; }
  .library-overview .lib-actions { gap: 4px; }
  .library-overview button { padding-inline: 7px; }
}

@media (max-width: 980px) {
  .lib-lightbox-body { grid-template-columns: minmax(0, 1fr); overflow: auto; }
  .lib-meta { overflow: visible; }
}

@media (max-width: 720px) {
  .lib-lightbox-overlay { padding: 12px; }
  .lib-lightbox {
    width: min(100vw - 24px, 1320px);
    height: calc(100vh - var(--lib-lightbox-top-offset) - 24px);
  }
  .lib-lightbox-header { align-items: flex-start; }
}
</style>
