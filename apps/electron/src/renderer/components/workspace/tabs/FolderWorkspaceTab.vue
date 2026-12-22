<script setup lang="ts">
import { ChevronRight, FileCode2, FileText, Folder, Image as ImageIcon, Puzzle, Search, X } from '@lucide/vue'
import { lightAppFileContext, lightAppPickerKey } from '../../lightapps/file-context'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiSelect from '../../ui/select/Select.vue'
import UiSelectContent from '../../ui/select/SelectContent.vue'
import UiSelectItem from '../../ui/select/SelectItem.vue'
import UiSelectTrigger from '../../ui/select/SelectTrigger.vue'
import UiSelectValue from '../../ui/select/SelectValue.vue'
import { usePageInteraction } from '../../ui/page-interaction'
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import hljs from 'highlight.js'
import { highlightCodeBlock } from './code-highlight'
import SidebarIcon from '../../chat/layout/SidebarIcon.vue'
import { renderMarkdown } from '../../chat/markdown'
import { folderDocumentExtension, folderDocumentReference, workspaceStore } from '../workspace-store'
import { messageFilePath, openWorkspaceFileKey, workspaceFilePath } from '../workspace-file'
import { isBinaryOutput } from '../../../../shared/local-file-link.js'
import type { WorkspaceTabInstance } from '../tab-registry'

type WorkspaceState = ConversationFolderWorkspaceState
type WorkspaceEntry = FolderWorkspaceFileEntry
type WorkspaceReadResult = FolderWorkspaceReadResult

interface FlatWorkspaceEntry extends WorkspaceEntry {
  depth: number
}

interface CodeLine {
  number: number
  html: string
  /** 虚拟滚动：行在滚动内容里的绝对纵坐标（px）。 */
  top: number
}

interface TemplateHighlightState {
  embeddedLanguage: string | null
  inAstroFrontmatter: boolean
}

const props = withDefaults(defineProps<{
  /** The owning workspace tab instance. */
  tab: WorkspaceTabInstance
  rootPath?: string | null
  rootName?: string | null
  activeRootPath?: string | null
  additionalRoots?: string[]
  allowMultiSelect?: boolean
  activeFilePath?: string | null
  trackChatContext?: boolean
}>(), {
  rootPath: null,
  rootName: null,
  activeFilePath: null,
  trackChatContext: true
})

const emit = defineEmits<{
  (e: 'insertSelectionTag', tag: string): void
  (e: 'updateWorkspace', state: (WorkspaceState & { pickedRoots?: string[] }) | null): void
  (e: 'openDocument', document: ConversationDocumentReference): void
}>()

const { t, locale } = useI18n()
const fileTreeId = useId()
const searchListId = useId()
const workspaceViewRef = ref<HTMLElement | null>(null)
const treeToggleRef = ref<InstanceType<typeof UiButton> | null>(null)
const searchResultsRef = ref<HTMLElement | null>(null)
const treeListRef = ref<HTMLElement | null>(null)
const fileSearchInputRef = ref<HTMLInputElement | null>(null)
const codePreviewRef = ref<HTMLElement | null>(null)
const codeScrollRef = ref<HTMLElement | null>(null)
const codeSelectionToolbarRef = ref<HTMLElement | null>(null)
const previewRoot = computed(() => props.activeRootPath || props.rootPath || null)
const previewName = computed(() => props.activeRootPath
  ? props.activeRootPath.split(/[\\/]/).filter(Boolean).pop() || props.activeRootPath
  : props.rootName || null)
const folders = computed(() => props.rootPath && props.additionalRoots?.length
  ? [props.rootPath, ...props.additionalRoots] : [])
const currentRootPath = ref<string | null>(previewRoot.value)
const currentRootName = ref<string | null>(previewName.value)
const currentActiveFilePath = ref<string | null>(props.activeFilePath || null)
// IPC replaces the whole immutable tree. Proxying thousands of entries would
// slow down flattening/search and cannot improve invalidation granularity.
const fileTree = shallowRef<WorkspaceEntry[]>([])
const expandedDirs = ref<Set<string>>(new Set())
const selectedFile = ref<WorkspaceReadResult | null>(null)
const fileSearchQuery = ref('')
const activeSearchIndex = ref(0)
const codeSelectionStart = ref<number | null>(null)
const codeSelectionEnd = ref<number | null>(null)
const codeSelectionToolbarStyle = ref<Record<string, string>>({ top: '10px', left: '70px' })
const isPickingFolder = ref(false)
const isLoadingTree = ref(false)
const isLoadingFile = ref(false)
const workspaceError = ref('')
const failedPreview = ref<{ path: string; messageKey: string } | null>(null)
const fileError = computed(() => failedPreview.value ? t(failedPreview.value.messageKey) : '')
const svgPreviewMode = ref<'preview' | 'source'>('source')
const promptedForOpen = ref(false)
/** Mirrors onActivated/onDeactivated so cached (KeepAlive) tabs stay passive. */
const isActiveTab = ref(false)
const pageInteractive = usePageInteraction()
const interactive = computed(() => pageInteractive.value && isActiveTab.value)

let listedRoot = ''
let treeRequest = 0
let fileRequest = 0

// Keep the docked tree preference while the narrow drawer opens on demand.
const isTreeExpanded = ref(false)
const isTreeDrawerMode = ref(false)
const isTreeDrawerOpen = ref(false)
const isFileTreeVisible = computed(() => isTreeDrawerMode.value ? isTreeDrawerOpen.value : isTreeExpanded.value)

useResizeObserver(workspaceViewRef, ([entry]) => {
  const { width } = entry.contentRect
  if (width === 0) return
  isTreeDrawerMode.value = width <= 620
  if (!isTreeDrawerMode.value && isTreeDrawerOpen.value) {
    isTreeExpanded.value = true
    isTreeDrawerOpen.value = false
  }
})

function closeFileTreeDrawer (): void {
  if (!isTreeDrawerOpen.value) return
  isTreeDrawerOpen.value = false
  treeToggleRef.value?.$el.focus()
}

function toggleFileTree (): void {
  if (!isTreeDrawerMode.value) {
    isTreeExpanded.value = !isTreeExpanded.value
  } else if (isTreeDrawerOpen.value) {
    closeFileTreeDrawer()
  } else {
    chooseAnotherFile()
  }
}

let workspaceShortcutsBound = false
let workspaceChangeCleanup: (() => void) | null = null
let workspaceRefreshTimer: number | null = null
let pendingWorkspaceRefreshFilePath: string | null = null
let workspaceTreeDirty = false

const SCRIPT_CLOSE_PREFIX = '<' + '/script'
const SCRIPT_CLOSE_TAG = `${SCRIPT_CLOSE_PREFIX}>`
const STYLE_CLOSE_PREFIX = '<' + '/style'
const STYLE_CLOSE_TAG = `${STYLE_CLOSE_PREFIX}>`

const HIGHLIGHT_LANGUAGE_ALIASES: Record<string, string> = {
  vue: 'xml',
  svelte: 'xml',
  astro: 'xml',
  mdx: 'markdown',
  ejs: 'xml',
  eta: 'xml',
  blade: 'php-template',
  razor: 'xml',
  cshtml: 'xml',
  jinja2: 'jinja',
  nunjucks: 'jinja',
  njk: 'jinja',
  liquid: 'django',
  gohtml: 'handlebars',
  gotmpl: 'handlebars',
  tmpl: 'handlebars',
  mustache: 'handlebars',
  pug: 'haml',
  eex: 'xml',
  heex: 'xml',
  jsp: 'xml',
  ftl: 'xml',
  thymeleaf: 'xml',
  velocity: 'xml'
}

const flatFileTree = computed(() => flattenFileTree(fileTree.value))
const allFileEntries = computed(() => flattenAllFileTree(fileTree.value))
const selectedPath = computed(() => failedPreview.value?.path || currentActiveFilePath.value || selectedFile.value?.filePath || null)
const lineCount = computed(() => selectedFile.value?.lineCount || 0)
const showImagePreview = computed(() => {
  const file = selectedFile.value
  if (!file) return false
  if (file.kind === 'image') return true
  return file.kind === 'svg'
    && svgPreviewMode.value === 'preview'
    && Boolean(file.imageDataUrl)
})
const normalizedFileSearchQuery = computed(() => fileSearchQuery.value.trim().toLowerCase())
const searchResults = computed(() => {
  const query = normalizedFileSearchQuery.value
  if (!query) return []

  return allFileEntries.value
    .filter(item => item.type === 'file')
    .map(item => ({ item, score: getFileSearchScore(item, query) }))
    .filter(result => result.score > 0)
    .sort((a, b) => b.score - a.score || a.item.path.localeCompare(b.item.path))
    .slice(0, 80)
    .map(result => result.item)
})
const hasFileSearch = computed(() => normalizedFileSearchQuery.value.length > 0)
const highlightedDocument = ref('')
const suggestedDocument = computed(() => {
  if (!props.trackChatContext || selectedFile.value) return null
  if (hasFileSearch.value) {
    const active = searchResults.value[activeSearchIndex.value]
    return active && folderDocumentExtension(active) ? active : null
  }
  const files = allFileEntries.value
  return files.find(item => item.path === highlightedDocument.value && folderDocumentExtension(item)) ||
    files.find(folderDocumentExtension) || null
})
const normalizedCodeSelection = computed(() => {
  const start = codeSelectionStart.value
  const end = codeSelectionEnd.value
  if (!start) return null
  const safeEnd = end || start
  return {
    start: Math.min(start, safeEnd),
    end: Math.max(start, safeEnd),
    isComplete: end !== null
  }
})

// 选中区间写入全局 store：AI 请求会携带"当前正在查看的文件 + 勾选行范围"，
// 让"帮我看看选中的部分"这类请求无需显式引用文件路径。
watch(normalizedCodeSelection, (selection) => {
  if (props.trackChatContext) workspaceStore.folderActiveSelection.value = selection ? { start: selection.start, end: selection.end } : null
})

// 当前文件的元信息（行数/截断）也进 store，供 AI 上下文使用；换文件时重置
// 虚拟滚动视图。
watch(selectedFile, (file, previousFile) => {
  if (file?.kind === 'svg' && file.imageDataUrl) {
    if (file.filePath !== previousFile?.filePath) svgPreviewMode.value = 'preview'
  } else {
    svgPreviewMode.value = 'source'
  }
  if (props.trackChatContext) {
    workspaceStore.folderActiveFileMeta.value = file && file.kind !== 'image'
      ? { lineCount: file.lineCount, truncated: file.truncated }
      : null
  }
  resetCodeView(!!file && file.filePath === previousFile?.filePath && file.rootPath === previousFile?.rootPath)
})

// SVG 源码视图在首次渲染时可能被图片预览分支遮挡，切换回来需要重新计算
// 虚拟滚动窗口；否则 renderedRows 会停留在空数组。
watch(svgPreviewMode, (mode) => {
  if (mode === 'preview') {
    resetCodeSelection()
    return
  }
  void nextTick(() => {
    if (codePreviewRef.value) codePreviewRef.value.scrollTop = 0
    updateVirtualWindow()
  })
})
const codeSelectionRange = computed(() => {
  const selection = normalizedCodeSelection.value
  if (!selection) return ''
  return selection.start === selection.end
    ? `L${selection.start}`
    : `L${selection.start}-L${selection.end}`
})
// Match the row height and the spacer exactly. One layout read per frame
// covers scroll, tab reactivation, and workspace/viewport resizing.
const ROW_HEIGHT = 22
const OVERSCAN = 16
const PAGE_LINES = 96
const LOOKBACK_LINES = 32
const MAX_BLOCK_CHARS = 16_384
const MAX_LINE_CHARS = 8_192
const MAX_CACHED_PAGES = 48
const MARKDOWN_CHUNK_CHARS = 80_000
// Stay below Chromium's maximum layout dimension even for million-line logs.
const MAX_SCROLL_HEIGHT = 16_000_000

const renderedRows = shallowRef<CodeLine[]>([])
const markdownChunks = ref<string[]>([])
const virtualRowCount = ref(0)
const maxLineLength = ref(0)
const virtualScrollHeight = computed(() => Math.min(MAX_SCROLL_HEIGHT, virtualRowCount.value * ROW_HEIGHT))
const codeScrollStyle = computed(() => ({
  '--code-row-height': `${ROW_HEIGHT}px`,
  height: `${virtualScrollHeight.value}px`,
  minWidth: `max(100%, calc(${maxLineLength.value}ch + 88px))`
}))
let sourceCodeLines: string[] = []
const highlightPages = new Map<number, string[]>()
const templateStates: TemplateHighlightState[] = []
let pendingHighlight = false
let virtualScrollFrame: number | null = null
let resizeObserver: ResizeObserver | null = null
let markdownRenderToken = 0
let markdownRenderTimer: number | null = null
let scrollOffset = 0

function stopPreviewRenderLoops (): void {
  markdownRenderToken += 1
  if (markdownRenderTimer !== null) {
    window.clearTimeout(markdownRenderTimer)
    markdownRenderTimer = null
  }
  if (virtualScrollFrame !== null) {
    window.cancelAnimationFrame(virtualScrollFrame)
    virtualScrollFrame = null
  }
}

function resetCodeView (preservePosition = false): void {
  stopPreviewRenderLoops()
  sourceCodeLines = []
  virtualRowCount.value = 0
  maxLineLength.value = 0
  highlightPages.clear()
  templateStates.length = 0
  renderedRows.value = []
  markdownChunks.value = []
  const file = selectedFile.value
  if (!file || file.kind === 'image') return
  if (file.isMarkdown) {
    scheduleMarkdownRender()
    return
  }
  sourceCodeLines = file.content.split('\n')
  let longest = 0
  for (const line of sourceCodeLines) longest = Math.max(longest, line.length)
  maxLineLength.value = longest
  virtualRowCount.value = sourceCodeLines.length
  void nextTick(() => {
    const preview = codePreviewRef.value
    if (preview && !preservePosition) {
      preview.scrollTop = 0
      preview.scrollLeft = 0
    }
    updateVirtualWindow()
  })
}

// Keep checkpoints per file. Jumping forward scans only unvisited
// template lines, and revisiting a previous page is constant time.
function templateStateAt (first: number, file: WorkspaceReadResult): TemplateHighlightState {
  const initial = { embeddedLanguage: null, inAstroFrontmatter: false }
  if (!isSingleFileTemplateLanguage(file.language || '')) return initial
  if (!templateStates.length) templateStates.push(initial)
  const page = Math.floor(first / PAGE_LINES)
  const startPage = Math.min(page, templateStates.length - 1)
  const state = { ...templateStates[startPage] }
  for (let index = startPage * PAGE_LINES; index < first; index++) {
    const text = sourceCodeLines[index]
    if (text.includes('<') || (file.language === 'astro' && text.includes('---'))) {
      getLineHighlightLanguage(text, file, state, index)
    }
    if ((index + 1) % PAGE_LINES === 0) templateStates[(index + 1) / PAGE_LINES] = { ...state }
  }
  return state
}

// Highlight a language run together so comments, strings and their nested
// tokens continue over newlines. Include lookback at page boundaries, bound
// every parser invocation, and leave generated/minified lines as plain text.
async function highlightPage (page: number, file: WorkspaceReadResult): Promise<string[]> {
  const start = page * PAGE_LINES
  const first = Math.max(0, start - LOOKBACK_LINES)
  const end = Math.min(sourceCodeLines.length, start + PAGE_LINES)
  const state = templateStateAt(first, file)
  const lines = sourceCodeLines.slice(first, end)
  const languages = lines.map((text, index) => {
    const language = getLineHighlightLanguage(text, file, state, first + index)
    return text.length > MAX_LINE_CHARS ? null : resolveHighlightLanguage(language)
  })
  const result: string[] = []
  for (let i = 0; i < lines.length;) {
    if (selectedFile.value !== file) return []
    const language = languages[i]
    if (!language) {
      result.push(escapeHtml(lines[i++]))
      continue
    }
    let chars = lines[i].length
    let j = i + 1
    while (j < lines.length && languages[j] === language && chars + lines[j].length < MAX_BLOCK_CHARS) {
      chars += lines[j++].length + 1
    }
    const block = lines.slice(i, j)
    try {
      const html = await highlightCodeBlock(block.join('\n'), language)
      result.push(...(html.length === block.length ? html : block.map(escapeHtml)))
    } catch {
      result.push(...block.map(escapeHtml))
    }
    i = j
  }
  return result.slice(start - first)
}

// Only one page can be in flight per view. Recompute the next task from
// the current viewport rather than queuing every page passed during a fling.
async function highlightVisiblePages (): Promise<void> {
  if (pendingHighlight) return
  pendingHighlight = true
  try {
    while (codePreviewRef.value && renderedRows.value.length) {
      const file = selectedFile.value
      if (!file?.language || !resolveHighlightLanguage(file.language)) return
      const first = Math.floor((renderedRows.value[0].number - 1) / PAGE_LINES)
      const last = Math.floor((renderedRows.value.at(-1)!.number - 1) / PAGE_LINES)
      let page = first
      while (page <= last && highlightPages.has(page)) page++
      if (page > last) return
      const html = await highlightPage(page, file)
      if (selectedFile.value !== file) continue
      highlightPages.set(page, html)
      if (highlightPages.size > MAX_CACHED_PAGES) highlightPages.delete(highlightPages.keys().next().value!)
      const start = page * PAGE_LINES
      const rows = renderedRows.value
      if (!rows.length || rows[0].number > start + PAGE_LINES || rows.at(-1)!.number <= start) continue
      renderedRows.value = rows.map(row => {
        const value = html[row.number - start - 1]
        return value !== undefined && value !== row.html ? { ...row, html: value } : row
      })
    }
  } finally {
    pendingHighlight = false
  }
}

function updateVirtualWindow (): void {
  const preview = codePreviewRef.value
  const count = virtualRowCount.value
  if (!preview || !count) return
  const height = preview.clientHeight
  const top = Math.max(0, preview.scrollTop)
  const fullHeight = count * ROW_HEIGHT
  const maxTop = virtualScrollHeight.value - height
  scrollOffset = fullHeight > MAX_SCROLL_HEIGHT && maxTop > 0
    ? Math.round((fullHeight - MAX_SCROLL_HEIGHT) * Math.min(1, top / maxTop)) : 0
  const first = Math.max(0, Math.floor((top + scrollOffset) / ROW_HEIGHT) - OVERSCAN)
  const last = Math.min(count, Math.ceil((top + scrollOffset + height) / ROW_HEIGHT) + OVERSCAN)
  const previous = renderedRows.value
  if (previous[0]?.number === first + 1 && previous.at(-1)?.number === last && previous[0].top === first * ROW_HEIGHT - scrollOffset) return
  const rows: CodeLine[] = []
  const oldFirst = (previous[0]?.number ?? 0) - 1
  for (let index = first; index < last; index++) {
    const old = previous[index - oldFirst]
    const top = index * ROW_HEIGHT - scrollOffset
    rows.push(old?.top === top ? old : {
      number: index + 1,
      top,
      html: highlightPages.get(Math.floor(index / PAGE_LINES))?.[index % PAGE_LINES] ?? escapeHtml(sourceCodeLines[index])
    })
  }
  renderedRows.value = rows
  void highlightVisiblePages()
}

function scheduleVirtualUpdate (): void {
  if (virtualScrollFrame !== null) return
  virtualScrollFrame = window.requestAnimationFrame(() => {
    virtualScrollFrame = null
    updateVirtualWindow()
    updateCodeSelectionToolbarPosition()
  })
}

watch(codePreviewRef, preview => {
  resizeObserver?.disconnect()
  if (!preview || typeof ResizeObserver === 'undefined') return
  resizeObserver = new ResizeObserver(scheduleVirtualUpdate)
  resizeObserver.observe(preview)
}, { flush: 'post' })

/** Markdown 按空行 + 代码围栏边界切块，逐块渲染直到完整——不截断也不冻结。 */
function scheduleMarkdownRender (): void {
  const file = selectedFile.value
  if (!file?.isMarkdown) return
  const content = file.content
  const chunks: string[] = []
  let current: string[] = []
  let size = 0
  let inFence = false
  for (const line of content.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence
    current.push(line)
    size += line.length + 1
    if (!inFence && size >= MARKDOWN_CHUNK_CHARS && line.trim() === '') {
      chunks.push(current.join('\n'))
      current = []
      size = 0
    }
  }
  if (current.length > 0) chunks.push(current.join('\n'))

  const token = markdownRenderToken
  let index = 0
  const step = () => {
    if (token !== markdownRenderToken) return
    if (index >= chunks.length) return
    markdownChunks.value.push(renderMarkdown(chunks[index]))
    index += 1
    markdownRenderTimer = window.setTimeout(step, 0)
  }
  step()
}

function getLineHighlightLanguage (line: string, file: WorkspaceReadResult, state: TemplateHighlightState, index: number): string | null {
  const fileLanguage = file.language?.trim().toLowerCase() || null
  if (!fileLanguage) return null

  if (fileLanguage === 'astro') {
    const trimmed = line.trim()
    if (index === 0 && trimmed === '---') {
      state.inAstroFrontmatter = true
      return 'xml'
    }
    if (state.inAstroFrontmatter) {
      if (trimmed === '---') {
        state.inAstroFrontmatter = false
        return 'xml'
      }
      return 'typescript'
    }
  }

  if (!isSingleFileTemplateLanguage(fileLanguage)) return fileLanguage

  const trimmedLower = line.trim().toLowerCase()
  if (state.embeddedLanguage) {
    if (trimmedLower.startsWith(SCRIPT_CLOSE_PREFIX) || trimmedLower.startsWith(STYLE_CLOSE_PREFIX)) {
      state.embeddedLanguage = null
      return 'xml'
    }
    const activeLanguage = state.embeddedLanguage
    if (trimmedLower.includes(SCRIPT_CLOSE_TAG) || trimmedLower.includes(STYLE_CLOSE_TAG)) {
      state.embeddedLanguage = null
    }
    return activeLanguage
  }

  const scriptMatch = line.match(/<script\b([^>]*)>/i)
  if (scriptMatch) {
    if (!line.slice(scriptMatch.index || 0).toLowerCase().includes(SCRIPT_CLOSE_TAG)) {
      state.embeddedLanguage = getScriptBlockLanguage(scriptMatch[1] || '')
    }
    return 'xml'
  }

  const styleMatch = line.match(/<style\b([^>]*)>/i)
  if (styleMatch) {
    if (!line.slice(styleMatch.index || 0).toLowerCase().includes(STYLE_CLOSE_TAG)) {
      state.embeddedLanguage = getStyleBlockLanguage(styleMatch[1] || '')
    }
    return 'xml'
  }

  return fileLanguage
}

function isSingleFileTemplateLanguage (language: string): boolean {
  return language === 'vue' || language === 'svelte' || language === 'astro'
}

function getAttributeLanguage (attributes: string): string | null {
  const match = attributes.match(/\blang=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i)
  return (match?.[1] || match?.[2] || match?.[3] || '').trim().toLowerCase() || null
}

function getScriptBlockLanguage (attributes: string): string {
  const language = getAttributeLanguage(attributes)
  if (language === 'ts' || language === 'tsx') return 'typescript'
  if (language === 'jsx') return 'javascript'
  if (language === 'coffee' || language === 'coffeescript') return 'coffeescript'
  return 'javascript'
}

function getStyleBlockLanguage (attributes: string): string {
  const language = getAttributeLanguage(attributes)
  if (language === 'scss' || language === 'sass') return 'scss'
  if (language === 'less') return 'less'
  if (language === 'styl' || language === 'stylus') return 'stylus'
  return 'css'
}

function resolveHighlightLanguage (language?: string | null): string | null {
  const normalized = language?.trim().toLowerCase()
  if (!normalized) return null
  if (hljs.getLanguage(normalized)) return normalized
  const alias = HIGHLIGHT_LANGUAGE_ALIASES[normalized]
  return alias && hljs.getLanguage(alias) ? alias : null
}

function escapeHtml (value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function flattenFileTree (items: WorkspaceEntry[], depth = 0): FlatWorkspaceEntry[] {
  const flat: FlatWorkspaceEntry[] = []
  for (const item of items) {
    flat.push({ ...item, depth })
    if (item.type === 'directory' && item.children?.length && expandedDirs.value.has(item.path)) {
      flat.push(...flattenFileTree(item.children, depth + 1))
    }
  }
  return flat
}

function flattenAllFileTree (items: WorkspaceEntry[], depth = 0): FlatWorkspaceEntry[] {
  const flat: FlatWorkspaceEntry[] = []
  for (const item of items) {
    flat.push({ ...item, depth })
    if (item.children?.length) {
      flat.push(...flattenAllFileTree(item.children, depth + 1))
    }
  }
  return flat
}

function findEntry (items: WorkspaceEntry[], filePath: string | null): WorkspaceEntry | null {
  if (!filePath) return null
  for (const item of items) {
    if (item.path === filePath) return item
    if (item.children?.length) {
      const child = findEntry(item.children, filePath)
      if (child) return child
    }
  }
  return null
}

function getFileSearchScore (item: WorkspaceEntry, query: string): number {
  const pathValue = item.path.toLowerCase()
  const nameValue = item.name.toLowerCase()
  if (nameValue === query) return 100
  if (pathValue === query) return 95
  if (nameValue.startsWith(query)) return 80
  if (pathValue.startsWith(query)) return 70
  if (nameValue.includes(query)) return 56
  if (pathValue.includes(query)) return 42

  const queryParts = query.split(/\s+/).filter(Boolean)
  if (queryParts.length > 1 && queryParts.every(part => pathValue.includes(part))) return 34
  return 0
}

// Use the existing listing, never probe every file over IPC. A source file
// wins over config, assets, generated output and unknown extensionless files.
function defaultPreview (exclude?: string): WorkspaceEntry | null {
  let best: WorkspaceEntry | null = null
  let bestRank = Infinity
  for (const item of allFileEntries.value) {
    if (item.type !== 'file' || item.kind === 'binary' || item.path === exclude) continue
    let rank = 5
    if (item.kind === 'code') rank = /^(json|ini|properties|yaml)$/.test(item.language || '') ? 1 : 0
    else if (item.kind === 'markdown' || item.kind === 'text') rank = 2
    else if (item.kind === 'svg' || item.kind === 'image') rank = 3
    else if (item.kind === 'large' && item.language) rank = 4
    if (/(?:\.(?:app|framework|bundle)\/|(?:^|\/)(?:bin|out|target)\/|\.min\.)/i.test(item.path)) rank += 6
    if (rank >= bestRank) continue
    best = item
    bestRank = rank
    if (rank === 0) break
  }
  return best
}

function expandAncestorsForPath (filePath: string): void {
  if (!filePath.includes('/')) return
  const next = new Set(expandedDirs.value)
  const parts = filePath.split('/')
  for (let index = 1; index < parts.length; index += 1) {
    next.add(parts.slice(0, index).join('/'))
  }
  expandedDirs.value = next
}

function expandTopLevelDirectories (entries: WorkspaceEntry[]): void {
  const next = new Set(expandedDirs.value)
  for (const item of entries) {
    if (item.type === 'directory') next.add(item.path)
  }
  expandedDirs.value = next
}

function toggleDirectory (item: WorkspaceEntry): void {
  const next = new Set(expandedDirs.value)
  if (next.has(item.path)) next.delete(item.path)
  else next.add(item.path)
  expandedDirs.value = next
}

function formatFileSize (bytes?: number): string {
  const value = bytes || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

function getFileBadge (item: WorkspaceEntry): string {
  if (item.type === 'directory') return 'DIR'
  if (item.kind === 'markdown') return 'MD'
  if (item.kind === 'svg') return 'SVG'
  if (item.kind === 'image') return 'IMG'
  if (item.language) return item.language.toUpperCase().slice(0, 6)
  if (item.kind === 'binary') return (props.trackChatContext && folderDocumentExtension(item)) || 'BIN'
  if (item.kind === 'large') return 'BIG'
  return 'TXT'
}

function getFileIcon (item: WorkspaceEntry): string {
  if (item.type === 'directory') return expandedDirs.value.has(item.path) ? '▾' : '▸'
  if (item.kind === 'markdown') return 'MD'
  if (item.kind === 'svg') return 'SVG'
  if (item.kind === 'image') return 'IMG'
  if (item.kind === 'binary') return getFileBadge(item)
  return item.language?.slice(0, 2).toUpperCase() || 'F'
}

function clearFileSearch (): void {
  fileSearchQuery.value = ''
  activeSearchIndex.value = 0
}

function focusFileSearch (): void {
  if (!interactive.value) return
  fileSearchInputRef.value?.focus()
  fileSearchInputRef.value?.select()
}

function chooseAnotherFile (): void {
  if (isTreeDrawerMode.value) isTreeDrawerOpen.value = true
  else isTreeExpanded.value = true
  void nextTick(focusFileSearch)
}

async function openSearchResult (item: WorkspaceEntry): Promise<void> {
  expandAncestorsForPath(item.path)
  clearFileSearch()
  await openFile(item)
}

function handleSearchKeydown (event: KeyboardEvent): void {
  if (!hasFileSearch.value || event.isComposing) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeSearchIndex.value = searchResults.value.length > 0
      ? (activeSearchIndex.value + 1) % searchResults.value.length
      : 0
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeSearchIndex.value = searchResults.value.length > 0
      ? (activeSearchIndex.value - 1 + searchResults.value.length) % searchResults.value.length
      : 0
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const item = searchResults.value[activeSearchIndex.value] || searchResults.value[0]
    if (item) void openSearchResult(item)
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    clearFileSearch()
  }
}

function handleWorkspaceKeydown (event: KeyboardEvent): void {
  if (!interactive.value || event.defaultPrevented || event.isComposing) return
  const target = event.target as HTMLElement | null
  if (event.key === 'Escape' && isTreeDrawerOpen.value && target && workspaceViewRef.value?.contains(target)) {
    event.preventDefault()
    closeFileTreeDrawer()
    return
  }
  const isTyping = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable
  if (isTyping) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p') {
    event.preventDefault()
    chooseAnotherFile()
  }
}

function switchPreviewFolder (path: unknown): void {
  if (typeof path !== 'string' || path === currentRootPath.value || !folders.value.includes(path) || !props.rootPath) return
  emit('updateWorkspace', {
    rootPath: props.rootPath,
    rootName: props.rootName || props.rootPath,
    activeRootPath: path !== props.rootPath ? path : undefined
  })
}

function emitWorkspaceState (): void {
  if (!currentRootPath.value) {
    emit('updateWorkspace', null)
    return
  }

  const primary = props.rootPath || currentRootPath.value
  emit('updateWorkspace', {
    rootPath: primary,
    rootName: props.rootName || (primary === currentRootPath.value && currentRootName.value) || primary,
    activeRootPath: currentRootPath.value === primary ? undefined : currentRootPath.value,
    activeFilePath: currentActiveFilePath.value || undefined
  })
}

function normalizeRootPathKey (value?: string | null): string {
  return (value || '').trim().replace(/\\/g, '/')
}

function isSameRootPath (left?: string | null, right?: string | null): boolean {
  return normalizeRootPathKey(left) === normalizeRootPathKey(right)
}

async function refreshChangedWorkspace (): Promise<void> {
  if (!isActiveTab.value) return
  const path = currentActiveFilePath.value
  const reloadCurrent = path && pendingWorkspaceRefreshFilePath === path
  pendingWorkspaceRefreshFilePath = null
  if (workspaceTreeDirty || !fileTree.value.length) {
    workspaceTreeDirty = false
    await loadWorkspaceTree(path, !reloadCurrent)
  } else if (reloadCurrent) {
    await restorePreview(path)
  }
}

function handleFolderWorkspaceChanged (event: FolderWorkspaceChangeEvent): void {
  if (!currentRootPath.value || !isSameRootPath(event.rootPath, currentRootPath.value)) return
  if (event.action !== 'updated') workspaceTreeDirty = true
  // Ignore a write to another file. A tree change still refreshes the list,
  // without rereading the selected file or moving its scroll and selection.
  if (event.filePath === currentActiveFilePath.value) pendingWorkspaceRefreshFilePath = event.filePath
  if ((!workspaceTreeDirty && !pendingWorkspaceRefreshFilePath) || !isActiveTab.value || workspaceRefreshTimer !== null) return
  workspaceRefreshTimer = window.setTimeout(() => {
    workspaceRefreshTimer = null
    void refreshChangedWorkspace()
  }, 80)
}

function bindWorkspaceChangeListener (): void {
  if (workspaceChangeCleanup || !window.electronAPI?.onFolderWorkspaceChanged) return
  workspaceChangeCleanup = window.electronAPI.onFolderWorkspaceChanged(handleFolderWorkspaceChanged)
}

function buildCodeSelectionTag (): string {
  const file = selectedFile.value
  if (!codeSelectionRange.value || !file) return ''
  const path = props.activeRootPath
    ? `${props.activeRootPath.replace(/[\\/]+$/, '')}/${file.filePath}`
    : file.filePath
  return `[[code:${path}#${codeSelectionRange.value}]]`
}

function resetCodeSelection (): void {
  codeSelectionStart.value = null
  codeSelectionEnd.value = null
}

function selectCodeLine (lineNumber: number): void {
  if (lineNumber < 1 || lineNumber > virtualRowCount.value) return
  if (!codeSelectionStart.value || codeSelectionEnd.value) {
    codeSelectionStart.value = lineNumber
    codeSelectionEnd.value = null
    return
  }
  codeSelectionEnd.value = lineNumber
}

function isCodeLineSelected (lineNumber: number): boolean {
  const selection = normalizedCodeSelection.value
  if (!selection) return false
  return lineNumber >= selection.start && lineNumber <= selection.end
}

function getLineNumberFromElement (element: Element | null): number | null {
  if (!element) return null
  const rawLineNumber = element.getAttribute('data-line-number')
  if (!rawLineNumber) return null
  const lineNumber = Number.parseInt(rawLineNumber, 10)
  return Number.isFinite(lineNumber) ? lineNumber : null
}

function getCodeLineElementFromNode (node: Node | null): HTMLElement | null {
  if (!node || !codePreviewRef.value) return null
  const element = node instanceof Element ? node : node.parentElement
  const lineElement = element?.closest<HTMLElement>('.code-line') || null
  if (!lineElement || !codePreviewRef.value.contains(lineElement)) return null
  return lineElement
}

let dragStartLine: number | null = null

function startCodeTextSelection (event: MouseEvent): void {
  const target = event.target
  dragStartLine = event.button === 0 && target instanceof Element && target.closest('.code-line-content')
    ? getLineNumberFromElement(getCodeLineElementFromNode(target))
    : null
}

function handleCodeTextSelection (event: MouseEvent | TouchEvent): void {
  // Native selection loses its original anchor when the first row scrolls
  // out of the virtual window. Retain just its number for cross-page drags.
  const anchor = dragStartLine
  dragStartLine = null
  if (anchor && event.type === 'mouseup' && event.target instanceof Node) {
    const end = getLineNumberFromElement(getCodeLineElementFromNode(event.target))
    if (end && end !== anchor) {
      codeSelectionStart.value = anchor
      codeSelectionEnd.value = end
      return
    }
  }
  const selection = window.getSelection()
  const scroll = codeScrollRef.value
  if (!selection || !selection.rangeCount || selection.isCollapsed || !scroll) return
  const range = selection.getRangeAt(0)
  const start = getLineNumberFromElement(getCodeLineElementFromNode(range.startContainer))
  const end = getLineNumberFromElement(getCodeLineElementFromNode(range.endContainer))
  if (!start || !end) return
  codeSelectionStart.value = start
  codeSelectionEnd.value = end
}

function updateCodeSelectionToolbarPosition (): void {
  const preview = codePreviewRef.value
  const selection = normalizedCodeSelection.value
  if (!preview || !selection) return
  // An endpoint can be far outside the mounted window. Position against the
  // logical range so scrolling through the middle still leaves actions in view.
  const toolbar = codeSelectionToolbarRef.value
  const width = toolbar?.offsetWidth || 248
  const height = toolbar?.offsetHeight || 34
  const above = (selection.start - 1) * ROW_HEIGHT - scrollOffset - height - 6
  const below = selection.end * ROW_HEIGHT - scrollOffset + 6
  const min = preview.scrollTop + 8
  const max = Math.max(min, preview.scrollTop + preview.clientHeight - height - 8)
  const top = Math.max(min, Math.min(max, above >= min ? above : below))
  const left = preview.scrollLeft + Math.max(8, Math.min(68, preview.clientWidth - width - 8))
  const style = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` }
  if (style.top !== codeSelectionToolbarStyle.value.top || style.left !== codeSelectionToolbarStyle.value.left) {
    codeSelectionToolbarStyle.value = style
  }
}

function insertCodeSelectionTag (): void {
  const tag = buildCodeSelectionTag()
  if (!tag) return
  emit('insertSelectionTag', tag)
}

function bindWorkspaceShortcuts (): void {
  if (workspaceShortcutsBound) return
  document.addEventListener('keydown', handleWorkspaceKeydown)
  workspaceShortcutsBound = true
}

function unbindWorkspaceShortcuts (): void {
  if (!workspaceShortcutsBound) return
  document.removeEventListener('keydown', handleWorkspaceKeydown)
  workspaceShortcutsBound = false
}

// The tree is a snapshot. A saved path may have disappeared, and even a
// text-looking file can fail the binary check after the host reads its bytes.
async function restorePreview (path?: string | null, keepPreview = false, fromListing = false): Promise<void> {
  const tree = treeRequest
  const preferred = findEntry(fileTree.value, path || null)
  const usable = preferred?.type === 'file' && preferred.kind !== 'binary'
  let candidate = usable ? preferred : defaultPreview()
  if (!usable) isTreeExpanded.value = true
  if (!candidate) {
    fileRequest++
    isLoadingFile.value = false
    failedPreview.value = null
    selectedFile.value = null
    currentActiveFilePath.value = null
    resetCodeSelection()
    if (preferred && folderDocumentExtension(preferred)) highlightedDocument.value = preferred.path
  } else {
    if (keepPreview && candidate.path === selectedFile.value?.filePath) return
    for (let attempt = 0; attempt < 2; attempt++) {
      if (isTreeExpanded.value) expandAncestorsForPath(candidate.path)
      const reading = openFile(candidate, { persist: false })
      const currentRead = fileRequest
      await reading
      if (fileRequest !== currentRead || treeRequest !== tree) return
      if (!failedPreview.value || attempt > 0) break
      const fallback = defaultPreview(candidate.path)
      if (!fallback) break
      candidate = fallback
    }
  }
  if (fromListing || currentActiveFilePath.value !== path) emitWorkspaceState()
}

async function loadWorkspaceTree (preferredFilePath?: string | null, keepPreview = false): Promise<void> {
  if (!currentRootPath.value || !window.electronAPI?.listFolderWorkspaceFiles) return
  const root = currentRootPath.value
  const request = ++treeRequest
  const oldFileRequest = fileRequest
  isLoadingTree.value = !fileTree.value.length
  workspaceError.value = ''

  try {
    const result = await window.electronAPI.listFolderWorkspaceFiles(root)
    if (request !== treeRequest || root !== currentRootPath.value) return
    listedRoot = result.rootPath
    // A managed directory's disk name may be an internal project id.
    currentRootName.value = previewName.value && previewName.value !== root ? previewName.value : result.rootName
    if (!fileTree.value.length) expandTopLevelDirectories(result.entries)
    fileTree.value = result.entries
    if (oldFileRequest !== fileRequest) return
    isLoadingTree.value = false
    await restorePreview(preferredFilePath || currentActiveFilePath.value, keepPreview, true)
  } catch {
    if (request !== treeRequest || root !== currentRootPath.value) return
    isTreeExpanded.value = true
    workspaceError.value = t('chatUi.sidebarWorkFolderError')
  } finally {
    if (request === treeRequest) isLoadingTree.value = false
  }
}

async function chooseFolder (): Promise<void> {
  if (!interactive.value || !window.electronAPI?.pickFolderWorkspace || isPickingFolder.value) return
  isPickingFolder.value = true
  try {
    const multiple = props.trackChatContext && props.allowMultiSelect
    const result = await window.electronAPI.pickFolderWorkspace({ multiple })
    if (result.canceled || !result.rootPath) return
    isTreeExpanded.value = true
    const sameRoot = currentRootPath.value === result.rootPath
    emit('updateWorkspace', {
      rootPath: result.rootPath,
      rootName: result.rootName || result.rootPath,
      ...(multiple ? { pickedRoots: result.rootPaths || [result.rootPath] } : {})
    })
    if (sameRoot) await refreshWorkspace()
  } catch {
    workspaceError.value = t('chatUi.sidebarWorkFolderError')
  } finally {
    isPickingFolder.value = false
  }
}

async function refreshWorkspace (): Promise<void> {
  await loadWorkspaceTree(currentActiveFilePath.value)
}

function showPreviewError (item: WorkspaceEntry, error?: unknown): void {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const binary = item.kind === 'binary' || /cannot preview binary file/i.test(message)
  const messageKey = binary ? 'chatUi.sidebarWorkBinary' : /image is too large/i.test(message)
    ? 'chatUi.sidebarWorkImageTooLarge' : 'chatUi.sidebarWorkReadError'
  failedPreview.value = { path: item.path, messageKey }
  selectedFile.value = null
  // Only successful previews may be restored or sent to the assistant.
  currentActiveFilePath.value = null
  resetCodeSelection()
  isTreeExpanded.value = true
}

const fileHost = inject(openWorkspaceFileKey, null)
const chooseLightApp = inject(lightAppPickerKey, null)
function openCodeInLightApp () {
  const selection = normalizedCodeSelection.value
  const file = selectedFile.value
  if (!selection || !file || !chooseLightApp || !props.trackChatContext) return
  const text = sourceCodeLines.slice(selection.start - 1, selection.end).join('\n')
  chooseLightApp(lightAppFileContext(file.fileName, text))
}

function fileMenu (event: MouseEvent, path: string) {
  if (!props.trackChatContext || !fileHost || !listedRoot) return
  event.preventDefault()
  void fileHost.follow(workspaceFilePath(path, listedRoot), { menu: true })
}

function followMarkdownLink (event: MouseEvent) {
  if (!(event.target instanceof Element)) return
  const path = messageFilePath(event.target)
  if (!path) return
  event.preventDefault()
  if (!props.trackChatContext || !fileHost || !selectedFile.value) return
  void fileHost.follow(path, {
    relativeTo: workspaceFilePath(selectedFile.value.filePath, listedRoot),
    menu: event.type === 'contextmenu'
  })
}

async function openFile (item: WorkspaceEntry, options?: { persist?: boolean }): Promise<void> {
  if (item.type === 'directory') {
    toggleDirectory(item)
    return
  }
  if (!currentRootPath.value) return
  if (options?.persist !== false) closeFileTreeDrawer()
  // Only a user gesture may switch pages. Folder restore and background tree
  // refresh must not open an Office document or overwrite the selected code.
  if (props.trackChatContext) {
    const document = folderDocumentReference(listedRoot, item)
    if (document) {
      if (options?.persist !== false) emit('openDocument', document)
      return
    }
    if (options?.persist !== false && fileHost && listedRoot && isBinaryOutput(item.name) &&
        item.kind !== 'image' && item.kind !== 'svg') {
      await fileHost.follow(workspaceFilePath(item.path, listedRoot))
      return
    }
  }
  const request = ++fileRequest
  const root = currentRootPath.value
  if (item.kind === 'binary' || !window.electronAPI?.readFolderWorkspaceFile) {
    isLoadingFile.value = false
    showPreviewError(item)
    if (options?.persist !== false) emitWorkspaceState()
    return
  }

  isLoadingFile.value = true
  failedPreview.value = null
  currentActiveFilePath.value = item.path
  if (item.path !== selectedFile.value?.filePath) resetCodeSelection()
  try {
    const result = await window.electronAPI.readFolderWorkspaceFile(root, item.path)
    if (request !== fileRequest || root !== currentRootPath.value) return
    const previous = selectedFile.value
    if (!previous || previous.filePath !== result.filePath || previous.content !== result.content || previous.kind !== result.kind ||
        previous.imageDataUrl !== result.imageDataUrl || previous.size !== result.size || previous.truncated !== result.truncated) {
      resetCodeSelection()
      selectedFile.value = result
    }
    if (options?.persist !== false) emitWorkspaceState()
  } catch (error) {
    if (request !== fileRequest || root !== currentRootPath.value) return
    showPreviewError(item, error)
    if (options?.persist !== false) emitWorkspaceState()
  } finally {
    if (request === fileRequest) isLoadingFile.value = false
  }
}

/** Copies the conversation-bound folder state into the tab and reloads what changed. */
async function syncFromExternalProps (): Promise<void> {
  const rootPath = previewRoot.value
  const rootName = previewName.value
  const activeFilePath = props.activeFilePath || null
  const previousRootPath = currentRootPath.value
  const previousActiveFilePath = currentActiveFilePath.value

  currentRootPath.value = rootPath
  currentRootName.value = rootName
  currentActiveFilePath.value = activeFilePath

  if (rootPath !== previousRootPath) {
    treeRequest++
    fileRequest++
    isLoadingFile.value = false
    isLoadingTree.value = false
    failedPreview.value = null
    workspaceError.value = ''
    workspaceTreeDirty = false
    pendingWorkspaceRefreshFilePath = null
    resetCodeSelection()
    clearFileSearch()
    fileTree.value = []
    selectedFile.value = null
    highlightedDocument.value = ''
    expandedDirs.value = new Set()
    if (isActiveTab.value && rootPath) await loadWorkspaceTree(activeFilePath)
    return
  }
  if (!isActiveTab.value || !rootPath) return
  if (activeFilePath && activeFilePath !== previousActiveFilePath && selectedFile.value?.filePath !== activeFilePath) {
    if (findEntry(fileTree.value, activeFilePath)) await restorePreview(activeFilePath)
    else await loadWorkspaceTree(activeFilePath)
  }
}

watch(
  () => [previewRoot.value, previewName.value, props.activeFilePath] as const,
  () => {
    void syncFromExternalProps()
  }
)

watch(searchResults, () => { activeSearchIndex.value = 0 })
watch([searchResults, activeSearchIndex], () => {
  searchResultsRef.value?.children[activeSearchIndex.value]?.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })

watch(normalizedCodeSelection, () => updateCodeSelectionToolbarPosition(), { flush: 'post' })

async function handleTabActivated (): Promise<void> {
  if (isActiveTab.value) return
  isActiveTab.value = true
  scheduleVirtualUpdate()
  bindWorkspaceChangeListener()
  await syncFromExternalProps()
  if (currentRootPath.value && (workspaceTreeDirty || pendingWorkspaceRefreshFilePath || fileTree.value.length === 0)) {
    await refreshChangedWorkspace()
    return
  }
  if (interactive.value && !currentRootPath.value && !promptedForOpen.value) {
    promptedForOpen.value = true
    await chooseFolder()
  }
}

function handleTabDeactivated (): void {
  if (!isActiveTab.value) return
  isActiveTab.value = false
  promptedForOpen.value = false
}

watch(interactive, (active) => {
  if (active) bindWorkspaceShortcuts()
  else {
    isTreeDrawerOpen.value = false
    dragStartLine = null
    unbindWorkspaceShortcuts()
  }
}, { flush: 'sync' })

async function copyRootPath (): Promise<void> {
  if (!currentRootPath.value) return
  try {
    await navigator.clipboard.writeText(currentRootPath.value)
  } catch {
    // Clipboard writes can fail without permissions; the action is best-effort.
  }
}

onActivated(() => {
  void handleTabActivated()
})

onDeactivated(() => {
  handleTabDeactivated()
})

onMounted(() => {
  bindWorkspaceChangeListener()
})

onBeforeUnmount(() => {
  treeRequest++
  fileRequest++
  handleTabDeactivated()
  stopPreviewRenderLoops()
  if (workspaceRefreshTimer !== null) {
    window.clearTimeout(workspaceRefreshTimer)
    workspaceRefreshTimer = null
  }
  resizeObserver?.disconnect()
  workspaceChangeCleanup?.()
  workspaceChangeCleanup = null
})

defineExpose({
  chooseFolder,
  refreshWorkspace,
  copyRootPath
})
</script>

<template>
  <div ref="workspaceViewRef" class="folder-workspace-tab">
    <div class="workspace-shell">
      <div v-if="!currentRootPath" class="workspace-empty">
        <div class="workspace-empty-title">{{ $t('chatUi.noWorkspaceSelected') }}</div>
        <UiButton variant="secondary" size="sm" class="choose-folder-btn" type="button" :disabled="isPickingFolder" @click="chooseFolder">
          {{ isPickingFolder ? $t('chatUi.opening') : $t('chatUi.chooseFolder') }}
        </UiButton>
        <div v-if="workspaceError" class="workspace-error">{{ workspaceError }}</div>
      </div>

      <div v-else class="workspace-body" :class="{ 'tree-collapsed': !isFileTreeVisible, 'tree-drawer-mode': isTreeDrawerMode }">
        <div v-if="isTreeDrawerOpen" class="tree-drawer-backdrop" aria-hidden="true" @click="closeFileTreeDrawer"></div>
        <aside :id="fileTreeId" class="workspace-tree" :inert="!isFileTreeVisible">
          <div class="tree-root" :title="currentRootPath || undefined">
            <Folder aria-hidden="true" />
            <span class="tree-root-name">{{ currentRootName }}</span>
          </div>
          <div class="file-search">
            <Search class="file-search-icon" aria-hidden="true" />
            <UiInput as-child><input
              ref="fileSearchInputRef"
              v-model="fileSearchQuery"
              class="file-search-input"
              type="search"
              role="combobox"
              :aria-label="$t('chatUi.searchFilesPlaceholder')"
              :aria-expanded="hasFileSearch"
              :aria-controls="hasFileSearch ? searchListId : undefined"
              :aria-activedescendant="searchResults.length ? searchListId + '-' + activeSearchIndex : undefined"
              :placeholder="$t('chatUi.searchFilesPlaceholder')"
              @keydown="handleSearchKeydown"
            ></UiInput>
            <UiButton variant="ghost" size="icon-xs" v-if="fileSearchQuery" class="file-search-clear" type="button" :title="$t('common.clear')" @click="clearFileSearch"><X aria-hidden="true" /></UiButton>
          </div>
          <div v-if="hasFileSearch" :id="searchListId" ref="searchResultsRef" class="file-search-results" role="listbox" :aria-label="$t('chatUi.searchFilesPlaceholder')">
            <UiButton variant="secondary" size="sm"
              v-for="(item, index) in searchResults"
              :key="item.path"
              class="file-search-result"
              :id="searchListId + '-' + index"
              role="option"
              :aria-selected="index === activeSearchIndex"
              :data-doc="trackChatContext && folderDocumentExtension(item) || undefined"
              tabindex="-1"
              :class="{ active: index === activeSearchIndex }"
              type="button"
              :title="item.path"
              @mousedown.prevent
              @click="openSearchResult(item)"
              @contextmenu="fileMenu($event, item.path)"
            >
              <span class="file-search-result-icon"><UiIconText :text="getFileIcon(item)" /></span>
              <span class="file-search-result-copy">
                <strong>{{ item.name }}</strong>
                <small>{{ item.path }}</small>
              </span>
            </UiButton>
            <div v-if="searchResults.length === 0" class="file-search-empty">{{ $t('chatUi.noFileSearchMatches') }}</div>
          </div>
          <div v-if="workspaceError && fileTree.length" class="workspace-error inline">{{ workspaceError }}</div>
          <div v-if="isLoadingTree" class="tree-loading">{{ $t('chatUi.loadingPlain') }}</div>
          <div v-else-if="!hasFileSearch" ref="treeListRef" class="tree-list" v-memo="[flatFileTree, expandedDirs, selectedPath, trackChatContext, locale]">
            <UiButton variant="ghost" size="row"
              v-for="item in flatFileTree"
              :key="item.path"
              class="tree-item"
              :class="{ active: selectedPath === item.path, directory: item.type === 'directory' }"
              :data-doc="trackChatContext && folderDocumentExtension(item) || undefined"
              :aria-expanded="item.type === 'directory' ? expandedDirs.has(item.path) : undefined"
              :aria-current="selectedPath === item.path || undefined"
              :aria-label="trackChatContext && folderDocumentExtension(item) ? $t('chatUi.sidebarWorkOpenDocument', { name: item.name }) : undefined"
              type="button"
              :style="{ paddingLeft: `${7 + Math.min(6, item.depth) * 13}px` }"
              :title="item.path"
              @pointerenter="highlightedDocument = item.path"
              @focus="highlightedDocument = item.path"
              @click="openFile(item)"
              @contextmenu="fileMenu($event, item.path)"
            >
              <span class="tree-glyph" aria-hidden="true">
                <ChevronRight v-if="item.type === 'directory'" class="tree-chevron" />
                <ImageIcon v-else-if="item.kind === 'image' || item.kind === 'svg'" />
                <FileCode2 v-else-if="item.language && item.kind !== 'markdown'" />
                <FileText v-else />
              </span>
              <span class="tree-name">{{ item.name }}</span>
              <span v-if="item.kind === 'binary' || item.kind === 'large'" class="tree-badge">{{ getFileBadge(item) }}</span>
            </UiButton>
            <div v-if="!workspaceError && flatFileTree.length === 0" class="tree-empty">{{ $t('chatUi.noPreviewableFiles') }}</div>
          </div>
        </aside>

        <main class="workspace-preview" :class="{ 'empty-preview': !selectedFile }">
          <div class="preview-header">
            <UiButton ref="treeToggleRef" variant="ghost" size="icon-sm"
              class="workspace-icon-btn tree-toggle"
              :class="{ active: isFileTreeVisible }"
              type="button"
              :aria-label="isFileTreeVisible ? $t('chatUi.collapseFileTree') : $t('chatUi.expandFileTree')"
              :title="isFileTreeVisible ? $t('chatUi.collapseFileTree') : $t('chatUi.expandFileTree')"
              :aria-expanded="isFileTreeVisible"
              :aria-controls="fileTreeId"
              @click="toggleFileTree"
            >
              <SidebarIcon name="panel" :size="14" />
            </UiButton>
            <div class="preview-path">
              <UiSelect v-if="folders.length" :model-value="currentRootPath || undefined" @update:model-value="switchPreviewFolder">
                <UiSelectTrigger class="folder-switcher" size="sm" :aria-label="$t('chatUi.chooseFolder')" :title="currentRootPath || undefined">
                  <UiSelectValue>{{ currentRootName }}</UiSelectValue>
                </UiSelectTrigger>
                <UiSelectContent align="start">
                  <UiSelectItem v-for="folder in folders" :key="folder" :value="folder" :title="folder">
                    <span class="folder-option">{{ folder }}</span>
                  </UiSelectItem>
                </UiSelectContent>
              </UiSelect>
              <span v-else-if="currentRootName" class="path-root" :title="currentRootPath || undefined">{{ currentRootName }}</span>
              <ChevronRight v-if="currentRootName && selectedPath" class="path-sep" aria-hidden="true" />
              <span v-if="selectedPath" class="path-file" :title="selectedPath" @contextmenu="fileMenu($event, selectedPath)"><bdi dir="ltr">{{ selectedPath }}</bdi></span>
            </div>
            <div
              v-if="selectedFile && selectedFile.kind === 'svg' && selectedFile.imageDataUrl"
              class="preview-mode-toggle"
              role="group"
              aria-label="SVG"
            >
              <UiButton variant="secondary" size="sm"
                type="button"
                :class="{ active: svgPreviewMode === 'preview' }"
                @click="svgPreviewMode = 'preview'"
              >
                {{ $t('chatUi.svgPreview') }}
              </UiButton>
              <UiButton variant="secondary" size="sm"
                type="button"
                :class="{ active: svgPreviewMode === 'source' }"
                @click="svgPreviewMode = 'source'"
              >
                {{ $t('chatUi.svgSource') }}
              </UiButton>
            </div>
            <div v-if="selectedFile" class="preview-meta">
              <span class="preview-size">{{ formatFileSize(selectedFile.size) }}</span>
              <span v-if="lineCount > 0" class="preview-lines">{{ $t('chatUi.lineCount', { count: lineCount.toLocaleString(locale) }) }}</span>
              <span v-if="selectedFile.truncated" class="preview-truncated">{{ $t('chatUi.contentTruncated') }}</span>
            </div>
          </div>

            <template v-if="selectedFile">
              <div v-if="showImagePreview" class="image-preview">
                <img
                  v-if="selectedFile.imageDataUrl"
                  :src="selectedFile.imageDataUrl"
                  :alt="selectedFile.fileName"
                  draggable="false"
                >
              </div>
              <template v-else-if="selectedFile.isMarkdown">
                <div class="markdown-preview markdown-body" @click.capture="followMarkdownLink" @contextmenu="followMarkdownLink">
                  <div v-for="(html, index) in markdownChunks" :key="index" class="markdown-chunk" v-html="html"></div>
                </div>
              </template>
            <div
              v-else
              ref="codePreviewRef"
              class="code-preview"
              @scroll.passive="scheduleVirtualUpdate"
              @mousedown="startCodeTextSelection"
              @mouseup="handleCodeTextSelection"
              @touchend="handleCodeTextSelection"
            >
              <div ref="codeScrollRef" class="code-scroll" :style="codeScrollStyle">
                <div
                  v-for="line in renderedRows"
                  :key="line.number"
                  class="code-line virtual-row"
                  :style="{ top: `${line.top}px` }"
                  :class="{ selected: isCodeLineSelected(line.number), pending: codeSelectionStart === line.number && codeSelectionEnd === null }"
                  :data-line-number="line.number"
                >
                  <UiButton variant="ghost" size="inline"
                    class="line-number"
                    type="button"
                    :aria-pressed="isCodeLineSelected(line.number)"
                    :aria-label="$t('chatUi.selectCodeLine', { line: line.number })"
                    :title="$t('chatUi.selectCodeLine', { line: line.number })"
                    @click="selectCodeLine(line.number)"
                  >
                    {{ line.number }}
                  </UiButton>
                  <code class="code-line-content" v-html="line.html || '&nbsp;'"></code>
                </div>
              </div>
              <div
                v-if="normalizedCodeSelection"
                ref="codeSelectionToolbarRef"
                class="code-selection-popover"
                :style="codeSelectionToolbarStyle"
                @mousedown.stop
                @mouseup.stop
              >
                <span class="code-selection-range" :title="`${selectedFile.filePath}#${codeSelectionRange}`">{{ $t('chatUi.codeSelectionReady', { range: codeSelectionRange }) }}</span>
                <div class="code-selection-popover-actions">
                  <UiButton variant="default" size="xs" class="code-selection-insert" type="button" @mousedown.prevent @click="insertCodeSelectionTag">{{ $t('chatUi.insertCodeSelectionTag') }}</UiButton>
                  <UiButton v-if="chooseLightApp && trackChatContext" variant="ghost" size="icon-xs" type="button" :title="$t('lightAppUi.openWith')" :aria-label="$t('lightAppUi.openWith')" @mousedown.prevent @click="openCodeInLightApp"><Puzzle /></UiButton>
                  <UiButton variant="ghost" size="icon-xs" class="code-selection-cancel" type="button" :title="$t('common.cancel')" @mousedown.prevent @click="resetCodeSelection"><X aria-hidden="true" /></UiButton>
                </div>
              </div>
            </div>
          </template>

          <div v-else-if="isLoadingFile" class="preview-placeholder">{{ $t('chatUi.readingPlain') }}</div>
          <div v-else-if="workspaceError && !fileTree.length" class="preview-error" role="status">
            <Folder aria-hidden="true" />
            <span>{{ workspaceError }}</span>
            <UiButton variant="secondary" size="sm" type="button" :disabled="isPickingFolder" @click="chooseFolder">
              {{ $t('chatUi.workspaceOtherFolder') }}
            </UiButton>
          </div>
          <div v-else-if="fileError" class="preview-error" role="status">
            <FileText aria-hidden="true" />
            <span>{{ fileError }}</span>
            <UiButton variant="secondary" size="sm" type="button" @click="chooseAnotherFile">
              {{ $t('chatUi.sidebarWorkChooseAnother') }}
            </UiButton>
          </div>
          <div v-else-if="suggestedDocument" class="document-intro" :data-doc="folderDocumentExtension(suggestedDocument)">
            <span class="document-intro-icon" aria-hidden="true">{{ folderDocumentExtension(suggestedDocument) }}</span>
            <strong :title="suggestedDocument.path">{{ suggestedDocument.name }}</strong>
            <span v-if="suggestedDocument.size">{{ formatFileSize(suggestedDocument.size) }}</span>
            <UiButton variant="secondary" size="sm" type="button" @click="openFile(suggestedDocument)">
              {{ $t('chatUi.sidebarWorkView') }}
            </UiButton>
          </div>
          <div v-else class="preview-placeholder">{{ $t(isLoadingTree ? 'chatUi.loadingPlain' : 'chatUi.noPreviewableFiles') }}</div>
        </main>
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.folder-workspace-tab {
  container-type: inline-size;
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  @apply [background:var(--app-bg)] text-foreground;
  overflow: hidden;
}

.workspace-shell {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.tree-toggle {
  width: 28px;
  height: 28px;
  border-radius: var(--ui-radius-xs);
}

.tree-toggle.active {
  color: var(--ui-accent-ink);
  background: var(--app-accent-soft);
}

.workspace-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
}

.workspace-empty-title {
  @apply text-muted-foreground text-ui-caption font-bold;
}

.choose-folder-btn {
  @apply cursor-pointer;
}

.choose-folder-btn:disabled {
  cursor: progress;
  opacity: 0.72;
}

.workspace-body {
  --tree-width: clamp(188px, 28cqi, 282px);
  --path-height: 40px;
  flex: 1;
  min-height: 0;
  display: flex;
  position: relative;
  isolation: isolate;
  overflow: hidden;
}

.workspace-tree {
  width: var(--tree-width);
  flex: 0 0 var(--tree-width);
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid color-mix(in srgb, var(--app-border) 82%, transparent);
  background: color-mix(in srgb, var(--app-chat-canvas) 55%, var(--app-panel));
  transition: margin-left 0.22s ease, opacity 0.18s ease, visibility 0s linear 0s;
}

.tree-collapsed .workspace-tree {
  margin-left: calc(-1 * var(--tree-width));
  opacity: 0;
  visibility: hidden;
  transition: margin-left 0.22s ease, opacity 0.18s ease, visibility 0s linear 0.22s;
}

.tree-drawer-mode {
  --tree-width: min(300px, 84%);
}

.tree-drawer-mode .workspace-preview {
  position: relative;
  z-index: 0;
}

.tree-drawer-backdrop {
  position: absolute;
  z-index: 1;
  inset: var(--path-height) 0 0;
  background: rgb(0 0 0 / 22%);
}

.tree-drawer-mode .workspace-tree {
  position: absolute;
  z-index: 2;
  inset: var(--path-height) auto 0 0;
  margin-left: 0;
  background: var(--app-panel);
  box-shadow: var(--ui-shadow-floating);
  transition: transform 0.22s ease, visibility 0s linear;
}

.tree-drawer-mode.tree-collapsed .workspace-tree {
  transform: translateX(-100%);
  opacity: 1;
  transition: transform 0.22s ease, visibility 0s linear 0.22s;
}

.tree-drawer-mode .tree-root {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .workspace-body .workspace-tree {
    transition: none;
  }
}

.tree-root {
  flex: none;
  display: flex;
  height: var(--path-height);
  padding: 0 14px;
  align-items: center;
  gap: 7px;
  border-bottom: 1px solid var(--ui-stroke);
  @apply text-foreground text-ui-caption font-semibold;
}

.tree-root svg {
  width: 15px;
  height: 15px;
  flex: none;
  color: var(--ui-muted);
}

.tree-root-name {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.folder-switcher {
  width: auto;
  max-width: min(56%, 220px);
  min-width: 58px;
  padding-inline: 7px;
  font-size: inherit;
  font-weight: 600;
}

.folder-option {
  display: block;
  max-width: min(60vw, 480px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}

.file-search {
  position: relative;
  flex: none;
  padding: 8px 9px 3px;
}

.file-search-input {
  width: 100%;
  height: 30px;
  padding: 0 24px 0 29px;
  @apply text-ui-caption;
}

.file-search-icon {
  position: absolute;
  width: 14px;
  height: 14px;
  top: 16px;
  left: 18px;
  pointer-events: none;
  color: var(--ui-muted);
}

.file-search-clear {
  position: absolute;
  right: 13px;
  top: 12px;
  width: 22px;
  height: 22px;
}

.file-search-results {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 6px 8px;
}

.file-search-result {
  width: 100%;
  min-width: 0;
  display: flex;
  justify-content: flex-start;
  text-align: left;
  height: auto;
  padding: 7px 8px;
  gap: 8px;
  @apply cursor-pointer;
}

.file-search-result-icon {
  flex: 0 0 36px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[var(--ui-radius-sm)];
  background: color-mix(in srgb, var(--app-panel-muted) 84%, transparent);
  @apply text-muted-foreground text-[length:0.58rem];
  font-weight: 900;
}

.file-search-result-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.file-search-result-copy strong,
.file-search-result-copy small {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.file-search-result-copy strong {
  @apply text-(--app-text-strong) text-ui-caption;
}

.file-search-result-copy small {
  @apply text-muted-foreground text-ui-caption;
}

.file-search-empty {
  padding: 12px 8px 6px;
  @apply text-muted-foreground text-ui-caption text-center;
}

.tree-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px;
}

.tree-list::-webkit-scrollbar,
.file-search-results::-webkit-scrollbar {
  width: 9px;
  height: 9px;
}

.tree-list::-webkit-scrollbar-thumb,
.file-search-results::-webkit-scrollbar-thumb {
  border: 2px solid transparent;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-scrollbar) 78%, transparent);
  background-clip: padding-box;
}

.tree-list::-webkit-scrollbar-thumb:hover,
.file-search-results::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--app-scrollbar-hover) 88%, transparent);
  background-clip: padding-box;
}

.tree-item {
  width: 100%;
  min-width: 0;
  height: 29px;
  min-height: 0;
  padding-block: 0;
  padding-right: 7px;
  display: flex;
  align-items: center;
  gap: 7px;
  border-radius: var(--ui-radius-xs);
  @apply cursor-pointer;
}

.tree-item.active {
  @apply text-(--app-text-strong);
}

.file-search-result.active,
.tree-item.active {
  background: var(--app-accent-soft);
  color: var(--ui-ink);
}

[data-doc^="DOC"] { --file-ink: #2464b8 }
[data-doc^="XLS"] { --file-ink: #14784c }
[data-doc^="PPT"] { --file-ink: #b44722 }
[data-doc="PDF"] { --file-ink: #bb353c }

[data-doc] :is(.tree-badge, .file-search-result-icon) {
  background: color-mix(in srgb, var(--file-ink) 11%, var(--app-panel));
  color: color-mix(in srgb, var(--file-ink) 70%, var(--app-text-strong));
  font-size: 10px;
  letter-spacing: .025em;
  font-weight: 700;
}

.tree-glyph {
  display: flex;
  flex: none;
  color: var(--ui-muted);
}

.tree-item .tree-glyph svg {
  width: 14px;
  height: 14px;
  stroke-width: 1.65;
}

.tree-item.active .tree-glyph {
  color: var(--ui-accent-ink);
}

.tree-item[aria-expanded="true"] .tree-chevron { transform: rotate(90deg); }

.tree-item.directory, .tree-item.active {
  font-weight: 550;
  color: var(--ui-ink);
}

.tree-name {
  min-width: 0;
  text-align: left;
  flex: 1;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption;
}

.tree-badge {
  flex: 0 0 auto;
  max-width: 48px;
  overflow: hidden;
  @apply text-ellipsis;
  padding: 2px 5px;
  @apply rounded-[var(--ui-radius-sm)];
  background: color-mix(in srgb, var(--app-panel-muted) 80%, transparent);
  @apply text-muted-foreground text-ui-caption;
  font-weight: 800;
}

.tree-loading,
.tree-empty,
.workspace-error,
.preview-placeholder,
.preview-error {
  @apply text-muted-foreground text-ui-caption;
}

.workspace-error {
  color: var(--app-danger, #ef4444);
}

.workspace-error.inline {
  padding: 8px 10px;
}

.tree-empty {
  padding: 20px 8px;
  @apply text-center;
}

.tree-loading {
  padding: 12px;
}

.workspace-preview {
  container: file-view / inline-size;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--app-chat-canvas);
}

.document-intro {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: safe center;
  padding: 20px 14px;
  gap: 7px;
  @apply text-muted-foreground text-ui-caption;
}

.document-intro > strong {
  max-width: 100%;
  overflow-wrap: anywhere;
  text-align: center;
  @apply text-foreground text-ui-body;
}

.document-intro-icon {
  display: grid;
  width: 66px;
  height: 82px;
  flex-shrink: 0;
  place-items: center;
  margin-bottom: 8px;
  border: 1px solid color-mix(in srgb, var(--file-ink) 28%, transparent);
  background: color-mix(in srgb, var(--file-ink) 9%, var(--app-panel));
  color: color-mix(in srgb, var(--file-ink) 76%, var(--app-text-strong));
  font-weight: 750;
  border-radius: var(--ui-radius-sm);
  box-shadow: 0 3px 10px #00000006;
}

.document-intro > button { margin-top: 12px }

.preview-header {
  flex: none;
  height: var(--path-height);
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 0 15px 0 10px;
  border-bottom: 1px solid var(--ui-stroke);
  @apply text-foreground;
}

.preview-path {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ui-caption;
}

.path-root {
  flex-shrink: 0;
  max-width: 32%;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-muted-foreground;
}

.path-sep {
  width: 13px;
  height: 13px;
  flex: none;
  color: var(--ui-muted);
  opacity: .75;
}

/* Keep the filename readable when only the tail of a deep path fits. */
.path-file {
  min-width: 0;
  overflow: hidden;
  direction: rtl;
  text-align: left;
  @apply text-ellipsis whitespace-nowrap font-medium;
}

.preview-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  font-variant-numeric: tabular-nums;
  @apply text-muted-foreground text-ui-caption;
}

.preview-truncated { color: var(--app-warning-strong); }

@container file-view (max-width: 540px) {
  .preview-size { display: none; }
  .preview-header { padding-inline: 8px 12px; gap: 6px; }
}
@container file-view (max-width: 410px) {
  .preview-lines, .preview-path:has(.path-file) .path-root, .path-root + .path-sep { display: none; }
  .preview-meta:not(:has(.preview-truncated)) { display: none; }
}

.preview-mode-toggle {
  flex: none;
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--ui-radius-sm);
  background: var(--ui-field);
}

.preview-mode-toggle button {
  height: 24px;
  padding-inline: 8px;
  background: transparent;
  @apply text-ui-caption text-muted-foreground;
}

.preview-mode-toggle button.active {
  background: var(--ui-surface);
  color: var(--ui-ink);
}

.code-preview {
  --code-canvas: var(--app-chat-canvas);
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
  background: var(--code-canvas);
}

.code-selection-popover {
  position: absolute;
  z-index: 6;
  max-width: calc(100% - 16px);
  min-height: 34px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 5px 4px 10px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-sm);
  background: var(--ui-surface);
  box-shadow: var(--ui-shadow-floating);
  color: var(--ui-ink);
}

.code-selection-range {
  min-width: 0;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
  @apply text-ellipsis whitespace-nowrap text-ui-caption font-medium;
}

.code-selection-popover-actions {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.code-scroll {
  /* Keep the row box and the virtual window on the same pixel grid. */
  position: relative;
  display: block;
  margin: 0;
  padding: 0;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 13px;
  font-variant-ligatures: none;
  line-height: var(--code-row-height);
  white-space: pre;
  tab-size: 4;
  color: var(--ui-ink);
}

.code-line {
  --row-bg: var(--code-canvas);
  position: absolute;
  left: 0;
  display: flex;
  width: max-content;
  min-width: 100%;
  height: var(--code-row-height);
  line-height: inherit;
  background: var(--row-bg);
}

.code-line:hover {
  --row-bg: color-mix(in srgb, var(--ui-muted) 7%, var(--code-canvas));
}

.code-line.selected,
.code-line.pending {
  --row-bg: color-mix(in srgb, var(--ui-accent-ink) 14%, var(--code-canvas));
}

.line-number {
  position: sticky;
  left: 0;
  z-index: 2;
  display: block;
  flex: 0 0 58px;
  height: var(--code-row-height);
  min-height: 0;
  padding: 0 11px 0 2px;
  border: 0;
  border-radius: 0;
  background: var(--row-bg);
  transition: none;
  color: color-mix(in srgb, var(--ui-muted) 80%, var(--code-canvas));
  font: inherit;
  font-size: 12px;
  line-height: inherit;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: pre;
  user-select: none;
  cursor: pointer;
}

.code-line:hover .line-number {
  color: var(--ui-ink);
}

.line-number::after {
  content: '';
  position: absolute;
  inset: 0 -8px 0 100%;
  background: linear-gradient(to right, var(--row-bg), transparent);
  pointer-events: none;
}

.code-line:is(.selected, .pending) .line-number {
  box-shadow: inset 2px 0 var(--ui-accent-ink);
  color: var(--ui-accent-ink);
  font-weight: 600;
}

.line-number:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: -2px;
}

.code-line-content {
  flex: none;
  min-width: max-content;
  min-height: 0;
  height: var(--code-row-height);
  display: block;
  padding: 0 18px 0 12px;
  font: inherit;
  line-height: inherit;
  white-space: pre;
}

/* The workspace follows the window theme even when highlight.js's global
   stylesheet is loaded for the standalone viewer. */
.code-line-content :deep(.hljs-comment),
.code-line-content :deep(.hljs-quote) { color: light-dark(#657386, #8899ae); }
.code-line-content :deep(.hljs-keyword),
.code-line-content :deep(.hljs-selector-tag),
.code-line-content :deep(.hljs-doctag) { color: light-dark(#a52e65, #f58ba8); }
.code-line-content :deep(.hljs-section),
.code-line-content :deep(.hljs-title),
.code-line-content :deep(.hljs-selector-class) { color: light-dark(#7143ae, #c4a1fa); }
.code-line-content :deep(.hljs-string),
.code-line-content :deep(.hljs-regexp),
.code-line-content :deep(.hljs-addition) { color: light-dark(#147354, #83d6b0); }
.code-line-content :deep(.hljs-attr),
.code-line-content :deep(.hljs-number),
.code-line-content :deep(.hljs-literal),
.code-line-content :deep(.hljs-property),
.code-line-content :deep(.hljs-variable),
.code-line-content :deep(.hljs-attribute) { color: light-dark(#145eae, #85bfff); }
.code-line-content :deep(.hljs-built_in),
.code-line-content :deep(.hljs-type),
.code-line-content :deep(.hljs-symbol) { color: light-dark(#95550c, #efbc82); }
.code-line-content :deep(.hljs-tag),
.code-line-content :deep(.hljs-name),
.code-line-content :deep(.hljs-meta) { color: light-dark(#126c7b, #78ced4); }

.image-preview {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background-color: var(--app-chat-canvas);
  background-image:
    linear-gradient(45deg, rgba(148, 163, 184, 0.09) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(148, 163, 184, 0.09) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(148, 163, 184, 0.09) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(148, 163, 184, 0.09) 75%);
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
  background-size: 16px 16px;
}

.image-preview img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  @apply rounded-[var(--ui-radius-sm)];
  box-shadow: none;
  user-select: none;
}

.markdown-preview {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 18px 22px 28px;
  background: var(--app-chat-canvas);
  @apply text-foreground;
}

.preview-placeholder,
.preview-error {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.preview-error {
  min-height: 0;
  overflow: auto;
  flex-direction: column;
  justify-content: safe center;
  gap: 12px;
  text-align: center;
  @apply text-muted-foreground text-ui-caption;
}
</style>
