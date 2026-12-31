<script setup lang="ts">
import { skillLabel } from '../../../../shared/skill-types'
import { LIGHT_APP_ACTION, actionReferences } from '../../lightapps/action-ref'
import LightAppPicker from '../../lightapps/LightAppPicker.vue'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { usePageInteraction } from '../../ui/page-interaction'
import {
  ArrowUp, ArrowUpRight, AtSign, Bot, Check, ChevronDown, Clock3, FileText, Folder, LoaderCircle,
  Monitor, MonitorCheck, Package, Plus, Quote, ShieldCheck, Sparkles, Square, X, Zap
} from '@lucide/vue'
import Popover from '../../ui/popover/Popover.vue'
import TeamPicker from './TeamPicker.vue'
import TeamExecutorTag from '../../workspace/tabs/TeamExecutorTag.vue'
import { executorName } from '../../../../shared/team.js'
import type { TeamTurn } from '../../../../shared/subagents.js'
import PopoverContent from '../../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../../ui/popover/PopoverTrigger.vue'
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
import ProviderModelDropdown from './ProviderModelDropdown.vue'
import SteeringQueue from './SteeringQueue.vue'
import { acknowledgeSteering, beginSteering, dismissSteering, steeringItems, type SteeringEntry } from '../panel/steering-queue'
import { removeSelectionQuote, SELECTION_QUOTE_TAG_PATTERN } from '../panel/selection-quote-state'
import { removeWebQuote, WEB_QUOTE_TAG_PATTERN } from '../panel/web-quote-state'
import { PLUGIN_TASK_TAG_PATTERN, removePluginTask } from '../panel/plugin-task-state'
import type { AIExecutionAuthMode, AuthRequestPayload, GroupMentionHint, PendingAttachment, ReasoningChoice } from '../panel/types'
import type { RoomLocalWorker } from '../../../../shared/local-agent-types'
import type { GalleryImage } from '../types'
import { boundedAttachments } from '../panel/attachment-utils'
import { createComposerAttachments, type AttachmentPolicy } from '../panel/attachment-state'

type ComposerModelPicker = Pick<InstanceType<typeof ProviderModelDropdown>['$props'],
  'providers' | 'activeProviderId' | 'selectedModel' | 'title' | 'disabled' | 'showTuning' |
  'reasoningStrength' | 'reasoningEffortOptions' | 'persistentReasoning' | 'temperature' | 'providerDefaultTemperature'
>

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

interface PluginTaskChip {
  id: string
  label: string
  raw: string
}

interface MentionQueryState {
  start: number
  end: number
  query: string
  anchor: DOMRect
}

const props = withDefaults(defineProps<{
  /** Embedded editors own their draft syntax, actions and focus. Text-only by default. */
  embedded?: boolean
  attachments?: boolean
  attachmentPolicy?: AttachmentPolicy
  /** Temporarily park a draft's attachments while the same editor handles a text-only action. */
  suspendAttachments?: boolean
  placeholder?: string
  inputLabel?: string
  sendLabel?: string
  maxlength?: number
  disabled?: boolean
  sendDisabled?: boolean
  hasContent?: boolean
  forceExpanded?: boolean
  mentionControls?: string
  mentionExpanded?: boolean
  mentionActiveId?: string
  replyPreview?: {author: string; text: string} | null
  modelValue: string
  isLoading?: boolean
  isSending?: boolean
  pendingAuthCount?: number
  authReviewStatus?: AuthRequestPayload['reviewStatus']
  pendingImages?: Array<{ base64: string; mimeType: string }>
  pendingFiles?: PendingAttachment[]
  isUploadingFiles?: boolean
  uploadFeedback?: string
  workspaceVisible?: boolean
  sideChat?: boolean
  modelPicker?: ComposerModelPicker
  /** Embedded editors opt into the shared approval menu by supplying an execution mode. */
  authMode?: AIExecutionAuthMode
  allowFullAccess?: boolean
  authDisabled?: boolean
  teamEnabled?: boolean
  teamTurn?: TeamTurn
  authModeHints?: Partial<Record<AIExecutionAuthMode, string>>
  computerUseEnabled?: boolean
  computerUsePendingGrant?: boolean
  computerUseRunning?: boolean
  computerUseInBackground?: boolean
  /** null until the first macOS permission query lands; false gates the toggle. */
  computerUsePermissionGranted?: boolean | null
  availableSkills?: Array<Pick<SkillInfo, 'id' | 'name' | 'mcp'>>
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
}>(), {
  pendingImages: () => [],
  pendingFiles: () => []
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'editorKeydown', event: KeyboardEvent): void
  (e: 'editorClick', event: MouseEvent): void
  (e: 'cancelReply'): void
  (e: 'send'): void
  (e: 'stop'): void
  (e: 'addAttachments', files: File[]): void
  (e: 'removeImage', index: number): void
  (e: 'removeFile', id: string): void
  (e: 'toggleWorkspace'): void
  (e: 'openProject', projectId: string): void
  (e: 'selectProviderModel', selection: { providerId: string; model: string }): void
  (e: 'update:reasoning-strength', value: ReasoningChoice): void
  (e: 'update:temperature', value: number | null): void
  (e: 'update:picker-open', value: boolean): void
  (e: 'update:auth-mode', value: AIExecutionAuthMode): void
  (e: 'update:team-turn', value: TeamTurn | undefined): void
  (e: 'toggleComputerUse'): void
  (e: 'toggleSkillPicker'): void
  (e: 'selectAllSkills'): void
  (e: 'clearSkills'): void
  (e: 'toggleSkill', skillId: string): void
}>()

const { t } = useI18n()
const acceptsAttachments = computed(() => !props.suspendAttachments && (!props.embedded || props.attachments || !!props.attachmentPolicy))
// Conversation and side-chat drafts are stored by their parents. Short-lived
// inputs use the same attachment pipeline with a draft scoped to this editor.
const localAttachments = props.attachmentPolicy
  ? createComposerAttachments(props.attachmentPolicy, t, computed({
      get: () => props.modelValue, set: value => emit('update:modelValue', value)
    }))
  : null
const attachmentsView = localAttachments ? reactive(localAttachments) : props
function addAttachments (files: File[]) {
  if (localAttachments) return localAttachments.addAttachments(files)
  emit('addAttachments', files)
}
function removeAttachmentImage (index: number) {
  if (localAttachments) localAttachments.removeImage(index)
  else emit('removeImage', index)
}
function removeAttachmentFile (id: string) {
  if (localAttachments) localAttachments.removeFile(id)
  else emit('removeFile', id)
}
function getAttachments () {
  return localAttachments?.getAttachments() || {
    images: props.pendingImages, files: boundedAttachments(props.pendingFiles), originals: []
  }
}
function clearAttachments () {
  closePendingImagePreview()
  localAttachments?.clearAttachments()
}

// Only the chat conversation owns [[project:…]], quotes and plugin task references.
// Other surfaces may contain the very same strings as literal text.
const taggedDraft = computed(() => props.embedded ? '' : props.modelValue)

const DOCUMENT_TAG_PATTERN = /\[\[doc(?:file)?:([A-Za-z0-9_-]+)(?:\|([^\]]*))?\]\]/g
const PROJECT_TAG_PATTERN = /\[\[project:([^\]|]+)(?:\|([^\]]*))?\]\]/g
const CODE_TAG_PATTERN = /\[\[code:([^\]#|]+)#L(\d+)(?:-L?(\d+))?(?:\|([^\]]*))?\]\]/g

const hasSkills = computed(() => !props.onlineGroupMode && Boolean(props.availableSkills?.length))
const skillCount = computed(() => props.activeSkillIds?.size ?? 0)
const skillButtonLabel = computed(() => skillCount.value
  ? t('chatUi.selectedSkills', { count: skillCount.value })
  : t('chatUi.skillsLabel'))

function setSkillPickerOpen(open: boolean) {
  if (open !== Boolean(props.showSkillPicker)) emit('toggleSkillPicker')
}

const inputFocused = ref(false)
const pageInteractive = usePageInteraction()
const isGroupChat = computed(() => Boolean(props.isGroupConversation || props.onlineGroupMode))
const showAuthPicker = computed(() => !isGroupChat.value && (!props.embedded || props.authMode !== undefined))
const showModelPicker = computed(() => !isGroupChat.value && !!props.modelPicker)
const authPickerOpen = ref(false)
const teamPickerOpen = ref(false)
const teamPicker = ref<InstanceType<typeof TeamPicker>>()
const missingWorker = computed(() => !teamPicker.value?.loading && !!teamPicker.value?.missing.length)
watch(() => props.conversationId, () => { teamPickerOpen.value = false })
const modelPickerOpen = ref(false)
const lightAppPickerOpen = ref(false)
const pickerOpen = computed(() => modelPickerOpen.value || authPickerOpen.value || teamPickerOpen.value || lightAppPickerOpen.value)
watch(pickerOpen, value => emit('update:picker-open', value), { flush: 'sync' })
watch([showAuthPicker, () => props.authDisabled], () => { authPickerOpen.value = false })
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
const inputContainerRef = ref<HTMLElement | null>(null)
const displayedFiles = computed(() => boundedAttachments(attachmentsView.pendingFiles))
const excerptHint = computed(() => t(props.attachmentPolicy === 'canvas' || props.attachmentPolicy === 'quick'
  ? 'chatUi.quickAskAttachmentExcerpt' : 'chatUi.attachmentExcerptHint'))
const composerMeasureRef = ref<HTMLElement | null>(null)
const expandedComposerWidth = ref(0)
const composerTextareaHeight = ref(44)
const hasMultilineDraft = ref(false)
let composerResizeObserver: ResizeObserver | null = null
let composerMeasureFrame = 0
let lastComposerWidth = -1
const composerExpanded = computed(() => props.forceExpanded || props.computerUseEnabled || composerFocused.value || inputFocused.value || emojiPickerOpen.value || pickerOpen.value
  || !!teamPicker.value?.turn.executors.length
  || (hasSkills.value && props.showSkillPicker) || hasMultilineDraft.value
  || Boolean(props.replyPreview) || attachmentsView.pendingFiles.length > 0 || attachmentsView.pendingImages.length > 0 || dragActive.value)
watch(() => props.isLoading, loading => {
  if (loading) {
    setSkillPickerOpen(false)
    authPickerOpen.value = false
    teamPickerOpen.value = false
    lightAppPickerOpen.value = false
    textareaRef.value?.blur()
    composerFocused.value = false
    inputFocused.value = false
  }
})

const composerState = computed(() => composerExpanded.value ? hasMultilineDraft.value ? 'multiline' : 'focused' : 'compact')

function handleComposerFocusIn(event: FocusEvent) {
  if (!(event.target as HTMLElement | null)?.closest('.composer-stop, .project-tag-bar, .steering-queue')) composerFocused.value = true
}

function handleComposerFocusOut(event: FocusEvent) {
  if (!composerRootRef.value?.contains(event.relatedTarget as Node | null)
    || (event.relatedTarget as HTMLElement | null)?.closest('.composer-stop, .project-tag-bar, .steering-queue')) composerFocused.value = false
}

function handleToolbarPointerDown(event: PointerEvent) {
  // The popovers live outside the composer. Put focus back before dismissal
  // so the tools don't become inert between pointerdown and click.
  if ((props.forceExpanded || props.showSkillPicker || emojiPickerOpen.value || pickerOpen.value) && !(event.target as Element).closest('[aria-expanded="true"]')) {
    handleFocusComposerRequest()
  }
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
  const inlineSend = root.classList.contains('no-tools')
  mirror.style.width = `${Math.max(1, width - 2 - (inlineSend ? 36 : 0))}px`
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
const pendingImageLightboxRef = ref<InstanceType<typeof ImageLightbox> | null>(null)
const pendingImageLightboxActive = ref(false)
const pendingImageGallery = computed<GalleryImage[]>(() =>
  attachmentsView.pendingImages.map((image, index) => ({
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
const steeringSessionId = computed(() => props.isGroupConversation ? props.activeGroupSessionId : props.activeStreamSessionId)
const queuedClarifications = computed(() => props.embedded ? [] : steeringItems(props.conversationId, steeringSessionId.value))
const isInjecting = computed(() => queuedClarifications.value.some(entry => entry.status === 'submitting'))
const canSteer = computed(() => Boolean(props.isLoading && props.activeStreamSessionId &&
  !props.isGroupConversation && !props.onlineGroupMode && window.electronAPI?.steerChatStream))
const canInject = computed(() => canSteer.value || Boolean(props.isGroupConversation && props.selectedGroupId && props.activeGroupSessionId && props.isLoading))
watch([() => props.conversationId, () => props.selectedGroupId, isGroupChat], () => {
  emojiPickerOpen.value = false
  lightAppPickerOpen.value = false
  authPickerOpen.value = false
  setSkillPickerOpen(false)
})
const messagePlaceholder = computed(() => {
  if (props.placeholder !== undefined) return props.placeholder
  if (canSteer.value) return t('chatUi.steerPlaceholder')
  if (canInject.value) return t('chatUi.groupInjectPlaceholder')
  if (props.onlineGroupMode) return t('onlineGroups.messagePlaceholder')
  if (props.isGroupConversation) return t('chatUi.roomMessagePlaceholder')
  return t('chatUi.messagePlaceholder')
})
const canCompose = computed(() => !props.disabled && pageInteractive.value && (!props.isLoading || canInject.value) && !attachmentsView.isUploadingFiles && !props.isSending)
const inputContextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  copied: false
})
let inputContextMenuResetTimer: number | null = null
const waitingForAuth = computed(() => (props.pendingAuthCount ?? 0) > 0 && props.authReviewStatus !== 'reviewing')
const authModes = {
  strict: { icon: ShieldCheck, label: 'chatUi.authModeStrict', hint: 'chatUi.strictAuthTooltip' },
  review: { icon: Bot, label: 'chatUi.authModeReview', hint: 'chatUi.reviewAuthTooltip' },
  full: { icon: Zap, label: 'chatUi.authModeFull', hint: 'chatUi.fullAuthTooltip' },
  auto: { icon: Zap, label: 'chatUi.authModeAuto', hint: 'chatUi.autoAuthTooltip' }
} as const
const availableAuthModes = computed<AIExecutionAuthMode[]>(() =>
  props.allowFullAccess ? ['strict', 'review', 'full'] : ['strict', 'review', 'auto'])
const confirmingFull = ref(false)
const fullWarning = ref<HTMLElement>()
watch([authPickerOpen, () => props.allowFullAccess, () => props.authMode], () => { confirmingFull.value = false }, { flush: 'sync' })
const authMode = computed(() => props.authMode ?? 'strict')
const currentAuthMode = computed(() => authModes[authMode.value] ?? authModes.strict)
const authButtonLabel = computed(() => [
  t('chatUi.authModeTitle'), t(currentAuthMode.value.label),
  props.authReviewStatus === 'reviewing' ? t('chatUi.authReviewing')
    : waitingForAuth.value ? t('chatUi.waitingAuthCount', { count: props.pendingAuthCount }) : ''
].filter(Boolean).join(' · '))

function focusCurrentAuthMode(event: Event) {
  const selected = (event.target as HTMLElement).querySelector<HTMLElement>('[aria-pressed=true]')
  if (!selected) return
  event.preventDefault()
  selected.focus()
}

function selectAuthMode(mode: AIExecutionAuthMode, confirmed = false) {
  if (!pageInteractive.value || props.authDisabled || !authPickerOpen.value || !availableAuthModes.value.includes(mode)) return
  if (mode === 'full' && mode !== props.authMode && !(confirmed && confirmingFull.value)) {
    confirmingFull.value = true
    nextTick(() => fullWarning.value?.focus())
    return
  }
  authPickerOpen.value = false
  if (mode !== props.authMode) emit('update:auth-mode', mode)
  nextTick(handleFocusComposerRequest)
}

const needsComputerPermission = computed(() => !props.computerUseEnabled &&
  (props.computerUsePermissionGranted === false || props.computerUsePermissionGranted === null))
const computerUseStatus = computed(() => {
  if (props.computerUseEnabled) return t(props.isLoading && !props.computerUseRunning
    ? 'computerPermissions.next' : 'computerPermissions.on')
  if (props.computerUsePendingGrant) return t('computerPermissions.inactive')
  if (props.computerUsePermissionGranted === undefined) return ''
  if (props.computerUsePermissionGranted === null) return t('computerPermissions.check')
  return t(props.computerUsePermissionGranted ? 'computerPermissions.allowed' : 'computerPermissions.needed')
})
const computerUseHint = computed(() => t(needsComputerPermission.value ? 'chatUi.requestComputerPermission'
  : props.computerUseEnabled ? 'chatUi.disableComputerUse' : 'chatUi.enableComputerUse'))
const LARGE_PASTE_TEXT_ATTACHMENT_THRESHOLD = 2000
const INPUT_CONTEXT_MENU_WIDTH = 128
const INPUT_CONTEXT_MENU_HEIGHT = 112
const projectTags = computed<ProjectTagChip[]>(() => {
  const seenIds = new Set<string>()
  const tags: ProjectTagChip[] = []
  for (const match of taggedDraft.value.matchAll(PROJECT_TAG_PATTERN)) {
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

  for (const match of taggedDraft.value.matchAll(DOCUMENT_TAG_PATTERN)) {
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

  for (const match of taggedDraft.value.matchAll(CODE_TAG_PATTERN)) {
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

  for (const match of taggedDraft.value.matchAll(SELECTION_QUOTE_TAG_PATTERN)) {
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

  for (const match of taggedDraft.value.matchAll(WEB_QUOTE_TAG_PATTERN)) {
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
const pluginTags = computed<PluginTaskChip[]>(() => {
  const seenIds = new Set<string>()
  const tags: PluginTaskChip[] = []

  for (const match of taggedDraft.value.matchAll(PLUGIN_TASK_TAG_PATTERN)) {
    const pluginId = match[1]
    if (!pluginId || seenIds.has(pluginId)) continue
    seenIds.add(pluginId)
    tags.push({
      id: pluginId,
      label: match[2]?.trim() || t('chatUi.pluginTaskFallback'),
      raw: match[0]
    })
  }

  return tags
})
const toolTags = computed(() => [...pluginTags.value, ...actionReferences(taggedDraft.value, t).tags])
function appendComparisonBrief () {
  const brief = t('team.comparisonBrief')
  if (!plainDraftText.value.includes(brief)) {
    emit('update:modelValue', buildTaggedDraftValue([plainDraftText.value, brief].filter(Boolean).join('\n\n')))
  }
  void nextTick(handleFocusComposerRequest)
}
function insertAction (text: string) {
  if (!text.startsWith('[[action:')) return insertTextIntoInput(text)
  if (!toolTags.value.some(t => t.raw === text)) {
    emit('update:modelValue', [text, props.modelValue].filter(Boolean).join('\n'))
  }
  void nextTick(handleFocusComposerRequest)
}
// A prefilled project is context. Its separator must not hide the placeholder
// or enable sending an otherwise empty message.
const draftWithoutProjects = computed(() => {
  if (props.embedded) return props.modelValue
  const text = props.modelValue.replace(PROJECT_TAG_PATTERN, '')
  return props.modelValue.startsWith('[[project:') ? text.replace(/^[ \t]+/, '') : text
})
const plainDraftText = computed(() => {
  if (props.embedded) return props.modelValue
  return draftWithoutProjects.value
    .replace(DOCUMENT_TAG_PATTERN, '')
    .replace(CODE_TAG_PATTERN, '')
    .replace(SELECTION_QUOTE_TAG_PATTERN, '')
    .replace(WEB_QUOTE_TAG_PATTERN, '')
    .replace(PLUGIN_TASK_TAG_PATTERN, '')
    .replace(LIGHT_APP_ACTION, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^\n+/, '')
})
const hasDraftContent = computed(() => {
  return props.hasContent || draftWithoutProjects.value.trim().length > 0 || attachmentsView.pendingImages.length > 0 || attachmentsView.pendingFiles.length > 0
})
const showMessageHint = computed(() => !isGroupChat.value && !props.isLoading &&
  (!props.embedded || messagePlaceholder.value.length <= 18) &&
  !plainDraftText.value && canCompose.value)
watch(plainDraftText, () => nextTick(scheduleComposerMeasure), { flush: 'post' })
let lastPluginTagIds = new Set<string>()
let lastPluginTagOwner = props.conversationId ?? null
// Keep the pending plugin-task store in step with the draft when the tag is
// deleted by editing the textarea directly. Switching conversations resets the
// baseline instead of pruning, because other drafts keep their own tags.
watch(() => props.modelValue, () => {
  const owner = props.conversationId ?? null
  const currentIds = new Set(pluginTags.value.map(tag => tag.id))
  if (owner !== lastPluginTagOwner) {
    lastPluginTagOwner = owner
    lastPluginTagIds = currentIds
    return
  }
  for (const id of lastPluginTagIds) {
    if (!currentIds.has(id)) removePluginTask(id)
  }
  lastPluginTagIds = currentIds
}, { immediate: true })
const canSubmit = computed(() => !props.sendDisabled && canCompose.value && !isInjecting.value && (canInject.value
  ? Boolean(plainDraftText.value.trim())
  : hasDraftContent.value))
defineExpose({
  insertMention, focus: handleFocusComposerRequest, textarea: textareaRef, expanded: composerExpanded,
  canSubmit, getAttachments, clearAttachments
})
const showSteerButton = computed(() => canSteer.value && Boolean(plainDraftText.value.trim()))
const primaryActionLabel = computed(() => props.isLoading
  ? t('chatUi.stopGenerating')
  : props.isSending ? t('chatUi.sending')
  : attachmentsView.isUploadingFiles ? t('chatUi.processingFiles') : props.sendLabel || t('chatUi.send'))

function restoreSteering (entry: SteeringEntry) {
  if (entry.status !== 'failed') return
  const text = plainDraftText.value
  if (text.trim() !== entry.content) {
    emit('update:modelValue', buildTaggedDraftValue([text, entry.content].filter(Boolean).join('\n')))
  }
  dismissSteering(entry)
  void nextTick(handleFocusComposerRequest)
}

async function submitInjection (): Promise<void> {
  if (isInjecting.value) return
  const conversationId = props.conversationId
  const groupId = props.selectedGroupId
  const sessionId = steeringSessionId.value
  const draft = props.modelValue
  const content = plainDraftText.value.trim()
  if (!sessionId || !content || !window.electronAPI) return

  // Register before IPC. Delivery on the event stream may precede its reply.
  const retry = queuedClarifications.value.find(item => item.status === 'failed' && item.content === content)
  if (retry) dismissSteering(retry)
  const entry = beginSteering(conversationId, sessionId, content)
  let accepted = false
  try {
    accepted = canSteer.value
      ? Boolean((await window.electronAPI.steerChatStream(sessionId, content))?.queued)
      : Boolean(groupId && (await window.electronAPI.injectGroupClarification(sessionId, groupId, content))?.injected)
  } catch {
    // Keep the original draft and a recoverable row on transport failure.
  }
  acknowledgeSteering(entry, accepted)
  const current = steeringSessionId.value
  if (accepted && props.conversationId === conversationId && props.selectedGroupId === groupId
    && (!current || current === sessionId) && props.modelValue === draft) {
    emit('update:modelValue', buildTaggedDraftValue(''))
  }
}

function submitComposer () {
  if (!canSubmit.value || caretComposing.value) return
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

watch([canCompose, () => props.groupMentionHints], scheduleMentionRefresh)
watch(() => activeMention.value?.query, () => { activeMentionIndex.value = 0 })

function buildDraftValue (tags: DocumentTagChip[], text: string): string {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = tags.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const toolSegment = toolTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
  if (tagSegment && text) return `${tagSegment}\n${text}`
  return tagSegment || text
}

function buildTaggedDraftValue (text: string): string {
  if (props.embedded) return text
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = documentTags.value.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const toolSegment = toolTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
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
  const toolSegment = toolTags.value.map(t => t.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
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
  const toolSegment = toolTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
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
  const toolSegment = toolTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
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
  const toolSegment = toolTags.value.map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
  const text = plainDraftText.value
  if (tagSegment && text) { emit('update:modelValue', `${tagSegment}\n${text}`); return }
  emit('update:modelValue', tagSegment || text)
  removeWebQuote(id)
}

function removeToolTag (id: string) {
  const projectSegment = projectTags.value.map(tag => tag.raw).join(' ')
  const docSegment = documentTags.value.map(tag => tag.raw).join(' ')
  const codeSegment = codeTags.value.map(tag => tag.raw).join(' ')
  const quoteSegment = quoteTags.value.map(tag => tag.raw).join(' ')
  const webSegment = webQuoteTags.value.map(tag => tag.raw).join(' ')
  const toolSegment = toolTags.value.filter(tag => tag.id !== id).map(tag => tag.raw).join(' ')
  const tagSegment = [projectSegment, docSegment, codeSegment, quoteSegment, webSegment, toolSegment].filter(Boolean).join(' ')
  const text = plainDraftText.value
  if (tagSegment && text) { emit('update:modelValue', `${tagSegment}\n${text}`); return }
  emit('update:modelValue', tagSegment || text)
  if (!id.startsWith('action:')) removePluginTask(id)
}

function handleKeydown (e: KeyboardEvent) {
  if (e.isComposing || caretComposing.value || e.keyCode === 229) return
  if (e.key === 'Escape' && inputContextMenu.visible) {
    e.preventDefault()
    e.stopPropagation()
    hideInputContextMenu()
    return
  }
  if (props.embedded) emit('editorKeydown', e)
  if (e.defaultPrevented || !canCompose.value) return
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
    if (toolTags.value.length > 0) {
      e.preventDefault()
      removeToolTag(toolTags.value[toolTags.value.length - 1].id)
      return
    }
    if (projectTags.value.length > 0) {
      e.preventDefault()
      removeProjectTag(projectTags.value[projectTags.value.length - 1].projectId)
      return
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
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
  if (!acceptsAttachments.value || !canCompose.value || props.isLoading) return
  const input = e.target as HTMLInputElement
  if (!input.files || input.files.length === 0) return

  addAttachments(Array.from(input.files))
  input.value = ''
}

function handlePaste (e: ClipboardEvent) {
  if (!acceptsAttachments.value || !canCompose.value || props.isLoading) return

  const files = collectTransferFiles(e.clipboardData)
  if (files.length > 0) {
    e.preventDefault()
    addAttachments(files)
    return
  }

  const pastedText = e.clipboardData?.getData('text/plain') ?? ''
  if (pastedText.length < LARGE_PASTE_TEXT_ATTACHMENT_THRESHOLD) return

  e.preventDefault()
  addAttachments([createPastedTextAttachment(pastedText)])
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

  if (acceptsAttachments.value && !canInject.value && text.length >= LARGE_PASTE_TEXT_ATTACHMENT_THRESHOLD) {
    addAttachments([createPastedTextAttachment(text)])
    return
  }

  const textarea = textareaRef.value
  if (!textarea) return
  textarea.focus({ preventScroll: true })
  const start = textarea.selectionStart ?? textarea.value.length
  const end = textarea.selectionEnd ?? start
  const room = props.maxlength == null ? text.length : Math.max(0, props.maxlength - textarea.value.length + end - start)
  const insertion = text.slice(0, room)
  if (!insertion) return
  const nextText = `${textarea.value.slice(0, start)}${insertion}${textarea.value.slice(end)}`
  const nextCaret = start + insertion.length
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
  if (!acceptsAttachments.value) return
  if (!canCompose.value || props.isLoading || !hasTransferFiles(e.dataTransfer)) return

  e.preventDefault()
  dragDepth.value += 1
  dragActive.value = true
}

function handleDragOver (e: DragEvent) {
  if (!acceptsAttachments.value) return
  if (!hasTransferFiles(e.dataTransfer)) return

  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = props.isLoading || !canCompose.value ? 'none' : 'copy'
  }

  if (!props.isLoading && canCompose.value) {
    dragActive.value = true
  }
}

function handleDragLeave (e: DragEvent) {
  if (!acceptsAttachments.value) return
  if (!hasTransferFiles(e.dataTransfer)) return

  e.preventDefault()
  dragDepth.value = Math.max(0, dragDepth.value - 1)
  if (dragDepth.value === 0) {
    dragActive.value = false
  }
}

function handleDrop (e: DragEvent) {
  if (!acceptsAttachments.value) return
  if (props.embedded && hasTransferFiles(e.dataTransfer)) e.stopPropagation()
  const files = collectTransferFiles(e.dataTransfer)
  e.preventDefault()

  dragDepth.value = 0
  dragActive.value = false

  if (!canCompose.value || props.isLoading || files.length === 0) return
  addAttachments(files)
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
  if (!pageInteractive.value) return
  textareaRef.value?.focus({ preventScroll: true })
}

watch(pageInteractive, interactive => {
  if (interactive) return
  authPickerOpen.value = false
  emojiPickerOpen.value = false
  setSkillPickerOpen(false)
  hideInputContextMenu()
  closePendingImagePreview()
  textareaRef.value?.blur()
  handleTextareaBlur()
  composerFocused.value = false
})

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
  if (props.sideChat) handleFocusComposerRequest()
  else if (!props.embedded) window.addEventListener(FOCUS_COMPOSER_EVENT, handleFocusComposerRequest)
})

onUnmounted(() => {
  localAttachments?.clearAttachments(false)
  document.removeEventListener('click', hideInputContextMenu)
  window.removeEventListener('blur', hideInputContextMenu)
  window.removeEventListener('resize', scheduleMentionRefresh)
  window.removeEventListener('resize', scheduleComposerMeasure)
  composerResizeObserver?.disconnect()
  if (composerMeasureFrame) window.cancelAnimationFrame(composerMeasureFrame)
  if (mentionRefreshFrame) window.cancelAnimationFrame(mentionRefreshFrame)
  window.removeEventListener(FOCUS_COMPOSER_EVENT, handleFocusComposerRequest)
  hideInputContextMenu()
})
</script>

<template>
  <div ref="composerRootRef" class="chat-input"
    :class="{ 'is-embedded': embedded, 'no-leading': !acceptsAttachments, 'has-trailing': !!$slots.trailing,
      'no-tools': embedded && !$slots['execution-controls'] && !showModelPicker && !showAuthPicker,
      'has-model-picker': showModelPicker, 'is-expanded': composerExpanded, 'is-multiline': hasMultilineDraft, 'has-steer': showSteerButton }"
    :data-composer-state="composerState"
    :style="{ '--composer-expanded-width': expandedComposerWidth ? `${expandedComposerWidth}px` : undefined, '--composer-textarea-height': `${composerTextareaHeight}px` }"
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
        <UiButton v-if="!sideChat && !isGroupConversation && !onlineGroupMode" variant="ghost" size="icon-xs"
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
      ref="inputContainerRef"
      class="input-container"
      :class="{ dragging: dragActive }"
      @click.self="handleFocusComposerRequest"
      @dragenter="handleDragEnter"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
    >
      <SteeringQueue
        v-if="queuedClarifications.length"
        :key="conversationId || steeringSessionId"
        :items="queuedClarifications"
        @restore="restoreSteering"
      />
      <slot name="context" :expanded="composerExpanded" />
      <div v-if="teamPicker?.turn.executors.length" class="composer-invites" @pointerdown.capture="handleToolbarPointerDown">
        <span v-for="item in teamPicker.turn.executors" :key="item.kind" class="inline-flex items-center">
          <UiButton variant="ghost" type="button" size="xs" class="px-0.5" :title="teamPicker.label"
            @mousedown.prevent @click="teamPickerOpen = true">
            <TeamExecutorTag :kind="item.kind" />
          </UiButton>
          <UiButton variant="ghost" type="button" size="icon-xs" class="size-5"
            :title="t('team.removeWorker', { name: executorName(item.kind) })"
            :aria-label="t('team.removeWorker', { name: executorName(item.kind) })"
            @mousedown.prevent @click="teamPicker?.toggle(item.kind, false)">
            <X aria-hidden="true" />
          </UiButton>
        </span>
        <UiButton variant="ghost" type="button" size="xs" class="invite-mode gap-1 px-1 text-xs text-ui-muted"
          :title="teamPicker.label" :disabled="!missingWorker && authDisabled"
          @mousedown.prevent @click="missingWorker ? teamPickerOpen = true : authPickerOpen = true">
          <template v-if="missingWorker">{{ t('team.notInstalled') }}</template>
          <template v-else><component :is="currentAuthMode.icon" class="size-3" />{{ t(currentAuthMode.label) }}</template>
          <ChevronDown class="size-3" />
        </UiButton>
      </div>
      <div v-if="acceptsAttachments && (attachmentsView.pendingFiles.length || attachmentsView.pendingImages.length)" class="attachment-strip">
        <div v-if="attachmentsView.pendingFiles.length > 0" class="file-preview-bar">
          <div v-for="file in displayedFiles" :key="file.id" class="file-preview-item">
            <div class="file-preview-icon"><UiIcon name="paperclip" /></div>
            <div class="file-preview-meta">
              <div class="file-preview-name" :title="file.name">{{ file.name }}</div>
              <div class="file-preview-detail">
                {{ file.fileType.toUpperCase() }} · {{ file.fileSizeLabel }}
                <span v-if="file.temporaryId" :title="$t('chatUi.attachmentTemporaryHint')"> · {{ $t('chatUi.attachmentTemporary') }}</span>
                <span v-else-if="file.mode === 'reference'" :title="$t('chatUi.attachmentReferenceHint')"> · {{ $t('chatUi.attachmentReference') }}</span>
                <span v-else-if="file.mode === 'excerpt'" :title="excerptHint"> · {{ $t('chatUi.attachmentExcerpt') }}</span>
              </div>
            </div>
            <UiButton variant="ghost" size="icon-sm" class="file-remove" type="button" :disabled="disabled"
              :aria-label="t('chatUi.removeAttachment', { name: file.name })" @click="removeAttachmentFile(file.id)"><X aria-hidden="true" /></UiButton>
          </div>
        </div>
        <div v-if="attachmentsView.pendingImages.length > 0" class="image-preview-bar">
          <div v-for="(img, idx) in attachmentsView.pendingImages" :key="idx" class="image-preview-item">
            <UiButton variant="ghost" size="row"
              class="image-preview-button"
              type="button"
              :title="$t('chatUi.imagePreview')"
              :aria-label="$t('chatUi.imagePreview')"
              @click="openPendingImagePreview(idx)"
            >
              <img :src="img.base64" class="image-thumb" alt="" />
            </UiButton>
            <UiButton variant="ghost" size="icon-sm" class="image-remove" type="button" :disabled="disabled"
              :aria-label="t('chatUi.removeAttachment', { name: t('chatUi.imagePreview') + ' ' + (idx + 1) })"
              @click.stop="removeAttachmentImage(idx)"><X aria-hidden="true" /></UiButton>
          </div>
        </div>
      </div>
      <div v-if="documentTags.length || codeTags.length || quoteTags.length || webQuoteTags.length || toolTags.length" class="composer-quotes">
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
        <div v-for="tag in toolTags" :key="'toolTags-' + tag.id" class="quote-tag-chip plugin-tag-chip">
          <span class="quote-tag-chip-prefix"><UiIcon v-if="tag.id.startsWith('action:')" name="puzzle" /><Package v-else class="size-3.5" aria-hidden="true" /></span>
          <span class="quote-tag-chip-label" :title="tag.label">{{ tag.label }}</span>
          <UiButton variant="ghost" size="icon-xs" class="quote-tag-chip-remove" @click="removeToolTag(tag.id)" :aria-label="t(tag.id.startsWith('action:') ? 'common.remove' : 'chatUi.removePluginTask')" :title="t(tag.id.startsWith('action:') ? 'common.remove' : 'chatUi.removePluginTask')"><X /></UiButton>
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
          :aria-label="inputLabel || messagePlaceholder"
          :disabled="disabled"
          :maxlength="maxlength"
          :aria-description="showMessageHint ? t('chatUi.messageShortcuts') : undefined"
          :aria-busy="props.isLoading ? 'true' : 'false'"
          :aria-expanded="mentionControls ? mentionExpanded : undefined"
          :aria-autocomplete="props.isGroupConversation || mentionControls ? 'list' : undefined"
          :aria-controls="showMentionDropdown ? mentionListId : mentionControls"
          :aria-activedescendant="showMentionDropdown ? `${mentionListId}-${activeMentionIndex}` : mentionActiveId"
          @input="handleTextInput"
          @compositionstart="caretComposing = true"
          @compositionend="caretComposing = false; handleTextInput($event)"
          @keydown="handleKeydown"
          @keyup="handleTextareaKeyup"
          @click="scheduleMentionRefresh(); emit('editorClick', $event)"
          @scroll="scheduleMentionRefresh"
          @paste="handlePaste"
          @contextmenu.prevent.stop="openInputContextMenu"
          @focus="handleTextareaFocus"
          @blur="handleTextareaBlur"
          :wrap="composerState === 'compact' ? 'off' : 'soft'"
          rows="1"
        /></UiTextarea>
        <span v-if="showMessageHint" class="message-hint" aria-hidden="true">{{ t('chatUi.messageShortcuts') }}</span>
        <div class="composer-caret-clip" aria-hidden="true"><span v-if="composerCaret" :key="composerCaret.revision" class="composer-caret" :style="{ left: `${composerCaret.x}px`, top: `${composerCaret.y}px` }" /></div>
      </div>
      <UiPageTeleport>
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
      </UiPageTeleport>
      <div class="input-actions" @pointerdown.capture="handleToolbarPointerDown" @click.self="handleFocusComposerRequest">
        <div v-if="acceptsAttachments" class="composer-attachment">
          <UiButton variant="ghost" size="icon" class="action-btn upload-btn" type="button"
            :disabled="!canCompose || props.isLoading"
            :aria-label="t(attachmentsView.isUploadingFiles ? 'chatUi.processingFiles' : 'chatUi.addAttachment')"
            :title="t('chatUi.addAttachment')" @click="openAttachmentPicker">
            <LoaderCircle v-if="attachmentsView.isUploadingFiles" class="animate-spin" aria-hidden="true" />
            <Plus v-else aria-hidden="true" />
          </UiButton>
          <UiInput as-child><input type="file" multiple hidden :disabled="!canCompose || props.isLoading" @change="handleAttachmentSelection" /></UiInput>
        </div>

        <div class="composer-tools" :inert="!composerExpanded" @click.self="handleFocusComposerRequest">
          <EmojiPicker v-if="isGroupChat" v-model:open="emojiPickerOpen" :disabled="!canCompose || caretComposing" :side-offset="composerTextareaHeight + 10"
            @capture-selection="captureEmojiSelection" @choose="insertEmoji"
            @restore-focus="nextTick(() => textareaRef?.focus({ preventScroll: true }))" />

          <span v-if="!embedded && !props.onlineGroupMode" class="tool-separator" aria-hidden="true"></span>
          <Popover v-if="hasSkills" :open="props.showSkillPicker" @update:open="setSkillPickerOpen">
            <PopoverTrigger as-child>
              <UiButton variant="ghost" size="sm" class="action-btn state-pill skills-pill" type="button"
                :class="{ active: skillCount > 0 }" :aria-label="skillButtonLabel" :title="skillButtonLabel">
                <Sparkles aria-hidden="true" />
                <span class="composer-action-label">{{ t('chatUi.skillsLabel') }}</span>
                <span v-if="skillCount" class="skill-count" aria-hidden="true">{{ skillCount }}</span>
              </UiButton>
            </PopoverTrigger>
            <PopoverContent side="top" :side-offset="composerTextareaHeight + 12" :collision-padding="12" update-position-strategy="always"
              class="composer-skill-dropdown z-[6000] flex w-[248px] max-h-[min(340px,var(--reka-popover-content-available-height))] flex-col p-1.5"
              :aria-label="t('chatUi.skillsLabel')" @close-auto-focus.prevent @escape-key-down="nextTick(handleFocusComposerRequest)">
              <div class="composer-skill-actions">
                <strong>{{ t('chatUi.skillsLabel') }}</strong>
                <UiButton variant="ghost" size="xs" type="button" :disabled="skillCount === props.availableSkills?.length"
                  @click="emit('selectAllSkills')">{{ t('common.selectAll') }}</UiButton>
                <UiButton variant="ghost" size="xs" type="button" :disabled="!skillCount"
                  @click="emit('clearSkills')">{{ t('common.clear') }}</UiButton>
              </div>
              <div class="composer-skill-list">
                <UiButton v-for="skill in props.availableSkills" :key="skill.id" variant="ghost" size="row"
                  type="button" class="composer-skill-option" :aria-pressed="!!props.activeSkillIds?.has(skill.id)"
                  @click="emit('toggleSkill', skill.id)">
                  <span :title="skill.mcp?.dynamic ? t('settings.skills.dynamicHint') : skill.mcp?.uri">
                    {{ skillLabel(skill) }}<template v-if="skill.mcp?.dynamic"> · {{ t('settings.skills.dynamic') }}</template>
                  </span>
                  <Check v-if="props.activeSkillIds?.has(skill.id)" aria-hidden="true" />
                </UiButton>
              </div>
            </PopoverContent>
          </Popover>

          <slot name="execution-controls">
            <LightAppPicker v-if="!embedded && !isGroupChat && canCompose && !isLoading" :key="conversationId ?? 'new'" surface="chat"
              @update:open="lightAppPickerOpen = $event" @insert="insertAction" />
            <UiButton v-if="!embedded && !props.onlineGroupMode && !props.computerUseInBackground" variant="ghost" size="sm" class="action-btn state-pill computer-use-btn"
              type="button" :class="{ 'needs-access': needsComputerPermission }"
              :aria-pressed="needsComputerPermission ? undefined : !!props.computerUseEnabled"
              :aria-haspopup="needsComputerPermission ? 'dialog' : undefined"
              :aria-label="[t('chatUi.computerUseAction'), computerUseStatus].filter(Boolean).join(' · ')"
              :aria-description="computerUseHint" :title="computerUseHint"
              @mousedown.prevent @click="emit('toggleComputerUse')">
              <MonitorCheck v-if="props.computerUseEnabled" aria-hidden="true" />
              <Monitor v-else aria-hidden="true" />
              <span class="composer-action-label">{{ t('chatUi.computerUseAction') }}</span>
              <span v-if="computerUseStatus" class="computer-use-status">{{ computerUseStatus }}</span>
            </UiButton>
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
              <AtSign aria-hidden="true" />
            </UiButton>
          </template>
          <TeamPicker v-if="teamEnabled && !isGroupChat && !embedded && !sideChat && pageInteractive && !isLoading" ref="teamPicker"
            :key="conversationId ?? 'new'" v-model:open="teamPickerOpen" :turn="teamTurn" :auth-mode="authMode"
            @update:turn="emit('update:team-turn', $event)" @compare="appendComparisonBrief" @close="handleFocusComposerRequest" />
          <Popover v-if="showAuthPicker && pageInteractive" v-model:open="authPickerOpen">
            <PopoverTrigger as-child>
              <UiButton variant="ghost" size="sm" class="action-btn state-pill auth-mode-btn" type="button" :disabled="authDisabled"
                :aria-label="authButtonLabel" :aria-description="authModeHints?.[authMode] || t(currentAuthMode.hint)" :title="authButtonLabel">
                <Clock3 v-if="waitingForAuth" class="auth-pending" aria-hidden="true" />
                <component v-else :is="currentAuthMode.icon" aria-hidden="true" />
                <span class="auth-mode-label">{{ t(currentAuthMode.label) }}</span>
                <ChevronDown class="auth-mode-chevron" aria-hidden="true" />
              </UiButton>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" :side-offset="6" :collision-padding="12"
              update-position-strategy="always" :aria-label="t('chatUi.authModeTitle')"
              class="composer-auth-dropdown data-[state=closed]:pointer-events-none z-[6000] w-[320px] max-h-(--reka-popover-content-available-height) overflow-y-auto p-1.5"
              @open-auto-focus="focusCurrentAuthMode" @close-auto-focus.prevent @escape-key-down="nextTick(handleFocusComposerRequest)">
              <div v-if="confirmingFull" ref="fullWarning" class="auth-full-warning" role="alert" tabindex="-1">
                <strong>{{ t('chatUi.fullAccessTitle') }}</strong>
                <p class="auth-mode-hint">{{ t('chatUi.fullAccessWarning') }}</p>
                <div class="mt-3 flex justify-end gap-2">
                  <UiButton variant="ghost" size="sm" type="button" @click="authPickerOpen = false; nextTick(handleFocusComposerRequest)">{{ t('common.cancel') }}</UiButton>
                  <UiButton variant="destructive" size="sm" type="button" class="enable-full" @click="selectAuthMode('full', true)">{{ t('chatUi.enableFullAccess') }}</UiButton>
                </div>
              </div>
              <template v-else>
                <strong class="auth-mode-title">{{ t('chatUi.authModeTitle') }}</strong>
                <UiButton v-for="mode in availableAuthModes" :key="mode" variant="ghost" size="row" type="button"
                  class="auth-mode-option" :data-mode="mode" :aria-pressed="authMode === mode"
                  @click="selectAuthMode(mode)">
                  <component :is="authModes[mode].icon" aria-hidden="true" />
                  <span>
                    <strong>{{ t(authModes[mode].label) }}</strong>
                    <span v-if="mode === 'review' && allowFullAccess" class="auth-recommended">{{ t('chatUi.authRecommended') }}</span>
                    <span class="auth-mode-hint">{{ authModeHints?.[mode] || t(authModes[mode].hint) }}</span>
                  </span>
                  <Check v-if="authMode === mode" aria-hidden="true" />
                </UiButton>
                <slot name="approval-options" />
              </template>
            </PopoverContent>
          </Popover>
          <div v-if="showModelPicker && modelPicker && pageInteractive" class="composer-model">
            <ProviderModelDropdown :key="conversationId ?? ''" composer v-bind="modelPicker"
              @update:open="modelPickerOpen = $event"
              @select="emit('selectProviderModel', $event)"
              @update:reasoning-strength="emit('update:reasoning-strength', $event)"
              @update:temperature="emit('update:temperature', $event)" />
          </div>
        </div>
        <div v-if="$slots.trailing" class="composer-trailing"><slot name="trailing" :anchor="inputContainerRef" /></div>
        <UiButton v-if="showSteerButton" variant="default" size="icon"
          class="action-btn send-btn steer-btn" type="button"
          :disabled="!canSubmit || caretComposing"
          :title="$t('chatUi.steerSend')" :aria-label="$t('chatUi.steerSend')"
          @mousedown.prevent @click="submitComposer"
        >
          <ArrowUp aria-hidden="true" />
        </UiButton>
        <UiButton variant="default" size="icon"
          class="action-btn send-btn"
          :class="{ stopping: props.isLoading, 'composer-stop': props.isLoading }"
          type="button"
          @mousedown.prevent
          @click="handlePrimaryAction"
          :disabled="props.isSending || (!props.isLoading && (!canSubmit || caretComposing))"
          :title="primaryActionLabel"
          :aria-label="primaryActionLabel"
        >
          <Square v-if="props.isLoading" fill="currentColor" aria-hidden="true" />
          <ArrowUp v-else aria-hidden="true" />
        </UiButton>
      </div>
    </div>
    </div>
    <UiPageTeleport>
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
    </UiPageTeleport>
    <div v-if="attachmentsView.uploadFeedback || props.uploadFeedback" class="upload-feedback" role="status">{{ attachmentsView.uploadFeedback || props.uploadFeedback }}</div>
    <UiPageTeleport>
      <ImageLightbox
        v-if="pendingImageLightboxActive"
        ref="pendingImageLightboxRef" class="attachment-lightbox"
        :images="pendingImageGallery"
        @close="closePendingImagePreview"
      />
    </UiPageTeleport>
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

.chat-input.is-embedded { padding: 0; min-width: 0; }
.chat-input.no-leading { --composer-leading-width: 10px; }

.chat-input > * {
  position: relative;
  z-index: 1;
  max-width: var(--chat-message-track-max, 1480px);
  margin-left: auto;
  margin-right: auto;
}

.input-container {
  --chat-input-surface: color-mix(in srgb, var(--ui-composer) 94%, transparent);
  --chat-input-control-surface: color-mix(in srgb, var(--ui-ink) 4%, transparent);
  --chat-input-control-border: color-mix(in srgb, var(--ui-check-border) 24%, transparent);
  --chat-input-chip-remove-hover: color-mix(in srgb, var(--ui-ink) 8%, transparent);
  --composer-edge: var(--ui-composer-edge, color-mix(in srgb, var(--ui-check-border) 14%, transparent));
  position: relative;
  box-sizing: border-box;
  width: 100%;
  background: var(--chat-input-surface);
  backdrop-filter: blur(10px) saturate(1.06);
  box-shadow: inset 0 0 0 1px var(--composer-edge), var(--ui-composer-shadow, 0 0 transparent);
  border-radius: var(--ui-radius-card);
  transition: box-shadow 180ms ease, background-color 180ms ease;
}

.input-container:focus-within {
  --composer-edge: color-mix(in srgb, var(--ui-focus) 28%, transparent);
}

.input-container.dragging {
  --composer-edge: var(--ui-focus);
  background: color-mix(in srgb, var(--ui-primary) 8%, var(--chat-input-surface));
}

.composer-invites {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 6px;
  padding: 8px 12px 0;
  color: var(--ui-muted);
}

.attachment-strip {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 10px 12px 2px;
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  scrollbar-width: thin;
  scroll-padding-inline: 12px;
}
.image-preview-bar, .file-preview-bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex: none;
}

.file-preview-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: min(180px, 75cqi);
  max-width: min(280px, 85cqi);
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
  @apply text-ui-caption text-muted-foreground truncate;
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

.attachment-strip :is(.image-remove, .file-remove) {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 19px;
  height: 19px;
  padding: 0;
  border-radius: 50%;
  background: var(--ui-composer);
  box-shadow: 0 0 0 1px var(--chat-input-control-border);
  color: var(--ui-muted);
  opacity: 0;
  transition: opacity 0.15s;
}
.attachment-strip :is(.image-remove, .file-remove) svg { width: 12px; height: 12px; }
.attachment-strip :is(.image-preview-item, .file-preview-item):is(:hover, :focus-within) :is(.image-remove, .file-remove) { opacity: 1; }
.attachment-strip :is(.image-remove, .file-remove):hover { background: var(--ui-field-hover); color: var(--ui-ink); }
@media (hover: none) {
  .attachment-strip :is(.image-remove, .file-remove) { opacity: 1; }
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

.chat-input-context-menu {
  position: fixed;
  z-index: 6500;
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

.upload-feedback {
  max-height: 72px;
  overflow-y: auto;
  overflow-wrap: anywhere;
  margin-top: 8px;
  padding: 0 4px;
  @apply text-(--app-danger) text-ui-caption;
  line-height: 1.5;
}


.composer-reply-preview { height: 44px; margin: 8px 8px 0; box-sizing: border-box; }
.composer-reply-preview > div {display:flex;flex:1;min-width:0;flex-direction:column;font-size:12px;}
.composer-reply-preview span {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--ui-muted);}

/* Keep the measured text and the editable text on the same type scale. */
.chat-input .input-container textarea,
.chat-input .composer-measure {
  box-sizing: border-box;
  font: 500 13px/20px var(--font-ui);
  border: 0;
}

.chat-input .composer-measure {
  position: fixed;
  top: 0;
  left: -10000px;
  visibility: hidden;
  pointer-events: none;
  min-height: 44px;
  padding: 12px 14px;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}

.composer-stage {
  container: composer / inline-size;
  --composer-motion: 420ms cubic-bezier(.22, 1, .36, 1);
  --action-end: 48px;
  width: min(100%, 560px);
  max-width: min(100%, var(--composer-expanded-width, 100%));
  transition: width var(--composer-motion);
}

.is-expanded .composer-stage { width: var(--composer-expanded-width, 100%); }
.has-steer .composer-stage { --action-end: 86px; }
.has-trailing .composer-stage { --action-end: 84px; }
.composer-trailing { position: absolute; right: 46px; bottom: 6px; display: flex; align-items: center; height: 32px; }
.image-lightbox.attachment-lightbox { z-index: 6600; }

.textarea-shell {
  position: relative;
  overflow: hidden;
  padding: 12px 14px;
  transition: padding-inline var(--composer-motion);
}

.chat-input:not(.is-expanded) .textarea-shell {
  padding-inline: calc(var(--composer-leading-width, 46px) + 4px) calc(var(--action-end) + 2px);
}

.chat-input .input-container textarea {
  display: block;
  width: 100%;
  min-height: 20px;
  height: calc(var(--composer-textarea-height, 44px) - 24px);
  padding: 0;
  resize: none;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  outline: none;
  caret-color: var(--ui-primary);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
  transition: height 260ms cubic-bezier(.22, 1, .36, 1);
}

.input-container textarea[wrap='off'] { white-space: pre; }
.input-container textarea.busy { cursor: progress; }
.input-container textarea::placeholder { font-weight: 400; }
.input-container textarea:focus::placeholder { text-indent: 3px; }
.chat-input .input-container .has-custom-caret textarea { caret-color: transparent; }

.composer-caret-clip { position: absolute; inset: 12px 14px; overflow: hidden; pointer-events: none; }
.composer-caret {
  position: absolute;
  width: 2px;
  height: 18px;
  margin-left: -14px;
  margin-top: -12px;
  background: var(--ui-primary);
  border-radius: 1px;
  animation: composer-caret-blink 1s step-end infinite;
}
@keyframes composer-caret-blink { 0%, 100% { opacity: 1; } 50% { opacity: 0; } }

.message-hint {
  position: absolute;
  top: 12px;
  right: 16px;
  opacity: 0;
  pointer-events: none;
  user-select: none;
  font-size: 12px;
  line-height: 20px;
  color: var(--ui-muted);
  transition: opacity 80ms ease;
}

@container composer (min-width: 480px) {
  .is-expanded .message-hint {
    opacity: 1;
    transition: opacity 160ms ease 100ms;
  }
}

/* The two fixed actions stay anchored throughout expansion. Only the middle
   tools fade in, once the editor has moved clear of the bottom row. */
.input-actions {
  display: flex;
  align-items: flex-end;
  height: 0;
  padding-inline: var(--composer-leading-width, 46px) var(--action-end);
  transition: height var(--composer-motion);
}

.is-expanded .input-actions { height: 44px; }
/* Text-only prompts keep the send action beside the last line. */
.no-tools.is-expanded .input-actions { height: 0; }
.no-tools.is-expanded .textarea-shell { padding-right: calc(var(--action-end) + 2px); }
.no-tools .message-hint { display: none; }

.composer-attachment {
  position: absolute;
  left: 8px;
  bottom: 4px;
  display: flex;
}

.composer-tools {
  container: composer-tools / inline-size;
  display: flex;
  align-items: center;
  gap: clamp(2px, .8cqi, 6px);
  width: 100%;
  height: 44px;
  opacity: 0;
  transform: translateY(5px);
  visibility: hidden;
  transition: opacity 80ms ease, transform 110ms ease, visibility 0s 110ms;
}

.is-expanded .composer-tools {
  opacity: 1;
  transform: translateY(0);
  visibility: visible;
  transition: opacity 170ms ease 70ms, transform 240ms ease-out 65ms, visibility 0s 60ms;
}

.tool-separator {
  flex: none;
  width: 1px;
  height: 16px;
  margin-inline: 3px;
  background: var(--chat-input-control-border);
}

.input-actions .action-btn:not(.send-btn),
.composer-tools :deep(.emoji-trigger) {
  border-radius: var(--ui-radius-sm);
  color: var(--ui-muted);
}

.input-actions .action-btn:not(.send-btn):hover,
.composer-tools :deep(.emoji-trigger:hover) {
  background-color: var(--ui-field-hover);
  color: var(--ui-ink);
}

.input-actions .action-btn svg,
.composer-tools :deep(.emoji-trigger svg) {
  width: 18px;
  height: 18px;
  stroke-width: 1.8;
}

.input-actions .composer-attachment .upload-btn {
  border: 4px solid transparent;
  border-radius: 50%;
  corner-shape: round;
  background-clip: padding-box;
  background-color: color-mix(in srgb, var(--ui-muted) 10%, transparent);
}
.input-actions .composer-attachment .upload-btn:hover {
  background-color: var(--app-accent-wash);
  color: var(--ui-accent-ink);
}
.input-actions .upload-btn svg { stroke-width: 2.3; }

.input-actions .state-pill {
  padding-inline: 9px;
  gap: 6px;
}

.input-actions .state-pill svg { width: 16px; height: 16px; }
.computer-use-status {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
}
.input-actions .computer-use-btn.needs-access {
  color: var(--app-warning);
  background-color: var(--app-warning-soft);
}
.input-actions .computer-use-btn.needs-access:hover {
  color: var(--app-warning);
  background-color: color-mix(in srgb, var(--app-warning) 21%, transparent);
}
.computer-use-btn:not(.needs-access, [aria-pressed=true]) .computer-use-status {
  color: var(--ui-online-badge-text);
}
.auth-mode-btn { margin-left: auto; min-width: 0; flex-shrink: 1; }
.has-model-picker .auth-mode-btn { margin-left: 0; flex: none; }
.composer-model {
  display: flex;
  justify-content: flex-end;
  flex: 1 1 0;
  min-width: 0;
  margin-left: auto;
}
.auth-mode-label { overflow: hidden; text-overflow: ellipsis; }
.input-actions .state-pill .auth-mode-chevron { width: 13px; height: 13px; }
.auth-mode-btn[data-state=open] .auth-mode-chevron { transform: rotate(180deg); }
.auth-pending { color: var(--app-warning); }

.auth-full-warning { padding: 10px; outline: none; }
.auth-recommended { margin-left: 8px; color: var(--ui-accent-ink); font-size: 12px; }
.auth-mode-title {
  display: block;
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ui-muted);
}
.auth-mode-option {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) 16px;
  align-items: start;
  width: 100%;
  padding: 9px 10px;
  line-height: 20px;
  color: var(--ui-ink);
  outline-offset: -2px;
}
.auth-mode-option svg { margin-top: 2px; }
.auth-mode-option strong { font-weight: 600; }
.auth-mode-option[aria-pressed=true] {
  color: var(--ui-accent-ink);
  background-color: var(--app-accent-soft);
}
.auth-mode-hint {
  display: block;
  margin-top: 2px;
  color: var(--ui-muted);
  font-size: 12px;
  line-height: 18px;
}

.input-actions .action-btn:is(.active, [aria-pressed=true], [data-state=open]),
.composer-tools :deep(.emoji-trigger[data-state=open]),
.composer-skill-list .composer-skill-option[aria-pressed=true] {
  color: var(--ui-accent-ink);
  background: var(--app-accent-soft);
}
.input-actions .action-btn:is(.active, [aria-pressed=true], [data-state=open]):hover {
  color: var(--ui-accent-ink);
  background: var(--app-accent-wash);
}

.skill-count {
  padding-inline: 4px;
  min-width: 16px;
  background: var(--ui-primary);
  color: var(--app-on-accent);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 16px;
  border-radius: var(--ui-radius-xs);
}

/* Keep the selected model readable before shortening the standalone tool row. */
@container composer-tools (max-width: 600px) {
  .has-model-picker .composer-action-label { display: none; }
  .has-model-picker .input-actions .state-pill { padding-inline: 6px; gap: 4px; }
}
@container composer-tools (max-width: 440px) {
  .has-model-picker .tool-separator,
  .has-model-picker .computer-use-btn:not(.needs-access, [aria-pressed=true]) .computer-use-status { display: none; }
}
@container composer-tools (max-width: 360px) {
  .has-model-picker .auth-mode-label, .has-model-picker .skill-count { display: none; }
}
@container composer-tools (max-width: 285px) {
  .has-model-picker .input-actions .state-pill { padding-inline: 4px; gap: 3px; }
  .has-model-picker .auth-mode-chevron { display: none; }
}
@container composer-tools (max-width: 260px) {
  .has-model-picker:not(.is-embedded) .composer-tools :deep(.lightapp-picker-trigger) { display: none; }
}
@container composer-tools (max-width: 225px) {
  .has-model-picker .computer-use-btn.needs-access svg,
  .has-model-picker .computer-use-btn:not(.needs-access) .computer-use-status { display: none; }
  .has-model-picker .computer-use-status { max-width: 44px; overflow: hidden; text-overflow: ellipsis; }
}

/* Base breakpoints on space left after reserving attachment and send/stop. */
@container composer-tools (max-width: 460px) {
  .input-actions .state-pill { padding-inline: 6px; gap: 4px; }
}

@container composer-tools (max-width: 395px) {
  .composer-action-label { display: none; }
  .input-actions .state-pill { padding-inline: 8px; }
  .input-actions .state-pill svg { width: 17px; height: 17px; }
}

@container composer-tools (max-width: 280px) {
  .tool-separator, .skill-count { display: none; }
  .input-actions .state-pill { padding-inline: 7px; }
}

@container composer-tools (max-width: 225px) {
  .auth-mode-label { display: none; }
  .input-actions .state-pill { padding-inline: 5px; }
}

.input-actions .send-btn {
  position: absolute;
  right: 8px;
  bottom: 6px;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  corner-shape: round;
  transition: background-color 220ms ease, color 180ms ease;
}

.input-actions .send-btn svg { width: 19px; height: 19px; stroke-width: 2.2; }
.input-actions .send-btn.stopping svg { width: 16px; height: 16px; }
.input-actions .send-btn.steer-btn { right: 46px; }
.input-actions .send-btn:disabled {
  /* A disabled send action must not pass clicks through to the canvas below. */
  pointer-events: auto;
  cursor: not-allowed;
  opacity: 1;
  color: color-mix(in srgb, var(--ui-muted) 68%, var(--ui-composer));
  background: color-mix(in srgb, var(--ui-muted) 10%, transparent);
}
.has-steer .input-actions .send-btn.stopping { background: var(--ui-field-hover); color: var(--ui-ink); }

.composer-skill-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 0 6px 8px;
  border-bottom: 1px solid var(--ui-stroke);
}
.composer-skill-actions strong { margin-right: auto; font-weight: 600; }
.composer-skill-list { overflow-y: auto; overscroll-behavior: contain; padding-top: 4px; scrollbar-width: thin; }
.composer-skill-option {
  width: 100%;
  justify-content: space-between;
  padding: 7px 10px;
  overflow-wrap: anywhere;
}
.composer-skill-option:focus-visible { outline-offset: -2px; }

@media (prefers-reduced-motion: reduce) {
  .chat-input .composer-stage,
  .chat-input .input-container,
  .chat-input .input-container textarea,
  .chat-input .textarea-shell,
  .chat-input .message-hint,
  .chat-input .input-actions,
  .chat-input .composer-tools,
  .chat-input .action-btn.send-btn { transition: none; }
  .chat-input .composer-caret { animation: none; }
}
</style>
