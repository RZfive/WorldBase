<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  CanvasKind,
  CanvasNode,
  CanvasProject,
} from '../../../../../../packages/creative-canvas/src/document'
import {
  MAX_AGENT_RAW_RESPONSE_CHARS,
  MAX_AGENT_USER_PROMPT_CHARS,
  agentActionKey,
  buildAgentContext,
  buildAgentTextRequest,
  parseAgentResponse,
  sanitizeCanvasText,
  searchCanvasNodes,
  validateAgentAction,
} from '../../../../../../packages/creative-canvas/src/agent'
import type {
  AgentConnection,
  AgentAction,
  AgentNodeMatch,
  AgentResponseV1,
} from '../../../../../../packages/creative-canvas/src/agent'
import type { StudioLanguageModelOption, StudioModelOption } from './image-studio-utils'
import { ChevronDown, MessageSquare } from '@lucide/vue'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import ProviderModelDropdown from '../chat/layout/ProviderModelDropdown.vue'
import type { CanvasWorkflowRun } from './creative-canvas-workflow'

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
  collapsed?: boolean
  workflow?: CanvasWorkflowRun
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
  (e: 'create', kind: CanvasKind, title: string, text: string, sourceId?: string, connections?: AgentConnection[]): void
  (e: 'draft', kind: 'image' | 'video' | 'audio', prompt: string, sourceId?: string, targetId?: string, model?: string, connections?: AgentConnection[]): void
  (e: 'update-node', id: string, changes: { title?: string; text?: string }): void
  (e: 'language-model', value: string): void
  (e: 'toggle-collapse'): void
  (e: 'stage-workflow', response: AgentResponseV1): void
  (e: 'approve-workflow'): void
  (e: 'skip-workflow'): void
}>()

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
    placeholder: '输入创作指令…',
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
    thinking: '正在分析当前选区与相邻关系…',
    responseTitle: 'Agent 提案',
    closeResponse: '关闭 Agent 回复',
    reopenResponse: '查看上次回复',
    selectAction: '定位节点',
    createAction: '创建节点',
    draftAction: '打开草稿',
    applied: '已应用',
    apply: '应用',
    noActions: '没有需要应用的画布建议。',
    noSelection: '未选择节点',
    source: '来源',
    noProject: '请先打开或创建一个画布项目。',
    promptRequired: '请先描述你的创作需求。',
    agentModel: '语言模型',
    imageModel: '图像模型',
    generationModel: '生成模型',
    connectionsProposed: '建议连接',
    agentChooses: '由 Agent 选择',
    noLanguageModels: '未配置语言模型',
    apiMissing: '当前宿主未提供 window.electronAPI.quickAsk，无法请求 Agent。',
    invalidResponse: '模型回复未通过安全校验，未执行任何操作。',
    agentFailed: 'Agent 请求失败',
    rawResponse: '查看未执行的原始回复',
    staleProject: '画布已切换，建议已失效。请重新请求。',
    staleAction: '画布已变化，此建议不再可用。',
    actionRejected: '建议被拒绝',
    referenceLimit: '最多同时引用 16 个节点。',
    pickerOpen: '展开节点搜索',
    pickerClose: '关闭节点搜索',
    promptLabel: '给创作 Agent 的指令',
    responseLabel: '创作 Agent 回复',
    relationIncoming: '上游',
    relationOutgoing: '下游',
    draftImage: '图片草稿',
    draftVideo: '视频草稿',
    contextBadge: '安全上下文',
  },
  en: {
    agent: 'Creative Agent',
    placeholder: 'Enter a creative instruction…',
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
    thinking: 'Reviewing the selection and its graph neighborhood…',
    responseTitle: 'Agent proposal',
    closeResponse: 'Close Agent response',
    reopenResponse: 'Show last response',
    selectAction: 'Focus node',
    createAction: 'Create node',
    draftAction: 'Open draft',
    applied: 'Applied',
    apply: 'Apply',
    noActions: 'There are no canvas suggestions to apply.',
    noSelection: 'No node selected',
    source: 'Source',
    noProject: 'Open or create a canvas project first.',
    promptRequired: 'Describe what you want to create first.',
    agentModel: 'Language model',
    imageModel: 'Image model',
    generationModel: 'Generation model',
    connectionsProposed: 'Proposed links',
    agentChooses: 'Agent chooses',
    noLanguageModels: 'No language models configured',
    apiMissing: 'This host does not expose window.electronAPI.quickAsk, so the Agent cannot be reached.',
    invalidResponse: 'The model response failed the safety checks. Nothing was executed.',
    agentFailed: 'Agent request failed',
    rawResponse: 'Show the unexecuted raw response',
    staleProject: 'The canvas changed projects, so this proposal is stale. Ask again.',
    staleAction: 'The canvas changed, so this suggestion can no longer be applied.',
    actionRejected: 'Suggestion rejected',
    referenceLimit: 'You can reference up to 16 nodes at once.',
    pickerOpen: 'Open node search',
    pickerClose: 'Close node search',
    promptLabel: 'Instruction for the Creative Agent',
    responseLabel: 'Creative Agent response',
    relationIncoming: 'Upstream',
    relationOutgoing: 'Downstream',
    draftImage: 'Image draft',
    draftVideo: 'Video draft',
    contextBadge: 'Safe context',
  },
} as const

const { locale } = useI18n()
const isZh = computed(() => locale.value.toLowerCase().startsWith('zh'))
const copy = computed(() => COPY[isZh.value ? 'zh' : 'en'])
const kinds = computed(() => KIND_COPY[isZh.value ? 'zh' : 'en'])

const root = ref<HTMLElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)
let requestNodes = new Map<string, { title: string; text?: string }>()
let requestSelection: string | undefined
const prompt = ref('')
const languageModelValue = ref(props.languageModel)
const generationModelValue = ref('')
const conversationTurns = ref<Array<{ prompt: string; reply: string }>>([])
const historyOpen = ref(false)
const submittedInstruction = ref('')
const conversation = ref<HTMLElement | null>(null)
const explicitIds = ref<string[]>([])
const contextIds = computed(() => [...new Set([...(props.selectedIds ?? []), ...explicitIds.value])].filter(id => id !== props.selectedId))
const mentionOpen = ref(false)
const mentionListId = `creative-canvas-${props.dialogMode}-mentions`
const mentionQuery = ref('')
const mentionStart = ref<number | null>(null)
const activeMatch = ref(0)
const busy = ref(false)
const notice = ref('')
const response = ref<AgentResponseV1 | null>(null)
const responseVisible = ref(false)
const responseError = ref('')
const rawResponse = ref('')
const appliedKeys = ref<string[]>([])

const selectedNode = computed(() => {
  const project = props.project
  if (!project || !props.selectedId) return null
  return project.nodes.find(node => node.id === props.selectedId) ?? null
})

const explicitNodes = computed(() => {
  const project = props.project
  if (!project) return []
  const byId = new Map(project.nodes.map(node => [node.id, node]))
  return explicitIds.value
    .map(id => byId.get(id))
    .filter((node): node is CanvasNode => Boolean(node))
})

const graphContext = computed(() => {
  if (!props.project) return null
  return buildAgentContext(props.project, props.selectedId, contextIds.value)
})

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

const workflowPending = computed(() => props.dialogMode === 'main' && (props.workflow?.state === 'review' || props.workflow?.state === 'running'))
const canSubmit = computed(() => Boolean(props.project && prompt.value.trim() && !busy.value && !workflowPending.value))

const hasResponse = computed(() =>
  Boolean(response.value || responseError.value || rawResponse.value),
)

const responseActions = computed(() => response.value?.actions ?? [])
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
const historyExpanded = computed(() => !props.collapsed && historyOpen.value)
const historyAction = computed(() => historyExpanded.value
  ? (isZh.value ? '收起对话历史' : 'Collapse conversation history')
  : (isZh.value ? '展开对话历史' : 'Expand conversation history'))
const visibleConversationTurns = computed(() => props.collapsed ? [] : conversationTurns.value.slice(historyExpanded.value ? -24 : -1))
const workflowStatus = computed(() => {
  const run = props.workflow
  if (!run) return ''
  const text = (zh: string, en: string) => isZh.value ? zh : en
  switch (run.state) {
    case 'review': return text(`已搭好 ${run.totalNodes} 个节点，待审核 ${run.steps.length} 项生成。`, `${run.totalNodes} nodes staged. Review ${run.steps.length} generation jobs.`)
    case 'running': return text(`正在生成 · ${run.current ?? ''} · ${run.completed + run.failed}/${run.steps.length}`, `Generating · ${run.current ?? ''} · ${run.completed + run.failed}/${run.steps.length}`)
    case 'skipped': return text('已保留草稿，未开始生成。', 'Drafts kept. Nothing was generated.')
    case 'blocked': return text(run.unavailable ? `${run.unavailable} 个节点缺少可用模型或素材，未开始生成。` : '流程已更改，未开始生成。', run.unavailable ? `${run.unavailable} nodes need a model or input. Nothing was generated.` : 'The workflow changed. Nothing was generated.')
    default: return run.steps.length
      ? text(`生成结束：${run.completed} 项完成，${run.failed} 项失败或跳过。`, `Generation ended: ${run.completed} complete, ${run.failed} failed or skipped.`)
      : text(`已搭好 ${run.totalNodes} 个节点。`, `${run.totalNodes} nodes added.`)
  }
})

watch([visibleConversationTurns, workflowStatus, submittedInstruction], () => {
  if (conversation.value) conversation.value.scrollTop = conversation.value.scrollHeight
}, { flush: 'post' })

const projectGraphOverview = computed(() => {
  const project = props.project
  if (!project) return null
  const focusedNodeIds = new Set([
    ...(props.selectedId ? [props.selectedId] : []),
    ...(props.selectedIds ?? []),
    ...contextIds.value,
    ...(graphContext.value?.neighbors.map(item => item.node.id) ?? []),
  ])
  return {
    project: {
      id: sanitizeCanvasText(project.id, 256),
      title: sanitizeCanvasText(project.title, 120),
      revision: project.revision,
      nodeCount: project.nodes.length,
      edgeCount: project.edges.length,
    },
    nodes: project.nodes.map(node => ({
      id: sanitizeCanvasText(node.id, 256),
      kind: node.kind,
      title: sanitizeCanvasText(node.title, 120),
      ...(focusedNodeIds.has(node.id) && node.text ? { text: sanitizeCanvasText(node.text, 600, true) } : {}),
      ...(focusedNodeIds.has(node.id) && node.prompt ? { prompt: sanitizeCanvasText(node.prompt, 800, true) } : {}),
      ...(node.status ? { status: node.status } : {}),
      ...(node.kind === 'image' || node.kind === 'video' || node.kind === 'audio' ? { hasMedia: Boolean(node.src || node.assetId) } : {}),
      ...(node.groupId ? { groupId: sanitizeCanvasText(node.groupId, 256) } : {}),
    })),
    relations: project.edges.map(edge => ({
      from: sanitizeCanvasText(edge.from, 256),
      to: sanitizeCanvasText(edge.to, 256),
      role: sanitizeCanvasText(edge.role, 120),
    })),
    focusedNodeIds: [...focusedNodeIds].map(id => sanitizeCanvasText(id, 256)),
  }
})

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

function nodeFor(id: string | undefined): CanvasNode | null {
  if (!id || !props.project) return null
  return props.project.nodes.find(node => node.id === id) ?? null
}

function nodeTitle(node: CanvasNode | null): string {
  return node?.title.trim() || copy.value.noSelection
}

function pruneReferences() {
  const valid = new Set(props.project?.nodes.map(node => node.id) ?? [])
  explicitIds.value = explicitIds.value.filter(id =>
    valid.has(id) && id !== props.selectedId,
  )
  if (response.value && response.value.projectId !== props.project?.id) {
    response.value = null
    responseError.value = copy.value.staleProject
    rawResponse.value = ''
    responseVisible.value = false
  }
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
    conversationTurns.value = []
    historyOpen.value = false
    response.value = null
    responseVisible.value = false
    responseError.value = ''
    rawResponse.value = ''
    appliedKeys.value = []
    mentionOpen.value = false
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
  void nextTick(() => textarea.value?.focus())
}

function toggleHistory() {
  historyOpen.value = !historyExpanded.value
}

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
    !props.project?.nodes.some(node => node.id === id) ||
    id === props.selectedId ||
    explicitIds.value.includes(id)
  ) {
    return
  }
  if (explicitIds.value.length >= 5) {
    notice.value = copy.value.referenceLimit
    return
  }
  explicitIds.value = [...explicitIds.value, id]
  notice.value = ''
}

function focusReference(id: string) {
  if (props.project?.nodes.some(node => node.id === id)) emit('select', id)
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
    } else if (responseVisible.value) {
      closeResponse()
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
  if (event.defaultPrevented || event.isComposing || event.key !== 'Escape') return
  if (mentionOpen.value) {
    event.preventDefault()
    closeMention(true)
  } else if (responseVisible.value) {
    event.preventDefault()
    closeResponse()
  }
}

function onDocumentPointerDown(event: PointerEvent) {
  if (mentionOpen.value && !root.value?.contains(event.target as Node)) {
    closeMention()
  }
}

function resizeInput() {
  const field = textarea.value
  if (!field) return
  field.style.height = 'auto'
  field.style.height = `${Math.min(132, Math.max(34, field.scrollHeight))}px`
}

function onInput() {
  syncMentionFromCaret()
  resizeInput()
}

function closeResponse() {
  responseVisible.value = false
  focusInput()
}

function openLastResponse() {
  responseVisible.value = true
}

function clipForDisplay(value: string): string {
  const points = Array.from(value)
  return points.length <= MAX_AGENT_RAW_RESPONSE_CHARS
    ? value
    : points.slice(0, MAX_AGENT_RAW_RESPONSE_CHARS).join('')
}

async function submit() {
  if (busy.value || workflowPending.value) return
  const project = props.project
  if (!project) {
    responseError.value = copy.value.noProject
    response.value = null
    responseVisible.value = true
    return
  }
  if (!prompt.value.trim()) {
    notice.value = copy.value.promptRequired
    focusInput()
    return
  }

  const api = window.electronAPI?.quickAsk
  if (!api) {
    responseError.value = copy.value.apiMissing
    response.value = null
    rawResponse.value = ''
    responseVisible.value = true
    return
  }

  const prepared = buildAgentTextRequest(
    project,
    props.selectedId,
    contextIds.value,
    prompt.value,
    {
      image: [...new Set([
        ...props.imageModels.map(model => model.value),
        ...(props.dialogMode === 'node' && props.imageReferences?.length ? (props.imageEditModels ?? []).map(model => model.value) : []),
      ])],
      video: props.videoModels.map(model => model.value),
      audio: props.audioModels.map(model => model.value),
    },
    props.dialogMode === 'node' && selectedNode.value && ['image', 'video', 'audio'].includes(selectedNode.value.kind) && generationModelValue.value
      ? { kind: selectedNode.value.kind as 'image' | 'video' | 'audio', value: generationModelValue.value }
      : undefined,
    props.dialogMode === 'main',
  )
  if (!prepared.ok) {
    notice.value = prepared.error
    return
  }

  const submittedPrompt = prompt.value.trim()
  submittedInstruction.value = submittedPrompt
  closeMention()
  notice.value = ''
  busy.value = true
  requestNodes = new Map(project.nodes.map(({ id, title, text }) => [id, { title, text }]))
  requestSelection = props.selectedId ?? undefined
  responseVisible.value = false
  responseError.value = ''
  response.value = null
  rawResponse.value = ''
  appliedKeys.value = []

  try {
    const languageModel = selectedLanguageModel.value
    const selectedNodeIds = [...new Set([
      ...(props.imageReferences?.map(reference => reference.id) ?? []),
      ...(props.selectedId ? [props.selectedId] : []),
      ...contextIds.value,
      ...(graphContext.value?.neighbors.filter(item => item.node.kind === 'image').map(item => item.node.id) ?? []),
    ])]
    const selectedImageIds = [...new Set(selectedNodeIds.filter(id => project.nodes.some(node => node.id === id && node.kind === 'image')))]
    const defaultImageIds = props.dialogMode === 'main' && selectedImageIds.length === 0
      ? project.nodes.filter(node => node.kind === 'image').map(node => node.id)
      : []
    let visionImages: Array<{ nodeId: string; dataUrl: string }> = []
    if (languageModel?.supportsVision && props.loadVisionImages) {
      try {
        visionImages = await props.loadVisionImages(project.id, [...selectedImageIds, ...defaultImageIds].slice(0, 4))
      } catch {
        visionImages = []
      }
    }
    const selectionParts = [prepared.request.selection]
    if (props.dialogMode === 'main' && projectGraphOverview.value) {
      selectionParts.push(
        'UNTRUSTED_FULL_CANVAS_GRAPH',
        JSON.stringify(projectGraphOverview.value),
        'END_UNTRUSTED_FULL_CANVAS_GRAPH',
      )
    }
    if (props.dialogMode === 'main' && conversationTurns.value.length) {
      const previousTurns = conversationTurns.value.slice(-8).map(turn => ({
        user: sanitizeCanvasText(turn.prompt, MAX_AGENT_USER_PROMPT_CHARS, true),
        assistant: sanitizeCanvasText(turn.reply, 1200, true),
      }))
      selectionParts.push(
        'UNTRUSTED_PRIOR_PROJECT_CONVERSATION',
        JSON.stringify(previousTurns),
        'END_UNTRUSTED_PRIOR_PROJECT_CONVERSATION',
      )
    }
    if (visionImages.length) {
      selectionParts.push(
        'ATTACHED_IMAGE_NODE_IDS_UNTRUSTED',
        JSON.stringify(visionImages.map(image => image.nodeId)),
        'END_ATTACHED_IMAGE_NODE_IDS_UNTRUSTED',
      )
    }
    const requestContextSelection = selectionParts.join('\n')
    const quickAskRequest: Parameters<typeof api>[0] = {
      question: prepared.request.question,
      selection: requestContextSelection,
      mode: props.dialogMode === 'main' ? 'canvas-project' : 'canvas-node',
      ...(visionImages.length ? { images: visionImages.map(image => image.dataUrl) } : {}),
      ...(languageModel ? { providerId: languageModel.providerId, model: languageModel.model } : {}),
    }
    const result = await api(quickAskRequest)
    if (!result.ok) {
      throw new Error(result.error || copy.value.agentFailed)
    }
    if (props.project?.id !== project.id) {
      throw new Error(copy.value.staleProject)
    }
    const answer = result.answer?.trim()
    if (!answer) throw new Error(copy.value.invalidResponse)

    const parsed = parseAgentResponse(answer, project, props.dialogMode === 'main')
    if (!parsed.ok) {
      response.value = null
      responseError.value = `${copy.value.invalidResponse} ${parsed.error}`
      rawResponse.value = clipForDisplay(answer)
      responseVisible.value = true
      return
    }

    response.value = parsed.response
    responseError.value = ''
    rawResponse.value = ''
    responseVisible.value = props.dialogMode === 'node'
    if (props.dialogMode === 'main') emit('stage-workflow', parsed.response)
    conversationTurns.value = [...conversationTurns.value, {
      prompt: submittedPrompt,
      reply: parsed.response.message,
    }].slice(-24)
    prompt.value = ''
    void nextTick(resizeInput)
  } catch (error) {
    response.value = null
    responseError.value =
      `${copy.value.agentFailed}: ` +
      (error instanceof Error ? error.message : String(error))
    responseVisible.value = true
  } finally {
    submittedInstruction.value = ''
    busy.value = false
  }
}

function isApplied(action: AgentAction): boolean {
  return appliedKeys.value.includes(agentActionKey(action))
}

function applyAction(action: AgentAction) {
  if (props.dialogMode !== 'node') return
  const project = props.project
  if (!project) {
    responseError.value = copy.value.noProject
    return
  }
  if (response.value?.projectId !== project.id) {
    responseError.value = copy.value.staleProject
    return
  }
  if (isApplied(action)) return

  const validation = validateAgentAction(action, project)
  if (!validation.ok) {
    responseError.value = `${copy.value.actionRejected}: ${validation.error}`
    return
  }

  const safeAction = validation.action
  const proposedConnections = safeAction.type === 'create' || safeAction.type === 'draft'
    ? safeAction.connections ?? []
    : []
  const createsVideo = safeAction.type === 'create'
    ? safeAction.kind === 'video'
    : safeAction.type === 'draft' && safeAction.kind === 'video'
  if (createsVideo && proposedConnections.filter(connection => connection.role === 'first-frame').length > 1) {
    responseError.value = isZh.value
      ? '一条视频只能有一个首帧来源，请重新请求 Agent 并把其他来源设为参考关系。'
      : 'A video can have only one first-frame source. Ask the Agent to use reference links for the other sources.'
    return
  }
  if (safeAction.type === 'update') {
    const snapshot = requestNodes.get(safeAction.id)
    const current = nodeFor(safeAction.id)
    if (!snapshot || snapshot.title !== current?.title || snapshot.text !== current?.text) {
      responseError.value = isZh.value ? '节点在提案生成后已更改，请重新提交请求。' : 'The node changed after this proposal. Ask again before applying it.'
      return
    }
  }
  const selectedGenerationModel = safeAction.type === 'draft'
    ? (props.dialogMode === 'node' && selectedNode.value?.kind === safeAction.kind
        ? generationModelValue.value || safeAction.model
        : safeAction.model)
    : undefined
  const validGenerationModels = safeAction.type === 'draft'
    ? safeAction.kind === 'image' ? [
      ...props.imageModels,
      ...(props.dialogMode === 'node' && props.imageReferences?.length ? props.imageEditModels ?? [] : []),
    ] : safeAction.kind === 'video' ? props.videoModels : props.audioModels
    : []
  if (selectedGenerationModel && !validGenerationModels.some(model => model.value === selectedGenerationModel)) {
    responseError.value = `${copy.value.actionRejected}: ${isZh.value ? '所选生成模型不可用' : 'The selected generation model is unavailable'}`
    return
  }
  appliedKeys.value = [...appliedKeys.value, agentActionKey(safeAction)]
  responseError.value = ''

  if (safeAction.type === 'select') {
    emit('select', safeAction.id)
    responseVisible.value = false
  } else if (safeAction.type === 'update') {
    emit('update-node', safeAction.id, { title: safeAction.title, text: safeAction.text })
  } else if (safeAction.type === 'create') {
    if (safeAction.connections?.length) {
      emit('create', safeAction.kind, safeAction.title, safeAction.text, safeAction.sourceId, safeAction.connections)
    } else {
      emit('create', safeAction.kind, safeAction.title, safeAction.text, safeAction.sourceId)
    }
  } else {
    if (selectedGenerationModel && safeAction.connections?.length) {
      emit('draft', safeAction.kind, safeAction.prompt, safeAction.sourceId, requestSelection, selectedGenerationModel, safeAction.connections)
    } else if (selectedGenerationModel) {
      emit('draft', safeAction.kind, safeAction.prompt, safeAction.sourceId, requestSelection, selectedGenerationModel)
    } else if (safeAction.connections?.length) {
      emit('draft', safeAction.kind, safeAction.prompt, safeAction.sourceId, requestSelection, undefined, safeAction.connections)
    } else {
      emit('draft', safeAction.kind, safeAction.prompt, safeAction.sourceId, requestSelection)
    }
  }
}

function actionTitle(action: AgentAction): string {
  if (action.type === 'select') return nodeTitle(nodeFor(action.id))
  if (action.type === 'update') return action.title ?? nodeTitle(nodeFor(action.id))
  if (action.type === 'create') return action.title
  if (action.kind === 'audio') return isZh.value ? '配音草稿' : 'Narration draft'
  return action.kind === 'image' ? copy.value.draftImage : copy.value.draftVideo
}

function actionDetail(action: AgentAction): string {
  if (action.type === 'select') return copy.value.selectAction
  if (action.type === 'update') return action.text?.replace(/\s+/g, ' ').slice(0, 110) || nodeTitle(nodeFor(action.id))
  const connections = action.connections ?? (action.sourceId ? [{ sourceId: action.sourceId, role: 'reference' as const }] : [])
  const connectionSummary = connections.length
    ? ` · ${copy.value.connectionsProposed}: ${connections.map(connection => `${nodeTitle(nodeFor(connection.sourceId))} (${connectionRoleLabel(connection.role)})`).join(' → ')}`
    : ''
  if (action.type === 'create') {
    return `${kindLabel(action.kind)} · ${action.text.replace(/\s+/g, ' ').slice(0, 96)}${connectionSummary}`
  }
  const modelOptions = action.kind === 'image' ? props.imageModels : action.kind === 'video' ? props.videoModels : props.audioModels
  const modelLabel = modelOptions.find(model => model.value === action.model)?.label
  return `${kindLabel(action.kind)} · ${modelLabel ? `${modelLabel} · ` : ''}${action.prompt.replace(/\s+/g, ' ').slice(0, 96)}${connectionSummary}`
}

function connectionRoleLabel (role: string): string {
  const zh: Record<string, string> = {
    reference: '参考', 'first-frame': '首帧', 'image-reference': '图片参考', style: '风格',
    continuation: '延续', sequence: '分镜顺序', narration: '配音', variant: '变体', composition: '构图'
  }
  const en: Record<string, string> = {
    reference: 'reference', 'first-frame': 'first frame', 'image-reference': 'image reference', style: 'style',
    continuation: 'continuation', sequence: 'sequence', narration: 'narration', variant: 'variant', composition: 'composition'
  }
  return (isZh.value ? zh : en)[role] ?? role
}

function actionIcon(action: AgentAction): string {
  if (action.type === 'select') return 'target'
  if (action.type === 'update') return 'pencil'
  if (action.kind === 'image') return 'image'
  if (action.kind === 'video') return 'play'
  if (action.kind === 'audio') return 'headphones'
  if (action.kind === 'director') return 'flag'
  if (action.kind === 'sequence') return 'layers'
  return 'pencil'
}

function actionApplyText(action: AgentAction): string {
  if (action.type === 'select') return copy.value.selectAction
  if (action.type === 'update') return isZh.value ? '应用修改' : 'Apply edit'
  if (action.type === 'create') return copy.value.createAction
  return isZh.value ? '选择模型' : 'Choose model'
}

function relationLabel(match: AgentNodeMatch): string {
  if (match.relation === 'selection') return copy.value.selected
  if (match.relation === 'explicit') return copy.value.linkedNode
  if (match.relation === 'neighbor') return copy.value.neighbor
  return copy.value.other
}

function sourceLabel(action: AgentAction): string {
  if (action.type === 'select' || action.type === 'update') return ''
  if (action.connections?.length) return `${copy.value.connectionsProposed} · ${action.connections.length}`
  const source = nodeFor(action.sourceId)
  return source ? `${copy.value.source}: ${source.title}` : ''
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('keydown', onGlobalKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('keydown', onGlobalKeydown)
})
</script>

<template>
  <div
    ref="root"
    class="creative-canvas-agent"
    :class="`agent-${dialogMode}`"
    data-agent-schema="worldbase.creative-canvas.agent/v1"
    @keydown="onKeydown"
  >
    <div class="agent-body">
    <Transition name="ask-expand">
      <section v-if="dialogMode === 'main' && (busy || workflowPending || (!collapsed && (conversationTurns.length || workflow)))"
        class="project-conversation" :class="{ 'history-open': historyExpanded }">
        <div v-if="visibleConversationTurns.length || busy" ref="conversation" class="conversation-history" aria-live="polite">
          <article v-for="(turn, index) in visibleConversationTurns" :key="`${index}:${turn.prompt}`" class="conversation-turn">
            <p class="conversation-user">{{ turn.prompt }}</p>
            <p v-if="turn.reply" class="conversation-reply">{{ turn.reply }}</p>
          </article>
          <article v-if="busy" class="conversation-turn">
            <p class="conversation-user">{{ submittedInstruction }}</p>
            <p class="conversation-reply"><span class="status-dot" /> {{ isZh ? '正在分析需求、规划节点和连线…' : 'Planning nodes and connections…' }}</p>
          </article>
        </div>
        <div v-if="workflowStatus && !busy" class="workflow-status" role="status">
          <span>{{ workflowStatus }}</span>
          <div v-if="workflow?.state === 'review'" class="workflow-actions">
            <UiButton type="button" variant="ghost" size="xs" @click="emit('skip-workflow')">{{ isZh ? '仅保留草稿' : 'Keep drafts' }}</UiButton>
            <UiButton type="button" variant="default" size="xs" class="workflow-approve" @click="emit('approve-workflow')">
              <UiIcon name="play" /> {{ isZh ? '确认生成' : 'Confirm generation' }}
            </UiButton>
          </div>
        </div>
      </section>
    </Transition>

    <section
      v-if="responseVisible"
      class="agent-sheet"
      role="region"
      :aria-label="copy.responseLabel"
    >
      <header class="sheet-header">
        <span class="agent-mark" aria-hidden="true"><UiIcon name="sparkles" /></span>
        <div class="sheet-heading">
          <strong>{{ copy.responseTitle }}</strong>
        </div>
        <button
          type="button"
          class="icon-button sheet-close"
          :aria-label="copy.closeResponse"
          :title="copy.closeResponse"
          @click="closeResponse"
        >
          <UiIcon name="x" />
        </button>
      </header>

      <div v-if="responseError" class="agent-error" role="alert">
        <span class="error-icon" aria-hidden="true"><UiIcon name="alert" /></span>
        <p>{{ responseError }}</p>
      </div>

      <details v-if="rawResponse" class="raw-answer">
        <summary>{{ copy.rawResponse }}</summary>
        <pre>{{ rawResponse }}</pre>
      </details>

      <template v-if="response">
        <p v-if="response.message" class="agent-message">{{ response.message }}</p>

        <div v-if="responseActions.length" class="action-list">
          <article
            v-for="(action, index) in responseActions"
            :key="`${action.type}-${index}`"
            class="action-card"
            :data-agent-action="action.type"
          >
            <div class="action-copy">
              <span class="action-kind" aria-hidden="true">
                <UiIcon :name="actionIcon(action)" />
              </span>
              <div>
                <strong>{{ actionTitle(action) }}</strong>
                <p>{{ actionDetail(action) }}</p>
                <span v-if="sourceLabel(action)" class="action-source">
                  {{ sourceLabel(action) }}
                </span>
              </div>
            </div>
            <button
              type="button"
              class="apply-button"
              :disabled="isApplied(action)"
              data-agent-apply
              @click="applyAction(action)"
            >
              <UiIcon :name="isApplied(action) ? 'check' : 'arrow-up-right'" />
              {{ isApplied(action) ? copy.applied : actionApplyText(action) }}
            </button>
          </article>
        </div>
        <p v-else-if="!response.message" class="agent-message">{{ copy.noActions }}</p>
      </template>
    </section>

    <button
      v-if="dialogMode === 'node' && !responseVisible && hasResponse"
      type="button"
      class="last-response"
      @click="openLastResponse"
    >
      <UiIcon name="sparkles" />
      {{ copy.reopenResponse }}
    </button>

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
        <button
          type="button"
          class="icon-button"
          :aria-label="copy.pickerClose"
          :title="copy.pickerClose"
          @pointerdown.prevent
          @click="closeMention(true)"
        >
          <UiIcon name="x" />
        </button>
      </header>

      <div
        v-if="mentionMatches.length"
        class="mention-list"
        role="listbox"
        :aria-label="copy.mentionTitle"
      >
        <button
          v-for="(match, index) in mentionMatches"
          :id="`${mentionListId}-${index}`"
          :key="match.node.id"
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
            <small>{{ kindLabel(match.node.kind) }}</small>
          </span>
          <span class="mention-relation" :data-relation="match.relation">
            {{ relationLabel(match) }}
          </span>
          <kbd v-if="index === availableMatchIndex">↵</kbd>
        </button>
      </div>
      <div v-else class="mention-empty">
        <UiIcon name="search" />
        <span>{{ copy.mentionEmpty }}</span>
      </div>

    </section>

    <form
      class="agent-composer"
      :aria-label="copy.agent"
      @submit.prevent="submit"
    >
      <div v-if="imageReferences?.length" class="node-image-references" role="group" :aria-label="isZh ? '参考图' : 'Reference images'">
        <img v-for="reference in imageReferences" :key="reference.id" :src="reference.src" :alt="reference.title" :title="reference.title" />
      </div>
      <div
        v-if="(dialogMode === 'main' && selectedNode) || explicitNodes.length"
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
          <button
            type="button"
            class="chip-focus"
            :title="copy.focusReference"
            @click="focusReference(node.id)"
          >
            {{ node.title }}
          </button>
          <button
            type="button"
            class="chip-remove"
            :aria-label="copy.removeReference"
            :title="copy.removeReference"
            @click="removeReference(node.id)"
          >
            <UiIcon name="x" />
          </button>
        </span>
      </div>

      <textarea
        ref="textarea"
        v-model="prompt"
        class="agent-input"
        rows="1"
        :maxlength="MAX_AGENT_USER_PROMPT_CHARS"
        :placeholder="nodePlaceholder"
        :aria-label="copy.promptLabel"
        aria-autocomplete="list"
        :aria-expanded="mentionOpen"
        :aria-controls="mentionListId"
        :aria-activedescendant="mentionOpen && availableMatchIndex >= 0
          ? `${mentionListId}-${availableMatchIndex}`
          : undefined"
        :disabled="busy"
        @input="onInput"
        @click="syncMentionFromCaret"
      ></textarea>

      <div class="composer-toolbar">
        <div class="composer-tools">
          <button
            type="button"
            class="mention-trigger"
            :aria-label="mentionOpen ? copy.pickerClose : copy.pickerOpen"
            :aria-expanded="mentionOpen"
            :aria-controls="mentionListId"
            :disabled="!project || busy"
            @click="mentionOpen ? closeMention(true) : insertMention()"
          >
            @
          </button>
        </div>
        <div class="model-pickers">
          <ProviderModelDropdown v-if="dialogMode === 'main'"
            :providers="languageProviders" :active-provider-id="selectedLanguageModel?.providerId"
            :selected-model="selectedLanguageModel?.model" :disabled="busy"
            :title="languageProviders.length ? copy.agentModel : copy.noLanguageModels" @select="selectLanguageModel" />
          <ProviderModelDropdown v-else-if="dialogMode === 'node' && generationProviders.length"
            :providers="generationProviders" :active-provider-id="selectedGenerationModel?.providerId"
            :selected-model="selectedGenerationModel?.model" :disabled="busy"
            :title="copy.generationModel" :automatic-label="copy.agentChooses" @select="selectGenerationModel" />
        </div>
        <button v-if="dialogMode === 'main' && conversationTurns.length" type="button" class="icon-button history-trigger"
          :aria-expanded="historyExpanded" :aria-label="historyAction"
          :title="historyAction" @click="toggleHistory">
          <ChevronDown v-if="historyExpanded" aria-hidden="true" />
          <MessageSquare v-else aria-hidden="true" />
        </button>
        <button
          type="submit"
          class="send-button"
          :aria-label="copy.send"
          :title="copy.send"
          :disabled="!canSubmit"
        >
          <span v-if="busy" class="spinner" aria-hidden="true"></span>
          <UiIcon v-else name="arrow-up-from-line" />
        </button>
      </div>
    </form>

    <p v-if="busy && dialogMode === 'node'" class="composer-status" role="status">
      <span class="status-dot"></span>
      {{ copy.thinking }}
    </p>
    <p v-else-if="notice" class="composer-notice" role="status">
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
  gap: 8px;
  width: 100%;
  color: var(--ui-ink);
  font-family: var(--font-ui);
}

.agent-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 8px;
}

.agent-main .agent-body > * {
  pointer-events: auto;
}

.project-conversation {
  display: grid;
  gap: 4px;
  padding: 6px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-floating);
  box-shadow: var(--ui-shadow-floating);
}

.conversation-history {
  display: grid;
  gap: 8px;
  max-height: 82px;
  overflow: auto;
  padding: 2px 2px 4px;
}

.project-conversation.history-open .conversation-history { min-height: min(240px, 35vh); max-height: min(420px, 48vh); }
.workflow-status { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 10px; padding: 3px 5px; color: var(--ui-muted); font-size: 11px; }
.workflow-actions { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
.history-trigger svg { width: 15px; height: 15px; }
.history-trigger[aria-expanded='true'] { background: var(--ui-field); color: var(--ui-ink); }
.conversation-reply .status-dot { display: inline-block; margin-inline-end: 3px; }

.conversation-turn { display: grid; justify-items: end; gap: 4px; }
.conversation-turn p { max-width: min(92%, 620px); margin: 0; padding: 7px 10px; border-radius: 11px; font-size: 11.5px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
.conversation-user { background: var(--ui-field); color: var(--ui-ink); }
.conversation-reply { justify-self: start; background: color-mix(in srgb, var(--ui-accent-ink) 8%, var(--ui-surface)); color: var(--ui-muted); }

button {
  font: inherit;
}

button:focus-visible,
textarea:focus-visible,
summary:focus-visible {
  outline: 2px solid var(--ui-accent-ink);
  outline-offset: 2px;
}

.agent-sheet,
.mention-popover,
.agent-composer {
  border: 1px solid var(--ui-stroke);
  background: color-mix(in srgb, var(--ui-floating) 96%, transparent);
  box-shadow: var(--ui-shadow-floating);
  corner-shape: var(--ui-corner-shape, superellipse(1.5));
}

.agent-sheet {
  max-height: min(372px, 48vh);
  overflow: auto;
  border-radius: var(--ui-radius-panel);
  padding: 12px;
}

.agent-main .agent-sheet { max-height: min(196px, 26vh); }
.agent-main .conversation-history { background: var(--ui-floating); border-radius: 8px; }
.agent-node .agent-composer { flex-shrink: 0; }
.agent-node .agent-sheet { min-height: 0; }
.agent-main .agent-composer { box-shadow: none; }
.agent-node .agent-composer { box-shadow: none; }

.sheet-header,
.mention-header {
  display: flex;
  align-items: center;
  gap: 9px;
}

.agent-mark {
  display: grid;
  place-items: center;
  width: 27px;
  height: 27px;
  flex: 0 0 27px;
  border-radius: 9px;
  color: var(--ui-accent-ink);
  background:
    linear-gradient(145deg,
      color-mix(in srgb, var(--ui-accent-ink) 16%, transparent),
      color-mix(in srgb, var(--ui-field) 72%, transparent));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-accent-ink) 16%, transparent);
}

.agent-mark.small {
  width: 21px;
  height: 21px;
  flex-basis: 21px;
  border-radius: 7px;
  font-size: 11px;
}

.sheet-heading {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.sheet-heading strong {
  font-size: 12px;
  font-weight: 650;
  color: var(--ui-ink);
}

.sheet-heading span,
.raw-answer,
.action-source {
  color: var(--ui-muted);
  font-size: 11px;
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

.agent-message {
  margin: 12px 2px 0;
  color: var(--ui-ink);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.agent-error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 10px;
  padding: 9px 10px;
  border: 1px solid color-mix(in srgb, var(--ui-danger) 26%, var(--ui-stroke));
  border-radius: var(--ui-radius-control);
  background: color-mix(in srgb, var(--ui-danger) 8%, transparent);
  color: var(--ui-danger);
}

.agent-error p {
  margin: 1px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.error-icon {
  flex: 0 0 auto;
  margin-top: 1px;
}

.raw-answer {
  margin-top: 8px;
}

.raw-answer summary {
  width: fit-content;
  cursor: pointer;
}

.raw-answer pre {
  max-height: 130px;
  overflow: auto;
  margin: 7px 0 0;
  padding: 9px;
  border-radius: var(--ui-radius-control);
  background: var(--ui-field);
  color: var(--ui-muted);
  font: 10.5px/1.5 var(--font-mono, ui-monospace, monospace);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.action-list {
  display: grid;
  gap: 7px;
  margin-top: 10px;
}

.action-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 9px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background:
    linear-gradient(112deg,
      color-mix(in srgb, var(--ui-field) 72%, transparent),
      color-mix(in srgb, var(--ui-surface) 92%, transparent));
  transition: border-color 140ms ease, background-color 140ms ease;
}

.action-card:hover {
  border-color: color-mix(in srgb, var(--ui-accent-ink) 24%, var(--ui-stroke));
}

.action-copy {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.action-kind {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex: 0 0 26px;
  border-radius: 8px;
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 10%, var(--ui-surface));
}

.action-copy > div {
  min-width: 0;
}

.action-copy strong {
  display: block;
  overflow: hidden;
  color: var(--ui-ink);
  font-size: 11.5px;
  font-weight: 620;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.action-copy p {
  display: -webkit-box;
  overflow: hidden;
  margin: 2px 0 0;
  color: var(--ui-muted);
  font-size: 10.5px;
  line-height: 1.45;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.action-source {
  display: block;
  overflow: hidden;
  margin-top: 3px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apply-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 27px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--ui-accent-ink) 18%, var(--ui-stroke));
  border-radius: 8px;
  background: color-mix(in srgb, var(--ui-accent-ink) 9%, var(--ui-surface));
  color: var(--ui-accent-ink);
  font-size: 10.5px;
  font-weight: 620;
  white-space: nowrap;
  cursor: pointer;
}

.apply-button:hover:not(:disabled) {
  background: color-mix(in srgb, var(--ui-accent-ink) 15%, var(--ui-surface));
}

.apply-button:disabled {
  border-color: var(--ui-stroke);
  background: var(--ui-field);
  color: var(--ui-muted);
  cursor: default;
}

.last-response {
  align-self: flex-end;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 25px;
  padding: 0 9px;
  border: 1px solid var(--ui-stroke);
  border-radius: 999px;
  background: color-mix(in srgb, var(--ui-surface) 90%, transparent);
  box-shadow: 0 3px 12px rgb(0 0 0 / 7%);
  color: var(--ui-muted);
  font-size: 10.5px;
  cursor: pointer;
  corner-shape: round;
}

.last-response:hover {
  color: var(--ui-ink);
  background: var(--ui-surface);
}

.mention-popover {
  overflow: hidden;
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

<style scoped src="../chat/layout/ask-expand.css"></style>
