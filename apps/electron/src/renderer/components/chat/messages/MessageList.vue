<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { usePageInteraction } from '../../ui/page-interaction'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiFloatingSurface from '../../ui/popover/FloatingSurface.vue'
import UiButton from '../../ui/button/Button.vue'
import TooltipProvider from '../../ui/tooltip/TooltipProvider.vue'
import { ref, reactive, computed, watch, watchPostEffect, nextTick, onMounted, onUnmounted, provide, inject } from 'vue'
import { consumeNotificationFocus, sidebarNotificationFocus, type NotificationFocus } from '../layout/sidebar-notification-focus'
import { messageFilePath, openWorkspaceFileKey } from '../../workspace/workspace-file'
import { useChatLinkHandler } from '../message-links'
import { useI18n } from 'vue-i18n'
import { buildMessageBlocks, getContentExcerpt, getContentParts, hasRenderableContent, isStreamingAssistant } from '../message-utils'
import { copyTextToClipboard } from '../export-utils'
import type { ChatMessage, GalleryImage, FilePreviewState, MessageAnnotation, MessageAnnotationLocator, QuestionAnnotationNavigationEntry, QuestionNavigationEntry } from '../types'
import MessageRow from './MessageRow.vue'
import { SHORT_HISTORY_LIMIT, useMessageWindow } from './message-window'
import { messageBubbleContext } from './message-bubble-context'
import ImageLightbox from '../media/ImageLightbox.vue'
import type { ImageSelection } from '../media/image-gallery'
import MermaidPreviewDialog from '../media/MermaidPreviewDialog.vue'
import QuestionOutline from './QuestionOutline.vue'

const { locale } = useI18n()

const props = defineProps<{
  messages: ChatMessage[]
  isLoading: boolean
  filePreview: FilePreviewState
  assistantIcon?: string
  assistantName?: string
  editingMessageId?: string | null
  groupMode?: boolean
  mentionNames?: string[]
  readonly?: boolean
  sideChat?: boolean
  companion?: boolean
}>()

// Group histories arrive either with the first render or in a later snapshot.
// Keep the full array for reads, attachments and replies. After the newest
// batch mounts, the window below takes over for particularly large histories.
const GROUP_MESSAGE_BATCH_SIZE = 36
const firstMessageIndex = ref(0)
watch([() => props.groupMode, () => props.messages.length], ([group, count], [wasGroup, previousCount]) => {
  const start = group ? Math.max(0, count - GROUP_MESSAGE_BATCH_SIZE) : 0
  firstMessageIndex.value = wasGroup && previousCount ? Math.min(firstMessageIndex.value, start) : start
}, { immediate: true })

// Group visually adjacent human messages without changing message IDs,
// receipts, replies, or individual jump targets. Peer identity beats names.
function continuesMessage (message: ChatMessage, previous?: ChatMessage): boolean {
  if (!props.groupMode || !previous || message.role !== previous.role) return false
  const human = (item: ChatMessage) => item.role === 'user' || item.speakerKind === 'human'
  if (!human(message) || !human(previous)) return false
  if (message.online || previous.online) {
    return Boolean(message.online?.senderPeerId && previous.online?.senderPeerId
      && message.online.groupId === previous.online.groupId
      && message.online.senderPeerId === previous.online.senderPeerId)
  }
  return message.role === 'user'
}

// Logical row order and absolute indices remain available for navigation.
// mountedHistory selects the smaller set that gets Vue components.
const renderedMessages = computed(() => {
  const start = firstMessageIndex.value
  const rows = start ? props.messages.slice(start) : props.messages
  return rows.map((msg, offset) => {
    const index = start + offset
    return { msg, index, continuation: continuesMessage(msg, props.messages[index - 1]) }
  })
})

const emit = defineEmits<{
  (e: 'mentionAuthor', message: ChatMessage): void
  (e: 'replyMessage', message: ChatMessage): void
  (e: 'reactMessage', payload: {message: ChatMessage; emoji: string; active: boolean}): void
  (e: 'readOnlineMessages', messageIds: string[]): void
  (e: 'respondAuth', requestId: string, approved: boolean): void
  (e: 'respondSudoPassword', requestId: string, password: string | null): void
  (e: 'openFilePath', filePath: string): void
  (e: 'requestEditMessage', messageId: string): void
  (e: 'forkMessage', messageId: string): void
  (e: 'submitEdit', payload: { messageId: string; text: string; mode: 'fork' | 'inplace' }): void
  (e: 'cancelEdit'): void
  (e: 'addToContext', text: string): void
  (e: 'openQuickAsk', payload: { text: string; locator?: MessageAnnotationLocator; messageId: string | null; messageIndex: number; anchor: { left: number; top: number; right: number; bottom: number } }): void
  (e: 'removeMessageAnnotation', payload: { messageId: string | null; messageIndex: number; annotationId: string }): void
  (e: 'openAnnotationThread', payload: { messageId: string | null; messageIndex: number; annotationId: string; anchor: { left: number; top: number; right: number; bottom: number } }): void
  (e: 'openSubagent', taskId: string, keyboard: boolean, page?: import('../../workspace/subagent-workspace').TeamTab): void
  (e: 'openSubagents', keyboard: boolean): void
}>()

const messagesContainer = ref<HTMLElement | null>(null)
const enteringMessageIds = ref(new Set<string>())
const played = new Set<string>()
provide(messageBubbleContext, {played, lastStartedAt: -Infinity})
const collapsedThinking = reactive<Record<string, boolean>>({})
// The virtual history may unmount a row while the reader scrolls through its work.
const expandedTurns = reactive(new WeakSet<ChatMessage>())
watch(() => props.messages.map(message => message.id), (ids, previous) => {
  // The common append path only needs to mark new arrivals.
  if (previous.length && ids.length >= previous.length && previous.every((id, i) => ids[i] === id)) {
    for (let i = previous.length; i < ids.length; i++) {
      const id = ids[i]
      if (id) enteringMessageIds.value.add(id)
    }
    return
  }
  const entering = new Set<string>()
  // LAN reconciliation can reorder or replace rows. Remember only the current
  // history, including rows outside the virtual viewport.
  const known = new Set(previous)
  const historyLoad = previous.length === 0 && ids.length > 2 && !props.isLoading
  for (const id of ids) {
    if (id && (enteringMessageIds.value.has(id) || (!known.has(id) && !historyLoad))) entering.add(id)
    known.delete(id)
  }
  if (known.size) {
    // MessageRow keys bubbles as <message id>:<block index>. IDs can contain colons.
    for (const key of played) {
      if (known.has(key.slice(0, key.lastIndexOf(':')))) played.delete(key)
    }
    const stale = new Set(Object.keys(collapsedThinking))
    if (stale.size) {
      for (const [index, message] of props.messages.entries()) {
        if (message.thinking) stale.delete(`legacy-thinking-${index}`)
        for (const block of message.blocks || []) stale.delete(block.id)
      }
      for (const id of stale) delete collapsedThinking[id]
    }
  }
  enteringMessageIds.value = entering
}, {flush: 'sync'})
const messageStream = ref<HTMLElement | null>(null)
const dockClearance = ref<HTMLElement | null>(null)
const lightboxRef = ref<InstanceType<typeof ImageLightbox> | null>(null)
const attachmentPreviewUrl = ref<string | null>(null)
const gallerySnapshot = ref<GalleryImage[] | null>(null)
const selectionToolbarRef = ref<HTMLElement | null>(null)

/**
 * Completed writes disambiguate short mentions and help recover stale links.
 * Commands may also produce files without a file_preview event.
 */
function collectWrittenFiles (paths: Set<string>, message: ChatMessage): void {
  for (const block of message.blocks || []) {
    if (block.kind === 'file_preview' && !block.active && block.filePath.trim()) paths.add(block.filePath.trim())
  }
}
// A new tool or content block in the live turn should only scan that turn.
const earlierWrittenFiles = computed(() => {
  const paths = new Set<string>()
  for (let i = 0; i < props.messages.length - 1; i++) collectWrittenFiles(paths, props.messages[i])
  return paths
})
const writtenFilePaths = computed<string[]>(previous => {
  const paths = new Set(earlierWrittenFiles.value)
  const last = props.messages.at(-1)
  if (last) collectWrittenFiles(paths, last)
  const next = Array.from(paths)
  return previous?.length === next.length && previous.every((path, i) => path === next[i]) ? previous : next
})
provide('chatWrittenFilePaths', writtenFilePaths)
provide('chatMentionNames', computed(() => props.mentionNames || []))
const activeMermaidPreview = ref<{ code: string } | null>(null)
const scrollTop = ref(0)
const viewportVisible = ref(false)
const autoStickEnabled = ref(true)
const atBottom = ref(true)
const newMessageCount = ref(0)
const selectionCopyMenu = reactive({ visible: false, text: '', x: 0, y: 0, copied: false })
// Selection toolbar: 加入上下文 / 快速问答 — appears under a mouse selection
// inside the message list, like the right-click copy menu but committed on
// mouseup rather than contextmenu.
const selectionToolbar = reactive({
  visible: false,
  text: '',
  x: 0,
  y: 0,
  anchor: null as { left: number; top: number; right: number; bottom: number } | null,
  locator: null as MessageAnnotationLocator | null,
  messageId: null as string | null,
  messageIndex: -1
})
const galleryActive = ref(false)
let containerObserver: ResizeObserver | null = null
let programmaticScrollFrameId: number | null = null
let selectionCopyResetTimer: number | null = null
let bottomScrollScheduled = false
let jumpHighlightTimer: number | null = null
const highlightedMessageKey = ref<string | null>(null)
const historyWindow = useMessageWindow({
  history: renderedMessages,
  container: messagesContainer,
  follow: autoStickEnabled,
  editingId: () => props.editingMessageId,
  setScrollTop: setContainerScrollTop
})
const { origin: historyOrigin, mounted: mountedHistory, enabled: windowed, measureRow: vMeasureRow } = historyWindow

const RESTORE_AUTO_SCROLL_THRESHOLD = 4
const SELECTION_COPY_MENU_WIDTH = 112
const SELECTION_COPY_MENU_HEIGHT = 40
const SELECTION_TOOLBAR_WIDTH = 188
const SELECTION_TOOLBAR_HEIGHT = 40

const dateAnchorLabel = computed(() => {
  const date = new Date()
  const dateText = new Intl.DateTimeFormat(locale.value, {
    month: 'numeric',
    day: 'numeric'
  }).format(date)
  return `${locale.value.startsWith('zh') ? '今天' : 'Today'} · ${dateText}`
})

const latestAssistantMessageIndex = computed(() => {
  for (let i = props.messages.length - 1; i >= 0; i--) {
    if (props.messages[i].role === 'assistant') return i
  }
  return -1
})

// The last finished output can precede tools, an error, or a new streaming draft.
// Use absolute indices so scrolling the virtual window never promotes an older row.
const latestExport = computed(() => {
  const latest = latestAssistantMessageIndex.value
  for (let messageIndex = latest; messageIndex >= 0; messageIndex--) {
    const msg = props.messages[messageIndex]
    if (msg.role !== 'assistant' || msg.speakerKind === 'human') continue
    const blocks = buildMessageBlocks(msg, messageIndex, props.filePreview, latest, props.isLoading)
    const streaming = isStreamingAssistant(msg, messageIndex, latest, props.isLoading)
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex--) {
      if (streaming && blockIndex === blocks.length - 1) continue
      const block = blocks[blockIndex]
      if (block.kind === 'content' && hasRenderableContent(block.content)) return { messageIndex, blockIndex }
    }
  }
  return null
})

const questionEntries = computed<QuestionNavigationEntry[]>(() => {
  const entries: QuestionNavigationEntry[] = []
  let annotations: QuestionAnnotationNavigationEntry[] | undefined
  props.messages.forEach((message, messageIndex) => {
    if (message.role === 'user') {
      annotations = []
      entries.push({
        key: message.id || `question-${messageIndex}`,
        messageIndex,
        excerpt: getContentExcerpt(message.content, 120),
        annotations
      })
    } else if (annotations && message.role === 'assistant' && message.annotations) {
      for (const annotation of message.annotations) {
        annotations.push({
          id: annotation.id,
          messageIndex,
          excerpt: getAnnotationExcerpt(annotation),
          status: getAnnotationStatus(annotation)
        })
      }
    }
  })
  return entries
})

function getAnnotationExcerpt (annotation: MessageAnnotation): string {
  return (annotation.locator?.exact || annotation.text).replace(/\s+/g, ' ').trim().slice(0, 72)
}

function getAnnotationStatus (annotation: MessageAnnotation): QuestionAnnotationNavigationEntry['status'] {
  if (annotation.status) return annotation.status
  return annotation.turns?.some(turn => turn.status === 'generating') ? 'generating' : 'resolved'
}

const lastMessageGrowthKey = computed(() => {
  const message = props.messages[props.messages.length - 1]
  if (!message) return ''
  const contentLength = typeof message.content === 'string'
    ? message.content.length
    : Array.isArray(message.content)
      ? message.content.reduce((total, part) => total + (part.text?.length || 0) + (part.image_url?.url?.length || 0), 0)
      : 0
  return `${contentLength}:${message.thinking?.length || 0}:${message.blocks?.length || 0}:${message.toolRuns?.length || 0}`
})

const galleryImages = computed<GalleryImage[]>(() => {
  if (!galleryActive.value) return []
  if (gallerySnapshot.value) return gallerySnapshot.value
  const images: GalleryImage[] = []
  props.messages.forEach((message, messageIndex) => {
    buildMessageBlocks(message, messageIndex, props.filePreview, latestAssistantMessageIndex.value, props.isLoading)
      .forEach((block, blockIndex) => {
        if (block.kind !== 'content') return
        getContentParts(block.content).forEach((part, partIndex) => {
          if (part.type === 'image_url' && part.image_url?.url) {
            images.push({ url: part.image_url.url, messageIndex, blockIndex, partIndex })
          }
        })
      })
  })
  if (attachmentPreviewUrl.value) {
    images.push({ url: attachmentPreviewUrl.value, messageIndex: -1, blockIndex: -1, partIndex: -1 })
  }
  return images
})

function getMessageKey (message: ChatMessage, index: number): string {
  return message.id || `message-${index}`
}

function toggleThinking (id: string): void {
  if (isThinkingCollapsed(id)) collapsedThinking[id] = false
  else delete collapsedThinking[id]
}

function isThinkingCollapsed (id: string): boolean {
  return collapsedThinking[id] !== false
}

function toggleTurn (message: ChatMessage): void {
  // Expanding a long log at the bottom must not scroll its heading out of view.
  autoStickEnabled.value = false
  bottomScrollScheduled = false
  if (expandedTurns.has(message)) expandedTurns.delete(message)
  else expandedTurns.add(message)
  void nextTick(() => {
    syncViewportState()
    autoStickEnabled.value = atBottom.value
  })
}

async function openLightbox (messageIndex: number, blockIndex: number, partIndex: number): Promise<void> {
  const history = props.messages
  attachmentPreviewUrl.value = null
  galleryActive.value = true
  await nextTick()
  if (galleryActive.value && props.messages === history) {
    gallerySnapshot.value = [...galleryImages.value]
    lightboxRef.value?.open(messageIndex, blockIndex, partIndex)
  }
}

async function openAttachmentLightbox (image: string | ImageSelection): Promise<void> {
  if (typeof image !== 'string') {
    if (!image.images[image.index]) return
    // Keep live tool and Markdown galleries in the order the user clicked,
    // even as new screenshots arrive or the row leaves the virtual window.
    gallerySnapshot.value = image.images.map((item, partIndex) => ({
      ...item, messageIndex: -1, blockIndex: -1, partIndex
    }))
    const snapshot = gallerySnapshot.value
    galleryActive.value = true
    await nextTick()
    if (gallerySnapshot.value === snapshot) lightboxRef.value?.open(-1, -1, image.index)
    return
  }
  const imageUrl = image
  attachmentPreviewUrl.value = imageUrl
  galleryActive.value = true
  await nextTick()
  if (!galleryActive.value || attachmentPreviewUrl.value !== imageUrl) return
  gallerySnapshot.value = [...galleryImages.value]
  lightboxRef.value?.open(-1, -1, -1)
}

function closeLightbox (): void {
  galleryActive.value = false
  gallerySnapshot.value = null
  attachmentPreviewUrl.value = null
}

function openMermaidPreview (code: string): void {
  activeMermaidPreview.value = { code }
}

function closeMermaidPreview (): void {
  activeMermaidPreview.value = null
}

const fileHost = inject(openWorkspaceFileKey, null)
const followWebLink = useChatLinkHandler()

function followFile (filePath: string, target?: Element, menu = false): void {
  const messageId = target?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
  if (fileHost && !props.readonly) void fileHost.follow(filePath, { menu, messageId, writtenPaths: writtenFilePaths.value })
  else emit('openFilePath', filePath)
}

function handleMessageLinkClick (event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  const path = messageFilePath(target)
  if (path) {
    // The entire file affordance is independent of its parent tool disclosure.
    event.preventDefault()
    event.stopPropagation()
    followFile(path, target)
    return
  }
  followWebLink(event)
}

function hideSelectionCopyMenu (): void {
  selectionCopyMenu.visible = false
  selectionCopyMenu.copied = false
}

function getChatSelectionText (): string {
  const selection = window.getSelection()
  const container = messagesContainer.value
  if (!selection || selection.isCollapsed || !container) return ''
  const text = selection.toString().trim()
  if (!text) return ''
  for (let index = 0; index < selection.rangeCount; index++) {
    if (selection.getRangeAt(index).intersectsNode(container)) return text
  }
  return ''
}

function positionSelectionCopyMenu (event: MouseEvent): void {
  selectionCopyMenu.x = Math.max(8, Math.min(event.clientX, window.innerWidth - SELECTION_COPY_MENU_WIDTH - 8))
  selectionCopyMenu.y = Math.max(8, Math.min(event.clientY, window.innerHeight - SELECTION_COPY_MENU_HEIGHT - 8))
}

function handleSelectionContextMenu (event: MouseEvent): void {
  const filePath = event.target instanceof Element && messageFilePath(event.target)
  if (filePath && fileHost && !props.readonly) {
    event.preventDefault()
    hideSelectionCopyMenu()
    hideSelectionToolbar()
    followFile(filePath, event.target as Element, true)
    return
  }
  const selectedText = getChatSelectionText()
  if (!selectedText) {
    hideSelectionCopyMenu()
    return
  }
  event.preventDefault()
  positionSelectionCopyMenu(event)
  selectionCopyMenu.text = selectedText
  selectionCopyMenu.visible = true
  selectionCopyMenu.copied = false
}

function handleDocumentSelectionChange (): void {
  if (!getChatSelectionText()) {
    hideSelectionCopyMenu()
    hideSelectionToolbar()
  }
}

async function copySelectedText (): Promise<void> {
  if (!selectionCopyMenu.text) return
  try {
    await copyTextToClipboard(selectionCopyMenu.text)
    selectionCopyMenu.copied = true
    if (selectionCopyResetTimer != null) window.clearTimeout(selectionCopyResetTimer)
    selectionCopyResetTimer = window.setTimeout(() => {
      hideSelectionCopyMenu()
      selectionCopyResetTimer = null
    }, 700)
  } catch (error) {
    console.error('Failed to copy selected message text:', error)
    hideSelectionCopyMenu()
  }
}

function hideSelectionToolbar (): void {
  selectionToolbar.visible = false
  selectionToolbar.text = ''
  selectionToolbar.messageId = null
  selectionToolbar.messageIndex = -1
  selectionToolbar.locator = null
}

/** Message element that owns the current selection anchor, if any. */
function resolveSelectionMessageAnchor (): HTMLElement | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const anchorNode = selection.anchorNode
  const element = anchorNode?.nodeType === Node.TEXT_NODE ? anchorNode.parentElement : anchorNode as HTMLElement | null
  return element?.closest('[data-message-index]') as HTMLElement | null
}

function normalizeAnnotationText (text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Return a normalized text offset for a DOM range inside one content block. */
function getNormalizedRangeOffset (root: HTMLElement, container: Node, offset: number): number {
  try {
    const before = document.createRange()
    before.selectNodeContents(root)
    before.setEnd(container, offset)
    return normalizeAnnotationText(before.toString()).length
  } catch {
    return 0
  }
}

function buildSelectionLocator (selectedText: string, selection: Selection, blockRoot: HTMLElement | null): MessageAnnotationLocator | undefined {
  if (!blockRoot || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  const exact = normalizeAnnotationText(selectedText)
  if (!exact) return undefined
  const blockText = normalizeAnnotationText(blockRoot.textContent || '')
  const rawStart = getNormalizedRangeOffset(blockRoot, range.startContainer, range.startOffset)
  const startOffset = Math.max(0, Math.min(rawStart, blockText.length))
  const endOffset = Math.max(startOffset, Math.min(startOffset + exact.length, blockText.length))
  const contextLength = 48
  const rawBlockIndex = Number.parseInt(blockRoot.closest('[data-block-index]')?.getAttribute('data-block-index') || '', 10)
  return {
    version: 1,
    exact,
    prefix: blockText.slice(Math.max(0, startOffset - contextLength), startOffset),
    suffix: blockText.slice(endOffset, endOffset + contextLength),
    blockIndex: Number.isFinite(rawBlockIndex) ? rawBlockIndex : undefined,
    startOffset,
    endOffset,
    status: 'resolved'
  }
}

function showSelectionToolbar (event?: MouseEvent): void {
  if (props.readonly) {
    hideSelectionToolbar()
    return
  }
  // Right-button release belongs to the context menu, not this toolbar.
  if (event && event.button !== 0) return
  const text = getChatSelectionText()
  if (!text) {
    hideSelectionToolbar()
    return
  }
  const selection = window.getSelection()
  const container = messagesContainer.value
  if (!selection || selection.rangeCount === 0 || !container) {
    hideSelectionToolbar()
    return
  }

  const rect = selection.getRangeAt(0).getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    hideSelectionToolbar()
    return
  }

  const messageAnchor = resolveSelectionMessageAnchor()
  const blockRoot = (selection.anchorNode?.nodeType === Node.TEXT_NODE
    ? selection.anchorNode.parentElement
    : selection.anchorNode as HTMLElement | null)?.closest('.message-text') as HTMLElement | null
  selectionToolbar.text = text
  selectionToolbar.anchor = rect.toJSON()
  selectionToolbar.messageId = messageAnchor?.getAttribute('data-message-id') || null
  selectionToolbar.messageIndex = messageAnchor
    ? Number.parseInt(messageAnchor.getAttribute('data-message-index') || '', 10)
    : -1
  if (Number.isNaN(selectionToolbar.messageIndex)) selectionToolbar.messageIndex = -1
  selectionToolbar.locator = buildSelectionLocator(text, selection, blockRoot) || null

  const centerX = rect.left + rect.width / 2
  selectionToolbar.x = Math.max(8, Math.min(centerX - SELECTION_TOOLBAR_WIDTH / 2, window.innerWidth - SELECTION_TOOLBAR_WIDTH - 8))
  const belowY = rect.bottom + 8
  if (belowY + SELECTION_TOOLBAR_HEIGHT > window.innerHeight - 8 && rect.top - SELECTION_TOOLBAR_HEIGHT - 8 > 8) {
    selectionToolbar.y = rect.top - SELECTION_TOOLBAR_HEIGHT - 8
  } else {
    selectionToolbar.y = belowY
  }
  selectionToolbar.visible = true
}

function addSelectionToContext (): void {
  const text = selectionToolbar.text
  hideSelectionToolbar()
  window.getSelection()?.removeAllRanges()
  if (text) emit('addToContext', text)
}

function openQuickAskForSelection (): void {
  const { text, locator, anchor, messageId, messageIndex } = selectionToolbar
  hideSelectionToolbar()
  window.getSelection()?.removeAllRanges()
  if (text && anchor) emit('openQuickAsk', { text, locator: locator || undefined, messageId, messageIndex, anchor })
}

// Hide the toolbar on the NEXT press outside it — mousedown, not click, so the
// click that follows the selecting gesture can't immediately dismiss it.
function handleGlobalMousedown (event: MouseEvent): void {
  if (!selectionToolbar.visible) return
  const target = event.target as Node | null
  if (selectionToolbarRef.value && target && selectionToolbarRef.value.contains(target)) return
  hideSelectionToolbar()
}

function handleGlobalKeydown (event: KeyboardEvent): void {
  if (event.key === 'Escape' && selectionToolbar.visible) hideSelectionToolbar()
}

watch(usePageInteraction(), interactive => {
  if (interactive) return
  hideSelectionCopyMenu()
  hideSelectionToolbar()
  closeLightbox()
  closeMermaidPreview()
})

function hasVisibleViewport (): boolean {
  const element = messagesContainer.value
  return Boolean(element && element.clientHeight > 0 && element.clientWidth > 0 && document.visibilityState !== 'hidden')
}

function syncViewportState (): void {
  const element = messagesContainer.value
  if (!element || !hasVisibleViewport()) {
    viewportVisible.value = false
    return
  }
  viewportVisible.value = true
  const end = element.scrollHeight - element.clientHeight
  scrollTop.value = Math.max(0, Math.min(element.scrollTop, end))
  atBottom.value = end - scrollTop.value <= (dockClearance.value?.offsetHeight ?? 0) + RESTORE_AUTO_SCROLL_THRESHOLD
  if (atBottom.value) newMessageCount.value = 0
}

function markProgrammaticScroll (): void {
  if (programmaticScrollFrameId != null) window.cancelAnimationFrame(programmaticScrollFrameId)
  programmaticScrollFrameId = window.requestAnimationFrame(() => {
    programmaticScrollFrameId = null
  })
}

function setContainerScrollTop (element: HTMLElement, top: number): void {
  if (!hasVisibleViewport()) return
  markProgrammaticScroll()
  element.scrollTop = top
  syncViewportState()
}

function flushScrollToBottom (manual = false): void {
  bottomScrollScheduled = false
  const element = messagesContainer.value
  if (!element || !hasVisibleViewport()) return
  // Streaming follows the transcript, never the extra space under floating
  // controls. Keep any extra distance the reader already scrolled by hand.
  const end = element.scrollHeight - element.clientHeight
  const clearance = dockClearance.value?.offsetHeight ?? 0
  setContainerScrollTop(element, manual ? end : Math.max(element.scrollTop, end - clearance))
  atBottom.value = true
  newMessageCount.value = 0
  autoStickEnabled.value = true
}

function scrollToBottom (manual = false): void {
  if (!hasVisibleViewport() || bottomScrollScheduled) return
  bottomScrollScheduled = true
  historyWindow.tail()
  nextTick(() => {
    if (!bottomScrollScheduled) return
    // Commit the bottom seek after Vue patches, before paint. Deferring a
    // ResizeObserver correction to rAF otherwise leaves one stale frame.
    flushScrollToBottom(manual)
  })
}

// scrollTop is rounded to device pixels. Carry subpixel differences forward
// so they don't accumulate into visible drift across many batches.
let scrollRemainder = 0
function prependGroupHistory (): void {
  const element = messagesContainer.value
  const anchor = autoStickEnabled.value ? null : messageStream.value?.querySelector<HTMLElement>('[data-message-index]')
  const previousTop = anchor?.getBoundingClientRect().top ?? 0
  // Once the window handles mounting, restore the remaining logical rows in
  // one step. Idle work must not repeatedly remap a growing group history.
  firstMessageIndex.value = props.messages.length > SHORT_HISTORY_LIMIT
    ? 0
    : Math.max(0, firstMessageIndex.value - GROUP_MESSAGE_BATCH_SIZE)
  void nextTick(() => {
    if (!element || messagesContainer.value !== element) return
    // Native scroll anchoring is disabled on this container. Preserve the
    // reader's position using the actual height added above the previous row.
    if (autoStickEnabled.value) {
      scrollRemainder = 0
      flushScrollToBottom()
    } else if (anchor?.isConnected) {
      const top = element.scrollTop + anchor.getBoundingClientRect().top - previousTop + scrollRemainder
      setContainerScrollTop(element, top)
      scrollRemainder = Math.abs(top - element.scrollTop) < 1 ? top - element.scrollTop : 0
    }
  })
}

watch(firstMessageIndex, (start, _, onCleanup) => {
  if (!start) return
  // Give the latest rows a paint before scheduling each older batch. The
  // watcher cancels pending work on a jump, history clear or room switch.
  let cancelIdle: (() => void) | undefined
  const frame = window.requestAnimationFrame(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(prependGroupHistory, { timeout: 200 })
      cancelIdle = () => window.cancelIdleCallback(id)
    } else {
      const id = window.setTimeout(prependGroupHistory, 16)
      cancelIdle = () => window.clearTimeout(id)
    }
  })
  onCleanup(() => {
    window.cancelAnimationFrame(frame)
    cancelIdle?.()
  })
}, { immediate: true })

function returnToBottom(): void {
  const element = messagesContainer.value
  if (!element) return
  const distance = element.scrollHeight - element.scrollTop - element.clientHeight
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (distance <= Math.max(600, element.clientHeight * 1.5) && !reducedMotion) {
    autoStickEnabled.value = false
    bottomScrollScheduled = false
    element.scrollTo({top: element.scrollHeight, behavior: 'smooth'})
  } else {
    scrollToBottom(true)
  }
}

const hasOnlineMessages=computed(()=>props.messages.some(message=>Boolean(message.online)))
function reportVisibleOnlineMessages(): void {
  if(!hasOnlineMessages.value) return
  const element = messagesContainer.value
  if (!element || document.visibilityState !== 'visible' || (typeof document.hasFocus==='function' && !document.hasFocus()) || !element.getClientRects().length) return
  const bounds = element.getBoundingClientRect()
  const headerInset = parseFloat(getComputedStyle(element).getPropertyValue('--chat-header-inset')) || 44
  const dock = element.closest('.chat-main')?.querySelector('.chat-bottom-dock')
  const dockTop = dock?.getBoundingClientRect().top ?? bounds.bottom
  const detailTop = dock?.querySelector('.task-detail:not([inert])')?.getBoundingClientRect().top ?? bounds.bottom
  const rows = element.querySelectorAll<HTMLElement>('[data-message-index]')
  const visibleTop = bounds.top + headerInset
  const visibleBottom = Math.min(bounds.bottom, dockTop, detailTop)
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (rows[middle].getBoundingClientRect().bottom <= visibleTop) low = middle + 1
    else high = middle
  }
  const visible: string[] = []
  for (let index = low; index < rows.length; index++) {
    const row = rows[index]
    if (row.getBoundingClientRect().top >= visibleBottom) break
    const message = props.messages[Number(row.dataset.messageIndex)]
    if (message?.online && message.role !== 'user') visible.push(message.online.messageId)
  }
  if (visible.length) emit('readOnlineMessages',visible)
}
let readReportTimer: ReturnType<typeof setInterval> | undefined
let pendingReadReport: ReturnType<typeof setTimeout> | undefined
function scheduleVisibleReadReport(): void {
  if (pendingReadReport) return
  pendingReadReport = setTimeout(() => {
    pendingReadReport = undefined
    reportVisibleOnlineMessages()
  }, 200)
}
onMounted(()=>{
  readReportTimer=setInterval(reportVisibleOnlineMessages,3000)
  window.addEventListener('focus',reportVisibleOnlineMessages)
  // A cached timeline can be present at mount without any later prop change.
  if (props.groupMode && hasOnlineMessages.value) scheduleVisibleReadReport()
})
onUnmounted(()=>{clearInterval(readReportTimer);clearTimeout(pendingReadReport);window.removeEventListener('focus',reportVisibleOnlineMessages)})
watch(()=>props.messages,()=>{void nextTick(reportVisibleOnlineMessages)},{flush:'post'})

function handleScroll (): void {
  if (hasOnlineMessages.value) scheduleVisibleReadReport()
  hideSelectionCopyMenu()
  hideSelectionToolbar()
  const element = messagesContainer.value
  if (!element) return
  if (!viewportVisible.value) {
    syncViewportState()
    historyWindow.refresh()
    return
  }
  const previousTop = scrollTop.value
  syncViewportState()
  // Layout reconciliation and our own bottom-seek can also emit scroll events.
  // Only a genuine manual upward scroll releases the bottom lock.
  if (programmaticScrollFrameId == null && !bottomScrollScheduled) {
    if (atBottom.value) autoStickEnabled.value = true
    else if (scrollTop.value < previousTop) autoStickEnabled.value = false
  }
  historyWindow.refresh()
}

function handleWheel (event: WheelEvent): void {
  hideSelectionCopyMenu()
  hideSelectionToolbar()
  // Observe upward intent only. The native scroll view owns displacement,
  // gesture release and momentum; this listener must never block scrolling.
  if (event.deltaY < 0 && !event.ctrlKey && !galleryActive.value) {
    autoStickEnabled.value = false
    bottomScrollScheduled = false
  }
}

// A group may finish opening after its mention read mark has cleared.
// Match both IDs before reusing the existing virtual-history jump.
const canRevealNotification = usePageInteraction()
watchPostEffect(onCleanup => {
  const target = sidebarNotificationFocus.value
  if (target?.kind !== 'mention' || !canRevealNotification.value || !viewportVisible.value || !props.groupMode ||
      props.sideChat || !messagesContainer.value) return
  const matches = (row: ChatMessage) => row.online?.groupId === target.groupId && row.online.messageId === target.id
  const index = props.messages.findIndex(matches)
  if (index < 0) return
  const frame = window.requestAnimationFrame(() => {
    jumpToMessageIndex({ messageIndex: index, notification: target })
  })
  onCleanup(() => window.cancelAnimationFrame(frame))
})

function jumpToMessageIndex (payload: { messageIndex: number; annotationId?: string; notification?: NotificationFocus }): void {
  let index = payload.messageIndex
  const notice = payload.notification
  // The virtual history can re-render between revealing a batch and placing
  // its highlight. Resolve by both IDs again after each render, never by a
  // stale array offset, and keep a newer user selection authoritative.
  if (notice) {
    if (notice.kind !== 'mention' || notice !== sidebarNotificationFocus.value || !canRevealNotification.value || !hasVisibleViewport()) return
    const online = props.messages[index]?.online
    if (online?.groupId !== notice.groupId || online.messageId !== notice.id) {
      index = props.messages.findIndex(row => row.online?.groupId === notice.groupId && row.online.messageId === notice.id)
    }
  }
  const element = messagesContainer.value
  const message = props.messages[index]
  if (!element || !message) return
  if (index < firstMessageIndex.value || historyWindow.reveal(index)) {
    autoStickEnabled.value = false
    bottomScrollScheduled = false
    if (index < firstMessageIndex.value) firstMessageIndex.value = props.messages.length > SHORT_HISTORY_LIMIT ? 0 : index
    void nextTick(() => jumpToMessageIndex(payload))
    return
  }
  const target = element.querySelector<HTMLElement>(`[data-message-index="${index}"]`)
  if (!target || (notice && !consumeNotificationFocus(notice))) return
  autoStickEnabled.value = false
  bottomScrollScheduled = false
  const selector = payload.annotationId && `[data-annotation-id="${CSS.escape(payload.annotationId)}"]`
  if (selector && message.turnDurationMs != null && !expandedTurns.has(message) && !target.querySelector(selector)) {
    // Mount the hidden blocks before measuring. ContentBlock marks the text on its next tick.
    expandedTurns.add(message)
    void nextTick(() => jumpToMessageIndex(payload))
    return
  }
  historyWindow.measureForJump()
  const topInset = Number.parseFloat(getComputedStyle(element).scrollPaddingTop) || 24
  setContainerScrollTop(element, Math.max(0, target.offsetTop - topInset))
  highlightedMessageKey.value = getMessageKey(message, index)
  if (jumpHighlightTimer != null) window.clearTimeout(jumpHighlightTimer)
  jumpHighlightTimer = window.setTimeout(() => {
    highlightedMessageKey.value = null
    jumpHighlightTimer = null
  }, 1500)

  if (!selector) return
  nextTick(() => {
    const mark = target.querySelector<HTMLElement>(selector)
    if (!mark) return
    const containerRect = element.getBoundingClientRect()
    const markRect = mark.getBoundingClientRect()
    setContainerScrollTop(element, element.scrollTop + markRect.top - containerRect.top - element.clientHeight / 2 + markRect.height / 2)
    mark.classList.add('outline-navigation-focus')
    window.setTimeout(() => mark.classList.remove('outline-navigation-focus'), 1200)
    const annotation = message.annotations?.find(item => item.id === payload.annotationId)
    if (!annotation) return
    nextTick(() => emit('openAnnotationThread', {
      messageId: message.id || null,
      messageIndex: index,
      annotationId: annotation.id,
      anchor: mark.getBoundingClientRect().toJSON()
    }))
  })
}

watch(
  () => props.isLoading,
  (loading, wasLoading) => {
    if (!loading && wasLoading) {
      const lastIndex = props.messages.length - 1
      const last = lastIndex >= 0 ? props.messages[lastIndex] : null
      if (last?.role === 'assistant') {
        buildMessageBlocks(last, lastIndex, props.filePreview, latestAssistantMessageIndex.value, false)
          .forEach(block => {
            if (block.kind === 'thinking') delete collapsedThinking[block.id]
          })
      }
    }
  }
)

watch(
  () => props.messages,
  (messages, previous) => {
    if (messages !== previous) {
      if (autoStickEnabled.value) markProgrammaticScroll()
      syncViewportState()
      if (autoStickEnabled.value) nextTick(scrollToBottom)
    }
  }
)

// A refreshed group snapshot can reorder messages. Legacy rows have no ID,
// so compare the rows themselves rather than reusing their array positions.
watch(
  () => props.messages.map(message => message.id || message),
  (ids, previous) => {
    if (!previous.length) return
    const known = new Set(previous)
    const firstKnown = ids.findIndex(id => known.has(id))
    if (firstKnown < 0) {
      newMessageCount.value = 0
      closeLightbox()
      return
    }
    if (!autoStickEnabled.value) {
      newMessageCount.value += ids.filter((id, index) => index > firstKnown && !known.has(id)).length
    }
  }
)

watch(
  () => props.messages.length,
  () => {
    if (autoStickEnabled.value) nextTick(scrollToBottom)
  }
)

watch(lastMessageGrowthKey, () => {
  if (autoStickEnabled.value) nextTick(scrollToBottom)
})

watch(
  [() => props.filePreview.active, () => props.filePreview.filePath],
  () => {
    if (autoStickEnabled.value) nextTick(scrollToBottom)
  }
)

onMounted(() => {
  document.addEventListener('click', hideSelectionCopyMenu)
  document.addEventListener('selectionchange', handleDocumentSelectionChange)
  document.addEventListener('visibilitychange', syncViewportState)
  window.addEventListener('blur', hideSelectionCopyMenu)
  window.addEventListener('blur', hideSelectionToolbar)
  document.addEventListener('mousedown', handleGlobalMousedown)
  document.addEventListener('keydown', handleGlobalKeydown)
  syncViewportState()
  if (props.messages.length > 0) nextTick(scrollToBottom)
  if (typeof ResizeObserver !== 'undefined' && messagesContainer.value) {
    containerObserver = new ResizeObserver(() => {
      // Only message/viewport resizing affects the bottom lock. The floating
      // composer's animation must not reflow or scroll the history each frame.
      const keepAtBottom = autoStickEnabled.value
      syncViewportState()
      if (keepAtBottom) scrollToBottom()
      else historyWindow.refresh()
    })
    containerObserver.observe(messagesContainer.value)
    if(messageStream.value) containerObserver.observe(messageStream.value)
  }
})

watch(messageStream,(element,previous)=>{
  if(previous) containerObserver?.unobserve(previous)
  if(element) containerObserver?.observe(element)
},{flush:'post'})
defineExpose({ scrollToBottom: () => scrollToBottom(true), readingLatest: computed(() => viewportVisible.value && atBottom.value) })

onUnmounted(() => {
  document.removeEventListener('click', hideSelectionCopyMenu)
  document.removeEventListener('selectionchange', handleDocumentSelectionChange)
  document.removeEventListener('visibilitychange', syncViewportState)
  window.removeEventListener('blur', hideSelectionCopyMenu)
  window.removeEventListener('blur', hideSelectionToolbar)
  document.removeEventListener('mousedown', handleGlobalMousedown)
  document.removeEventListener('keydown', handleGlobalKeydown)
  if (selectionCopyResetTimer != null) window.clearTimeout(selectionCopyResetTimer)
  if (programmaticScrollFrameId != null) window.cancelAnimationFrame(programmaticScrollFrameId)
  if (jumpHighlightTimer != null) window.clearTimeout(jumpHighlightTimer)
  containerObserver?.disconnect()
  containerObserver = null
})
</script>

<template>
  <div class="message-list-shell" :class="{ 'direct-chat': !props.groupMode, 'companion-chat': props.companion }">
    <QuestionOutline
      v-if="!props.groupMode && questionEntries.length > 0"
      :questions="questionEntries"
      @jump="jumpToMessageIndex"
    />
    <div
      ref="messagesContainer"
      class="chat-messages"
      @scroll.passive="handleScroll"
      @wheel.capture.passive="handleWheel"
      @click.capture="handleMessageLinkClick"
      @auxclick.capture="followWebLink"
      @contextmenu="handleSelectionContextMenu"
      @mouseup="showSelectionToolbar"
    >
      <div v-if="props.messages.length === 0 && !$slots.followup" class="empty-state">
        <slot name="empty">
          <div class="empty-state-card">
            <div class="empty-state-icon">AI</div>
            <h3>{{ $t('chatUi.emptyChatTitle') }}</h3>
            <p>{{ $t('chatUi.emptyChatHint') }}</p>
            <ul>
              <li>{{ $t('chatUi.emptyChatIdeaCreateWebApp') }}</li>
              <li>{{ $t('chatUi.emptyChatIdeaModifyProject') }}</li>
              <li>{{ $t('chatUi.emptyChatIdeaAnalyzeData') }}</li>
              <li>{{ $t('chatUi.emptyChatIdeaDebugApi') }}</li>
            </ul>
          </div>
        </slot>
      </div>
      <div v-else ref="messageStream" class="message-stream">
        <div v-if="props.messages.length > 0" class="message-date-divider" aria-hidden="true">
          <span>{{ dateAnchorLabel }}</span>
        </div>
        <div v-if="windowed" ref="historyOrigin" class="message-spacer" aria-hidden="true"></div>
        <TooltipProvider :delay-duration="300" :skip-delay-duration="400" disable-hoverable-content ignore-non-keyboard-focus>
          <template
            v-for="{ msg, index, continuation, space } in mountedHistory.rows"
            :key="getMessageKey(msg, index)"
          >
        <div v-if="space" class="message-spacer" :style="{ height: space + 'px' }" aria-hidden="true"></div>
        <div
          v-measure-row="windowed"
          class="message-item"
          :data-message-index="index"
          :data-message-id="msg.id || null"
          :class="{ 'with-leading-gap': index > 0 && !continuation, 'message-continuation': continuation, 'jump-highlight': getMessageKey(msg, index) === highlightedMessageKey }"
        >
          <MessageRow
            :msg="msg"
            :continuation="continuation"
            :joins-next="Boolean(renderedMessages[index - firstMessageIndex + 1]?.continuation)"
            :animate-entrance="Boolean(msg.id && enteringMessageIds.has(msg.id)) || (props.isLoading && props.messages.length <= 2 && msg.role === 'user')"
            :index="index"
            :is-loading="props.isLoading"
            :latest-assistant-message-index="latestAssistantMessageIndex"
            :pinned-export-index="latestExport?.messageIndex === index ? latestExport.blockIndex : -1"
            :file-preview="props.filePreview"
            :collapsed-thinking="collapsedThinking"
            :turn-expanded="expandedTurns.has(msg)"
            :assistant-icon="props.assistantIcon"
            :assistant-name="props.assistantName"
            :editing-message-id="props.editingMessageId"
            :readonly="props.readonly"
            :side-chat="props.sideChat"
            :companion="props.companion"
            @respond-auth="(requestId, approved) => emit('respondAuth', requestId, approved)"
            @respond-sudo-password="(requestId, password) => emit('respondSudoPassword', requestId, password)"
            @toggle-thinking="toggleThinking"
            @toggle-turn="toggleTurn(msg)"
            @open-lightbox="(mi, bi, pi) => openLightbox(mi, bi, pi)"
            @open-attachment-lightbox="openAttachmentLightbox"
            @open-mermaid-preview="openMermaidPreview"
            @request-edit-message="(messageId) => emit('requestEditMessage', messageId)"
            @react-message="payload => emit('reactMessage', payload)"
            @mention-author="message => emit('mentionAuthor', message)"
            @reply-message="message => emit('replyMessage', message)"
            @jump-reply="messageId => { const index = props.messages.findIndex(m=>m.online?.messageId===messageId); if(index>=0) jumpToMessageIndex({messageIndex:index}) }"
            @fork-message="(messageId) => emit('forkMessage', messageId)"
            @submit-edit="(payload) => emit('submitEdit', payload)"
            @cancel-edit="() => emit('cancelEdit')"
            @remove-annotation="(annotationId) => emit('removeMessageAnnotation', { messageId: msg.id || null, messageIndex: index, annotationId })"
            @open-annotation-thread="({ annotationId, anchor }) => emit('openAnnotationThread', { messageId: msg.id || null, messageIndex: index, annotationId, anchor })"
            @open-file-path="followFile"
            @open-subagent="(taskId, keyboard, page) => emit('openSubagent', taskId, keyboard, page)"
            @open-subagents="keyboard => emit('openSubagents', keyboard)"
          />
        </div>
          </template>
        </TooltipProvider>
        <div v-if="mountedHistory.after" class="message-spacer" :style="{ height: mountedHistory.after + 'px' }" aria-hidden="true"></div>
        <slot name="followup" />
      </div>
      <div ref="dockClearance" class="dock-clearance" aria-hidden="true"></div>

      <UiPageTeleport>
        <ImageLightbox v-if="galleryActive" ref="lightboxRef" :images="galleryImages" @close="closeLightbox" />
      </UiPageTeleport>
      <UiPageTeleport>
        <MermaidPreviewDialog :diagram="activeMermaidPreview" @close="closeMermaidPreview" />
      </UiPageTeleport>

      <UiPageTeleport>
        <UiFloatingSurface v-if="selectionToolbar.visible"><div

          ref="selectionToolbarRef"
          class="message-selection-toolbar"
          :style="{ left: `${selectionToolbar.x}px`, top: `${selectionToolbar.y}px` }"
          @mousedown.prevent
          @click.stop
          @contextmenu.prevent
        >
          <UiButton variant="ghost" size="sm" class="message-selection-toolbar-action" type="button" @click.stop="addSelectionToContext">
            {{ $t('chatUi.addToContext') }}
          </UiButton>
          <span v-if="!sideChat" class="message-selection-toolbar-divider" aria-hidden="true"></span>
          <UiButton v-if="!sideChat" variant="ghost" size="sm" class="message-selection-toolbar-action" type="button" @click.stop="openQuickAskForSelection">
            {{ $t('chatUi.quickAskAction') }}
          </UiButton>
        </div></UiFloatingSurface>
        <div
          v-if="selectionCopyMenu.visible"
          class="message-selection-copy-menu"
          :style="{ left: `${selectionCopyMenu.x}px`, top: `${selectionCopyMenu.y}px` }"
          @mousedown.prevent
          @click.stop
          @contextmenu.prevent
        >
          <UiButton variant="ghost" size="sm" class="message-selection-copy-action" type="button" @click.stop="copySelectedText">
            <UiIconText :text="selectionCopyMenu.copied ? $t('chatUi.copied') : $t('chatUi.copy')" />
          </UiButton>
        </div>
      </UiPageTeleport>
    </div>
    <Transition name="return-bottom">
      <UiButton variant="ghost" size="inline" v-if="!atBottom && viewportVisible" type="button" class="return-bottom-button" :class="{ 'has-new-messages': newMessageCount > 0 }" :aria-label="newMessageCount ? $t('chatUi.newMessages', {count: newMessageCount}) : $t('chatUi.backToBottom')" @click="returnToBottom">
        <UiIcon name="arrow-down-to-line" />
        <span class="return-bottom-label"><span aria-live="polite">{{ newMessageCount ? $t('chatUi.newMessages', {count: newMessageCount}) : '' }}</span></span>
      </UiButton>
    </Transition>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-list-shell {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  @apply [background:var(--app-chat-canvas)];
}

.direct-chat {
  --chat-message-track-max: 1080px;
  --chat-assistant-content-max: 100%;
  --chat-outline-gutter: max(20px, var(--chat-message-gutter, 27px));
}

.direct-chat.companion-chat {
  /* From 1040px of usable space, share extra width evenly between the
     reading column and its margins. Use the settled width during drawer motion. */
  --chat-message-track-max: clamp(760px, 240px + var(--chat-final-track-width, 0px) / 2, 960px);
}

.chat-messages {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* With sidebar + workspace open the panel can drop to its protected
     minimum; nothing inside the stream may widen it into a horizontal
     scrollbar (wide children scroll themselves). `clip` avoids turning the
     list into a horizontal scroll container; `hidden` is the fallback. */
  overflow-x: hidden;
  overflow-x: clip;
  /* This inset belongs to the scrolling content, not the viewport: messages
     start below the header, then pass behind it as the user scrolls. */
  padding: calc(var(--chat-header-inset, 0px) + 17px) var(--chat-message-gutter, 27px) calc(var(--chat-input-card-inset, 100px) + 12px);
  padding-inline-start: var(--chat-message-start-gutter, var(--chat-message-gutter, 27px));
  scroll-padding-top: calc(var(--chat-header-inset, 0px) + 24px);
  scrollbar-gutter: stable;
  overscroll-behavior-y: contain;
  overflow-anchor: none;
  position: relative;
  @apply [background:var(--app-chat-canvas)];
}

.direct-chat .chat-messages {
  scrollbar-gutter: stable both-edges;
}

/* Keep the outline inside the same end gutter when the workspace resizes. */
.direct-chat:has(> .question-outline) .chat-messages {
  padding-inline-end: var(--chat-outline-gutter);
}

/* Only manual scrolling needs the extra range. Keep it outside the observed stream. */
.dock-clearance {
  flex: 0 0 var(--chat-dock-overlap, 0px);
}

.message-date-divider {
  flex: 0 0 auto;
  margin-top: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 0 4px;
  @apply text-(--app-text-faint);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  @apply text-ui-caption;
  letter-spacing: normal;
  @apply whitespace-nowrap;
}

.message-date-divider::before,
.message-date-divider::after {
  content: '';
  height: 1px;
  flex: 1;
  @apply [background:var(--app-border)];
}

.message-stream {
  /* Keep dock height changes out of the message subtree. */
  --chat-dock-overlap: initial;
  display: flex;
  flex-direction: column;
  flex: none;
  min-width: 0;
  width: 100%;
}
.message-item {
  flex: 0 0 auto;
  width: var(--chat-final-track-width, 100%);
  margin-inline: auto;
}

.direct-chat :is(.message-item, .message-date-divider) {
  width: min(100%, var(--chat-final-track-width, 100%), var(--chat-message-track-max));
  margin-inline: auto;
}

.message-item:empty { display: none; }

.message-item.with-leading-gap {
  padding-top: 15px;
}

.message-item.message-continuation { padding-top: 6px; }
.direct-chat .message-item:has(+ .message-item .subagent-delegation.managed) :deep(.message-row.user) { padding-bottom: 0; }
.direct-chat .message-item:has(+ .message-item .subagent-delegation.managed) :deep(.message-column.user) {
  width: min(90%, var(--chat-user-message-max,820px));
}
.direct-chat .message-item.with-leading-gap:has(.subagent-delegation.managed) { padding-top: 2px; }
.direct-chat .message-item:has(.subagent-delegation.managed) :deep(.message-flow) { gap: 10px; }
.message-item:last-child > :deep(.message-row) { padding-bottom:0; }

.message-item.jump-highlight {
  position: relative;
  outline: none;
  border: 0;
  box-shadow: none;
}
.message-item.jump-highlight::before {
  content: '';
  position: absolute;
  inset: -12px -16px;
  z-index: 0;
  pointer-events: none;
  border-radius: var(--ui-radius-card);
  animation: jump-highlight-fade 1.5s cubic-bezier(.2, .8, .3, 1) forwards;
}
.message-item.jump-highlight > .message-row { position:relative; z-index:1; }

@keyframes jump-highlight-fade {
  0% { background-color: transparent; }
  18%, 55% { background-color: var(--app-warning-soft, rgba(221, 154, 46, 0.14)); }
  100% { background-color: transparent; }
}
@media (prefers-reduced-motion: reduce) {
  .message-item.jump-highlight::before { animation:none; background-color:var(--app-warning-soft, rgba(221, 154, 46, 0.14)); }
}

.message-spacer {
  width: 100%;
  flex: 0 0 auto;
}

.message-selection-copy-menu {
  position: fixed;
  z-index: 5000;
  padding: 4px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)];
  box-shadow: none;
}

.message-selection-toolbar {
  position: fixed;
  z-index: 5000;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)];
  box-shadow: none;
}

.message-selection-toolbar-action {
  @apply whitespace-nowrap cursor-pointer;
}

.message-selection-toolbar-divider {
  width: 1px;
  height: 18px;
  @apply [background:var(--app-border)];
}

.message-selection-copy-action {
  min-width: 96px;
  @apply cursor-pointer;
}

.empty-state {
  min-height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 0;
}

.empty-state-card {
  width: min(720px, 100%);
  padding: 28px 30px;
  @apply rounded-[var(--ui-radius-large)];
  border: 1px solid var(--app-border-strong);
  background: var(--ui-surface);
  @apply text-foreground;
}

.empty-state-icon {
  width: 48px;
  height: 48px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-lg;
  background: linear-gradient(135deg, var(--ui-primary), var(--ui-primary-hover));
  @apply text-primary-foreground text-[length:0.95rem] font-bold;
  letter-spacing: 0.04em;
}

.empty-state-card h3 {
  margin: 18px 0 8px;
  @apply text-(--app-text-strong);
}

.empty-state-card p {
  margin: 0;
  @apply text-muted-foreground;
  line-height: 1.7;
}

.empty-state-card ul {
  margin: 18px 0 0;
  padding-left: 1.25rem;
  @apply text-(--app-text-soft);
  line-height: 1.8;
}

@media (max-width: 860px) {
  .direct-chat {
    --chat-outline-gutter: 20px;
  }

  .chat-messages {
    padding: calc(var(--chat-header-inset, 0px) + 20px) 16px calc(var(--chat-input-card-inset, 12px) + 12px);
  }

  .empty-state-card {
    width: min(100%, 640px);
  }
}

.return-bottom-button {
  position: absolute;
  bottom: calc(var(--chat-input-card-inset, 100px) + 12px);
  translate: 0 calc(0px - var(--chat-dock-overlap, 0px));
  right: 24px;
  z-index: 8;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0;
  min-width: 36px;
  height: 36px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--ui-muted) 12%, transparent);
  border-radius: 18px;
  background: var(--ui-surface);
  color: var(--ui-accent-ink);
  cursor: pointer;
  box-shadow: 0 2px 8px rgb(0 0 0 / 5%);
  transition: translate 260ms cubic-bezier(.22,1,.36,1), padding 440ms cubic-bezier(.22,1,.36,1), background 160ms ease;
}
.return-bottom-button :deep(svg) { width:18px; height:18px; flex-shrink:0; }
.return-bottom-label { display:grid; grid-template-columns:0fr; opacity:0; transition:grid-template-columns 440ms cubic-bezier(.22,1,.36,1), opacity 220ms ease, margin 440ms cubic-bezier(.22,1,.36,1); margin-left:0; }
.return-bottom-label > span { min-width:0; overflow:hidden; white-space:nowrap; font-size:12px; }
.return-bottom-button.has-new-messages { padding-inline:12px; }
.return-bottom-button.has-new-messages .return-bottom-label { grid-template-columns:1fr; opacity:1; margin-left:7px; }
.return-bottom-button:hover { background:var(--ui-field); }
.return-bottom-button:focus-visible { outline:2px solid var(--ui-focus); outline-offset:2px; }
.return-bottom-enter-active, .return-bottom-leave-active { transition:transform 360ms cubic-bezier(.22,1,.36,1),opacity 180ms ease; }
.return-bottom-enter-from, .return-bottom-leave-to { transform:translateY(8px) scale(.9); opacity:0; }
@media(prefers-reduced-motion:reduce) { .return-bottom-button, .return-bottom-label, .return-bottom-enter-active, .return-bottom-leave-active { transition:none; } }
</style>
