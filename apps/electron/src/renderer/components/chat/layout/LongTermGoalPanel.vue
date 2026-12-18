<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import { useElementSize } from '@vueuse/core'
import BotRunReport from './BotRunReport.vue'
import BotMemoryDialog, { type LongTermGoalMemoryCompactionProgress } from './BotMemoryDialog.vue'
import BotMissionRail from './BotMissionRail.vue'
import BotActivityFeed from './BotActivityFeed.vue'
import BotComposer from './BotComposer.vue'
import MessageList from '../messages/MessageList.vue'
import UiPopover from '../../ui/popover/Popover.vue'
import UiPopoverContent from '../../ui/popover/PopoverContent.vue'
import UiPopoverTrigger from '../../ui/popover/PopoverTrigger.vue'
import { botAgentName } from '../panel/bot-display'
import { useBotPages } from '../../workspace/bot-pages'
import BotSettingsDialog from './BotSettingsDialog.vue'
import { botSettings, canRunBot, isBotRunning, type BotSettings } from '../panel/bot-settings'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import GoalConversationDialog from './GoalConversationDialog.vue'
import GoalCreationConfirmCard from './GoalCreationConfirmCard.vue'
import ProviderModelDropdown from './ProviderModelDropdown.vue'
import type { ChatMessage, ChatMessageBlock, ToolRun } from '../types'
import type { BotCreationOptions, LongTermGoalConversationTurn, LongTermGoalMessageResult } from '../../../../shared/long-term-goal-types'

interface ProviderItem {
  id: string
  name: string
  models: string[]
  activeModel?: string
}

const props = defineProps<{
  goal: LongTermGoalDefinition | null
  snapshot: LongTermGoalSnapshot | null
  autoOpenCreate?: boolean
  loading?: boolean
  providers?: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
  saveSettings: (goal: LongTermGoalDefinition, patch: Partial<LongTermGoalDefinition>) => Promise<void>
  confirmingCreation?: boolean
  error?: string
  streamingAdjust?: { userContent: string; message: ChatMessage; images?: string[] } | null
  streamingCreate?: { userContent: string; message: ChatMessage; images?: string[] } | null
  streamingRun?: { goalId: string; run: LongTermGoalRun } | null
  memoryCompaction?: LongTermGoalMemoryCompactionProgress | null
  createConversationHistory?: ChatMessage[]
  pendingCreationConfirm?: { changeSet: LongTermGoalChangeSet; proposal: NonNullable<LongTermGoalMessageResult['proposal']> } | null
  goalAutoOpenRunId?: string | null
  streamingReplan?: { goalId: string; message: ChatMessage } | null
}>()

const emit = defineEmits<{
  (e: 'create', seed?: string, options?: BotCreationOptions): void
  (e: 'runNow', goalId: string): void
  (e: 'pause', goal: LongTermGoalDefinition): void
  (e: 'resume', goal: LongTermGoalDefinition): void
  (e: 'archive', goal: LongTermGoalDefinition): void
  (e: 'delete-goal', goal: LongTermGoalDefinition): void
  (e: 'save-goal', goal: LongTermGoalDefinition, patch: Partial<LongTermGoalDefinition>): void
  (e: 'sendMessage', goalId: string, content: string, images?: string[]): void
  (e: 'compactMemory', goalId: string): void
  (e: 'deleteMemory', goalId: string, memoryId: string): void
  (e: 'applyChangeSet', changeSetId: string): void
  (e: 'cancelChangeSet', changeSetId: string): void
  (e: 'confirmCreation', changeSetId: string): void
  (e: 'cancelCreation', changeSetId: string): void
  (e: 'resetCreation'): void
  (e: 'answerIntervention', goalId: string, interventionId: string, answers: Array<{ questionId: string; selectedOption: string | null; customAnswer: string | null }>): void
  (e: 'complete', goal: LongTermGoalDefinition): void
  (e: 'reviseCreation'): void
  (e: 'clear-auto-open-run'): void
  (e: 'open-link', url: string): void
  (e: 'open-file-path', path: string): void
}>()

const { t, te, locale } = useI18n()

type DialogKind = 'run' | 'intervention' | 'memory' | null
const root = ref<HTMLElement>()
const { width } = useElementSize(root)
const attention = ref<HTMLElement>()
const { height: attentionHeight } = useElementSize(attention)
const compact = computed(() => width.value < 820)
const detailsOpen = ref(false)
const detailsVisible = computed(() => compact.value ? detailsOpen.value : !detailsOpen.value)
const menuOpen = ref(false)
const rail = ref<HTMLElement>()
const titleField = ref<HTMLInputElement>()
const composer = ref<InstanceType<typeof BotComposer>>()
const view = ref<'activity' | 'chat'>('activity')
const activityViewport = ref<HTMLElement>()
const chatViewport = ref<HTMLElement>()
const contentViewport = computed(() => props.goal && view.value === 'activity' ? activityViewport.value : chatViewport.value)
const { height: contentHeight } = useElementSize(contentViewport)
const { pages, openPages } = useBotPages(() => props.goal?.id ?? '')
const filePreview = { active: false, filePath: '', lineCount: 0, added: 0, removed: 0 }
const promptSamples = [
  { icon: 'globe', id: 'watch' },
  { icon: 'code', id: 'quality' },
  { icon: 'document', id: 'brief' }
]
watch(compact, () => { detailsOpen.value = false })
function toggleDetails () {
  detailsOpen.value = !detailsOpen.value
  if (compact.value) {
    void nextTick(() => {
      if (detailsOpen.value) rail.value?.focus()
      else root.value?.querySelector<HTMLElement>('[data-bot-details]')?.focus()
    })
  }
}
function talk () {
  view.value = 'chat'
  if (compact.value) detailsOpen.value = false
  void nextTick(() => composer.value?.focus())
}

const activeDialog = ref<DialogKind>(null)
const activeRunId = ref<string | null>(null)
const activeInterventionId = ref<string | null>(null)
const settingsOpen = ref(false)
type ExtendedBotSettings = {
  localAgentWriteEnabled?: boolean
  extraWorkspaceFolders?: LongTermGoalDefinition['extraWorkspaceFolders']
  acceptanceChecks?: LongTermGoalDefinition['acceptanceChecks']
  memoryShareScopes?: LongTermGoalDefinition['memoryShareScopes']
}
type FullBotSettings = BotSettings & ExtendedBotSettings
type CapabilityRequest = NonNullable<LongTermGoalSnapshot['capabilityRequests']>[number]

function extendedSettings (source: Partial<LongTermGoalDefinition>): FullBotSettings {
  return {
    ...botSettings(source),
    localAgentWriteEnabled: source.localAgentWriteEnabled === true,
    extraWorkspaceFolders: Array.isArray(source.extraWorkspaceFolders) ? source.extraWorkspaceFolders : [],
    memoryShareScopes: Array.isArray(source.memoryShareScopes) ? source.memoryShareScopes : ['agent', 'project'],
    acceptanceChecks: Array.isArray(source.acceptanceChecks) ? source.acceptanceChecks : []
  }
}

function mergeExtendedSettings (current: Partial<LongTermGoalDefinition>, patch: FullBotSettings): FullBotSettings {
  const base = botSettings(patch)
  const has = (key: keyof ExtendedBotSettings) => Object.prototype.hasOwnProperty.call(patch, key)
  return {
    ...base,
    localAgentWriteEnabled: has('localAgentWriteEnabled')
      ? patch.localAgentWriteEnabled === true
      : current.localAgentWriteEnabled === true,
    extraWorkspaceFolders: has('extraWorkspaceFolders') && Array.isArray(patch.extraWorkspaceFolders)
      ? patch.extraWorkspaceFolders
      : (Array.isArray(current.extraWorkspaceFolders) ? current.extraWorkspaceFolders : []),
    memoryShareScopes: has('memoryShareScopes') && Array.isArray(patch.memoryShareScopes)
      ? patch.memoryShareScopes
      : (Array.isArray(current.memoryShareScopes) ? current.memoryShareScopes : ['agent', 'project']),
    acceptanceChecks: has('acceptanceChecks') && Array.isArray(patch.acceptanceChecks)
      ? patch.acceptanceChecks
      : (Array.isArray(current.acceptanceChecks) ? current.acceptanceChecks : [])
  }
}

function creationOptions (): FullBotSettings {
  const options: FullBotSettings = botSettings(createSettings.value)
  if (createSettings.value.localAgentWriteEnabled === true) options.localAgentWriteEnabled = true
  if (createSettings.value.extraWorkspaceFolders?.length) options.extraWorkspaceFolders = createSettings.value.extraWorkspaceFolders
  const scopes = createSettings.value.memoryShareScopes
  if (Array.isArray(scopes) && JSON.stringify(scopes) !== JSON.stringify(['agent', 'project'])) options.memoryShareScopes = scopes
  if (createSettings.value.acceptanceChecks?.length) options.acceptanceChecks = createSettings.value.acceptanceChecks
  return options
}

const createSettings = ref<FullBotSettings>(extendedSettings({}))
const selectedAnswers = ref<Record<string, string>>({})
const customAnswers = ref<Record<string, string>>({})
const titleDraft = ref('')
const editingTitle = ref(false)
const createProviderId = ref('')
const createModelId = ref('')
const enabledTools = computed(() => {
  const settings = props.goal || createSettings.value
  return [
    settings.keepAppOpen && t('chatUi.bot.background'),
    settings.browserUseEnabled !== false && t('chatUi.bot.browser'),
    settings.computerUseEnabled && t('chatUi.computerUseLabel'),
    ...(settings.selectedLocalAgentIds || []).map(botAgentName),
    settings.selectedMcpServerIds?.length && 'MCP × ' + settings.selectedMcpServerIds.length,
    settings.selectedSkillIds?.length && t('chatUi.bot.skillsCount', { count: settings.selectedSkillIds.length }),
    settings.targetProjectIds?.length && t('chatUi.bot.projectsCount', { count: settings.targetProjectIds.length })
  ].filter(Boolean).join(' · ')
})
const providers = computed(() => props.providers || [])
const reviews = computed(() => props.snapshot?.reviews?.filter(review => review.goalId === props.goal?.id) || [])
const liveRun = computed(() => props.goal && props.streamingRun?.goalId === props.goal.id ? props.streamingRun.run : null)
const runs = computed(() => {
  const persisted = (props.snapshot?.runs || []).filter(run => run.goalId === props.goal?.id)
  const live = liveRun.value
  return live ? [live, ...persisted.filter(run => run.id !== live.id)] : persisted
})
const running = computed(() => Boolean(props.goal && isBotRunning(props.goal)) ||
  liveRun.value?.status === 'running' || liveRun.value?.status === 'reviewing')
const runnable = computed(() => Boolean(props.goal && canRunBot(props.goal) && !running.value && !props.loading && !props.streamingReplan))
const memories = computed(() => props.snapshot?.memories?.filter(item => item.goalId === props.goal?.id) || [])
const memoryStats = computed(() => props.goal ? props.snapshot?.memoryStats?.[props.goal.id] : undefined)
const conversations = computed(() => props.snapshot?.conversations || [])
const draftChangeSets = computed(() => (props.snapshot?.changeSets || []).filter(item => item.goalId === props.goal?.id && item.status === 'draft'))
const latestReview = computed(() => reviews.value[0] || null)
const openInterventions = computed(() => (props.goal?.openInterventions || []).filter(item => item.status === 'open'))
const selectedIntervention = computed(() => openInterventions.value.find(item => item.id === activeInterventionId.value))
watch([activeInterventionId, selectedIntervention], ([id, selected]) => {
  if (id && !selected && activeDialog.value === 'intervention') closeDialog()
})
const activeRun = computed(() => runs.value.find(item => item.id === activeRunId.value) || null)
const activeReview = computed(() => reviews.value.find(review => review.runId === activeRun.value?.id))
watch(activeRun, run => {
  if (!run && activeDialog.value === 'run') closeDialog()
})
const activeMemoryCompaction = computed(() => (
  props.goal?.id && props.memoryCompaction?.goalId === props.goal.id
    ? props.memoryCompaction
    : null
))
const currentProviderId = computed(() => {
  const goalProvider = props.goal?.providerId || ''
  if (goalProvider && providers.value.some(provider => provider.id === goalProvider)) return goalProvider
  if (props.activeProviderId && providers.value.some(provider => provider.id === props.activeProviderId)) return props.activeProviderId
  return providers.value[0]?.id || ''
})

const currentModelId = computed(() => {
  const provider = providers.value.find(item => item.id === currentProviderId.value)
  if (props.goal?.modelId && provider?.models.includes(props.goal.modelId)) return props.goal.modelId
  if (props.selectedModel && provider?.models.includes(props.selectedModel)) return props.selectedModel
  return provider?.activeModel || provider?.models[0] || ''
})

const settingsProviderId = computed(() => props.goal ? currentProviderId.value : createProviderId.value)
const settingsModelId = computed(() => props.goal ? currentModelId.value : createModelId.value)
const settingsValue = computed(() => {
  if (props.goal) return props.goal
  return {
    ...createSettings.value,
    providerId: createProviderId.value || null,
    modelId: createModelId.value || null
  }
})

interface BotCapabilityApi {
  resolveBotCapabilityRequest?: (goalId: string, requestId: string, decision: 'approve' | 'reject') => Promise<unknown>
}

const resolvedCapabilityRequestIds = ref<string[]>([])
const capabilityBusy = ref<Record<string, boolean>>({})
const capabilityError = ref('')
const pendingCapabilityRequests = computed(() => {
  const goalId = props.goal?.id
  if (!goalId) return []
  return (props.snapshot?.capabilityRequests || []).filter(request =>
    request.goalId === goalId &&
    request.status === 'pending' &&
    !resolvedCapabilityRequestIds.value.includes(request.id))
})

function capabilityKindLabel (kind: CapabilityRequest['kind']): string {
  const key = `chatUi.bot.capabilityKinds.${kind}`
  return te(key) ? t(key) : kind
}

const CAPABILITY_PAYLOAD_KEYS = [
  'path', 'mode', 'projectId', 'title', 'serverId', 'name', 'skillId', 'agentId',
  'providerId', 'modelId', 'reasoningEffort', 'temperature', 'authMode',
  'completionPolicy', 'successCriteria', 'enabled', 'details'
]

function payloadValueText (value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function capabilityPayloadSummary (payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ''
  const record = payload as Record<string, unknown>
  const keys = [...CAPABILITY_PAYLOAD_KEYS.filter(key => key in record), ...Object.keys(record).filter(key => !CAPABILITY_PAYLOAD_KEYS.includes(key))]
  const parts: string[] = []
  for (const key of keys) {
    const raw = record[key]
    if (raw === undefined || raw === null) continue
    const text = payloadValueText(raw)
    if (!text) continue
    parts.push(`${key}: ${text.length > 120 ? `${text.slice(0, 120)}…` : text}`)
    if (parts.length >= 6) break
  }
  return parts.join(' · ')
}

async function resolveCapabilityRequest (request: CapabilityRequest, decision: 'approve' | 'reject'): Promise<void> {
  const goal = props.goal
  if (!goal || capabilityBusy.value[request.id]) return
  const api = window.electronAPI as unknown as BotCapabilityApi | undefined
  if (typeof api?.resolveBotCapabilityRequest !== 'function') {
    capabilityError.value = t('chatUi.bot.capabilityRequestUnavailable')
    return
  }
  capabilityError.value = ''
  capabilityBusy.value = { ...capabilityBusy.value, [request.id]: true }
  try {
    await api.resolveBotCapabilityRequest(goal.id, request.id, decision)
    resolvedCapabilityRequestIds.value = [...resolvedCapabilityRequestIds.value, request.id]
  } catch (cause) {
    capabilityError.value = t('chatUi.bot.capabilityRequestFailed', {
      error: cause instanceof Error ? cause.message : String(cause)
    })
  } finally {
    const next = { ...capabilityBusy.value }
    delete next[request.id]
    capabilityBusy.value = next
  }
}

const fresh = computed(() => !props.goal && !props.streamingCreate && !props.createConversationHistory?.length && !props.pendingCreationConfirm)
const busy = computed(() => props.goal ? !!props.streamingAdjust || !!props.streamingReplan : !!props.streamingCreate || !!props.confirmingCreation)
const phase = computed(() => [...new Set([props.goal?.currentPhase, props.goal?.todayFocus].filter(Boolean))].join(' · '))
const statusTone = computed(() => {
  if (props.goal?.status !== 'active') return props.goal?.status
  if (openInterventions.value.length) return 'waiting'
  if (running.value || props.loading) return 'working'
  return props.goal.lastRunStatus === 'failed' ? 'failed' : 'ready'
})

watch(
  () => props.goal?.id,
  () => {
    titleDraft.value = props.goal?.title || ''
    editingTitle.value = false
    settingsOpen.value = false
    createSettings.value = extendedSettings({})
    resolvedCapabilityRequestIds.value = []
    capabilityBusy.value = {}
    capabilityError.value = ''
    closeDialog()
    detailsOpen.value = false
    menuOpen.value = false
    view.value = 'activity'
  },
  { immediate: true }
)

watch(
  () => props.goal?.title,
  (title) => {
    if (!editingTitle.value) titleDraft.value = title || ''
  }
)

watch(
  () => [props.activeProviderId, props.selectedModel, providers.value.map(provider => provider.id).join('|')],
  () => {
    if (createProviderId.value && providers.value.some(provider => provider.id === createProviderId.value)) return
    createProviderId.value = props.activeProviderId || providers.value[0]?.id || ''
    const provider = providers.value.find(item => item.id === createProviderId.value)
    createModelId.value = props.selectedModel && provider?.models.includes(props.selectedModel)
      ? props.selectedModel
      : provider?.activeModel || provider?.models[0] || ''
    createSettings.value = {
      ...createSettings.value,
      providerId: createProviderId.value || null,
      modelId: createModelId.value || null
    }
  },
  { immediate: true }
)

watch(
  () => props.goalAutoOpenRunId && runs.value.some(run => run.id === props.goalAutoOpenRunId) ? props.goalAutoOpenRunId : null,
  (runId) => {
    if (runId) {
      openRun(runId)
      emit('clear-auto-open-run')
    }
  }, { immediate: true }
)

function wakeTime (value: string) {
  const time = new Date(value)
  if (Number.isNaN(+time)) return ''
  const today = time.toDateString() === new Date().toDateString()
  return time.toLocaleString(locale.value, { month: today ? undefined : 'numeric', day: today ? undefined : 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function formatTime (value?: string | null): string {
  if (!value) return t('chatUi.notScheduled')
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale.value)
}

function statusLabel (goal: LongTermGoalDefinition): string {
  if (goal.status === 'paused') return t('chatUi.longTermGoalPaused')
  if (goal.status === 'completed') return t('chatUi.longTermGoalCompleted')
  if (goal.status === 'archived') return t('chatUi.longTermGoalArchived')
  if (openInterventions.value.length) return t('chatUi.longTermGoalNeedsInput')
  if (running.value || props.loading) return t('chatUi.longTermGoalRunning')
  if (goal.lastRunStatus === 'failed') return t('chatUi.executionFailed')
  return goal.nextRunAt ? t('chatUi.longTermGoalReady') : t('chatUi.longTermGoalActive')
}

function normalizeConversationToolRuns (turn: LongTermGoalConversationTurn): ToolRun[] {
  return (turn.toolRuns || []).map(toolRun => ({
    id: toolRun.id,
    name: toolRun.name,
    status: toolRun.status,
    progress: toolRun.progress.map(step => ({ ...step }))
  }))
}

function closeDialog (): void {
  activeDialog.value = null
  activeRunId.value = null
  activeInterventionId.value = null
  selectedAnswers.value = {}
  customAnswers.value = {}
}

function openRun (runId: string): void {
  if (compact.value) detailsOpen.value = false
  activeRunId.value = runId
  activeDialog.value = 'run'
}

function openInterventionDialog (interventionId: string): void {
  if (!openInterventions.value.some(item => item.id === interventionId)) return
  activeInterventionId.value = interventionId
  selectedAnswers.value = {}
  customAnswers.value = {}
  activeDialog.value = 'intervention'
}

/**
 * MessageStudio memo: Bot conversations rebuild their message arrays from
 * `computed`s (conversation turns) on every snapshot change. Without
 * memoization each re-evaluation produces brand-new ChatMessage objects, so
 * MessageList's WeakMap (keyed by object identity) misses, assigns a new v-for
 * key, and tears down/rebuilds every MessageRow — which destroys ThinkingBlock
 * mid-toggle, making the expand/collapse feel stuck or snap-back.
 *
 * Cache each message by a stable key + content signature so the same data
 * returns the same object reference until something that affects rendering
 * actually changes. Streaming messages are held by the parent (useChatPanel)
 * and passed through verbatim, so they never hit this cache.
 */
const messageCache = new Map<string, { sig: string; msg: ChatMessage }>()
watch(() => props.goal?.id, () => messageCache.clear())

function memoizeMessage (key: string, sig: string, build: () => ChatMessage): ChatMessage {
  const cached = messageCache.get(key)
  if (cached && cached.sig === sig) return cached.msg
  const msg = build()
  if (messageCache.size >= 300) messageCache.delete(messageCache.keys().next().value!)
  messageCache.set(key, { sig, msg })
  return msg
}

function normalizeImageList (images?: string[]): string[] {
  return Array.isArray(images) ? images.filter(url => typeof url === 'string' && url.length > 0) : []
}

function asUserMessage (content: string, images?: string[]): ChatMessage {
  const imageList = normalizeImageList(images)
  if (imageList.length === 0) {
    return memoizeMessage(
      `user:${content}`,
      content,
      () => ({
        role: 'user',
        content,
        blocks: [{ id: `goal_user_${hashStr(content)}`, kind: 'content', content }]
      })
    )
  }
  const signature = imageList.map(url => `${url.length}:${hashStr(url)}`).join(',')
  const imageParts = imageList.map(url => ({ type: 'image_url' as const, image_url: { url } }))
  const parts = [
    ...(content ? [{ type: 'text' as const, text: content }] : []),
    ...imageParts
  ]
  const blocks: ChatMessageBlock[] = []
  if (content) blocks.push({ id: `goal_user_text_${hashStr(content)}`, kind: 'content', content })
  blocks.push({ id: `goal_user_images_${hashStr(signature)}`, kind: 'content', content: imageParts })
  return memoizeMessage(
    `user:${hashStr(content)}:${signature}`,
    `${content}::${signature}`,
    () => ({
      role: 'user',
      content: parts,
      blocks
    })
  )
}

/** Tiny stable hash for deriving block ids from content (display-only, not security). */
function hashStr (value: string): string {
  let h = 5381
  for (let i = 0; i < value.length; i++) h = ((h << 5) + h + value.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

function asConversationTurnMessage (turn: LongTermGoalConversationTurn): ChatMessage {
  const toolRuns = normalizeConversationToolRuns(turn)
  const thinking = turn.thinking?.trim() || ''
  const content = turn.content
  const speakerName = props.goal?.title || 'Bot'
  const sig = [turn.id, thinking, content, speakerName,
    toolRuns.map(t => `${t.id}:${t.status}:${t.progress.map(p => `${p.stage}:${p.detail || ''}`).join('>')}`).join('|')
  ].join('::')
  return memoizeMessage(`turn:${turn.id}`, sig, () => {
    const blocks: ChatMessageBlock[] = []
    if (thinking) {
      blocks.push({ id: `goal_turn_thinking_${turn.id}`, kind: 'thinking', text: thinking })
    }
    for (const toolRun of toolRuns) {
      blocks.push({ id: `goal_turn_tool_${toolRun.id}`, kind: 'tool', toolRun })
    }
    blocks.push({ id: `goal_turn_content_${turn.id}`, kind: 'content', content })
    return { role: 'assistant', content, speakerName, toolRuns, thinking, blocks }
  })
}

const adjustMessages = computed<ChatMessage[]>(() => {
  const turns = [...conversations.value]
    .filter(turn => turn.goalId === props.goal?.id)
    .reverse()
    .map(turn => turn.role === 'user' ? asUserMessage(turn.content, turn.images) : asConversationTurnMessage(turn))
  if (props.streamingAdjust) {
    return [...turns, asUserMessage(props.streamingAdjust.userContent, props.streamingAdjust.images), props.streamingAdjust.message]
  }
  if (props.streamingReplan?.goalId === props.goal?.id && props.streamingReplan) return [...turns, props.streamingReplan.message]
  return turns
})

const createMessages = computed<ChatMessage[]>(() => {
  const base = props.createConversationHistory || []
  if (props.streamingCreate) {
    return [...base, asUserMessage(props.streamingCreate.userContent, props.streamingCreate.images), props.streamingCreate.message]
  }
  return base
})

function sendDialogMessage (text: string, images?: string[]): void {
  const goal = props.goal
  text = text.trim()
  const imageList = normalizeImageList(images)
  if (busy.value || (!text && imageList.length === 0)) return
  if (!goal) {
    emit('create', text, {
      ...creationOptions(),
      providerId: createProviderId.value || null,
      modelId: createModelId.value || null,
      ...(imageList.length ? { images: imageList } : {})
    })
    return
  }
  talk()
  if (imageList.length) emit('sendMessage', goal.id, text, imageList)
  else emit('sendMessage', goal.id, text)
}

async function saveBotSettings (patch: FullBotSettings): Promise<void> {
  const currentSource = props.goal || createSettings.value
  const current = extendedSettings(currentSource)
  const merged = mergeExtendedSettings(currentSource, patch)
  if (JSON.stringify(current) === JSON.stringify(merged)) return
  if (props.goal) {
    await props.saveSettings(props.goal, merged)
  } else {
    if (patch.providerId && providers.value.some(provider => provider.id === patch.providerId)) {
      if (patch.providerId !== createProviderId.value && props.pendingCreationConfirm) emit('reviseCreation')
      createProviderId.value = patch.providerId
    }
    if (patch.modelId && patch.modelId !== createModelId.value && props.pendingCreationConfirm) emit('reviseCreation')
    if (patch.modelId) createModelId.value = patch.modelId
    createSettings.value = merged
    // Regenerate a preview with these exact settings before the user confirms.
    if (props.pendingCreationConfirm) emit('reviseCreation')
  }
}

function finishBot (): void {
  const goal = props.goal
  if (!goal || running.value) return
  if (window.confirm(t('chatUi.bot.completeConfirm', { title: goal.title }))) emit('complete', goal)
}

const canSubmitDecision = computed(() => selectedIntervention.value?.questions.every(question =>
  selectedAnswers.value[question.id] || customAnswers.value[question.id]?.trim()
) && !props.streamingReplan)

function startTitleEdit (): void {
  titleDraft.value = props.goal?.title || ''
  editingTitle.value = true
  void nextTick(() => titleField.value?.select())
}

function commitTitle (): void {
  if (!editingTitle.value) return
  const goal = props.goal
  if (!goal) return
  const title = titleDraft.value.trim()
  editingTitle.value = false
  if (!title || title === goal.title) {
    titleDraft.value = goal.title
    return
  }
  emit('save-goal', goal, { title })
}

function saveGoalProvider (providerId: string, modelId?: string): void {
  const goal = props.goal
  if (!goal) return
  const provider = providers.value.find(item => item.id === providerId)
  const resolvedModelId = modelId != null
    ? modelId
    : (provider?.models.includes(currentModelId.value) ? currentModelId.value : provider?.activeModel || provider?.models[0] || '')
  emit('save-goal', goal, {
    providerId: providerId || null,
    modelId: resolvedModelId || null
  })
}

function changeModel (providerId: string, modelId: string) {
  if (running.value && !window.confirm(t('chatUi.bot.interruptRun'))) return
  saveGoalProvider(providerId, modelId || undefined)
}

function setCreateProvider (providerId: string): void {
  if (providerId !== createProviderId.value && props.pendingCreationConfirm) emit('reviseCreation')
  createProviderId.value = providerId
  const provider = providers.value.find(item => item.id === providerId)
  if (!provider?.models.includes(createModelId.value)) {
    createModelId.value = provider?.activeModel || provider?.models[0] || ''
  }
  createSettings.value = {
    ...createSettings.value,
    providerId: createProviderId.value || null,
    modelId: createModelId.value || null
  }
}

function setCreateModel (modelId: string): void {
  if (modelId !== createModelId.value && props.pendingCreationConfirm) emit('reviseCreation')
  createModelId.value = modelId
  createSettings.value = { ...createSettings.value, modelId: modelId || null }
}

function confirmDeleteGoal (): void {
  const goal = props.goal
  if (!goal) return
  const ok = window.confirm(t('chatUi.deleteLongTermGoalConfirm', { title: goal.title }))
  if (!ok) return
  emit('delete-goal', goal)
}

function chooseAnswer (questionId: string, option: string): void {
  selectedAnswers.value = { ...selectedAnswers.value, [questionId]: option }
  const nextCustom = { ...customAnswers.value }
  delete nextCustom[questionId]
  customAnswers.value = nextCustom
}

function updateCustomAnswer (questionId: string, value: string): void {
  customAnswers.value = { ...customAnswers.value, [questionId]: value }
  if (value.trim()) {
    const next = { ...selectedAnswers.value }
    delete next[questionId]
    selectedAnswers.value = next
  }
}

function submitIntervention (): void {
  const goal = props.goal
  const intervention = selectedIntervention.value
  if (!goal || !intervention || !canSubmitDecision.value) return
  const answers = intervention.questions.map(question => {
    const custom = (customAnswers.value[question.id] || '').trim()
    return {
      questionId: question.id,
      selectedOption: custom ? null : (selectedAnswers.value[question.id] || null),
      customAnswer: custom || null
    }
  })
  emit('answerIntervention', goal.id, intervention.id, answers)
  closeDialog()
}

watch(() => props.autoOpenCreate && !props.goal, active => {
  if (active) void nextTick(() => composer.value?.focus())
}, { immediate: true })
</script>

<template>
  <section ref="root" class="bot-desk" @keydown.esc="compact && detailsOpen && toggleDetails()">
    <header class="desk-bar" :inert="compact && detailsOpen">
      <div class="bot-badge" aria-hidden="true"><UiIcon name="bot" /></div>
      <UiInput v-if="editingTitle && goal" as-child>
        <input ref="titleField" v-model="titleDraft" class="rename" :aria-label="t('chatUi.editGoalTitle')"
          @keydown.enter="!$event.isComposing && commitTitle()" @keydown.esc="editingTitle = false" @blur="commitTitle">
      </UiInput>
      <h1 v-else-if="goal">
        <UiButton type="button" size="inline" variant="ghost" class="title" :title="goal.title + ' · ' + t('chatUi.editGoalTitle')" @click="startTitleEdit">
          <span>{{ goal.title }}</span><UiIcon name="pencil" />
        </UiButton>
      </h1>
      <h1 v-else>{{ t('chatUi.newLongTermGoal') }}</h1>
      <span v-if="goal" role="status" class="status" :class="statusTone" :title="statusLabel(goal)">
        <i></i><span>{{ statusLabel(goal) }}</span>
      </span>
      <div class="desk-actions">
        <template v-if="goal">
          <UiButton v-if="pages.length" type="button" size="sm" variant="secondary" data-testid="bot-pages-open"
            :title="t('chatUi.botPages.open')" :aria-label="t('chatUi.botPages.open')" @click="openPages">
            <UiIcon name="globe" /><span>{{ t('chatUi.botPages.open') }}</span>
          </UiButton>
          <UiButton v-if="goal.status === 'active' && !openInterventions.length && !running" type="button" size="sm" class="run"
            data-bot-run :disabled="!runnable" :aria-label="t('chatUi.runNow')" :title="t('chatUi.runNow')" @click="emit('runNow', goal.id)">
            <UiIcon :name="loading ? 'hourglass' : 'play'" /><span>{{ t('chatUi.runNow') }}</span>
          </UiButton>
          <UiButton v-if="goal.status === 'active'" type="button" size="icon-sm" variant="ghost" data-bot-pause
            :aria-label="t('chatUi.pauseGoal')" :title="t('chatUi.pauseGoal')" @click="emit('pause', goal)">
            <UiIcon name="pause" />
          </UiButton>
          <UiButton v-else type="button" size="sm" data-bot-resume :aria-label="t('chatUi.resumeGoal')" :title="t('chatUi.resumeGoal')" @click="emit('resume', goal)">
            <UiIcon name="play" /><span>{{ t('chatUi.resumeGoal') }}</span>
          </UiButton>
        </template>
        <UiButton type="button" size="icon-sm" variant="ghost" data-bot-settings :disabled="!goal && busy"
          :aria-label="t('chatUi.bot.settings')" :title="t('chatUi.bot.settings')" @click="settingsOpen = true">
          <UiIcon name="settings" />
        </UiButton>
        <template v-if="goal">
          <UiPopover v-model:open="menuOpen">
            <UiPopoverTrigger as-child>
              <UiButton type="button" variant="ghost" size="icon-sm" data-bot-more :aria-label="t('chatUi.botDesk.more')" :title="t('chatUi.botDesk.more')">
                <UiIcon name="more" />
              </UiButton>
            </UiPopoverTrigger>
            <UiPopoverContent class="bot-menu" align="end" @close-auto-focus="editingTitle && $event.preventDefault()" @click="menuOpen = false">
              <UiButton size="row" variant="ghost" @click="startTitleEdit"><UiIcon name="pencil" />{{ t('chatUi.editGoalTitle') }}</UiButton>
              <UiButton size="row" variant="ghost" @click="activeDialog = 'memory'"><UiIcon name="brain" />{{ t('chatUi.goalMemory') }}</UiButton>
              <UiButton v-if="goal.status === 'active' || goal.status === 'paused'" variant="ghost" size="row" :disabled="running || loading" @click="finishBot"><UiIcon name="check" />{{ t('chatUi.bot.finish') }}</UiButton>
              <UiButton v-if="goal.status === 'completed'" variant="ghost" size="row" @click="emit('archive', goal)"><UiIcon name="box" />{{ t('chatUi.archiveGoal') }}</UiButton>
              <UiButton variant="ghost" class="delete" size="row" @click="confirmDeleteGoal"><UiIcon name="trash" />{{ t('chatUi.deleteLongTermGoal') }}</UiButton>
            </UiPopoverContent>
          </UiPopover>
          <span class="separator"></span>
          <UiButton type="button" size="icon-sm" variant="ghost" data-bot-details :aria-expanded="detailsVisible"
            :aria-label="t('chatUi.botDesk.details')" :title="t('chatUi.botDesk.details')" @click="toggleDetails">
            <UiIcon name="panel-right" />
          </UiButton>
        </template>
      </div>
    </header>

    <div class="desk-body" :class="{ fresh }">
      <main :key="goal?.id || 'create'" :inert="compact && detailsOpen"
        :style="{ '--bot-attention-inset': attentionHeight + 'px', '--bot-content-height': contentHeight + 'px' }">
        <template v-if="goal">
          <div class="nav">
            <UiButton size="inline" variant="ghost" data-bot-activity :aria-pressed="view === 'activity'" @click="view = 'activity'">
              <UiIcon name="list-tree" />{{ t('chatUi.botDesk.activity') }}
            </UiButton>
            <UiButton size="inline" variant="ghost" data-bot-chat :aria-pressed="view === 'chat'" @click="talk">
              <UiIcon name="message" />{{ t('chatUi.botDesk.chat') }}
              <i v-if="busy || draftChangeSets.length"></i>
            </UiButton>
            <span v-if="goal.status === 'active' && !openInterventions.length && goal.nextRunAt && !running" class="wake" :title="formatTime(goal.nextRunAt)">
              <UiIcon name="clock" />{{ t('chatUi.botDesk.wake', { time: wakeTime(goal.nextRunAt) }) }}
            </span>
          </div>
          <div v-if="openInterventions.length || streamingReplan" class="decisions">
            <p v-if="streamingReplan" role="status">{{ t('chatUi.botDesk.replanning') }}</p>
            <template v-else>
              <UiButton v-for="item in openInterventions" :key="item.id" variant="ghost" size="row" class="decision" @click="openInterventionDialog(item.id)">
                <UiIcon name="alert" /><span><strong>{{ item.title }}</strong><small>{{ item.summary }}</small></span>
                <b>{{ t('chatUi.botDesk.answer') }}</b><UiIcon name="chevron-right" />
              </UiButton>
            </template>
          </div>
          <div v-if="pendingCapabilityRequests.length || capabilityError" class="capability-requests">
            <p v-if="capabilityError" role="alert" class="capability-error">{{ capabilityError }}</p>
            <article v-for="request in pendingCapabilityRequests" :key="request.id" class="capability-request">
              <div class="request-head">
                <span class="request-kind">{{ capabilityKindLabel(request.kind) }}</span>
                <strong>{{ request.title }}</strong>
              </div>
              <p v-if="request.summary" class="request-summary">{{ request.summary }}</p>
              <p v-if="request.reason" class="request-reason">{{ request.reason }}</p>
              <code v-if="capabilityPayloadSummary(request.payload)" class="request-payload">{{ capabilityPayloadSummary(request.payload) }}</code>
              <div class="request-actions">
                <UiButton type="button" size="sm" variant="secondary" :disabled="!!capabilityBusy[request.id]"
                  @click="resolveCapabilityRequest(request, 'reject')">{{ t('chatUi.bot.capabilityRequestReject') }}</UiButton>
                <UiButton type="button" size="sm" variant="default" :disabled="!!capabilityBusy[request.id]"
                  @click="resolveCapabilityRequest(request, 'approve')">{{ t('chatUi.bot.capabilityRequestApprove') }}</UiButton>
              </div>
            </article>
          </div>
        </template>
        <div v-if="goal" v-show="view === 'activity'" ref="activityViewport" class="activity-scroll">
          <div class="column">
            <section class="mission">
              <div class="eyebrow">
                <span>{{ t(goal.completionPolicy === 'until_verified' ? 'chatUi.bot.until_verified' : 'chatUi.bot.continuous') }}</span>
                <span v-if="phase">{{ phase }}</span>
              </div>
              <h2>{{ goal.objective }}</h2>
            </section>
            <BotActivityFeed :goal="goal" :runs="runs" :reviews="reviews" :running="running || !!loading" @report="openRun" />
          </div>
        </div>
        <div v-if="fresh" class="welcome column">
          <div class="welcome-mark"><UiIcon name="bot" /></div>
          <h2>{{ t('chatUi.botDesk.createTitle') }}</h2>
          <p>{{ t('chatUi.botDesk.createIntro') }}</p>
        </div>
        <div v-else-if="!goal || view === 'chat'" ref="chatViewport" class="chat">
          <MessageList v-if="!goal || adjustMessages.length" :messages="goal ? adjustMessages : createMessages"
            :file-preview="filePreview" :is-loading="busy" assistant-icon="svg:bot" assistant-name="Bot" />
          <div v-else class="empty-chat column">
            <UiIcon name="message" />
            <h2>{{ t('chatUi.quickAdjustGoal') }}</h2>
            <p>{{ t('chatUi.botDesk.chatIntro') }}</p>
          </div>
        </div>
        <div v-if="error" class="failure column" role="alert">{{ error }}</div>
        <div v-if="goal && draftChangeSets.length && !busy" class="changes column">
          <article v-for="change in draftChangeSets" :key="change.id">
            <strong>{{ t('chatUi.changePreview') }}</strong>
            <p>{{ change.summary }}</p>
            <small v-if="running">{{ t('chatUi.bot.interruptRun') }}</small>
            <UiButton size="sm" @click="emit('applyChangeSet', change.id)">{{ t('chatUi.applyChange') }}</UiButton>
            <UiButton variant="ghost" size="sm" @click="emit('cancelChangeSet', change.id)">{{ t('common.cancel') }}</UiButton>
          </article>
        </div>
        <GoalCreationConfirmCard v-if="!goal && pendingCreationConfirm" :busy="confirmingCreation"
          :settings="createSettings" :proposal="pendingCreationConfirm.proposal"
          @confirm="emit('confirmCreation', pendingCreationConfirm!.changeSet.id)"
          @cancel="emit('cancelCreation', pendingCreationConfirm!.changeSet.id)"
          @adjust="emit('reviseCreation'); composer?.focus()" />
        <div class="compose-area column">
          <div v-if="!activeDialog" ref="attention" class="attention-float">
            <slot name="attention" />
          </div>
          <BotComposer ref="composer" :busy="busy" :creating="fresh" @send="sendDialogMessage">
            <template v-if="!goal">
              <ProviderModelDropdown v-if="providers.length" :providers="providers"
                :active-provider-id="createProviderId" :selected-model="createModelId" :disabled="busy"
                :title="t('chatUi.executionProvider')" @select="setCreateProvider($event.providerId); setCreateModel($event.model)" />
              <UiButton size="xs" variant="ghost" class="policy-button" :disabled="busy" :title="t('chatUi.bot.settings')" :aria-label="t('chatUi.bot.settings')" @click="settingsOpen = true">
                <UiIcon name="settings" /><span>{{ t(createSettings.completionPolicy === 'until_verified' ? 'chatUi.bot.until_verified' : 'chatUi.bot.continuous') }}</span>
              </UiButton>
            </template>
            <UiButton v-else variant="ghost" size="xs" class="capabilities" @click="settingsOpen = true">
              <UiIcon name="plug" /><span>{{ enabledTools || t('chatUi.bot.tools') }}</span>
            </UiButton>
          </BotComposer>
          <div v-if="fresh" class="samples">
            <UiButton v-for="sample in promptSamples" :key="sample.id" variant="ghost" size="sm" type="button" @click="composer?.focus(t('chatUi.botDesk.' + sample.id + 'Seed'))">
              <UiIcon :name="sample.icon" />{{ t('chatUi.botDesk.' + sample.id) }}
            </UiButton>
          </div>
          <p v-if="!goal" class="runtime"><span v-if="enabledTools">{{ enabledTools }} · </span>{{ t(createSettings.keepAppOpen ? 'chatUi.bot.runningInTray' : 'chatUi.bot.runtimeHint') }}</p>
        </div>
      </main>

      <div v-if="goal && compact && detailsOpen" class="scrim" aria-hidden="true" @click="toggleDetails"></div>
      <aside v-if="goal && detailsVisible" ref="rail" :key="goal.id" :class="{ drawer: compact }" tabindex="-1" :aria-label="t('chatUi.botDesk.details')">
        <div v-if="compact" class="drawer-head">
          <strong>{{ t('chatUi.botDesk.details') }}</strong>
          <UiButton size="icon-sm" variant="ghost" :aria-label="t('common.close')" @click="toggleDetails"><UiIcon name="x" /></UiButton>
        </div>
        <BotMissionRail :goal="goal" :runs="runs" :review="latestReview" :providers="providers" :active-provider-id="currentProviderId"
          :selected-model="currentModelId" @report="openRun" @select-model="changeModel" @adjust="talk" @settings="settingsOpen = true" @memory="activeDialog = 'memory'" />
        <p class="runtime">{{ t(goal.keepAppOpen && goal.status === 'active' ? 'chatUi.bot.runningInTray' : 'chatUi.bot.runtimeHint') }}</p>
      </aside>
    </div>

    <template v-if="goal">
      <BotRunReport
        v-if="activeDialog === 'run' && activeRun"
        :key="activeRun.id"
        :run="activeRun"
        :review="activeReview"
        :bot-title="goal.title"
        @open-link="emit('open-link', $event)"
        @open-file-path="emit('open-file-path', $event)"
        @close="closeDialog"
      >
        <slot name="attention" />
      </BotRunReport>

      <BotMemoryDialog
        v-if="activeDialog === 'memory'"
        :key="goal.id"
        :bot-title="goal.title"
        :memories="memories"
        :stats="memoryStats"
        :compaction="activeMemoryCompaction"
        @compact="emit('compactMemory', goal.id)"
        @delete="emit('deleteMemory', goal.id, $event)"
        @close="closeDialog"
      >
        <slot name="attention" />
      </BotMemoryDialog>

      <GoalConversationDialog compact :open="activeDialog === 'intervention'"
        :title="t('chatUi.longTermGoalNeedsInput')" :messages="[]" @close="closeDialog">
        <template #messages><span></span></template>
        <slot name="attention" />
        <div v-if="selectedIntervention" class="goal-decision-panel">
          <h3>{{ selectedIntervention.title }}</h3>
          <p>{{ selectedIntervention.summary }}</p>
          <div v-for="question in selectedIntervention.questions" :key="question.id" class="goal-question">
            <strong>{{ question.question }}</strong><small v-if="question.reason">{{ question.reason }}</small>
            <div>
              <UiButton variant="secondary" size="sm"
                v-for="option in question.options"
                :key="option"
                type="button"
                :aria-pressed="selectedAnswers[question.id] === option" :class="{ active: selectedAnswers[question.id] === option }"
                @click="chooseAnswer(question.id, option)"
              >
                {{ option }}
              </UiButton>
            </div>
            <UiInput as-child><input
              :value="customAnswers[question.id] || ''"
              type="text"
              :placeholder="$t('chatUi.goalCustomAnswer')"
              @input="updateCustomAnswer(question.id, ($event.target as HTMLInputElement).value)"
            ></UiInput>
          </div>
          <UiButton variant="default" size="sm" type="button" class="goal-primary-btn" :disabled="!canSubmitDecision" @click="submitIntervention">{{ $t('chatUi.submitDecision') }}</UiButton>
        </div>
      </GoalConversationDialog>
    </template>
    <BotSettingsDialog v-if="settingsOpen" :value="settingsValue" :running="running"
      :providers="providers" :active-provider-id="settingsProviderId" :selected-model="settingsModelId"
      :save="saveBotSettings" @close="settingsOpen = false" />
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.bot-desk {
  height: 100%; min-height: 0; min-width: 0; flex: 1; overflow: hidden;
  display: flex; flex-direction: column; container: desk / inline-size;
  @apply [background:var(--app-chat-canvas)] text-foreground text-ui-body;
}
.desk-bar, .desk-actions, .status, .nav, .wake, .eyebrow, .drawer-head, .samples { display: flex; align-items: center; }
.desk-bar { gap: 10px; padding: 0 16px 0 20px; min-height: 58px; border-bottom: 1px solid var(--app-border); }
.desk-bar h1 { display: flex; padding-right: 4px; font-weight: 600; min-width: 0; margin: 0; font-size: 15px; }
.desk-bar .title { max-width: 100%; border-radius: 6px; color: var(--app-text-strong); font-size: inherit; font-weight: inherit; gap: 5px; padding: 4px 0; flex-shrink: 1; min-width: 0; }
.title span, .eyebrow span, .capabilities span, .runtime { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.title span { padding-right: 2px; }
.title svg { opacity: 0; color: var(--app-text-muted); }
.title:hover svg, .title:focus-visible svg { opacity: 1; }
.rename { width: min(260px, 32%); min-width: 54px; }
.bot-badge, .welcome-mark { display: grid; place-items: center; color: var(--app-accent-strong); background: var(--app-accent-soft); }
.bot-badge { flex: none; font-size: 19px; width: 30px; height: 30px; border-radius: 10px; }
.desk-actions { margin-left: auto; gap: 3px; flex: none; }
.desk-actions .run { margin-right: 4px; }
.separator { width: 1px; margin: 0 6px; height: 18px; background: var(--app-border); }
.status, .wake { color: var(--app-text-muted); gap: 7px; font-size: 12px; white-space: nowrap; }
.status { margin-left: -7px; }
.status i, .nav i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.status.ready i, .status.completed i { background: var(--app-success); }
.status.waiting, .decision b { color: var(--app-warning-strong); }
.status.failed, .bot-menu .delete, .failure { color: var(--app-danger); }
.status.working, .nav i { color: var(--app-accent-strong); }
.status.working i { box-shadow: 0 0 0 4px var(--app-accent-soft); }
.bot-menu { width: max-content; min-width: 160px; display: grid; padding: 6px; }
.bot-menu button { color: var(--app-text-soft); }
.bot-menu .delete { margin-top: 4px; }
.desk-body { display: flex; flex: 1; min-height: 0; position: relative; }
main { flex: 1; display: flex; flex-direction: column; min-width: 0; --gutter: clamp(20px, 4cqw, 48px); container: work / inline-size; }
aside { flex: 0 0 clamp(270px, 29cqw, 316px); min-width: 0; overflow: auto; border-left: 1px solid var(--app-border); background: color-mix(in srgb, var(--app-panel-muted) 35%, var(--app-chat-canvas)); outline: none; }
aside.drawer { position: absolute; inset: 0 0 0 auto; width: min(320px, 93%); z-index: 4; background: var(--app-chat-canvas); box-shadow: var(--app-shadow); }
.drawer-head { position: sticky; top: 0; justify-content: space-between; padding: 8px 12px 8px 18px; border-bottom: 1px solid var(--app-border); z-index: 1; background: var(--app-chat-canvas); }
.scrim { position: absolute; inset: 0; z-index: 3; background: rgb(7 13 24 / 24%); }
.column, .nav, .decisions { width: min(calc(100% - var(--gutter) * 2), 780px); margin-inline: auto; }
.nav { flex: none; gap: 22px; min-height: 46px; border-bottom: 1px solid var(--app-border); }
.nav button { align-self: stretch; gap: 6px; color: var(--app-text-muted); position: relative; background: transparent; font-weight: 500; }
.nav button:hover, .nav button[aria-pressed="true"] { color: var(--app-text-strong); }
.nav button[aria-pressed="true"]::after { position: absolute; height: 2px; content: ''; background: var(--app-accent-strong); bottom: -1px; left: 0; right: 0; border-radius: 2px; }
.wake { margin-left: auto; }
.activity-scroll, .chat { min-height: 0; flex: 1; overflow-y: auto; overscroll-behavior: contain; isolation: isolate; }
.activity-scroll > .column { padding-bottom: var(--bot-attention-inset); }
.mission { padding: 26px 0 21px; border-bottom: 1px solid var(--app-border); }
.eyebrow { gap: 10px; color: var(--app-text-muted); font-size: 12px; }
.eyebrow span:first-child { color: var(--app-accent-strong); font-weight: 500; flex: none; }
.eyebrow span + span::before { content: '·'; margin-right: 10px; }
.mission h2 { color: var(--app-text-strong); font-size: clamp(17px, 3cqw, 21px); font-weight: 550; line-height: 1.55; max-height: 9.3em; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 8px 0 0; text-wrap: pretty; }
.chat { display: flex; --chat-message-gutter: var(--gutter); --chat-input-card-inset: var(--bot-attention-inset); overflow: hidden; }
.chat :deep(.message-date-divider) { display: none; }
.chat :deep(.message-list-shell) { min-width: 0; }
.chat :deep(.chat-messages) { flex: 1; min-height: 0; min-width: 0; }
.empty-chat, .welcome { text-align: center; margin-block: auto; color: var(--app-text-muted); text-wrap: balance; }
.empty-chat svg { font-size: 26px; }
.empty-chat h2, .welcome h2 { font-size: 18px; color: var(--app-text-strong); font-weight: 600; margin: 12px 0 8px; }
.empty-chat p, .welcome p { line-height: 1.7; }
.decisions, .changes, .failure { overflow: auto; max-height: 24vh; margin-block: 12px 0; border-radius: 12px; background: var(--app-warning-soft); }
.capability-requests {
  width: min(calc(100% - var(--gutter) * 2), 780px); margin: 12px auto 0; flex: none;
  display: grid; gap: 8px; max-height: 32vh; overflow: auto; overscroll-behavior: contain;
}
.capability-request {
  display: grid; gap: 6px; min-width: 0; padding: 12px 14px; border-radius: 12px;
  border: 1px solid var(--app-border); background: var(--app-panel-muted);
}
.request-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.request-head strong { color: var(--app-text-strong); font-weight: 600; overflow-wrap: anywhere; }
.request-kind {
  flex: none; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500;
  color: var(--app-accent-strong); background: var(--app-accent-soft);
}
.request-summary, .request-reason { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.request-reason { color: var(--app-text-muted); font-size: 12px; }
.request-payload {
  display: block; padding: 6px 8px; border-radius: 8px; background: var(--app-chat-canvas);
  font-size: 12px; color: var(--app-text-soft); overflow-wrap: anywhere; white-space: pre-wrap;
}
.request-actions { display: flex; justify-content: flex-end; gap: 8px; }
.capability-error {
  margin: 0; padding: 8px 12px; border-radius: 10px; overflow-wrap: anywhere;
  background: color-mix(in srgb, var(--app-danger) 8%, transparent); color: var(--app-danger);
}
.decisions p, .changes article, .failure { padding: 12px 15px; overflow-wrap: anywhere; }
.decision { width: 100%; color: var(--app-warning-strong); }
.decision span { flex: 1; white-space: normal; overflow-wrap: anywhere; }
.decision small { display: block; color: var(--app-text-soft); margin-top: 4px; }
.decision b { font-size: 12px; font-weight: 500; }
.changes { background: var(--app-panel-muted); }
.changes p { margin-block: 4px 10px; }
.changes small { display: block; margin-bottom: 8px; }
.failure { background: color-mix(in srgb, var(--app-danger) 8%, transparent); }
.compose-area { position: relative; padding: 10px 0 20px; flex: none; }
.attention-float {
  position: absolute;
  inset-inline: 0;
  bottom: 100%;
  z-index: 2;
  display: flow-root;
  pointer-events: none;
  /* Leave room for the controls, the card gap and the message viewport padding. */
  --chat-detail-limit: clamp(96px, calc(var(--bot-content-height) - 84px), 400px);
}
.capabilities { max-width: calc(100% - 82px); min-width: 0; padding-inline: 6px; }
.compose-area :deep(.provider-model-trigger[data-slot="button"]) {
  flex: 0 1 190px; min-width: 0; justify-content: flex-start;
  padding: 0 7px; background: transparent;
}
.runtime { margin: 0 18px 18px; font-size: 12px; line-height: 1.6; white-space: normal; color: var(--app-text-muted); }
.compose-area .runtime { text-align: center; margin: 12px 0 0; text-wrap: balance; }
.fresh main { overflow: auto; padding-block: 24px; }
.welcome { margin-bottom: 14px; }
.welcome h2 { font-size: clamp(21px, 4cqw, 28px); margin-top: 18px; }
.welcome-mark { width: 52px; height: 52px; font-size: 32px; border-radius: 17px; margin: auto; }
.fresh .column { max-width: 680px; }
.fresh .compose-area { margin-bottom: auto; }
.samples { justify-content: center; flex-wrap: wrap; gap: 7px; margin-top: 18px; }
.samples button { border: 1px solid var(--app-border); border-radius: 18px; }
.goal-decision-panel { padding: 18px; display: grid; gap: 14px; overflow-wrap: anywhere; }
.goal-decision-panel h3 { font-size: 16px; font-weight: 600; }
.goal-decision-panel p, .goal-question small { color: var(--app-text-muted); }
.goal-question { display: grid; gap: 8px; min-width: 0; }
.goal-question div { display: flex; flex-wrap: wrap; gap: 6px; }
.goal-question button { border: 1px solid var(--app-border-strong); white-space: normal; height: auto; max-width: 100%; }
.goal-question input { border: 1px solid var(--app-border-strong); }
.goal-question button.active { border-color: var(--app-accent-strong); color: var(--app-accent-strong); background: var(--app-accent-soft); }
@container desk (max-width: 720px) {
  .desk-bar { padding: 0 10px; min-height: 50px; gap: 7px; }
  .desk-actions { gap: 0; }
  .desk-actions button { padding: 0; width: 31px; }
  .desk-actions button span, .separator, .title svg { display: none; }
  .status { margin-left: 0; }
}
@container desk (max-width: 540px) {
  .status span { display: none; }
  .desk-bar h1 { font-size: 14px; }
}
@container desk (max-width: 390px) {
  .desk-bar .bot-badge { display: none; }
  .desk-actions button { width: 28px; height: 29px; }
}
@container work (max-width: 460px) {
  .nav { gap: 14px; }
  .wake { font-size: 11px; gap: 4px; }
  .compose-area { padding-bottom: 12px; }
}
@container work (max-width: 380px) {
  .policy-button span { display: none; }
  .nav { flex-wrap: wrap; row-gap: 0; min-height: 40px; }
  .nav button { height: 40px; }
  .wake { flex-basis: 100%; padding-bottom: 8px; }
}
</style>
