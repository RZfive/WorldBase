<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import MessageBubble from '../messages/MessageBubble.vue'
import { emojiOnlyCount } from '../emoji'
import UiButton from '../../ui/button/Button.vue'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { renderMarkdown } from '../markdown'
import { getContentParts, hasRenderableContent, collapseWhitespace } from '../message-utils'
import { splitMarkdownWithMermaid, type MarkdownSegment } from '../mermaid'
import {
  buildAssistantExportBaseName,
  copyTextToClipboard,
  downloadDataUrlFile,
  downloadMarkdownFile,
  messageContentToMarkdown,
  renderElementToPngDataUrl
} from '../export-utils'
import type { AnnotationAnchor, ChatMessageBlock, MessageAnnotation, MessageAnnotationLocator } from '../types'
import MermaidDiagram from '../media/MermaidDiagram.vue'
import { vStableImages, vStableImage } from '../media/image-stability'

type ExportKind = 'md' | 'image' | 'copy'
type ExportState = 'idle' | 'pending' | 'done' | 'error'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'content' }>
  role: string
  bubbleOutgoing?: boolean
  animateEntrance?: boolean
  bubbleKey?: string
  messageIndex: number
  blockIndex: number
  isStreamingBlock: boolean
  messageText: string
  annotations?: MessageAnnotation[]
}>()

const emojiCount = computed(() => {
  if (props.role !== 'user') return 0
  const content = props.block.content
  if (typeof content === 'string') return emojiOnlyCount(content)
  return content.every(part => part.type === 'text')
    ? emojiOnlyCount(content.map(part => part.text || '').join('')) : 0
})

const emit = defineEmits<{
  (e: 'openLightbox', messageIndex: number, blockIndex: number, partIndex: number): void
  (e: 'openMermaidPreview', code: string): void
  (e: 'removeAnnotation', annotationId: string): void
  (e: 'openAnnotationThread', payload: { annotationId: string; anchor: AnnotationAnchor }): void
}>()

const chatMentionNames = inject<Readonly<Ref<string[]>>>('chatMentionNames', ref([]))

const { t } = useI18n()
const exportCaptureRef = ref<HTMLElement | null>(null)
function setExportCaptureRef(element: unknown): void {
  exportCaptureRef.value = element instanceof HTMLElement ? element
    : (element as { $el?: HTMLElement } | null)?.$el || null
}
const markdownExportState = ref<ExportState>('idle')
const imageExportState = ref<ExportState>('idle')
const copyExportState = ref<ExportState>('idle')

const exportStateRefs: Record<ExportKind, Ref<ExportState>> = {
  md: markdownExportState,
  image: imageExportState,
  copy: copyExportState
}

const exportResetTimers: Record<ExportKind, number | null> = {
  md: null,
  image: null,
  copy: null
}

const exportStateLabelKeys: Record<ExportKind, Record<ExportState, string>> = {
  md: {
    idle: 'chatUi.exportMarkdown',
    pending: 'chatUi.exporting',
    done: 'chatUi.exportSaved',
    error: 'chatUi.exportFailed'
  },
  image: {
    idle: 'chatUi.exportLongImage',
    pending: 'chatUi.generatingEllipsis',
    done: 'chatUi.exportSaved',
    error: 'chatUi.exportFailed'
  },
  copy: {
    idle: 'chatUi.copy',
    pending: 'chatUi.copying',
    done: 'chatUi.copied',
    error: 'chatUi.exportFailed'
  }
}

const canExport = computed(() => {
  return props.role === 'assistant' && !props.isStreamingBlock && hasRenderableContent(props.block.content)
})

function getTextSegments (text?: string) {
  return splitMarkdownWithMermaid(text || '')
}

// design v1.7 motion: the streaming caret lives at the TEXT tail —a 2.5px
// signature-gradient lightbar with soft glow, injected inline into the last
// rendered block so it hugs the newest character.
const STREAM_CARET_HTML = '<span class="stream-caret" aria-hidden="true"></span>'

function withStreamCaret (html: string): string {
  const trimmed = html.trimEnd()
  if (!trimmed) return STREAM_CARET_HTML
  // Raw code/preview surfaces would read the caret as markup —skip them.
  if (/<\/(pre|code|table)>$/i.test(trimmed)) return trimmed
  const injected = trimmed.replace(/(<\/(p|li|h[1-6]|blockquote)>\s*)$/, `${STREAM_CARET_HTML}$1`)
  return injected === trimmed ? `${trimmed}${STREAM_CARET_HTML}` : injected
}

function renderSegmentHtml (text: string): string {
  const html = renderMarkdown(text, { mentionNames: chatMentionNames.value })
  return props.isStreamingBlock ? withStreamCaret(html) : html
}

function getMermaidPreviewText (code: string): string {
  return `\`\`\`mermaid\n${code}\n\`\`\``
}

function getExportState (kind: ExportKind): ExportState {
  return exportStateRefs[kind].value
}

function clearResetTimer (kind: ExportKind) {
  const timer = exportResetTimers[kind]
  if (timer != null) {
    window.clearTimeout(timer)
  }
  exportResetTimers[kind] = null
}

function setExportState (kind: ExportKind, state: ExportState) {
  clearResetTimer(kind)
  exportStateRefs[kind].value = state

  if (state === 'done' || state === 'error') {
    const timeoutId = window.setTimeout(() => {
      exportStateRefs[kind].value = 'idle'
      exportResetTimers[kind] = null
    }, 2200)
    exportResetTimers[kind] = timeoutId
  }
}

function getExportLabel (kind: ExportKind): string {
  return t(exportStateLabelKeys[kind][getExportState(kind)])
}

async function exportMarkdown (): Promise<void> {
  if (!canExport.value || markdownExportState.value === 'pending') return

  setExportState('md', 'pending')
  try {
    const markdown = messageContentToMarkdown(props.block.content)
    const fileName = `${buildAssistantExportBaseName()}.md`

    if (window.electronAPI?.saveMarkdownToFile) {
      const result = await window.electronAPI.saveMarkdownToFile(markdown, fileName)
      if (result?.canceled) {
        setExportState('md', 'idle')
        return
      }
    } else {
      downloadMarkdownFile(markdown, fileName)
    }

    setExportState('md', 'done')
  } catch (error) {
    console.error('Failed to export markdown:', error)
    setExportState('md', 'error')
  }
}

async function exportLongImage (): Promise<void> {
  if (!canExport.value || imageExportState.value === 'pending' || !exportCaptureRef.value) return

  setExportState('image', 'pending')
  try {
    const dataUrl = await renderElementToPngDataUrl(exportCaptureRef.value)
    const fileName = `${buildAssistantExportBaseName()}.png`

    if (window.electronAPI?.saveImageToFile) {
      const result = await window.electronAPI.saveImageToFile(dataUrl, fileName)
      if (result?.canceled) {
        setExportState('image', 'idle')
        return
      }
    } else {
      downloadDataUrlFile(dataUrl, fileName)
    }

    setExportState('image', 'done')
  } catch (error) {
    console.error('Failed to export long image:', error)
    setExportState('image', 'error')
  }
}

async function copyMessageContent (): Promise<void> {
  if (!canExport.value || copyExportState.value === 'pending') return

  setExportState('copy', 'pending')
  try {
    await copyTextToClipboard(messageContentToMarkdown(props.block.content))
    setExportState('copy', 'done')
  } catch (error) {
    console.error('Failed to copy message content:', error)
    setExportState('copy', 'error')
  }
}

// ---------------------------------------------------------------------------
// Quick-ask annotations: wrap the annotated text range in a
// `.chat-annotation-mark` span after each render and show a hover bubble with
// the question + answer. Marks are re-applied after every re-render because
// v-html replaces the DOM wholesale.
// ---------------------------------------------------------------------------

const activeAnnotationId = ref<string | null>(null)
const activeAnnotationPos = ref<{ x: number; y: number; anchor: AnnotationAnchor } | null>(null)
let annotationHideTimer: number | null = null
const ANNOTATION_BUBBLE_WIDTH = 340
const ANNOTATION_BUBBLE_GAP = 8

// Looked up from props on every access so a generating turn refreshes the
// bubble in place the moment its flight resolves.
const activeAnnotation = computed<MessageAnnotation | null>(() => {
  const id = activeAnnotationId.value
  if (!id) return null
  return (props.annotations || []).find(item => item.id === id) || null
})

const activeAnnotationTurn = computed(() => {
  const annotation = activeAnnotation.value
  return annotation?.turns?.[annotation.turns.length - 1] || null
})

function hideAnnotationBubble (): void {
  activeAnnotationId.value = null
  activeAnnotationPos.value = null
}

function openAnnotationThreadFor (annotation: MessageAnnotation, anchor: AnnotationAnchor): void {
  if (annotationHideTimer != null) {
    window.clearTimeout(annotationHideTimer)
    annotationHideTimer = null
  }
  hideAnnotationBubble()
  emit('openAnnotationThread', { annotationId: annotation.id, anchor })
}

function handleAnnotationClick (event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const mark = target?.closest('.chat-annotation-mark') as HTMLElement | null
  if (!mark) return
  const annotationId = mark.dataset.annotationId
  const annotation = (props.annotations || []).find(item => item.id === annotationId)
  if (!annotation) return
  event.preventDefault()
  const rect = getAnnotationEndRect(annotation.id) ?? mark.getBoundingClientRect()
  openAnnotationThreadFor(annotation, rect.toJSON())
}

const ANNOTATION_BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th'

/** Block-level ancestor used to keep a wrapped range inside one block. */
function getWrapSafeRoot (node: Node, fallback?: Element | null): Element | null {
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node as Element
  return element?.closest(ANNOTATION_BLOCK_SELECTOR) ?? (fallback || null)
}

function unwrapAnnotationMarks (root: HTMLElement): void {
  const marks = root.querySelectorAll('.chat-annotation-mark')
  for (const mark of marks) {
    const parent = mark.parentNode
    if (!parent) continue
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
    parent.removeChild(mark)
    parent.normalize()
  }
}

function wrapRangeWithAnnotationMark (startNode: Text, startOffset: number, endNode: Text, endOffset: number, annotationId: string): boolean {
  try {
    const range = document.createRange()
    range.setStart(startNode, startOffset)
    range.setEnd(endNode, endOffset)
    const span = document.createElement('span')
    span.className = 'chat-annotation-mark'
    span.dataset.annotationId = annotationId
    span.appendChild(range.extractContents())
    range.insertNode(span)
    return true
  } catch {
    return false
  }
}

interface AnnotationCharSource {
  node: Text
  offset: number
}

interface AnnotationTextIndex {
  root: Element
  /** Visible characters of the whole content, in document order. */
  text: string
  /** text[i] originates from mapping[i]. */
  mapping: AnnotationCharSource[]
}

/**
 * The stored annotation text comes from selection.toString(), whose newlines
 * (soft <br> breaks, block boundaries, <pre> content) never line up with the
 * DOM's text-node stream. Comparing visible characters only makes the match
 * independent of where those breaks fall.
 */
function normalizeAnnotationText (text: string): string {
  return text.replace(/\s+/g, '')
}

/**
 * Flattens every text node under the root into one whitespace-free string
 * with a char->(node, offset) mapping, so a match can be wrapped back into
 * DOM ranges regardless of how many breaks it crossed.
 */
function buildAnnotationTextIndex (root: HTMLElement): AnnotationTextIndex {
  const chars: string[] = []
  const mapping: AnnotationCharSource[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode() as Text | null
  while (current) {
    const data = current.data
    for (let i = 0; i < data.length; i++) {
      if (/\s/.test(data[i])) continue
      chars.push(data[i])
      mapping.push({ node: current, offset: i })
    }
    current = walker.nextNode() as Text | null
  }
  return { root, text: chars.join(''), mapping }
}

/**
 * Longest prefix of the needle that occurs anywhere in the content — used
 * when the full needle no longer matches because a markdown re-render
 * dropped or reshaped part of the selected text. The highlight anchors
 * where the selection began instead of vanishing entirely.
 */
function findAnnotationPrefix (needle: string, index: AnnotationTextIndex): { start: number; length: number } | null {
  const maxLen = Math.min(needle.length, index.text.length)
  for (let len = maxLen; len >= 1; len--) {
    const at = index.text.indexOf(needle.slice(0, len))
    if (at >= 0) return { start: at, length: len }
  }
  return null
}

interface AnnotationMatch {
  start: number
  score: number
}

function commonPrefixLength (left: string, right: string): number {
  const length = Math.min(left.length, right.length)
  let index = 0
  while (index < length && left[index] === right[index]) index++
  return index
}

function commonSuffixLength (left: string, right: string): number {
  const length = Math.min(left.length, right.length)
  let index = 0
  while (index < length && left[left.length - 1 - index] === right[right.length - 1 - index]) index++
  return index
}

function annotationMatchScore (index: AnnotationTextIndex, start: number, needle: string, locator?: MessageAnnotationLocator): number {
  if (!locator) return 0
  let score = 0
  const prefix = normalizeAnnotationText(locator.prefix || '')
  const suffix = normalizeAnnotationText(locator.suffix || '')
  if (prefix) {
    const matched = commonSuffixLength(prefix, index.text.slice(0, start))
    score += 100 * (matched / prefix.length)
  }
  if (suffix) {
    const matched = commonPrefixLength(suffix, index.text.slice(start + needle.length))
    score += 100 * (matched / suffix.length)
  }
  if (typeof locator.startOffset === 'number') {
    score += Math.max(0, 24 - Math.min(24, Math.abs(start - locator.startOffset) * 0.5))
  }
  return score
}

function findAnnotationMatches (index: AnnotationTextIndex, annotation: MessageAnnotation): AnnotationMatch[] {
  const locator = annotation.locator
  const needle = normalizeAnnotationText(locator?.exact || annotation.text)
  if (!needle) return []
  const matches: AnnotationMatch[] = []
  let from = 0
  while (from <= index.text.length - needle.length) {
    const at = index.text.indexOf(needle, from)
    if (at < 0) break
    matches.push({ start: at, score: annotationMatchScore(index, at, needle, locator) })
    from = at + Math.max(1, needle.length)
  }
  return matches
}

/**
 * Wraps a matched char range in `.chat-annotation-mark` spans. A span must
 * stay inside one block element, so consecutive chars sharing a block root
 * form one span and a cross-paragraph match gets one span per paragraph —
 * all carrying the same annotation id.
 */
function wrapIndexRange (index: AnnotationTextIndex, start: number, end: number, annotationId: string): boolean {
  const blockRootOf = (source: AnnotationCharSource): Element | null =>
    getWrapSafeRoot(source.node, source.node.parentElement?.closest('.message-text') || index.root)

  let wrapped = false
  let runStart = start
  while (runStart < end) {
    const runRoot = blockRootOf(index.mapping[runStart])
    let runEnd = runStart + 1
    while (runEnd < end && blockRootOf(index.mapping[runEnd]) === runRoot) runEnd++
    const first = index.mapping[runStart]
    const last = index.mapping[runEnd - 1]
    if (wrapRangeWithAnnotationMark(first.node, first.offset, last.node, last.offset + 1, annotationId)) {
      wrapped = true
    }
    runStart = runEnd
  }
  return wrapped
}

function wrapTextMatchInRoot (root: HTMLElement, annotation: MessageAnnotation): boolean {
  const locator = annotation.locator
  // A locator created from a selection belongs to exactly one content block;
  // this also prevents the same phrase being highlighted in every block.
  if (typeof locator?.blockIndex === 'number' && locator.blockIndex !== props.blockIndex) return false
  // Rebuilt per annotation: wrapping the previous match mutates text nodes
  // (split/joined by extractContents), which would stale the mapping.
  const index = buildAnnotationTextIndex(root)
  const needle = normalizeAnnotationText(locator?.exact || annotation.text)
  if (!needle) return false

  const matches = findAnnotationMatches(index, annotation)
  if (matches.length > 0) {
    // Legacy annotations have no context. Highlight only a unique occurrence
    // instead of silently binding the first duplicate phrase.
    if (!locator && matches.length !== 1) return false
    const ordered = [...matches].sort((left, right) => right.score - left.score)
    const best = ordered[0]
    const second = ordered[1]
    if (locator && second && best.score <= second.score + 8) return false
    return wrapIndexRange(index, best.start, best.start + needle.length, annotation.id)
  }

  // Partial matches: a markdown re-render may have reshaped part of the
  // selected text. Keep the leading portion visible when enough of it
  // survives, anchoring where the selection began instead of vanishing.
  const minPrefix = Math.max(3, Math.ceil(needle.length * 0.25))
  const prefix = findAnnotationPrefix(needle, index)
  if (prefix && prefix.length >= minPrefix && wrapIndexRange(index, prefix.start, prefix.start + prefix.length, annotation.id)) {
    return true
  }
  return false
}

function applyAnnotationMarks (): void {
  const root = exportCaptureRef.value
  if (!root) return
  unwrapAnnotationMarks(root)
  if (props.isStreamingBlock) return
  const annotations = props.annotations || []
  if (annotations.length === 0) return
  for (const annotation of annotations) {
    wrapTextMatchInRoot(root, annotation)
  }
  // Re-wrapped spans carry no state; restore the hover highlight if the
  // bubble is open (e.g. a generating answer refreshed the annotation).
  syncAnnotationActiveClass()
}

/**
 * Viewport rect of the LAST mark span of one annotation, i.e. the end of the
 * annotated text. Cross-paragraph matches wrap one span per paragraph, and
 * anchoring every bubble/thread to this single rect keeps them in one place
 * no matter which segment is hovered or clicked.
 */
function getAnnotationEndRect (annotationId: string): DOMRect | null {
  const root = exportCaptureRef.value
  if (!root) return null
  let last: DOMRect | null = null
  for (const mark of root.querySelectorAll<HTMLElement>('.chat-annotation-mark')) {
    if (mark.dataset.annotationId === annotationId) last = mark.getBoundingClientRect()
  }
  return last
}

function handleAnnotationMouseOver (event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const mark = target?.closest('.chat-annotation-mark') as HTMLElement | null
  if (!mark) return
  const annotationId = mark.dataset.annotationId
  const annotation = (props.annotations || []).find(item => item.id === annotationId)
  if (!annotation) return

  if (annotationHideTimer != null) {
    window.clearTimeout(annotationHideTimer)
    annotationHideTimer = null
  }

  // One bubble per annotation, pinned to the range's end: moving the pointer
  // across another segment of the same annotation must not move or re-trigger
  // it — only switching to a different annotation repositions.
  if (activeAnnotationId.value === annotation.id && activeAnnotationPos.value) return

  const rect = getAnnotationEndRect(annotation.id) ?? mark.getBoundingClientRect()
  // Right edge of the bubble sits at the end of the annotated text, clamped
  // to the viewport.
  const x = Math.max(8, Math.min(rect.right - ANNOTATION_BUBBLE_WIDTH, window.innerWidth - ANNOTATION_BUBBLE_WIDTH - 8))
  const spaceBelow = window.innerHeight - rect.bottom
  const y = spaceBelow < 160 && rect.top > 200
    ? Math.max(8, rect.top - ANNOTATION_BUBBLE_GAP - 260)
    : rect.bottom + ANNOTATION_BUBBLE_GAP
  activeAnnotationId.value = annotation.id
  activeAnnotationPos.value = { x, y, anchor: rect.toJSON() }
}

function handleAnnotationMouseLeave (): void {
  if (annotationHideTimer != null) window.clearTimeout(annotationHideTimer)
  annotationHideTimer = window.setTimeout(() => {
    hideAnnotationBubble()
    annotationHideTimer = null
  }, 180)
}

function keepAnnotationBubble (): void {
  if (annotationHideTimer != null) {
    window.clearTimeout(annotationHideTimer)
    annotationHideTimer = null
  }
}

/**
 * Mirrors the hovered annotation id onto every mark span of that annotation.
 * A cross-paragraph match wraps one span per paragraph, and the hover
 * highlight must light up the whole range, not just the span under the
 * pointer (CSS :hover alone only reaches one segment).
 */
function syncAnnotationActiveClass (): void {
  const root = exportCaptureRef.value
  if (!root) return
  const activeId = activeAnnotationId.value
  for (const mark of root.querySelectorAll<HTMLElement>('.chat-annotation-mark')) {
    mark.classList.toggle('chat-annotation-mark-active', !!activeId && mark.dataset.annotationId === activeId)
  }
}

watch(activeAnnotationId, syncAnnotationActiveClass)

function removeActiveAnnotation (): void {
  const annotationId = activeAnnotation.value?.id
  if (!annotationId) return
  hideAnnotationBubble()
  emit('removeAnnotation', annotationId)
}

// ---------------------------------------------------------------------------
// Written-file links: path mentions of files the AI actually wrote during this
// conversation become clickable. The candidate set arrives from the message
// list (the persisted file_preview blocks), so arbitrary paths in text are
// never linkified — only real written documents. Mirrors the annotation pass:
// re-applied after every v-html re-render.
// ---------------------------------------------------------------------------

const writtenFilePaths = inject<Ref<string[]>>('chatWrittenFilePaths', ref([]))
const writtenFileRevision = computed(() => writtenFilePaths.value.join('\n'))

interface WrittenFileMatch {
  needle: string
  absolutePath: string
}

function getFileNameOfPath (filePath: string): string {
  const segments = filePath.split(/[\\/]/)
  return segments[segments.length - 1] || filePath
}

function buildWrittenFileMatches (paths: string[]): WrittenFileMatch[] {
  const basenameCounts = new Map<string, number>()
  for (const path of paths) {
    const name = getFileNameOfPath(path).toLowerCase()
    basenameCounts.set(name, (basenameCounts.get(name) || 0) + 1)
  }
  const matches: WrittenFileMatch[] = []
  for (const path of paths) {
    const normalized = path.replace(/\\/g, '/')
    matches.push({ needle: normalized, absolutePath: path })
    const segments = normalized.split('/')
    // Relative forms the model typically echoes back: the trailing path
    // fragments (≥2 segments) and, when unique, the bare file name.
    for (let start = Math.max(1, segments.length - 2); start < segments.length - 1; start++) {
      matches.push({ needle: segments.slice(start).join('/'), absolutePath: path })
    }
    const basename = getFileNameOfPath(normalized)
    if (basename && basenameCounts.get(basename.toLowerCase()) === 1) {
      matches.push({ needle: basename, absolutePath: path })
    }
  }
  // Longest needles win: a full-path mention must link as one anchor, not as
  // a basename match nested inside it. Overlaps are dropped at scan time.
  return matches.sort((left, right) => right.needle.length - left.needle.length)
}

const writtenFileMatches = computed(() => buildWrittenFileMatches(writtenFilePaths.value))

/** Word-ish boundaries: `my-report.md` must not match `report.md`, and `report.md.bak` must not match `report.md`. */
function isWrittenFileMatchBoundary (text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1] : ''
  const after = end < text.length ? text[end] : ''
  const beforeOk = before === '' ||
    /[\s([{'"`<>*_~]/.test(before) ||
    (before === '.' && start >= 2 && text[start - 2] === '/')
  const afterOk = after === '' || !/[A-Za-z0-9._\-/]/.test(after)
  return beforeOk && afterOk
}

function findWrittenFileMatchesInText (text: string, matches: WrittenFileMatch[]): Array<{ start: number; end: number; absolutePath: string }> {
  const lower = text.toLowerCase()
  const found: Array<{ start: number; end: number; absolutePath: string }> = []
  for (const match of matches) {
    const needle = match.needle.toLowerCase()
    if (!needle) continue
    let from = 0
    while (from <= lower.length - needle.length) {
      const at = lower.indexOf(needle, from)
      if (at < 0) break
      if (isWrittenFileMatchBoundary(text, at, at + needle.length)) {
        found.push({ start: at, end: at + needle.length, absolutePath: match.absolutePath })
      }
      from = at + 1
    }
  }
  found.sort((left, right) => left.start - right.start || (right.end - right.start) - (left.end - left.start))
  const accepted: Array<{ start: number; end: number; absolutePath: string }> = []
  let lastEnd = -1
  for (const candidate of found) {
    if (candidate.start >= lastEnd) {
      accepted.push(candidate)
      lastEnd = candidate.end
    }
  }
  return accepted
}

function linkifyWrittenFilePathsInNode (node: Text, matches: WrittenFileMatch[]): void {
  const accepted = findWrittenFileMatchesInText(node.data, matches)
  // Wrap right-to-left so earlier offsets stay valid while ranges are cut out.
  for (let index = accepted.length - 1; index >= 0; index--) {
    const { start, end, absolutePath } = accepted[index]
    const anchor = document.createElement('a')
    anchor.className = 'chat-file-link'
    anchor.dataset.filePath = absolutePath
    const range = document.createRange()
    try {
      range.setStart(node, start)
      range.setEnd(node, end)
      anchor.appendChild(range.extractContents())
      range.insertNode(anchor)
    } catch { /* stale node after an earlier wrap — skip this match */ }
  }
}

function unwrapChatFileLinks (root: HTMLElement): void {
  for (const anchor of Array.from(root.querySelectorAll('a.chat-file-link'))) {
    const parent = anchor.parentNode
    if (!parent) continue
    while (anchor.firstChild) parent.insertBefore(anchor.firstChild, anchor)
    parent.removeChild(anchor)
    parent.normalize()
  }
}

function applyWrittenFileLinks (): void {
  const root = exportCaptureRef.value
  if (!root) return
  unwrapChatFileLinks(root)
  if (props.isStreamingBlock) return
  const matches = writtenFileMatches.value
  if (matches.length === 0) return
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  let current = walker.nextNode() as Text | null
  while (current) {
    const parent = current.parentElement
    const inside = parent?.closest('a, pre, .chat-annotation-mark, [data-file-path], script, style')
    if (!inside) nodes.push(current)
    current = walker.nextNode() as Text | null
  }
  for (const node of nodes) linkifyWrittenFilePathsInNode(node, matches)
}

function applyContentDecorations (): void {
  applyAnnotationMarks()
  applyWrittenFileLinks()
}

// Content revision instead of array identity: fires on new arrays AND on
// in-place mutations, whichever way the annotation store writes.
const annotationsRevision = computed(() => {
  return (props.annotations || [])
    .map(annotation => `${annotation.id}:${(annotation.turns || [])
      .map(turn => `${turn.status ?? 'done'}:${turn.answer?.length ?? 0}`)
      .join(',')}`)
    .join('|')
})

watch(
  [annotationsRevision, () => props.isStreamingBlock, () => props.block.content, writtenFileRevision],
  () => {
    nextTick(applyContentDecorations)
  }
)

onMounted(() => {
  nextTick(applyContentDecorations)
})

onBeforeUnmount(() => {
  if (annotationHideTimer != null) window.clearTimeout(annotationHideTimer)
  clearResetTimer('md')
  clearResetTimer('image')
  clearResetTimer('copy')
})
</script>

<template>
  <component
    :is="props.role === 'user' ? MessageBubble : 'div'"
    :ref="setExportCaptureRef"
    v-bind="props.role === 'user' ? {enter: props.animateEntrance, outgoing: props.bubbleOutgoing ?? true, messageKey: props.bubbleKey || `${props.messageIndex}:${props.blockIndex}`, emojiCount} : {}"
    class="message-output"
    :data-block-index="props.blockIndex"
    :class="[props.role, { streaming: props.isStreamingBlock }]"
    @mouseover="handleAnnotationMouseOver"
    @mouseout="handleAnnotationMouseLeave"
    @click="handleAnnotationClick"
  >
    <template v-if="hasRenderableContent(props.block.content)">
      <div class="message-content-body">
        <template
          v-for="(part, partIndex) in getContentParts(props.block.content)"
          :key="`${props.block.id}-${partIndex}`"
        >
          <div
            v-if="part.type === 'text' && part.text"
            class="message-text-group"
          >
            <template
              v-for="(segment, segmentIndex) in getTextSegments(part.text)"
              :key="`${props.block.id}-${partIndex}-${segmentIndex}`"
            >
              <div
                v-if="segment.type === 'markdown'"
                class="message-text markdown-body"
                v-html="renderSegmentHtml(segment.text)"
                v-stable-images
              ></div>

              <MermaidDiagram
                v-else-if="!props.isStreamingBlock"
                class="message-mermaid-card"
                :code="segment.text"
                previewable
                @open-preview="emit('openMermaidPreview', segment.text)"
              />

              <pre
                v-else
                class="message-stream-preview"
              >{{ getMermaidPreviewText(segment.text) }}</pre>
            </template>
          </div>

          <UiButton variant="ghost" size="row"
            v-else-if="part.type === 'image_url' && part.image_url?.url"
            class="message-image-card"
            type="button"
            @click="emit('openLightbox', props.messageIndex, props.blockIndex, partIndex)"
          >
            <img :src="part.image_url.url" class="message-image" v-stable-image />
            <span class="message-image-action">{{ $t('chatUi.viewLargeImage') }}</span>
          </UiButton>
        </template>
      </div>

      <div v-if="canExport" class="message-export-bar" data-export-ignore="true">
        <UiButton variant="ghost" size="sm"
          class="message-export-action"
          type="button"
          :disabled="copyExportState === 'pending'"
          :aria-label="getExportLabel('copy')" :title="getExportLabel('copy')"
          @click="copyMessageContent"
        >
          <UiIcon :name="copyExportState === 'done' ? 'check' : 'copy'" />
        </UiButton>
        <UiButton variant="ghost" size="sm"
          class="message-export-action"
          type="button"
          :disabled="markdownExportState === 'pending'"
          :aria-label="getExportLabel('md')" :title="getExportLabel('md')"
          @click="exportMarkdown"
        >
          <UiIcon :name="markdownExportState === 'done' ? 'check' : 'document'" />
        </UiButton>
        <UiButton variant="ghost" size="sm"
          class="message-export-action"
          type="button"
          :disabled="imageExportState === 'pending'"
          :aria-label="getExportLabel('image')" :title="getExportLabel('image')"
          @click="exportLongImage"
        >
          <UiIcon :name="imageExportState === 'done' ? 'check' : 'image'" />
        </UiButton>
      </div>
    </template>
    <div v-else class="message-placeholder">
      {{ props.role === 'assistant' ? $t('chatUi.streamingOutput') : collapseWhitespace(props.messageText) }}
    </div>
  </component>

  <Teleport to="body">
    <div
      v-if="activeAnnotation && activeAnnotationPos"
      class="chat-annotation-bubble"
      :style="{ left: `${activeAnnotationPos.x}px`, top: `${activeAnnotationPos.y}px`, width: `${ANNOTATION_BUBBLE_WIDTH}px` }"
      @mouseenter="keepAnnotationBubble"
      @mouseleave="handleAnnotationMouseLeave"
      @click="activeAnnotation && openAnnotationThreadFor(activeAnnotation, activeAnnotationPos.anchor)"
    >
      <div class="chat-annotation-bubble-head">
        <span class="chat-annotation-bubble-badge">{{ activeAnnotationTurn?.mode === 'detailed' ? $t('chatUi.quickAskModeDetailed') : $t('chatUi.quickAskModeQuick') }}</span>
        <span class="chat-annotation-bubble-hint">{{ activeAnnotationTurn?.status === 'generating' ? $t('chatUi.quickAskThinking') : $t('chatUi.quickAskThreadHint') }}</span>
        <UiButton variant="ghost" size="icon-sm" class="chat-annotation-bubble-remove" type="button" @click.stop="removeActiveAnnotation" :title="$t('chatUi.removeAnnotation')">✕</UiButton>
      </div>
      <p class="chat-annotation-bubble-question">{{ activeAnnotationTurn?.question }}</p>
      <div v-if="activeAnnotationTurn?.status === 'generating'" class="chat-annotation-bubble-loading">
        <span class="chat-annotation-bubble-spinner" aria-hidden="true"></span>
        <span>{{ $t('chatUi.quickAskThinking') }}</span>
      </div>
      <p v-else-if="activeAnnotationTurn?.status === 'error'" class="chat-annotation-bubble-errorline">{{ activeAnnotationTurn.error || $t('chatUi.quickAskFailed') }}</p>
      <div v-else class="chat-annotation-bubble-answer markdown-body" v-html="renderMarkdown(activeAnnotationTurn?.answer || '')"></div>
    </div>
  </Teleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-output {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  padding: 0;
  @apply text-(--app-text-soft) text-ui-body;
  color: color-mix(in srgb, var(--app-text-soft) 86%, var(--app-text-muted));
  font-weight: 480;
  line-height: 1.68;
  overflow-wrap: anywhere;
}


.message-output.streaming {
  position: relative;
}

.message-placeholder {
  @apply text-muted-foreground;
  min-width: 160px;
}

.message-content-body {
  width: 100%;
  min-width: 0;
  max-width: 100%;
}

.message-content-body > * + * {
  margin-top: 12px;
}

.message-text + .message-text {
  margin-top: 10px;
}

/* design v1.7 motion: streaming caret —a 2.5px signature-gradient lightbar
   at the text tail with a soft glow, so words feel "written" out. */
.message-text :deep(.stream-caret) {
  position: relative;
  display: inline-block;
  width: 2.5px;
  height: 1em;
  margin-left: 3px;
  vertical-align: -0.15em;
  @apply rounded-[var(--ui-radius-xs)] [background:var(--app-sig)];
  box-shadow: none;
  animation: stream-caret-breathe 1.1s ease-in-out infinite;
}

/* Tiny rising sparks —the "particles composing the text" shimmer. */
.message-text :deep(.stream-caret)::before,
.message-text :deep(.stream-caret)::after {
  content: '';
  position: absolute;
  top: -2px;
  left: 50%;
  width: 3px;
  height: 3px;
  @apply rounded-[50%] [background:var(--app-accent)]; corner-shape: round;
  /* No `filter: blur()` here: a filter on a transform-animated element adds a
     GPU filter pass per frame for a 3px dot nobody can see sharpened. */
  pointer-events: none;
}

.message-text :deep(.stream-caret)::before {
  animation: stream-spark-a 1.1s ease-out infinite;
}

.message-text :deep(.stream-caret)::after {
  width: 2px;
  height: 2px;
  @apply [background:var(--app-accent-strong)];
  animation: stream-spark-b 1.4s ease-out infinite;
  animation-delay: 0.3s;
}

@keyframes stream-caret-breathe {
  0%, 100% { opacity: 0.6; transform: scaleY(0.72); }
  50% { opacity: 1; transform: scaleY(1); }
}

@keyframes stream-spark-a {
  0% { opacity: 0.9; transform: translate(-50%, 0) scale(1); }
  100% { opacity: 0; transform: translate(-30%, -9px) scale(0.4); }
}

@keyframes stream-spark-b {
  0% { opacity: 0.7; transform: translate(-70%, 0) scale(1); }
  100% { opacity: 0; transform: translate(-20%, -12px) scale(0.3); }
}

@media (prefers-reduced-motion: reduce) {
  .message-text :deep(.stream-caret),
  .message-text :deep(.stream-caret)::before,
  .message-text :deep(.stream-caret)::after {
    animation: none;
  }
}

.message-text-group {
  width: 100%;
  min-width: 0;
  max-width: 100%;
}

.message-text {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.message-text-group > * + * {
  margin-top: 12px;
}

.message-text-group + .message-image-card,
.message-image-card + .message-text,
.message-image-card + .message-image-card,
.message-image-card + .message-text-group,
.message-text-group + .message-text-group {
  margin-top: 12px;
}

.message-stream-preview {
  margin: 0;
  padding: 12px 14px;
  @apply rounded-[var(--ui-radius-card)];
  border: 1px solid var(--app-border-strong);
  background: color-mix(in srgb, var(--app-panel-muted) 78%, transparent);
  @apply text-foreground;
  font-family: inherit;
  @apply text-ui-caption;
  line-height: 1.58;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.message-mermaid-card {
  width: 100%;
}

.message-image-card {
  display: inline-flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
  max-width: min(420px, 100%);
  padding: 8px;
  cursor: zoom-in;
  transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
}

.message-image-card:hover {
  transform: translateY(-1px);
}

.message-image {
  display: block;
  width: 100%;
  max-width: 404px;
  max-height: 404px;
  object-fit: cover;
  @apply rounded-md;
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)];
}

.message-image-action {
  @apply text-ui-caption text-muted-foreground;
}

.message-export-bar {
  display: flex;
  justify-content: flex-start;
  gap: 6px;
  margin-top: 12px;
  opacity: 0.62;
  transition: opacity 0.18s ease;
}

.message-output:hover .message-export-bar,
.message-export-bar:focus-within {
  opacity: 0.92;
}

.message-export-action {
  width:28px; height:28px; padding:0; display:inline-flex; align-items:center; justify-content:center;
  @apply cursor-pointer;
  transition: color 0.18s ease, border-color 0.18s ease, background 0.18s ease;
}

.message-export-action:hover:not(:disabled),
.message-export-action:focus-visible {
  @apply text-foreground;
}

.message-export-action:disabled {
  cursor: wait;
  opacity: 0.82;
}

/* Markdown deep styles */
.message-output :deep(p) { margin: 0.45em 0; }
.message-output :deep(p:first-child) { margin-top: 0; }
.message-output :deep(p:last-child) { margin-bottom: 0; }

.message-output :deep(pre) {
  @apply [background:var(--app-panel-strong)];
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)];
  padding: 9px 10px;
  overflow-x: auto;
  @apply text-ui-caption;
  line-height: 1.55;
  margin: 8px 0;
}

.message-output :deep(code) {
  font-family: inherit;
  @apply text-ui-caption;
}

.message-output :deep(:not(pre) > code) {
  @apply [background:var(--app-panel-muted)];
  padding: 2px 6px;
  @apply rounded-[var(--ui-radius-sm)] text-(--app-accent-strong);
}

.message-output :deep(ul),
.message-output :deep(ol) {
  padding-left: 1.45em;
  margin: 0.45em 0;
}

.message-output :deep(li) { margin: 0.24em 0; }

.message-output :deep(h1),
.message-output :deep(h2),
.message-output :deep(h3),
.message-output :deep(h4) {
  margin: 0.65em 0 0.32em;
  line-height: 1.35;
}

.message-output :deep(h1) { @apply text-ui-dialog; }
.message-output :deep(h2) { @apply text-ui-dialog; }
.message-output :deep(h3) { @apply text-ui-body; }

.message-output :deep(blockquote) {
  border-left: 2px solid var(--app-accent);
  padding-left: 11px;
  @apply text-muted-foreground;
  font-family: inherit;
  margin: 0.55em 0;
}

.message-output :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 0.55em 0;
  @apply text-ui-caption;
}

.message-output :deep(th),
.message-output :deep(td) {
  border: 1px solid var(--app-border-strong);
  padding: 6px 10px;
  @apply text-left;
}

.message-output :deep(th) {
  @apply [background:var(--app-panel-muted)] font-semibold;
}

.message-output :deep(a) {
  @apply text-(--app-accent-strong);
  text-decoration: none;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.message-output :deep(a:hover) {
  text-decoration: underline;
}

.message-output :deep(hr) {
  border: none;
  border-top: 1px solid var(--app-border-strong);
  margin: 0.9em 0;
}

.message-output :deep(img) {
  max-width: 100%;
  height: auto;
  @apply rounded-md;
}

/* Quick-ask annotation: a light wash marks annotated text at rest; the hover
   bubble carries the question + answer. */
.message-output :deep(.chat-annotation-mark) {
  background: color-mix(in srgb, var(--app-accent) 13%, transparent);
  border-bottom: 1px dashed color-mix(in srgb, var(--app-accent) 45%, transparent);
  @apply rounded-[var(--ui-radius-xs)];
  padding: 0 1px;
  margin: 0 -1px;
  @apply cursor-pointer;
  transition: background 0.15s ease;
}

.message-output :deep(.chat-annotation-mark:hover) {
  background: color-mix(in srgb, var(--app-accent) 22%, transparent);
}

/* Hovering any segment of an annotation lights up the whole annotated range
   (the class is synced onto every mark span of the active annotation). */
.message-output :deep(.chat-annotation-mark-active) {
  background: color-mix(in srgb, var(--app-accent) 22%, transparent);
  border-bottom-color: color-mix(in srgb, var(--app-accent) 65%, transparent);
}

/* Written-file link: a path mention of a file written in this conversation.
   Hand-wrapped <a> without href — clicks are delegated by the message list. */
.message-output :deep(a.chat-file-link) {
  color: var(--app-accent-strong, var(--app-accent));
  text-decoration: underline;
  text-decoration-style: dotted;
  text-decoration-color: color-mix(in srgb, var(--app-accent) 55%, transparent);
  text-underline-offset: 2px;
  @apply cursor-pointer;
}

.message-output :deep(a.chat-file-link:hover) {
  text-decoration-style: solid;
  text-decoration-color: var(--app-accent);
}

.chat-annotation-bubble {
  position: fixed;
  z-index: 6000;
  max-width: min(340px, calc(100vw - 16px));
  padding: 12px 14px;
  border: 1px solid var(--app-input-border, var(--app-border-strong));
  @apply rounded-[var(--ui-radius-card)];
  /* Same frosted-glass recipe as the composer and the quick-ask popover. */
  background: color-mix(in srgb, var(--app-panel) 84%, transparent);
  backdrop-filter: blur(18px) saturate(150%);
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.18);
  @apply cursor-pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.chat-annotation-bubble:hover {
  border-color: color-mix(in srgb, var(--app-accent) 42%, var(--app-border));
  box-shadow: 0 0 0 2px var(--app-accent-soft), 0 16px 36px rgba(0, 0, 0, 0.18);
}

.chat-annotation-bubble-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.chat-annotation-bubble-badge {
  @apply text-[length:0.68em];
  padding: 2px 8px;
  @apply rounded-[999px] [background:var(--app-accent-soft)] text-(--app-text-strong); corner-shape: round;
}

.chat-annotation-bubble-hint {
  flex: 1;
  @apply text-[length:0.68em] text-(--app-text-faint);
}

.chat-annotation-bubble-remove {
  width: 20px;
  @apply cursor-pointer;
}

.chat-annotation-bubble-remove:hover {
  @apply text-(--app-danger);
}

.chat-annotation-bubble-question {
  margin: 0 0 8px;
  @apply text-[length:0.8em] font-bold text-(--app-text-strong);
  line-height: 1.5;
}

.chat-annotation-bubble-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  @apply text-muted-foreground text-[length:0.78em];
}

.chat-annotation-bubble-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  @apply rounded-[50%]; corner-shape: round;
  border: 2px solid var(--app-border-strong);
  border-top-color: var(--app-accent);
  animation: chat-annotation-spin 1s linear infinite;
}

@keyframes chat-annotation-spin {
  from { transform: rotate(0); }
  to { transform: rotate(360deg); }
}

.chat-annotation-bubble-errorline {
  margin: 0;
  @apply text-[length:0.78em] text-(--app-danger);
}

.chat-annotation-bubble-answer {
  @apply text-[length:0.8em];
  line-height: 1.6;
  @apply text-foreground;
  max-height: 240px;
  overflow-y: auto;
}

@media (max-width: 860px) {
  .message-mermaid-card {
    width: 100%;
  }
}
</style>

