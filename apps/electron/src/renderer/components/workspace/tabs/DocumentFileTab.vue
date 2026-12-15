<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import { computed, nextTick, onActivated, onDeactivated, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import DocumentWriting from './DocumentWriting.vue'
import OfficeWorkbench from './OfficeWorkbench.vue'
import OfficeNavigator from './OfficeNavigator.vue'
import OfficeRuler from './OfficeRuler.vue'
import UiInput from '../../ui/input/Input.vue'
import { useOfficeLayout } from './use-office-layout'
import {
  ArrowRight, Check, ChevronLeft, ChevronRight, CircleCheck, Columns2, Eye, FilePenLine, History, Maximize,
  LoaderCircle, Minimize, Minus, PencilLine, Plus, Save, SaveAll, Scan, Trash2, X
} from '@lucide/vue'
import { clearOfficeChanges, hasDraftEdits, revealOfficeItem, sheetTable } from './office-session'
import DocumentRenderHost from '../../chat/blocks/DocumentRenderHost.vue'
import {
  clearWorkspaceDocumentDraft,
  ensureWorkspaceTab,
  getWorkspaceDocumentDraft,
  normalizeDocumentFileKey,
  stageWorkspaceDocumentDraft,
  setWorkspaceTabDirty
} from '../workspace-store'
import type { WorkspaceTabInstance } from '../tab-registry'

type DocumentArtifact = DocumentArtifactDTO
type SelectionRegion = DocumentSelectionDTO
type DocumentSummary = DocumentSummaryDTO

interface HighlightSelectionPayload {
  nodeIds?: string[]
  text: string
  pageIndex?: number
}

const props = defineProps<{
  /** The owning workspace tab; state carries { filePath, fileName }. */
  tab: WorkspaceTabInstance
}>()

const emit = defineEmits<{
  (e: 'insertSelectionTag', tag: string): void
}>()

const { t } = useI18n()

interface DocumentFileSummary {
  artifactId: string | null
  filePath: string
  fileName: string
  fileType: string
  fileSize: number
  selectionCount: number
  status: 'resolving' | 'ready' | 'missing' | 'error'
  error?: string
}

const state = props.tab.state as { filePath?: string; fileName?: string; documentId?: string; ephemeral?: boolean } | undefined
const documentId = (state?.documentId || '').trim()
const filePath = (state?.filePath || '').trim()
const fileName = state?.fileName?.trim() || filePath.split(/[\\/]/).filter(Boolean).pop() || filePath
const spreadsheet = /\.xlsx?$/i.test(filePath || fileName)
const isEphemeralDocument = Boolean(documentId)

const documentSummary = ref<DocumentFileSummary>({
  artifactId: null,
  filePath,
  fileName,
  fileType: 'missing',
  fileSize: 0,
  selectionCount: 0,
  status: 'resolving'
})
const activeArtifact = ref<DocumentArtifact | null>(null)
const activeSelections = ref<SelectionRegion[]>([])
const importError = ref('')
const previewLoading = ref(false)
const isResolving = ref(false)
/** Mirrors onActivated/onDeactivated so cached (KeepAlive) tabs stay passive. */
const isActiveTab = ref(false)

// --- Zoom state: transform-scale the rendered document inside the viewport. ---
const viewportRef = ref<HTMLElement | null>(null)
const canvasRef = ref<HTMLElement | null>(null)
const zoomScale = ref(1)
const ZOOM_MIN = 0.25
const ZOOM_MAX = 4
const ZOOM_STEP = 1.2

const SELECTION_COLORS = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16']
let colorIndex = 0
let resolveToken = 0

const selectedDocument = computed<DocumentFileSummary | null>(() => (
  documentSummary.value.status === 'resolving' ? null : documentSummary.value
))

const zoomPercent = computed(() => `${Math.round(zoomScale.value * 100)}%`)
// Anchor zoom-in at the top-left so the overflow stays reachable by scrolling;
// zoom-out keeps the top-center anchor so the shrunken page stays centered.
const canvasStyle = computed(() => officeKind.value || managed.value ? {} : ({
  transform: `scale(${zoomScale.value})`,
  transformOrigin: zoomScale.value > 1 ? '0 0' : '50% 0'
}))

const hasRenderableDocument = computed(() => (
  (documentSummary.value.status === 'ready' && Boolean(activeArtifact.value)) ||
  Boolean(draft.value && draftArtifact.value)
))

function clampZoom (value: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * 100) / 100))
}

function zoomIn (): void {
  zoomScale.value = clampZoom(zoomScale.value * ZOOM_STEP)
}

function zoomOut (): void {
  zoomScale.value = clampZoom(zoomScale.value / ZOOM_STEP)
}

function zoomReset (): void {
  zoomScale.value = 1
}

/** Fits the document to the viewport width; PDF pages are measured directly. */
async function zoomFit (): Promise<void> {
  if (documentSummary.value.fileType !== 'pdf') {
    zoomReset()
    return
  }

  await nextTick()
  const viewport = viewportRef.value
  if (!viewport) return

  const page = canvasRef.value?.querySelector<HTMLElement>('.pdfViewer .page')
  const contentWidth = page?.offsetWidth || 0
  if (!contentWidth) {
    zoomScale.value = 1
    return
  }

  const available = Math.max(120, viewport.clientWidth - 32)
  zoomScale.value = clampZoom(available / contentWidth)
  await nextTick()
  viewport.scrollTo({ left: 0, top: 0 })
}

function nextColor (): string {
  const color = SELECTION_COLORS[colorIndex % SELECTION_COLORS.length]
  colorIndex++
  return color
}

function isMissingFileError (message: string): boolean {
  const normalized = message.toLowerCase()
  return normalized.includes('enoent')
    || normalized.includes('no such file')
    || message.includes('路径不是一个文件')
    || message.includes('不存在')
    || message.includes('找不到')
}

async function listImportedDocumentSummaries (): Promise<DocumentSummary[]> {
  if (!window.electronAPI?.listDocuments) return []
  try {
    return await window.electronAPI.listDocuments() as DocumentSummary[]
  } catch {
    return []
  }
}

async function ensurePreviewForArtifact (artifactId: string): Promise<void> {
  if (!window.electronAPI?.ensureDocumentRenderPreview) return

  try {
    const artifact = await window.electronAPI.ensureDocumentRenderPreview(artifactId) as DocumentArtifact | null
    if (artifact && activeArtifact.value?.id === artifactId) {
      activeArtifact.value = artifact
    }
  } catch (error) {
    console.error('[document-file-tab] Failed to prepare preview:', error)
  }
}

async function loadSelectionsForArtifact (artifactId: string): Promise<void> {
  if (!window.electronAPI?.getDocumentSelections) {
    activeSelections.value = []
    return
  }
  activeSelections.value = await window.electronAPI.getDocumentSelections(artifactId) as SelectionRegion[]
}

async function loadSelectedArtifact (artifactId: string | null): Promise<void> {
  if (!artifactId || !window.electronAPI?.getDocument) {
    activeArtifact.value = null
    activeSelections.value = []
    return
  }

  previewLoading.value = true
  try {
    activeArtifact.value = await window.electronAPI.getDocument(artifactId) as DocumentArtifact | null
    if (!activeArtifact.value) {
      activeSelections.value = []
      return
    }

    await loadSelectionsForArtifact(artifactId)
    if (!activeArtifact.value.render || activeArtifact.value.render.status !== 'ready') {
      void ensurePreviewForArtifact(artifactId)
    }
  } catch (error) {
    console.error('[document-file-tab] Failed to load artifact:', error)
    activeArtifact.value = null
    activeSelections.value = []
  } finally {
    previewLoading.value = false
  }
}

/**
 * Resolves this tab's file into an imported artifact, importing it when the
 * store has not seen the path yet. Runs only while the tab is active; the
 * token discards stale resolutions after conversation switches.
 */
async function resolveDocumentArtifact (): Promise<void> {
  if (!documentId && !filePath) return
  const token = ++resolveToken
  isResolving.value = true
  importError.value = ''

  try {
    if (documentId) {
      if (!window.electronAPI?.getDocument) {
        documentSummary.value = {
          artifactId: null,
          filePath: '',
          fileName,
          fileType: 'error',
          fileSize: 0,
          selectionCount: 0,
          status: 'error',
          error: t('chatUi.inMemoryDocumentExpired')
        }
        return
      }
      const artifact = await window.electronAPI.getDocument(documentId) as DocumentArtifact | null
      if (token !== resolveToken) return
      if (!artifact) {
        documentSummary.value = {
          artifactId: null,
          filePath: '',
          fileName,
          fileType: 'missing',
          fileSize: 0,
          selectionCount: 0,
          status: 'missing',
          error: t('chatUi.inMemoryDocumentExpired')
        }
        return
      }
      documentSummary.value = {
        artifactId: artifact.id,
        filePath: artifact.filePath,
        fileName: artifact.fileName || fileName,
        fileType: artifact.fileType,
        fileSize: artifact.fileSize,
        selectionCount: 0,
        status: 'ready'
      }
      await loadSelectedArtifact(artifact.id)
      return
    }

    let summaries = await listImportedDocumentSummaries()
    let summary = summaries.find(item => normalizeDocumentFileKey(item.filePath) === normalizeDocumentFileKey(filePath))

    if (!summary && window.electronAPI?.importDocument) {
      try {
        await window.electronAPI.importDocument(filePath)
        summaries = await listImportedDocumentSummaries()
        summary = summaries.find(item => normalizeDocumentFileKey(item.filePath) === normalizeDocumentFileKey(filePath))
      } catch (error) {
        const message = (error as Error).message || t('chatUi.importFailed')
        documentSummary.value = {
          artifactId: null,
          filePath,
          fileName,
          fileType: isMissingFileError(message) ? 'missing' : 'error',
          fileSize: 0,
          selectionCount: 0,
          status: isMissingFileError(message) ? 'missing' : 'error',
          error: isMissingFileError(message) ? t('chatUi.sourceFileMissingReadd') : message
        }
        return
      }
    }

    if (token !== resolveToken) return

    if (!summary) {
      documentSummary.value = {
        artifactId: null,
        filePath,
        fileName,
        fileType: 'missing',
        fileSize: 0,
        selectionCount: 0,
        status: 'missing',
        error: t('chatUi.sourceFileMissingReadd')
      }
      return
    }

    documentSummary.value = {
      artifactId: summary.id,
      filePath: summary.filePath,
      fileName: summary.fileName || fileName,
      fileType: summary.fileType,
      fileSize: summary.fileSize,
      selectionCount: summary.selectionCount,
      status: 'ready'
    }
    await loadSelectedArtifact(summary.id)
    void registerFileWatch()
  } finally {
    if (token === resolveToken) isResolving.value = false
  }
}

async function refreshSelectionCount (): Promise<void> {
  if (!filePath || documentSummary.value.status !== 'ready') return
  const summaries = await listImportedDocumentSummaries()
  const summary = summaries.find(item => normalizeDocumentFileKey(item.filePath) === normalizeDocumentFileKey(filePath))
  if (summary && documentSummary.value.artifactId === summary.id) {
    documentSummary.value = { ...documentSummary.value, selectionCount: summary.selectionCount }
  }
}

function formatSelectionLabel (text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return t('chatUi.selectionLabel', { index: activeSelections.value.length + 1 })
  return normalized.length > 24 ? `${normalized.slice(0, 24)}…` : normalized
}

function normalizeSelectionText (text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

function tokenizeSelectionText (text: string): string[] {
  return normalizeSelectionText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(token => token.length >= 2)
}

function collectAllNodes (nodes: DocumentNodeDTO[]): DocumentNodeDTO[] {
  const result: DocumentNodeDTO[] = []
  const walk = (list: DocumentNodeDTO[]) => {
    for (const node of list) {
      result.push(node)
      if (node.children?.length) {
        walk(node.children)
      }
    }
  }
  walk(nodes)
  return result
}

function scoreNodeTextMatch (nodeText: string, normalizedExcerpt: string, excerptTokens: Set<string>): number {
  const normalizedNode = normalizeSelectionText(nodeText)
  if (!normalizedNode) return 0
  if (normalizedNode.includes(normalizedExcerpt)) return 1
  if (normalizedExcerpt.includes(normalizedNode) && normalizedNode.length >= 12) return 0.92

  const nodeTokens = tokenizeSelectionText(normalizedNode)
  if (nodeTokens.length === 0 || excerptTokens.size === 0) return 0

  let overlap = 0
  for (const token of nodeTokens) {
    if (excerptTokens.has(token)) overlap++
  }

  return overlap / Math.max(1, Math.min(nodeTokens.length, excerptTokens.size))
}

function resolveSelectionNodeIds (excerpt: string, pageIndex?: number): string[] {
  return resolveNodeIdsInArtifact(activeArtifact.value, excerpt, pageIndex)
}

function resolveNodeIdsInArtifact (artifact: DocumentArtifact | null, excerpt: string, pageIndex?: number): string[] {
  if (!artifact) return []

  const normalizedExcerpt = normalizeSelectionText(excerpt)
  if (!normalizedExcerpt) return []
  const excerptTokens = new Set(tokenizeSelectionText(excerpt))

  const searchNodes = (pageFilter?: number) => collectAllNodes(artifact.nodes)
    .filter(node => !pageFilter || node.pageIndex === pageFilter)
    .map(node => ({ node, score: scoreNodeTextMatch(node.text, normalizedExcerpt, excerptTokens) }))
    .filter(candidate => candidate.score >= 0.45)
    .sort((left, right) => right.score - left.score || left.node.text.length - right.node.text.length)
    .slice(0, 12)
    .map(candidate => candidate.node.id)

  const pageMatches = pageIndex ? searchNodes(pageIndex) : []
  if (pageMatches.length > 0) return pageMatches
  return searchNodes()
}

function sameSelection (nodeIds: string[], excerpt: string): SelectionRegion | undefined {
  const normalized = [...new Set(nodeIds)].sort()
  const normalizedExcerpt = excerpt.replace(/\s+/g, ' ').trim()
  return activeSelections.value.find(selection => {
    if (selection.nodeIds.length !== normalized.length) return false
    const existing = [...selection.nodeIds].sort()
    if (!existing.every((nodeId, index) => nodeId === normalized[index])) return false
    const existingExcerpt = selection.excerpt?.replace(/\s+/g, ' ').trim() || ''
    return existingExcerpt === normalizedExcerpt
  })
}

function buildSelectionTag (selection: SelectionRegion): string {
  const safeLabel = selection.label.replace(/[\[\]]/g, '').trim() || t('chatUi.documentTagFallback')
  return `[[doc:${selection.id}|${safeLabel}]]`
}

/** Full excerpt shown in the hover tooltip; falls back to the label text. */
function getSelectionTooltip (selection: SelectionRegion): string {
  const excerpt = selection.excerpt?.replace(/\s+/g, ' ').trim() || ''
  return excerpt || selection.label
}

function insertSelectionTag (selection: SelectionRegion): void {
  emit('insertSelectionTag', buildSelectionTag(selection))
}

async function handleHighlightSelection (payload: HighlightSelectionPayload): Promise<void> {
  const artifactId = documentSummary.value.artifactId
  if (!window.electronAPI?.createDocumentSelection || !activeArtifact.value || !artifactId) return
  const nodeIds = Array.from(new Set(payload.nodeIds?.length ? payload.nodeIds : resolveSelectionNodeIds(payload.text, payload.pageIndex)))
  const existing = sameSelection(nodeIds, payload.text)
  if (existing) return insertSelectionTag(existing)
  try {
    importError.value = ''
    const region = await window.electronAPI.createDocumentSelection({
      artifactId,
      nodeIds,
      label: formatSelectionLabel(payload.text),
      color: nextColor(),
      excerpt: payload.text
    })
    if (isActiveTab.value && artifactId === activeArtifact.value?.id) insertSelectionTag(region)
    await loadSelectionsForArtifact(artifactId)
    await refreshSelectionCount()
  } catch {
    importError.value = t('chatUi.docQuoteError')
  }
}

async function removeSelection (regionId: string): Promise<void> {
  const artifactId = documentSummary.value.artifactId
  if (!window.electronAPI?.removeDocumentSelection || !activeArtifact.value || !artifactId) return
  await window.electronAPI.removeDocumentSelection(regionId)
  await loadSelectionsForArtifact(artifactId)
  await refreshSelectionCount()
}

async function openOriginalFile (): Promise<void> {
  if (isEphemeralDocument || !activeArtifact.value || !window.electronAPI?.openDocumentOriginal) return
  importError.value = ''
  try {
    const result = await window.electronAPI.openDocumentOriginal(activeArtifact.value.id)
    if (!result.success) importError.value = t('chatUi.openOriginalFileFailed', { message: result.error || 'unknown error' })
  } catch (error) {
    importError.value = t('chatUi.openOriginalFileFailed', { message: (error as Error).message })
  }
}

async function copyFilePath (): Promise<void> {
  if (!filePath) return
  try {
    await navigator.clipboard.writeText(filePath)
  } catch {
    // Clipboard writes can fail without permissions; the action is best-effort.
  }
}

// ---------------------------------------------------------------------------
// AI draft preview (draft state owned by the Rust harness; UI mirrors it)
// ---------------------------------------------------------------------------

// Keep the last reviewed copy on disk until a new revision has been staged.
// Only this tab hides the banner while the user is revising that copy.
const resumedPath = ref<string>()
const draft = computed(() => {
  const pending = filePath ? getWorkspaceDocumentDraft(filePath) : null
  return pending && pending.draftPath !== resumedPath.value ? pending : null
})
const draftArtifact = ref<DocumentArtifact | null>(null)
const officeSurface = shallowRef<HTMLElement | null>(null)
const officeEditing = ref(false)
const officePending = ref(0)
const workbenchRoot = ref<HTMLElement>()
const officeEditor = ref<InstanceType<typeof OfficeWorkbench>>()
const renderHost = ref<InstanceType<typeof DocumentRenderHost>>()
const fullScreen = ref(false)
const {
  kind: officeKind, selectedIndex, sections, navVisible, canNavigate, compact, layoutStyle, showRuler,
  navigate, step, keydown: onStageKeydown, setNav
} = useOfficeLayout(officeSurface, viewportRef, zoomScale)
const sheetCount = computed(() => officeSurface.value?.querySelectorAll('.wb-xlsx-pane').length || 0)
const managed = computed(() => {
  const render = previewArtifact.value?.render
  return render?.status === 'ready' && ['pdf', 'image', 'markdown', 'workbook'].includes(render.kind)
})
const editorDirty = ref(false)
const unsaved = computed(() => editorDirty.value || (officePending.value > 0 && !draft.value))
watch(unsaved, dirty => setWorkspaceTabDirty(props.tab.id, dirty), { flush: 'sync' })
onBeforeUnmount(() => setWorkspaceTabDirty(props.tab.id, false))
const legacyTarget = computed(() => ({ doc: 'DOCX', ppt: 'PPTX', xls: 'XLSX' } as Record<string, string>)[fileName.split('.').pop()?.toLowerCase() || ''])

function openCopy (path: string): void {
  const name = path.split(/[\\/]/).pop() || path
  const opened = ensureWorkspaceTab('document', { filePath: path, fileName: name })
  if (opened) opened.tab.title = name
}

const characterCount = computed(() => previewArtifact.value?.plainText?.replace(/\s/g, '').length ?? 0)
const officeMode = computed(() => comparingOriginal.value ? 'officeCompareSource' : draft.value ? 'officeReviewBadge'
  : officePending.value ? 'officeUnsaved' : officeEditing.value ? 'officeEditing' : 'officeViewing')
const confirmingDiscard = ref(false)
function syncFullScreen () {
  fullScreen.value = Boolean(workbenchRoot.value && document.fullscreenElement === workbenchRoot.value)
}
async function toggleFullScreen () {
  if (fullScreen.value) await document.exitFullscreen()
  else await workbenchRoot.value?.requestFullscreen()
}
watch(workbenchRoot, (root, _, cleanup) => {
  if (!root) return
  document.addEventListener('fullscreenchange', syncFullScreen)
  cleanup(() => document.removeEventListener('fullscreenchange', syncFullScreen))
})
const officeKey = computed(() => JSON.stringify([filePath || activeArtifact.value?.id, activeArtifact.value?.sourceSha256]))
const canResumeDraft = computed(() => !!draft.value?.manual && hasDraftEdits(officeKey.value, draft.value.draftPath))
const comparingOriginal = ref(false)
function onOfficeDraft (payload: DocumentDraftPayloadDTO) {
  resumedPath.value = undefined
  stageWorkspaceDocumentDraft({ ...payload, filePath })
}
const draftBusy = ref(false)
const draftError = ref('')
const draftNotice = ref('')
let draftToken = 0

/** The tab previews the draft while one is pending, otherwise the original. */
const previewArtifact = computed(() => (draft.value && !comparingOriginal.value ? draftArtifact.value : activeArtifact.value))

// --- Draft change list / highlight / data-loss confirm -----------------------

const draftChanges = computed(() => draft.value?.changes ?? null)
const draftChangesCounts = computed(() => draftChanges.value?.counts ?? null)
const draftDataLoss = computed(() => draft.value?.dataLossRisk ?? null)
const draftSummary = computed(() => draft.value?.summary?.trim() || '')
const draftChangesExpanded = ref(false)
const activeChangeKey = ref(-1)
const confirmingDataLoss = ref(false)
let confirmingDataLossTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 高亮：把变更条目解析为草稿预览节点（新增/修改匹配 after 文本，删除匹配
 * before），以临时 selection 形式注入渲染宿主，不落 selection 存储。
 */
const previewSelections = computed<SelectionRegion[]>(() => {
  if (!draft.value || !draftArtifact.value || activeChangeKey.value < 0) {
    return activeSelections.value
  }
  const change = draftChanges.value?.items[activeChangeKey.value]
  if (!change) return activeSelections.value

  const anchorText = change.kind === 'delete' ? change.before : (change.after || change.before)
  const nodeIds = anchorText
    ? resolveNodeIdsInArtifact(draftArtifact.value, anchorText, change.pageIndex)
    : []
  if (nodeIds.length === 0) return activeSelections.value

  const color = change.kind === 'insert' ? '#10b981' : change.kind === 'delete' ? '#ef4444' : '#f59e0b'
  return [
    ...activeSelections.value,
    {
      id: `draft-change-${activeChangeKey.value}`,
      artifactId: draftArtifact.value.id,
      nodeIds,
      label: anchorText?.slice(0, 24) || change.kind,
      color,
      excerpt: anchorText || undefined,
      createdAt: ''
    } as SelectionRegion
  ]
})

function toggleChangeHighlight (index: number): void {
  activeChangeKey.value = activeChangeKey.value === index ? -1 : index
  revealDraftChange()
}

function revealDraftChange (): void {
  const surface = officeSurface.value
  if (!surface) return
  surface.querySelector('.office-match')?.classList.remove('office-match')
  const change = draftChanges.value?.items[activeChangeKey.value]
  if (!change) return
  let element: HTMLElement | null | undefined
  if (change.sheet && change.address && /^[A-Z]+[0-9]+$/.test(change.address)) {
    element = sheetTable(surface, change.sheet)?.querySelector<HTMLElement>(`[data-office-cell="${change.address}"]`)
  } else {
    const scope = surface.querySelector<HTMLElement>(`[data-office-slide="${change.pageIndex}"]`) ?? surface
    const text = (comparingOriginal.value ? change.before : change.after)?.trim()
    if (text) element = Array.from(scope.querySelectorAll<HTMLElement>('[data-office-paragraph]')).find(
      el => el.textContent?.trim().includes(text)
    )
    if (!element && change.opIndex != null) element = scope.querySelector<HTMLElement>(`[data-office-paragraph="${change.opIndex}"]`)
  }
  if (element) {
    element.classList.add('office-match')
    revealOfficeItem(surface, element)
  }
}

watch(officeSurface, revealDraftChange, { flush: 'post' })

function resetDraftDecisionState (): void {
  confirmingDiscard.value = false
  draftChangesExpanded.value = false
  activeChangeKey.value = -1
  confirmingDataLoss.value = false
  if (confirmingDataLossTimer) {
    clearTimeout(confirmingDataLossTimer)
    confirmingDataLossTimer = null
  }
}

/** 丢失风险下的两步确认：第一次点击只亮起确认态，几秒后自动回落。 */
function requestApplyDraft (): void {
  if (draftDataLoss.value && !confirmingDataLoss.value) {
    confirmingDataLoss.value = true
    if (confirmingDataLossTimer) clearTimeout(confirmingDataLossTimer)
    confirmingDataLossTimer = setTimeout(() => {
      confirmingDataLoss.value = false
      confirmingDataLossTimer = null
    }, 6000)
    return
  }
  resetDraftDecisionState()
  void applyDraftToSource()
}

const draftTimeLabel = computed(() => {
  if (!draft.value) return ''
  const date = new Date(draft.value.createdAt)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
})

watch(draft, (value) => {
  const token = ++draftToken
  comparingOriginal.value = false
  if (value) draftNotice.value = ''
  resetDraftDecisionState()
  if (value && (workbenchRoot.value?.clientWidth ?? 0) >= 860) draftChangesExpanded.value = true
  if (!value) {
    draftError.value = ''
    const staleId = draftArtifact.value?.id
    draftArtifact.value = null
    if (staleId) void window.electronAPI?.removeDocument(staleId).catch(() => {})
    return
  }

  void (async () => {
    const api = window.electronAPI
    if (!api?.importDocument) {
      draftError.value = t('chatUi.documentDraftLoadFailed')
      return
    }
    draftError.value = ''
    const previousDraftId = draftArtifact.value?.id
    draftArtifact.value = null
    try {
      const { artifact } = await api.importDocument(value.draftPath)
      if (token !== draftToken) {
        void api.removeDocument(artifact.id).catch(() => {})
        return
      }
      draftArtifact.value = artifact
      if (previousDraftId && previousDraftId !== artifact.id && api.removeDocument) {
        // Draft re-imports are throwaway workbench entries; drop the stale one.
        void api.removeDocument(previousDraftId).catch(() => {})
      }
      if (!artifact.render || artifact.render.status !== 'ready') {
        const updated = await api.ensureDocumentRenderPreview(artifact.id)
        if (token === draftToken && updated) draftArtifact.value = updated
      }
    } catch (error) {
      if (token !== draftToken) return
      draftArtifact.value = null
      draftError.value = (error as Error).message || t('chatUi.documentDraftLoadFailed')
    }
  })()
}, { immediate: true })

async function applyDraftToSource (): Promise<void> {
  const current = draft.value
  if (!current || draftBusy.value || !window.electronAPI?.applyDocumentDraft) return
  draftBusy.value = true
  draftError.value = ''
  draftNotice.value = ''
  diskSuppressUntil = Date.now() + DISK_SUPPRESS_MS
  try {
    await window.electronAPI.applyDocumentDraft({
      artifactId: current.artifactId,
      draftPath: current.draftPath,
      sourceSha256: current.sourceSha256
    })
    if (current.manual) clearOfficeChanges(officeKey.value)
    clearWorkspaceDocumentDraft(filePath)
    draftNotice.value = t('chatUi.documentDraftApplied')
    diskChange.value = null
    const { artifact } = await window.electronAPI.refreshDocumentFromDisk(filePath)
    activeSelections.value = []
    if (artifact) {
      activeArtifact.value = artifact
      documentSummary.value = {
        ...documentSummary.value,
        artifactId: artifact.id,
        fileType: artifact.fileType,
        fileSize: artifact.fileSize,
        status: 'ready',
        error: undefined
      }
    }
  } catch (error) {
    const message = (error as Error).message || t('chatUi.documentDraftActionFailed')
    if (draft.value) draftError.value = message
    else importError.value = message
  } finally {
    draftBusy.value = false
  }
}

async function saveDraftAsCopy (): Promise<void> {
  const current = draft.value
  if (!current || draftBusy.value || !window.electronAPI?.saveDocumentDraftAs) return
  draftBusy.value = true
  draftError.value = ''
  draftNotice.value = ''
  diskSuppressUntil = Date.now() + DISK_SUPPRESS_MS
  try {
    const result = await window.electronAPI.saveDocumentDraftAs({
      artifactId: current.artifactId,
      draftPath: current.draftPath,
      defaultName: fileName
    })
    if (!result.canceled && result.filePath) {
      if (current.manual) clearOfficeChanges(officeKey.value)
      clearWorkspaceDocumentDraft(filePath)
      draftNotice.value = t('chatUi.documentDraftSavedAs')
      openCopy(result.filePath)
    }
  } catch (error) {
    draftError.value = (error as Error).message || t('chatUi.documentDraftActionFailed')
  } finally {
    draftBusy.value = false
  }
}

async function discardDraft (): Promise<void> {
  const current = draft.value
  if (!current || draftBusy.value || !window.electronAPI?.discardDocumentDraft) return
  draftBusy.value = true
  draftError.value = ''
  draftNotice.value = ''
  try {
    await window.electronAPI.discardDocumentDraft(current.artifactId, current.draftPath)
    if (current.manual) clearOfficeChanges(officeKey.value)
    clearWorkspaceDocumentDraft(filePath)
  } catch (error) {
    draftError.value = (error as Error).message || t('chatUi.documentDraftActionFailed')
  } finally {
    draftBusy.value = false
  }
}

/** Surfaces a pending draft again after an app restart / conversation switch. */
async function restorePendingDraft (): Promise<void> {
  if (!filePath) return
  if (!window.electronAPI?.getDocumentDraft) return
  try {
    const record = await window.electronAPI.getDocumentDraft(filePath)
    if (record && getWorkspaceDocumentDraft(filePath)?.draftPath !== record.draftPath) {
      stageWorkspaceDocumentDraft({ ...record, filePath })
    }
  } catch {
    // Harness unavailable or no draft: silent, the original preview stays.
  }
}

/** Inserts a whole-document reference the chat resolves into full text context. */
function insertDocumentContextTag (): void {
  const artifactId = documentSummary.value.artifactId
  if (!artifactId) return
  const label = (documentSummary.value.fileName || fileName).replace(/[\[\]]/g, '')
  emit('insertSelectionTag', '[[docfile:' + artifactId + '|' + label + ']]')
}

// ---------------------------------------------------------------------------
// Disk staleness（文件在磁盘上被外部修改）+ window focus 草稿恢复
// ---------------------------------------------------------------------------

const DISK_SUPPRESS_MS = 4000
let diskSuppressUntil = 0
const diskChange = ref<DocumentFileChangedDTO | null>(null)
let fileChangedCleanup: (() => void) | null = null

function handleDiskFileChanged (payload: DocumentFileChangedDTO): void {
  if (normalizeDocumentFileKey(payload.filePath) !== normalizeDocumentFileKey(filePath)) return
  // 自身触发的写盘（应用/另存/重载）在抑制窗口内不提示。
  if (Date.now() < diskSuppressUntil) return
  diskChange.value = payload
}

async function registerFileWatch (): Promise<void> {
  if (!filePath || !window.electronAPI?.watchDocumentFile) return
  try {
    await window.electronAPI.watchDocumentFile(filePath)
  } catch {
    // 监听失败不影响预览；外部修改只会在下次打开时被 refresh 发现。
  }
}

async function reloadFromDisk (): Promise<void> {
  if (unsaved.value || !window.electronAPI?.refreshDocumentFromDisk) return
  diskSuppressUntil = Date.now() + DISK_SUPPRESS_MS
  diskChange.value = null
  try {
    const { artifact } = await window.electronAPI.refreshDocumentFromDisk(filePath)
    if (artifact) {
      activeArtifact.value = artifact
      documentSummary.value = {
        ...documentSummary.value,
        artifactId: artifact.id,
        fileType: artifact.fileType,
        fileSize: artifact.fileSize,
        status: 'ready',
        error: undefined
      }
    }
  } catch (error) {
    importError.value = (error as Error).message || ''
  }
}

function dismissDiskChange (): void {
  diskChange.value = null
}

function handleWindowFocus (): void {
  // 草稿通知丢失时的兜底：窗口重新聚焦时按路径补拉待决草稿。
  void restorePendingDraft()
}

watch(
  () => props.tab.state,
  () => {
    // Tab state is written at creation; later external mutations (restore)
    // re-resolve while the tab is active.
    if (isActiveTab.value && !unsaved.value) void resolveDocumentArtifact()
  }
)

// A fresh render invalidates the old fit; return to 100% so the new document
// never appears cropped.
watch(() => documentSummary.value.artifactId, () => {
  zoomScale.value = 1
})

onActivated(() => {
  isActiveTab.value = true
  if (documentSummary.value.status === 'resolving' || !documentSummary.value.artifactId) {
    void resolveDocumentArtifact()
  } else if (filePath) {
    void registerFileWatch()
  }
  void restorePendingDraft()
  window.addEventListener('focus', handleWindowFocus)
  if (!fileChangedCleanup && window.electronAPI?.onDocumentFileChanged) {
    fileChangedCleanup = window.electronAPI.onDocumentFileChanged(handleDiskFileChanged)
  }
})

onDeactivated(() => {
  if (fullScreen.value) void document.exitFullscreen()
  isActiveTab.value = false
  window.removeEventListener('focus', handleWindowFocus)
  fileChangedCleanup?.()
  fileChangedCleanup = null
  diskChange.value = null
  if (filePath && window.electronAPI?.unwatchDocumentFile) {
    void window.electronAPI.unwatchDocumentFile(filePath)
  }
})

onBeforeUnmount(() => {
  isActiveTab.value = false
  window.removeEventListener('focus', handleWindowFocus)
  fileChangedCleanup?.()
  fileChangedCleanup = null
  if (filePath && window.electronAPI?.unwatchDocumentFile) {
    void window.electronAPI.unwatchDocumentFile(filePath)
  }
})

defineExpose({
  openOriginalFile,
  copyFilePath,
  insertDocumentContextTag
})
</script>

<template>
  <div ref="workbenchRoot" class="document-file-tab" :class="{ managed }" :data-office="officeKind" :style="layoutStyle">
    <DocumentWriting v-if="hasRenderableDocument && previewArtifact" :key="previewArtifact.id"
      :root="workbenchRoot" :office="officeEditor" :host="renderHost" :file-type="previewArtifact.fileType"
      @quote="handleHighlightSelection" />
    <OfficeWorkbench
      v-if="!managed && officeSurface && !draft && activeArtifact?.sourceSha256"
      ref="officeEditor"
      :key="JSON.stringify([activeArtifact.id, tab.id, officeKey])"
      :tab-id="tab.id"
      :surface="officeSurface"
      :artifact-id="activeArtifact.id"
      :source-sha256="activeArtifact.sourceSha256"
      :session-key="officeKey"
      :previous-draft-path="resumedPath"
      :selected-index="selectedIndex"
      :can-navigate="canNavigate"
      :nav-visible="navVisible"
      :show-ruler="showRuler"
      @pending="officePending = $event"
      @toggle-nav="setNav(!navVisible)"
      @toggle-ruler="showRuler = !showRuler"
      @navigate="navigate($event)"
      @return-to-draft="resumedPath = undefined"
      @editing="officeEditing = $event"
      @staged="onOfficeDraft"
    />
    <div v-if="draftNotice && !draft" class="doc-saved" role="status">
      <CircleCheck class="size-4" />{{ draftNotice }}
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.officeDismiss')" @click="draftNotice = ''"><X /></UiButton>
    </div>
    <div class="doc-preview-stack">
      <div class="doc-stage">
        <template v-if="!draft && officeSurface && viewportRef && navVisible">
          <UiButton v-if="compact" variant="ghost" size="inline" class="nav-backdrop" :aria-label="t('chatUi.officeNavClose')" @click="setNav(false)" />
          <OfficeNavigator :surface="officeSurface" :viewport="viewportRef" :selected-index="selectedIndex"
            :class="{ floating: compact }" @close="setNav(false)" @navigate="navigate($event, true)" />
        </template>
        <div ref="viewportRef" class="doc-viewport"
          :class="{ 'pdf-active': documentSummary.fileType === 'pdf', 'snap-deck': officeKind === 'slides' && zoomScale <= 1 }"
          :tabindex="officeKind === 'slides' ? 0 : undefined" @keydown="onStageKeydown">
          <OfficeRuler v-if="officeKind === 'word' && officeSurface && viewportRef && showRuler"
            :surface="officeSurface" :viewport="viewportRef" :scale="zoomScale" />
          <div ref="canvasRef" class="doc-canvas" :style="canvasStyle">
            <template v-if="hasRenderableDocument && previewArtifact">
              <div class="doc-paper">
                <DocumentRenderHost
                  ref="renderHost"
                  :tab-id="tab.id"
                  :artifact="previewArtifact"
                  :selections="previewSelections"
                  @surface="officeSurface = $event"
                  @dirty="editorDirty = $event"
                  @open-copy="openCopy"
                  @open-original="openOriginalFile"
                  @highlight-selection="handleHighlightSelection"
                />
              </div>
            </template>

            <div v-else-if="previewLoading || isResolving" class="preview-state-card" role="status">
              <LoaderCircle v-if="spreadsheet" class="size-5 animate-spin" aria-hidden="true" />
              <div class="preview-state-title">{{ t(spreadsheet ? 'chatUi.workbookPageOpening' : 'chatUi.preparingDocumentPreview') }}</div>
              <div class="preview-state-detail">{{ spreadsheet ? fileName : t('chatUi.preparingDocumentPreviewDetail') }}</div>
            </div>

            <div v-else-if="selectedDocument" class="preview-state-card warning" role="alert">
              <FilePenLine class="size-6" />
              <div class="preview-state-title">{{ t(selectedDocument.status === 'missing' ? 'chatUi.documentFileMissing' : 'chatUi.documentUnavailable') }}</div>
              <div class="preview-state-detail">{{ legacyTarget && selectedDocument.status !== 'missing'
                ? t('chatUi.docLegacyHint', { format: legacyTarget }) : selectedDocument.error || t('chatUi.deleteAndReaddDocument') }}</div>
              <div class="preview-state-path">{{ selectedDocument.filePath }}</div>
              <div class="flex justify-center gap-2">
                <UiButton size="sm" @click="resolveDocumentArtifact">{{ t('chatUi.docRetry') }}</UiButton>
                <UiButton v-if="filePath" size="sm" variant="secondary" @click="copyFilePath">{{ t('chatUi.docCopyPath') }}</UiButton>
              </div>
            </div>

            <div v-else class="preview-state-card">
              <div class="preview-state-title">{{ fileName }}</div>
              <div class="preview-state-detail">{{ $t('chatUi.preparingDocumentPreviewDetail') }}</div>
            </div>
          </div>
        </div>

        <aside v-if="draft && draftChangesExpanded && draftChanges?.items.length" class="doc-draft-change-list" :aria-label="t('chatUi.officeReviewDetails')">
          <header class="doc-review-heading">
            <History class="size-4" />{{ t('chatUi.officeReviewDetails') }}
            <UiButton size="icon-xs" variant="ghost" class="ml-auto" :aria-label="t('chatUi.officeDismiss')" @click="draftChangesExpanded = false"><X /></UiButton>
          </header>
          <div class="doc-review-items">
            <UiButton v-for="(item, index) in draftChanges.items" :key="index" variant="ghost" size="row"
              class="doc-draft-change-item" :aria-pressed="activeChangeKey === index" @click="toggleChangeHighlight(index)">
              <span class="doc-change-meta">
                <span class="doc-change-kind" :class="item.kind">{{ t('chatUi.documentDraftChange_' + item.kind) }}</span>
                <span v-if="item.sheet">{{ item.sheet }} · {{ item.address }}</span>
                <span v-else-if="officeKind === 'slides' && item.pageIndex">{{ t('chatUi.officeSlide', { n: item.pageIndex }) }}</span>
                <span class="ml-auto tabular-nums">{{ index + 1 }}</span>
              </span>
              <span class="doc-change-body">
                <del v-if="item.before">{{ item.before }}</del>
                <ArrowRight v-if="item.before && item.after" class="size-3" />
                <ins v-if="item.after">{{ item.after }}</ins>
                <span v-if="!item.before && !item.after">{{ item.anchor }}</span>
              </span>
            </UiButton>
            <div v-if="draftChanges.truncated" class="p-3">{{ t('chatUi.documentDraftChangesTruncated') }}</div>
          </div>
        </aside>
      </div>

      <details v-if="activeSelections.length" class="doc-excerpts">
        <summary>{{ t('chatUi.docQuoteSelection') }} · {{ activeSelections.length }}</summary>
        <div v-for="selection in activeSelections" :key="selection.id">
          <UiButton size="xs" variant="ghost" :title="getSelectionTooltip(selection)" @click="insertSelectionTag(selection)">
            <span class="truncate">{{ getSelectionTooltip(selection) }}</span>
          </UiButton>
          <UiButton size="icon-xs" variant="ghost" :aria-label="t('chatUi.deleteTag')" @click="removeSelection(selection.id)"><X /></UiButton>
        </div>
      </details>
      <div v-if="importError" class="doc-context-error" role="alert">{{ importError }}</div>

      <!-- Disk staleness: the file changed outside the draft flow. -->
      <div v-if="diskChange" class="doc-stale-banner" role="alert">
        <span class="doc-stale-text">{{ $t('chatUi.documentFileChangedBanner') }}</span>
        <UiButton variant="default" size="sm" class="doc-stale-btn primary" type="button" :disabled="unsaved" @click="reloadFromDisk">
          {{ $t('chatUi.documentFileChangedReload') }}
        </UiButton>
        <UiButton variant="secondary" size="sm" class="doc-stale-btn" type="button" @click="dismissDiskChange">
          {{ $t('chatUi.documentFileChangedDismiss') }}
        </UiButton>
      </div>

      <div v-if="draft" class="doc-draft-banner">
        <div class="doc-draft-head">
          <span class="doc-draft-badge"><FilePenLine class="size-4" />{{ t(draft.manual ? 'chatUi.officeReviewBadge' : 'chatUi.documentDraftBadge') }}</span>
          <span class="doc-draft-meta">{{ t(comparingOriginal ? 'chatUi.officeOriginal' : draft.manual ? 'chatUi.officeReviewMeta' : 'chatUi.documentDraftMeta') }}<template v-if="draftTimeLabel"> · {{ draftTimeLabel }}</template></span>
          <UiButton v-if="draftChangesCounts?.total" variant="ghost" size="xs" class="doc-draft-changes-toggle"
            :title="t('chatUi.documentDraftChangesSummary', draftChangesCounts)" :aria-expanded="draftChangesExpanded" @click="draftChangesExpanded = !draftChangesExpanded">
            <History />{{ t('chatUi.officeChangeCount', { count: draftChangesCounts.total }) }}
          </UiButton>
          <UiButton variant="ghost" size="xs" class="doc-draft-compare" :aria-pressed="comparingOriginal" @click="comparingOriginal = !comparingOriginal">
            <Columns2 />{{ t(comparingOriginal ? 'chatUi.officeShowDraft' : 'chatUi.officeCompare') }}
          </UiButton>
        </div>
        <div v-if="draftSummary" class="doc-draft-summary">{{ draftSummary }}</div>
        <div v-if="draftDataLoss" class="doc-draft-loss-warning" role="alert">
          {{ draftDataLoss.mediaCount ? t('chatUi.documentDraftDataLossWarning', { count: draftDataLoss.mediaCount }) : t('chatUi.officeRebuild') }}
        </div>
        <div v-if="draftError" class="doc-draft-error" role="alert">{{ draftError }}</div>
        <div v-else-if="draftNotice" class="doc-draft-notice" role="status">{{ draftNotice }}</div>
        <div v-if="confirmingDiscard" class="doc-draft-actions" role="alert">
          {{ t('chatUi.officeDiscardConfirm') }}
          <UiButton size="xs" variant="ghost" @click="confirmingDiscard = false">{{ t('chatUi.officeCancel') }}</UiButton>
          <UiButton size="xs" variant="destructive" :disabled="draftBusy" @click="discardDraft()">{{ t('chatUi.documentDraftDiscard') }}</UiButton>
        </div>
        <div v-else class="doc-draft-actions">
          <UiButton variant="ghost" size="xs" class="doc-discard" :disabled="draftBusy" :title="t('chatUi.documentDraftDiscard')" :aria-label="t('chatUi.documentDraftDiscard')" @click="confirmingDiscard = true">
            <Trash2 /><span>{{ t('chatUi.documentDraftDiscard') }}</span>
          </UiButton>
          <UiButton v-if="canResumeDraft" variant="ghost" size="xs" :disabled="draftBusy" @click="resumedPath = draft.draftPath">
            <PencilLine />{{ t('chatUi.officeResume') }}
          </UiButton>
          <span class="flex-1"></span>
          <UiButton variant="secondary" size="xs" :disabled="draftBusy || comparingOriginal" @click="saveDraftAsCopy">
            <SaveAll />{{ t('chatUi.documentDraftSaveAs') }}
          </UiButton>
          <UiButton size="xs" class="doc-apply" :class="{ danger: confirmingDataLoss }"
            :disabled="draftBusy || !draftArtifact || comparingOriginal" @click="requestApplyDraft">
            <Save />{{ confirmingDataLoss
              ? t(draftDataLoss?.mediaCount ? 'chatUi.documentDraftApplyConfirmLoss' : 'chatUi.officeConfirmRebuild', { count: draftDataLoss?.mediaCount ?? 0 })
              : t('chatUi.documentDraftApply') }}
          </UiButton>
        </div>
      </div>
      <footer v-if="!managed && hasRenderableDocument" class="doc-zoom-cluster" :class="{ 'office-footer': officeKind }">
        <template v-if="officeKind">
          <span class="doc-mode" :class="{ unsaved: officePending && !draft }" :title="officePending ? t('chatUi.officePending') : ''">
            <Check v-if="draft" /><PencilLine v-else-if="officeEditing" /><Eye v-else />{{ t('chatUi.' + officeMode) }}
          </span>
          <template v-if="officeKind === 'slides' && sections.length">
            <span class="doc-zoom-divider"></span>
            <UiButton variant="ghost" size="icon-xs" :disabled="selectedIndex === 0" :aria-label="t('chatUi.officePreviousSlide')" @click="step(-1)"><ChevronLeft /></UiButton>
            <span class="slide-count" aria-live="polite">{{ selectedIndex + 1 }} / {{ sections.length }}</span>
            <UiButton variant="ghost" size="icon-xs" :disabled="selectedIndex >= sections.length - 1" :aria-label="t('chatUi.officeNextSlide')" @click="step(1)"><ChevronRight /></UiButton>
          </template>
          <span v-else-if="!officePending" class="doc-stats">
            {{ officeKind === 'word' ? t('chatUi.officeChars', { count: characterCount.toLocaleString() }) : t('chatUi.officeSheets', { count: sheetCount }) }}
          </span>
          <span class="flex-1"></span>
        </template>
        <UiButton variant="ghost" size="icon-xs" class="doc-zoom-btn" :title="t('chatUi.workspaceZoomOut')" :aria-label="t('chatUi.workspaceZoomOut')" :disabled="zoomScale <= ZOOM_MIN" @click="zoomOut"><Minus /></UiButton>
        <UiInput v-if="officeKind" as-child class="zoom-slider">
          <input type="range" :value="zoomScale" :min="ZOOM_MIN" :max="ZOOM_MAX" step="0.05" :aria-label="t('chatUi.officeZoom')" :aria-valuetext="zoomPercent" @input="zoomScale = Number(($event.target as HTMLInputElement).value)">
        </UiInput>
        <UiButton variant="ghost" size="icon-xs" class="doc-zoom-btn" :title="t('chatUi.workspaceZoomIn')" :aria-label="t('chatUi.workspaceZoomIn')" :disabled="zoomScale >= ZOOM_MAX" @click="zoomIn"><Plus /></UiButton>
        <UiButton variant="ghost" size="xs" class="doc-zoom-value" :title="t('chatUi.workspaceZoomReset')" @click="zoomReset">{{ zoomPercent }}</UiButton>
        <span class="doc-zoom-divider"></span>
        <UiButton v-if="!officeKind || officeKind === 'slides'" variant="ghost" size="icon-xs" class="doc-zoom-btn" :title="t(officeKind ? 'chatUi.officeFit' : 'chatUi.workspaceZoomFit')" :aria-label="t(officeKind ? 'chatUi.officeFit' : 'chatUi.workspaceZoomFit')" @click="zoomFit"><Scan /></UiButton>
        <UiButton v-if="officeKind" size="icon-xs" variant="ghost" :title="t(fullScreen ? 'chatUi.officeLeaveFullScreen' : 'chatUi.officeFullScreen')" :aria-label="t(fullScreen ? 'chatUi.officeLeaveFullScreen' : 'chatUi.officeFullScreen')" @click="toggleFullScreen"><Minimize v-if="fullScreen" /><Maximize v-else /></UiButton>
      </footer>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.document-file-tab {
  @apply flex flex-col min-w-0 min-h-0 h-full overflow-hidden;
  position: relative;
  container: document / inline-size;
  background: var(--app-panel);
  color: var(--app-text);
  --office-accent: #285fc7;
  --office-ink: #94b9ff;
  --office-border: color-mix(in srgb, var(--app-text) 11%, transparent);
  --office-tint: color-mix(in srgb, var(--office-ink) 10%, transparent);
  --office-desktop: color-mix(in srgb, var(--ui-canvas) 70%, var(--ui-field));
}
.document-file-tab[data-office=slides] { --office-accent: #bc4c26; --office-ink: #ffa17b; }
.document-file-tab[data-office=workbook] { --office-accent: #097653; --office-ink: #69d7b0; }
:root[data-theme=light] .document-file-tab { --office-ink: var(--office-accent); --office-desktop: #edf0f5; }
.document-file-tab:fullscreen { width: 100vw; height: 100dvh; }
.doc-preview-stack, .doc-stage { @apply flex relative min-h-0 min-w-0 flex-1; }
.doc-preview-stack { flex-direction: column; }
.doc-stage { overflow: hidden; }
.nav-backdrop { position: absolute; inset: 0; z-index: 11; background: #17223933; }
.doc-stage .office-navigator.floating { position: absolute; inset: 0 auto 0 0; z-index: 12; width: min(78%, 215px); box-shadow: 6px 0 20px #16203512; }
.doc-draft-banner {
  @apply flex flex-col shrink-0 text-ui-caption;
  order: -2;
  border-bottom: 1px solid var(--office-border);
  background: var(--app-panel);
  max-height: 46%;
  overflow: auto;
}
.doc-draft-head, .doc-draft-actions {
  @apply flex items-center flex-wrap;
  padding: 6px 12px;
  gap: 5px;
}
.doc-draft-head { background: color-mix(in srgb, var(--office-ink) 4%, var(--app-panel)); }
.doc-draft-actions { border-top: 1px solid var(--app-border); }
.doc-draft-head :deep(button), .doc-draft-actions :deep(button) { border-radius: 7px; }
.doc-draft-head :deep(button > svg), .doc-draft-actions :deep(button > svg) { width: 14px; height: 14px; }
.doc-draft-badge { @apply inline-flex items-center gap-1.5 font-semibold; color: var(--office-ink); margin-inline-end: 3px; }
.doc-draft-meta { @apply text-muted-foreground truncate; flex: 1; }
.doc-draft-compare { color: var(--office-ink); }
.doc-draft-compare[aria-pressed=true], .doc-draft-changes-toggle[aria-expanded=true] { color: var(--office-ink); background: var(--office-tint); }
.doc-apply { background: var(--office-accent); color: white; }
.doc-apply:hover { background: color-mix(in srgb, var(--office-accent) 84%, black); }
.doc-apply.danger { background: #b83535; }
.doc-discard:hover { color: var(--app-danger); background: color-mix(in srgb, var(--app-danger) 8%, transparent); }
.doc-draft-change-list {
  @apply flex flex-col shrink-0 min-h-0 text-ui-caption;
  width: clamp(227px, 26%, 300px);
  background: var(--app-panel);
  border-left: 1px solid var(--office-border);
}
.doc-review-heading {
  @apply flex shrink-0 items-center gap-2 font-semibold;
  padding: 6px 10px 6px 14px;
  border-bottom: 1px solid var(--app-border);
}
.doc-review-items { overflow: auto; scrollbar-width: thin; padding: 5px 8px; }
.doc-review-items .doc-draft-change-item {
  @apply w-full flex flex-col items-stretch text-ui-caption;
  padding: 11px 10px;
  gap: 6px;
  border-radius: 7px;
  margin: 3px 0;
}
.doc-draft-change-item[aria-pressed=true] { background: var(--office-tint); box-shadow: inset 2px 0 var(--office-ink); }
.doc-change-meta, .doc-change-body { @apply flex items-center gap-1.5 flex-wrap; line-height: 1.55; overflow-wrap: anywhere; }
.doc-change-meta { @apply text-muted-foreground; font-size: 11px; }
.doc-change-kind { color: var(--office-ink); font-weight: 620; }
.doc-change-kind.insert, .doc-change-body ins { color: var(--ui-online-badge-text); text-decoration: none; }
.doc-change-kind.delete, .doc-change-body del { color: color-mix(in srgb, var(--app-danger) 68%, var(--app-text)); }
.doc-change-body del { text-decoration-color: currentColor; }
.doc-draft-summary, .doc-draft-loss-warning, .doc-draft-error, .doc-draft-notice {
  @apply text-ui-caption text-muted-foreground;
  overflow-wrap: anywhere;
  padding: 6px 14px;
}
.doc-draft-error, .doc-draft-loss-warning { color: var(--app-danger); background: color-mix(in srgb, var(--app-danger) 8%, transparent); }
.doc-stale-banner, .doc-saved {
  @apply flex shrink-0 items-center text-ui-caption;
  padding: 3px 12px;
  gap: 8px;
  color: var(--ui-online-badge-text);
  background: color-mix(in srgb, var(--ui-online-badge-text) 8%, var(--app-panel));
}
.doc-saved :deep(button) { margin-left: auto; }
.doc-stale-banner { order: -3; flex-wrap: wrap; color: var(--app-text); background: color-mix(in srgb, #f2a234 13%, var(--app-panel)); }
@container document (max-width: 760px) {
  .doc-stage:has(.doc-draft-change-list) { flex-direction: column; }
  .doc-draft-change-list { width: 100%; max-height: min(36%, 200px); border: 0; border-top: 1px solid var(--office-border); }
  .doc-review-heading { padding-block: 2px; }
  .doc-review-items { padding-block: 0; }
  .doc-review-items .doc-draft-change-item { flex-direction: row; gap: 12px; padding-block: 6px; }
  .doc-change-meta { flex: none; max-width: 38%; }
  .doc-change-meta :last-child { display: none; }
}
@container document (max-width: 590px) {
  .doc-draft-meta { display: none; }
  .doc-draft-badge { margin-right: auto; }
  .doc-draft-head, .doc-draft-actions { padding: 5px 8px; gap: 3px; }
  .doc-draft-head :deep(button), .doc-draft-actions :deep(button) { padding-inline: 7px; gap: 4px; }
  .doc-discard > span { display: none; }
}
@container document (max-width: 387px) {
  .doc-draft-actions :deep(button:not(.doc-discard) svg), .doc-draft-head :deep(button svg) { display: none; }
}

.doc-viewport {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px;
  background:
    radial-gradient(1200px 400px at 50% -160px, color-mix(in srgb, var(--app-accent-soft) 16%, transparent), transparent),
    linear-gradient(180deg, color-mix(in srgb, var(--app-panel-subtle) 72%, transparent), var(--app-panel) 240px);
}

.doc-canvas {
  min-width: 100%;
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.doc-paper {
  flex: 1;
  min-height: 0;
  min-width: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
  @apply [background:var(--app-panel)];
  border: 1px solid color-mix(in srgb, var(--app-border) 76%, transparent);
  @apply rounded-[var(--ui-radius-card)];
  box-shadow: none;
  overflow: hidden;
}

.document-file-tab[data-office] .doc-viewport {
  min-width: 0;
  padding: 0;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  background: var(--office-desktop);
  outline: none;
  overflow-anchor: none;
}
.document-file-tab[data-office] .doc-paper { border: 0; border-radius: 0; background: transparent; overflow: visible; }
.document-file-tab[data-office=workbook] .doc-canvas { height: 100%; }
.document-file-tab[data-office=workbook] .doc-viewport { overflow: hidden; }
.managed .doc-viewport { padding: 0; overflow: hidden; }
.managed .doc-canvas { height: 100%; }
.managed .doc-paper { border: 0; border-radius: 0; }
.doc-viewport.snap-deck { scroll-snap-type: y mandatory; }
.doc-viewport:focus-visible { box-shadow: inset 0 0 0 1px var(--office-ink); }

/* Keep context and draft controls clear of the document's first lines. */
.doc-excerpts, .doc-context-error {
  @apply shrink-0 text-ui-caption;
  overflow: auto;
  max-height: 22%;
  padding: 5px 12px;
  color: var(--app-text-muted);
  border-top: 1px solid var(--office-border);
}
.doc-context-error { color: var(--app-danger); }
.doc-excerpts summary { cursor: pointer; }
.doc-excerpts > div { display: flex; align-items: center; gap: 6px; }
.doc-excerpts > div :deep(button:first-child) { flex: 1; min-width: 0; justify-content: start; }
.doc-excerpts > div :deep(button:first-child span) { border-left: 2px solid var(--office-ink); padding-inline-start: 8px; }
.doc-zoom-cluster {
  @apply inline-flex items-center text-muted-foreground text-ui-caption tabular-nums;
  position: absolute;
  right: 14px;
  bottom: 14px;
  z-index: 5;
  gap: 2px;
  padding: 4px;
  border-radius: var(--ui-radius-control);
  border: 1px solid var(--office-border);
  background: color-mix(in srgb, var(--app-panel) 90%, transparent);
}
.office-footer {
  position: static;
  flex: none;
  height: 33px;
  padding: 0 10px;
  border: 0;
  border-top: 1px solid var(--office-border);
  background: var(--app-panel);
  border-radius: 0;
  font-size: 11.5px;
  user-select: none;
}
.doc-mode { @apply inline-flex items-center gap-1.5; margin: 0 6px; }
.doc-mode.unsaved { color: var(--office-ink); }
.doc-mode.unsaved::before { width: 6px; height: 6px; border-radius: 50%; background: var(--office-ink); content: ""; }
.doc-mode.unsaved svg { display: none; }
.doc-stats { border-left: 1px solid var(--office-border); margin-left: 4px; padding-left: 12px; line-height: 12px; }
.doc-zoom-cluster :deep(button) { border-radius: 6px; height: 24px; }
.doc-zoom-cluster :deep(svg) { width: 14px; height: 14px; }
.doc-zoom-value { min-width: 43px; padding: 2px 4px; font-size: 11.5px; }
.doc-zoom-divider { width: 1px; height: 13px; margin: 0 4px; background: var(--office-border); }
.doc-zoom-cluster :deep(.zoom-slider) {
  width: clamp(78px, 11cqw, 125px); height: 16px; min-height: 0; padding: 0;
  background: transparent; appearance: none; cursor: pointer;
}
.zoom-slider::-webkit-slider-runnable-track { height: 3px; background: color-mix(in srgb, var(--app-text) 17%, transparent); border-radius: 2px; }
.zoom-slider::-webkit-slider-thumb {
  appearance: none; width: 11px; height: 11px; margin-top: -4px; background: var(--app-panel);
  border: 1.5px solid var(--office-ink); border-radius: 50%; box-shadow: 0 1px 3px #091b3522; corner-shape: round;
}
.zoom-slider:focus-visible { outline: 1px solid var(--office-ink); }
@container document (max-width: 525px) {
  .office-footer { padding-inline: 5px; gap: 0; }
  .office-footer :deep(.zoom-slider) { display: none; }
  .doc-viewport :deep(.office-ruler) { display: none; }
}
@container document (max-width: 360px) {
  .doc-mode svg, .doc-mode + .doc-zoom-divider, .doc-stats { display: none; }
  .office-footer :deep(button[data-size=icon-xs]) { width: 24px; }
}

.preview-state-card {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  width: 100%;
  padding: 48px 24px;
}

.preview-state-card.warning {
  @apply text-[#92400e];
}

.preview-state-title {
  @apply text-ui-body font-bold text-(--app-text-strong);
  word-break: break-all;
  @apply text-center;
}

.preview-state-detail {
  margin-top: 8px;
  max-width: 420px;
  @apply text-ui-caption;
  line-height: 1.6;
  @apply text-muted-foreground text-center;
}

.preview-state-path {
  margin-top: 12px;
  @apply text-ui-caption text-foreground;
  word-break: break-all;
  @apply text-center;
}
</style>
