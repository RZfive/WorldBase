<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  CanvasKind,
  CanvasNode,
  CanvasProject,
} from '../document'
import {
  MAX_AGENT_EXPLICIT_REFERENCES,
  MAX_AGENT_USER_PROMPT_CHARS,
  buildAgentContext,
  sanitizeCanvasText,
  searchCanvasNodes,
} from '../agent'
import type { AgentContextNode, AgentNodeMatch } from '../agent'
import { DEFAULT_CANVAS_AGENT_PERMISSION } from '../contracts/creative-canvas-agent'
import type { CanvasAgentPermission, CanvasAgentRequest } from '../contracts/creative-canvas-agent'
import { useCanvasHost } from '../host-ui'
import type { StudioLanguageModelOption, StudioModelOption } from './image-studio-utils'
import { ChevronDown, MessageSquare } from '@lucide/vue'
import type { CanvasWorkflowRun } from '../workflow'

const props = withDefaults(defineProps<{
  project: CanvasProject | null
  selectedId: string | null
  selectedIds?: string[]
  languageModels?: StudioLanguageModelOption[]
  imageModels?: StudioModelOption[]
  videoModels?: StudioModelOption[]
  audioModels?: StudioModelOption[]
  dialogMode?: 'main' | 'node'
  languageModel?: string
  workflow?: CanvasWorkflowRun
  guided?: boolean
  imageReferences?: Array<{ id: string; title: string; src: string }>
  imageEditModels?: StudioModelOption[]
  loadVisionImages?: (projectId: string, nodeIds: string[]) => Promise<Array<{ nodeId: string; dataUrl: string }>>
}>(), {
  languageModels: () => [],
  imageModels: () => [],
  videoModels: () => [],
  audioModels: () => [],
  dialogMode: 'main',
  languageModel: '',
})

const emit = defineEmits<{
  (e: 'select', id: string): void
  (e: 'add-image-reference', id: string): void
  (e: 'language-model', value: string): void
  (e: 'run-agent', request: CanvasAgentRequest): void
  (e: 'agent-permission', mode: CanvasAgentPermission): void
  (e: 'stop-workflow'): void
  (e: 'approve-workflow'): void
  (e: 'skip-workflow'): void
}>()

const MAX_CONTEXT_CHARS = 24_000
const MAX_VISION_IMAGES = 4
const MAX_MENTION_REFERENCES = 5

const KIND_COPY = {
  zh: {
    note: '便签',
    image: '图片',
    video: '视频',
    audio: '音频',
    director: '导演构图',
    sequence: '分镜序列',
  },
  en: {
    note: 'Note',
    image: 'Image',
    video: 'Video',
    audio: 'Audio',
    director: 'Director shot',
    sequence: 'Storyboard',
  },
} as const

const COPY = {
  zh: {
    agent: '创作 Agent',
    placeholder: '输入创作或调研指令…',
    selected: '当前选区',
    linked: '关联',
    linkedNode: '关联节点',
    neighbor: '直接相邻',
    other: '节点',
    mentionTitle: '引用画布节点',
    mentionEmpty: '没有匹配的节点',
    removeReference: '移除关联',
    focusReference: '定位此关联节点',
    send: '发送给 Agent',
    noSelection: '未选择节点',
    noProject: '请先打开或创建一个画布项目。',
    promptRequired: '请先描述你的创作需求。',
    agentModel: '语言模型',
    generationModel: '生成模型',
    agentChooses: '由 Agent 选择',
    noLanguageModels: '未配置语言模型',
    referenceLimit: `最多同时引用 ${MAX_MENTION_REFERENCES} 个节点。`,
    pickerOpen: '展开节点搜索',
    pickerClose: '关闭节点搜索',
    promptLabel: '给创作 Agent 的指令',
    contextBadge: '安全上下文',
    permission: '生成权限',
    permissionDescription: '审核：生成前确认一次。自动：无需确认，直接生成。',
    review: '审核',
    auto: '自动',
    preparing: '正在准备请求…',
    planning: 'Agent 正在处理…',
    reviewInProject: '请在项目创作 Agent 中确认是否生成。',
    confirm: '确认生成',
    keepDrafts: '仅保留草稿',
    stop: '停止',
    focusNode: '定位节点',
    history: '对话历史',
    currentConversation: '当前对话',
    reviewReady: '待确认生成',
    showHistory: '展开对话历史',
    hideHistory: '隐藏对话历史',
    newReply: '有新回复',
    projectScope: '项目',
    nodeScope: '节点',
  },
  en: {
    agent: 'Creative Agent',
    placeholder: 'Ask for creative work or research…',
    selected: 'Current selection',
    linked: 'Linked',
    linkedNode: 'Linked node',
    neighbor: 'Direct neighbor',
    other: 'Node',
    mentionTitle: 'Reference a canvas node',
    mentionEmpty: 'No matching nodes',
    removeReference: 'Remove reference',
    focusReference: 'Focus this linked node',
    send: 'Send to Agent',
    noSelection: 'No node selected',
    noProject: 'Open or create a canvas project first.',
    promptRequired: 'Describe what you want to create first.',
    agentModel: 'Language model',
    generationModel: 'Generation model',
    agentChooses: 'Agent chooses',
    noLanguageModels: 'No language models configured',
    referenceLimit: `You can reference up to ${MAX_MENTION_REFERENCES} nodes at once.`,
    pickerOpen: 'Open node search',
    pickerClose: 'Close node search',
    promptLabel: 'Instruction for the Creative Agent',
    contextBadge: 'Safe context',
    permission: 'Generation permission',
    permissionDescription: 'Review: confirm once before generation. Auto: generate without asking.',
    review: 'Review',
    auto: 'Auto',
    preparing: 'Preparing request…',
    planning: 'Agent is working…',
    reviewInProject: 'Review generation in the project composer.',
    confirm: 'Confirm generation',
    keepDrafts: 'Keep drafts',
    stop: 'Stop',
    focusNode: 'Focus node',
    history: 'Conversation history',
    currentConversation: 'Current conversation',
    reviewReady: 'Generation needs approval',
    showHistory: 'Expand conversation history',
    hideHistory: 'Hide conversation history',
    newReply: 'New reply',
    projectScope: 'Project',
    nodeScope: 'Node',
  },
} as const

const { locale } = useI18n()
const { ui: { CanvasAgentAttention, CanvasTranscriptTurn, UiButton, UiIcon, UiInput, UiNativeSelect, UiTextarea, ProviderModelDropdown } } = useCanvasHost()
const isZh = computed(() => locale.value.toLowerCase().startsWith('zh'))
const copy = computed(() => COPY[isZh.value ? 'zh' : 'en'])
const kinds = computed(() => KIND_COPY[isZh.value ? 'zh' : 'en'])

const root = ref<HTMLElement | null>(null)
const composer = ref<HTMLFormElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)
const composerFocused = ref(false)
const modelPickerOpen = ref(false)
const textareaHeight = ref(34)
const prompt = ref('')
const languageModelValue = ref(props.languageModel)
const generationModelValue = ref('')
const historyMode = ref<'hidden' | 'latest' | 'all'>('hidden')
const unreadTurn = ref(false)
const conversation = ref<HTMLElement | null>(null)
const availableHeight = ref<number>()
let resizeObserver: ResizeObserver | undefined
let disposed = false
const explicitIds = ref<string[]>([])
const mentionOpen = ref(false)
const instanceId = `creative-canvas-${props.dialogMode}-${useId()}`
const mentionListId = `${instanceId}-mentions`
const historyId = `${instanceId}-history`
const mentionQuery = ref('')
const mentionStart = ref<number | null>(null)
const activeMatch = ref(0)
const preparing = ref(false)
const notice = ref('')

const composerExpanded = computed(() => props.dialogMode === 'node' || composerFocused.value || modelPickerOpen.value || mentionOpen.value)
const composerState = computed(() => !composerExpanded.value ? 'compact' : textareaHeight.value > 34 ? 'multiline' : 'focused')
const conversationTurns = computed(() => props.project?.conversation ?? [])
const latestTurn = computed(() => conversationTurns.value.at(-1))
const currentTurn = computed(() => conversationTurns.value.find(turn => turn.id === props.workflow?.id))
const visibleTurns = computed(() => historyMode.value === 'all' ? conversationTurns.value : historyMode.value === 'latest' && currentTurn.value ? [currentTurn.value] : [])
const historyExpanded = computed(() => historyMode.value === 'all')
const historyAction = computed(() => {
  if (historyExpanded.value) return copy.value.hideHistory
  const detail = props.workflow?.state === 'review' ? copy.value.reviewReady
    : workflowPending.value ? workflowStatus.value : unreadTurn.value ? copy.value.newReply : ''
  return detail ? `${copy.value.showHistory} · ${detail}` : copy.value.showHistory
})
const isFollowingHistory = ref(true)

const projectNodes = computed(() => new Map(props.project?.nodes.map(node => [node.id, node])))
const selectedNode = computed(() => props.selectedId ? projectNodes.value.get(props.selectedId) ?? null : null)
const explicitNodes = computed(() => explicitIds.value.map(id => projectNodes.value.get(id)).filter((node): node is CanvasNode => Boolean(node)))

const mentionMatches = computed<AgentNodeMatch[]>(() => {
  const project = props.project
  if (!project) return []
  return searchCanvasNodes(
    project,
    mentionQuery.value,
    props.selectedId,
    explicitIds.value,
    8,
  ).filter(match =>
    match.node.id !== props.selectedId &&
    !explicitIds.value.includes(match.node.id) &&
    !props.imageReferences?.some(reference => reference.id === match.node.id),
  )
})

const availableMatchIndex = computed(() => {
  if (!mentionMatches.value.length) return -1
  return Math.min(activeMatch.value, mentionMatches.value.length - 1)
})

const canStop = computed(() => props.workflow?.state === 'planning' || props.workflow?.state === 'running')
const workflowPending = computed(() => canStop.value || props.workflow?.state === 'review')
const canSubmit = computed(() => Boolean(
  props.project && (props.dialogMode === 'main' || selectedNode.value) &&
  prompt.value.trim() && !preparing.value && !workflowPending.value,
))
const permission = computed(() => props.project?.agentPermission ?? DEFAULT_CANVAS_AGENT_PERMISSION)
const languageModelSelection = computed({
  get: () => props.dialogMode === 'main' ? languageModelValue.value : props.languageModel,
  set: (value: string) => {
    if (props.dialogMode !== 'main') return
    languageModelValue.value = value
    emit('language-model', value)
  },
})
const selectedLanguageModel = computed(() => props.languageModels.find(model => model.value === languageModelSelection.value))
const languageProviders = computed(() => providersForModels(props.languageModels))
const workflowStatus = computed(() => {
  const run = props.workflow
  if (!run) return ''
  const text = (zh: string, en: string) => isZh.value ? zh : en
  switch (run.state) {
    case 'planning': return copy.value.planning
    case 'review': return text(`已搭好 ${run.totalNodes} 个节点，待审核 ${run.steps.length} 项生成。`, `${run.totalNodes} nodes staged. Review ${run.steps.length} generation jobs.`)
    case 'running': {
      const progress = `${run.current ? `${run.current} · ` : ''}${run.completed + run.failed}/${run.steps.length}`
      return text(`正在生成 · ${progress}`, `Generating · ${progress}`)
    }
    default: return ''
  }
})

watch(() => props.workflow?.id, () => {
  if (!props.guided && props.dialogMode === 'main' && currentTurn.value && workflowPending.value && historyMode.value !== 'all') historyMode.value = 'latest'
}, { immediate: true })

watch(conversation, element => {
  isFollowingHistory.value = true
  if (element) unreadTurn.value = false
  scrollToEnd(element)
}, { flush: 'post' })

watch([() => latestTurn.value?.reply, () => latestTurn.value?.error, () => props.workflow?.state], ([reply, error, state]) => {
  if (props.dialogMode === 'main' && historyMode.value === 'hidden' && (reply || error || state === 'review')) unreadTurn.value = true
}, { flush: 'post' })

watch([visibleTurns, workflowStatus], () => {
  if (isFollowingHistory.value) scrollToEnd(conversation.value)
}, { deep: true, flush: 'post' })

watch(
  () => props.languageModels.map(model => model.value).join('\u0000'),
  () => {
    if (props.dialogMode === 'main') {
      if (props.languageModels.some(model => model.value === languageModelValue.value)) return
      const next = props.languageModels[0]?.value ?? ''
      if (!next) return
      languageModelValue.value = next
      emit('language-model', next)
    }
  },
  { immediate: true },
)

watch(() => props.languageModel, value => {
  if (props.dialogMode === 'main' && props.languageModels.some(model => model.value === value)) languageModelValue.value = value
})

function kindLabel(kind: CanvasKind): string {
  return kinds.value[kind]
}

function hasNode(id: string | undefined): id is string {
  return Boolean(id && projectNodes.value.has(id))
}

function nodeTitle(node: CanvasNode | null): string {
  return node?.title.trim() || copy.value.noSelection
}

function pruneReferences() {
  explicitIds.value = explicitIds.value.filter(id =>
    hasNode(id) && id !== props.selectedId,
  )
}

watch(
  () => props.selectedId,
  () => pruneReferences(),
)

watch(
  () => props.project?.nodes.map(node => node.id).join('\u0000') ?? '',
  () => pruneReferences(),
)

watch(
  () => props.project?.id ?? '',
  () => {
    explicitIds.value = []
    prompt.value = ''
    generationModelValue.value = ''
    historyMode.value = 'hidden'
    unreadTurn.value = false
    closeMention()
    notice.value = ''
    void nextTick(resizeInput)
  },
)

watch(
  () => mentionMatches.value.map(match => match.node.id).join('\u0000'),
  () => {
    activeMatch.value = 0
  },
)

function focusInput() {
  void nextTick(() => textarea.value?.focus({ preventScroll: true }))
}

function toggleHistory() {
  historyMode.value = historyExpanded.value ? 'hidden' : 'all'
  if (historyMode.value === 'all') {
    unreadTurn.value = false
    void nextTick(() => scrollToEnd(conversation.value))
  }
}

function scrollToEnd(element: HTMLElement | null) {
  if (element) element.scrollTop = element.scrollHeight
}

function isNearEnd(element: HTMLElement | null) {
  return !element || element.scrollHeight - element.scrollTop - element.clientHeight <= 16
}

function scopeLabel(scope: string) {
  if (scope === 'project') return copy.value.projectScope
  if (scope === 'node') return copy.value.nodeScope
  return scope
}

function changePermission(event: Event) {
  const mode = (event.target as HTMLSelectElement).value
  if ((mode === 'review' || mode === 'auto') && mode !== permission.value) emit('agent-permission', mode)
}

function onComposerFocusIn (event: FocusEvent) {
  if (event.target === textarea.value) composerFocused.value = true
}

function onComposerFocusOut (event: FocusEvent) {
  if (composer.value?.contains(event.relatedTarget as Node | null)) return
  composerFocused.value = false
  if (modelPickerOpen.value || root.value?.contains(event.relatedTarget as Node | null)) return
  closeMention()
  if (historyMode.value === 'latest' && !workflowPending.value) historyMode.value = 'hidden'
}

watch([composerExpanded, prompt], resizeInput, { flush: 'post' })

defineExpose({ focusInput })

const nodePlaceholder = computed(() => {
  if (props.dialogMode === 'main') return copy.value.placeholder
  const zh = isZh.value
  switch (selectedNode.value?.kind) {
    case 'image': return zh ? '描述画面…' : 'Describe the image…'
    case 'video': return zh ? '描述镜头…' : 'Describe the shot…'
    case 'audio': return zh ? '输入台词…' : 'Enter narration…'
    default: return copy.value.placeholder
  }
})

const nodeGenerationModels = computed(() => {
  if (selectedNode.value?.kind === 'video') return props.videoModels
  if (selectedNode.value?.kind === 'audio') return props.audioModels
  if (selectedNode.value?.kind === 'image') return props.imageReferences?.length ? props.imageEditModels ?? props.imageModels : props.imageModels
  return []
})
const generationProviders = computed(() => providersForModels(nodeGenerationModels.value))
const selectedGenerationModel = computed(() => nodeGenerationModels.value.find(model => model.value === generationModelValue.value))

function providersForModels (models: StudioModelOption[]) {
  const providers = new Map<string, { id: string; name: string; models: string[] }>()
  for (const { providerId, providerName, model } of models) {
    const provider = providers.get(providerId)
    if (provider) provider.models.push(model)
    else providers.set(providerId, { id: providerId, name: providerName, models: [model] })
  }
  return [...providers.values()]
}

function selectLanguageModel ({ providerId, model }: { providerId: string; model: string }) {
  const option = props.languageModels.find(item => item.providerId === providerId && item.model === model)
  if (option) languageModelSelection.value = option.value
}

function selectGenerationModel ({ providerId, model }: { providerId: string; model: string }) {
  generationModelValue.value = nodeGenerationModels.value.find(item => item.providerId === providerId && item.model === model)?.value ?? ''
}

watch(
  () => nodeGenerationModels.value.map(model => model.value).join('\u0000'),
  () => {
    if (!nodeGenerationModels.value.some(model => model.value === generationModelValue.value)) generationModelValue.value = ''
  },
)

function closeMention(focus = false) {
  mentionOpen.value = false
  mentionStart.value = null
  mentionQuery.value = ''
  if (focus) focusInput()
}

function syncMentionFromCaret() {
  const field = textarea.value
  if (!field) return
  const caret = field.selectionStart ?? prompt.value.length
  const before = prompt.value.slice(0, caret)
  const match = /(?:^|[\s([{])@([^\s@]*)$/u.exec(before)
  if (!match) {
    closeMention()
    return
  }

  const query = match[1].slice(0, 80)
  mentionStart.value = caret - match[1].length - 1
  mentionQuery.value = query
  mentionOpen.value = true
  activeMatch.value = 0
}

function insertMention() {
  const field = textarea.value
  const start = field?.selectionStart ?? prompt.value.length
  const end = field?.selectionEnd ?? start
  prompt.value =
    prompt.value.slice(0, start) +
    '@' +
    prompt.value.slice(end)
  void nextTick(() => {
    const nextField = textarea.value
    if (!nextField) return
    nextField.focus()
    nextField.setSelectionRange(start + 1, start + 1)
    mentionStart.value = start
    mentionQuery.value = ''
    mentionOpen.value = true
    activeMatch.value = 0
    resizeInput()
  })
}

function addReference(id: string) {
  if (
    !hasNode(id) ||
    id === props.selectedId ||
    explicitIds.value.includes(id)
  ) {
    return
  }
  if (explicitIds.value.length >= MAX_MENTION_REFERENCES) {
    notice.value = copy.value.referenceLimit
    return
  }
  explicitIds.value = [...explicitIds.value, id]
  notice.value = ''
}

function focusReference(id: string | undefined) {
  if (hasNode(id)) emit('select', id)
}

function removeReference(id: string) {
  explicitIds.value = explicitIds.value.filter(item => item !== id)
}

function chooseMatch(match: AgentNodeMatch) {
  const field = textarea.value
  const caret = field?.selectionStart ?? prompt.value.length
  const start = mentionStart.value
  if (start !== null && start >= 0 && start < caret) {
    prompt.value =
      prompt.value.slice(0, start) +
      prompt.value.slice(caret)
  }
  if (props.dialogMode === 'node' && selectedNode.value?.kind === 'image' &&
    match.node.kind === 'image' && (match.node.src || match.node.assetId)) {
    emit('add-image-reference', match.node.id)
  } else {
    addReference(match.node.id)
  }
  closeMention()
  void nextTick(() => {
    const nextField = textarea.value
    if (!nextField) return
    nextField.focus()
    const nextCaret = Math.min(start ?? nextField.value.length, nextField.value.length)
    nextField.setSelectionRange(nextCaret, nextCaret)
    resizeInput()
  })
}

function moveActive(delta: number) {
  if (!mentionMatches.value.length) return
  const count = mentionMatches.value.length
  activeMatch.value =
    (availableMatchIndex.value + delta + count) % count
  void nextTick(() => {
    document
      .getElementById(`${mentionListId}-${activeMatch.value}`)
      ?.scrollIntoView({ block: 'nearest' })
  })
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing) return

  if (mentionOpen.value && event.target === textarea.value) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMention(true)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const match = mentionMatches.value[availableMatchIndex.value]
      if (match) {
        event.preventDefault()
        event.stopPropagation()
        chooseMatch(match)
      }
      return
    }
  }

  if (event.key === 'Escape') {
    if (mentionOpen.value) {
      closeMention(true)
      event.preventDefault()
    }
    return
  }

  if (event.target === textarea.value && event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void submit()
  }
}

function onGlobalKeydown(event: KeyboardEvent) {
  if (!root.value?.isConnected || event.defaultPrevented || event.isComposing || event.key !== 'Escape') return
  if (mentionOpen.value) {
    event.preventDefault()
    closeMention(true)
  }
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!root.value?.isConnected) return
  const target = event.target as Node
  if (root.value?.contains(target) || modelPickerOpen.value) return
  if (mentionOpen.value) closeMention()
  if (historyMode.value === 'latest') historyMode.value = 'hidden'
}

function resizeInput() {
  const field = textarea.value
  if (!field) return
  if (!composerExpanded.value) {
    textareaHeight.value = 34
    field.style.height = ''
    field.scrollTop = 0
    field.scrollLeft = 0
    return
  }
  field.style.height = 'auto'
  textareaHeight.value = Math.min(132, Math.max(34, field.scrollHeight))
  field.style.height = `${textareaHeight.value}px`
}

function onInput() {
  syncMentionFromCaret()
}

function fitContextItems<Item>(items: Item[], budget: number): Item[] {
  const result: Item[] = []
  for (const item of items) {
    const size = JSON.stringify(item).length + 1
    if (size > budget) break
    result.push(item)
    budget -= size
  }
  return result
}

function modelIdentifiers(models: StudioModelOption[], pinned?: string) {
  return fitContextItems([...new Set([...(pinned ? [pinned] : []), ...models.map(model => model.value)])]
    .filter(value => value.length <= 512 && /^[\w.-]+::[\w][\w./@+-]*(?::[\w][\w./@+-]*)*$/.test(value)), 1800)
}

function prepareContext(project: CanvasProject, graph: ReturnType<typeof buildAgentContext>, scope: CanvasAgentRequest['scope']) {
  const privateValues = [...new Set(project.nodes.flatMap(node =>
    [node.src, node.assetId].filter((value): value is string => Boolean(value)),
  ))].sort((first, second) => second.length - first.length)
  function clean(value: string, limit: number, multiline = false) {
    for (const privateValue of privateValues) value = value.replaceAll(privateValue, '…')
    return sanitizeCanvasText(value
      .replace(/(["'`])(?:[a-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])(?:(?!\1)[^\r\n])+\1/gi, '…')
      .replace(/\b(?:[a-z][\w+.-]*:\/\/|(?:file|blob|data|studio-img|creative-video|creative-audio):|www\.)[^\s"'<>‹›]+/gi, '…')
      .replace(/(^|[\s("'`=‹])(?:[a-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])[^\s"'`<>‹›]+/gi, '$1…')
      .replace(/(?:[\w.-]+[\\/])+[\w.-]+\.(?:png|jpe?g|webp|gif|avif|svg|mp4|mov|webm|mp3|wav|flac|ogg)\b/gi, '…'), limit, multiline)
  }
  function cleanNode(node: AgentContextNode): AgentContextNode {
    return {
      ...node,
      title: clean(node.title, 120),
      text: node.text ? clean(node.text, 600, true) : undefined,
      prompt: node.prompt ? clean(node.prompt, 800, true) : undefined,
    }
  }

  const { currentSelection, explicitReferences, neighbors, relations } = graph
  const pinnedKind = scope === 'node' ? currentSelection?.kind : undefined
  const pinnedModel = selectedGenerationModel.value?.value
  const generationModels = {
    image: pinnedKind === 'image'
      ? modelIdentifiers(nodeGenerationModels.value, pinnedModel)
      : modelIdentifiers([...props.imageModels, ...(props.imageEditModels ?? [])]),
    video: modelIdentifiers(props.videoModels, pinnedKind === 'video' ? pinnedModel : undefined),
    audio: modelIdentifiers(props.audioModels, pinnedKind === 'audio' ? pinnedModel : undefined),
  }
  const pinnedNodeModel = currentSelection && (pinnedKind === 'image' || pinnedKind === 'video' || pinnedKind === 'audio') && pinnedModel && generationModels[pinnedKind].includes(pinnedModel)
    ? { nodeId: currentSelection.id, kind: pinnedKind, model: pinnedModel }
    : undefined
  const priorTurns = fitContextItems((project.conversation ?? []).slice(-8).reverse().map(turn => ({
    prompt: clean(turn.prompt, 320, true),
    reply: turn.reply ? clean(turn.reply, 320, true) : undefined,
    scope: turn.scope ? clean(turn.scope, 60) : undefined,
  })), 6000).reverse()
  const context = {
    schema: graph.schema,
    project: {
      title: clean(graph.project.title, 120),
      nodeCount: graph.project.nodeCount,
      edgeCount: graph.project.edgeCount,
    },
    currentSelection: currentSelection ? cleanNode(currentSelection) : null,
    explicitReferences: [] as typeof explicitReferences,
    neighbors: [] as typeof neighbors,
    relations: [] as typeof relations,
    truncated: graph.truncated,
    priorTurns,
    generationModels,
    pinnedNodeModel,
    attachedImageNodeIds: [] as string[],
  }
  return (imageNodeIds: string[]) => {
    context.attachedImageNodeIds = imageNodeIds
    const serialize = () => JSON.stringify(context)
    const room = () => MAX_CONTEXT_CHARS - serialize().length
    context.explicitReferences = fitContextItems(explicitReferences.map(cleanNode), Math.floor(room() / 2))
    context.neighbors = fitContextItems(neighbors.map(neighbor => ({
      ...neighbor, node: cleanNode(neighbor.node), relation: clean(neighbor.relation, 120),
    })), Math.floor(room() * .8))
    context.relations = fitContextItems(relations.map(relation => ({ ...relation, role: clean(relation.role, 120) })), room())
    context.truncated ||= context.explicitReferences.length < explicitReferences.length ||
      context.neighbors.length < neighbors.length || context.relations.length < relations.length
    return serialize()
  }
}

async function submit() {
  if (preparing.value || workflowPending.value) return
  const project = props.project
  const scope = props.dialogMode === 'main' ? 'project' : 'node'
  if (!project || (scope === 'node' && !selectedNode.value)) {
    notice.value = project ? copy.value.noSelection : copy.value.noProject
    return
  }
  const instruction = prompt.value.slice(0, MAX_AGENT_USER_PROMPT_CHARS).trim()
  if (!instruction) {
    notice.value = copy.value.promptRequired
    focusInput()
    return
  }

  const selectedId = selectedNode.value?.id
  const imageReferenceIds = props.imageReferences?.map(reference => reference.id) ?? []
  const referencedIds = [...new Set([...imageReferenceIds, ...(props.selectedIds ?? []), ...explicitIds.value])]
    .filter(id => id !== selectedId && hasNode(id)).slice(0, MAX_AGENT_EXPLICIT_REFERENCES)
  const graph = buildAgentContext(project, selectedId ?? null, referencedIds)
  const requestContext = prepareContext(project, graph, scope)
  const languageModel = selectedLanguageModel.value
  closeMention()
  notice.value = ''
  preparing.value = true
  try {
    let visionImages: Array<{ nodeId: string; dataUrl: string }> = []
    const loadImages = props.loadVisionImages
    if (languageModel?.supportsVision && loadImages) {
      const imageIds = new Set(project.nodes.filter(node => node.kind === 'image').map(node => node.id))
      const candidates = [...new Set([
        ...imageReferenceIds,
        ...(selectedId ? [selectedId] : []),
        ...referencedIds,
        ...graph.neighbors.map(neighbor => neighbor.node.id),
      ])].filter(id => imageIds.has(id))
      const requested = (candidates.length || scope === 'node' ? candidates : [...imageIds]).slice(0, MAX_VISION_IMAGES)
      if (requested.length) {
        const loaded = await loadImages(project.id, requested).catch(() => [])
        visionImages = requested.flatMap(nodeId => {
          const image = loaded.find(candidate => candidate.nodeId === nodeId && candidate.dataUrl.startsWith('data:image/'))
          return image ? [image] : []
        })
      }
    }
    const activeProject = props.project
    if (disposed || project.id !== activeProject?.id || workflowPending.value ||
        (scope === 'node' && selectedId !== selectedNode.value?.id)) return

    if (activeProject.agentPermission === undefined) emit('agent-permission', permission.value)
    emit('run-agent', {
      id: crypto.randomUUID(),
      projectId: project.id,
      prompt: instruction,
      scope,
      ...(selectedId ? { selectedId } : {}),
      ...(referencedIds.length ? { referencedIds } : {}),
      ...(languageModel ? { providerId: languageModel.providerId, model: languageModel.model } : {}),
      context: requestContext(visionImages.map(image => image.nodeId)),
      ...(visionImages.length ? { images: visionImages.map(image => image.dataUrl) } : {}),
    })
    prompt.value = ''
    if (props.dialogMode === 'main') {
      textarea.value?.blur()
      composerFocused.value = false
    }
  } finally {
    preparing.value = false
  }
}

function relationLabel(match: AgentNodeMatch): string {
  if (match.relation === 'selection') return copy.value.selected
  if (match.relation === 'explicit') return copy.value.linkedNode
  if (match.relation === 'neighbor') return copy.value.neighbor
  return copy.value.other
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('keydown', onGlobalKeydown)
  if (props.dialogMode !== 'main' || typeof ResizeObserver === 'undefined') return
  const dock = root.value?.parentElement
  const stage = dock?.closest('.canvas-stage')
  if (!dock || !stage) return
  const measure = () => {
    availableHeight.value = Math.max(0, Math.floor(dock.getBoundingClientRect().bottom - stage.getBoundingClientRect().top - 8))
    resizeInput()
  }
  measure()
  resizeObserver = new ResizeObserver(measure)
  resizeObserver.observe(stage)
})

onBeforeUnmount(() => {
  disposed = true
  resizeObserver?.disconnect()
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('keydown', onGlobalKeydown)
})
</script>

<template>
  <div
    ref="root"
    class="creative-canvas-agent"
    :class="`agent-${dialogMode}`"
    :data-composer-state="composerState"
    :style="availableHeight === undefined ? undefined : { '--agent-available-height': `${availableHeight}px` }"
    @keydown="onKeydown"
  >
    <div class="agent-body">
      <section v-if="dialogMode === 'main' && visibleTurns.length" :id="historyId" class="project-conversation"
        :data-history="historyMode" :aria-label="historyExpanded ? copy.history : copy.currentConversation">
        <h3 class="log-heading">{{ historyExpanded ? copy.history : copy.currentConversation }}</h3>
        <div ref="conversation" class="conversation-history" role="log" :aria-label="historyExpanded ? copy.history : copy.currentConversation" tabindex="0"
          @scroll.passive="isFollowingHistory = isNearEnd(conversation)">
          <article v-for="turn in visibleTurns" :key="turn.id" class="conversation-turn">
            <span v-if="turn.scope" class="conversation-scope">{{ scopeLabel(turn.scope) }}</span>
            <CanvasTranscriptTurn class="conversation-entry" :turn="turn" :streaming="turn.id === currentTurn?.id && canStop"
              :focus-label="copy.focusNode" :can-focus-node="hasNode" @focus-node="focusReference" />
            <div v-if="turn.id === currentTurn?.id && workflowPending" class="workflow-footer">
              <span class="workflow-status" role="status">{{ workflowStatus }}</span>
              <div v-if="workflow?.state === 'review'" class="workflow-actions">
                <UiButton type="button" variant="ghost" size="xs" class="workflow-skip" @click="emit('skip-workflow')">{{ copy.keepDrafts }}</UiButton>
                <UiButton type="button" variant="default" size="xs" class="workflow-approve" @click="emit('approve-workflow')">
                  <UiIcon name="play" /> {{ copy.confirm }}
                </UiButton>
              </div>
            </div>
          </article>
        </div>
      </section>

    <CanvasAgentAttention v-if="CanvasAgentAttention && dialogMode === 'main' && project" :project-id="project.id"
      :todos="workflow?.todos ?? []" :running="workflow?.state === 'planning'" />

    <section
      v-if="mentionOpen"
      :id="mentionListId"
      class="mention-popover"
      :aria-label="copy.mentionTitle"
    >
      <header class="mention-header">
        <span class="mention-glyph" aria-hidden="true">@</span>
        <div>
          <strong>{{ copy.mentionTitle }}</strong>
          <span v-if="mentionQuery">“{{ mentionQuery }}”</span>
        </div>
        <UiButton as-child variant="custom"><button
          type="button"
          class="icon-button"
          :aria-label="copy.pickerClose"
          :title="copy.pickerClose"
          @pointerdown.prevent
          @click="closeMention(true)"
        >
          <UiIcon name="x" />
        </button></UiButton>
      </header>

      <div
        v-if="mentionMatches.length"
        class="mention-list"
        role="listbox"
        :aria-label="copy.mentionTitle"
      >
        <UiButton v-for="(match, index) in mentionMatches" :key="match.node.id" as-child variant="custom"><button
          :id="`${mentionListId}-${index}`"
          type="button"
          class="mention-option"
          role="option"
          :aria-selected="index === availableMatchIndex"
          :data-active="index === availableMatchIndex || undefined"
          @pointerdown.prevent
          @mousemove="activeMatch = index"
          @click="chooseMatch(match)"
        >
          <span class="mention-node-icon" aria-hidden="true">
            <UiIcon
              :name="match.node.kind === 'image' ? 'image'
                : match.node.kind === 'video' ? 'play'
                  : match.node.kind === 'director' ? 'flag'
                    : match.node.kind === 'sequence' ? 'layers' : 'pencil'"
            />
          </span>
          <span class="mention-node-copy">
            <strong>{{ nodeTitle(match.node) }}</strong>
            <small>{{ match.node.timeline ? (isZh ? '剪辑' : 'Timeline') : kindLabel(match.node.kind) }}</small>
          </span>
          <span class="mention-relation" :data-relation="match.relation">
            {{ relationLabel(match) }}
          </span>
          <kbd v-if="index === availableMatchIndex">↵</kbd>
        </button></UiButton>
      </div>
      <div v-else class="mention-empty">
        <UiIcon name="search" />
        <span>{{ copy.mentionEmpty }}</span>
      </div>

    </section>

    <p v-if="preparing || (dialogMode === 'node' && workflowPending)" class="composer-status" role="status">
      <span class="status-dot" aria-hidden="true"></span>
      {{ preparing ? copy.preparing : workflow?.state === 'review' ? copy.reviewInProject : workflowStatus }}
    </p>

    <form
      ref="composer"
      class="agent-composer"
      :aria-label="copy.agent"
      @focusin="onComposerFocusIn"
      @focusout="onComposerFocusOut"
      @submit.prevent="submit"
    >
      <div v-if="imageReferences?.length" class="node-image-references" role="group" :aria-label="isZh ? '参考图' : 'Reference images'">
        <img v-for="reference in imageReferences" :key="reference.id" :src="reference.src" :alt="reference.title" :title="reference.title" />
      </div>
      <div
        v-if="composerExpanded && ((dialogMode === 'main' && selectedNode) || explicitNodes.length)"
        class="context-strip"
        :aria-label="copy.contextBadge"
      >
        <span v-if="dialogMode === 'main' && selectedNode" class="context-chip current">
          <span class="chip-role">{{ copy.selected }}</span>
          <UiIcon name="target" />
          <span class="chip-title">{{ selectedNode.title }}</span>
        </span>
        <span v-if="dialogMode === 'main' && (selectedIds?.length ?? 0) > 1" class="neighbor-count">{{ selectedIds?.length }} {{ isZh ? '个节点已选中' : 'nodes selected' }}</span>
        <span
          v-for="node in explicitNodes"
          :key="node.id"
          class="context-chip referenced"
        >
          <span class="chip-role">{{ copy.linked }}</span>
          <UiButton as-child variant="custom"><button
            type="button"
            class="chip-focus"
            :title="copy.focusReference"
            @click="focusReference(node.id)"
          >
            {{ node.title }}
          </button></UiButton>
          <UiButton as-child variant="custom"><button
            type="button"
            class="chip-remove"
            :aria-label="copy.removeReference"
            :title="copy.removeReference"
            @click="removeReference(node.id)"
          >
            <UiIcon name="x" />
          </button></UiButton>
        </span>
      </div>

      <UiTextarea as-child><textarea
        ref="textarea"
        v-model="prompt"
        class="agent-input"
        rows="1"
        :maxlength="MAX_AGENT_USER_PROMPT_CHARS"
        :wrap="composerExpanded ? 'soft' : 'off'"
        :placeholder="nodePlaceholder"
        :aria-label="copy.promptLabel"
        aria-autocomplete="list"
        :aria-expanded="mentionOpen"
        :aria-controls="mentionListId"
        :aria-activedescendant="mentionOpen && availableMatchIndex >= 0
          ? `${mentionListId}-${availableMatchIndex}`
          : undefined"
        :disabled="preparing"
        @input="onInput"
        @click="syncMentionFromCaret"
      ></textarea></UiTextarea>

      <div class="composer-toolbar">
        <div class="composer-tools">
          <UiButton as-child variant="custom"><button
            type="button"
            class="mention-trigger"
            :aria-label="mentionOpen ? copy.pickerClose : copy.pickerOpen"
            :aria-expanded="mentionOpen"
            :aria-controls="mentionListId"
            :disabled="!project || preparing"
            @click="mentionOpen ? closeMention(true) : insertMention()"
          >
            @
          </button></UiButton>
        </div>
        <div class="model-pickers">
          <ProviderModelDropdown v-if="dialogMode === 'main'"
            :providers="languageProviders" :active-provider-id="selectedLanguageModel?.providerId"
            :selected-model="selectedLanguageModel?.model" :disabled="preparing"
            :title="languageProviders.length ? copy.agentModel : copy.noLanguageModels"
            @update:open="modelPickerOpen = $event" @select="selectLanguageModel" />
          <ProviderModelDropdown v-else-if="dialogMode === 'node' && generationProviders.length"
            :providers="generationProviders" :active-provider-id="selectedGenerationModel?.providerId"
            :selected-model="selectedGenerationModel?.model" :disabled="preparing"
            :title="copy.generationModel" :automatic-label="copy.agentChooses" @select="selectGenerationModel" />
        </div>
        <UiNativeSelect as-child><select class="permission-select" :value="permission" :aria-label="copy.permission" :title="copy.permissionDescription"
          :disabled="!project || preparing || workflowPending" @change="changePermission">
          <option value="review">{{ copy.review }}</option>
          <option value="auto">{{ copy.auto }}</option>
        </select></UiNativeSelect>
        <UiButton v-if="dialogMode === 'main' && conversationTurns.length" as-child variant="custom"><button type="button" class="icon-button history-trigger"
          :aria-expanded="Boolean(visibleTurns.length)" :aria-controls="visibleTurns.length ? historyId : undefined" :aria-label="historyAction"
          :title="historyAction" @click="toggleHistory">
          <ChevronDown v-if="historyExpanded" aria-hidden="true" />
          <MessageSquare v-else aria-hidden="true" />
          <span v-if="!visibleTurns.length && (unreadTurn || workflowPending)" class="history-unread"
            :class="{ 'history-review': workflow?.state === 'review' }" aria-hidden="true" />
        </button></UiButton>
        <UiButton v-if="dialogMode === 'main' && canStop" as-child variant="custom"><button type="button" class="send-button workflow-stop"
          :aria-label="copy.stop" :title="copy.stop" @click="emit('stop-workflow')">
          <UiIcon name="stop" />
        </button></UiButton>
        <UiButton v-else as-child variant="custom"><button
          type="submit"
          class="send-button"
          :aria-label="copy.send"
          :title="copy.send"
          :disabled="!canSubmit"
        >
          <span v-if="preparing" class="spinner" aria-hidden="true"></span>
          <UiIcon v-else name="arrow-up-from-line" />
        </button></UiButton>
      </div>
    </form>

    <p v-if="notice" class="composer-notice" role="status">
      {{ notice }}
    </p>
    </div>
  </div>
</template>

<style scoped>
.creative-canvas-agent {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  width: 100%;
  color: var(--ui-ink);
  font-family: var(--font-ui);
}

.agent-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  gap: 8px;
}

.agent-main .agent-body > * {
  pointer-events: auto;
}

.agent-main {
  max-height: var(--agent-available-height, 100vh);
}

.project-conversation {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 5px;
  padding: 8px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-floating);
  box-shadow: var(--ui-shadow-floating);
  flex: 0 1 auto;
  max-height: min(280px, calc(var(--agent-available-height, 100vh) * .4));
  box-sizing: border-box;
}

.project-conversation[data-history='all'] {
  flex-basis: calc(var(--agent-available-height, 100vh) / 2);
  max-height: none;
}

.log-heading {
  flex: none;
  margin: 0;
  padding: 3px 5px;
  color: var(--ui-ink);
  font-size: 11px;
  font-weight: 650;
}

.conversation-scope {
  color: var(--ui-muted);
  font-size: 10px;
  font-weight: 500;
}

.conversation-history {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  padding: 2px 2px 4px;
  overflow: auto;
  overscroll-behavior: contain;
  border-radius: 6px;
}

.workflow-footer { display: flex; flex: none; align-items: center; flex-wrap: wrap; gap: 5px 10px; padding: 3px 5px; }
.workflow-status { color: var(--ui-muted); font-size: 11px; overflow-wrap: anywhere; }
.workflow-actions { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
.history-trigger { position: relative; }
.history-trigger svg { width: 15px; height: 15px; }
.history-trigger[aria-expanded='true'] { background: var(--ui-field); color: var(--ui-ink); }
.history-unread { position: absolute; inset: 3px 3px auto auto; width: 6px; height: 6px; border-radius: 50%; background: var(--ui-accent-ink); }
.history-review { background: var(--app-warning, var(--ui-accent-ink)); }

.conversation-turn { display: grid; flex: none; min-width: 0; gap: 4px; }
.conversation-turn + .conversation-turn { padding-top: 10px; border-top: 1px solid var(--ui-stroke); }
.conversation-scope { justify-self: end; max-width: 90%; padding-inline: 5px; overflow-wrap: anywhere; }

button {
  font: inherit;
}

button:focus-visible,
textarea:focus-visible,
select:focus-visible,
[tabindex='0']:focus-visible {
  outline: 2px solid var(--ui-accent-ink);
  outline-offset: 2px;
}

.mention-popover,
.agent-composer {
  border: 1px solid var(--ui-stroke);
  background: color-mix(in srgb, var(--ui-floating) 96%, transparent);
  box-shadow: var(--ui-shadow-floating);
  corner-shape: var(--ui-corner-shape, superellipse(1.5));
}

.agent-main .agent-composer { box-shadow: none; }
.agent-node .agent-composer { box-shadow: none; }

.mention-header {
  display: flex;
  align-items: center;
  gap: 9px;
}

.icon-button {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex: 0 0 26px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ui-muted);
  cursor: pointer;
}

.icon-button:hover {
  color: var(--ui-ink);
  background: var(--ui-field);
}

.mention-popover {
  min-height: 0;
  overflow: auto;
  border-radius: var(--ui-radius-panel);
}

.mention-header {
  padding: 10px 11px 8px;
  border-bottom: 1px solid var(--ui-stroke);
}

.mention-header > div {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.mention-header strong {
  font-size: 11.5px;
  font-weight: 620;
}

.mention-header span:not(.mention-glyph) {
  overflow: hidden;
  color: var(--ui-muted);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mention-glyph {
  display: grid;
  place-items: center;
  width: 27px;
  height: 27px;
  flex: 0 0 27px;
  border-radius: 9px;
  background: var(--ui-field);
  color: var(--ui-accent-ink);
  font-size: 15px;
  font-weight: 650;
}

.mention-list {
  max-height: min(242px, 36vh);
  overflow: auto;
  padding: 5px;
}

.mention-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 38px;
  padding: 5px 7px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--ui-ink);
  text-align: left;
  cursor: pointer;
}

.mention-option:hover,
.mention-option[data-active='true'] {
  background: var(--ui-field);
}

.mention-node-icon {
  display: grid;
  place-items: center;
  width: 25px;
  height: 25px;
  flex: 0 0 25px;
  border-radius: 7px;
  background: var(--ui-surface);
  color: var(--ui-muted);
  box-shadow: inset 0 0 0 1px var(--ui-stroke);
}

.mention-node-copy {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
}

.mention-node-copy strong {
  overflow: hidden;
  font-size: 11.5px;
  font-weight: 560;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mention-node-copy small {
  color: var(--ui-muted);
  font-size: 9.5px;
}

.mention-relation {
  flex: 0 0 auto;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--ui-field);
  color: var(--ui-muted);
  font-size: 9.5px;
  corner-shape: round;
}

.mention-relation[data-relation='neighbor'] {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 10%, transparent);
}

.mention-option kbd {
  color: var(--ui-muted);
  font: 10px var(--font-mono, ui-monospace, monospace);
}

.mention-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 72px;
  color: var(--ui-muted);
  font-size: 11px;
}

.agent-composer {
  flex: none;
  width: 100%;
  padding: 9px 10px 8px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-composer);
  box-shadow: var(--ui-shadow-floating);
  transition: border-color 160ms ease, box-shadow 160ms ease;
}

.agent-composer:focus-within {
  border-color: color-mix(in srgb, var(--ui-accent-ink) 34%, var(--ui-stroke));
  box-shadow: var(--ui-shadow-floating);
}

.agent-main[data-composer-state='compact'] .agent-composer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 7px;
}

.agent-main[data-composer-state='compact'] .agent-input {
  flex: 1 1 0;
  min-width: 58px;
  height: 34px;
  max-height: 34px;
  padding-inline: 4px 0;
  white-space: pre;
  overflow: hidden;
}

.agent-main[data-composer-state='compact'] .composer-toolbar { flex: 0 1 auto; min-width: 0; gap: 5px; }
.agent-main[data-composer-state='compact'] .model-pickers { flex: 0 1 auto; }
.agent-main[data-composer-state='compact'] .model-pickers :deep(.provider-model-trigger) { height: 28px; max-width: min(100%, 150px); }

@container (max-width: 480px) {
  .agent-main[data-composer-state='compact'] .model-pickers :deep(.provider-model-trigger) { max-width: min(100%, 92px); padding-inline: 5px; }
}

.agent-composer .agent-input:focus-visible { outline: none; }

.node-image-references { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 6px; }
.node-image-references img { display: block; width: 44px; height: 44px; object-fit: contain; border-radius: 5px; background: var(--ui-field); }

.context-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding: 0 1px 7px;
}

.context-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 235px;
  height: 23px;
  padding: 0 6px;
  border-radius: 7px;
  font-size: 10px;
}

.context-chip.current {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 9%, var(--ui-field));
}

.context-chip.referenced {
  color: var(--ui-muted);
  background: var(--ui-field);
}

.chip-role {
  flex: 0 0 auto;
  opacity: .72;
  font-size: 9px;
  font-weight: 600;
}

.chip-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-focus,
.chip-remove {
  min-width: 0;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.chip-focus {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-remove {
  display: grid;
  place-items: center;
  width: 15px;
  height: 15px;
  flex: 0 0 15px;
  border-radius: 5px;
}

.chip-remove:hover {
  color: var(--ui-ink);
  background: color-mix(in srgb, var(--ui-ink) 8%, transparent);
}

.neighbor-count {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ui-muted);
  font-size: 9.5px;
  white-space: nowrap;
}

.agent-input {
  display: block;
  width: 100%;
  min-height: 34px;
  max-height: 132px;
  resize: none;
  box-sizing: border-box;
  padding: 4px 2px 6px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ui-ink);
  font: 13px/20px var(--font-ui);
}

.agent-input::placeholder {
  color: var(--ui-muted);
  opacity: .82;
}

.agent-input:disabled {
  opacity: .66;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  min-height: 28px;
}

.composer-tools {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
}

.model-pickers {
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
  gap: 7px;
}

.model-pickers :deep(.provider-model-trigger) {
  max-width: min(100%, 220px);
}

.agent-composer :deep(.permission-select) {
  flex: none;
  width: auto;
  min-width: 0;
  height: 26px;
  padding: 0 5px;
  border: 1px solid var(--ui-stroke);
  border-radius: 8px;
  background: var(--ui-field);
  color: var(--ui-ink);
  font: 11px var(--font-ui);
  cursor: pointer;
}

.agent-composer :deep(.permission-select:disabled) {
  opacity: .66;
  cursor: default;
}

.mention-trigger {
  display: grid;
  place-items: center;
  width: 25px;
  height: 25px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: var(--ui-field);
  color: var(--ui-muted);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}

.mention-trigger:hover:not(:disabled),
.mention-trigger[aria-expanded='true'] {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 10%, var(--ui-field));
}

.mention-trigger:disabled {
  opacity: .45;
  cursor: default;
}

.send-button {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  margin-left: auto;
  padding: 0;
  border: 0;
  border-radius: 10px;
  background: var(--ui-primary);
  color: var(--ui-primary-ink, #fff);
  box-shadow: 0 5px 14px color-mix(in srgb, var(--ui-primary) 25%, transparent);
  cursor: pointer;
  transition: transform 140ms ease, filter 140ms ease;
}

.send-button:hover:not(:disabled) {
  filter: brightness(1.06);
  transform: translateY(-1px);
}

.send-button:disabled {
  background: var(--ui-field);
  color: var(--ui-muted);
  box-shadow: none;
  cursor: default;
}

.workflow-stop { box-shadow: none; }

.spinner,
.status-dot {
  display: inline-block;
  border-radius: 50%;
}

.spinner {
  width: 13px;
  height: 13px;
  border: 1.6px solid currentColor;
  border-right-color: transparent;
  animation: agent-spin .8s linear infinite;
}

.status-dot {
  width: 5px;
  height: 5px;
  background: var(--ui-accent-ink);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-accent-ink) 10%, transparent);
  animation: agent-pulse 1.4s ease-in-out infinite;
}

.composer-status,
.composer-notice {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
  margin: -2px 8px 0;
  color: var(--ui-muted);
  font-size: 10px;
}

.composer-notice {
  color: var(--ui-danger);
}

@keyframes agent-spin {
  to { transform: rotate(360deg); }
}

@keyframes agent-pulse {
  50% { opacity: .46; transform: scale(.86); }
}

@media (prefers-reduced-motion: reduce) {
  .spinner,
  .status-dot {
    animation: none;
  }
  .send-button {
    transition: none;
  }
}

</style>
