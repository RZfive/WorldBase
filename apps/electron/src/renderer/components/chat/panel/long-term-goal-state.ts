import { computed, reactive, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import { botWorkspaceId } from '../../../../shared/bot-workspace.js'
import { BOT_RUN_CANCELLED } from '../../../../shared/long-term-goal-types.js'
import type { ConversationResult } from '../layout/conversation-activity'
import type {
  BotCreationOptions,
  BotLaunchOptions,
  LongTermGoalChangeSet,
  LongTermGoalDefinition,
  LongTermGoalMessageResult,
  LongTermGoalRun,
  LongTermGoalSnapshot,
  LongTermGoalStreamEvent
} from '../../../../shared/long-term-goal-types.js'
import {
  appendFinalContentBlock,
  applyToolDetails,
  createContentBlock,
  createToolBlock,
  createToolRun,
  createWebFetchBlock,
  createWebSearchBlock,
  closeOpenThinkingBlocks,
  ensureBlocks,
  ensureStreamingContentBlock,
  ensureThinkingBlock,
  findLastRunningToolRun,
  generateId,
  setAssistantErrorState,
  syncLegacyToolRuns
} from './message-blocks'
import { canRunBot } from './bot-settings'
import { chatSnapshot } from './chat-snapshot'
import { getMessageTextContent } from './message-runtime'
import type { ChatMessage, ChatMessageBlock, MessageContent, SidebarLongTermGoalItem, ToolRun, WebFetchResultEntry } from './types'

type StreamingTurn = { streamId: string; userContent: string; message: ChatMessage; images?: string[] }

// Electron wraps the original IPC error with the method name.
function wasStopped (error: unknown): boolean {
  return String(error).endsWith(BOT_RUN_CANCELLED)
}

function streamError (message: ChatMessage): string | undefined {
  return message.blocks?.findLast(block => block.kind === 'error')?.message
}

interface BotCreationDraft {
  id: string
  initialText?: string
  goalId?: string
  title: string
  settings?: BotCreationOptions
  history: ChatMessage[]
  stream: StreamingTurn | null
  pending: {
    changeSet: LongTermGoalChangeSet
    proposal: NonNullable<LongTermGoalMessageResult['proposal']>
    requests?: LongTermGoalMessageResult['capabilityRequests']
  } | null
  confirming: boolean
  unread: boolean
  error: string
}

function newBotDraft (): BotCreationDraft {
  // The host assigns its draft goal id only after the first reply.
  return reactive({
    id: `bot-draft:${generateId()}`, title: '', history: [], stream: null, pending: null,
    confirming: false, unread: false, error: ''
  })
}

interface LongTermGoalMemoryCompactionProgress {
  streamId: string
  goalId: string
  status: 'running' | 'completed' | 'failed'
  stage: string
  detail?: string
  percent: number
  error?: string
}

interface LongTermGoalStateOptions {
  t: ComposerTranslation
  conversationsLoaded: Ref<boolean>
  botReportRequest: Ref<{ taskId: string; reportId: string } | null>
  requestReport?: (id: string, reportId: string) => void
  hasPendingInput?: (id: string) => boolean
  longTermGoals: Ref<LongTermGoalDefinition[]>
  longTermGoalSnapshot: Ref<LongTermGoalSnapshot | null>
  selectedLongTermGoalId: Ref<string | null>
  longTermGoalWorkspaceActive: Ref<boolean>
  streamingConversationIds?: Set<string>
  conversationResults?: Map<string, ConversationResult>
  activeProviderId: Ref<string>
  selectedModel: Ref<string>
  prepareGoalWorkspace: () => void
  startNewConversation: () => void
}

const pendingGoalTitleOverrides = new Map<string, string>()
const pendingGoalStatusOverrides = new Map<string, LongTermGoalDefinition['status']>()
const STREAM_RENDER_FLUSH_INTERVAL_MS = 50

function normalizeTurnImages (images?: unknown): string[] {
  if (!Array.isArray(images)) return []
  return images.filter((url): url is string => typeof url === 'string' && url.length > 0).slice(0, 4)
}

function buildUserTurnPayload (text: string, images: string[]): { content: MessageContent; blocks: ChatMessageBlock[] } {
  if (images.length === 0) {
    return {
      content: text,
      blocks: text ? [{ id: `goal_user_${generateId()}`, kind: 'content', content: text }] : []
    }
  }
  const imageParts = images.map(url => ({ type: 'image_url', image_url: { url } }))
  const content: MessageContent = [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...imageParts
  ]
  const blocks: ChatMessageBlock[] = []
  if (text) blocks.push({ id: `goal_user_text_${generateId()}`, kind: 'content', content: text })
  blocks.push({ id: `goal_user_images_${generateId()}`, kind: 'content', content: imageParts })
  return { content, blocks }
}

export function createLongTermGoalState (options: LongTermGoalStateOptions) {
  const {
    t,
    longTermGoals,
    longTermGoalSnapshot,
    selectedLongTermGoalId,
    longTermGoalWorkspaceActive,
    streamingConversationIds,
    conversationResults,
    activeProviderId,
    selectedModel,
    prepareGoalWorkspace,
    startNewConversation
  } = options

  const streamingAdjust = ref<StreamingTurn | null>(null)
  // Navigation unmounts the visible desk while the host keeps replying.
  const adjustments = new Map<string, NonNullable<typeof streamingAdjust.value>>()
  const replyIds = new Map<string, string>()
  const replyErrors = new Map<string, string>()
  // Only submitted drafts appear in the sidebar. Keep them separate from
  // saved goals so list refreshes cannot drop them or make them runnable.
  const drafts = shallowReactive(new Map<string, BotCreationDraft>())
  const creationDraft = shallowRef<BotCreationDraft | null>(null)
  const draftSidebarItems = computed<SidebarLongTermGoalItem[]>(() => [...drafts.values()].reverse().map(draft => {
    const needsUserInput = !!draft.pending && !draft.confirming && !draft.error
    const failed = draft.error || draft.history.at(-1)?.blocks?.some(block => block.kind === 'error')
    return {
      id: draft.id,
      title: draft.title || t('chatUi.defaultLongTermGoalTitle'),
      subtitle: t('chatUi.botPendingCreation'),
      searchText: draft.title,
      icon: 'svg:bot',
      status: 'draft',
      isActive: creationDraft.value === draft,
      isRunning: false,
      isStreaming: !!draft.stream || draft.confirming,
      confirmingCreation: draft.confirming,
      needsUserInput,
      pending: needsUserInput ? { intervention: 1 } : undefined,
      pendingAuthCount: needsUserInput ? 1 : 0,
      unreadCount: draft.unread ? 1 : 0,
      outcome: failed ? 'failed' : undefined
    }
  }))
  const streamingRun = ref<{ goalId: string; run: LongTermGoalRun } | null>(null)
  const replans = shallowReactive(new Map<string, { streamId: string; goalId: string; message: ChatMessage }>())
  const compactions = shallowReactive(new Map<string, LongTermGoalMemoryCompactionProgress>())
  const streamingReplan = computed(() => replans.get(selectedLongTermGoalId.value || '') ?? null)
  const memoryCompaction = computed(() => compactions.get(selectedLongTermGoalId.value || '') ?? null)
  const goalAutoOpenRunId = ref<string | null>(null)

  let listRequest = 0
  let snapshotRequest = 0
  const startingBotIds = reactive(new Set<string>())
  const botError = ref('')
  function setBotError (error: unknown): void {
    botError.value = error instanceof Error ? error.message : String(error)
  }

  // The reply IPC can resolve before the updated snapshot arrives. An old
  // conversation still visible in this desk must not acknowledge a new turn.
  const readableBotConversationId = computed(() => {
    const goalId = selectedLongTermGoalId.value
    if (!goalId || !longTermGoalWorkspaceActive.value) return null
    const id = botWorkspaceId(goalId)
    const result = conversationResults?.get(id)
    const snapshot = longTermGoalSnapshot.value
    if (!result?.unread || !snapshot?.goals.some(goal => goal.id === goalId)) return null
    if (result.outcome === 'failed') return botError.value ? id : null
    const replyId = replyIds.get(goalId)
    return snapshot.conversations.some(turn => turn.goalId === goalId && turn.role === 'assistant'
      && (!replyId || turn.id === replyId)) ? id : null
  })

  // A chat and a creation both have a null goal id. Detach the visible
  // draft on navigation without invalidating its in-flight reply.
  watch([longTermGoalWorkspaceActive, selectedLongTermGoalId], () => {
    const goalId = selectedLongTermGoalId.value
    botError.value = goalId && conversationResults?.get(botWorkspaceId(goalId))?.outcome === 'failed'
      ? replyErrors.get(goalId) || t('chatUi.streamFailedUnknown') : ''
    snapshotRequest++
    longTermGoalSnapshot.value = null
    goalAutoOpenRunId.value = null
    streamingAdjust.value = goalId ? adjustments.get(goalId) ?? null : null
    streamingRun.value = null
    if (goalId || !longTermGoalWorkspaceActive.value) creationDraft.value = null
  }, { flush: 'sync' })

  function mergeGoalTitleState (incomingGoal: LongTermGoalDefinition, existingGoal?: LongTermGoalDefinition): LongTermGoalDefinition {
    const pendingStatus = pendingGoalStatusOverrides.get(incomingGoal.id)
    const pendingTitle = pendingGoalTitleOverrides.get(incomingGoal.id)
    const mergedGoal = pendingStatus ? { ...incomingGoal, status: pendingStatus } : { ...incomingGoal }
    if (pendingTitle) mergedGoal.title = pendingTitle
    return mergedGoal
  }

  async function loadLongTermGoals () {
    if (!window.electronAPI?.listLongTermGoals) return
    const request = ++listRequest
    const previous = longTermGoals.value
    try {
      const goals = await window.electronAPI.listLongTermGoals()
      if (request !== listRequest || longTermGoals.value !== previous) return
      longTermGoals.value = goals.map(goal => mergeGoalTitleState(goal))
      if (selectedLongTermGoalId.value && !longTermGoals.value.some(goal => goal.id === selectedLongTermGoalId.value)) {
        selectedLongTermGoalId.value = null
        longTermGoalSnapshot.value = null
      }
    } catch {
      /* ignore */
    }
  }

  async function loadLongTermGoalSnapshot (goalId?: string | null) {
    if (!window.electronAPI?.getLongTermGoalSnapshot || !goalId || selectedLongTermGoalId.value !== goalId) return
    const request = ++snapshotRequest
    const previous = longTermGoalSnapshot.value
    try {
      const snapshot = await window.electronAPI.getLongTermGoalSnapshot(goalId)
      // A newer request or a pushed snapshot takes precedence.
      if (request === snapshotRequest && selectedLongTermGoalId.value === goalId && longTermGoalSnapshot.value === previous) {
        longTermGoalSnapshot.value = snapshot
      }
    } catch {
      /* ignore */
    }
  }

  async function openLongTermGoal (goalId: string, reportId?: string): Promise<void> {
    const draft = drafts.get(goalId)
    if (draft) {
      openCreationDraft(draft)
      return
    }
    prepareGoalWorkspace()
    selectedLongTermGoalId.value = goalId
    await loadLongTermGoalSnapshot(goalId)
    if (!reportId || selectedLongTermGoalId.value !== goalId || options.hasPendingInput?.(goalId)) return
    const snapshot = longTermGoalSnapshot.value
    const goal = snapshot?.goals.find(item => item.id === goalId) || longTermGoals.value.find(item => item.id === goalId)
    if (goal?.openInterventions.some(item => item.status === 'open')) return
    const run = snapshot?.runs.find(item => item.scheduledReportId === reportId && item.goalId === goalId)
    if (run) goalAutoOpenRunId.value = run.id
  }

  // Notification clicks can arrive before chat restoration and the Bot list.
  // Leave a decision card visible instead of covering it with a report dialog.
  watch([options.botReportRequest, options.conversationsLoaded, longTermGoals], async ([request, loaded, goals]) => {
    if (!request || !loaded) return
    const owner = goals.find(goal => goal.scheduleTaskId === request.taskId || goal.reviewScheduleTaskId === request.taskId)
    if (!owner) return
    options.botReportRequest.value = null
    if (options.requestReport) options.requestReport(owner.id, request.reportId)
    else await openLongTermGoal(owner.id, request.reportId)
  }, { immediate: true })

  function openCreationDraft (draft: BotCreationDraft): void {
    prepareGoalWorkspace()
    selectedLongTermGoalId.value = null
    creationDraft.value = draft
    draft.unread = false
  }

  function startLongTermGoalCreation (initialText?: string): void {
    const draft = newBotDraft()
    if (typeof initialText === 'string' && initialText.trim()) {
      draft.initialText = initialText
      draft.settings = { ...draft.settings, teamEnabled: true }
    }
    openCreationDraft(draft)
  }

  async function createLongTermGoal (seed?: string, options?: BotCreationOptions): Promise<void> {
    const normalizedSeed = typeof seed === 'string' ? seed.trim() : ''
    const images = normalizeTurnImages(options?.images)
    if (!normalizedSeed && images.length === 0) {
      startLongTermGoalCreation()
      return
    }
    if (!window.electronAPI?.streamLongTermGoalCreate) return
    const draft = creationDraft.value ??= newBotDraft()
    if (draft.stream || draft.confirming) return
    draft.pending = null
    draft.error = ''
    draft.initialText = undefined
    draft.title ||= normalizedSeed.split('\n', 1)[0].slice(0, 64)
    const streamId = generateId()
    const message = reactive<ChatMessage>({
      role: 'assistant',
      content: '',
      speakerName: 'Bot',
      blocks: [createContentBlock('')]
    })
    draft.stream = { streamId, userContent: normalizedSeed, message, ...(images.length ? { images } : {}) }
    const settings = chatSnapshot(options ?? draft.settings ?? {})
    delete settings.images
    delete settings.draftGoalId
    delete settings.requestProposal
    settings.providerId ||= activeProviderId.value || null
    settings.modelId ||= selectedModel.value || null
    draft.settings = settings
    drafts.set(draft.id, draft)
    const createOptions = { ...settings, draftGoalId: draft.goalId }
    if (images.length) createOptions.images = images
    if (draft.goalId && options?.requestProposal) createOptions.requestProposal = true
    const result = await streamGoalConversation(message, streamId, () => window.electronAPI!.streamLongTermGoalCreate!(normalizedSeed, createOptions, streamId))
    if (!drafts.has(draft.id)) {
      // A discarded first turn may only now have received its host id.
      if (result && result !== 'stopped' && !draft.goalId) await discardCreationDraft(draft, result.changeSet?.id || result.goal.id)
      return
    }
    draft.stream = null
    draft.unread = creationDraft.value !== draft
    const userPayload = buildUserTurnPayload(normalizedSeed, images)
    if (result === 'stopped') {
      draft.unread = false
      draft.history.push({ role: 'user', ...userPayload }, { role: 'assistant', speakerName: 'Bot', content: t('chatUi.stoppedMessage') })
      return
    }
    if (result) draft.goalId = result.goal.id
    if (!result || streamError(message)) {
      draft.history.push({ role: 'user', ...userPayload }, message)
      return
    }
    if (result.proposal?.title) draft.title = result.proposal.title

    const finalContent = result.assistantTurn?.content || (typeof message.content === 'string' ? message.content : '')
    draft.history.push({
      role: 'user',
      ...userPayload
    }, {
      role: 'assistant',
      content: finalContent,
      speakerName: 'Bot',
      blocks: [{ id: `goal_create_asst_${generateId()}`, kind: 'content', content: finalContent }]
    })
    // If the AI produced a proposal, surface the confirmation gate; otherwise stay open for more input.
    draft.pending = result.changeSet && result.proposal
      ? { changeSet: result.changeSet, proposal: result.proposal, requests: result.capabilityRequests }
      : null
  }

  async function saveLongTermGoalPatch (goal: LongTermGoalDefinition, patch: Partial<LongTermGoalDefinition>): Promise<void> {
    if (!window.electronAPI?.saveLongTermGoal) return
    if (typeof patch.title === 'string' && patch.title.trim() && patch.title.trim() !== goal.title && Object.keys(patch).length === 1) {
      await renameLongTermGoal(goal, patch.title)
      return
    }
    // Send only operator edits. Replaying the original goal here could roll back a
    // completed run, an intervention or a reschedule received while editing.
    const current = longTermGoals.value.find(item => item.id === goal.id) || goal
    const saved = await window.electronAPI.saveLongTermGoal({
      id: goal.id,
      title: current.title || goal.title,
      objective: current.objective || goal.objective,
      ...JSON.parse(JSON.stringify(patch))
    })
    longTermGoals.value = longTermGoals.value.map(item => item.id === saved.id ? mergeGoalTitleState(saved, item) : item)
    if (!longTermGoals.value.some(item => item.id === saved.id)) {
      longTermGoals.value = [saved, ...longTermGoals.value]
    }
    if (longTermGoalSnapshot.value?.goals.some(item => item.id === saved.id)) {
      longTermGoalSnapshot.value = {
        ...longTermGoalSnapshot.value,
        goals: longTermGoalSnapshot.value.goals.map(item => item.id === saved.id ? mergeGoalTitleState(saved, item) : item)
      }
    }
    await loadLongTermGoalSnapshot(saved.id)
  }

  async function renameLongTermGoal (goal: LongTermGoalDefinition, titleInput: string): Promise<void> {
    const title = titleInput.trim()
    if (!title || title === goal.title) return
    const optimisticGoal: LongTermGoalDefinition = {
      ...goal,
      title,
      updatedAt: new Date().toISOString()
    }
    longTermGoals.value = longTermGoals.value.map(item => item.id === goal.id ? optimisticGoal : item)
    pendingGoalTitleOverrides.set(goal.id, title)
    if (longTermGoalSnapshot.value?.goals.some(item => item.id === goal.id)) {
      longTermGoalSnapshot.value = {
        ...longTermGoalSnapshot.value,
        goals: longTermGoalSnapshot.value.goals.map(item => item.id === goal.id ? optimisticGoal : item)
      }
    }
    if (!window.electronAPI?.renameLongTermGoal) {
      pendingGoalTitleOverrides.delete(goal.id)
      await loadLongTermGoals()
      return
    }
    let saved: LongTermGoalDefinition
    try {
      saved = await window.electronAPI.renameLongTermGoal(goal.id, title)
    } catch (error) {
      pendingGoalTitleOverrides.delete(goal.id)
      await loadLongTermGoals()
      await loadLongTermGoalSnapshot(goal.id)
      throw error
    }
    pendingGoalTitleOverrides.delete(goal.id)
    longTermGoals.value = longTermGoals.value.map(item => item.id === saved.id ? mergeGoalTitleState(saved, item) : item)
    if (!longTermGoals.value.some(item => item.id === saved.id)) {
      longTermGoals.value = [saved, ...longTermGoals.value]
    }
    if (longTermGoalSnapshot.value?.goals.some(item => item.id === saved.id)) {
      longTermGoalSnapshot.value = {
        ...longTermGoalSnapshot.value,
        goals: longTermGoalSnapshot.value.goals.map(item => item.id === saved.id ? mergeGoalTitleState(saved, item) : item)
      }
    }
    await loadLongTermGoalSnapshot(saved.id)
  }

  async function pauseLongTermGoal (goal: LongTermGoalDefinition): Promise<void> {
    try {
      await setLongTermGoalStatus(goal, 'paused')
    } catch (error) {
      if (selectedLongTermGoalId.value === goal.id) setBotError(error)
    }
  }

  async function resumeLongTermGoal (goal: LongTermGoalDefinition): Promise<void> {
    await setLongTermGoalStatus(goal, 'active')
  }

  async function archiveLongTermGoal (goal: LongTermGoalDefinition): Promise<void> {
    await setLongTermGoalStatus(goal, 'archived')
  }

  async function setLongTermGoalStatus (goal: LongTermGoalDefinition, status: LongTermGoalDefinition['status']): Promise<void> {
    const optimisticGoal: LongTermGoalDefinition = {
      ...goal,
      status,
      currentPhase: status === 'active'
        ? (goal.currentPhase === '已暂停' ? '持续推进' : goal.currentPhase)
        : status === 'paused'
          ? '已暂停'
          : goal.currentPhase,
      updatedAt: new Date().toISOString()
    }
    pendingGoalStatusOverrides.set(goal.id, status)
    longTermGoals.value = longTermGoals.value.map(item => item.id === goal.id ? optimisticGoal : item)
    if (longTermGoalSnapshot.value?.goals.some(item => item.id === goal.id)) {
      longTermGoalSnapshot.value = {
        ...longTermGoalSnapshot.value,
        goals: longTermGoalSnapshot.value.goals.map(item => item.id === goal.id ? optimisticGoal : item)
      }
    }
    if (!window.electronAPI?.setLongTermGoalStatus) {
      pendingGoalStatusOverrides.delete(goal.id)
      await saveLongTermGoalPatch(optimisticGoal, { status })
      return
    }
    let saved: LongTermGoalDefinition
    try {
      saved = await window.electronAPI.setLongTermGoalStatus(goal.id, status)
    } catch (error) {
      pendingGoalStatusOverrides.delete(goal.id)
      await loadLongTermGoals()
      await loadLongTermGoalSnapshot(goal.id)
      throw error
    }
    pendingGoalStatusOverrides.delete(goal.id)
    if (saved.status !== 'active' && streamingRun.value?.goalId === goal.id) {
      streamingRun.value = null
      goalAutoOpenRunId.value = null
    }
    longTermGoals.value = longTermGoals.value.map(item => item.id === saved.id ? mergeGoalTitleState(saved, item) : item)
    if (longTermGoalSnapshot.value?.goals.some(item => item.id === saved.id)) {
      longTermGoalSnapshot.value = {
        ...longTermGoalSnapshot.value,
        goals: longTermGoalSnapshot.value.goals.map(item => item.id === saved.id ? mergeGoalTitleState(saved, item) : item)
      }
    }
    await loadLongTermGoalSnapshot(saved.id)
  }

  async function deleteLongTermGoal (goalOrId: LongTermGoalDefinition | string): Promise<void> {
    const goalId = typeof goalOrId === 'string' ? goalOrId : goalOrId.id
    const draft = drafts.get(goalId)
    if (draft) return discardCreationDraft(draft)
    if (!window.electronAPI?.deleteLongTermGoal) return
    await window.electronAPI.deleteLongTermGoal(goalId)
    adjustments.delete(goalId)
    replans.delete(goalId)
    compactions.delete(goalId)
    replyIds.delete(goalId)
    replyErrors.delete(goalId)
    streamingConversationIds?.delete(botWorkspaceId(goalId))
    conversationResults?.delete(botWorkspaceId(goalId))
    longTermGoals.value = longTermGoals.value.filter(item => item.id !== goalId)
    if (selectedLongTermGoalId.value === goalId) {
      selectedLongTermGoalId.value = longTermGoals.value[0]?.id || null
      longTermGoalSnapshot.value = null
      if (selectedLongTermGoalId.value) {
        await openLongTermGoal(selectedLongTermGoalId.value)
      } else {
        startNewConversation()
      }
    }
    await loadLongTermGoals()
  }

  async function runLongTermGoalNow (goalId: string): Promise<void> {
    const goal = longTermGoals.value.find(item => item.id === goalId)
    if (!window.electronAPI?.runLongTermGoalNow || !goal || !canRunBot(goal) || startingBotIds.has(goalId)) return
    botError.value = ''
    startingBotIds.add(goalId)
    try {
      await window.electronAPI.runLongTermGoalNow(goalId)
      await loadLongTermGoals()
      await loadLongTermGoalSnapshot(goalId)
      if (selectedLongTermGoalId.value !== goalId || !longTermGoals.value.some(item => item.id === goalId && item.status === 'active')) return
      const runningRun = longTermGoalSnapshot.value?.runs.find(run => run.goalId === goalId && run.status === 'running')
      if (runningRun) {
        if (!streamingRun.value) streamingRun.value = { goalId, run: runningRun }
        goalAutoOpenRunId.value = runningRun.id
      }
    } catch (error) {
      if (selectedLongTermGoalId.value === goalId) setBotError(error)
    } finally {
      startingBotIds.delete(goalId)
    }
  }

  function clearGoalAutoOpenRunId (): void {
    goalAutoOpenRunId.value = null
  }

  const stoppingStreams = new Set<string>()
  async function stopStream (streamId: string): Promise<void> {
    if (stoppingStreams.has(streamId)) return
    stoppingStreams.add(streamId)
    try {
      // Let the original request settle and release its listener and busy state.
      if (!window.electronAPI?.stopLongTermGoalStream) throw new Error(t('chatUi.bot.stopUnavailable'))
      await window.electronAPI.stopLongTermGoalStream(streamId)
    } catch (error) {
      const draft = creationDraft.value
      if (draft?.stream?.streamId === streamId) draft.error = (error as Error).message
      if (streamingAdjust.value?.streamId === streamId || streamingReplan.value?.streamId === streamId ||
          memoryCompaction.value?.streamId === streamId) setBotError(error)
    } finally {
      stoppingStreams.delete(streamId)
    }
  }

  async function stopLongTermGoalStream (kind: 'reply' | 'memory' = 'reply'): Promise<void> {
    const stream = kind === 'memory' ? memoryCompaction.value : creationDraft.value?.stream ?? streamingAdjust.value ?? streamingReplan.value
    if (stream) await stopStream(stream.streamId)
  }

  async function streamGoalConversation<T> (
    message: ChatMessage,
    streamId: string,
    invoke: () => Promise<T>
  ): Promise<T | null | 'stopped'> {
    const toolRuns: ToolRun[] = []
    const calls = new Map<string, ToolRun>()
    let thinkingAccum = ''
    let contentAccum = ''
    let pendingThinkingText = ''
    let pendingContentText = ''
    let flushTimer: number | null = null
    let hadToolSinceLastThinking = false

    const syncToolRuns = () => syncLegacyToolRuns(message, toolRuns)
    const clearTimer = () => {
      if (flushTimer != null) {
        window.clearTimeout(flushTimer)
        flushTimer = null
      }
    }
    const flush = () => {
      clearTimer()
      if (pendingThinkingText) {
        if (hadToolSinceLastThinking) {
          thinkingAccum = ''
          hadToolSinceLastThinking = false
        }
        thinkingAccum += pendingThinkingText
        message.thinking = thinkingAccum
        ensureThinkingBlock(message).text = thinkingAccum
        pendingThinkingText = ''
      }
      if (pendingContentText) {
        contentAccum += pendingContentText
        message.content = contentAccum
        const contentBlock = ensureStreamingContentBlock(message)
        const existing = typeof contentBlock.content === 'string' ? contentBlock.content : ''
        contentBlock.content = existing + pendingContentText
        pendingContentText = ''
      }
    }
    const scheduleFlush = () => {
      if (flushTimer != null) return
      flushTimer = window.setTimeout(() => {
        flushTimer = null
        flush()
      }, STREAM_RENDER_FLUSH_INTERVAL_MS)
    }
    const startTool = (name?: string, callId?: string) => {
      const created = createToolRun(name || t('chatUi.toolStageRunning'))
      toolRuns.push(created)
      if (callId) calls.set(callId, created)
      if (name) ensureBlocks(message).push(createToolBlock(created))
      return created
    }

    const finishTool = (tool: ToolRun, error?: string) => {
      if (tool.status !== 'running') return
      tool.status = error !== undefined ? 'failed' : 'completed'
      if (error) tool.progress.push({ stage: t('chatUi.toolStageError'), detail: error })
      tool.endedAt = Date.now()
    }

    const failStream = (error: string) => {
      closeOpenThinkingBlocks(message)
      for (const tool of toolRuns) finishTool(tool, error)
      syncToolRuns()
      setAssistantErrorState(message, error, getMessageTextContent)
    }

    const onEvent = (event: LongTermGoalStreamEvent) => {
      try {
        if (event.type === 'reset') {
          // The provider discarded its partial text. Keep actual tool events.
          clearTimer()
          pendingThinkingText = pendingContentText = ''
          thinkingAccum = contentAccum = ''
          message.content = message.thinking = ''
          message.blocks = ensureBlocks(message).filter(block => block.kind !== 'content' && block.kind !== 'thinking')
        } else if (event.type === 'thinking' && event.content) {
          pendingThinkingText += event.content
          scheduleFlush()
        } else if (event.type === 'token' && event.content) {
          pendingContentText += event.content
          scheduleFlush()
        } else if (event.type === 'tool_start' && event.name) {
          flush()
          if (event.callId && calls.has(event.callId)) return
          hadToolSinceLastThinking = true
          applyToolDetails(startTool(event.name, event.callId), event, toolRuns)
          syncToolRuns()
        } else if (event.type === 'tool_end' && event.name) {
          flush()
          // A missing start must not change a different concurrent call.
          const tool = (event.callId ? calls.get(event.callId) : findLastRunningToolRun(toolRuns, event.name)) ??
            startTool(event.name, event.callId)
          applyToolDetails(tool, event, toolRuns)
          if (event.error === undefined && event.detail && (event.name === 'computer_observe' || event.name === 'computer_action')) {
            tool.progress.push({ stage: t('chatUi.toolStatusCompleted'), detail: event.detail })
          }
          finishTool(tool, event.command?.error || event.error)
          syncToolRuns()
        } else if (event.type === 'progress' && event.stage) {
          flush()
          const toolRun = findLastRunningToolRun(toolRuns, event.name) ?? startTool(event.name)
          toolRun.progress.push({ stage: event.stage, detail: event.detail })
          syncToolRuns()
        } else if (event.type === 'web_search_result' && event.query) {
          flush()
          ensureBlocks(message).push(createWebSearchBlock(event))
        } else if (event.type === 'web_fetch_result' && event.result) {
          flush()
          ensureBlocks(message).push(createWebFetchBlock(event.result as unknown as WebFetchResultEntry, event.query, event.callId))
        } else if (event.type === 'done') {
          flush()
          closeOpenThinkingBlocks(message)
          for (const tool of toolRuns) finishTool(tool)
          syncToolRuns()
          // service 在 done 里转发了剥离 JSON 元数据后的最终正文，直接覆盖流式累积的原始文本。
          if (event.message?.content) {
            contentAccum = event.message.content
            message.content = contentAccum
            appendFinalContentBlock(message, event.message.content)
          }
        } else if (event.type === 'error') {
          flush()
          failStream(event.error || t('chatUi.streamFailedUnknown'))
        }
      } catch (err) {
        flush()
        console.error('[longTermGoal] stream event failed:', event, err)
      }
    }

    let cleanup: (() => void) | undefined
    try {
      cleanup = window.electronAPI?.onLongTermGoalStreamEvent?.(streamId, onEvent)
      return await invoke()
    } catch (err) {
      flush()
      if (wasStopped(err)) return 'stopped'
      failStream((err as Error).message || t('chatUi.streamFailedUnknown'))
      return null
    } finally {
      flush()
      cleanup?.()
    }
  }

  async function compactLongTermGoalMemory (goalId: string): Promise<void> {
    if (!window.electronAPI?.compactLongTermGoalMemory || compactions.get(goalId)?.status === 'running') return
    const streamId = generateId()
    let terminalEventReceived = false
    compactions.set(goalId, {
      streamId,
      goalId,
      status: 'running',
      stage: t('chatUi.goalMemoryCompactionPreparing'),
      detail: t('chatUi.goalMemoryCompactingDetail'),
      percent: 8
    })
    const stageFloors: Record<string, number> = {
      '准备整理记忆': 12,
      'AI 分析记忆': 32,
      '生成整理结果': 72,
      '整理长期目标记忆': 76,
      '整理 Bot 记忆': 76,
      '应用整理结果': 88,
      '无需整理': 100,
      '整理未应用': 100,
      '整理完成': 100
    }
    const updateRunningProgress = (stage?: string, detail?: string): void => {
      const current = compactions.get(goalId)
      if (current?.streamId !== streamId || terminalEventReceived) return
      const nextPercent = Math.min(
        94,
        Math.max(stage ? stageFloors[stage] || 0 : 0, current.percent + 12)
      )
      compactions.set(goalId, {
        ...current,
        stage: stage || current.stage,
        detail: detail || current.detail,
        percent: nextPercent
      })
    }
    const finishProgress = (status: LongTermGoalMemoryCompactionProgress['status'], error?: string): void => {
      if (compactions.get(goalId)?.streamId !== streamId) return
      terminalEventReceived = true
      compactions.set(goalId, {
        streamId,
        goalId,
        status,
        stage: status === 'failed' ? t('chatUi.goalMemoryCompactionFailed') : t('chatUi.goalMemoryCompactionDone'),
        detail: error || (status === 'failed' ? t('chatUi.streamFailedUnknown') : t('chatUi.goalMemoryCompactionDoneDetail')),
        error,
        percent: 100
      })
    }
    const onEvent = (event: LongTermGoalStreamEvent) => {
      if (event.type === 'progress') {
        updateRunningProgress(event.stage, event.detail)
      } else if (event.type === 'done') {
        finishProgress('completed')
      } else if (event.type === 'error') {
        finishProgress('failed', event.error || t('chatUi.streamFailedUnknown'))
      }
    }
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = window.electronAPI.onLongTermGoalStreamEvent?.(streamId, onEvent)
      const snapshot = await window.electronAPI.compactLongTermGoalMemory(goalId, streamId)
      if (selectedLongTermGoalId.value === goalId) longTermGoalSnapshot.value = snapshot
      if (!terminalEventReceived) finishProgress('completed')
      await loadLongTermGoals()
      await loadLongTermGoalSnapshot(goalId)
    } catch (err) {
      if (wasStopped(err)) {
        if (compactions.get(goalId)?.streamId === streamId) compactions.delete(goalId)
        return
      }
      finishProgress('failed', (err as Error).message)
      console.error('[longTermGoal] memory compaction failed:', err)
    } finally {
      unsubscribe?.()
      window.setTimeout(() => {
        const current = compactions.get(goalId)
        if (current?.streamId === streamId && current.status === 'completed') compactions.delete(goalId)
      }, 900)
    }
  }

  async function deleteLongTermGoalMemory (goalId: string, memoryId: string): Promise<void> {
    if (!window.electronAPI?.deleteLongTermGoalMemory) return
    const snapshot = await window.electronAPI.deleteLongTermGoalMemory(goalId, memoryId)
    if (selectedLongTermGoalId.value === goalId) longTermGoalSnapshot.value = snapshot
    await loadLongTermGoals()
    await loadLongTermGoalSnapshot(goalId)
  }

  async function sendLongTermGoalMessage (goalId: string, content: string, images?: string[]): Promise<void> {
    if (!window.electronAPI?.streamLongTermGoalMessage || adjustments.has(goalId)) return
    const id = botWorkspaceId(goalId)
    const normalizedImages = normalizeTurnImages(images)
    const streamId = generateId()
    const message = reactive<ChatMessage>({
      role: 'assistant',
      content: '',
      speakerName: 'Bot',
      blocks: [createContentBlock('')]
    })
    const adjustment = reactive({ streamId, userContent: content, message, ...(normalizedImages.length ? { images: normalizedImages } : {}) })
    adjustments.set(goalId, adjustment)
    replyIds.delete(goalId)
    replyErrors.delete(goalId)
    conversationResults?.delete(id)
    streamingConversationIds?.add(id)
    if (!selectedLongTermGoalId.value || selectedLongTermGoalId.value === goalId) {
      botError.value = ''
      streamingAdjust.value = adjustment
    }
    const result = await streamGoalConversation(message, streamId, () => normalizedImages.length
      ? window.electronAPI!.streamLongTermGoalMessage!(goalId, content, streamId, normalizedImages)
      : window.electronAPI!.streamLongTermGoalMessage!(goalId, content, streamId))
    if (adjustments.get(goalId) !== adjustment) return
    adjustments.delete(goalId)
    streamingConversationIds?.delete(id)
    if (streamingAdjust.value === adjustment) streamingAdjust.value = null
    if (result === 'stopped') {
      conversationResults?.set(id, { outcome: 'stopped', unread: false })
      await loadLongTermGoalSnapshot(goalId)
      return
    }
    if (result) {
      longTermGoals.value = longTermGoals.value.map(item => item.id === result.goal.id ? mergeGoalTitleState(result.goal, item) : item)
      if (result.assistantTurn?.id) replyIds.set(goalId, result.assistantTurn.id)
    }
    // A provider failure can still resolve the IPC with a persisted error turn.
    const error = streamError(message) || (!result ? t('chatUi.streamFailedUnknown') : '')
    if (error) {
      replyErrors.set(goalId, error)
      if (selectedLongTermGoalId.value === goalId) botError.value = error
    }
    conversationResults?.set(id, { outcome: error ? 'failed' : 'completed', unread: true })
    await loadLongTermGoalSnapshot(goalId)
  }

  const applyingChanges = new Set<string>()
  async function applyLongTermGoalChangeSet (changeSetId: string, approvedRequestIds: string[] = []): Promise<void> {
    if (!window.electronAPI?.applyLongTermGoalChangeSet || applyingChanges.has(changeSetId)) return
    const goalId = selectedLongTermGoalId.value
    applyingChanges.add(changeSetId)
    botError.value = ''
    try {
      const change = await window.electronAPI.applyLongTermGoalChangeSet(changeSetId, [...approvedRequestIds])
      await loadLongTermGoals()
      await loadLongTermGoalSnapshot(change.goalId)
    } catch (error) {
      if (selectedLongTermGoalId.value === goalId) setBotError(error)
    } finally {
      applyingChanges.delete(changeSetId)
    }
  }

  async function cancelLongTermGoalChangeSet (changeSetId: string): Promise<void> {
    if (!window.electronAPI?.cancelLongTermGoalChangeSet) return
    const change = await window.electronAPI.cancelLongTermGoalChangeSet(changeSetId)
    await loadLongTermGoalSnapshot(change.goalId)
  }

  async function applyLongTermGoalCreation (changeSetId: string, approvedRequestIds: string[] = [], launch?: BotLaunchOptions): Promise<void> {
    const draft = creationDraft.value
    if (!window.electronAPI?.applyLongTermGoalCreation || !draft || draft.confirming || draft.stream) return
    if (draft.pending?.changeSet.id !== changeSetId) return
    draft.confirming = true
    draft.error = ''
    try {
      const { launchReportId, launchError, ...savedGoal } = launch
        ? await window.electronAPI.applyLongTermGoalCreation(changeSetId, [...approvedRequestIds], chatSnapshot(launch))
        : await window.electronAPI.applyLongTermGoalCreation(changeSetId, [...approvedRequestIds])
      await loadLongTermGoals()
      if (!longTermGoals.value.some(goal => goal.id === savedGoal.id)) {
        longTermGoals.value = [savedGoal, ...longTermGoals.value]
      }
      drafts.delete(draft.id)
      draft.pending = null
      if (creationDraft.value === draft && longTermGoalWorkspaceActive.value) {
        await openLongTermGoal(savedGoal.id, launchReportId)
        if (launchError && selectedLongTermGoalId.value === savedGoal.id) botError.value = launchError
      }
    } catch (error) {
      draft.error = error instanceof Error ? error.message : String(error)
      draft.unread = creationDraft.value !== draft
    } finally {
      draft.confirming = false
    }
  }

  async function discardCreationDraft (draft: BotCreationDraft, hostId = draft.pending?.changeSet.id || draft.goalId): Promise<void> {
    if (draft.confirming) return
    if (draft.stream && drafts.has(draft.id)) void stopStream(draft.stream.streamId)
    if (hostId) {
      draft.confirming = true
      try {
        await window.electronAPI?.cancelLongTermGoalCreation?.(hostId)
      } catch (error) {
        draft.error = error instanceof Error ? error.message : String(error)
        draft.unread = creationDraft.value !== draft
        return
      } finally {
        draft.confirming = false
      }
    }
    drafts.delete(draft.id)
    if (creationDraft.value === draft) creationDraft.value = newBotDraft()
  }

  function cancelLongTermGoalCreation (changeSetId: string): Promise<void> | void {
    const draft = creationDraft.value
    if (draft?.pending?.changeSet.id === changeSetId) return discardCreationDraft(draft)
  }

  function reviseBotCreation (): void {
    if (creationDraft.value) creationDraft.value.pending = null
  }

  function resetLongTermGoalCreation (): Promise<void> | void {
    if (creationDraft.value) return discardCreationDraft(creationDraft.value)
  }

  async function answerLongTermGoalIntervention (goalId: string, interventionId: string, answers: Array<{ questionId: string; selectedOption: string | null; customAnswer: string | null }>): Promise<void> {
    if (!window.electronAPI?.answerLongTermGoalIntervention || replans.has(goalId)) return
    const streamId = generateId()
    const message = reactive<ChatMessage>({
      role: 'assistant',
      content: '',
      speakerName: 'Bot',
      blocks: [createContentBlock('')]
    })
    replans.set(goalId, { streamId, goalId, message })
    const goal = await streamGoalConversation(message, streamId, () =>
      window.electronAPI!.answerLongTermGoalIntervention!(goalId, interventionId, answers, streamId))
    if (replans.get(goalId)?.streamId !== streamId) return
    replans.delete(goalId)
    if (goal && goal !== 'stopped') {
      longTermGoals.value = longTermGoals.value.map(item => item.id === goal.id ? mergeGoalTitleState(goal, item) : item)
    }
    if (selectedLongTermGoalId.value === goalId && goal !== 'stopped') {
      botError.value = streamError(message) || (!goal ? t('chatUi.streamFailedUnknown') : '')
    }
    await loadLongTermGoalSnapshot(goalId)
  }

  return {
    answerLongTermGoalIntervention,
    readableBotConversationId,
    startingBotIds,
    botError: computed(() => creationDraft.value?.error ?? botError.value),
    creationDraft,
    draftSidebarItems,
    confirmingCreation: computed(() => creationDraft.value?.confirming ?? false),
    applyLongTermGoalChangeSet,
    applyLongTermGoalCreation,
    archiveLongTermGoal,
    cancelLongTermGoalChangeSet,
    cancelLongTermGoalCreation,
    clearGoalAutoOpenRunId,
    compactLongTermGoalMemory,
    createConversationHistory: computed(() => creationDraft.value?.history ?? []),
    createLongTermGoal,
    deleteLongTermGoal,
    deleteLongTermGoalMemory,
    goalAutoOpenRunId,
    loadLongTermGoals,
    loadLongTermGoalSnapshot,
    memoryCompaction,
    mergeGoalTitleState,
    openLongTermGoal,
    pauseLongTermGoal,
    stopLongTermGoalStream,
    pendingCreationConfirm: computed(() => creationDraft.value?.pending ?? null),
    resetLongTermGoalCreation,
    reviseBotCreation,
    setLongTermGoalStatus,
    resumeLongTermGoal,
    runLongTermGoalNow,
    saveLongTermGoalPatch,
    sendLongTermGoalMessage,
    startLongTermGoalCreation,
    streamingAdjust,
    streamingCreate: computed(() => creationDraft.value?.stream ?? null),
    streamingReplan,
    streamingRun
  }
}

