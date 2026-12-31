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
import { useCanvasHost, type CanvasProviderOption } from '../host-ui'
import type { StudioLanguageModelOption, StudioModelOption } from './image-studio-utils'
import { ChevronDown, Crosshair, GripVertical, MessageSquare, Minus, Pin, Sparkles, X } from '@lucide/vue'
import type { NodeAnchor } from './CreativeCanvasViewport.vue'
import type { AssistantSpace } from './assistant-position'
import { useCanvasAssistant } from './use-canvas-assistant'
import { useAssistantPosition } from './use-assistant-position'
import type { CanvasWorkflowRun } from '../workflow'

type AttachedDocument = { name: string; promptContent: string; mode?: string }

const props = withDefaults(defineProps<{
  project: CanvasProject | null
  selectedId: string | null
  selectedIds?: string[]
  providerOrder?: Pick<CanvasProviderOption, 'id' | 'models'>[]
  languageModels?: StudioLanguageModelOption[]
  imageModels?: StudioModelOption[]
  videoModels?: StudioModelOption[]
  audioModels?: StudioModelOption[]
  space?: AssistantSpace
  anchor?: NodeAnchor | null
  languageModel?: string
  workflow?: CanvasWorkflowRun
  imageReferences?: Array<{ id: string; title: string; src: string }>
  imageEditModels?: StudioModelOption[]
  importMedia?: (projectId: string, files: File[], targetId?: string) => Promise<{ ids: string[] } | { error: string }>
  loadVisionImages?: (projectId: string, nodeIds: string[]) => Promise<Array<{ nodeId: string; dataUrl: string }>>
}>(), {
  languageModels: () => [],
  imageModels: () => [],
  videoModels: () => [],
  audioModels: () => [],
  languageModel: '',
})

const emit = defineEmits<{
  (e: 'select', id: string): void
  (e: 'inset', height: number): void
  (e: 'clear-selection'): void
  (e: 'add-image-reference', id: string): void
  (e: 'language-model', value: string): void
  (e: 'run-agent', request: CanvasAgentRequest, attachmentSummary?: string): void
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
    agent: 'AI 创作助手',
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
    send: '发送给助手',
    noSelection: '未选择节点',
    noProject: '请先打开或创建一个画布项目。',
    promptRequired: '请先描述你的创作需求。',
    attachmentPrompt: '请结合这些附件，给出创作建议。',
    attachmentError: '附件导入失败，草稿已保留。请检查文件或本地存储空间。',
    documentError: '无法读取部分文稿。请减少附件或粘贴需要的段落。',
    documentExcerpt: '长文稿仅附节选',
    agentModel: '语言模型',
    generationModel: '生成模型',
    agentChooses: '由助手选择',
    noLanguageModels: '未配置语言模型',
    referenceLimit: `最多同时引用 ${MAX_MENTION_REFERENCES} 个节点。`,
    pickerOpen: '展开节点搜索',
    pickerClose: '关闭节点搜索',
    promptLabel: '给创作助手的指令',
    contextBadge: '安全上下文',
    permission: '媒体生成',
    review: '生成前确认',
    auto: '自动生成',
    preparing: '正在准备请求…',
    planning: '正在处理…',
    move: '拖动或用方向键移动',
    follow: '恢复跟随选区',
    pin: '固定当前位置',
    collapse: '收起助手',
    expand: '展开助手',
    closeTask: '返回对话',
    confirm: '确认生成',
    keepDrafts: '仅保留草稿',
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
    agent: 'AI assistant',
    placeholder: 'Create or research…',
    selected: 'Current selection',
    linked: 'Linked',
    linkedNode: 'Linked node',
    neighbor: 'Direct neighbor',
    other: 'Node',
    mentionTitle: 'Reference a canvas node',
    mentionEmpty: 'No matching nodes',
    removeReference: 'Remove reference',
    focusReference: 'Focus this linked node',
    send: 'Send to assistant',
    noSelection: 'No node selected',
    noProject: 'Open or create a canvas project first.',
    promptRequired: 'Describe what you want to create first.',
    attachmentPrompt: 'Suggest creative directions using these attachments.',
    attachmentError: 'Could not import attachments. Your draft is saved here. Check the files or local storage.',
    documentError: 'Some documents could not be read. Attach fewer files or paste the relevant passages.',
    documentExcerpt: 'Long documents included as excerpts',
    agentModel: 'Language model',
    generationModel: 'Generation model',
    agentChooses: 'Assistant chooses',
    noLanguageModels: 'No language models configured',
    referenceLimit: `You can reference up to ${MAX_MENTION_REFERENCES} nodes at once.`,
    pickerOpen: 'Open node search',
    pickerClose: 'Close node search',
    promptLabel: 'Instruction for the creative assistant',
    contextBadge: 'Safe context',
    permission: 'Media generation',
    review: 'Ask first',
    auto: 'Generate automatically',
    preparing: 'Preparing request…',
    planning: 'Working…',
    move: 'Drag or use arrow keys to move',
    follow: 'Follow selection',
    pin: 'Pin here',
    collapse: 'Minimize assistant',
    expand: 'Expand assistant',
    closeTask: 'Return to chat',
    confirm: 'Confirm generation',
    keepDrafts: 'Keep drafts',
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
const { ui: { CanvasAgentAttention, CanvasTranscriptTurn, ChatInput, UiButton, UiIcon, ProviderModelDropdown } } = useCanvasHost()
const isZh = computed(() => locale.value.toLowerCase().startsWith('zh'))
const copy = computed(() => COPY[isZh.value ? 'zh' : 'en'])
const kinds = computed(() => KIND_COPY[isZh.value ? 'zh' : 'en'])

const root = ref<HTMLElement | null>(null)
const input = ref<{
  focus: () => void
  textarea: HTMLTextAreaElement | null
  getAttachments: () => { originals: File[]; files: AttachedDocument[] }
  clearAttachments: () => void
} | null>(null)
const composerPickerOpen = ref(false)
const generationPickerOpen = ref(false)
const pickerOpen = computed(() => composerPickerOpen.value || generationPickerOpen.value)
const prompt = ref('')
const languageModelValue = ref(props.languageModel)
const generationModelValue = ref('')
const historyMode = ref<'hidden' | 'latest' | 'all'>('hidden')
const unreadTurn = ref(false)
const conversation = ref<HTMLElement | null>(null)
const assistant = useCanvasAssistant()
const { task, target: taskTarget, collapsed, portal } = assistant
const { pinned, style, startDrag, move, endDrag, nudge, pinHere, isHandleClick } = useAssistantPosition(
  root, collapsed, portal, assistant.dock, props, height => emit('inset', height),
)
const inputTask = computed(() => task.value?.controlsOnly?.() ? null : task.value)
const draft = computed({
  get: () => inputTask.value?.prompt.value ?? prompt.value,
  set: value => {
    if (inputTask.value) inputTask.value.prompt.value = value
    else prompt.value = value
  },
})
let disposed = false
const explicitIds = ref<string[]>([])
const mentionOpen = ref(false)
const instanceId = `creative-canvas-${useId()}`
const mentionListId = `${instanceId}-mentions`
const historyId = `${instanceId}-history`
const mentionQuery = ref('')
const mentionStart = ref<number | null>(null)
const activeMatch = ref(0)
const preparing = ref(false)
const notice = ref('')

const conversationTurns = computed(() => props.project?.conversation ?? [])
const showHistoryButton = computed(() => conversationTurns.value.length > 0)
const latestTurn = computed(() => conversationTurns.value.at(-1))
const currentTurn = computed(() => conversationTurns.value.find(turn => turn.id === props.workflow?.id))
const visibleTurns = computed(() => {
  if (historyMode.value === 'all') return conversationTurns.value
  const latest = workflowPending.value ? currentTurn.value : latestTurn.value
  return historyMode.value === 'latest' && latest ? [latest] : []
})
const historyExpanded = computed(() => historyMode.value === 'all')
const historyAction = computed(() => {
  if (historyExpanded.value && !collapsed.value) return copy.value.hideHistory
  const detail = props.workflow?.state === 'review' ? copy.value.reviewReady
    : workflowPending.value ? workflowStatus.value : unreadTurn.value ? copy.value.newReply : ''
  return detail ? `${copy.value.showHistory} · ${detail}` : copy.value.showHistory
})
const isFollowingHistory = ref(true)

const projectNodes = computed(() => new Map(props.project?.nodes.map(node => [node.id, node])))
const selectedNode = computed(() => props.selectedId ? projectNodes.value.get(props.selectedId) ?? null : null)
const nodeScope = computed(() => !!selectedNode.value && (props.selectedIds?.length ?? 1) <= 1)
const contextLabel = computed(() => {
  if (task.value) return task.value.title()
  if (nodeScope.value) {
    const status = selectedNode.value?.status
    const detail = status === 'queued' ? (isZh.value ? '排队中' : 'Queued')
      : status === 'running' ? (isZh.value ? '生成中' : 'Generating')
        : status === 'error' ? (isZh.value ? '生成失败' : 'Failed') : ''
    return [nodeTitle(selectedNode.value), detail].filter(Boolean).join(' · ')
  }
  const count = props.selectedIds?.length ?? 0
  return count > 1 ? (isZh.value ? `已选 ${count} 个节点` : `${count} nodes selected`) : copy.value.projectScope
})
const explicitNodes = computed(() => explicitIds.value.filter(id => id !== props.selectedId).map(id => projectNodes.value.get(id)).filter((node): node is CanvasNode => Boolean(node)))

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
  props.project && !preparing.value && !workflowPending.value && (!inputTask.value || inputTask.value.canSend()),
))
const generationModes: CanvasAgentPermission[] = ['review', 'auto']
const permission = computed(() => props.project?.agentPermission ?? DEFAULT_CANVAS_AGENT_PERMISSION)
const languageModelSelection = computed({
  get: () => languageModelValue.value,
  set: (value: string) => {
    languageModelValue.value = value
    emit('language-model', value)
  },
})
const selectedLanguageModel = computed(() => props.languageModels.find(model => model.value === languageModelSelection.value))
const languageProviders = computed(() => providersForModels(props.languageModels))
// Tool permissions start in manual mode for each editor. The project remembers
// its separate media-generation preference, never an execution permission.
const authMode = ref<NonNullable<CanvasAgentRequest['authMode']>>('strict')
const temperature = ref<number | null>(null)
const efforts = ref(new Map<string, { fixed: string; persistent: boolean }>())
const modelPicker = computed(() => {
  const model = selectedLanguageModel.value
  const previous = model && efforts.value.get(model.value)
  const choices = model?.tuning?.choices
  const fixed = previous && (!choices || choices.includes(previous.fixed)) ? previous.fixed : model?.tuning?.active ?? 'max'
  return {
    providers: languageProviders.value,
    activeProviderId: model?.providerId,
    selectedModel: model?.model,
    title: model ? copy.value.agentModel : copy.value.noLanguageModels,
    disabled: preparing.value || inputTask.value?.pending(),
    // Text-only storyboard and review tasks use their own generation service.
    showTuning: !!model && !inputTask.value,
    reasoningStrength: fixed,
    reasoningEffortOptions: choices,
    persistentReasoning: !!choices?.includes('persistent') && previous?.persistent !== false,
    temperature: temperature.value,
    providerDefaultTemperature: model?.providerDefaultTemperature,
  }
})

function changeReasoning (level: string) {
  const model = selectedLanguageModel.value
  if (!model || (model.tuning && !model.tuning.choices.includes(level))) return
  const persistent = level === 'persistent'
  efforts.value.set(model.value, { fixed: persistent ? modelPicker.value.reasoningStrength : level, persistent })
}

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
  if (currentTurn.value && workflowPending.value && historyMode.value !== 'all') historyMode.value = 'latest'
}, { immediate: true })

watch(conversation, element => {
  isFollowingHistory.value = true
  if (element) unreadTurn.value = false
  scrollToEnd(element)
}, { flush: 'post' })

watch([() => latestTurn.value?.reply, () => latestTurn.value?.error, () => props.workflow?.state], ([reply, error, state]) => {
  if ((collapsed.value || historyMode.value === 'hidden') && (reply || error || state === 'review')) unreadTurn.value = true
}, { flush: 'post' })

watch([visibleTurns, workflowStatus], () => {
  if (isFollowingHistory.value) scrollToEnd(conversation.value)
}, { deep: true, flush: 'post' })

watch(
  () => props.languageModels.map(model => model.value).join('\u0000'),
  (_, previous) => {
    if (props.languageModels.some(model => model.value === languageModelValue.value)) return
    const next = props.languageModels[0]?.value ?? ''
    // Wait for the initial catalog before clearing a previously saved choice.
    if (next || previous) languageModelSelection.value = next
  },
  { immediate: true },
)

watch(() => props.languageModel, value => {
  if (props.languageModels.some(model => model.value === value)) languageModelValue.value = value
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
    hasNode(id),
  )
}

watch(
  () => props.selectedId,
  () => { generationModelValue.value = '' },
)

watch(
  () => props.project?.nodes.map(node => node.id).join('\u0000') ?? '',
  () => pruneReferences(),
)

watch(
  () => props.project?.id ?? '',
  () => {
    authMode.value = 'strict'
    efforts.value.clear()
    temperature.value = null
    explicitIds.value = []
    prompt.value = ''
    input.value?.clearAttachments()
    generationModelValue.value = ''
    historyMode.value = 'hidden'
    unreadTurn.value = false
    closeMention()
    notice.value = ''
  },
)

watch(
  () => mentionMatches.value.map(match => match.node.id).join('\u0000'),
  () => {
    activeMatch.value = 0
  },
)

function focusInput() {
  collapsed.value = false
  void nextTick(() => {
    input.value?.focus()
  })
}

watch(task, next => {
  closeMention()
  notice.value = ''
  if (next) void nextTick(() => scrollToEnd(conversation.value))
})

// A tool result is a turn in the same thread. Preserve a user's expanded
// history and keep the next prompt directly below the live result.
watch(assistant.recorded, () => {
  if (!historyExpanded.value) historyMode.value = 'latest'
  if (!collapsed.value) {
    unreadTurn.value = false
    void nextTick(() => scrollToEnd(conversation.value))
  }
})

watch(() => props.workflow?.state, state => {
  if (state !== 'review') return
  collapsed.value = false
  if (!historyExpanded.value) historyMode.value = 'latest'
})

function toggleCollapsed () {
  if (collapsed.value) {
    unreadTurn.value = false
    focusInput()
  } else {
    closeMention()
    collapsed.value = true
  }
}

function escapeTask (event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || pickerOpen.value) return
  if (task.value) task.value.close()
  else if (visibleTurns.value.length) historyMode.value = 'hidden'
  else collapsed.value = true
  event.preventDefault()
}

function toggleHistory() {
  historyMode.value = historyExpanded.value && !collapsed.value ? 'hidden' : 'all'
  collapsed.value = false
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

function onComposerFocusOut(event: FocusEvent) {
  if (pickerOpen.value || root.value?.contains(event.relatedTarget as Node | null)) return
  closeMention()
}

const nodePlaceholder = computed(() => {
  if (!nodeScope.value) return copy.value.placeholder
  const zh = isZh.value
  switch (selectedNode.value?.kind) {
    case 'image': return zh ? '描述画面…' : 'Describe the image…'
    case 'video': return zh ? '描述镜头…' : 'Describe the shot…'
    case 'audio': return zh ? '输入台词…' : 'Enter narration…'
    default: return copy.value.placeholder
  }
})

const nodeGenerationModels = computed(() => {
  if (!nodeScope.value) return []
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
  // Studio puts defaults first for automatic selection. The pickers display
  // the saved order, restricted to models compatible with the current node.
  if (!props.providerOrder) return [...providers.values()]
  return props.providerOrder.flatMap(row => {
    const provider = providers.get(row.id)
    if (!provider) return []
    const available = new Set(provider.models)
    return [{ ...provider, models: row.models.filter(model => available.has(model)) }]
  })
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
  if (inputTask.value) return
  const field = input.value?.textarea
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
  const field = input.value?.textarea
  const start = field?.selectionStart ?? prompt.value.length
  const end = field?.selectionEnd ?? start
  if (start === end && prompt.value.length >= MAX_AGENT_USER_PROMPT_CHARS) return
  prompt.value =
    prompt.value.slice(0, start) +
    '@' +
    prompt.value.slice(end)
  void nextTick(() => {
    const nextField = input.value?.textarea
    if (!nextField) return
    nextField.focus()
    nextField.setSelectionRange(start + 1, start + 1)
    mentionStart.value = start
    mentionQuery.value = ''
    mentionOpen.value = true
    activeMatch.value = 0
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
  const field = input.value?.textarea
  const caret = field?.selectionStart ?? prompt.value.length
  const start = mentionStart.value
  if (start !== null && start >= 0 && start < caret) {
    prompt.value =
      prompt.value.slice(0, start) +
      prompt.value.slice(caret)
  }
  if (nodeScope.value && selectedNode.value?.kind === 'image' &&
    match.node.kind === 'image' && (match.node.src || match.node.assetId)) {
    emit('add-image-reference', match.node.id)
  } else {
    addReference(match.node.id)
  }
  closeMention()
  void nextTick(() => {
    const nextField = input.value?.textarea
    if (!nextField) return
    nextField.focus()
    const nextCaret = Math.min(start ?? nextField.value.length, nextField.value.length)
    nextField.setSelectionRange(nextCaret, nextCaret)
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

// The shared editor handles sending, IME and newlines. Only consume picker shortcuts here.
function onEditorKeydown(event: KeyboardEvent) {
  if (!mentionOpen.value || event.isComposing || event.keyCode === 229) return
  if (!['Escape', 'ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) return
  const match = mentionMatches.value[availableMatchIndex.value]
  if (!match && event.key === 'Tab') {
    closeMention()
    return
  }
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Escape') closeMention(true)
  else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') moveActive(event.key === 'ArrowDown' ? 1 : -1)
  else if (match) chooseMatch(match)
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!root.value?.isConnected) return
  const target = event.target as Node
  if (root.value?.contains(target) || pickerOpen.value) return
  if (mentionOpen.value) closeMention()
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

function prepareContext(project: CanvasProject, graph: ReturnType<typeof buildAgentContext>, scope: CanvasAgentRequest['scope'], documents: AttachedDocument[]) {
  const privateValues = [...new Set(project.nodes.flatMap(node =>
    [node.src, node.assetId].filter((value): value is string => Boolean(value)),
  ))].sort((first, second) => second.length - first.length)
  function clean(value: string, limit: number, multiline = false) {
    for (const privateValue of privateValues) value = value.replaceAll(privateValue, '…')
    return sanitizeCanvasText(value
      .replace(/(["'`])(?:[a-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])(?:(?!\1)[^\r\n])+\1/gi, '…')
      .replace(/\b(?:[a-z][\w+.-]*:\/\/|(?:file|blob|data|studio-img|creative-video|creative-audio):|www\.)[^\s"'<>‹›]+/gi, '…')
      .replace(/(^|[\s("'`=‹])(?:[a-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])[^\s"'`<>‹›]+/gi, '$1…')
      .replace(/(?<![\w.-])(?:[\w.-]+[\\/])+[\w.-]+\.(?:png|jpe?g|webp|gif|avif|svg|mp4|mov|webm|mp3|wav|flac|ogg)\b/gi, '…'), limit, multiline)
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
    attachedDocuments: [] as Array<{ name: string; text: string; excerpt: boolean }>,
  }
  return (imageNodeIds: string[]) => {
    context.attachedImageNodeIds = imageNodeIds
    const serialize = () => JSON.stringify(context)
    const room = () => MAX_CONTEXT_CHARS - serialize().length
    context.explicitReferences = fitContextItems(explicitReferences.map(cleanNode), Math.floor(room() / 2))
    // Treat extracted text like other untrusted canvas data. Budget each document
    // after JSON escaping and leave room for the references' graph relationships.
    for (const file of documents) {
      const budget = Math.floor(room() * .85 / (documents.length - context.attachedDocuments.length)) - 1
      const entry = {
        name: clean(file.name.split(/[\\/]/).pop() ?? '', 120),
        text: clean(file.promptContent, MAX_CONTEXT_CHARS, true),
        excerpt: file.mode === 'excerpt' || file.promptContent.length > MAX_CONTEXT_CHARS,
      }
      while (entry.text && JSON.stringify(entry).length > budget) {
        entry.text = entry.text.slice(0, Math.floor(entry.text.length * .9)).replace(/[\uD800-\uDBFF]$/, '')
        entry.excerpt = true
      }
      if (!entry.text.trim()) return null
      context.attachedDocuments.push(entry)
    }
    const excerpt = context.attachedDocuments.some(item => item.excerpt)
    context.neighbors = fitContextItems(neighbors.map(neighbor => ({
      ...neighbor, node: cleanNode(neighbor.node), relation: clean(neighbor.relation, 120),
    })), Math.floor(room() * .8))
    context.relations = fitContextItems(relations.map(relation => ({ ...relation, role: clean(relation.role, 120) })), room())
    context.truncated ||= excerpt || context.explicitReferences.length < explicitReferences.length ||
      context.neighbors.length < neighbors.length || context.relations.length < relations.length
    return { json: serialize(), excerpt }
  }
}

async function submit() {
  if (preparing.value || workflowPending.value) return
  if (inputTask.value) {
    if (inputTask.value.canSend() && !inputTask.value.disabled()) inputTask.value.submit()
    return
  }
  const project = props.project
  const scope = nodeScope.value ? 'node' : 'project'
  if (!project || (scope === 'node' && !selectedNode.value)) {
    notice.value = project ? copy.value.noSelection : copy.value.noProject
    return
  }
  const { originals, files } = input.value?.getAttachments() ?? { originals: [], files: [] }
  const media = originals.filter(file => /^(?:image|audio|video)\//.test(file.type))
  if (files.some(file => file.mode === 'reference' || !file.promptContent.trim())) {
    notice.value = copy.value.documentError
    return
  }
  if (media.length > MAX_AGENT_EXPLICIT_REFERENCES) {
    notice.value = isZh.value ? `一次最多添加 ${MAX_AGENT_EXPLICIT_REFERENCES} 个媒体文件。` : `Attach up to ${MAX_AGENT_EXPLICIT_REFERENCES} media files at a time.`
    return
  }
  const typedPrompt = prompt.value.slice(0, MAX_AGENT_USER_PROMPT_CHARS).trim()
  const instruction = typedPrompt ||
    (media.length || files.length ? copy.value.attachmentPrompt : '')
  if (!instruction) {
    notice.value = copy.value.promptRequired
    focusInput()
    return
  }

  const selectedId = selectedNode.value?.id
  const selection = props.selectedIds?.slice() ?? []
  const isCurrent = () => !disposed && !inputTask.value && props.project === project && !workflowPending.value &&
    selectedId === selectedNode.value?.id && selection.length === (props.selectedIds?.length ?? 0) &&
    selection.every((id, index) => id === props.selectedIds?.[index])
  const languageModel = selectedLanguageModel.value
  const { reasoningStrength, persistentReasoning, temperature: sampling } = modelPicker.value
  const mode = authMode.value
  closeMention()
  notice.value = ''
  preparing.value = true
  try {
    let importedIds: string[] = []
    if (media.length) {
      const imported = await props.importMedia?.(project.id, media, scope === 'node' ? selectedId : undefined)
      await nextTick()
      if (!isCurrent()) return
      if (!imported || 'error' in imported || imported.ids.length !== media.length || !imported.ids.every(hasNode)) {
        notice.value = imported && 'error' in imported ? imported.error : copy.value.attachmentError
        return
      }
      importedIds = imported.ids
    }
    const imageReferenceIds = props.imageReferences?.map(reference => reference.id) ?? []
    const referencedIds = [...new Set([...importedIds, ...imageReferenceIds, ...(props.selectedIds ?? []), ...explicitIds.value])]
      .filter(id => id !== selectedId && hasNode(id)).slice(0, MAX_AGENT_EXPLICIT_REFERENCES)
    const graph = buildAgentContext(project, selectedId ?? null, referencedIds)
    const requestContext = prepareContext(project, graph, scope, files)
    let visionImages: Array<{ nodeId: string; dataUrl: string }> = []
    const loadImages = props.loadVisionImages
    if (languageModel?.supportsVision && loadImages) {
      const imageIds = new Set(project.nodes.filter(node => node.kind === 'image').map(node => node.id))
      const candidates = [...new Set([
        ...importedIds,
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
    if (!isCurrent()) return
    const context = requestContext(visionImages.map(image => image.nodeId))
    if (!context) {
      notice.value = copy.value.documentError
      return
    }
    const count = media.length + files.length
    const summary = count ? [
      isZh.value ? `${count} 个附件` : `${count} attachment${count === 1 ? '' : 's'}`,
      context.excerpt ? copy.value.documentExcerpt : '',
    ].filter(Boolean).join(' · ') : undefined

    if (project.agentPermission === undefined) emit('agent-permission', permission.value)
    emit('run-agent', {
      id: crypto.randomUUID(),
      projectId: project.id,
      prompt: instruction,
      scope,
      ...(selectedId ? { selectedId } : {}),
      ...(referencedIds.length ? { referencedIds } : {}),
      authMode: mode,
      ...(!typedPrompt ? { approvalIntent: '' } : {}),
      ...(languageModel ? {
        providerId: languageModel.providerId, model: languageModel.model,
        reasoningStrength, persistentReasoning,
        ...(sampling != null && !persistentReasoning ? { temperature: sampling } : {}),
      } : {}),
      context: context.json,
      ...(visionImages.length ? { images: visionImages.map(image => image.dataUrl) } : {}),
    }, summary)
    prompt.value = ''
    input.value?.clearAttachments()
  } catch {
    if (isCurrent()) notice.value = copy.value.attachmentError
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
  assistant.editor.value = focusInput
})

onBeforeUnmount(() => {
  disposed = true
  if (assistant.editor.value === focusInput) assistant.editor.value = null
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})
</script>

<template>
  <div
    ref="root"
    class="creative-canvas-agent agent-main"
    :data-scope="task ? 'task' : nodeScope ? 'node' : 'project'"
    :data-pinned="!!pinned" :data-collapsed="collapsed" :style="style"
    role="region" :aria-label="copy.agent" @keydown.esc.stop="escapeTask"
  >
    <div class="assistant-bar" @mousedown.prevent>
      <UiButton as-child variant="custom"><button type="button" class="assistant-handle"
        :title="copy.move" :aria-label="collapsed ? copy.expand + ' · ' + copy.move : copy.move"
        @click="collapsed && isHandleClick($event) && focusInput()" @pointerdown="startDrag" @pointermove="move"
        @lostpointercapture="endDrag" @keydown="nudge" @dblclick="pinned = null">
        <GripVertical class="grip" /><Sparkles class="assistant-icon" />
        <strong>{{ collapsed ? (isZh ? 'AI 助手' : 'AI') : copy.agent }}</strong>
        <span class="assistant-context" :title="contextLabel">{{ contextLabel }}</span>
      </button></UiButton>
      <span v-if="workflowPending || task?.pending() || preparing" class="assistant-progress" role="status"
        :title="workflowStatus || task?.sendLabel() || copy.preparing">
        <span class="status-dot" aria-hidden="true" />
        {{ workflow?.state === 'review' ? copy.reviewReady : workflowStatus || task?.sendLabel() || copy.preparing }}
      </span>
      <UiButton v-if="task" class="assistant-close-task" type="button" variant="ghost" size="icon-xs"
        :aria-label="copy.closeTask" :title="copy.closeTask" @click="task.close()"><X /></UiButton>
      <UiButton v-if="showHistoryButton" type="button" variant="ghost" size="icon-sm" class="history-trigger"
        :aria-expanded="!collapsed && Boolean(visibleTurns.length)" :aria-controls="visibleTurns.length ? historyId : undefined"
        :aria-label="historyAction" :title="historyAction" @click="toggleHistory">
        <ChevronDown v-if="historyExpanded" aria-hidden="true" />
        <MessageSquare v-else aria-hidden="true" />
        <span v-if="(collapsed || !visibleTurns.length) && (unreadTurn || workflowPending)" class="history-unread"
          :class="{ 'history-review': workflow?.state === 'review' }" aria-hidden="true" />
      </UiButton>
      <UiButton type="button" class="assistant-pin" variant="ghost" size="icon-xs" :aria-pressed="!!pinned"
        :title="pinned ? copy.follow : copy.pin" :aria-label="pinned ? copy.follow : copy.pin" @click="pinned ? pinned = null : pinHere()">
        <Crosshair v-if="pinned" /><Pin v-else />
      </UiButton>
      <UiButton type="button" class="assistant-toggle" variant="ghost" size="icon-xs" :aria-expanded="!collapsed"
        :title="collapsed ? copy.expand : copy.collapse" :aria-label="collapsed ? copy.expand : copy.collapse" @click="toggleCollapsed">
        <ChevronDown v-if="collapsed" /><Minus v-else />
      </UiButton>
    </div>
    <div v-show="!collapsed" class="agent-body">
      <section v-if="visibleTurns.length || task" :id="historyId" class="project-conversation" :class="{ 'with-task': task }"
        :data-history="historyMode" :aria-label="historyExpanded ? copy.history : copy.currentConversation">
        <h3 v-if="historyExpanded" class="log-heading">{{ copy.history }}</h3>
        <div ref="conversation" class="conversation-history" role="log" :aria-label="historyExpanded ? copy.history : copy.currentConversation" tabindex="0"
          @scroll.passive="isFollowingHistory = isNearEnd(conversation)">
          <article v-for="turn in visibleTurns" :key="turn.id" class="conversation-turn">
            <span v-if="turn.scope" class="conversation-scope">{{ scopeLabel(turn.scope) }}</span>
            <CanvasTranscriptTurn class="conversation-entry" :turn="turn" :streaming="turn.id === currentTurn?.id && canStop"
              :focus-label="copy.focusNode" :can-focus-node="hasNode" @focus-node="focusReference" />
          </article>
          <div v-show="task" ref="taskTarget" class="assistant-task" />
        </div>
      </section>

    <CanvasAgentAttention v-if="CanvasAgentAttention && project" :project-id="project.id" :history="task ? null : conversation"
      :todos="workflow?.todos ?? []" :running="workflow?.state === 'planning'" @attention="collapsed = false" />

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

    <div v-if="workflow?.state === 'review'" class="workflow-footer">
      <span class="workflow-status">{{ workflowStatus }}</span>
      <div class="workflow-actions">
        <UiButton type="button" variant="ghost" size="xs" class="workflow-skip" @click="emit('skip-workflow')">{{ copy.keepDrafts }}</UiButton>
        <UiButton type="button" variant="default" size="xs" class="workflow-approve" @click="emit('approve-workflow')">{{ copy.confirm }}</UiButton>
      </div>
    </div>
    <ChatInput
      ref="input" v-model="draft" embedded attachments attachment-policy="canvas" :suspend-attachments="!!inputTask"
      class="agent-composer" role="group" :aria-label="copy.agent"
      :placeholder="inputTask?.placeholder() ?? nodePlaceholder" :input-label="inputTask?.title() ?? copy.promptLabel"
      :send-label="inputTask?.sendLabel() ?? copy.send" :maxlength="inputTask?.maxLength ?? MAX_AGENT_USER_PROMPT_CHARS"
      :is-loading="canStop" :disabled="preparing || inputTask?.disabled()" :send-disabled="!canSubmit"
      :force-expanded="!!task || generationPickerOpen || mentionOpen"
      :model-picker="modelPicker" @select-provider-model="selectLanguageModel"
      @update:reasoning-strength="changeReasoning" @update:temperature="temperature = $event"
      :auth-mode="inputTask ? undefined : authMode" :auth-disabled="!project || preparing || workflowPending"
      @update:auth-mode="authMode = $event" @update:picker-open="composerPickerOpen = $event"
      :mention-controls="mentionListId" :mention-expanded="mentionOpen"
      :mention-active-id="mentionOpen && availableMatchIndex >= 0 ? `${mentionListId}-${availableMatchIndex}` : undefined"
      @update:model-value="syncMentionFromCaret" @editor-click="syncMentionFromCaret"
      @editor-keydown="onEditorKeydown" @focusout="onComposerFocusOut"
      @send="submit" @stop="emit('stop-workflow')"
    >
      <template #context="{ expanded }">
        <slot v-if="expanded && !mentionOpen" name="actions" :mode="task?.mode" :hasTask="!!task" />
        <UiButton v-if="inputTask && !draft && prompt.trim() && latestTurn?.prompt !== prompt.trim() && !inputTask.disabled() && inputTask.maxLength >= prompt.length"
          class="reuse-draft" type="button" variant="ghost" size="xs" @click="draft = prompt; focusInput()">
          {{ isZh ? '带入对话草稿' : 'Use chat draft' }}
        </UiButton>
        <div v-if="expanded && !inputTask && imageReferences?.length" class="node-image-references" role="group" :aria-label="isZh ? '参考图' : 'Reference images'">
          <img v-for="reference in imageReferences" :key="reference.id" :src="reference.src" :alt="reference.title" :title="reference.title" />
        </div>
        <div
          v-if="expanded && !inputTask && (selectedNode || explicitNodes.length)"
          class="context-strip"
          :aria-label="copy.contextBadge"
        >
          <span v-if="selectedNode" class="context-chip current">
            <span class="chip-role">{{ copy.selected }}</span>
            <UiIcon name="target" />
            <span class="chip-title">{{ selectedNode.title }}</span>
            <UiButton v-if="space && !portal" type="button" variant="ghost" size="icon-xs" class="clear-selection"
              :aria-label="isZh ? '取消选择，回到项目对话' : 'Clear selection and return to project chat'"
              :title="isZh ? '回到项目对话' : 'Return to project chat'" @mousedown.prevent @click="emit('clear-selection')"><X /></UiButton>
          </span>
          <span v-if="(selectedIds?.length ?? 0) > 1" class="neighbor-count">{{ selectedIds?.length }} {{ isZh ? '个节点已选中' : 'nodes selected' }}</span>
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
          <div v-if="generationProviders.length" class="node-model">
            <ProviderModelDropdown composer :providers="generationProviders" :active-provider-id="selectedGenerationModel?.providerId"
              :selected-model="selectedGenerationModel?.model" :disabled="preparing"
              :title="copy.generationModel" :automatic-label="copy.agentChooses"
              @update:open="generationPickerOpen = $event" @select="selectGenerationModel" />
          </div>
        </div>
      </template>
      <template #execution-controls>
        <UiButton v-if="!inputTask" type="button" variant="ghost" size="icon-sm" class="mention-trigger"
          :aria-label="mentionOpen ? copy.pickerClose : copy.pickerOpen" :title="copy.mentionTitle"
          :aria-expanded="mentionOpen" :aria-controls="mentionListId" :disabled="!project || preparing"
          @mousedown.prevent @click="mentionOpen ? closeMention(true) : insertMention()">
          @
        </UiButton>
        <span v-else class="assistant-action">{{ inputTask.sendLabel() }}</span>
      </template>
      <template #approval-options>
        <div class="generation-permission" role="group" :aria-label="copy.permission">
          <strong>{{ copy.permission }}</strong>
          <UiButton v-for="mode in generationModes" class="generation-mode" :key="mode" type="button" variant="ghost" size="xs"
            :data-generation="mode" :aria-pressed="permission === mode"
            @click="mode !== permission && emit('agent-permission', mode)">{{ copy[mode] }}</UiButton>
        </div>
      </template>
    </ChatInput>

    <p v-if="notice && !inputTask" class="composer-notice" role="status">
      {{ notice }}
    </p>
    </div>
  </div>
</template>

<style scoped>
.creative-canvas-agent {
  position: absolute;
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: var(--agent-available-height);
  container: assistant / inline-size;
  box-sizing: border-box;
  pointer-events: auto;
  user-select: text;
  -webkit-user-select: text;
  border-radius: 16px;
  border: 1px solid var(--ui-stroke);
  background: var(--ui-floating);
  box-shadow: var(--ui-shadow-floating);
  color: var(--ui-ink);
  font-family: var(--font-ui);
}

.agent-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  border-radius: 0 0 15px 15px;
}

.reuse-draft { margin: 6px 8px 0; color: var(--ui-accent-ink); }
.assistant-bar, .assistant-handle, .assistant-progress { display: flex; align-items: center; min-width: 0; }
.assistant-bar { flex: none; gap: 2px; padding: 3px 6px; user-select: none; -webkit-user-select: none; }
.assistant-bar svg { width: 14px; height: 14px; flex: none; }
.assistant-bar .assistant-handle {
  flex: 1; justify-content: start; gap: 6px; min-height: 28px; padding: 0 3px 0 0;
  border: none; background: transparent; color: var(--ui-ink); font-size: 12px;
  cursor: grab; touch-action: none; white-space: nowrap;
}
.assistant-bar .assistant-handle:active { cursor: grabbing; }
.assistant-handle .grip { color: var(--ui-muted); }
.assistant-handle .assistant-icon, .assistant-pin[aria-pressed="true"] { color: var(--ui-accent-ink); }
.assistant-handle strong { font-weight: 600; }
.assistant-context, .assistant-progress, .assistant-action {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ui-muted); font-size: 11px;
}
.assistant-progress { max-width: 38%; gap: 6px; padding-inline: 4px; }
.assistant-action { flex: none; max-width: 50%; }
.assistant-task { flex: none; min-width: 0; background: var(--ui-field); border-radius: 10px; }
.assistant-task:empty { display: none; }
.assistant-task :deep(button) { font-size: 12px; }
.assistant-task :deep(footer), .assistant-task :deep(.bar.apply) { background: var(--ui-field); }
.agent-body .project-conversation.with-task { max-height: min(470px, calc(var(--agent-available-height, 100vh) * .62)); }
.with-task .conversation-history { gap: 8px; }
.agent-body .agent-composer:not(.is-expanded) :deep(.input-container) { overflow: clip; }
.agent-body .agent-composer :deep(.input-container) { border-radius: 0 0 15px 15px; box-shadow: none; }
.agent-body .agent-composer { border-top: 1px solid var(--ui-stroke); }
.agent-body .composer-notice { padding-bottom: 8px; }
@container assistant (max-width: 300px) {
  .assistant-handle .grip { display: none; }
  .assistant-bar:has(.assistant-progress) .assistant-context { display: none; }
}
.project-conversation {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 5px;
  padding: 8px;
  border-top: 1px solid var(--ui-stroke);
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
.history-trigger { position: relative; align-self: center; }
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
select:focus-visible,
[tabindex='0']:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 2px;
}

.mention-popover {
  border: 1px solid var(--ui-stroke);
  background: color-mix(in srgb, var(--ui-floating) 96%, transparent);
  box-shadow: var(--ui-shadow-floating);
  corner-shape: var(--ui-corner-shape, superellipse(1.5));
}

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

.node-image-references { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 12px 0; }
.node-image-references img { display: block; width: 44px; height: 44px; object-fit: contain; border-radius: 5px; background: var(--ui-field); }

.context-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding: 10px 12px 0;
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

.context-chip .clear-selection { width: 16px; height: 16px; padding: 0; }
.context-chip .clear-selection svg { width: 12px; height: 12px; }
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

.node-model { display: flex; min-width: 0; max-width: min(100%, 210px); margin-left: auto; }
.generation-permission {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 6px 4px 0;
  margin-top: 5px;
  border-top: 1px solid var(--ui-stroke);
}
.generation-permission strong { margin: 0 auto 0 6px; color: var(--ui-muted); font-size: 12px; font-weight: 500; }
.generation-permission button[aria-pressed='true'] { background: var(--app-accent-soft); color: var(--ui-accent-ink); }
.mention-trigger { font-size: 16px; font-weight: 600; }
.mention-trigger[aria-expanded='true'] { color: var(--ui-accent-ink); }

.status-dot {
  display: inline-block;
  border-radius: 50%;
  width: 5px;
  height: 5px;
  background: var(--ui-accent-ink);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-accent-ink) 10%, transparent);
  animation: agent-pulse 1.4s ease-in-out infinite;
}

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

@keyframes agent-pulse {
  50% { opacity: .46; transform: scale(.86); }
}

@media (prefers-reduced-motion: reduce) {
  .status-dot {
    animation: none;
  }
}

</style>
