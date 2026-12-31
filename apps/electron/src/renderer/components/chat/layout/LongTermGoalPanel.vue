<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import { Building2, ChartGantt, Files, Network } from '@lucide/vue'
import { subagentRoot } from '../../../../shared/subagents.js'
import { botWorkspaceId } from '../../../../shared/bot-workspace.js'
import type { TeamRun, TeamInboxItem } from '../../../../shared/team.js'
import type { TeamTab } from '../../workspace/subagent-workspace'
import { useElementSize } from '@vueuse/core'
import BotHistoryDialog from './BotHistoryDialog.vue'
import { describeBotRequest } from '../panel/bot-request'
import BotRunReport from './BotRunReport.vue'
import { botRunStopped } from '../panel/bot-report'
import { botPlanPreview, botRunOverview, botRecentSteps } from '../panel/bot-progress-display'
import BotToolRun from './BotToolRun.vue'
import BotMemoryDialog, { type LongTermGoalMemoryCompactionProgress } from './BotMemoryDialog.vue'
import BotMissionRail from './BotMissionRail.vue'
import BotMetricProgress from './BotMetricProgress.vue'
import BotWorkspace from './BotWorkspace.vue'
import BotTeamRail from '../../workspace/tabs/BotTeamRail.vue'
import BotFileText from './BotFileText.vue'
import BotOutputFiles from './BotOutputFiles.vue'
import { useBotWorkspace } from '../panel/bot-workspace'
import BotActivityFeed from './BotActivityFeed.vue'
import BotComposer from './BotComposer.vue'
import MessageList from '../messages/MessageList.vue'
import { openChatLinkKey } from '../message-links'
import UiPopover from '../../ui/popover/Popover.vue'
import UiPopoverContent from '../../ui/popover/PopoverContent.vue'
import UiPopoverTrigger from '../../ui/popover/PopoverTrigger.vue'
import { botAgentName } from '../panel/bot-display'
import { useBotApplicationDisplay } from '../panel/bot-application-display'
import { useBotPages } from '../../workspace/bot-pages'
import BotSettingsDialog from './BotSettingsDialog.vue'
import { botModelTuning, botSettings, canRunBot, isBotRunning, type BotModelProvider, type BotSettings } from '../panel/bot-settings'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import { computed, defineAsyncComponent, inject, nextTick, ref, watch, watchPostEffect } from 'vue'
import { revealNotificationTarget, sidebarNotificationFocus } from './sidebar-notification-focus'
import { useI18n } from 'vue-i18n'
import GoalConversationDialog from './GoalConversationDialog.vue'
import GoalCreationConfirmCard from './GoalCreationConfirmCard.vue'
import { normalizeAuthMode } from '../../../../shared/conversation-metadata'
import { normalizeReasoningEffortLevel, normalizeTemperatureSetting } from '../../../../shared/reasoning-effort'
import type { ChatMessage, ChatMessageBlock } from '../types'
import type { BotCreationOptions, BotLaunchOptions, LongTermGoalConversationTurn, LongTermGoalDailyReview, LongTermGoalMessageResult } from '../../../../shared/long-term-goal-types'

const BotFilePreview = defineAsyncComponent(() => import('./BotFilePreview.vue'))
const BotAutomation = defineAsyncComponent(() => import('./BotAutomation.vue'))
const props = defineProps<{
  goal: LongTermGoalDefinition | null
  snapshot: LongTermGoalSnapshot | null
  hasUnreadReply?: boolean
  autoOpenCreate?: boolean
  creationTitle?: string
  creationSeed?: string
  teamRun?: TeamRun
  teamSummary?: TeamInboxItem
  creationSettings?: BotCreationOptions
  loading?: boolean
  providers?: BotModelProvider[]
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
  pendingCreationConfirm?: { changeSet: LongTermGoalChangeSet; proposal: NonNullable<LongTermGoalMessageResult['proposal']>; requests?: CapabilityRequest[] } | null
  goalAutoOpenRunId?: string | null
  streamingReplan?: { goalId: string; message: ChatMessage } | null
}>()

const emit = defineEmits<{
  (e: 'create', seed?: string, options?: BotCreationOptions): void
  (e: 'update:creationSettings', settings: BotCreationOptions): void
  (e: 'runNow', goalId: string): void
  (e: 'pause', goal: LongTermGoalDefinition): void
  (e: 'stopStream', kind: 'reply' | 'memory'): void
  (e: 'resume', goal: LongTermGoalDefinition): void
  (e: 'archive', goal: LongTermGoalDefinition): void
  (e: 'delete-goal', goal: LongTermGoalDefinition): void
  (e: 'save-goal', goal: LongTermGoalDefinition, patch: Partial<LongTermGoalDefinition>): void
  (e: 'sendMessage', goalId: string, content: string, images?: string[]): void
  (e: 'compactMemory', goalId: string): void
  (e: 'deleteMemory', goalId: string, memoryId: string): void
  (e: 'applyChangeSet', changeSetId: string, approvedRequestIds: string[]): void
  (e: 'cancelChangeSet', changeSetId: string): void
  (e: 'confirmCreation', changeSetId: string, approvedRequestIds: string[], launch?: BotLaunchOptions): void
  (e: 'cancelCreation', changeSetId: string): void
  (e: 'resetCreation'): void
  (e: 'answerIntervention', goalId: string, interventionId: string, answers: Array<{ questionId: string; selectedOption: string | null; customAnswer: string | null }>): void
  (e: 'complete', goal: LongTermGoalDefinition): void
  (e: 'reviseCreation'): void
  (e: 'clear-auto-open-run'): void
  (e: 'open-project-url', url: string): void
  (e: 'open-file-path', path: string): void
}>()

const { t, locale } = useI18n()
const applications = useBotApplicationDisplay()

type DialogKind = 'history' | 'run' | 'intervention' | 'memory' | null
const root = ref<HTMLElement>()
const { width } = useElementSize(root)
const attention = ref<HTMLElement>()
const { height: attentionHeight } = useElementSize(attention)
const compact = computed(() => width.value < 820)
const detailsOpen = ref(false)
const workspaceOpen = ref(false)
const openChatLink = inject(openChatLinkKey, null)
const teamRequest = ref<{ root: string; page: TeamTab; batchAnchor: string }>()
const detailsVisible = computed(() => !teamRequest.value && !workspaceOpen.value && (compact.value ? detailsOpen.value : !detailsOpen.value))
const teamRunning = computed(() => (props.teamSummary?.running ?? 0) + (props.teamSummary?.quiet ?? 0))
const teamLabel = computed(() => {
  const current = props.teamSummary
  if (!current || current.status !== 'live') return t('team.teamName')
  if (current.attention) return t('team.attention', { n: current.attention })
  if (teamRunning.value) return t('team.inProgress', { n: teamRunning.value })
  return current.queued ? t('team.queued', { n: current.queued }) : t('team.teamName')
})
function showTeam (root = props.teamRun?.rootId ?? '', page: TeamTab = 'roster') {
  if (!props.goal) return
  workspaceOpen.value = false
  detailsOpen.value = false
  const parent = subagentRoot(root)
  teamRequest.value = { root: parent ?? root, page, batchAnchor: parent ? root : '' }
  void nextTick(() => rail.value?.focus({ preventScroll: true }))
}
function closeTeam () {
  teamRequest.value = undefined
  void nextTick(() => root.value?.querySelector<HTMLElement>('[data-bot-team]')?.focus({ preventScroll: true }))
}
function teamDraft (text: string) {
  if (compact.value) closeTeam()
  talk()
  const id = props.goal?.id
  void nextTick(() => { if (id && id === props.goal?.id) composer.value?.focus(text) })
}
const drawerOpen = computed(() => compact.value && (detailsVisible.value || workspaceOpen.value || !!teamRequest.value))
const menuOpen = ref(false)
const rail = ref<HTMLElement>()
const titleField = ref<HTMLInputElement>()
const composer = ref<InstanceType<typeof BotComposer>>()
const view = ref<'activity' | 'chat' | 'automation'>('chat')
const automationLoaded = ref(false)
function automate () {
  automationLoaded.value = true
  view.value = 'automation'
}
const showDraftHistory = ref(false)
const earlierReport = ref<{ run: LongTermGoalRun; review?: LongTermGoalDailyReview } | null>(null)
const activityViewport = ref<HTMLElement>()
const chatViewport = ref<HTMLElement>()
const contentViewport = computed(() => props.goal && view.value === 'activity' ? activityViewport.value : chatViewport.value)
const { height: contentHeight } = useElementSize(contentViewport)
const { pages, manual: browserManual, blocked: browserBlocked, openPages, viewedPage } = useBotPages(() => props.goal?.id ?? '')
const filePreview = { active: false, filePath: '', lineCount: 0, added: 0, removed: 0 }
const promptSamples = [
  { icon: 'message', id: 'account' },
  { icon: 'target', id: 'growth' },
  { icon: 'timer', id: 'quant' },
  { icon: 'globe', id: 'watch' },
  { icon: 'folder-open', id: 'folder' },
  { icon: 'document', id: 'brief' }
]
watch(compact, () => { detailsOpen.value = false })
function toggleDetails () {
  detailsOpen.value = workspaceOpen.value || teamRequest.value ? compact.value : !detailsOpen.value
  teamRequest.value = undefined
  workspaceOpen.value = false
  if (compact.value) {
    void nextTick(() => {
      if (detailsOpen.value) rail.value?.focus()
      else root.value?.querySelector<HTMLElement>('[data-bot-details]')?.focus()
    })
  }
}
function toggleWorkspace () {
  teamRequest.value = undefined
  workspaceOpen.value = !workspaceOpen.value
  if (compact.value) detailsOpen.value = false
  void nextTick(() => {
    if (workspaceOpen.value) rail.value?.focus()
    else root.value?.querySelector<HTMLElement>('[data-bot-workspace]')?.focus()
  })
}
function closeDrawer (event?: KeyboardEvent) {
  if (event?.defaultPrevented) return
  if (!drawerOpen.value || preview.value || activeDialog.value || settingsOpen.value) return
  if (teamRequest.value) closeTeam()
  else if (workspaceOpen.value) toggleWorkspace()
  else toggleDetails()
}
const starterProjects = ref<string[]>([])
const starter = ref('')
async function useSample (id: string) {
  const seed = (key: string) => sampleLabel(key + 'Seed')
  composer.value?.focus(seed(id), starter.value ? seed(starter.value) : undefined)
  starter.value = id
  starterProjects.value = []
  if (id === 'folder') void composer.value?.pickFolder()
  if (id === 'brief') {
    const items = await window.electronAPI?.listProjects?.().catch(() => [])
    if (fresh.value && starter.value === id) {
      starterProjects.value = (items || []).filter(item => item.id).map(item => String(item.name || item.id))
    }
  }
}

const historyScope = ref<'all' | 'chat' | 'decisions' | 'runs'>('all')
function sampleLabel (key: string) {
  return t((/^(account|growth|quant)/.test(key) ? 'chatUi.botAutomation.' : 'chatUi.botDesk.') + key)
}
function pickStarterProject (event: Event) {
  const name = (event.target as HTMLSelectElement).value
  if (!name) return
  composer.value?.focus(t('chatUi.botAutomation.useProject', { name }))
  starterProjects.value = []
}

function openHistory (scope: typeof historyScope.value) {
  historyScope.value = scope
  activeDialog.value = 'history'
}

function quoteHistory (text: string) {
  closeDialog()
  talk()
  void nextTick(() => composer.value?.focus(text))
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
const messageListRef = ref<{ readingLatest: boolean; scrollToBottom: () => void } | null>(null)
const readingLatest = computed(() => view.value === 'chat' && !activeDialog.value && !settingsOpen.value
  && !drawerOpen.value && !preview.value && (Boolean(props.error) || messageListRef.value?.readingLatest === true))

function showLatest () {
  talk()
  void nextTick(() => messageListRef.value?.scrollToBottom())
}

defineExpose({ readingLatest, showLatest, showTeam, teamDraft })

type ExtendedBotSettings = {
  teamEnabled?: boolean
  teamMaxParallel?: number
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
    teamEnabled: source.teamEnabled === true,
    teamMaxParallel: source.teamMaxParallel,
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
    teamEnabled: (patch.teamEnabled ?? current.teamEnabled) === true,
    teamMaxParallel: patch.teamMaxParallel ?? current.teamMaxParallel,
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
  if (createSettings.value.teamEnabled === true) options.teamEnabled = true
  if (createSettings.value.teamMaxParallel) options.teamMaxParallel = createSettings.value.teamMaxParallel
  if (createSettings.value.localAgentWriteEnabled === true) options.localAgentWriteEnabled = true
  if (createSettings.value.extraWorkspaceFolders?.length) options.extraWorkspaceFolders = createSettings.value.extraWorkspaceFolders
  const scopes = createSettings.value.memoryShareScopes
  if (Array.isArray(scopes) && JSON.stringify(scopes) !== JSON.stringify(['agent', 'project'])) options.memoryShareScopes = scopes
  if (createSettings.value.acceptanceChecks?.length) options.acceptanceChecks = createSettings.value.acceptanceChecks
  return options
}

type ComposerEdits = Partial<Pick<BotSettings, 'providerId' | 'modelId' | 'reasoningEffort' | 'temperature' | 'authMode'>>
const pendingEdits = ref<ComposerEdits | null>(null)
const createSettings = ref<FullBotSettings>(extendedSettings({}))
const selectedAnswers = ref<Record<string, string>>({})
const customAnswers = ref<Record<string, string>>({})
const titleDraft = ref('')
const editingTitle = ref(false)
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
const running = computed(() => props.goal?.status === 'active' && (isBotRunning(props.goal) ||
  liveRun.value?.status === 'running' || liveRun.value?.status === 'reviewing'))
const runnable = computed(() => Boolean(props.goal && canRunBot(props.goal) && !running.value && !pendingEdits.value && !props.loading && !props.streamingReplan))
const memories = computed(() => props.snapshot?.memories?.filter(item => item.goalId === props.goal?.id) || [])
const memoryStats = computed(() => props.goal ? props.snapshot?.memoryStats?.[props.goal.id] : undefined)
const conversations = computed(() => (props.snapshot?.conversations || []).filter(turn => turn.goalId === props.goal?.id))
// Capture the boundary on entry so a background run never pushes a conversation out from under the reader.
const lastRunOnOpen = ref('')
// A daily review and a previous target must not supply today's check results.
const executions = computed(() => {
  const reviewIds = new Set(reviews.value.map(review => review.runId))
  const changed = props.goal?.targetChangedAt
  return runs.value.filter(run => run.status !== 'reviewing' && !reviewIds.has(run.id) && (!changed || run.startedAt >= changed))
})
const recentRun = computed(() => executions.value[0])
const overview = computed(() => recentRun.value && botRunOverview(recentRun.value, t))
const recentProgress = computed(() => overview.value?.summary || props.goal?.progressSummary)
const recentAt = computed(() => recentRun.value?.startedAt || props.goal?.lastRunAt)
const retryRun = computed(() => !running.value && props.goal?.status === 'active' &&
  props.goal.lastRunStatus === 'failed' && recentRun.value?.status === 'failed' && !botRunStopped(recentRun.value) ? recentRun.value : null)
const recentSteps = computed(() => recentRun.value ? botRecentSteps(recentRun.value) : [])
const live = computed(() => running.value && recentRun.value?.status === 'running')
// Keep whole exchanges together. A long break starts a new thread on screen only.
const focusedTurns = computed(() => {
  const turns = conversations.value
  const cutoff = lastRunOnOpen.value
  if (cutoff && turns[0]?.createdAt < cutoff && !pendingCount.value && recentProgress.value) return []
  let exchanges = 0
  for (const [index, turn] of turns.entries()) {
    if (turn.role !== 'user') continue
    const prior = turns[index + 1]
    if (++exchanges >= 3 || (prior && (prior.createdAt < cutoff || Date.parse(turn.createdAt) - Date.parse(prior.createdAt) > 30 * 60_000))) {
      return turns.slice(0, index + 1)
    }
  }
  return turns
})
const showLiveFocus = computed(() => live.value && !!(adjustMessages.value.length || pendingCount.value))
const focusText = computed(() => {
  const goal = props.goal
  if (!goal) return ''
  if (showLiveFocus.value) return recentProgress.value
  const focus = goal.status === 'active' && (goal.todayFocus || goal.nextTasks?.find(task => task.status === 'running' || task.status === 'todo')?.title)
  return botPlanPreview(focus || goal.objective) || botPlanPreview(goal.objective) || goal.title
})
const latestDecision = computed(() => {
  const turn = focusedTurns.value[0]
  if (turn?.role !== 'assistant') return null
  const change = props.snapshot?.changeSets?.find(item => item.goalId === turn.goalId &&
    item.id === turn.appliedChangeId && item.status !== 'draft')
  const requests = (props.snapshot?.capabilityRequests || []).filter(request =>
    request.goalId === turn.goalId && request.source === 'conversation' && request.sourceTurnId === turn.id)
  const approved = requests.filter(item => item.status === 'approved').length
  const rejected = requests.filter(item => item.status === 'rejected').length
  const text = [
    change && t(change.status === 'applied' ? 'chatUi.botDesk.changeApplied' : 'chatUi.botDesk.changeCancelled'),
    approved && t('chatUi.botDesk.allowed', { count: approved }),
    rejected && t('chatUi.botDesk.declined', { count: rejected })
  ].filter(Boolean).join(' · ')
  return text ? { text, icon: change?.status === 'applied' || approved ? 'check' : 'x' } : null
})
const draftChangeSets = computed(() => (props.snapshot?.changeSets || []).filter(item => item.goalId === props.goal?.id && item.status === 'draft'))
const latestReview = computed(() => reviews.value[0] || null)
const openInterventions = computed(() => (props.goal?.openInterventions || []).filter(item => item.status === 'open'))
watchPostEffect(cleanup => {
  const target = sidebarNotificationFocus.value
  if (!target || !props.goal || activeDialog.value || preview.value || settingsOpen.value) return
  const decision = target.kind === 'intervention' && target.goalId === props.goal.id &&
    openInterventions.value.some(item => item.id === target.id)
  const dock = target.kind === 'request' && target.conversationId === botWorkspaceId(props.goal.id)
  if (!decision && !dock) return
  // A narrow auxiliary drawer can hide the decision list. Leave any open
  // answer dialog, its unsent inputs and the visible team dock untouched.
  if (drawerOpen.value && !(dock && teamRequest.value)) {
    detailsOpen.value = workspaceOpen.value = false
    teamRequest.value = undefined
  }
  if (!decision || props.streamingReplan) return
  const rows = root.value?.querySelectorAll<HTMLElement>('[data-notification-intervention]')
  const row = Array.from(rows || []).find(el => el.dataset.notificationIntervention === target.id)
  cleanup(revealNotificationTarget(target, row))
})
const selectedIntervention = computed(() => openInterventions.value.find(item => item.id === activeInterventionId.value))
watch([activeInterventionId, selectedIntervention], ([id, selected]) => {
  if (id && !selected && activeDialog.value === 'intervention') closeDialog()
})
const activeRun = computed(() => runs.value.find(item => item.id === activeRunId.value) ||
  (earlierReport.value?.run.id === activeRunId.value ? earlierReport.value.run : null))
const { projects, preview, follow, dismissPreview } = useBotWorkspace(() => props.goal, messageId =>
  messageId ? conversations.value.find(turn => turn.id === messageId)?.outputFiles : activeRun.value?.outputFiles)
const activeReview = computed(() => reviews.value.find(review => review.runId === activeRun.value?.id) || earlierReport.value?.review)
watch(activeRun, run => {
  if (!run && activeDialog.value === 'run') closeDialog()
})
const activeMemoryCompaction = computed(() => (
  props.goal?.id && props.memoryCompaction?.goalId === props.goal.id
    ? props.memoryCompaction
    : null
))
const composerError = ref('')
let lastSave: Promise<void> | undefined
const settingsValue = computed(() => {
  if (!props.goal) return createSettings.value
  return pendingEdits.value ? { ...props.goal, ...pendingEdits.value } : props.goal
})
const currentProvider = computed(() => providers.value.find(item => item.id === settingsValue.value.providerId)
  || providers.value.find(item => item.id === props.activeProviderId)
  || providers.value[0])
const currentProviderId = computed(() => currentProvider.value?.id || '')
const currentModelId = computed(() => {
  const provider = currentProvider.value
  const modelId = settingsValue.value.modelId
  if (modelId && provider?.models.includes(modelId)) return modelId
  if (props.selectedModel && provider?.models.includes(props.selectedModel)) return props.selectedModel
  return provider?.activeModel || provider?.models[0] || ''
})
const composerModelPicker = computed(() => currentProvider.value ? {
  providers: providers.value,
  activeProviderId: currentProviderId.value,
  selectedModel: currentModelId.value,
  title: t('chatUi.executionProvider'),
  disabled: busy.value || props.loading,
  showTuning: true,
  ...botModelTuning(currentProvider.value, currentModelId.value, settingsValue.value.reasoningEffort),
  temperature: settingsValue.value.temperature ?? null
} : undefined)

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

const standaloneRequests = computed(() => pendingCapabilityRequests.value.filter(request =>
  request.source !== 'conversation' || !draftChangeSets.value.some(change => change.sourceTurnId === request.sourceTurnId)))
const pendingCount = computed(() => pendingCapabilityRequests.value.length + draftChangeSets.value.length)
const settingsExpanded = ref(false)
watch(() => standaloneRequests.value[0]?.id, () => { settingsExpanded.value = true }, { immediate: true })

async function resolveCapabilityRequest (request: CapabilityRequest, decision: 'approve' | 'reject'): Promise<void> {
  const goal = props.goal
  if (!goal || goal.id !== request.goalId || capabilityBusy.value[request.id]) return
  const api = window.electronAPI as unknown as BotCapabilityApi | undefined
  if (typeof api?.resolveBotCapabilityRequest !== 'function') {
    capabilityError.value = t('chatUi.bot.capabilityRequestUnavailable')
    return
  }
  capabilityError.value = ''
  capabilityBusy.value = { ...capabilityBusy.value, [request.id]: true }
  try {
    await api.resolveBotCapabilityRequest(goal.id, request.id, decision)
    if (props.goal?.id === goal.id) resolvedCapabilityRequestIds.value = [...resolvedCapabilityRequestIds.value, request.id]
  } catch (cause) {
    if (props.goal?.id !== goal.id) return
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
const streaming = computed(() => props.goal ? !!props.streamingAdjust || !!props.streamingReplan : !!props.streamingCreate)
const busy = computed(() => streaming.value || (!props.goal && !!props.confirmingCreation))
const creationPrompt = computed(() => {
  if (props.goal) return undefined
  if (fresh.value) return t('chatUi.botDesk.createPrompt')
  return t(props.pendingCreationConfirm ? 'chatUi.botDesk.revisePrompt' : 'chatUi.botDesk.clarifyPrompt')
})
const canRequestPlan = computed(() => {
  if (props.goal || busy.value || props.loading || props.pendingCreationConfirm) return false
  const last = props.createConversationHistory?.at(-1)
  return last?.role === 'assistant' && last.blocks?.some(block => block.kind === 'content') &&
    !last.blocks.some(block => block.kind === 'error')
})

function requestCreationPlan () {
  if (!canRequestPlan.value) return
  showDraftHistory.value = false
  emit('create', t('chatUi.botDesk.requestPlan'), { ...creationOptions(), requestProposal: true })
}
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
    lastSave = undefined
    pendingEdits.value = null
    composerError.value = ''
    createSettings.value = extendedSettings(props.creationSettings || {})
    resolvedCapabilityRequestIds.value = []
    capabilityBusy.value = {}
    capabilityError.value = ''
    closeDialog()
    detailsOpen.value = false
    workspaceOpen.value = false
    teamRequest.value = undefined
    menuOpen.value = false
    view.value = 'chat'
    starter.value = ''
    starterProjects.value = []
    automationLoaded.value = false
    lastRunOnOpen.value = props.hasUnreadReply ? '' : props.goal?.lastRunAt || ''
    showDraftHistory.value = false
  },
  { immediate: true }
)

watch(
  () => props.goal?.title,
  (title) => {
    if (!editingTitle.value) titleDraft.value = title || ''
  }
)

// A draft starts with the visible language model. Existing Bots may follow
// the global model, so never write fallback IDs into a saved Bot.
watch([() => props.goal?.id, currentProviderId, currentModelId], ([goalId, providerId, modelId]) => {
  if (goalId) return
  createSettings.value.providerId = providerId || null
  createSettings.value.modelId = modelId || null
}, { immediate: true })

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

const resumeLabel = computed(() => t(props.goal?.status === 'paused' ? 'chatUi.resumeGoal' : 'chatUi.botAutomation.reenable'))

function statusLabel (goal: LongTermGoalDefinition): string {
  if (goal.status === 'paused') return t('chatUi.longTermGoalPaused')
  if (goal.status === 'completed') return t('chatUi.longTermGoalCompleted')
  if (goal.status === 'archived') return t('chatUi.longTermGoalArchived')
  if (openInterventions.value.length) return t('chatUi.longTermGoalNeedsInput')
  if (running.value || props.loading) return t('chatUi.longTermGoalRunning')
  if (goal.lastRunStatus === 'failed') return t('chatUi.executionFailed')
  if (goal.automationMode === 'on_demand') return t('chatUi.botAutomation.on_demand')
  return goal.nextRunAt ? t('chatUi.longTermGoalReady') : t('chatUi.longTermGoalActive')
}

function closeDialog (): void {
  activeDialog.value = null
  activeRunId.value = null
  earlierReport.value = null
  activeInterventionId.value = null
  selectedAnswers.value = {}
  customAnswers.value = {}
}

function openRun (runId: string, run?: LongTermGoalRun, review?: LongTermGoalDailyReview): void {
  if (run && (run.goalId !== props.goal?.id || run.id !== runId)) return
  earlierReport.value = run ? { run, review } : null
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

// Snapshot refreshes must preserve message identity, especially while scrolling and selecting text.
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

function asUserMessage (content: string, images?: string[], turnId?: string): ChatMessage {
  content = applications.userText(content)
  const imageList = normalizeImageList(images)
  if (imageList.length === 0) {
    return memoizeMessage(
      turnId || `user:${content}`,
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
    turnId || `user:${hashStr(content)}:${signature}`,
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
  // Keep completed replies conversational. The history view has the full tool trace.
  const { id, content } = turn
  const speakerName = props.goal?.title || 'Bot'
  return memoizeMessage(`turn:${id}`, JSON.stringify([speakerName, content]), () => ({
    id, role: 'assistant', content, speakerName,
    blocks: [{ id: `goal_turn_content_${id}`, kind: 'content', content }]
  }))
}

const adjustMessages = computed<ChatMessage[]>(() => {
  const turns = [...focusedTurns.value].reverse()
    .map(turn => turn.role === 'user' ? asUserMessage(turn.content, turn.images, turn.id) : asConversationTurnMessage(turn))
  if (props.streamingAdjust) {
    return [...turns, asUserMessage(props.streamingAdjust.userContent, props.streamingAdjust.images), props.streamingAdjust.message]
  }
  if (props.streamingReplan?.goalId === props.goal?.id && props.streamingReplan) return [...turns, props.streamingReplan.message]
  return turns
})

const createMessages = computed<ChatMessage[]>(() => {
  const history = props.createConversationHistory || []
  const base = (showDraftHistory.value ? history : history.slice(-6)).map(message => {
    if (message.role !== 'user') return message
    const parts = message.content
    const text = typeof parts === 'string' ? parts : parts.find(part => part.type === 'text')?.text
    if (!text?.includes('search_tools')) return message
    const images = typeof parts === 'string' ? [] : parts.flatMap(part => part.image_url?.url || [])
    return asUserMessage(text, images, message.id)
  })
  if (props.streamingCreate) {
    return [...base, asUserMessage(props.streamingCreate.userContent, props.streamingCreate.images), props.streamingCreate.message]
  }
  return base
})

function sendDialogMessage (text: string, images?: string[]): void {
  const goal = props.goal
  text = text.trim()
  const imageList = normalizeImageList(images)
  if (busy.value || pendingEdits.value || (!text && imageList.length === 0)) return
  if (!goal) {
    showDraftHistory.value = false
    emit('create', text, {
      ...creationOptions(),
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
    createSettings.value = merged
    emit('update:creationSettings', merged)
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

async function updateComposerSettings (patch: ComposerEdits) {
  if (busy.value || props.loading) return
  const current = settingsValue.value
  if ((Object.keys(patch) as (keyof ComposerEdits)[]).every(key => (current[key] ?? null) === patch[key])) return
  const goal = props.goal
  if (!goal) return saveBotSettings({ ...createSettings.value, ...patch })
  if (running.value && !window.confirm(t('chatUi.bot.interruptRun'))) return

  // Keep rapid slider changes in order. Only send the fields the user changed.
  composerError.value = ''
  pendingEdits.value = { ...pendingEdits.value, ...patch }
  const save = (lastSave ?? Promise.resolve()).then(() => props.saveSettings(goal, patch))
  const pending = save.catch(cause => {
    if (props.goal?.id === goal.id) composerError.value = t('common.saveFailed', {
      message: cause instanceof Error ? cause.message : String(cause)
    })
  })
  lastSave = pending
  await pending
  if (lastSave === pending) {
    pendingEdits.value = null
    lastSave = undefined
  }
}

function changeModel (providerId: string, modelId: string) {
  const provider = providers.value.find(item => item.id === providerId)
  if (!provider?.models.includes(modelId)) return
  if (providerId === currentProviderId.value && modelId === currentModelId.value) return
  const tuning = botModelTuning(provider, modelId, settingsValue.value.reasoningEffort)
  return updateComposerSettings({ providerId, modelId, reasoningEffort: tuning.reasoningStrength ?? null })
}

function setComposerStrength (value: string) {
  const reasoningEffort = normalizeReasoningEffortLevel(value)
  if (reasoningEffort && composerModelPicker.value?.reasoningEffortOptions.includes(reasoningEffort)) {
    return updateComposerSettings({ reasoningEffort })
  }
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
  if (active) void nextTick(() => composer.value?.focus(fresh.value ? props.creationSeed : undefined))
}, { immediate: true })
</script>

<template>
  <section ref="root" class="bot-desk" @keydown.esc="closeDrawer">
    <header class="desk-bar" :inert="drawerOpen && !teamRequest">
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
      <h1 v-else><span class="draft-title">{{ creationTitle || t(fresh ? 'chatUi.newLongTermGoal' : 'chatUi.defaultLongTermGoalTitle') }}</span></h1>
      <span v-if="goal" role="status" class="status" :class="statusTone" :title="statusLabel(goal)">
        <i></i><span>{{ statusLabel(goal) }}</span>
      </span>
      <span v-else-if="!fresh" role="status" class="status">{{ t('chatUi.botPendingCreation') }}</span>
      <div class="desk-actions">
        <template v-if="goal">
          <UiButton v-if="pages.length" type="button" size="sm" variant="secondary" data-testid="bot-pages-open" :aria-pressed="!!viewedPage"
            :title="t('chatUi.botPages.open')" :aria-label="t('chatUi.botPages.open')" @click="openPages">
            <UiIcon name="globe" />
            <span>{{ t(browserManual ? 'chatUi.botPages.manual' : browserBlocked ? 'chatUi.botPages.needsUser' : 'chatUi.botPages.open') }}</span>
          </UiButton>
          <UiButton v-if="goal.status === 'active' && !openInterventions.length && !running" type="button" size="sm" class="run"
            data-bot-run :disabled="!runnable" :aria-label="t('chatUi.runNow')" :title="t('chatUi.runNow')" @click="emit('runNow', goal.id)">
            <UiIcon :name="loading ? 'hourglass' : 'play'" /><span>{{ t('chatUi.runNow') }}</span>
          </UiButton>
          <UiButton v-if="goal.status === 'active'" type="button" size="icon-sm" variant="ghost" data-bot-pause
            :aria-label="t('chatUi.pauseGoal')" :title="t('chatUi.pauseGoal')" @click="emit('pause', goal)">
            <UiIcon name="pause" />
          </UiButton>
          <UiButton v-else type="button" size="sm" data-bot-resume :aria-label="resumeLabel" :title="resumeLabel" @click="emit('resume', goal)">
            <UiIcon name="play" /><span>{{ resumeLabel }}</span>
          </UiButton>
        </template>
        <UiButton type="button" size="icon-sm" variant="ghost" data-bot-settings :disabled="!!pendingEdits || (!goal && busy)"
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
          <slot name="inbox" />
          <UiButton v-if="goal.teamEnabled || teamRun" type="button" size="sm" :variant="teamRequest ? 'secondary' : 'ghost'"
            data-bot-team :aria-expanded="!!teamRequest" :aria-label="t('team.botBoard')" :title="t('team.botBoard') + ' · ' + teamLabel"
            @click="teamRequest ? closeTeam() : showTeam()">
            <Network class="size-4" /><span>{{ teamLabel }}</span>
          </UiButton>
          <UiButton type="button" size="sm" :variant="workspaceOpen ? 'secondary' : 'ghost'" data-bot-workspace :aria-expanded="workspaceOpen"
            :title="t('chatUi.bot.preferences.workspace')" :aria-label="t('chatUi.bot.preferences.workspace')" @click="toggleWorkspace">
            <UiIcon name="folder-open" /><span>{{ t('chatUi.bot.preferences.workspace') }}</span>
          </UiButton>
          <UiButton type="button" size="icon-sm" variant="ghost" data-bot-details :aria-expanded="detailsVisible"
            :aria-label="t('chatUi.botDesk.details')" :title="t('chatUi.botDesk.details')" @click="toggleDetails">
            <UiIcon name="panel-right" />
          </UiButton>
        </template>
      </div>
    </header>

    <div class="desk-body" :class="{ fresh }">
      <main :key="goal?.id || 'create'" :inert="drawerOpen"
        :style="{ '--chat-dock-overlap': attentionHeight + 'px', '--bot-content-height': contentHeight + 'px' }">
        <template v-if="goal">
          <div class="nav">
            <UiButton size="inline" variant="ghost" data-bot-chat :aria-pressed="view === 'chat'" @click="talk">
              <UiIcon name="message" />{{ t('chatUi.botDesk.chat') }}
              <i v-if="busy || pendingCount"></i>
            </UiButton>
            <UiButton size="inline" variant="ghost" data-bot-activity :aria-pressed="view === 'activity'" @click="view = 'activity'">
              <UiIcon name="list-tree" />{{ t('chatUi.botDesk.activity') }}
            </UiButton>
            <UiButton size="inline" variant="ghost" data-bot-automation :aria-pressed="view === 'automation'" @click="automate">
              <UiIcon name="calendar" />{{ t('chatUi.botAutomation.title') }}
            </UiButton>
            <UiButton size="inline" variant="ghost" data-bot-history @click="openHistory('all')">
              <UiIcon name="clock" />{{ t('chatUi.botHistory.title') }}
            </UiButton>
            <UiButton v-if="goal.status === 'active' && !openInterventions.length && goal.nextRunAt && !running && view !== 'automation'" variant="ghost" size="inline" class="wake" :title="formatTime(goal.nextRunAt)" @click="automate">
              {{ t('chatUi.botDesk.wake', { time: wakeTime(goal.nextRunAt) }) }}
            </UiButton>
          </div>
          <div v-if="openInterventions.length || streamingReplan" class="decisions">
            <p v-if="streamingReplan" role="status">{{ t('chatUi.botDesk.replanning') }}</p>
            <template v-else>
              <div v-for="item in openInterventions" :key="item.id" tabindex="-1" :data-notification-intervention="item.id">
                <UiButton variant="ghost" size="row" class="decision" @click="openInterventionDialog(item.id)">
                  <UiIcon name="alert" /><span><strong>{{ item.title }}</strong><small>{{ item.summary }}</small></span>
                  <b>{{ t('chatUi.botDesk.answer') }}</b><UiIcon name="chevron-right" />
                </UiButton>
              </div>
            </template>
          </div>
          <div v-if="teamRun && !teamRequest && view === 'chat'" class="bot-team-line column">
            <UiButton type="button" variant="ghost" size="sm" :title="teamRun.label" data-bot-roster @click="showTeam()">
              <Network />{{ t('team.roster') }}
              <span v-if="teamSummary?.members">{{ t('team.boardMembers', { n: teamSummary.members }) }}</span>
              <span v-if="teamRunning">{{ t('team.inProgress', { n: teamRunning }) }}</span>
              <span v-if="teamSummary?.quiet">{{ t('team.quietCount', { n: teamSummary.quiet }) }}</span>
              <span v-if="teamSummary?.queued">{{ t('team.queued', { n: teamSummary.queued }) }}</span>
              <span v-if="teamSummary?.attention" class="attention">{{ t('team.attention', { n: teamSummary.attention }) }}</span>
              <span v-else-if="teamRun.status !== 'live'">{{ t('team.' + teamRun.status) }}</span>
            </UiButton>
            <UiButton type="button" variant="ghost" size="sm" data-bot-office :aria-label="t('team.office')" @click="showTeam(teamRun.rootId, 'office')">
              <Building2 /><span>{{ t('team.office') }}</span>
            </UiButton>
            <UiButton type="button" variant="ghost" size="sm" :aria-label="t('team.timeline')" @click="showTeam(teamRun.rootId, 'timeline')">
              <ChartGantt /><span>{{ t('team.timeline') }}</span>
            </UiButton>
            <UiButton type="button" variant="ghost" size="sm" :aria-label="t('team.deliveries')" @click="showTeam(teamRun.rootId, 'deliveries')">
              <Files /><span>{{ t('team.deliveries') }}</span>
            </UiButton>
          </div>
          <BotMetricProgress v-if="view === 'chat' && goal.metricTarget" class="column" :target="goal.metricTarget"
            :reading="goal.lastMetricReading" :runs="runs" :target-changed-at="goal.targetChangedAt" compact @details="view = 'activity'" />
          <div v-if="view === 'chat'" class="focus-line column">
            <UiButton size="inline" variant="ghost" class="focus-text" :title="focusText" @click="view = 'activity'">
              <UiIcon name="target" /><b>{{ t(showLiveFocus ? 'chatUi.toolStatusRunning' : 'chatUi.botDesk.focus') }}</b><span>{{ focusText }}</span>
            </UiButton>
            <UiButton v-if="recentRun && (adjustMessages.length || pendingCount)" size="inline" variant="ghost" class="earlier" data-bot-recent @click="openRun(recentRun.id)">
              {{ t('chatUi.botAutomation.lastReport') }}<UiIcon name="chevron-right" />
            </UiButton>
            <UiButton v-else-if="conversations.length > focusedTurns.length" size="inline" variant="ghost" class="earlier" @click="openHistory('chat')">
              {{ t('chatUi.botDesk.earlier') }}<UiIcon name="chevron-right" />
            </UiButton>
          </div>
          <UiButton v-else-if="pendingCount" variant="secondary" size="sm" class="column pending-link" @click="talk">
            <UiIcon name="bell" />{{ t('chatUi.botDesk.pendingSettings', { count: pendingCount }) }}<UiIcon name="chevron-right" />
          </UiButton>
          <div v-if="retryRun && view === 'chat' && (adjustMessages.length || pendingCount)" class="failure run-failure column">
            <UiIcon name="alert" />{{ t('chatUi.botAutomation.failure') }}
            <UiButton size="xs" type="button" variant="link" @click="openRun(retryRun.id)">{{ t('chatUi.botAutomation.inspect') }}</UiButton>
            <UiButton size="xs" type="button" variant="secondary" :disabled="!runnable" @click="emit('runNow', goal.id)">{{ t('chatUi.botAutomation.retry') }}</UiButton>
          </div>
        </template>
        <div v-if="goal && automationLoaded" v-show="view === 'automation'" class="activity-scroll">
          <BotAutomation class="column" :key="goal.id" :goal="goal" :busy="running || busy || !!pendingEdits || !!loading" :save="saveSettings" />
        </div>
        <div v-if="goal" v-show="view === 'activity'" ref="activityViewport" class="activity-scroll">
          <div class="column">
            <section class="mission">
              <div class="eyebrow">
                <span>{{ t(goal.completionPolicy === 'until_verified' ? 'chatUi.bot.until_verified' : 'chatUi.bot.continuous') }}</span>
                <span v-if="phase">{{ phase }}</span>
              </div>
              <h2>{{ goal.objective }}</h2>
              <BotMetricProgress v-if="goal.metricTarget" :target="goal.metricTarget" :reading="goal.lastMetricReading"
                :runs="runs" :target-changed-at="goal.targetChangedAt" @report="openRun" @edit="automate" />
            </section>
            <BotActivityFeed :goal="goal" :runs="runs" :reviews="reviews" :running="running || !!loading" @report="openRun" />
          </div>
        </div>
        <UiButton v-if="!goal && (createConversationHistory?.length || 0) > 6" variant="ghost" size="sm"
          class="draft-toggle" :aria-expanded="showDraftHistory" @click="showDraftHistory = !showDraftHistory">
          <UiIcon name="clock" />{{ t(showDraftHistory ? 'chatUi.botDesk.recent' : 'chatUi.botDesk.earlier') }}
        </UiButton>
        <div v-if="fresh" class="welcome column">
          <div class="welcome-mark"><UiIcon name="bot" /></div>
          <h2>{{ t('chatUi.botDesk.createTitle') }}</h2>
          <p>{{ t('chatUi.botDesk.createIntro') }}</p>
        </div>
        <div v-else-if="!goal || view === 'chat'" ref="chatViewport" class="chat">
          <MessageList v-if="!goal || adjustMessages.length || pendingCount" ref="messageListRef" :messages="goal ? adjustMessages : createMessages"
            @open-subagent="(id, _, page) => showTeam(id, page)" @open-subagents="showTeam()"
            :file-preview="filePreview" :is-loading="busy" assistant-icon="svg:bot" :assistant-name="goal?.title || 'Bot'"
            @open-file-path="follow">
            <template #followup>
              <BotOutputFiles v-if="goal && !busy && focusedTurns[0]?.role === 'assistant' && focusedTurns[0].outputFiles?.length" :source="focusedTurns[0]" />
              <div v-if="canRequestPlan" class="followup draft-guide">
                <span>{{ t('chatUi.botDesk.draftHint') }}</span>
                <UiButton size="sm" type="button" variant="secondary" data-bot-draft-plan @click="requestCreationPlan">
                  <UiIcon name="clipboard" />{{ t('chatUi.botDesk.draftPlan') }}
                </UiButton>
              </div>
              <div v-if="pendingCreationConfirm || (!busy && (pendingCount || latestDecision))" class="followup">
                <template v-if="goal && !busy">
                  <UiButton v-if="latestDecision" size="xs" variant="ghost" class="decision-log" @click="openHistory('decisions')">
                    <UiIcon :name="latestDecision.icon" />
                    {{ latestDecision.text }}
                    <span>{{ t('chatUi.botDesk.checkDecisions') }}</span><UiIcon name="chevron-right" />
                  </UiButton>
                  <section v-if="standaloneRequests.length" class="capability-requests">
                    <UiButton size="sm" variant="ghost" class="request-toggle" :aria-expanded="settingsExpanded" @click="settingsExpanded = !settingsExpanded">
                      <UiIcon name="shield" />{{ t('chatUi.botDesk.pendingSettings', { count: standaloneRequests.length }) }}
                      <UiIcon name="chevron-right" />
                    </UiButton>
                    <template v-if="settingsExpanded">
                      <article v-for="request in standaloneRequests" :key="request.id">
                        <div><strong>{{ describeBotRequest(request, t) }}</strong>
                          <p v-if="request.reason || request.summary">{{ request.reason || request.summary }}</p>
                        </div>
                        <div class="request-actions">
                          <UiButton type="button" size="xs" variant="ghost" :disabled="!!capabilityBusy[request.id]"
                            @click="resolveCapabilityRequest(request, 'reject')">{{ t('chatUi.bot.capabilityRequestReject') }}</UiButton>
                          <UiButton type="button" size="xs" :disabled="!!capabilityBusy[request.id]"
                            @click="resolveCapabilityRequest(request, 'approve')">{{ t('chatUi.bot.capabilityRequestApprove') }}</UiButton>
                        </div>
                      </article>
                    </template>
                  </section>
                  <GoalCreationConfirmCard v-for="change in draftChangeSets" :key="change.id"
                    :change="change" :requests="pendingCapabilityRequests" :running="running"
                    @confirm="emit('applyChangeSet', change.id, $event)"
                    @cancel="emit('cancelChangeSet', change.id)" @adjust="talk" />
                </template>
                <GoalCreationConfirmCard v-if="!goal && pendingCreationConfirm" :key="pendingCreationConfirm.changeSet.id"
                  :busy="confirmingCreation" :change="pendingCreationConfirm.changeSet" :requests="pendingCreationConfirm.requests"
                  :settings="createSettings" :proposal="pendingCreationConfirm.proposal"
                  @confirm="(ids, launch) => emit('confirmCreation', pendingCreationConfirm!.changeSet.id, ids, launch)"
                  @cancel="emit('cancelCreation', pendingCreationConfirm!.changeSet.id)"
                  @adjust="emit('reviseCreation'); composer?.focus()" />
              </div>
            </template>
          </MessageList>
          <section v-else-if="recentProgress && (recentRun || goal.lastRunAt)" class="recap column">
            <div class="recap-heading" :class="{ incomplete: retryRun }">
              <UiIcon :name="retryRun ? 'alert' : 'bot'" />
              <strong>{{ t(retryRun ? 'chatUi.botAutomation.failure' : live ? 'chatUi.toolStatusRunning' : 'chatUi.botDesk.progress') }}</strong>
              <time v-if="recentAt" :datetime="recentAt">{{ wakeTime(recentAt) }}</time>
              <UiButton v-if="retryRun" variant="secondary" type="button" size="xs" :disabled="!runnable" @click="emit('runNow', goal.id)">
                <UiIcon name="refresh" />{{ t('chatUi.botAutomation.retry') }}
              </UiButton>
            </div>
            <p role="status"><BotFileText :text="recentProgress" :outputs="recentRun?.outputFiles" /></p>
            <div v-if="recentSteps.length" :key="recentRun?.id" class="recent-steps">
              <div class="step-heading">
                <strong>{{ t('chatUi.botRun.recent') }}</strong>
                <UiButton type="button" size="inline" variant="link" @click="view = 'activity'">
                  {{ t('chatUi.botDesk.activity') }}<UiIcon name="chevron-right" />
                </UiButton>
              </div>
              <BotToolRun v-for="step in recentSteps" :key="step.id" :tool="step" :live="live" :outputs="recentRun?.outputFiles" />
            </div>
            <p v-if="overview?.gap" class="recap-gap">
              <UiIcon name="flag" /><BotFileText :text="overview.gap" :outputs="recentRun?.outputFiles" />
            </p>
            <BotOutputFiles v-if="recentRun" :source="recentRun" :run="recentRun" />
            <UiButton v-if="recentRun" size="sm" variant="secondary" @click="openRun(recentRun.id)">
              {{ t(live ? 'chatUi.viewTrace' : 'chatUi.botDesk.report') }}<UiIcon name="arrow-up-right" />
            </UiButton>
          </section>
          <div v-else-if="goal.status === 'active' && !running && !runs.length" class="empty-chat column ready">
            <UiIcon name="check" />
            <h2>{{ t('chatUi.botAutomation.created') }}</h2>
            <p>{{ t('chatUi.botAutomation.readyHint') }}</p>
            <UiButton type="button" size="sm" :disabled="!runnable" @click="emit('runNow', goal.id)"><UiIcon name="play" />{{ t('chatUi.runNow') }}</UiButton>
            <UiButton type="button" size="sm" variant="secondary" @click="automate">{{ t('chatUi.botAutomation.title') }}</UiButton>
          </div>
          <div v-else class="empty-chat column">
            <UiIcon name="message" />
            <h2>{{ t('chatUi.quickAdjustGoal') }}</h2>
            <p>{{ t('chatUi.botDesk.chatIntro') }}</p>
          </div>
        </div>
        <div v-if="error || capabilityError || composerError" class="failure column" role="alert">{{ error || capabilityError || composerError }}</div>
        <div class="compose-area column" :class="{ 'automation-footer': view === 'automation' }">
          <div v-if="!activeDialog && !(compact && teamRequest)" ref="attention" class="attention-float">
            <slot name="attention" />
          </div>
          <BotComposer v-show="view !== 'automation' || streaming" ref="composer" :key="goal?.id" :draft-key="goal?.id" :busy="busy || loading" :streaming="streaming" :saving="!!pendingEdits" :creation-prompt="creationPrompt"
            :model-picker="composerModelPicker" :auth-mode="normalizeAuthMode(settingsValue.authMode)"
            @select-provider-model="changeModel($event.providerId, $event.model)"
            @update:reasoning-strength="setComposerStrength"
            @update:temperature="updateComposerSettings({ temperature: normalizeTemperatureSetting($event) ?? null })"
            @update:auth-mode="updateComposerSettings({ authMode: $event })"
            @stop="emit('stopStream', 'reply')" @send="sendDialogMessage" />
          <div v-if="fresh && starterProjects.length" class="starter-project">
            <UiNativeSelect as-child>
              <select :aria-label="t('chatUi.botAutomation.chooseProject')" @change="pickStarterProject">
                <option value="">{{ t('chatUi.botAutomation.chooseProject') }}</option>
                <option v-for="(name, i) in starterProjects" :key="i" :value="name">{{ name }}</option>
              </select>
            </UiNativeSelect>
            {{ t('chatUi.botAutomation.projectNote') }}
          </div>
          <div v-if="fresh" class="samples" role="group" :aria-label="t('chatUi.botAutomation.starters')">
            <UiButton v-for="sample in promptSamples" :key="sample.id" variant="ghost" size="row" type="button" :data-bot-sample="sample.id" @click="useSample(sample.id)">
              <UiIcon :name="sample.icon" /><span>{{ sampleLabel(sample.id) }}
                <small>{{ t('chatUi.botAutomation.' + sample.id + 'Detail') }}</small>
              </span>
            </UiButton>
          </div>
          <p v-if="fresh" class="runtime"><span v-if="enabledTools">{{ enabledTools }} · </span>{{ t(createSettings.keepAppOpen ? 'chatUi.bot.runningInTray' : 'chatUi.bot.runtimeHint') }}</p>
        </div>
      </main>

      <div v-if="goal && drawerOpen" class="scrim" aria-hidden="true" @click="closeDrawer()"></div>
      <aside v-if="goal && teamRequest" ref="rail" :key="'team-' + goal.id" class="team-rail" :class="{ drawer: compact }" tabindex="-1" :aria-label="t('team.botSwitch')">
        <BotTeamRail v-if="teamRun" :request="teamRequest" @settings="settingsOpen = true" @close="closeTeam" />
        <div v-else class="bot-team-ready">
          <Network class="size-6" /><strong>{{ t('team.botReady') }}</strong>
          <p>{{ t('team.botReadyHint') }}</p>
          <UiButton size="sm" variant="outline" @click="settingsOpen = true">{{ t('team.botRunSettings') }}</UiButton>
          <UiButton size="sm" variant="ghost" @click="closeTeam">{{ t('team.botClose') }}</UiButton>
        </div>
        <div v-if="compact && !activeDialog" class="rail-attention"><slot name="attention" /></div>
      </aside>
      <aside v-if="goal && workspaceOpen" ref="rail" :key="'files-' + goal.id" class="files" :class="{ drawer: compact }" tabindex="-1" :aria-label="t('chatUi.bot.preferences.workspace')">
        <BotWorkspace :goal="goal" :projects="projects" :runs="runs" :turns="conversations"
          @report="openRun" @open-link="emit('open-project-url', $event)" @history="openHistory('runs')" @close="toggleWorkspace" />
      </aside>
      <aside v-else-if="goal && detailsVisible" ref="rail" :key="goal.id" :class="{ drawer: compact }" tabindex="-1" :aria-label="t('chatUi.botDesk.details')">
        <div v-if="compact" class="drawer-head">
          <strong>{{ t('chatUi.botDesk.details') }}</strong>
          <UiButton size="icon-sm" variant="ghost" :aria-label="t('common.close')" @click="toggleDetails"><UiIcon name="x" /></UiButton>
        </div>
        <BotMissionRail :goal="goal" :projects="projects" @open-link="emit('open-project-url', $event)" :runs="executions" :review="latestReview" :providers="providers" :active-provider-id="currentProviderId"
          :selected-model="currentModelId" @report="openRun" @select-model="changeModel" @adjust="talk" @settings="settingsOpen = true" @memory="activeDialog = 'memory'" />
        <p class="runtime">{{ t(goal.keepAppOpen && goal.status === 'active' ? 'chatUi.bot.runningInTray' : 'chatUi.bot.runtimeHint') }}</p>
      </aside>
    </div>

    <template v-if="goal">
      <BotHistoryDialog v-if="activeDialog === 'history'" :key="goal.id" :goal="goal" :snapshot="snapshot" :initial-scope="historyScope"
        @close="closeDialog" @quote="quoteHistory" @report="openRun">
        <slot name="attention" />
      </BotHistoryDialog>
      <BotRunReport
        v-if="activeDialog === 'run' && activeRun"
        :key="activeRun.id"
        :run="activeRun"
        :review="activeReview"
        :bot-title="goal.title"
        :can-pause="running"
        @pause="emit('pause', goal)"
        @open-link="openChatLink?.($event)"
        @open-file-path="follow"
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
        @stop="emit('stopStream', 'memory')"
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
      :projects="projects"
      :providers="providers" :active-provider-id="currentProviderId" :selected-model="currentModelId"
      :save="saveBotSettings" @close="settingsOpen = false" />
    <BotFilePreview v-if="preview" :preview="preview" @close="dismissPreview" @follow="follow" />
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
.title span, .draft-title, .eyebrow span, .runtime { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.title span { padding-right: 2px; }
.title svg { opacity: 0; color: var(--app-text-muted); }
.title:hover svg, .title:focus-visible svg { opacity: 1; }
.rename { width: min(260px, 32%); min-width: 54px; }
.bot-badge, .welcome-mark { display: grid; place-items: center; color: var(--app-accent-strong); background: var(--app-accent-soft); }
.bot-badge { flex: none; font-size: 19px; width: 30px; height: 30px; border-radius: 10px; }
.desk-actions { margin-left: auto; gap: 3px; flex: none; }
.desk-actions .run { margin-right: 4px; }
[data-bot-workspace][aria-expanded="true"] { color: var(--app-accent-strong); background: var(--app-accent-soft); }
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
.desk-body > main { isolation: isolate; }
main { flex: 1; display: flex; flex-direction: column; min-width: 0; --gutter: clamp(20px, 4cqw, 48px); container: work / inline-size; }
aside { flex: 0 0 clamp(270px, 29cqw, 316px); min-width: 0; overflow: auto; border-left: 1px solid var(--app-border); background: color-mix(in srgb, var(--app-panel-muted) 35%, var(--app-chat-canvas)); outline: none; }
aside.drawer { position: absolute; inset: 0 0 0 auto; width: min(320px, 93%); z-index: 4; background: var(--app-chat-canvas); box-shadow: var(--app-shadow); }
aside.files { flex-basis: clamp(308px, 35cqw, 420px); overflow: hidden; }
aside.files.drawer { width: min(388px, 96%); }
aside.team-rail { display:flex; flex-direction:column; flex-basis:min(732px,60cqw); min-height:0; overflow:hidden; }
aside.team-rail.drawer { width:min(100%, 732px); }
.rail-attention { min-width:0; max-height:50%; overflow:auto; }
.bot-team-ready { display:grid; gap:10px; flex:1; align-content:center; justify-items:center; text-align:center; padding:24px; color:var(--ui-muted); }
.bot-team-ready strong { color:var(--ui-ink); }
[data-bot-team] { color:var(--ui-accent-ink); }
.drawer-head { position: sticky; top: 0; justify-content: space-between; padding: 8px 12px 8px 18px; border-bottom: 1px solid var(--app-border); z-index: 1; background: var(--app-chat-canvas); }
.scrim { position: absolute; inset: 0; z-index: 3; background: rgb(7 13 24 / 24%); }
.column, .nav, .decisions { width: min(calc(100% - var(--gutter) * 2), 780px); margin-inline: auto; }
.nav { flex: none; gap: 22px; min-height: 46px; border-bottom: 1px solid var(--app-border); }
.nav button { align-self: stretch; gap: 6px; color: var(--app-text-muted); position: relative; background: transparent; font-weight: 500; }
.nav button:hover, .nav button[aria-pressed="true"] { color: var(--app-text-strong); }
.nav button[aria-pressed="true"]::after { position: absolute; height: 2px; content: ''; background: var(--app-accent-strong); bottom: -1px; left: 0; right: 0; border-radius: 2px; }
.wake { margin-left: auto; font-size: 12px; min-width: 0; overflow: hidden; }
.ready > button { margin: 14px 4px; }
.ready > svg { color: var(--app-accent-strong); }
.activity-scroll, .chat { min-height: 0; flex: 1; overflow-y: auto; overscroll-behavior: contain; isolation: isolate; }
/* Allow manual scrolling past the controls without resizing the content. */
.activity-scroll::after, .recap::after { content: ''; display: block; height: var(--chat-dock-overlap); }
.mission { padding: 26px 0 21px; border-bottom: 1px solid var(--app-border); }
.eyebrow { gap: 10px; color: var(--app-text-muted); font-size: 12px; }
.eyebrow span:first-child { color: var(--app-accent-strong); font-weight: 500; flex: none; }
.eyebrow span + span::before { content: '·'; margin-right: 10px; }
.mission h2 { color: var(--app-text-strong); font-size: clamp(17px, 3cqw, 21px); font-weight: 550; line-height: 1.55; max-height: 9.3em; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 8px 0 0; text-wrap: pretty; }
.chat { display: flex; --chat-message-gutter: var(--gutter); --chat-input-card-inset: 0px; overflow: hidden; }
.chat :deep(.message-date-divider), .chat :deep(.question-outline), .chat :deep(.message-model-chip) { display: none; }
.recap { align-self: stretch; padding-block: 18px; overflow: auto; overflow-wrap: anywhere; }
.recap-heading, .step-heading { display: flex; gap: 8px; align-items: center; }
.recap-heading > svg { color: var(--app-accent-strong); font-size: 18px; }
.recap-heading.incomplete, .recap-heading.incomplete > svg { color: var(--app-danger); }
.recap-heading button { margin-left: auto; }
.recap time { color: var(--app-text-muted); font-size: 12px; }
.recap > p { margin: 12px 0 16px; white-space: pre-wrap; font-size: 15px; line-height: 1.75; }
.recent-steps { margin-block: 16px; }
.step-heading { justify-content: space-between; margin-bottom: 4px; font-size: 12px; }
.step-heading button { font-size: 12px; gap: 3px; }
.recap > .recap-gap { display: flex; align-items: baseline; gap: 8px; color: var(--app-text-soft); font-size: 13px; }
.recap-gap svg { align-self: flex-start; margin-top: 4px; color: var(--app-text-muted); }
.chat :deep(.message-list-shell) { min-width: 0; --chat-message-track-max: 780px; }
.chat :deep(.message-item.with-leading-gap) { padding-top: 4px; }
.followup { width: min(100%, 780px); margin: 6px auto 0; }
.draft-guide { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; color: var(--app-text-muted); font-size: 12px; }
.draft-guide button { color: var(--app-accent-strong); }
.chat :deep(.chat-messages) { flex: 1; min-height: 0; min-width: 0; }
.empty-chat, .welcome { text-align: center; margin-block: auto; color: var(--app-text-muted); text-wrap: balance; }
.empty-chat svg { font-size: 26px; }
.empty-chat h2, .welcome h2 { font-size: 18px; color: var(--app-text-strong); font-weight: 600; margin: 12px 0 8px; }
.empty-chat p, .welcome p { line-height: 1.7; }
.decisions, .failure { overflow: auto; max-height: 24vh; margin-block: 12px 0; border-radius: 12px; background: var(--app-warning-soft); }
.bot-team-line { display:flex; align-items:center; flex-wrap:wrap; gap:2px; padding-top:6px; }
.bot-team-line button { color:var(--ui-accent-ink); font-size:12px; gap:5px; padding-inline:7px; }
.bot-team-line [data-bot-roster] { margin-right:auto; max-width:100%; min-width:0; flex-wrap:wrap; height:auto; min-height:31px; }
.bot-team-line [data-bot-roster] span { color:var(--ui-muted); font-size:11.5px; }
.bot-team-line [data-bot-roster] .attention { color:var(--app-warning-strong); }
.bot-team-line button svg { width:14px; height:14px; }
@container work (max-width:625px) { .bot-team-line button:not(:first-child) span { display:none; } }
.focus-line { display: flex; align-items: center; gap: 14px; padding: 12px 0; }
.focus-line button, .decision-log, .draft-toggle { color: var(--app-text-muted); font-size: 12px; gap: 6px; }
.focus-text { min-width: 0; flex-shrink: 1; }
.focus-text b { flex: none; font-weight: 500; }
.focus-text svg, .decision-log svg:first-child { color: var(--app-accent-strong); }
.focus-text span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--app-text); }
.earlier { flex: none; margin-left: auto; }
.draft-toggle { margin: 10px auto 0; }
.pending-link { margin-top: 10px; }
.decision-log { justify-content: flex-start; max-width: 100%; height: auto; white-space: normal; flex-wrap: wrap; }
.decision-log span { margin-left: 6px; }
.capability-requests {
  min-height: 32px;
  background: var(--app-panel-muted); border-radius: 12px; margin-block: 6px;
}
.request-toggle { position: sticky; top: 0; width: 100%; justify-content: flex-start; background: var(--app-panel-muted); }
.request-toggle svg:last-child { margin-left: auto; }
.request-toggle[aria-expanded="true"] svg:last-child { transform: rotate(90deg); }
.capability-requests article { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px 14px; }
.capability-requests article > :first-child { flex: 1 1 220px; overflow-wrap: anywhere; white-space: pre-wrap; }
.capability-requests strong { font-weight: 500; color: var(--app-text-strong); }
.capability-requests p { color: var(--app-text-muted); font-size: 12px; margin: 2px 0 0; }
.request-actions { display: flex; gap: 6px; margin-left: auto; }
.decisions p, .failure { padding: 12px 15px; overflow-wrap: anywhere; }
.decision { width: 100%; color: var(--app-warning-strong); }
.decision span { flex: 1; white-space: normal; overflow-wrap: anywhere; }
.decision small { display: block; color: var(--app-text-soft); margin-top: 4px; }
.decision b { font-size: 12px; font-weight: 500; }
.failure { background: color-mix(in srgb, var(--app-danger) 8%, transparent); }
.run-failure { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-block: 0 8px; font-size: 13px; padding: 8px 12px; }
.run-failure > button:first-of-type { margin-left: auto; }
.compose-area { position: relative; padding: 10px 0 20px; flex: none; }
.attention-float {
  --chat-task-position: absolute;
  position: absolute;
  inset-inline: 0;
  bottom: 100%;
  z-index: 2;
  display: flow-root;
  pointer-events: none;
  /* Leave room for the controls, the card gap and the message viewport padding. */
  --chat-detail-limit: clamp(96px, calc(var(--bot-content-height) - 84px), 400px);
}
.runtime { margin: 0 18px 18px; font-size: 12px; line-height: 1.6; white-space: normal; color: var(--app-text-muted); }
.compose-area .runtime { text-align: center; margin: 12px 0 0; text-wrap: balance; }
.fresh main { overflow: auto; padding-block: 24px; }
.welcome { margin-bottom: 14px; }
.welcome h2 { font-size: clamp(21px, 4cqw, 28px); margin-top: 18px; }
.welcome-mark { width: 52px; height: 52px; font-size: 32px; border-radius: 17px; margin: auto; }
.fresh .column { max-width: 680px; }
.fresh .compose-area { margin-bottom: auto; }
.compose-area.automation-footer { padding: 0; }
.samples { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 20px; }
.samples button { height: 100%; padding: 13px 12px; gap: 10px; border: 1px solid var(--app-border); border-radius: 12px; text-align: left; justify-content: flex-start; white-space: normal; color: var(--app-text-strong); font-weight: 550; }
.samples button:hover { background: var(--app-accent-soft); }
.samples svg { color: var(--app-accent-strong); }
.samples small { margin-top: 4px; display: block; font-size: 12px; color: var(--app-text-muted); font-weight: 400; }
.starter-project { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 12px; color: var(--app-text-muted); font-size: 12px; }
.starter-project :deep([data-native-select-trigger]) { width: auto; font-size: 13px; max-width: 100%; }
@container work (max-width: 580px) {
  .samples { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .samples button { padding: 9px 12px; }
  .samples small { display: inline; margin-left: 8px; }
  .nav .wake { display: none; }
}
@container work (max-width: 460px) {
  .nav button svg { display: none; }
}
.goal-decision-panel { padding: 18px; display: grid; gap: 14px; overflow-wrap: anywhere; }
.goal-decision-panel h3 { font-size: 16px; font-weight: 600; }
.goal-decision-panel p, .goal-question small { color: var(--app-text-muted); }
.goal-question { display: grid; gap: 8px; min-width: 0; }
.goal-question div { display: flex; flex-wrap: wrap; gap: 6px; }
.goal-question button { border: 1px solid var(--app-border-strong); white-space: normal; height: auto; max-width: 100%; }
.goal-question input { border: 1px solid var(--app-border-strong); }
.goal-question button.active { border-color: var(--app-accent-strong); color: var(--app-accent-strong); background: var(--app-accent-soft); }
@container desk (max-width: 910px) {
  .desk-actions:has([data-bot-team]) button { padding:0; width:31px; }
  .desk-actions:has([data-bot-team]) button span { display:none; }
  .desk-actions :deep(.team-inbox-toggle) { position:relative; width:30px; padding:0; }
  .desk-actions :deep(.team-inbox-toggle span) { position:absolute; top:0; right:0; font-size:10px; line-height:12px;
    border-radius:5px; padding:0 2px; background:var(--app-chat-canvas); }
}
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
@container work (max-width: 550px) {
  .wake, .focus-text b { display: none; }
  .nav { gap: 16px; }
}
@container work (max-width: 460px) {
  .nav { gap: 14px; }
  .wake { font-size: 11px; gap: 4px; }
  .compose-area { padding-bottom: 12px; }
}
@container work (max-width: 380px) {
  .nav { flex-wrap: wrap; row-gap: 0; min-height: 40px; }
  .nav button { height: 40px; }
  .nav button { font-size: 12px; gap: 3px; }
  .nav button svg { display: none; }
}
</style>
