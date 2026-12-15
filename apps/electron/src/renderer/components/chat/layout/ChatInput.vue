<script setup lang="ts">
import { ArrowUpRight, FileText, Folder, Quote, Send, X } from '@lucide/vue'
import { useComposerCaret } from './useComposerCaret'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiFloatingSurface from '../../ui/popover/FloatingSurface.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, useId, watch, type CSSProperties } from 'vue'
import { useI18n } from 'vue-i18n'
import { findGroupMentionQuery, normalizeMentionToken } from '../../../../shared/group-mentions'
import { copyTextToClipboard } from '../export-utils'
import ImageLightbox from '../media/ImageLightbox.vue'
import EmojiPicker from './EmojiPicker.vue'
import { removeSelectionQuote, SELECTION_QUOTE_TAG_PATTERN } from '../panel/selection-quote-state'
import { removeWebQuote, WEB_QUOTE_TAG_PATTERN } from '../panel/web-quote-state'
import type { GroupMentionHint } from '../panel/types'
import type { RoomLocalWorker } from '../../../../shared/local-agent-types'
import type { GalleryImage } from '../types'
import type { PendingAttachment } from '../panel/types'
import { boundedAttachments } from '../panel/attachment-utils'

interface DocumentTagChip {
  whole: boolean
  regionId: string
  label: string
  raw: string
}

interface ProjectTagChip {
  projectId: string
  name: string
  raw: string
}

interface CodeTagChip {
  id: string
  label: string
  raw: string
}

interface SelectionQuoteChip {
  id: string
  label: string
  raw: string
}

interface WebQuoteChip {
  id: string
  label: string
  raw: string
}

type AIExecutionAuthMode = 'strict' | 'auto'

interface MentionQueryState {
  start: number
  end: number
  query: string
  anchor: DOMRect
}

const props = defineProps<{
  replyPreview?: {author: string; text: string} | null
  modelValue: string
  isLoading: boolean
  isSending?: boolean
  pendingAuthCount?: number
  pendingImages: Array<{ base64: string; mimeType: string }>
  pendingFiles: PendingAttachment[]
  isUploadingFiles: boolean
  uploadFeedback: string
  workspaceVisible: boolean
  authMode: AIExecutionAuthMode
  planModeActive: boolean
  computerUseEnabled?: boolean
  /** null until the first macOS permission query lands; false gates the toggle. */
  computerUsePermissionGranted?: boolean | null
  availableSkills?: Array<{ id: string; name: string }>
  activeSkillIds?: Set<string>
  showSkillPicker?: boolean
  selectedGroupId?: string
  conversationId?: string | null
  activeStreamSessionId?: string
  activeGroupSessionId?: string
  groupMentionHints?: GroupMentionHint[]
  isGroupConversation?: boolean
  onlineGroupMode?: boolean
  roomTaskDirectory?: string | null
  roomLocalWorkers?: RoomLocalWorker[]
  targetProjectId?: string | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'cancelReply'): void
  (e: 'send'): void
  (e: 'stop'): void
  (e: 'addAttachments', files: File[]): void
  (e: 'removeImage', index: number): void
  (e: 'removeFile', id: string): void
  (e: 'toggleWorkspace'): void
  (e: 'openProject', projectId: string): void
  (e: 'update:auth-mode', value: AIExecutionAuthMode): void
  (e: 'togglePlanMode'): void
  (e: 'toggleComputerUse'): void
  (e: 'toggleSkillPicker'): void
  (e: 'selectAllSkills'): void
  (e: 'clearSkills'): void
  (e: 'toggleSkill', skillId: string): void
}>()

const { t } = useI18n()

const DOCUMENT_TAG_PATTERN = /\[\[doc(?:file)?:([A-Za-z0-9_-]+)(?:\|([^\]]*))?\]\]/g
const PROJECT_TAG_PATTERN = /\[\[project:([^\]|]+)(?:\|([^\]]*))?\]\]/g
const CODE_TAG_PATTERN = /\[\[code:([^\]#|]+)#L(\d+)(?:-L?(\d+))?(?:\|([^\]]*))?\]\]/g

// Fixed width of the teleported skills popover; the positioning computed
// uses it to clamp the popover inside the viewport's right edge. Keep in
// sync with the `.composer-skill-dropdown` width below.
const COMPOSER_SKILL_DROPDOWN_WIDTH = 220

const inputFocused = ref(false)
const emojiPickerOpen = ref(false)
let emojiSelection = { start: 0, end: 0 }
function captureEmojiSelection() {
  const textarea = textareaRef.value
  if (textarea) emojiSelection = { start: textarea.selectionStart, end: textarea.selectionEnd }
}
function insertEmoji(emoji: string) {
  const textarea = textareaRef.value
  if (!textarea || !canCompose.value) return
  textarea.setSelectionRange(emojiSelection.start, emojiSelection.end)
  insertTextIntoInput(emoji)
}
const composerFocused = ref(false)
const composerRootRef = ref<HTMLElement | null>(null)
const displayedFiles = computed(() => boundedAttachments(props.pendingFiles))
const composerMeasureRef = ref<HTMLElement | null>(null)
const expandedComposerWidth = ref(0)
const composerTextareaHeight = ref(44)
const hasMultilineDraft = ref(false)
let composerResizeObserver: ResizeObserver | null = null
let composerMeasureFrame = 0
let lastComposerWidth = -1
const composerExpanded = computed(() => composerFocused.value || inputFocused.value || emojiPickerOpen.value || hasMultilineDraft.value
  || Boolean(props.replyPreview) || props.pendingFiles.length > 0 || props.pendingImages.length > 0 || dragActive.value)
watch(() => props.isLoading, loading => {
  if (loading) {
    textareaRef.value?.blur()
    composerFocused.value = false
    inputFocused.value = false
  }
})
defineExpose({insertMention})

const composerState = computed(() => composerExpanded.value ? hasMultilineDraft.value ? 'multiline' : 'focused' : 'compact')

function handleComposerFocusIn(event: FocusEvent) {
  if (!(event.target as HTMLElement | null)?.closest('.composer-stop, .project-tag-bar')) composerFocused.value = true
}

function handleComposerFocusOut(event: FocusEvent) {
  if (!composerRootRef.value?.contains(event.relatedTarget as Node | null)
    || (event.relatedTarget as HTMLElement | null)?.closest('.composer-stop, .project-tag-bar')) composerFocused.value = false
}

function measureComposer() {
  const root = composerRootRef.value
  const mirror = composerMeasureRef.value
  const textarea = textareaRef.value
  if (!root || !mirror || !textarea) return
  const style = getComputedStyle(root)
  const availableWidth = root.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const trackWidth = parseFloat(style.getPropertyValue('--chat-message-track-max')) || 1480
  const width = Math.max(0, Math.min(availableWidth, trackWidth))
  expandedComposerWidth.value = width
  // Measure at the final expanded width so width animation cannot repeatedly
  // change wrapping and cause the editor to bounce between one and many lines.
  mirror.style.width = `${Math.max(1, width - 2)}px`
  mirror.textContent = `${textarea.value}\u200b`
  const naturalHeight = Math.ceil(mirror.getBoundingClientRect().height)
  hasMultilineDraft.value = naturalHeight > 46
  composerTextareaHeight.value = composerExpanded.value
    ? Math.min(Math.max(44, naturalHeight), Math.min(204, Math.max(84, window.innerHeight * 0.28)))
    : 44
}

function scheduleComposerMeasure() {
  if (composerMeasureFrame) return
  composerMeasureFrame = window.requestAnimationFrame(() => {
    composerMeasureFrame = 0
    measureComposer()
  })
}
const dragDepth = ref(0)
const dragActive = ref(false)
const textareaRef = ref<HTMLTextAreaElement | null>(null)
watch(composerExpanded, () => scheduleComposerMeasure())
const { caret: composerCaret, composing: caretComposing } = useComposerCaret(textareaRef, inputFocused)
function openAttachmentPicker(event: MouseEvent) {
  // Resolve the composed native control locally; the Primitive owns its ref.
  const button = event.currentTarget as HTMLElement
  button.parentElement?.querySelector<HTMLInputElement>('input[type="file"]')?.click()
}
const composerSkillSelectorRef = ref<HTMLElement | null>(null)
const pendingImageLightboxRef = ref<InstanceType<typeof ImageLightbox> | null>(null)
const pendingImageLightboxActive = ref(false)
const pendingImageGallery = computed<GalleryImage[]>(() =>
  props.pendingImages.map((image, index) => ({
    url: image.base64,
    messageIndex: 0,
    blockIndex: 0,
    partIndex: index
  }))
)

async function openPendingImagePreview (index: number): Promise<void> {
  pendingImageLightboxActive.value = true
  await nextTick()
  pendingImageLightboxRef.value?.open(0, 0, index)
}

function closePendingImagePreview (): void {
  pendingImageLightboxActive.value = false
}
const activeMention = ref<MentionQueryState | null>(null)
const activeMentionIndex = ref(0)
const mentionListId = useId()
let mentionRefreshFrame = 0
const pendingSelection = ref<{ start: number; end: number } | null>(null)
const injectFeedback = ref<'idle' | 'sent' | 'failed'>('idle')
const isInjecting = ref(false)
let injectFeedbackTimer: ReturnType<typeof setTimeout> | null = null
const canSteer = computed(() => Boolean(props.isLoading && props.activeStreamSessionId &&
  !props.isGroupConversation && !props.onlineGroupMode && window.electronAPI?.steerChatStream))
const canInject = computed(() => canSteer.value || Boolean(props.isGroupConversation && props.selectedGroupId && props.activeGroupSessionId && props.isLoading))
watch(() => props.conversationId, () => {
  clearInjectFeedbackTimer()
  injectFeedback.value = 'idle'
})
const messagePlaceholder = computed(() => {
  if (canSteer.value) return t('chatUi.steerPlaceholder')
  if (canInject.value) return t('chatUi.groupInjectPlaceholder')
  if (props.onlineGroupMode) return t('onlineGroups.messagePlaceholder')
  if (props.isGroupConversation) return t('chatUi.roomMessagePlaceholder')
  const narrow = expandedComposerWidth.value > 0 && expandedComposerWidth.value < 480
  return t(narrow ? 'chatUi.compactMessagePlaceholder' : 'chatUi.messagePlaceholder')
})
const canCompose = computed(() => (!props.isLoading || canInject.value) && !props.isUploadingFiles && !props.isSending)
const inputContextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  copied: false
})
let inputContextMenuResetTimer: number | null = null
// design v1.7: the auth pill reads its state without hover —
// auto = green breathing dot, strict = amber; while an auth request is
// pending in strict mode it says 等待授权 (waiting for authorization).
const authModeLabel = computed(() => {
  if ((props.pendingAuthCount || 0) > 0) return t('chatUi.waitingAuth')
  return t(props.authMode === 'strict' ? 'chatUi.authModeStrict' : 'chatUi.authModeAuto')
})
const LARGE_PASTE_TEXT_ATTACHMENT_THRESHOLD = 2000
const INPUT_CONTEXT_MENU_WIDTH = 128
const INPUT_CONTEXT_MENU_HEIGHT = 112
const projectTags = computed<ProjectTagChip[]>(() => {
  const seenIds = new Set<string>()
  const tags: ProjectTagChip[] = []
  for (const match of props.modelValue.matchAll(PROJECT_TAG_PATTERN)) {
    const projectId = match[1]
    if (seenIds.has(projectId)) continue
    seenIds.add(projectId)
    tags.push({ projectId, name: match[2]?.trim() || projectId, raw: match[0] })
  }
  return tags
})
const documentTags = computed<DocumentTagChip[]>(() => {
  const seenRegionIds = new Set<string>()
  const tags: DocumentTagChip[] = []

  for (const match of props.modelValue.matchAll(DOCUMENT_TAG_PATTERN)) {
    const whole = match[0].startsWith('[[docfile:')
    const regionId = whole ? 'file:' + match[1] : match[1]
    if (seenRegionIds.has(regionId)) continue
    seenRegionIds.add(regionId)
    tags.push({
      regionId,
      whole,
      label: match[2]?.trim() || t('chatUi.documentTagFallback'),
      raw: match[0]
    })
  }

  return tags
})
const codeTags = computed<CodeTagChip[]>(() => {
  const seenIds = new Set<string>()
  const tags: CodeTagChip[] = []

  for (const match of props.modelValue.matchAll(CODE_TAG_PATTERN)) {
    const filePath = match[1]?.trim()
    const startLine = match[2]
    const endLine = match[3] || startLine
    if (!filePath || !startLine) continue
    const id = `${filePath}#L${startLine}${endLine !== startLine ? `-L${endLine}` : ''}`
    if (seenIds.has(id)) continue
    seenIds.add(id)
    tags.push({
      id,
      label: match[4]?.trim() || id,
      raw: match[0]
    })
  }

  return tags
})
const quoteTags = computed<SelectionQuoteChip[]>(() => {
  const seenIds = new Set<string>()
  const tags: SelectionQuoteChip[] = []

  for (const match of props.modelValue.matchAll(SELECTION_QUOTE_TAG_PATTERN)) {
    const quoteId = match[1]
    if (!quoteId || seenIds.has(quoteId)) continue
    seenIds.add(quoteId)
    tags.push({
      id: quoteId,
      label: match[2]?.trim() || t('chatUi.selectionQuoteFallback'),
      raw: match[0]
    })
  }

  return tags
})
const webQuoteTags = computed<WebQuoteChip[]>(() => {
  const seenIds = new Set<string>()
  const tags: WebQuoteChip[] = []

  for (const match of props.modelValue.matchAll(WEB_QUOTE_TAG_PATTERN)) {
    const quoteId = match[1]
    if (!quoteId || seenIds.has(quoteId)) continue
    seenIds.add(quoteId)
    tags.push({
      id: quoteId,
      label: match[2]?.trim() || t('chatUi.webQuoteFallback'),
      raw: match[0]
    })
  }

  return tags
})
// A prefilled project is context. Its separator must not hide the placeholder
// or enable sending an otherwise empty message.
const draftWithoutProjects = computed(() => {
  const text = props.modelValue.replace(PROJECT_TAG_PATTERN, '')
  return props.modelValue.startsWith('[[project:') ? text.replace(/^[ \t]+/, '') : text
})
const plainDraftText = computed(() => {
  return draftWithoutProjects.value
    .replace(DOCUMENT_TAG_PATTERN, '')
    .replace(CODE_TAG_PATTERN, '')
    .replace(SELECTION_QUOTE_TAG_PATTERN, '')
    .replace(WEB_QUOTE_TAG_PATTERN, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^\n+/, '')
})
const hasDraftContent = computed(() => {
  return draftWithoutProjects.value.trim().length > 0 || props.pendingImages.length > 0 || props.pendingFiles.length > 0
})
watch(plainDraftText, () => nextTick(scheduleComposerMeasure), { flush: 'post' })
const canSubmit = computed(() => canCompose.value && !isInjecting.value && (canInject.value
  ? Boolean(plainDraftText.value.trim())
  : hasDraftContent.value))
const showSteerButton = computed(() => canSteer.value && Boolean(plainDraftText.value.trim()))
const primaryActionLabel = computed(() => t(props.isLoading
  ? 'chatUi.stopGenerating'
  : props.isSending ? 'onlineGroups.sending'
  : props.isUploadingFiles ? 'chatUi.processingFiles' : 'chatUi.send'))

function clearInjectFeedbackTimer (): void {
  if (injectFeedbackTimer !== null) {
    clearTimeout(injectFeedbackTimer)
    injectFeedbackTimer = null
  }
}

function scheduleInjectFeedbackReset (delay: number): void {
  clearInjectFeedbackTimer()
  injectFeedbackTimer = setTimeout(() => {
    injectFeedback.value = 'idle'
    injectFeedbackTimer = null
  }, delay)
}

async function submitInjection (): Promise<void> {
  if (isInjecting.value) return
  const conversationId = props.conversationId
  const groupId = props.selectedGroupId
  const steer = canSteer.value
  const sessionId = steer ? props.activeStreamSessionId : props.activeGroupSessionId
  const draft = props.modelValue
  const content = plainDraftText.value.trim()
  if (!sessionId || !content || !window.electronAPI) return
  const stillCurrent = () => {
    const current = steer ? props.activeStreamSessionId : props.activeGroupSessionId
    return props.conversationId === conversationId && groupId === props.selectedGroupId && (!current || current === sessionId)
  }
  isInjecting.value = true
  clearInjectFeedbackTimer()
  injectFeedback.value = 'idle'
  try {
    const sent = steer
      ? (await window.electronAPI.steerChatStream(sessionId, content))?.queued
      : groupId && (await window.electronAPI.injectGroupClarification(sessionId, groupId, content))?.injected
    if (!stillCurrent()) return
    if (sent) {
      injectFeedback.value = 'sent'
      if (props.modelValue === draft) emit('update:modelValue', buildTaggedDraftValue(''))
      scheduleInjectFeedbackReset(2500)
    } else {
      injectFeedback.value = 'failed'
      scheduleInjectFeedbackReset(3500)
    }
  } catch {
    if (stillCurrent()) {
      injectFeedback.value = 'failed'
      scheduleInjectFeedbackReset(3500)
    }
  } finally {
    isInjecting.value = false
  }
}

function submitComposer () {
  if (!canSubmit.value) return
  if (canInject.value) void submitInjection()
  else emit('send')
}

function handlePrimaryAction () {
  if (props.isLoading) emit('stop')
  else submitComposer()
}

const mentionOptions = computed<GroupMentionHint[]>(() => {
  const mention = activeMention.value
  const hints = props.groupMentionHints || []
  if (!mention || hints.length === 0) {
    return []
  }

  const query = normalizeMentionToken(mention.query)
  const scored = hints.map((hint, index) => {
    const searchableTokens = Array.from(new Set([
      hint.label,
      hint.token,
      ...(hint.aliases || [])
    ].map(normalizeMentionToken).filter(Boolean)))

    let score = query.length === 0 ? 1 : Number.POSITIVE_INFINITY
    for (const token of searchableTokens) {
      if (query.length === 0) {
        score = Math.min(score, 1)
        continue
      }
      if (token === query) {
        score = 0
        break
      }
      if (token.startsWith(query)) {
        score = Math.min(score, 1)
        continue
      }
      if (token.includes(query)) {
        score = Math.min(score, 2)
      }
    }

    return { hint, index, score }
  }).filter(item => Number.isFinite(item.score))

  scored.sort((left, right) => {
    if (left.score !== right.score) {
      return left.score - right.score
    }
    return left.index - right.index
  })

  return scored.map(item => item.hint)
})
const showMentionDropdown = computed(() => {
  return canCompose.value && Boolean(activeMention.value) && mentionOptions.value.length > 0
})
const mentionDropdownStyle = computed<CSSProperties>(() => {
  const anchor = activeMention.value?.anchor
  if (!anchor) return {}
  const padding = 12
  const gap = 6
  const width = Math.min(320, window.innerWidth - padding * 2)
  const spaceAbove = anchor.top - gap - padding
  const spaceBelow = window.innerHeight - anchor.bottom - gap - padding
  const above = spaceAbove >= 180 || spaceAbove >= spaceBelow
  return {
    ...(above ? { bottom: `${window.innerHeight - anchor.top + gap}px` } : { top: `${anchor.bottom + gap}px` }),
    left: `${Math.max(padding, Math.min(anchor.left, window.innerWidth - width - padding))}px`,
    width: `${width}px`,
    maxHeight: `${Math.min(320, Math.max(56, above ? spaceAbove : spaceBelow))}px`
  }
})

// The skills popover is teleported to <body> so it can spread above the
// conversation list without being clipped or z-trapped by the input card's
// stacking context. Center it on the skills pill, then clamp it to the
// viewport when the pill sits near either edge.
const composerSkillDropdownStyle = computed<CSSProperties>(() => {
  const trigger = composerSkillSelectorRef.value
  if (!trigger) {
    return {}
  }

  const rect = trigger.getBoundingClientRect()
  const viewportPadding = 8
  // The pill lives in the composer's bottom toolbar, so positioning the
  // panel's bottom edge above it keeps it clear of the toolbar on any height.
  const bottom = Math.max(viewportPadding, window.innerHeight - rect.top + 8)
  const centeredLeft = rect.left + (rect.width - COMPOSER_SKILL_DROPDOWN_WIDTH) / 2
  const maxLeft = window.innerWidth - COMPOSER_SKILL_DROPDOWN_WIDTH - viewportPadding
  const left = Math.max(viewportPadding, Math.min(centeredLeft, maxLeft))

  return {
    bottom: `${bottom}px`,
    left: `${left}px`
  }
})

watch(mentionOptions, (options) => {
  if (options.length === 0) {
    activeMentionIndex.value = 0
    return
  }
  if (activeMentionIndex.value >= options.length) {
    activeMentionIndex.value = 0
  }
})

watch(() => props.modelValue, () => {
  if (!pendingSelection.value) return

  nextTick(() => {
    const textarea = textareaRef.value
    const selection = pendingSelection.value
    if (!textarea || !selection) return
    textarea.focus()
    textarea.setSelectionRange(selection.start, selection.end)
    pendingSelection.value = null
    refreshMentionState(textarea.value)
  })
})

watch(() => props.selectedGroupId, () => {
  injectFeedback.value = 'idle'
  clearInjectFeedbackTimer()
})

watch([canCompose, () => props.groupMentionHints], scheduleMentionRefresh)
watch(() => activeMention.value?.query, () => { activeMentionIndex.value = 0 })

function buildDraftValue (tags: DocumentTagChip[], text: string): string {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = tags.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment].filter(Boolean).join(' ')
  if (tagSegment && text) return `${tagSegment}\n${text}`
  return tagSegment || text
}

function buildTaggedDraftValue (text: string): string {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = documentTags.value.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment].filter(Boolean).join(' ')
  if (tagSegment && text) return `${tagSegment}\n${text}`
  return tagSegment || text
}

function refreshMentionState (text?: string) {
  const textarea = textareaRef.value
  if (!textarea || !inputFocused.value || !canCompose.value || !props.groupMentionHints?.length || textarea.selectionStart !== textarea.selectionEnd) {
    activeMention.value = null
    activeMentionIndex.value = 0
    return
  }

  const mention = findGroupMentionQuery(text ?? textarea.value, textarea.selectionStart)
  activeMention.value = mention ? { ...mention, anchor: textarea.getBoundingClientRect() } : null
}

function scheduleMentionRefresh () {
  if (mentionRefreshFrame) return
  mentionRefreshFrame = window.requestAnimationFrame(() => {
    mentionRefreshFrame = 0
    refreshMentionState()
  })
}

function handleTextareaKeyup (event: KeyboardEvent) {
  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) scheduleMentionRefresh()
}

function moveMentionSelection (offset: number) {
  activeMentionIndex.value = (activeMentionIndex.value + offset + mentionOptions.value.length) % mentionOptions.value.length
  document.getElementById(`${mentionListId}-${activeMentionIndex.value}`)?.scrollIntoView({ block: 'nearest' })
}

function chooseMention (hint: GroupMentionHint) {
  const textarea = textareaRef.value
  const mention = activeMention.value
  if (!textarea || !mention) return

  const text = textarea.value
  const before = text.slice(0, mention.start)
  const after = text.slice(mention.end)
  const suffixSpace = after.length === 0 || !/^\s/.test(after) ? ' ' : ''
  const nextText = `${before}${hint.token}${suffixSpace}${after}`
  const nextCaret = before.length + hint.token.length + (suffixSpace || /^[ \t]/.test(after) ? 1 : 0)

  pendingSelection.value = { start: nextCaret, end: nextCaret }
  activeMention.value = null
  activeMentionIndex.value = 0
  emit('update:modelValue', buildTaggedDraftValue(nextText))
}

function removeProjectTag (projectId: string) {
  const remaining = projectTags.value.filter(t => t.projectId !== projectId)
  const projectSegment = remaining.map(t => t.raw).join(' ')
  const docSegment = documentTags.value.map(t => t.raw).join(' ')
  const codeSegment = codeTags.value.map(t => t.raw).join(' ')
  const quoteSegment = quoteTags.value.map(t => t.raw).join(' ')
  const webSegment = webQuoteTags.value.map(t => t.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment].filter(Boolean).join(' ')
  const text = plainDraftText.value
  if (tagSegment && text) { emit('update:modelValue', `${tagSegment}\n${text}`); return }
  emit('update:modelValue', tagSegment || text)
}

function handleTextInput (e: Event) {
  scheduleComposerMeasure()
  if ((e as InputEvent).isComposing) return
  const nextText = (e.target as HTMLTextAreaElement).value
  emit('update:modelValue', buildTaggedDraftValue(nextText))
  refreshMentionState(nextText)
}

function removeDocumentTag (regionId: string) {
  const remainingTags = documentTags.value.filter(tag => tag.regionId !== regionId)
  emit('update:modelValue', buildDraftValue(remainingTags, plainDraftText.value))
}

function removeCodeTag (id: string) {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = documentTags.value.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.filter(tag => tag.id !== id).map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment].filter(Boolean).join(' ')
  const text = plainDraftText.value
  if (tagSegment && text) { emit('update:modelValue', `${tagSegment}\n${text}`); return }
  emit('update:modelValue', tagSegment || text)
}

function removeQuoteTag (id: string) {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = documentTags.value.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.filter(tag => tag.id !== id).map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment].filter(Boolean).join(' ')
  const text = plainDraftText.value
  if (tagSegment && text) { emit('update:modelValue', `${tagSegment}\n${text}`); return }
  emit('update:modelValue', tagSegment || text)
  removeSelectionQuote(id)
}

function removeWebQuoteTag (id: string) {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = documentTags.value.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.filter(tag => tag.id !== id).map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment].filter(Boolean).join(' ')
  const text = plainDraftText.value
  if (tagSegment && text) { emit('update:modelValue', `${tagSegment}\n${text}`); return }
  emit('update:modelValue', tagSegment || text)
  removeWebQuote(id)
}

function handleKeydown (e: KeyboardEvent) {
  if (!canCompose.value || e.isComposing || e.keyCode === 229) return
  if (showMentionDropdown.value) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveMentionSelection(1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveMentionSelection(-1)
      return
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && mentionOptions.value[activeMentionIndex.value]) {
      e.preventDefault()
      chooseMention(mentionOptions.value[activeMentionIndex.value])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      activeMention.value = null
      activeMentionIndex.value = 0
      return
    }
  }
  if (e.key === 'Backspace' && plainDraftText.value.trim().length === 0) {
    if (documentTags.value.length > 0) {
      e.preventDefault()
      removeDocumentTag(documentTags.value[documentTags.value.length - 1].regionId)
      return
    }
    if (codeTags.value.length > 0) {
      e.preventDefault()
      removeCodeTag(codeTags.value[codeTags.value.length - 1].id)
      return
    }
    if (quoteTags.value.length > 0) {
      e.preventDefault()
      removeQuoteTag(quoteTags.value[quoteTags.value.length - 1].id)
      return
    }
    if (webQuoteTags.value.length > 0) {
      e.preventDefault()
      removeWebQuoteTag(webQuoteTags.value[webQuoteTags.value.length - 1].id)
      return
    }
    if (projectTags.value.length > 0) {
      e.preventDefault()
      removeProjectTag(projectTags.value[projectTags.value.length - 1].projectId)
      return
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    submitComposer()
  }
}

function collectTransferFiles (transfer: DataTransfer | null): File[] {
  if (!transfer) return []

  const directFiles = Array.from(transfer.files || [])
  if (directFiles.length > 0) return directFiles

  return Array.from(transfer.items || [])
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter((file): file is File => Boolean(file))
}

function hasTransferFiles (transfer: DataTransfer | null): boolean {
  return collectTransferFiles(transfer).length > 0
}

function formatPastedTextAttachmentTimestamp (date: Date): string {
  const pad = (value: number, length = 2) => value.toString().padStart(length, '0')
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
    pad(date.getMilliseconds(), 3)
  ].join('-')
}

function createPastedTextAttachment (text: string): File {
  return new File(
    [text],
    `pasted-text-${formatPastedTextAttachmentTimestamp(new Date())}.txt`,
    { type: 'text/plain;charset=utf-8' }
  )
}

function handleAttachmentSelection (e: Event) {
  if (props.isLoading || props.isUploadingFiles || props.isSending) return
  const input = e.target as HTMLInputElement
  if (!input.files || input.files.length === 0) return

  emit('addAttachments', Array.from(input.files))
  input.value = ''
}

function handlePaste (e: ClipboardEvent) {
  if (props.isLoading || props.isUploadingFiles) return

  const files = collectTransferFiles(e.clipboardData)
  if (files.length > 0) {
    e.preventDefault()
    emit('addAttachments', files)
    return
  }

  const pastedText = e.clipboardData?.getData('text/plain') ?? ''
  if (pastedText.length < LARGE_PASTE_TEXT_ATTACHMENT_THRESHOLD) return

  e.preventDefault()
  emit('addAttachments', [createPastedTextAttachment(pastedText)])
}

function hideInputContextMenu () {
  inputContextMenu.visible = false
  inputContextMenu.copied = false
  if (inputContextMenuResetTimer != null) {
    window.clearTimeout(inputContextMenuResetTimer)
    inputContextMenuResetTimer = null
  }
}

function openInputContextMenu (e: MouseEvent) {
  e.preventDefault()
  e.stopPropagation()
  inputFocused.value = true
  textareaRef.value?.focus({ preventScroll: true })
  inputContextMenu.visible = true
  inputContextMenu.copied = false
  inputContextMenu.x = Math.max(8, Math.min(e.clientX, window.innerWidth - INPUT_CONTEXT_MENU_WIDTH - 8))
  inputContextMenu.y = Math.max(8, Math.min(e.clientY, window.innerHeight - INPUT_CONTEXT_MENU_HEIGHT - 8))
}

function getInputCopyText (): string {
  const textarea = textareaRef.value
  if (!textarea) return plainDraftText.value
  const start = textarea.selectionStart ?? 0
  const end = textarea.selectionEnd ?? start
  return start !== end ? textarea.value.slice(start, end) : textarea.value
}

async function copyInputText () {
  const text = getInputCopyText()
  if (!text) return

  try {
    await copyTextToClipboard(text)
    inputContextMenu.copied = true
    if (inputContextMenuResetTimer != null) window.clearTimeout(inputContextMenuResetTimer)
    inputContextMenuResetTimer = window.setTimeout(() => {
      hideInputContextMenu()
    }, 650)
  } catch (error) {
    console.error('Failed to copy chat input text:', error)
    hideInputContextMenu()
  }
}

function insertMention(token: string): void {
  const textarea = textareaRef.value
  if (!textarea || !canCompose.value) return
  const text = textarea.value
  const start = textarea.selectionStart ?? text.length
  const end = textarea.selectionEnd ?? start
  const query = start === end ? findGroupMentionQuery(text, start) : null
  const insertionStart = query?.start ?? start
  const insertionEnd = query?.end ?? end
  const before = text.slice(0, insertionStart)
  const after = text.slice(insertionEnd)
  const prefix = before && !/\s$/.test(before) ? ' ' : ''
  const suffix = !after || !/^\s/.test(after) ? ' ' : ''
  textarea.setSelectionRange(insertionStart, insertionEnd)
  activeMention.value = null
  insertTextIntoInput(`${prefix}${token}${suffix}`)
}

function insertTextIntoInput (text: string) {
  if (!text || !canCompose.value) return

  if (!canInject.value && text.length >= LARGE_PASTE_TEXT_ATTACHMENT_THRESHOLD) {
    emit('addAttachments', [createPastedTextAttachment(text)])
    return
  }

  const textarea = textareaRef.value
  if (!textarea) return
  textarea.focus({ preventScroll: true })
  const start = textarea.selectionStart ?? textarea.value.length
  const end = textarea.selectionEnd ?? start
  const nextText = `${textarea.value.slice(0, start)}${text}${textarea.value.slice(end)}`
  const nextCaret = start + text.length
  pendingSelection.value = { start: nextCaret, end: nextCaret }
  emit('update:modelValue', buildTaggedDraftValue(nextText))
}

async function pasteInputText () {
  const textarea = textareaRef.value
  if (!textarea || !canCompose.value) {
    hideInputContextMenu()
    return
  }

  textarea.focus({ preventScroll: true })

  try {
    if (navigator.clipboard?.readText) {
      insertTextIntoInput(await navigator.clipboard.readText())
    } else {
      document.execCommand('paste')
    }
  } catch {
    document.execCommand('paste')
  } finally {
    hideInputContextMenu()
  }
}

function selectAllInputText () {
  const textarea = textareaRef.value
  if (!textarea) return
  textarea.focus({ preventScroll: true })
  textarea.select()
  scheduleMentionRefresh()
  hideInputContextMenu()
}

function handleDragEnter (e: DragEvent) {
  if (props.isLoading || props.isUploadingFiles || !hasTransferFiles(e.dataTransfer)) return

  e.preventDefault()
  dragDepth.value += 1
  dragActive.value = true
}

function handleDragOver (e: DragEvent) {
  if (!hasTransferFiles(e.dataTransfer)) return

  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = props.isLoading || props.isUploadingFiles ? 'none' : 'copy'
  }

  if (!props.isLoading && !props.isUploadingFiles) {
    dragActive.value = true
  }
}

function handleDragLeave (e: DragEvent) {
  if (!hasTransferFiles(e.dataTransfer)) return

  e.preventDefault()
  dragDepth.value = Math.max(0, dragDepth.value - 1)
  if (dragDepth.value === 0) {
    dragActive.value = false
  }
}

function handleDrop (e: DragEvent) {
  const files = collectTransferFiles(e.dataTransfer)
  e.preventDefault()

  dragDepth.value = 0
  dragActive.value = false

  if (props.isLoading || props.isUploadingFiles || files.length === 0) return
  emit('addAttachments', files)
}

function handleTextareaFocus () {
  inputFocused.value = true
  scheduleMentionRefresh()
}

function handleTextareaBlur () {
  inputFocused.value = false
  activeMention.value = null
  activeMentionIndex.value = 0
}

// Workspace surfaces (browser tab "AI operate this page" entries) request
// composer focus through a window event instead of prop-drilling layers.
const FOCUS_COMPOSER_EVENT = 'world:focus-composer'

function handleFocusComposerRequest (): void {
  textareaRef.value?.focus({ preventScroll: true })
}

onMounted(() => {
  document.addEventListener('click', hideInputContextMenu)
  window.addEventListener('blur', hideInputContextMenu)
  window.addEventListener('resize', scheduleMentionRefresh)
  window.addEventListener('resize', scheduleComposerMeasure)
  nextTick(() => {
    const root = composerRootRef.value
    if (!root) return
    composerResizeObserver = new ResizeObserver(([entry]) => {
      if (!entry || Math.abs(entry.contentRect.width - lastComposerWidth) < 0.5) return
      lastComposerWidth = entry.contentRect.width
      scheduleComposerMeasure()
    })
    composerResizeObserver.observe(root)
    scheduleComposerMeasure()
  })
  window.addEventListener(FOCUS_COMPOSER_EVENT, handleFocusComposerRequest)
})

onUnmounted(() => {
  document.removeEventListener('click', hideInputContextMenu)
  window.removeEventListener('blur', hideInputContextMenu)
  window.removeEventListener('resize', scheduleMentionRefresh)
  window.removeEventListener('resize', scheduleComposerMeasure)
  composerResizeObserver?.disconnect()
  if (composerMeasureFrame) window.cancelAnimationFrame(composerMeasureFrame)
  if (mentionRefreshFrame) window.cancelAnimationFrame(mentionRefreshFrame)
  window.removeEventListener(FOCUS_COMPOSER_EVENT, handleFocusComposerRequest)
  hideInputContextMenu()
  clearInjectFeedbackTimer()
})
</script>

<template>
  <div ref="composerRootRef" class="chat-input"
    :class="{ 'is-expanded': composerExpanded, 'is-multiline': hasMultilineDraft, 'has-steer': showSteerButton }"
    :data-composer-state="composerState"
    :style="{ '--composer-expanded-width': expandedComposerWidth ? `${expandedComposerWidth}px` : undefined, '--composer-textarea-height': `${composerTextareaHeight}px`, '--composer-reply-height': props.replyPreview ? '52px' : '0px' }"
    @focusin="handleComposerFocusIn" @focusout="handleComposerFocusOut">
    <div ref="composerMeasureRef" class="composer-measure" aria-hidden="true"></div>
    <div class="composer-stage">
    <div v-if="projectTags.length" class="project-tag-bar">
      <div v-for="tag in projectTags" :key="tag.projectId" class="project-tag-chip">
        <UiButton variant="ghost" size="xs" class="project-tag-focus" type="button"
          :title="t('chatUi.focusProjectInput', { name: tag.name })"
          :aria-label="t('chatUi.focusProjectInput', { name: tag.name })"
          @mousedown.prevent @click="handleFocusComposerRequest">
          <Folder class="size-3.5" aria-hidden="true" />
          <span class="project-tag-chip-label">{{ tag.name }}</span>
        </UiButton>
        <UiButton v-if="!isGroupConversation && !onlineGroupMode" variant="ghost" size="icon-xs"
          class="project-tag-open" type="button" :title="t('chatUi.openProject')"
          :aria-label="t('chatUi.openProject') + ' ' + tag.name"
          @mousedown.prevent @click.stop="emit('openProject', tag.projectId)"><ArrowUpRight /></UiButton>
        <UiButton variant="ghost" size="icon-xs" class="project-tag-chip-remove" type="button"
          :title="t('chatUi.removeProjectTag')" :aria-label="t('chatUi.removeProjectTag') + ' ' + tag.name"
          @mousedown.prevent @click.stop="removeProjectTag(tag.projectId)"><X /></UiButton>
      </div>
    </div>
    <!-- Unified input container -->
    <div
      class="input-container"
      :class="{ focused: inputFocused, dragging: dragActive, busy: props.isLoading || props.isSending, waitingAuth: (props.pendingAuthCount || 0) > 0 }"
      @click.self="handleFocusComposerRequest"
      @dragenter="handleDragEnter"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
    >
      <!-- Busy ring: a masked border ring whose rotating child carries the
           comet arc of the theme accent — the website demo's flowing effect,
           driven by a pure `transform` rotation so it animates on the
           compositor instead of repainting a conic-gradient every frame. -->
      <span class="input-ring" aria-hidden="true"></span>
      <!-- Image preview inside input -->
      <div v-if="props.pendingFiles.length > 0" class="file-preview-bar">
        <div v-for="file in displayedFiles" :key="file.id" class="file-preview-item">
          <div class="file-preview-icon"><UiIcon name="paperclip" /></div>
          <div class="file-preview-meta">
            <div class="file-preview-name">{{ file.name }}</div>
            <div class="file-preview-detail">
              {{ file.fileType.toUpperCase() }} · {{ file.fileSizeLabel }}
              <span v-if="file.temporaryId" :title="$t('chatUi.attachmentTemporaryHint')"> · {{ $t('chatUi.attachmentTemporary') }}</span>
              <span v-else-if="file.mode === 'reference'" :title="$t('chatUi.attachmentReferenceHint')"> · {{ $t('chatUi.attachmentReference') }}</span>
              <span v-else-if="file.mode === 'excerpt'" :title="$t('chatUi.attachmentExcerptHint')"> · {{ $t('chatUi.attachmentExcerpt') }}</span>
            </div>
          </div>
          <UiButton variant="ghost" size="icon-sm" class="file-remove" @click="emit('removeFile', file.id)">×</UiButton>
        </div>
      </div>
      <div v-if="props.pendingImages.length > 0" class="image-preview-bar">
        <div v-for="(img, idx) in props.pendingImages" :key="idx" class="image-preview-item">
          <UiButton variant="ghost" size="row"
            class="image-preview-button"
            type="button"
            :title="$t('chatUi.imagePreview')"
            :aria-label="$t('chatUi.imagePreview')"
            @click="openPendingImagePreview(idx)"
          >
            <img :src="img.base64" class="image-thumb" />
          </UiButton>
          <UiButton variant="ghost" size="icon-sm" class="image-remove" type="button" @click.stop="emit('removeImage', idx)">×</UiButton>
        </div>
      </div>
      <div v-if="documentTags.length || codeTags.length || quoteTags.length || webQuoteTags.length" class="composer-quotes">
        <div v-for="tag in documentTags" :key="'documentTags-' + tag.regionId" class="document-tag-chip">
          <span class="document-tag-chip-prefix"><FileText v-if="tag.whole" /><Quote v-else />{{ t(tag.whole ? 'chatUi.docQuoteWhole' : 'chatUi.docQuoteSelection') }}</span>
          <span class="document-tag-chip-label" :title="tag.label">{{ tag.label }}</span>
          <UiButton variant="ghost" size="icon-xs" class="document-tag-chip-remove" :aria-label="t('chatUi.removeDocumentTag')" @click="removeDocumentTag(tag.regionId)" :title="$t('chatUi.removeDocumentTag')"><X /></UiButton>
        </div>
        <div v-for="tag in codeTags" :key="'codeTags-' + tag.id" class="code-tag-chip">
          <span class="code-tag-chip-prefix">&lt;/&gt;</span>
          <span class="code-tag-chip-label" :title="tag.label">{{ tag.label }}</span>
          <UiButton variant="ghost" size="icon-xs" class="code-tag-chip-remove" @click="removeCodeTag(tag.id)" :aria-label="t('chatUi.removeCodeTag')" :title="t('chatUi.removeCodeTag')"><X /></UiButton>
        </div>
        <div v-for="tag in quoteTags" :key="'quoteTags-' + tag.id" class="quote-tag-chip">
          <span class="quote-tag-chip-prefix"><UiIcon name="message" /></span>
          <span class="quote-tag-chip-label" :title="tag.label">{{ tag.label }}</span>
          <UiButton variant="ghost" size="icon-xs" class="quote-tag-chip-remove" @click="removeQuoteTag(tag.id)" :aria-label="t('chatUi.removeSelectionQuote')" :title="t('chatUi.removeSelectionQuote')"><X /></UiButton>
        </div>
        <div v-for="tag in webQuoteTags" :key="'webQuoteTags-' + tag.id" class="quote-tag-chip">
          <span class="quote-tag-chip-prefix"><UiIcon name="globe" /></span>
          <span class="quote-tag-chip-label" :title="tag.label">{{ tag.label }}</span>
          <UiButton variant="ghost" size="icon-xs" class="quote-tag-chip-remove" @click="removeWebQuoteTag(tag.id)" :aria-label="t('chatUi.removeWebQuote')" :title="t('chatUi.removeWebQuote')"><X /></UiButton>
        </div>
      </div>
      <div v-if="replyPreview" class="composer-reply-preview">
        <div><strong>{{ $t('onlineGroups.replyingTo', {name:replyPreview.author}) }}</strong><span>{{ replyPreview.text }}</span></div>
        <UiButton variant="ghost" size="icon-sm" :aria-label="$t('onlineGroups.cancelReply')" @click="emit('cancelReply')"><X class="size-3.5" /></UiButton>
      </div>
      <div class="textarea-shell" :class="{ 'has-custom-caret': composerCaret }" @click.self="handleFocusComposerRequest">
        <UiTextarea as-child><textarea
          ref="textareaRef"
          :value="plainDraftText"
          :class="{ busy: props.isLoading && !canInject }"
          :placeholder="messagePlaceholder"
          :aria-busy="props.isLoading ? 'true' : 'false'"
          :aria-autocomplete="props.isGroupConversation ? 'list' : undefined"
          :aria-controls="showMentionDropdown ? mentionListId : undefined"
          :aria-activedescendant="showMentionDropdown ? `${mentionListId}-${activeMentionIndex}` : undefined"
          @input="handleTextInput"
          @compositionstart="caretComposing = true"
          @compositionend="caretComposing = false; handleTextInput($event)"
          @keydown="handleKeydown"
          @keyup="handleTextareaKeyup"
          @click="scheduleMentionRefresh"
          @scroll="scheduleMentionRefresh"
          @paste="handlePaste"
          @contextmenu.prevent.stop="openInputContextMenu"
          @focus="handleTextareaFocus"
          @blur="handleTextareaBlur"
          :wrap="composerState === 'compact' ? 'off' : 'soft'"
          rows="1"
        /></UiTextarea>
        <div class="composer-caret-clip" aria-hidden="true"><span v-if="composerCaret" :key="composerCaret.revision" class="composer-caret" :style="{ left: `${composerCaret.x}px`, top: `${composerCaret.y}px` }" /></div>
      </div>
      <Teleport to="body">
        <UiFloatingSurface v-if="showMentionDropdown"><div  :id="mentionListId" class="mention-dropdown" role="listbox" :aria-label="$t('chatUi.roomMentionMembers')" :style="mentionDropdownStyle">
          <UiButton variant="ghost" size="row"
            v-for="(hint, hintIndex) in mentionOptions"
            :id="`${mentionListId}-${hintIndex}`"
            :key="hint.token"
            class="mention-option"
            :class="{ active: hintIndex === activeMentionIndex }"
            :aria-selected="hintIndex === activeMentionIndex"
            tabindex="-1"
            role="option"
            type="button"
            @mousemove="activeMentionIndex = hintIndex"
            @mousedown.prevent
            @click="chooseMention(hint)"
          >
            <span class="mention-option-label">
              <span class="mention-option-name">{{ hint.label }}</span>
              <span v-if="hint.note" :class="['mention-option-note', hint.kind]">{{ hint.note }}</span>
            </span>
            <span v-if="hint.token !== `@${hint.label}`" class="mention-option-token">{{ hint.token }}</span>
          </UiButton>
        </div></UiFloatingSurface>
      </Teleport>
      <div class="input-actions" @click.self="handleFocusComposerRequest">
        <!-- design v1.7: high-frequency actions stay icons and lead the row —
             attachment / code workspace / document center. The agent switcher
             lives in the header next to the agent name. -->
        <div class="tooltip-container composer-attachment">
          <UiButton variant="ghost" size="icon" class="action-btn upload-btn" type="button" :disabled="props.isLoading || props.isUploadingFiles || props.isSending" :aria-label="$t('chatUi.addAttachment')" @click="openAttachmentPicker">
            <svg class="size-[18px]" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 115.66 5.66l-9.2 9.2a2 2 0 01-2.82-2.83l8.49-8.48"/></svg>
          </UiButton>
          <UiInput as-child><input type="file" multiple hidden :disabled="props.isLoading || props.isUploadingFiles || props.isSending" @change="handleAttachmentSelection" /></UiInput>
          <span class="tooltip-text">{{ $t('chatUi.addAttachment') }}</span>
        </div>

        <EmojiPicker v-model:open="emojiPickerOpen" :disabled="!canCompose || caretComposing"
          @capture-selection="captureEmojiSelection" @choose="insertEmoji"
          @restore-focus="nextTick(() => textareaRef?.focus({ preventScroll: true }))" />

        <!-- Readable state pills follow (design v1.7): 技能 / 计划 / 电脑使用 / 授权模式. -->
        <div v-if="!props.onlineGroupMode && props.availableSkills && props.availableSkills.length > 0" ref="composerSkillSelectorRef" class="composer-skill-selector">
            <UiButton variant="destructive" size="row"
              class="action-btn state-pill skills-pill"
              :title="$t('chatUi.skillsLabel')"
              :class="{ active: (props.activeSkillIds?.size || 0) > 0 }"
              type="button"
              @click="emit('toggleSkillPicker')"
            >
              <span class="skills-pill-spark" aria-hidden="true">✦</span>
              <span class="composer-action-label">{{ $t('chatUi.skillsLabel') }}</span>{{ (props.activeSkillIds?.size || 0) > 0 ? ` (${props.activeSkillIds?.size})` : '' }}
            </UiButton>
            <Teleport to="body">
              <UiFloatingSurface v-if="props.showSkillPicker"><div  class="composer-skill-dropdown" :style="composerSkillDropdownStyle" @mousedown.stop.prevent @click.stop @contextmenu.prevent>
              <div class="composer-skill-actions">
                <UiButton variant="secondary" size="sm" type="button" :disabled="props.activeSkillIds?.size === props.availableSkills.length" @click="emit('selectAllSkills')">{{ $t('common.selectAll') }}</UiButton>
                <UiButton variant="secondary" size="sm" type="button" :disabled="(props.activeSkillIds?.size || 0) === 0" @click="emit('clearSkills')">{{ $t('common.clear') }}</UiButton>
              </div>
              <UiButton variant="destructive" size="row"
                v-for="skill in props.availableSkills"
                :key="skill.id"
                type="button"
                class="composer-skill-option"
                :class="{ selected: props.activeSkillIds?.has(skill.id) }"
                @click="emit('toggleSkill', skill.id)"
              >
                <span class="composer-skill-check" aria-hidden="true">{{ props.activeSkillIds?.has(skill.id) ? '✓' : '' }}</span>
                <span>{{ skill.name }}</span>
              </UiButton>
            </div></UiFloatingSurface>
            </Teleport>
          </div>
          <slot name="execution-controls">
          <!-- Plan mode: readable text pill (design v1.7) -->
          <div v-if="!props.isGroupConversation" class="tooltip-container">
            <UiButton variant="ghost" size="row"
              class="action-btn state-pill plan-mode-btn"
              :class="{ active: props.planModeActive }"
              type="button"
              @click="emit('togglePlanMode')"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
                <polyline points="3 6 4 7 6 5"/><polyline points="3 12 4 13 6 11"/><polyline points="3 18 4 19 6 17"/>
              </svg>
              <span class="composer-action-label">{{ $t('chatUi.planModeLabel') }}</span>
            </UiButton>
            <span class="tooltip-text">{{ props.planModeActive ? $t('chatUi.exitPlanMode') : $t('chatUi.enterPlanMode') }}</span>
          </div>
          <div v-if="!props.onlineGroupMode" class="tooltip-container">
            <UiButton variant="ghost" size="row"
              class="action-btn state-pill computer-use-btn"
              :class="{ active: props.computerUseEnabled, 'permission-locked': props.computerUsePermissionGranted === false }"
              type="button"
              :aria-pressed="props.computerUseEnabled === true"
              :aria-label="props.computerUsePermissionGranted === false ? $t('chatUi.computerUsePermissionNeeded') : (props.computerUseEnabled ? $t('chatUi.disableComputerUse') : $t('chatUi.enableComputerUse'))"
              @click="emit('toggleComputerUse')"
            >
              <span v-if="props.computerUseEnabled" class="pill-dot live" aria-hidden="true"></span>
              <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path  d="M5.0000 4.0000L19.0000 4.0000L19.0000 4.0000L19.4740 4.0121L19.7691 4.0484L20.0140 4.1089L20.2251 4.1934L20.4080 4.3020L20.5653 4.4347L20.6980 4.5920L20.8066 4.7749L20.8911 4.9860L20.9516 5.2309L20.9879 5.5260L21.0000 6.0000L21.0000 15.0000L20.9879 15.4740L20.9516 15.7691L20.8911 16.0140L20.8066 16.2251L20.6980 16.4080L20.5653 16.5653L20.4080 16.6980L20.2251 16.8066L20.0140 16.8911L19.7691 16.9516L19.4740 16.9879L19.0000 17.0000L5.0000 17.0000L4.5260 16.9879L4.2309 16.9516L3.9860 16.8911L3.7749 16.8066L3.5920 16.6980L3.4347 16.5653L3.3020 16.4080L3.1934 16.2251L3.1089 16.0140L3.0484 15.7691L3.0121 15.4740L3.0000 15.0000L3.0000 6.0000L3.0121 5.5260L3.0484 5.2309L3.1089 4.9860L3.1934 4.7749L3.3020 4.5920L3.4347 4.4347L3.5920 4.3020L3.7749 4.1934L3.9860 4.1089L4.2309 4.0484L4.5260 4.0121L5.0000 4.0000Z" /><path d="M8 21h8M12 17v4"/><path d="m9 10 2 2 4-4"/></svg>
              <span class="composer-action-label">{{ props.computerUseEnabled ? $t('chatUi.computerUseActiveLabel') : $t('chatUi.computerUseLabel') }}</span>
            </UiButton>
            <span class="tooltip-text">{{ props.computerUsePermissionGranted === false
              ? $t('chatUi.computerUsePermissionNeeded')
              : (props.computerUseEnabled ? $t('chatUi.disableComputerUse') : $t('chatUi.enableComputerUse')) }}</span>
          </div>
          <!-- Auth mode: breathing-dot pill (design v1.7 — auto green / strict amber,
               等待授权 while a request is pending in strict mode). -->
          <div v-if="!props.isGroupConversation" class="tooltip-container">
            <UiButton variant="ghost" size="row"
              class="action-btn state-pill auth-mode-btn"
              :class="{ auto: props.authMode === 'auto', strict: props.authMode === 'strict' }"
              type="button"
              @click="emit('update:auth-mode', props.authMode === 'strict' ? 'auto' : 'strict')"
            >
              <span class="pill-dot" aria-hidden="true"></span>
              {{ authModeLabel }}
            </UiButton>
            <span class="tooltip-text">{{ props.authMode === 'strict' ? $t('chatUi.strictAuthTooltip') : $t('chatUi.autoAuthTooltip') }}</span>
          </div>
          </slot>
          <!-- In an online group this also names people: whoever is @-named
               sees it in the chat list. -->
          <template v-if="props.isGroupConversation && props.selectedGroupId">
            <UiButton variant="ghost" size="icon-sm"
              class="action-btn room-mention-btn"
              :class="{ active: showMentionDropdown }"
              type="button"
              aria-haspopup="listbox"
              :aria-expanded="showMentionDropdown"
              :aria-controls="showMentionDropdown ? mentionListId : undefined"
              :title="props.onlineGroupMode ? $t('onlineGroups.mentionMembers') : $t('chatUi.roomMentionMembers')"
              :aria-label="props.onlineGroupMode ? $t('onlineGroups.mentionMembers') : $t('chatUi.roomMentionMembers')"
              :disabled="!canCompose || !props.groupMentionHints?.length"
              @mousedown.prevent
              @click="insertTextIntoInput('@')"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="4" />
                <path d="M16 8v5a2 2 0 0 0 4 0v-1a8 8 0 1 0-3.2 6.4" />
              </svg>
            </UiButton>
          </template>
          <UiButton v-if="showSteerButton" variant="default" size="icon"
            class="action-btn send-btn steer-btn" type="button"
            :disabled="!canSubmit || caretComposing"
            :title="$t('chatUi.steerSend')" :aria-label="$t('chatUi.steerSend')"
            @mousedown.prevent @click="submitComposer"
          >
            <Send aria-hidden="true" />
          </UiButton>
          <UiButton variant="default" size="icon"
            class="action-btn send-btn"
            :class="{ stopping: props.isLoading, 'composer-stop': props.isLoading, waitingAuth: (props.pendingAuthCount || 0) > 0 }"
            type="button"
            @mousedown="props.onlineGroupMode && $event.preventDefault()"
            @click="handlePrimaryAction"
            :disabled="props.isSending || (!props.isLoading && !canSubmit)"
            :title="primaryActionLabel"
            :aria-label="primaryActionLabel"
          >
            <svg v-if="!props.isLoading" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path  d="M7.0000 5.0000L17.0000 5.0000L17.0000 5.0000L17.4740 5.0121L17.7691 5.0484L18.0140 5.1089L18.2251 5.1934L18.4080 5.3020L18.5653 5.4347L18.6980 5.5920L18.8066 5.7749L18.8911 5.9860L18.9516 6.2309L18.9879 6.5260L19.0000 7.0000L19.0000 17.0000L18.9879 17.4740L18.9516 17.7691L18.8911 18.0140L18.8066 18.2251L18.6980 18.4080L18.5653 18.5653L18.4080 18.6980L18.2251 18.8066L18.0140 18.8911L17.7691 18.9516L17.4740 18.9879L17.0000 19.0000L7.0000 19.0000L6.5260 18.9879L6.2309 18.9516L5.9860 18.8911L5.7749 18.8066L5.5920 18.6980L5.4347 18.5653L5.3020 18.4080L5.1934 18.2251L5.1089 18.0140L5.0484 17.7691L5.0121 17.4740L5.0000 17.0000L5.0000 7.0000L5.0121 6.5260L5.0484 6.2309L5.1089 5.9860L5.1934 5.7749L5.3020 5.5920L5.4347 5.4347L5.5920 5.3020L5.7749 5.1934L5.9860 5.1089L6.2309 5.0484L6.5260 5.0121L7.0000 5.0000Z" /></svg>
          </UiButton>
      </div>
    </div>
    </div>
    <Teleport to="body">
      <UiFloatingSurface v-if="inputContextMenu.visible"><div

        class="chat-input-context-menu"
        :style="{ left: `${inputContextMenu.x}px`, top: `${inputContextMenu.y}px` }"
        @mousedown.prevent.stop
        @click.stop
        @contextmenu.prevent
      >
        <UiButton variant="ghost" size="sm" class="chat-input-context-action" type="button" :disabled="plainDraftText.length === 0" @click.stop="copyInputText">
          <UiIconText :text="inputContextMenu.copied ? $t('chatUi.copied') : $t('common.copy')" />
        </UiButton>
        <UiButton variant="ghost" size="sm" class="chat-input-context-action" type="button" :disabled="!canCompose" @click.stop="pasteInputText">
          {{ $t('common.paste') }}
        </UiButton>
        <UiButton variant="ghost" size="sm" class="chat-input-context-action" type="button" :disabled="plainDraftText.length === 0" @click.stop="selectAllInputText">
          {{ $t('common.selectAll') }}
        </UiButton>
      </div></UiFloatingSurface>
    </Teleport>
    <div v-if="injectFeedback !== 'idle'" class="upload-feedback" :class="{ 'room-inject-sent': injectFeedback === 'sent' }" role="status">
      {{ $t(injectFeedback === 'sent' ? 'chatUi.groupInjectSent' : 'chatUi.groupInjectFailed') }}
    </div>
    <div v-if="props.uploadFeedback" class="upload-feedback" role="status">{{ props.uploadFeedback }}</div>
    <Teleport to="body">
      <ImageLightbox
        v-if="pendingImageLightboxActive"
        ref="pendingImageLightboxRef"
        :images="pendingImageGallery"
        @close="closePendingImagePreview"
      />
    </Teleport>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.chat-input {
  position: relative;
  z-index: 6;
  flex: 0 0 auto;
  padding: 0 var(--chat-input-gutter, 16px) 12px;
  background: transparent;
}

.chat-input > * {
  position: relative;
  z-index: 1;
  max-width: var(--chat-message-track-max, 1480px);
  margin-left: auto;
  margin-right: auto;
}

.input-container {
  /* Frosted glass per design doc: translucent panel over the message stream
     + backdrop blur (plain see-through reads as a rendering bug). */
  --chat-input-surface: color-mix(in srgb, var(--app-panel) 80%, transparent);
  --chat-input-border: var(--app-input-border);
  --chat-input-control-surface: color-mix(in srgb, var(--app-panel-muted) 84%, transparent);
  --chat-input-control-border: var(--app-border-strong);
  --chat-input-floating-surface: color-mix(in srgb, var(--app-panel-strong) 92%, white 8%);
  --chat-input-hover-surface: var(--app-panel-muted);
  --chat-input-disabled-surface: var(--app-panel-muted);
  --chat-input-chip-remove-hover: rgba(255, 255, 255, 0.08);
  --chat-input-shadow: 0 12px 32px rgba(28, 32, 60, 0.12);
  --chat-input-focus-shadow: 0 0 0 2px var(--app-accent-soft);
  --chat-input-busy-shadow: 0 0 0 1px rgba(91, 140, 255, 0.08), 0 18px 36px rgba(91, 140, 255, 0.08);
  --chat-input-waiting-shadow: 0 0 0 1px rgba(245, 158, 11, 0.12), 0 18px 36px rgba(245, 158, 11, 0.12);
  --chat-input-popover-shadow: 0 16px 36px rgba(0, 0, 0, 0.18);
  --chat-input-radius: var(--ui-radius-card);
  position: relative;
  box-sizing: border-box;
  @apply [background:var(--chat-input-surface)];
  backdrop-filter: none;
  border: 1px solid var(--chat-input-border);
  border-radius: var(--chat-input-radius);
  transition: border-color 0.2s, box-shadow 0.2s, background 0.2s;
  overflow: visible;
}

/* --- design v1.7 motion: while the agent works, a comet arc of the accent
   flows around the composer's border — the website demo's flowing effect
   (conic: 68% dark, then the accent rising into a bright head at 100%).
   The demo drives it by animating a registered custom property into
   `conic-gradient(from var(…))`, which repaints the whole border (and re-runs
   the backdrop blur) every frame; here the same arc lives on a static sheet
   rotated with `transform`, so the animation runs on the compositor and the
   ring's raster is painted once. The masked band sits on the border line
   (inset/padding 1px) and follows the card's rounded corners. */
.input-ring {
  position: absolute;
  inset: -1px;
  z-index: 0;
  border-radius: inherit;
  padding: 1px;
  overflow: hidden;
  -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
  mask-composite: exclude;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.24s ease;
}

.input-ring::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  /* A square wider than the composer's diagonal so rotation never exposes a corner. */
  width: 240%;
  aspect-ratio: 1 / 1;
  /* The demo's comet: 68% of the lap dark, the accent rising over the last
     third into a bright head at the leading edge; the tail trails
     counter-clockwise of the head because the sheet spins clockwise. */
  background: conic-gradient(
    from 0deg,
    transparent 0%,
    transparent 68%,
    var(--app-accent) 84%,
    var(--app-accent-strong) 100%
  );
  transform: translate(-50%, -50%) rotate(0deg);
}

.input-container.busy .input-ring {
  opacity: 1;
}

.input-container.busy .input-ring::before {
  animation: input-ring-spin 3.6s linear infinite;
}

/* Waiting for authorization keeps the flow but tints it amber (状态即颜色). */
.input-container.busy.waitingAuth .input-ring::before {
  background: conic-gradient(
    from 0deg,
    transparent 0%,
    transparent 68%,
    var(--app-warning-strong) 84%,
    var(--app-warning) 100%
  );
}

@keyframes input-ring-spin {
  from { transform: translate(-50%, -50%) rotate(0deg); }
  to { transform: translate(-50%, -50%) rotate(360deg); }
}

:global(:root[data-theme='light'] .chat-input .input-container) {
  --chat-input-border: var(--app-border);
  --chat-input-control-surface: rgba(15, 23, 42, 0.035);
  --chat-input-control-border: rgba(15, 23, 42, 0.11);
  --chat-input-hover-surface: rgba(15, 23, 42, 0.055);
  --chat-input-disabled-surface: rgba(15, 23, 42, 0.05);
  --chat-input-chip-remove-hover: rgba(15, 23, 42, 0.08);
  --chat-input-shadow: 0 18px 44px rgba(15, 23, 42, 0.1), inset 0 1px 0 rgba(255, 255, 255, 0.82);
  --chat-input-focus-shadow: 0 0 0 2px rgba(2, 132, 199, 0.14), 0 18px 44px rgba(15, 23, 42, 0.1);
  --chat-input-busy-shadow: 0 0 0 1px rgba(2, 132, 199, 0.13), 0 18px 36px rgba(2, 132, 199, 0.08);
  --chat-input-waiting-shadow: 0 0 0 1px rgba(245, 158, 11, 0.16), 0 18px 36px rgba(245, 158, 11, 0.1);
  --chat-input-popover-shadow: 0 18px 42px rgba(15, 23, 42, 0.14);
}

.input-container.focused {
  border-color: var(--app-accent);
}

.input-container.dragging {
  border-color: var(--app-accent);
  background: color-mix(in srgb, var(--app-accent) 8%, var(--chat-input-surface));
}

.input-container.busy {
  border-color: color-mix(in srgb, var(--app-accent-glow) 72%, transparent);
  box-shadow: none;
}

.input-container.waitingAuth {
  border-color: rgba(245, 158, 11, 0.42);
  background: color-mix(in srgb, rgb(245, 158, 11) 6%, var(--chat-input-surface));
}

.image-preview-bar {
  display: flex;
  gap: 8px;
  padding: 10px 12px 4px;
  flex-wrap: wrap;
}

.file-preview-bar {
  display: flex;
  gap: 8px;
  padding: 10px 12px 0;
  flex-wrap: wrap;
}

.file-preview-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 180px;
  max-width: 280px;
  padding: 10px 12px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--chat-input-control-border);
  @apply [background:var(--chat-input-control-surface)];
}

.file-preview-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-accent-soft)];
  flex-shrink: 0;
}

.file-preview-meta {
  min-width: 0;
  flex: 1;
}

.file-preview-name {
  @apply text-ui-caption text-foreground whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.file-preview-detail {
  margin-top: 2px;
  @apply text-ui-caption text-muted-foreground;
}

.image-preview-item {
  position: relative;
  display: inline-block;
}

.image-preview-button {
  display: block;
  padding: 0;
  cursor: zoom-in;
}

.image-thumb {
  display: block;
  width: 56px;
  height: 56px;
  object-fit: cover;
  @apply rounded-sm;
  border: 1px solid var(--chat-input-control-border);
}

.image-remove {
  position: absolute;
  top: -5px;
  right: -5px;
  width: 18px;
  @apply cursor-pointer;
  display: flex;
  opacity: 0;
  transition: opacity 0.15s;
}

.image-preview-item:hover .image-remove { opacity: 1; }
.file-preview-item:hover .file-remove { opacity: 1; }

.file-remove {
  position: absolute;
  top: -5px;
  right: -5px;
  width: 18px;
  @apply cursor-pointer;
  display: flex;
  opacity: 0;
  transition: opacity 0.15s;
}

/* Empty space beside the detached project row stays clickable in the chat. */
.chat-input:has(.project-tag-bar) { pointer-events: none; }
.chat-input:has(.project-tag-bar) :is(.project-tag-bar, .input-container, .upload-feedback) { pointer-events: auto; }
.project-tag-bar {
  display: flex;
  width: fit-content;
  max-width: 100%;
  box-sizing: border-box;
  gap: 5px;
  padding: 2px 4px 6px;
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  scrollbar-width: thin;
}

.textarea-shell {
  position: relative;
  z-index: 2;
  overflow: visible;
}

.mention-dropdown {
  position: fixed;
  z-index: 150;
  box-sizing: border-box;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px;
  @apply rounded-md;
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)];
  box-shadow: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mention-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  width: 100%;
  flex-shrink: 0;
  padding: 8px 10px;
  @apply cursor-pointer;
}

.mention-option-label {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  width: 100%;
  @apply text-ui-caption font-semibold text-(--app-text-strong);
}

.mention-option-name {
  min-width: 0;
  white-space: normal;
  word-break: break-word;
}

/* Tells a person from an Agent in an online group: the person's role, or "Agent". */
.mention-option-note {
  flex: 0 0 auto;
  padding: 0 5px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-muted-foreground text-ui-caption font-medium; corner-shape: round;
  line-height: 1.55;
  @apply whitespace-nowrap;
}

.mention-option-note.human {
  @apply [background:var(--app-accent-soft)] text-(--app-accent-strong);
}

.mention-option-token {
  width: 100%;
  @apply text-ui-caption text-muted-foreground;
  white-space: normal;
  word-break: break-word;
}

.project-tag-chip {
  display: inline-flex;
  align-items: center;
  flex: none;
  max-width: min(100%, 280px);
  box-sizing: border-box;
  padding-right: 2px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--ui-composer);
  box-shadow: inset 0 0 0 1px var(--ui-stroke);
}

.project-tag-chip button {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  corner-shape: round;
}
.project-tag-chip button:focus-visible { outline-offset: -2px; }
.project-tag-chip button:hover { background: var(--ui-field-hover); }
.project-tag-chip .project-tag-focus {
  width: auto;
  min-width: 0;
  flex: 1 1 auto;
  height: 28px;
  padding: 0 7px 0 10px;
  color: var(--ui-ink);
}

.project-tag-chip-label { @apply truncate text-ui-caption; }
.project-tag-focus svg, .project-tag-chip .project-tag-open:hover { color: var(--ui-accent-ink); }

.project-tag-chip .project-tag-chip-remove:hover {
  @apply text-(--app-danger);
}

.composer-quotes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  padding: 8px 8px 1px;
  max-height: 128px;
  overflow: auto;
  scrollbar-width: thin;
}
.composer-quotes > div, .composer-reply-preview {
  --reference-surface: color-mix(in srgb, var(--ui-composer) 93%, white);
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 9px;
  padding: 5px 6px 5px 11px;
  border-radius: 11px;
  background: var(--reference-surface);
  color: var(--app-text-soft);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--app-text) 6%, transparent);
  transition: background 150ms ease;
}
:root[data-theme=light] .composer-quotes > div, :root[data-theme=light] .composer-reply-preview {
  --reference-surface: color-mix(in srgb, var(--ui-composer) 28%, white);
}
.composer-quotes > div:hover, .composer-reply-preview:hover {
  background: color-mix(in srgb, var(--reference-surface) 96%, var(--app-text));
}
.document-tag-chip-prefix, .quote-tag-chip-prefix, .code-tag-chip-prefix {
  @apply inline-flex items-center gap-1.5 text-ui-caption font-medium shrink-0;
  color: var(--app-text-muted);
}
.document-tag-chip-prefix svg, .composer-quotes :deep(button svg) { width: 14px; height: 14px; }
.document-tag-chip-label, .code-tag-chip-label, .quote-tag-chip-label { @apply text-ui-caption flex-1 truncate; line-height: 19px; }
.code-tag-chip-label { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
.composer-quotes :deep(button), .composer-reply-preview :deep(button) {
  width: 23px;
  height: 23px;
  flex: none;
  padding: 0;
  border-radius: 7px;
  color: var(--app-text-muted);
}
.composer-quotes :deep(button:hover), .composer-reply-preview :deep(button:hover) {
  color: var(--app-text);
  background: var(--chat-input-chip-remove-hover);
}

.input-container textarea {
  display: block;
  width: 100%;
  resize: none;
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.input-container textarea::-webkit-scrollbar { width: 5px; }

.input-container textarea.busy {
  opacity: 0.8;
  cursor: progress;
}

.chat-input-context-menu {
  position: fixed;
  z-index: 5000;
  min-width: 120px;
  padding: 4px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)];
  box-shadow: none;
}

.chat-input-context-action {
  width: 100%;
  @apply cursor-pointer;
}

.chat-input-context-action:disabled {
  @apply cursor-not-allowed text-(--app-text-faint);
}

/* design v1.7: one left-flowing toolbar — high-frequency icons lead,
   state pills follow, the send key is pushed to the far edge. */
.input-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px 7px;
  border-top: 1px solid var(--app-border);
}

.action-btn.room-mention-btn:hover:not(:disabled),
.action-btn.room-mention-btn.active {
  @apply text-(--app-accent-strong);
}

.chat-input .action-btn.room-mention-btn { width:36px; height:36px; min-height:36px; padding:0; }
.chat-input .action-btn.room-mention-btn svg { width:20px; height:20px; stroke-width:1.8; }

.action-btn.room-mention-btn:disabled {
  @apply text-(--app-text-faint) cursor-not-allowed;
}

.plan-mode-btn.active {
  @apply text-(--app-warning);
}

.plan-mode-btn.active:hover {
  @apply text-(--app-warning-strong);
}

.auth-mode-btn.auto:hover {
  @apply text-(--app-success);
}

/* design v1.7: auth pill = breathing dot, auto green / strict amber. */
.auth-mode-btn .pill-dot {
  animation: runtime-pulse 2s ease-in-out infinite;
}

.auth-mode-btn.strict .pill-dot {
  @apply [background:var(--app-warning)];
}

.auth-mode-btn.strict:hover {
  @apply text-(--app-warning-strong);
}


.composer-skill-selector {
  position: relative;
  flex: 0 0 auto;
}

.skills-pill {
  width: auto;
  min-width: 62px;
}

.skills-pill-spark {
  @apply text-(--app-accent-strong) text-ui-caption;
}

.skills-pill.active {
  @apply text-(--app-accent-strong);
}

.composer-skill-dropdown {
  position: fixed;
  z-index: 100;
  width: 220px;
  max-height: min(320px, 42vh);
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-strong)];
}

.composer-skill-actions {
  display: flex;
  justify-content: flex-end;
  gap: 5px;
  padding: 2px 2px 6px;
  border-bottom: 1px solid var(--app-border);
}

.composer-skill-actions button,
.composer-skill-option {
  @apply cursor-pointer;
}

.composer-skill-actions button:disabled {
  opacity: 0.45;
  @apply cursor-not-allowed;
}

.composer-skill-option {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 6px;
}

.composer-skill-option:hover,
.composer-skill-option.selected {
  @apply text-(--app-text-strong);
}

.composer-skill-check {
  width: 15px;
  @apply text-ui-accent font-bold text-center;
}

.action-btn {
  display: flex;
  width: 30px;
  @apply cursor-pointer;
  transition: none;
  flex-shrink: 0;
}

.tooltip-container {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.tooltip-container .tooltip-text {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 8px);
  transform: translateX(-50%) translateY(4px);
  opacity: 0;
  pointer-events: none;
  @apply whitespace-nowrap;
  padding: 5px 9px;
  @apply rounded-sm text-ui-caption;
  line-height: 1.3;
  @apply text-(--app-text-soft) [background:var(--chat-input-floating-surface)];
  border: 1px solid var(--chat-input-control-border);
  transition: opacity 0.16s ease, transform 0.16s ease;
  z-index: 10;
}

.tooltip-container:hover .tooltip-text,
.tooltip-container:focus-within .tooltip-text {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

.tooltip-text::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: -5px;
  transform: translateX(-50%);
  border: 5px solid transparent;
  border-top-color: var(--chat-input-floating-surface);
}

.action-btn:hover { @apply text-foreground; }
.action-btn.workspace-btn.active { @apply text-ui-accent; }
.action-btn.upload-btn { @apply cursor-pointer; }

/* Labeled state pills (design v1.7): plan / auth / computer-use read their
   state without hover. */
.action-btn.state-pill {
  width: auto;
}

.action-btn.state-pill svg {
  width: 13px;
  height: 13px;
}

.pill-dot {
  width: 6px;
  height: 6px;
  @apply rounded-[50%] [background:var(--app-success)]; corner-shape: round;
  flex-shrink: 0;
}

.pill-dot.live {
  background: #ffffff;
  animation: runtime-pulse 1.2s ease-in-out infinite;
}

.plan-mode-btn.active {
  @apply text-(--app-accent-strong);
}
/* macOS permission gate: grayed out until Screen Recording + Accessibility are granted. */
.computer-use-btn.permission-locked { opacity: 0.38; @apply cursor-not-allowed; }
.computer-use-btn.permission-locked:hover { @apply text-muted-foreground; }
.action-btn.disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
  pointer-events: none;
}

.upload-feedback {
  margin-top: 8px;
  padding: 0 4px;
  @apply text-(--app-danger) text-ui-caption;
  line-height: 1.5;
}

.upload-feedback.room-inject-sent { @apply text-(--app-success); }

.action-btn.send-btn > svg {
  position: relative;
  z-index: 2;
}

/* Gradient sheet: 220% wide so the signature gradient can swing across the
   key. It is moved with `transform` (compositor-only) instead of animating
   `background-position`, which repainted the button every frame. */

/* Breathing halo: opacity/scale on a pre-rasterised ring instead of animating
   `box-shadow`, which re-blurs the shadow on the CPU every frame. */

/* Running: the icon becomes a stop square, the gradient flows and the glow
   breathes (design v1.7 — 状态即形状). */

/* Waiting for authorization tints the key amber and slows the breath. */

@keyframes send-gradient-swing {
  /* Sheet is 220% of the button; sliding by its extra width sweeps the gradient. */
  0% { transform: translateX(0); }
  50% { transform: translateX(-54.5%); }
  100% { transform: translateX(0); }
}

@keyframes send-glow-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@keyframes send-amber-glow-pulse {
  0%, 100% { opacity: 0.4; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  /* Reduced motion: freeze the comet into a static faint full ring so the
     busy state still reads without anything flowing. */
  .input-container.busy .input-ring::before {
    animation: none;
    background: conic-gradient(
      from 0deg,
      var(--app-accent),
      var(--app-accent-strong) 25%,
      var(--app-accent) 50%,
      var(--app-accent-strong) 75%,
      var(--app-accent)
    );
  }

  .input-container.busy.waitingAuth .input-ring::before {
    background: conic-gradient(
      from 0deg,
      var(--app-warning),
      var(--app-warning-strong) 25%,
      var(--app-warning) 50%,
      var(--app-warning-strong) 75%,
      var(--app-warning)
    );
  }
}

@keyframes runtime-pulse {
  0%, 100% { transform: scale(0.9); opacity: 0.72; }
  50% { transform: scale(1.2); opacity: 1; }
}


/* One quiet composer surface; the inner field never draws another ring. */
.chat-input .input-container { --chat-input-surface:color-mix(in srgb,var(--ui-composer) 94%,transparent); border:0; background:var(--chat-input-surface); -webkit-backdrop-filter:blur(10px) saturate(1.06); backdrop-filter:blur(10px) saturate(1.06); box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ui-check-border) 12%,transparent); border-radius: var(--ui-radius-card); }
.chat-input .input-container.focused, .chat-input .input-container:focus-within { border:0; box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ui-check-border) 12%,transparent); }
.chat-input .input-ring { display:none; }
.chat-input .input-container textarea { border:0; border-radius: 0; outline:none; box-shadow:none; background:transparent; padding:12px 14px; font-family:var(--font-ui); font-size:13px; line-height:20px; }
.chat-input .input-container textarea:focus-visible, .chat-input .input-container textarea:hover { background:transparent; outline:none; box-shadow:none; }
.chat-input .input-actions { border-top:0; background:transparent; padding:8px 10px; gap:8px; }
.chat-input .action-btn.send-btn { width:32px; height:32px; min-height:32px; padding:0; margin-left:auto; border:0; border-radius: var(--ui-radius-control); transform:none; }
.chat-input .action-btn.send-btn::before, .chat-input .action-btn.send-btn::after { display:none; }
.chat-input .action-btn.send-btn:disabled { color:var(--ui-muted); background:var(--ui-field); opacity:.6; cursor:not-allowed; }
.chat-input .action-btn.send-btn svg { width:18px; height:18px; }
.chat-input .action-btn.upload-btn {width:36px;height:36px;min-height:36px;padding:0;align-items:center;justify-content:center;border-radius: var(--ui-radius-sm);}


/* Compact -> focused -> multiline; dimensions ease without moving the dock. */
.composer-reply-preview { height: 44px; margin: 8px 8px 0; box-sizing: border-box; }
.composer-reply-preview > div {display:flex;flex:1;min-width:0;flex-direction:column;font-size:12px;}
.composer-reply-preview span {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--ui-muted);}
.chat-input .composer-stage {
  container: composer / inline-size;
  position: relative;
  width: min(100%, 560px);
  max-width: var(--composer-expanded-width, var(--chat-message-track-max, 1480px));
  transition: width 680ms cubic-bezier(.16, 1, .3, 1), border-color 200ms ease, background-color 200ms ease;
}
.chat-input.is-expanded .composer-stage { width: var(--composer-expanded-width, 100%); }
.chat-input .input-container { width: 100%; }
.chat-input .action-btn.send-btn {
  position:absolute; top:auto; bottom:6px; right:8px; z-index:3; margin-left:0;
  transform:none;
}
.chat-input:not(.is-expanded) .action-btn.send-btn { transform:translateY(0); }
.chat-input .action-btn.send-btn.stopping {
  background:var(--ui-primary); color:white; border:0;
}
.chat-input .action-btn.send-btn.stopping:hover { background:var(--ui-primary); color:white; }
.chat-input .action-btn.send-btn.stopping svg { width:18px; height:18px; }
.chat-input .input-container textarea {
  font-weight: 500;
  min-height: 20px;
  height: calc(var(--composer-textarea-height, 44px) - 24px);
  padding: 0;
  caret-color: var(--ui-primary);
  max-height: none;
  overflow-y: auto;
  overflow-x: hidden;
  transition: height 560ms cubic-bezier(.16, 1, .3, 1), padding-left 680ms cubic-bezier(.16, 1, .3, 1);
}
.chat-input .input-container textarea[wrap='off'] { white-space: pre; }
.chat-input .textarea-shell { padding: 12px 14px; overflow: hidden; border-radius: inherit; }
.chat-input .has-custom-caret textarea { caret-color: transparent; }
.chat-input .composer-caret-clip { position:absolute; inset:12px 14px; overflow:hidden; pointer-events:none; }
.chat-input .composer-caret { position:absolute; width:2px; height:18px; margin-left:-14px; margin-top:-12px; background:var(--ui-primary); border-radius:1px; animation:composer-caret-blink 1s step-end infinite; }
@keyframes composer-caret-blink { 0%, 100% { opacity:1; } 50% { opacity:0; } }
.chat-input .input-actions {
  box-sizing: border-box;
  height: 44px;
  padding: 4px 54px;
  transition: height 560ms cubic-bezier(.16, 1, .3, 1), padding-block 560ms cubic-bezier(.16, 1, .3, 1);
}
/* The composer can be narrow on a wide monitor when a preview is open. */
@container composer (max-width: 550px) {
  .chat-input .input-actions { gap: 3px; padding-inline: 45px; }
  .chat-input .state-pill { min-width: 30px; padding-inline: 6px; gap: 4px; }
}
@container composer (max-width: 455px) {
  .chat-input .composer-action-label { @apply sr-only; }
  .chat-input .state-pill svg { width: 16px; height: 16px; }
}
.chat-input .input-actions > :not(.composer-attachment):not(.send-btn) {
  transition: opacity 240ms ease;
}
.chat-input:not(.is-expanded) .input-actions {
  height: 0;
  padding-block: 0;
}
.chat-input:not(.is-expanded) .input-actions > :not(.composer-attachment):not(.send-btn) {
  visibility: hidden;
  opacity: 0;
  pointer-events: none;
}
.chat-input .composer-attachment {
  position: absolute;
  top: auto;
  bottom: 4px;
  left: 8px;
  z-index: 3;
  transform: none;
  transition: transform 560ms cubic-bezier(.16, 1, .3, 1);
}
.chat-input:not(.is-expanded) .composer-attachment { transform: translateY(0); }
.chat-input:not(.is-expanded) .textarea-shell { padding-inline: 50px; }
.chat-input:not(.is-expanded) .composer-caret-clip { right:50px; }
.chat-input .action-btn.send-btn.steer-btn { right:46px; }
.chat-input.has-steer .action-btn.send-btn.stopping { background:var(--ui-field); color:var(--ui-ink); }
.chat-input.has-steer .input-actions { padding-right:86px; }
.chat-input.has-steer:not(.is-expanded) .textarea-shell { padding-right:88px; }
.chat-input.has-steer:not(.is-expanded) .composer-caret-clip { right:88px; }
.chat-input .textarea-shell { transition: padding-inline 680ms cubic-bezier(.16, 1, .3, 1); }

.chat-input .composer-measure {
  font-weight: 500;
  position: fixed;
  top: 0;
  left: -10000px;
  visibility: hidden;
  pointer-events: none;
  min-height: 44px;
  height: auto;
  padding: 12px 14px;
  border: 0;
  box-sizing: border-box;
  font-family: var(--font-ui);
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}
.chat-input .action-btn.send-btn {
  transition: transform 560ms cubic-bezier(.16, 1, .3, 1), background-color 420ms cubic-bezier(.16, 1, .3, 1), color 200ms ease, opacity 200ms ease;
}
@media (prefers-reduced-motion: reduce) {
  .chat-input .composer-stage,
  .chat-input .composer-stop,
  .chat-input .input-container,
  .chat-input .input-container textarea,
  .chat-input .action-btn.send-btn,
  .chat-input .textarea-shell,
  .chat-input .composer-attachment,
  .chat-input .input-actions,
  .chat-input .input-actions > :not(.composer-attachment):not(.send-btn) { transition: none; }
  .chat-input .composer-caret { animation:none; }
}
</style>
