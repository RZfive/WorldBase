<script setup lang="ts">
import { providePageInteraction } from '../../ui/page-interaction'
import UiButtonGroup from '../../ui/button-group/ButtonGroup.vue'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import { useBrowserPages } from '../../workspace/bot-pages'
import { createScopedWorkspaces } from '../../workspace/scoped-workspaces'
import { openChatLinkKey } from '../message-links'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ConversationSidebar from '../layout/ConversationSidebar.vue'
import SidebarNotifications from '../layout/SidebarNotifications.vue'
import SidebarQuickSwitch from '../layout/SidebarQuickSwitch.vue'
import type { GroupEntry, SidebarGroupAction } from '../layout/sidebar-groups'
import type { ActivityFilter } from '../layout/conversation-activity'
import { recordVisit } from '../layout/sidebar-views'
import { consumeNotificationFocus, sidebarNotificationFocus } from '../layout/sidebar-notification-focus'
import type { SidebarNotification } from '../layout/sidebar-notifications'
import ConversationTitleMenu from '../layout/ConversationTitleMenu.vue'
import ConversationMemoryMenu from '../layout/ConversationMemoryMenu.vue'
import { useConversationSidebarLayout } from '../layout/useConversationSidebarFolders'
import ConversationActivityLabel from '../layout/ConversationActivityLabel.vue'
import { conversationStatus, countActivity, type ConversationActivity } from '../layout/conversation-activity'
import WorkspaceFoldersDialog from '../layout/WorkspaceFoldersDialog.vue'
import ConversationOrganizeDialog from '../layout/ConversationOrganizeDialog.vue'
import OnlineGroupsDialog from '../layout/OnlineGroupsDialog.vue'
import {
  buildConversationProjectGroups,
  compareNewestConversationFirst,
  conversationCreationDate,
  loadConversationGroupingMode,
  resolveTimeBucket,
  useConversationProjectGroupNames,
  type SidebarProjectInfo
} from '../layout/useConversationSidebarGrouping'
import type { ConversationGroupingMode, ConversationSidebarEntry } from '../layout/ConversationSidebar.types'
import SidebarIcon from '../layout/SidebarIcon.vue'
import MessageList from '../messages/MessageList.vue'
import EmptyStateSuggestions from '../messages/EmptyStateSuggestions.vue'
import FollowupSuggestions from '../messages/FollowupSuggestions.vue'
import { COMPANION_PREFIX, isCompanionThread } from '../../../../shared/companion.js'
import CompanionActivity from '../../companion/CompanionActivity.vue'
import CompanionIntro from '../../companion/CompanionIntro.vue'
import CompanionSuggestions from '../../companion/CompanionSuggestions.vue'
import { companionSuggestions } from '../../companion/suggestions'
import { useCompanionWork } from '../../companion/use-companion-work'
import { workPriority } from '../../companion/activity'
import type { CompanionThreadRequest } from '../../companion/companion-state'
import ChatInput from '../layout/ChatInput.vue'
import TeamShortcut from '../layout/TeamShortcut.vue'
import { botWorkspaceId, isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import ComputerUsePermissionDialog from '../../ComputerUsePermissionDialog.vue'
import ChatHeader from '../layout/ChatHeader.vue'
import GroupMembersPanel from '../layout/GroupMembersPanel.vue'
import { countGroupMembers } from '../layout/group-members-state'
import LocalGroupSettingsDialog from '../layout/LocalGroupSettingsDialog.vue'
import OnlineGroupSettingsDialog from '../layout/OnlineGroupSettingsDialog.vue'
import OnlineGroupProfileDialog from '../layout/OnlineGroupProfileDialog.vue'
import OnlineGroupAddAgentDialog from '../layout/OnlineGroupAddAgentDialog.vue'
import QuickAskPopover from '../layout/QuickAskPopover.vue'
import { generateId } from './message-blocks'
import type { ProjectOpenTarget } from '../../../../shared/project-open-targets.js'
import WorkspacePanel from '../../workspace/WorkspacePanel.vue'
import WorkspaceAppPicker from '../../workspace/WorkspaceAppPicker.vue'
import { lightAppIcon } from '../../lightapps/links'
import { libraryIcons, libraryKind } from '../../launchpad/library'
import type { Project as LibraryProject } from '../../launchpad/types'
import { lightAppFileContext, lightAppPickerKey, supportsLightAppSurface, type LightAppFileContext } from '../../lightapps/file-context'
import type { LightAppSummary } from '../../../../shared/lightapps'
import { provideSubagentWorkspace, type SubagentSource, type TeamTab } from '../../workspace/subagent-workspace'
import { appendSubagentDraft } from '../subagent-progress'
import { appendSideChatTaskDraft, sideChatSubagentSource } from './side-chat-sessions'
import { openWorkspaceFileKey, workspaceFilePath, type FileLinkOptions } from '../../workspace/workspace-file'
import { copyTextToClipboard } from '../export-utils'
import { useChatDock } from '../layout/useChatDock'
import ChatAttentionPanel from '../layout/ChatAttentionPanel.vue'
import LongTermGoalPanel from '../layout/LongTermGoalPanel.vue'
import type { BotComposerDraft } from '../layout/BotComposer.vue'
import { useChatPanel } from './useChatPanel'
import { sharedChatPanelState } from './shared-state'
import { desktopChatOpenRequest, unreadBotReport } from './desktop-activity'
import {
  dailySuggestionSnapshot,
  dismissDailySuggestion,
  ensureDailySuggestionSubscription,
  knowledgeShuffling,
  loadDailySuggestions,
  markDailySuggestionsSeen,
  recordDailySuggestionPick,
  refreshKnowledgeSuggestionCard
} from './suggestion-state'
import type { WorkSuggestion } from '../../../../shared/daily-suggestion-types.js'
import type { AgentGroupDefinition } from '../../../../shared/agent-workspace-types.js'
import { getRecommendedProviderTemplate } from '../../../../shared/provider-templates.js'
import { isBinaryOutput, isWorkbenchFile, type LocalFileResult } from '../../../../shared/local-file-link.js'
import { isSideChatId } from '../../../../shared/conversation-metadata.js'
import { workspaceFileLocation } from '../../../../shared/workspace-folders.js'
import { ROOM_ALL_MENTIONS, ROOM_DEFAULT_MENTIONS } from '../../../../shared/group-mentions.js'
import type { ChatPanelEmit, ChatPanelProps, SidebarConversationItem } from './types'
import type { ChatMessage, AnnotationAnchor, MessageAnnotationLocator, QuickAskSubmission, QuickAskPopoverState } from '../types'
import { roomLocalWorkerName } from '../../../../shared/local-agent-types.js'
import {
  activateWorkspaceTab,
  applyWorkspaceControlToSnapshot,
  assertWorkspaceTabCanAutoClose,
  buildCurrentFolderWorkspaceState,
  buildSnapshotTabSummary,
  buildWorkspaceTabSummaries,
  buildWorkspaceTabSummary,
  ensureWorkspaceTab,
  findWorkspaceTabs,
  getActiveWorkspaceTab,
  getDocumentTabFilePath,
  getDocumentTabs,
  getWorkspaceDocumentDraft,
  hydrateWorkspaceSnapshot,
  isConversationOnlyTab,
  openWorkspaceTabInSnapshot,
  removeWorkspaceTab,
  setWorkspaceAdditionalRoots,
  stageWorkspaceDocumentDraft,
  workspaceBrowserSurfaces,
  workspaceStore,
  workspaceTerminalSurfaces
} from '../../workspace/workspace-store'
import { DEFAULT_WORKSPACE_WIDTH, MIN_CHAT_MAIN_WIDTH, MIN_WORKSPACE_WIDTH, workspaceWidths, teamWorkspaceWidth } from '../../workspace/workspace-width'
import { createWorkspaceTabId, getWorkspaceTabDefinition, type WorkspaceTabInstance } from '../../workspace/tab-registry'
import { resolveWorkRunContext } from './work-run-context'
import { onlineGroupCatalog, onlineGroupConversationId } from './online-group-catalog'
import type { OnlineGroupState } from '../../../../shared/online-group-types'
import type {
  WorkspaceTabControlRequest,
  WorkspaceTabControlRequestEnvelope,
  WorkspaceTabControlResponseEnvelope,
  WorkspaceTabControlResult
} from '../../../../shared/workspace-control-types.js'

const props = withDefaults(defineProps<ChatPanelProps>(), { visible: true })
const emit = defineEmits<ChatPanelEmit>()
const { t, locale: uiLocale } = useI18n()
const pageInteractive = providePageInteraction(() => props.visible !== false)
provide('botComposerDrafts', new Map<string, BotComposerDraft>())
const botPanelRef = ref<{
  readingLatest: boolean
  showLatest: () => void
  showTeam: (root?: string, page?: TeamTab) => void
  teamDraft: (text: string) => void
} | null>(null)
const messageListRef = ref<{ $el?: HTMLElement; scrollToBottom?: () => void; readingLatest: boolean } | null>(null)

const autoFocusedCodingDiff = new Set<string>()
watch(() => [...sharedChatPanelState.streamingConversationIds], () => {
  for (const id of autoFocusedCodingDiff) {
    if (!sharedChatPanelState.streamingConversationIds.has(id)) autoFocusedCodingDiff.delete(id)
  }
})
const parkingSidebarDraft = ref(false)
let draftParking: Promise<boolean> | undefined
let sidebarAction = 0
const onlineGroupsOpen = ref(false)
const groupEntry = ref<GroupEntry>()
watch(onlineGroupsOpen, open => { if (!open) groupEntry.value = undefined })

function onGroupAction (action: SidebarGroupAction, groupId?: string, itemId?: string) {
  if (action === 'create-ai') {
    emit('openSettings', 'group-chats', { createGroup: true })
    return
  }
  if (action === 'open-online' && groupId) recordVisit('online:' + groupId)
  groupEntry.value = { action, groupId, itemId }
  onlineGroupsOpen.value = true
}
const groupSettingsOpen = ref(false)
// The pencil on one's own card in an online group: the card, and the admins.
// Its own dialog, not the LAN discovery one.
const groupProfileOpen = ref(false)
// “添加 Agent” in the member list: the dialog that adds this person's own
// Agents, and the command-line platforms installed here, to the group.
const addAgentDialogOpen = ref(false)
const localGroupSettingsOpen = ref(false)
const groupSettingsGroup = ref<AgentGroupDefinition | null>(null)
const groupSettingsLoading = ref(false)
const groupSettingsError = ref('')
let groupSettingsRequest = 0

const DEFAULT_APP_WINDOW_MIN_WIDTH = 800
const DEFAULT_WORKSPACE_CHAT_WIDTH = 520
const CONVERSATION_SIDEBAR_WIDTH = 260
const CONVERSATION_SIDEBAR_COLLAPSED_WIDTH = 0
const WORKSPACE_OPEN_ANIMATION_DURATION_MS = 240

const {
  activeStreamSessionId,
  activeGroupSessionId,
  activeOnlineGroup,
  activeOnlineGroupId,
  applyOnlineGroupSnapshot,
  activeProviderId,
  activeSkillIds,
  activeTodoItems,
  addSelectionQuoteToInput,
  agentSidebarItems,
  availableChannelBindings,
  availableAgents,
  availableSkills,
  conversationsLoaded,
  conversationSidebarItems,
  regularConversations,
  conversationDetailError,
  conversationDetailState,
  threadMemory,
  createLongTermGoal,
  teamArchive,
  nextTeamTurn,
  currentAuthMode,
  currentAskUserRequests,
  currentAssistantIcon,
  currentAssistantName,
  currentCodingDiff,
  currentCodingStatus,
  currentContextDetail,
  currentContextLabel,
  showCurrentContextLabel,
  agentSelectorValue,
  currentConversationId,
  targetProjectId,
  currentLongTermGoal,
  currentGroupDefinition,
  currentPendingAuthCount,
  currentPendingAuthRequest,
  currentPendingSudoPasswordCount,
  currentSudoPasswordRequest,
  deleteConversation,
  deleteLongTermGoal,
  filePreview,
  groupMentionHints,
  roomLocalWorkers,
  groupSidebarItems,
  longTermGoalSidebarItems,
  longTermGoalSnapshot,
  handleAuthModeChange: updateAuthMode,
  handleChannelBindingSelectionChange,
  handleProviderModelSelectionChange,
  handleReasoningStrengthChange,
  handleTemperatureChange,
  inputText,
  insertDocumentTag,
  isGroupConversation,
  isLoading,
  isUploadingFiles,
  loadConversation,
  loadConversations,
  loadLongTermGoals,
  preserveNotificationDraft,
  openLongTermGoal,
  messages,
  navigationVersion,
  newConversation,
  openAgentWorkspaceConversation,
  openGroupWorkspaceConversation,
  pauseLongTermGoal,
  stopLongTermGoalStream,
  pendingFiles,
  pendingImages,
  computerUseEnabled,
  computerUsePermissionGranted,
  computerPermissionDialogOpen,
  computerUsePendingGrant,
  activeComputerUseConversationId,
  backgroundComputerUseId,
  providers,
  providersConfig,
  activeModelReasoning,
  providerDefaultTemperature,
  conversationTemperature,
  reasoningStrength,
  renameConversation,
  removeFile,
  removeImage,
  removeMessageAnnotation,
  upsertAnnotationTurns,
  resumeLongTermGoal,
  runLongTermGoalNow,
  archiveLongTermGoal,
  saveLongTermGoalPatch,
  respondToAuthRequest,
  respondToSudoPasswordRequest,
  respondToAskUserRequest,
  cancelEditMessage,
  editUserMessage,
  editingMessageId,
  forkFromMessage,
  forkConversation,
  selectedChannelBindingId,
  selectedGroupId,
  selectedModel,
  selectAllSkills,
  sendMessage,
  addableCliProfiles,
  decideOnlineGroupDelegation,
  decideJoinRequest: decideOnlineGroupJoinRequest,
  deleteOnlineGroup,
  isOnlineGroupConversation,
  leaveOnlineGroup,
  localCliChecked,
  localCliInstalled,
  onlineReply,
  replyToOnlineMessage,
  reactToOnlineMessage,
  markOnlineMessagesRead,
  onlineGroupIdentity,
  onlineGroupBusy,
  onlineGroupSending,
  pendingJoinRequests: pendingOnlineGroupJoinRequests,
  pendingOnlineGroupApprovals,
  removeOnlineGroupAgent,
  sendOnlineGroupMessage,
  refreshLocalCliProfiles,
  refreshActiveOnlineGroup,
  refreshOnlineGroupCatalog,
  sendLongTermGoalMessage,
  startLongTermGoalCreation,
  longTermGoalWorkspaceActive,
  startEditUserMessage,
  compactLongTermGoalMemory,
  deleteLongTermGoalMemory,
  applyLongTermGoalChangeSet,
  cancelLongTermGoalChangeSet,
  applyLongTermGoalCreation,
  cancelLongTermGoalCreation,
  resetLongTermGoalCreation,
  pendingCreationConfirm,
  startingBotIds,
  botError,
  confirmingCreation,
  reviseBotCreation,
  setLongTermGoalStatus,
  answerLongTermGoalIntervention,
  streamingAdjust,
  streamingCreate,
  creationDraft,
  streamingRun,
  streamingReplan,
  memoryCompaction,
  createConversationHistory,
  goalAutoOpenRunId,
  clearGoalAutoOpenRunId,
  shouldUseConversationProviderOverride,
  showSkillPicker,
  stopCurrentStream,
  retryLastUserMessage,
  toggleComputerUse,
  toggleSkill,
  clearSkills,
  updateFolderWorkspaceState,
  updateWorkspaceTabState,
  getConversationProject,
  assignConversationProject,
  startProjectConversation,
  startPluginAuthoringConversation,
  startBlankConversation,
  backgroundStreamMessages,
  updateBackgroundConversationWorkspace,
  uploadFeedback,
  addAttachments
} = useChatPanel(props, {
  isWorkspaceVisible: () => props.visible !== false && workspaceVisible.value,
  isReadingLatest: () => pageInteractive.value && messageListRef.value?.readingLatest === true,
  isReadingBotLatest: () => pageInteractive.value && !!botPanelRef.value?.readingLatest,
  onContextConsumed: () => emit('contextConsumed')
})

// Quick Q&A over a text selection: an inline popover anchored next to the
// text. The first answer creates the annotation; the popover stays open as a
// thread so the user can keep asking in 简略/详细 depth.
const quickAskState = ref<QuickAskPopoverState | null>(null)
// Everything on the member list waiting for a decision, the list's own count included.
const groupPendingApprovalCount = computed(() => (
  pendingOnlineGroupApprovals.value.length + pendingOnlineGroupJoinRequests.value.length + currentPendingAuthCount.value
))
const groupMentionNames = computed<string[]>(() => {
  const names = new Set<string>()
  const onlineGroup = activeOnlineGroup.value
  if (onlineGroup) {
    for (const member of onlineGroup.members) {
      const name = member.kind === 'agent' ? (member.agentName || member.role) : member.peerName
      if (name?.trim()) names.add(name.trim())
    }
  } else if (currentGroupDefinition.value) {
    const group = currentGroupDefinition.value
    for (const id of new Set([group.coordinatorAgentId, ...group.memberAgentIds].filter(Boolean))) {
      const name = availableAgents.value.find(agent => agent.id === id)?.name
      if (name?.trim()) names.add(name.trim())
    }
    for (const worker of group.localWorkers || []) names.add(roomLocalWorkerName(worker))
  }
  if (currentGroupDefinition.value) {
    for (const alias of [...ROOM_ALL_MENTIONS, ...ROOM_DEFAULT_MENTIONS]) names.add(alias)
  }
  return [...names]
})
const onlineGroupUserIds = computed<string[]>(() => {
  const state = onlineGroupCatalog.state.value
  if (!state?.identity) return []
  return [
    state.identity.instanceId,
    ...state.discovery.peers.filter(peer => peer.online).map(peer => peer.instanceId)
  ]
})
// Goals and online rooms do not own a persistent conversation workspace.
const goalMode = computed(() => longTermGoalWorkspaceActive.value || Boolean(currentLongTermGoal.value))
const conversationReady = computed(() => conversationDetailState.value !== 'loading' && conversationDetailState.value !== 'error')
const workspaceAvailable = computed(() => !goalMode.value && conversationReady.value && !isOnlineGroupConversation.value)
const botOwner = computed(() => currentLongTermGoal.value ? botWorkspaceId(currentLongTermGoal.value.id) : '')
const browserOwner = computed(() => goalMode.value ? botOwner.value : currentConversationId.value || '')
const {
  pages: browserPages, manual: browserManual, blocked: browserBlocked, openPages: showBrowserPages,
  viewedPage, status: browserStatus, dialogBlocked, toggleControl, hidePages, selectPage, closePage
} = useBrowserPages(() => browserOwner.value)
const workspaceVisible = computed(() => workspaceAvailable.value && workspaceStore.visible.value)
// Keep links in online rooms and Bot chats separate from both the saved
// workspace and any live pages the agent is operating.
const linkPreviews = createScopedWorkspaces()
const previewTab = computed(() => linkPreviews.pageTab(browserOwner.value))
watch([navigationVersion, browserOwner], (_, [, previousOwner]) => {
  linkPreviews.remove(previousOwner)
}, { flush: 'sync' })

function openChatLink (url: string) {
  if (!pageInteractive.value) return
  if (workspaceAvailable.value) return openWorkspaceTab('browser', { url })
  if (!goalMode.value && !isOnlineGroupConversation.value) return
  hidePages()
  linkPreviews.register(browserOwner.value)
  linkPreviews.open(browserOwner.value, 'browser', { url })
}
provide(openChatLinkKey, openChatLink)

const panelVisible = computed(() => workspaceVisible.value || Boolean(viewedPage.value || previewTab.value))
// Add the live page tabs only after the user opens them. Keep them selectable
// beside ordinary tabs until the workspace closes. Never persist guest tabs.
const revealedOwner = ref('')
watch([viewedPage, panelVisible, browserOwner], ([page, visible, owner]) => {
  if (page) revealedOwner.value = owner
  else if (!visible || revealedOwner.value !== owner) revealedOwner.value = ''
})
const panelTabs = computed<WorkspaceTabInstance[]>(() => {
  const tabs = workspaceAvailable.value ? workspaceStore.tabs.value : linkPreviews.tabs(browserOwner.value)
  if (!viewedPage.value && (!revealedOwner.value || revealedOwner.value !== browserOwner.value)) return tabs
  return [...tabs, ...browserPages.value.map(page => ({
    id: page.id, kind: page.kind, title: page.title || page.url, state: { url: page.url, browserBlocked: page.blocked }
  }))]
})
function closePanel () {
  hidePages()
  linkPreviews.remove(browserOwner.value)
  if (workspaceVisible.value) void closeWorkspace()
}
function selectPanelTab (id: string) {
  if (browserPages.value.some(page => page.id === id)) return selectPage(id)
  hidePages()
  if (linkPreviews.pageTab(browserOwner.value, id)) return linkPreviews.control(browserOwner.value, { action: 'activate', tabId: id })
  if (!workspaceAvailable.value) return
  workspaceStore.visible.value = true
  handleWorkspaceTabActivate(id)
}
function closePanelTab (id: string) {
  if (browserPages.value.some(page => page.id === id)) return closePage(id)
  if (linkPreviews.pageTab(browserOwner.value, id)) return linkPreviews.control(browserOwner.value, { action: 'close', tabId: id })
  if (!workspaceAvailable.value) return
  closeWorkspaceTab(id)
}
const workspaceAppPicker = ref<{
  surface: 'workspace' | 'files' | 'coding'
  context?: LightAppFileContext
  initialFilter?: 'light'
} | null>(null)
const groupMembersPanelVisible = computed(() => (
  !goalMode.value && isGroupConversation.value && Boolean(currentGroupDefinition.value) && !panelVisible.value
))
// Whether the member list is folded is a remembered preference, not a
// per-conversation one: the title row's toggle flips it for every group.
const GROUP_MEMBERS_COLLAPSED_STORAGE_KEY = 'chat-group-members-collapsed'

function loadGroupMembersCollapsed (): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(GROUP_MEMBERS_COLLAPSED_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

const groupMembersCollapsed = ref(loadGroupMembersCollapsed())
// Revealing a requested approval does not override the user's saved fold preference.
const revealingGroupMembers = ref('')
const membersFolded = computed(() => groupMembersCollapsed.value && !revealingGroupMembers.value)
watch(selectedGroupId, group => {
  if (revealingGroupMembers.value !== group) revealingGroupMembers.value = ''
})
// Hovering the member list is what reveals its fold toggle in the title row.
const groupMembersHovered = ref(false)
// Headcount for that toggle; same reckoning as the member list's own heading.
const groupMemberCount = computed(() => {
  const group = currentGroupDefinition.value
  if (!group) return 0
  return countGroupMembers(group, availableAgents.value, roomLocalWorkers.value, activeOnlineGroup.value)
})

function toggleGroupMembers (): void {
  if (panelVisible.value) {
    closePanel()
    groupMembersCollapsed.value = false
  } else {
    groupMembersCollapsed.value = !membersFolded.value
  }
  revealingGroupMembers.value = ''
  try {
    window.localStorage.setItem(GROUP_MEMBERS_COLLAPSED_STORAGE_KEY, String(groupMembersCollapsed.value))
  } catch {
    // Ignore preference persistence failures.
  }
}

// The group settings drawer is out while either flavor of it is open. The
// three-dot button in the title row toggles this, and stays lit while it is on.
const groupSettingsDrawerOpen = computed(() => (
  groupSettingsOpen.value || localGroupSettingsOpen.value
))

function closeGroupSettingsDrawer (): void {
  // Cancels a load still in flight so it cannot reopen the drawer afterwards.
  groupSettingsRequest += 1
  groupSettingsOpen.value = false
  localGroupSettingsOpen.value = false
}

async function openGroupSettings (): Promise<void> {
  if (groupSettingsDrawerOpen.value) {
    closeGroupSettingsDrawer()
    return
  }
  const request = ++groupSettingsRequest
  if (activeOnlineGroup.value) {
    localGroupSettingsOpen.value = false
    groupSettingsOpen.value = true
    return
  }
  if (isOnlineGroupConversation.value) {
    await refreshOnlineGroupCatalog()
    if (request !== groupSettingsRequest) return
    if (activeOnlineGroup.value) {
      localGroupSettingsOpen.value = false
      groupSettingsOpen.value = true
      return
    }
  }

  groupSettingsOpen.value = false
  if (currentGroupDefinition.value) {
    groupSettingsGroup.value = currentGroupDefinition.value
    groupSettingsError.value = ''
    groupSettingsLoading.value = false
    localGroupSettingsOpen.value = true
    return
  }

  const groupId = selectedGroupId.value
  groupSettingsGroup.value = null
  groupSettingsError.value = ''
  localGroupSettingsOpen.value = true
  if (!groupId) {
    groupSettingsError.value = t('localGroupSettings.groupUnavailable')
    return
  }
  groupSettingsLoading.value = true
  try {
    const group = await window.electronAPI?.getAgentGroup?.(groupId)
    if (request !== groupSettingsRequest) return
    if (!group) {
      groupSettingsError.value = t('localGroupSettings.groupUnavailable')
      return
    }
    groupSettingsGroup.value = group
  } catch (error) {
    if (request !== groupSettingsRequest) return
    groupSettingsError.value = error instanceof Error ? error.message : String(error)
    console.error('[group-settings] Failed to load group:', error)
  } finally {
    if (request === groupSettingsRequest) groupSettingsLoading.value = false
  }
}

watch([navigationVersion, selectedGroupId], () => {
  groupMembersHovered.value = false
  groupSettingsRequest += 1
  groupProfileOpen.value = false
  addAgentDialogOpen.value = false
  groupSettingsOpen.value = false
  localGroupSettingsOpen.value = false
  groupSettingsGroup.value = null
  groupSettingsError.value = ''
  groupSettingsLoading.value = false
})

watch(currentGroupDefinition, (group) => {
  if (!group) return
  if (!groupSettingsGroup.value || groupSettingsGroup.value.id === group.id) {
    groupSettingsGroup.value = group
  }
})

function handleLocalGroupSettingsChanged (group: AgentGroupDefinition): void {
  groupSettingsGroup.value = group
  groupSettingsError.value = ''
  const localGroups = onlineGroupCatalog.localGroups.value
  onlineGroupCatalog.localGroups.value = localGroups.some(item => item.id === group.id)
    ? localGroups.map(item => item.id === group.id ? group : item)
    : [...localGroups, group]
}

async function openOnlineGroupConversation (rawGroupId: string, warning = '', snapshot?: OnlineGroupState | null): Promise<void> {
  const groupId = onlineGroupConversationId(rawGroupId)
  onlineGroupsOpen.value = false
  if (!onlineGroupCatalog.state.value?.groups.some(group => group.id === rawGroupId)) {
    if (snapshot?.groups.some(group => group.id === rawGroupId)) {
      applyOnlineGroupSnapshot(snapshot)
    } else {
      // Notifications can point to a newly joined group we haven't seen yet.
      const version = navigationVersion.value
      await refreshOnlineGroupCatalog()
      if (version !== navigationVersion.value) return
    }
  } else if (activeOnlineGroupId.value === rawGroupId) {
    void refreshActiveOnlineGroup()
  }
  await openGroupWorkspaceConversation(groupId)
  if (warning && selectedGroupId.value === groupId) uploadFeedback.value = warning
}

watch([() => props.onlineGroupOpenRequest, conversationsLoaded], ([request, loaded]) => {
  if (!request || !loaded) return
  emit('onlineGroupOpenRequestConsumed')
  desktopChatOpenRequest.value = { kind: 'group', id: request.groupId }
}, { immediate: true })

// Resolve only against this window's live catalog. A newer click or manual
// navigation wins over any delayed startup, history or draft operation.
watch([desktopChatOpenRequest, conversationsLoaded, isUploadingFiles], async ([request, loaded, uploading]) => {
  if (!request || !loaded || uploading) return
  const version = navigationVersion.value
  const current = () => request === desktopChatOpenRequest.value && navigationVersion.value === version
  try {
    if (request.kind === 'bot-create') {
      if (!await preserveNotificationDraft() || !current()) return
      // A fresh draft owns its stream. Don't reuse an existing Bot, its
      // permissions, or the team preset of the sidebar's hand-off action.
      startLongTermGoalCreation()
      void createLongTermGoal(request.objective, { requestProposal: true, browserUseEnabled: false })
      return
    }
    const { kind, id } = request
    if (kind === 'conversation') {
      if (request.refresh || !sharedChatPanelState.conversations.value.some(row => row.id === id)) await loadConversations()
      if (!sharedChatPanelState.conversations.value.some(row => row.id === id)) return
    } else if (kind === 'bot' && !longTermGoalSidebarItems.value.some(row => row.id === id)) {
      await loadLongTermGoals()
      if (!longTermGoalSidebarItems.value.some(row => row.id === id)) return
    } else if (kind === 'group' && !onlineGroupCatalog.state.value?.groups.some(group => group.id === id)) {
      await refreshOnlineGroupCatalog()
      if (!onlineGroupCatalog.state.value?.groups.some(group => group.id === id)) return
    }
    if (!current() || !await preserveNotificationDraft() || !current()) return
    if (kind === 'bot') {
      if (request.reportId || !longTermGoalSidebarItems.value.some(row => row.id === id && row.isActive)) {
        await openLongTermGoal(id, request.reportId)
      }
    } else if (kind === 'group') {
      await openOnlineGroupConversation(id)
    } else if (kind === 'conversation') {
      await loadConversation(id, request.refresh)
    }
    await nextTick()
    if (request !== desktopChatOpenRequest.value) return
    if (kind === 'bot' && longTermGoalSidebarItems.value.some(row => row.id === id && row.isActive)) {
      conversationSidebarRef.value?.showView('longTermGoals')
      if (!request.reportId || currentLongTermGoal.value?.openInterventions.length ||
        longTermGoalSidebarItems.value.some(row => row.id === id && row.needsUserInput)) botPanelRef.value?.showLatest()
    } else if ((kind === 'conversation' && currentConversationId.value === id) ||
      (kind === 'group' && activeOnlineGroupId.value === id)) {
      // Desktop notifications use conversation IDs for Agent and local group
      // shortcuts. Other branches of the same Agent or group live in All.
      const groups = kind === 'group' || groupSidebarItems.value.some(row => row.conversationId === id)
      const agents = agentSidebarItems.value.some(row => row.conversationId === id)
      conversationSidebarRef.value?.showView(groups ? 'groups' : agents ? 'agents' : 'all')
      messageListRef.value?.scrollToBottom?.()
    }
  } catch (error) {
    if (current()) uploadFeedback.value = t('common.saveFailed', { message: String(error) })
  } finally {
    if (request === desktopChatOpenRequest.value) desktopChatOpenRequest.value = null
  }
}, { immediate: true })

// Saving a new agent can finish before the workspace change notification
// refreshes the chat catalog. Keep the request until the agent is available.
watch([() => props.agentOpenRequest, conversationsLoaded, availableAgents, isUploadingFiles], ([agentId, loaded, agents, uploading]) => {
  if (!agentId || !loaded || uploading || !agents.some(agent => agent.id === agentId)) return
  emit('agentOpenRequestConsumed')
  void runSidebarAction(() => openAgentWorkspaceConversation(agentId))
}, { immediate: true })

// Launchpad, canvas and file selections all start an editable draft. Never
// send a generated prompt or mix it with the previous chat's pending files.
watch([() => props.lightAppAuthoringRequest, conversationsLoaded, isUploadingFiles], async ([request, loaded, uploading]) => {
  if (!request || !loaded || uploading) return
  const version = navigationVersion.value
  try {
    if (!await preserveNotificationDraft() || version !== navigationVersion.value ||
      request !== props.lightAppAuthoringRequest || !props.visible) return
    newConversation()
    inputText.value = request.prompt
    await nextTick()
    window.dispatchEvent(new CustomEvent('world:focus-composer'))
  } catch (error) {
    uploadFeedback.value = t('common.saveFailed', { message: String(error) })
  } finally {
    if (request === props.lightAppAuthoringRequest) emit('lightAppAuthoringRequestConsumed')
  }
}, { immediate: true })

watch(() => props.pluginAuthoringRequest, (request) => {
  if (!request) return
  void startPluginAuthoringConversation(request)
    .catch(error => console.error('[plugin-authoring] failed to start conversation:', error))
    .finally(async () => {
      emit('pluginAuthoringRequestConsumed')
      await nextTick()
      window.dispatchEvent(new CustomEvent('world:focus-composer'))
    })
}, { immediate: true })

async function decideOnlineDelegation (delegationId: string, approved: boolean): Promise<void> {
  const groupId = activeOnlineGroupId.value
  if (!groupId) return
  await decideOnlineGroupDelegation(groupId, delegationId, approved)
}

/**
 * Approves or rejects a request to join from the member list. Whoever of the
 * owner and admins decides first settles it; a copy decided elsewhere is
 * already closed, and the reason shows by the composer.
 */
async function decideOnlineJoin (requestId: string, approved: boolean): Promise<void> {
  try {
    await decideOnlineGroupJoinRequest(requestId, approved)
  } catch (caught) {
    uploadFeedback.value = caught instanceof Error ? caught.message : String(caught)
  }
}

/**
 * The pencil on one's own card. An online group has its own dialog for it:
 * the card as the group shows it, and who the admins are. A local room has
 * neither, so it goes to the identity editor in the LAN dialog as before.
 */
function editGroupIdentity (): void {
  if (activeOnlineGroup.value) {
    groupProfileOpen.value = true
    return
  }
  onlineGroupsOpen.value = true
}

/**
 * “添加 Agent” in the member list. Whether a command-line platform is
 * installed changes while the app runs, so it is looked for again on every
 * opening; the dialog offers whatever has turned up.
 */
function openAddAgentDialog (): void {
  addAgentDialogOpen.value = true
  void refreshLocalCliProfiles()
}

async function removeOnlineAgent (memberId: string): Promise<void> {
  const groupId = activeOnlineGroupId.value
  if (!groupId) return
  await removeOnlineGroupAgent(groupId, memberId)
}

async function leaveCurrentOnlineGroup (): Promise<void> {
  const groupId = activeOnlineGroupId.value
  const conversationId = currentConversationId.value
  if (!groupId) return
  groupSettingsOpen.value = false
  await leaveOnlineGroup(groupId)
  if (conversationId) await deleteConversation(conversationId)
  if (currentConversationId.value === conversationId && activeOnlineGroupId.value === groupId) newConversation()
}

async function deleteCurrentOnlineGroup (): Promise<void> {
  const groupId = activeOnlineGroupId.value
  const conversationId = currentConversationId.value
  const name = activeOnlineGroup.value?.name || ''
  if (!groupId || !window.confirm(t('onlineGroups.confirmDelete', { name }))) return
  groupSettingsOpen.value = false
  await deleteOnlineGroup(groupId)
  if (conversationId) await deleteConversation(conversationId)
  if (currentConversationId.value === conversationId && activeOnlineGroupId.value === groupId) newConversation()
}

const botTeamRun = computed(() => botOwner.value && teamArchive.conversation.value === botOwner.value
  ? teamArchive.runs.value.find(r => r.mode === 'team' && r.status === 'live') ?? teamArchive.runs.value.find(r => r.mode === 'team')
  : undefined)
const botTeamSummary = computed(() => botTeamRun.value && teamArchive.inbox.value.find(
  entry => entry.conversationId === botOwner.value && entry.rootId === botTeamRun.value?.rootId))
const subagentWorkspace = provideSubagentWorkspace(() => {
  if (botOwner.value) return [{ id: botOwner.value, messages: [] }]
  if (!workspaceAvailable.value) return []
  const sources: SubagentSource[] = []
  if (currentConversationId.value) {
    sources.push({
      id: currentConversationId.value, messages: messages.value,
      sessionId: activeStreamSessionId.value ?? undefined
    })
  }
  for (const tab of workspaceStore.tabs.value) {
    if (tab.kind !== 'side-chat') continue
    const side = sideChatSubagentSource(tab.id)
    if (side) sources.push({ ...side, label: [t('chatUi.workspaceTabSideChat'), tab.state?.number].filter(Boolean).join(' ') })
  }
  return sources
}, (owner, action, text) => {
  if (isBotWorkspaceId(owner)) {
    if (owner === botOwner.value) botPanelRef.value?.teamDraft(text)
    return
  }
  if (owner !== currentConversationId.value) {
    if (appendSideChatTaskDraft(owner, action, text)) activateWorkspaceTab(owner)
    return
  }
  inputText.value = appendSubagentDraft(inputText.value, action, text)
  void nextTick(focusComposer)
}, () => workspaceVisible.value, teamArchive, async text => {
  const version = navigationVersion.value
  if (isUploadingFiles.value || !await preserveNotificationDraft() || navigationVersion.value !== version) return false
  startLongTermGoalCreation(text)
  return true
})

function openSubagentsInWorkspace (taskId?: string, keyboard = false, page?: TeamTab): void {
  if (!workspaceAvailable.value) return
  subagentWorkspace.focusTask(taskId, keyboard, page)
  void openWorkspaceTab('subagents')
}

async function showTeam (conversation: string, root?: string, page?: TeamTab) {
  const bot = isBotWorkspaceId(conversation)
  const here = () => (botOwner.value || currentConversationId.value) === conversation
  if (!here()) {
    const version = navigationVersion.value
    if (isUploadingFiles.value || !await preserveNotificationDraft() || navigationVersion.value !== version) return
    if (bot) await openLongTermGoal(conversation.slice(4))
    else await loadConversation(conversation)
    await nextTick()
  }
  if (!here() || teamArchive.conversation.value !== conversation) return
  if (root && !teamArchive.runs.value.some(run => run.rootId === root)) await teamArchive.refresh()
  if (!here() || teamArchive.conversation.value !== conversation) return
  if (root && !teamArchive.runs.value.some(run => run.rootId === root)) {
    await teamArchive.refreshInbox()
    return
  }
  if (bot) botPanelRef.value?.showTeam(root, page)
  else openSubagentsInWorkspace(root, false, page)
}

function handleAddSelectionToContext (text: string): void {
  addSelectionQuoteToInput(text)
}

function handleOpenQuickAsk (payload: { text: string; locator?: MessageAnnotationLocator; messageId: string | null; messageIndex: number; anchor: AnnotationAnchor }): void {
  quickAskState.value = {
    draftId: generateId(),
    mode: 'ask',
    text: payload.text,
    locator: payload.locator,
    messageId: payload.messageId,
    messageIndex: payload.messageIndex,
    anchor: payload.anchor,
    annotationId: null,
    turns: []
  }
}

function handleOpenAnnotationThread (payload: { messageId: string | null; messageIndex: number; annotationId: string; anchor: AnnotationAnchor }): void {
  let message = null as typeof messages.value[number] | null
  if (payload.messageId) {
    message = messages.value.find(item => item.id === payload.messageId) || null
  }
  if (!message && payload.messageIndex >= 0 && payload.messageIndex < messages.value.length) {
    message = messages.value[payload.messageIndex]
  }
  const annotation = message?.annotations?.find(item => item.id === payload.annotationId)
  if (!annotation) return
  quickAskState.value = {
    draftId: generateId(),
    mode: 'thread',
    text: annotation.text,
    locator: annotation.locator,
    messageId: payload.messageId,
    messageIndex: payload.messageIndex,
    anchor: payload.anchor,
    annotationId: annotation.id,
    turns: annotation.turns.map(turn => ({ ...turn }))
  }
}

function handleCloseQuickAsk (): void {
  quickAskState.value = null
}

/** Owns one quickAsk flight: creates the annotation immediately with a
    pending turn (highlight + hover state appear at once), then fills in the
    answer. Dismissing the popover never cancels it. */
async function handleQuickAskFlight (payload: QuickAskSubmission): Promise<void> {
  const state = quickAskState.value
  if (!state) return
  if (state.turns.some(turn => turn.status === 'generating')) return
  // Pending turns live in the in-memory message list; if the user switches
  // conversations mid-flight both the pending turn and this result are gone.
  const flightConversationId = currentConversationId.value

  const annotationId = state.annotationId || generateId()
  const pendingTurn = { question: payload.question, answer: '', mode: payload.mode, status: 'generating' as const, startedAt: Date.now() }
  const nextTurns = [...state.turns, pendingTurn]

  // In-memory only: persisted once the turn resolves.
  upsertAnnotationTurns({
    messageId: state.messageId,
    messageIndex: state.messageIndex,
    annotationId,
    text: state.text,
    locator: state.locator,
    turns: nextTurns
  }, false)
  quickAskState.value = { ...state, mode: 'thread', annotationId, turns: nextTurns }

  let result: { ok: boolean; answer?: string; error?: string }
  if (window.electronAPI?.quickAsk) {
    try {
      result = await window.electronAPI.quickAsk({
        question: pendingTurn.question,
        // Expose extracted text and images only to this tool-free request.
        selection: [state.text, payload.attachmentText].filter(Boolean).join('\n\n'),
        ...(payload.images?.length ? { images: payload.images } : {}),
        mode: payload.mode,
        // Follow the provider/model the main conversation is using (the same
        // selection the header shows, agent-synced included). Empty values let
        // main resolve its default.
        providerId: activeProviderId.value || undefined,
        model: selectedModel.value || undefined,
        // Keep this one-shot completion on the session's config header:
        // models reject effort values outside their own set (glm-5.3-flash
        // only accepts low/high/max).
        reasoningStrength: reasoningStrength.value,
        temperature: conversationTemperature.value ?? undefined
      })
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : t('chatUi.quickAskFailed') }
    }
  } else {
    result = { ok: false, error: t('chatUi.quickAskUnsupported') }
  }

  // A provider failure may echo the user's attachment.
  const error = payload.attachmentText || payload.images?.length ? undefined : result.error
  const resolvedTurn = result.ok && result.answer
    ? { ...pendingTurn, answer: result.answer, status: 'done' as const }
    : { ...pendingTurn, status: 'error' as const, error: error || t('chatUi.quickAskFailed') }

  // Conversation switched while generating: the pending turn died with the old
  // message list, so drop the result instead of writing into the new one.
  if (currentConversationId.value !== flightConversationId) return

  const finalTurns = [...nextTurns.slice(0, -1), resolvedTurn]

  upsertAnnotationTurns({
    messageId: state.messageId,
    messageIndex: state.messageIndex,
    annotationId,
    text: state.text,
    locator: state.locator,
    turns: finalTurns
  }, true)
  // The popover may have been dismissed or re-anchored meanwhile.
  if (quickAskState.value?.annotationId === annotationId) {
    quickAskState.value = { ...quickAskState.value, turns: finalTurns }
  }
}

const chatSurfaceStatus = computed(() => ({
  contextLabel: currentContextLabel.value,
  contextDetail: currentContextDetail.value,
  isLoading: isLoading.value,
  pendingAuthCount: currentPendingAuthCount.value,
  activeTodoCount: activeTodoItems.value.length,
  primaryTaskTitle: activeTodoItems.value[0]?.title || null
}))
const isOpeningWorkspace = ref(false)
const isClosingWorkspace = ref(false)
const chatWindowWidthBeforeWorkspace = ref<number | null>(null)
const CONVERSATION_SIDEBAR_COLLAPSE_STORAGE_KEY = 'chat-conversation-sidebar-collapsed'

// The composer ref is also used by the shell to focus the textarea when a
// workspace surface asks for input. Keep the ref at the component boundary;
// layout sizing is intentionally handled by normal flex flow below.
const chatPanelRef = ref<HTMLElement | null>(null)
const chatPanelWidth = ref(0)
const shellWidth = ref(0)
const layoutWidth = ref(0)
const workspaceDefinition = computed(() => {
  const kind = viewedPage.value?.kind || previewTab.value?.kind || getActiveWorkspaceTab()?.kind
  return kind ? getWorkspaceTabDefinition(kind) : null
})
const splitAdjusted = ref(false)
watch(navigationVersion, () => { splitAdjusted.value = false }, { flush: 'sync' })
const preferredWorkspaceWidth = computed(() => teamWorkspaceWidth(
  workspaceStore.width.value,
  workspaceDefinition.value?.kind === 'subagents' && workspaceStore.tabs.value.length === 1 &&
    teamArchive.runs.value.some(run => run.mode === 'team'),
  splitAdjusted.value
))
const workspaceLayout = computed(() => workspaceWidths(
  preferredWorkspaceWidth.value, chatPanelWidth.value, workspaceDefinition.value
))
const chatDock = useChatDock()
let chatPanelObserver: ResizeObserver | null = null
watch(chatPanelRef, (element) => {
  chatPanelObserver?.disconnect()
  if (!element) return
  const layout = element.parentElement
  const measure = () => {
    if (!element.clientWidth) return
    chatPanelWidth.value = element.clientWidth
    // The dock sits outside the sidebar and chat grid. Its width can change
    // with the shell, so measure it separately from the animated sidebar.
    if (layout?.clientWidth) {
      layoutWidth.value = layout.clientWidth
      shellWidth.value = Math.max(0, window.innerWidth - layout.clientWidth)
    }
  }
  measure()
  chatPanelObserver = new ResizeObserver(measure)
  chatPanelObserver.observe(element)
  if (layout) chatPanelObserver.observe(layout)
}, { flush: 'post' })
const messageWorkspaceWidth = ref(panelVisible.value ? workspaceLayout.value.width : 0)
let messageWidthRestoreTimer: ReturnType<typeof setTimeout> | null = null
watch([panelVisible, () => workspaceLayout.value.width, navigationVersion], ([visible, width]) => {
  if (messageWidthRestoreTimer) clearTimeout(messageWidthRestoreTimer)
  messageWidthRestoreTimer = null
  if (visible) messageWorkspaceWidth.value = width
  else if (!isClosingWorkspace.value || groupMembersPanelVisible.value) messageWorkspaceWidth.value = 0
  else messageWidthRestoreTimer = setTimeout(() => {
    messageWorkspaceWidth.value = 0
    messageWidthRestoreTimer = null
  }, 120)
})
// Only the message track adopts its final width immediately on opening. The grid,
// header, scrollbar and composer follow the drawer's animated width.
const finalMessageViewportWidth = computed(() => Math.max(MIN_CHAT_MAIN_WIDTH,
  chatPanelWidth.value - messageWorkspaceWidth.value))
const chatInputRef = ref<{ $el?: HTMLElement; insertMention?: (token: string) => void } | null>(null)

onMounted(() => {
  // Project index feeds the sidebar's project grouping and the "open project"
  // actions; it must exist before the first mode switch, not only when the
  // empty-state suggestions happen to render.
  void loadProjectIndex()
  window.addEventListener('keydown', onSidebarShortcut)
})

onBeforeUnmount(() => {
  chatPanelObserver?.disconnect()
  if (messageWidthRestoreTimer) clearTimeout(messageWidthRestoreTimer)
  window.removeEventListener('keydown', onSidebarShortcut)
  // The shell drops this component in pure-app view; stop advertising its
  // browser tab as the active automation page.
  emit('pageSurfaceChange', null)
})

function loadConversationSidebarCollapsed (): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(CONVERSATION_SIDEBAR_COLLAPSE_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

const sidebarPreference = ref(loadConversationSidebarCollapsed())
// Opening a live page must not resize the window or persist a sidebar change.
const foldForBrowser = computed(() => panelVisible.value && !workspaceVisible.value && layoutWidth.value > 0 &&
  layoutWidth.value < CONVERSATION_SIDEBAR_WIDTH + MIN_CHAT_MAIN_WIDTH + MIN_WORKSPACE_WIDTH)
const conversationSidebarCollapsed = computed({
  get: () => sidebarPreference.value || Boolean(foldForBrowser.value),
  set: (collapsed: boolean) => {
    if (!collapsed && foldForBrowser.value) closePanel()
    sidebarPreference.value = collapsed
  }
})
const conversationSidebarWidth = computed(() => conversationSidebarCollapsed.value
  ? CONVERSATION_SIDEBAR_COLLAPSED_WIDTH
  : CONVERSATION_SIDEBAR_WIDTH
)

// The collapsed capsule shows which list owns the active conversation
// (context marker icon); hovering it opens a compact quick-switch flyout —
// expanding the list remains the full switching surface.
const collapsedCapsuleIcon = computed(() => {
  if (agentSidebarItems.value.some(item => item.isActive)) return 'robot'
  if (groupSidebarItems.value.some(item => item.isActive)) return 'people'
  if (longTermGoalSidebarItems.value.some(item => item.isActive)) return 'robot'
  return 'bubble'
})

const capsuleCounts = computed(() => countActivity(
  agentSidebarItems.value, groupSidebarItems.value, longTermGoalSidebarItems.value, conversationSidebarItems.value
))
const capsuleIndicator = computed(() => {
  const { attention, unread, running } = capsuleCounts.value
  return attention ? 'attention' : unread ? 'unread' : running ? 'running' : null
})
const capsuleSummary = computed(() => capsuleIndicator.value
  ? t('chatUi.conversationActivity.summary', capsuleCounts.value) : '')

function capsuleRow (item: ConversationActivity & {
  id: string; title: string; isActive: boolean; mentioned?: boolean; groupType?: string
}) {
  return {
    id: item.id, title: item.title, active: item.isActive,
    status: item.mentioned ? 'mentioned' : conversationStatus(item),
    activity: item,
    onlineGroup: item.groupType === 'online'
  }
}
type CapsuleFlyoutSection = {
  key: 'agents' | 'groups' | 'goals' | 'conversations'
  label: string
  rows: ReturnType<typeof capsuleRow>[]
}

const capsuleFlyoutSections = computed<CapsuleFlyoutSection[]>(() => {
  const sections: CapsuleFlyoutSection[] = []
  if (agentSidebarItems.value.length > 0) {
    sections.push({
      key: 'agents',
      label: 'Agent',
      rows: agentSidebarItems.value.map(capsuleRow)
    })
  }
  if (groupSidebarItems.value.length > 0) {
    sections.push({
      key: 'groups',
      label: t('chatUi.groups'),
      rows: groupSidebarItems.value.map(capsuleRow)
    })
  }
  if (longTermGoalSidebarItems.value.length > 0) {
    sections.push({
      key: 'goals',
      label: t('chatUi.longTermGoalsShort'),
      rows: longTermGoalSidebarItems.value.map(capsuleRow)
    })
  }
  if (conversationSidebarItems.value.length > 0) {
    const mode = sidebarGroupingMode.value
    const toRows = (items: SidebarConversationItem[]) => items.map(capsuleRow)
    if (mode === 'project') {
      const groups = buildConversationProjectGroups(conversationSidebarItems.value, projectIndex.value, {
        ungrouped: t('chatUi.groupUngrouped'),
        deletedProjects: t('chatUi.groupDeletedProjects')
      }, projectGroupNames.value, new Set(conversationLayout.pinnedIds.value))
      for (const group of groups) {
        if (group.items.length > 0) sections.push({ key: 'conversations', label: group.label, rows: toRows(group.items) })
      }
    } else if (mode === 'time') {
      const buckets: Array<{ key: 'today' | 'yesterday' | 'last7Days' | 'last30Days' | 'older'; label: string }> = [
        { key: 'today', label: t('chatUi.groupToday') },
        { key: 'yesterday', label: t('chatUi.groupYesterday') },
        { key: 'last7Days', label: t('chatUi.groupLast7Days') },
        { key: 'last30Days', label: t('chatUi.groupLast30Days') },
        { key: 'older', label: t('chatUi.groupOlder') }
      ]
      const items = [...conversationSidebarItems.value].sort(compareNewestConversationFirst)
      const now = new Date()
      for (const bucket of buckets) {
        const rows = toRows(items.filter(item => resolveTimeBucket(conversationCreationDate(item), now) === bucket.key))
        if (rows.length > 0) sections.push({ key: 'conversations', label: bucket.label, rows })
      }
    } else {
      sections.push({
        key: 'conversations',
        label: t('appShell.chat'),
        rows: toRows([...conversationSidebarItems.value].sort(compareNewestConversationFirst))
      })
    }
  }
  return sections
})

const hasCapsuleFlyoutRows = computed(() => capsuleFlyoutSections.value.some(section => section.rows.length > 0))

// A new composer with unsent content has no history destination yet. Use the
// same local draft parking as a desktop notification before leaving it. Never
// serialize the draft text into the sidebar, an account or the public title.
async function runSidebarAction (action: (request: number) => void | Promise<unknown>) {
  const request = ++sidebarAction
  const version = navigationVersion.value
  const target = sidebarNotificationFocus.value
  function blocked () {
    if (!isUploadingFiles.value) return false
    if (target) consumeNotificationFocus(target)
    uploadFeedback.value = t('chatUi.sidebar.uploading')
    return true
  }
  if (blocked()) return
  try {
    if (draftParking || (!currentConversationId.value && !goalMode.value &&
      (inputText.value || pendingImages.value.length || pendingFiles.value.length))) {
      if (!draftParking) {
        parkingSidebarDraft.value = true
        draftParking = preserveNotificationDraft().finally(() => {
          parkingSidebarDraft.value = false
          draftParking = undefined
        })
      }
      if (!await draftParking || request !== sidebarAction || version !== navigationVersion.value || blocked()) {
        if (target) consumeNotificationFocus(target)
        return
      }
    }
    await action(request)
  } catch (error) {
    if (target) consumeNotificationFocus(target)
    if (request === sidebarAction) uploadFeedback.value = error instanceof Error ? error.message : t('chatUi.conversationLoadFailed')
  }
}

function startSidebarConversation () {
  void runSidebarAction(() => {
    conversationSidebarRef.value?.showView('all')
    newConversation()
  })
}

function openSidebarNotification (target: SidebarNotification['target']) {
  if (target.type === 'groupAction') {
    if (target.groupId) conversationSidebarRef.value?.showView('groups')
    onGroupAction(target.action, target.groupId, target.itemId)
    return
  }
  const sections = { conversation: 'conversations', agent: 'agents', group: 'groups', goal: 'goals' } as const
  openSidebarRow(sections[target.type], target.id, {
    fromNotification: true, revealMembers: target.type === 'group' && target.revealMembers
  })
}

function openSidebarRow (key: CapsuleFlyoutSection['key'], id: string, { fromNotification = false, revealMembers = false } = {}): void {
  const linkedChat = () => key === 'agents' ? agentSidebarItems.value.find(item => item.id === id)?.conversationId
    : key === 'groups' ? groupSidebarItems.value.find(item => item.id === id)?.conversationId
      : key === 'conversations' ? id : null
  const conversationId = linkedChat()
  const locating = sidebarNotificationFocus.value
  void runSidebarAction(async request => {
    // Pin the clicked branch across a delayed draft save or catalog refresh.
    if (conversationId && conversationId !== linkedChat()) {
      if (sharedChatPanelState.conversations.value.some(row => row.id === conversationId)) {
        if (fromNotification) conversationSidebarRef.value?.showView('all')
        await loadConversation(conversationId)
      } else if (locating) consumeNotificationFocus(locating)
      return
    }
    if (fromNotification) {
      conversationSidebarRef.value?.showView(key === 'goals' ? 'longTermGoals' : key === 'conversations' ? 'all' : key)
    }
    if (!locating && conversationId && conversationId === currentConversationId.value &&
        (sharedChatPanelState.conversationResults.get(conversationId)?.unread ||
          sharedChatPanelState.streamingConversationIds.has(conversationId) ||
          conversationSidebarItems.value.some(row => row.id === conversationId && row.unreadCount))) {
      messageListRef.value?.scrollToBottom?.()
    }
    if (key === 'agents') await openAgentWorkspaceConversation(id)
    else if (key === 'groups') {
      await openGroupWorkspaceConversation(id)
      if (request !== sidebarAction || !revealMembers || selectedGroupId.value !== id) return
      const version = navigationVersion.value
      if (workspaceVisible.value) await closeWorkspace()
      if (request === sidebarAction && version === navigationVersion.value && selectedGroupId.value === id) {
        revealingGroupMembers.value = id
      }
    } else if (key === 'goals') {
      const goal = longTermGoalSidebarItems.value.find(item => item.id === id)
      if (goal?.isActive && locating) return
      const reportId = unreadBotReport(id)
      if (reportId && !goal?.needsUserInput && !sharedChatPanelState.conversationResults.get('bot:' + id)?.unread) {
        desktopChatOpenRequest.value = { kind: 'bot', id, reportId }
      } else if (goal?.isActive && (goal.unreadCount || goal.needsUserInput || goal.isRunning || goal.isStreaming)) {
        botPanelRef.value?.showLatest()
      } else await openLongTermGoal(id)
    } else await loadConversation(id)
  })
}

// ── Sidebar grouping (time / project / folders) ────────────────────────────
// The ConversationSidebar owns group rendering + collapse state; the shell
// mirrors the mode for the collapsed-capsule flyout and project联动 events.
const conversationLayout = useConversationSidebarLayout(
  regularConversations, conversationsLoaded, computed(() => t('launchpad.newFolder'))
)
const headerConversation = computed(() => conversationSidebarItems.value.find(item => item.isActive))
const canOpenProject = computed(() => Boolean(headerConversation.value && workspaceAvailable.value &&
  window.electronAPI?.openProjectDirectory && (workspaceStore.folderRootPath.value || currentCodeProject())))

const sidebarGroupingMode = ref<ConversationGroupingMode>(loadConversationGroupingMode())
const projectIndex = ref<SidebarProjectInfo[]>([])
const addingProjectFolder = ref(false)
const {
  projectGroupNames, setProjectGroupName, restoreProjectGroup, rememberProjectGroups,
  workspaceFolders, additionalRootsFor, setWorkspaceFolders, groupForPath
} = useConversationProjectGroupNames(projectIndex)
const workspaceProjectLabels = computed(() => new Map(projectIndex.value.map(({ id, name }) =>
  [id, projectGroupNames.value[`proj:${id}`] || name] as const
)))
const codeProjectName = computed(() => {
  if (workspaceStore.folderRootName.value) return workspaceStore.folderRootName.value
  const projectId = currentCodeProject()
  return projectId ? workspaceProjectLabels.value.get(projectId) : undefined
})
const editingWorkspace = ref<{ groupId: string; name: string; rootPath: string } | null>(null)

// Keep the catalog alive even while the sidebar is collapsed, filtered or in
// time mode. No history file or placeholder conversation is needed.
watch(regularConversations, rememberProjectGroups, { immediate: true })
watch(
  () => {
    const root = workspaceStore.folderRootPath.value
    return root && !isGroupConversation.value ? additionalRootsFor(root) : []
  },
  setWorkspaceAdditionalRoots,
  { immediate: true, flush: 'sync' }
)

function editWorkspace (groupId: string, name: string, rootPath: string): void {
  editingWorkspace.value = { groupId, name, rootPath }
}

function editActiveWorkspace (): void {
  const folder = buildCurrentFolderWorkspaceState()
  if (!folder || isGroupConversation.value) return
  const groupId = groupForPath(folder.rootPath)
  editWorkspace(groupId, projectGroupNames.value[groupId] || folder.rootName, folder.rootPath)
}

function saveWorkspace (name: string, additionalRoots: string[]): void {
  const workspace = editingWorkspace.value
  if (!workspace) return
  setProjectGroupName(groupForPath(workspace.rootPath), name)
  setWorkspaceFolders(workspace.rootPath, additionalRoots)
  editingWorkspace.value = null
}

function addPickedFolders (rootPath: string, roots?: string[]): void {
  if (!roots || roots.length < 2) return
  setWorkspaceFolders(rootPath, [...additionalRootsFor(rootPath), ...roots])
}

async function handleAssignConversationProject (conversationId: string, projectId: string | null): Promise<void> {
  const assigned = await assignConversationProject(conversationId, projectId)
  if (assigned && projectId) restoreProjectGroup(`proj:${projectId}`)
}

async function loadProjectIndex (): Promise<void> {
  const api = window.electronAPI
  if (!api) return
  const [projects, custom] = await Promise.allSettled([
    api.listProjects?.() ?? [],
    api.listCustomProjects?.() ?? []
  ])
  const index = new Map<string, SidebarProjectInfo>()
  if (projects.status === 'fulfilled') {
    for (const project of projects.value) {
      const id = typeof project.id === 'string' ? project.id : ''
      if (!id || project.kind === 'web') continue
      const name = typeof project.name === 'string' && project.name.trim() ? project.name : id
      index.set(id, { id, name })
    }
  }
  if (custom.status === 'fulfilled') {
    for (const entry of custom.value) {
      if (!entry?.id || !entry.rootPath) continue
      index.set(entry.id, { id: entry.id, name: entry.name || entry.rootPath, rootPath: entry.rootPath })
    }
  }
  // Folder registration can finish while the initial project list is still loading.
  projectIndex.value.forEach(project => index.set(project.id, project))
  projectIndex.value = [...index.values()]
}

async function handleNewConversationInProject (projectId: string, rootPath: string | null): Promise<void> {
  const name = (rootPath && projectGroupNames.value[`proj:${projectId}`])
    || projectIndex.value.find(project => project.id === projectId)?.name
  conversationSidebarRef.value?.revealGroup(`proj:${projectId}`)
  await startProjectConversation(projectId, name, { rootPath })
}

async function handleNewConversationInWorkspace (rootPath: string, name: string): Promise<void> {
  conversationSidebarRef.value?.revealGroup(`ws:${rootPath}`)
  await startProjectConversation(null, name, { rootPath })
}

async function handleAddProjectFolder (): Promise<void> {
  const api = window.electronAPI
  if (addingProjectFolder.value || !api?.pickFolderWorkspace || !api.addCustomProject) return
  addingProjectFolder.value = true
  try {
    const picked = await api.pickFolderWorkspace({ multiple: true })
    if (picked.canceled || !picked.rootPath) return
    const project = await api.addCustomProject(picked.rootPath, picked.rootName)
    if (!project) {
      uploadFeedback.value = t('chatUi.addProjectFolderFailed')
      return
    }
    const { id, name, rootPath } = project
    const previousName = projectGroupNames.value[groupForPath(rootPath)]
    projectIndex.value = [...projectIndex.value.filter(project => project.id !== id), { id, name, rootPath }]
    if (previousName && !projectGroupNames.value[`proj:${id}`]) setProjectGroupName(`proj:${id}`, previousName)
    restoreProjectGroup(`proj:${id}`)
    restoreProjectGroup(`ws:${rootPath}`)
    addPickedFolders(rootPath, picked.rootPaths)
    await handleNewConversationInProject(id, rootPath)
  } catch {
    uploadFeedback.value = t('chatUi.addProjectFolderFailed')
  } finally {
    addingProjectFolder.value = false
  }
}

function handleOpenProject (projectId: string): void {
  // The sidebar's project shortcut is also available outside regular chat.
  if (!workspaceAvailable.value || isGroupConversation.value) newConversation()
  const name = projectIndex.value.find(project => project.id === projectId)?.name
  void openWorkspaceTab('project', { projectId, ...(name ? { name } : {}) })
}

async function handleOpenProjectCode (group: Extract<ConversationSidebarEntry, { kind: 'group' }>): Promise<void> {
  const rootPath = group.workspaceRoot || group.project?.rootPath
  if (!group.project && !rootPath) return
  // Stay in the current chat if it belongs to this group. Otherwise follow
  // the sidebar's pin and activity order, including its timestamp fallbacks.
  const item = group.items.find(item => item.id === currentConversationId.value) ?? group.items[0]
  const navigation = item
    ? loadConversation(item.id)
    : startProjectConversation(group.project?.id ?? null, group.label, { rootPath })
  const version = navigationVersion.value
  await navigation
  if (version !== navigationVersion.value || !workspaceAvailable.value || isGroupConversation.value) return
  conversationSidebarRef.value?.revealGroup(group.groupId)
  if (rootPath) {
    await openWorkspaceTab('folder', rootPath === workspaceStore.folderRootPath.value
      ? undefined : { rootPath, rootName: group.label })
  } else {
    await openWorkspaceTab('folder', { projectId: group.project?.id })
  }
}

// ── Folder-mode housekeeping: attach creation + AI organize ────────────────
const conversationSidebarRef = ref<InstanceType<typeof ConversationSidebar> | null>(null)
const compactSources = computed(() => ({
  agentItems: agentSidebarItems.value, groupItems: groupSidebarItems.value,
  longTermGoalItems: longTermGoalSidebarItems.value, conversationItems: conversationSidebarItems.value
}))
function openCompactFilter (value: ActivityFilter | null) {
  conversationSidebarCollapsed.value = false
  void nextTick(() => conversationSidebarRef.value?.applyActivity(value))
}
function openCompactSearch (query: string) {
  conversationSidebarCollapsed.value = false
  void nextTick(() => conversationSidebarRef.value?.applyInlineSearch(query))
}

async function handleNewConversationInFolder (folderId: string): Promise<void> {
  await startBlankConversation(conversationId => {
    conversationSidebarRef.value?.addNewConversationToFolder(conversationId, folderId)
  })
}

interface OrganizeGroup {
  name: string
  isNew: boolean
  conversations: Array<{ id: string; title: string }>
}

const organizeState = reactive<{
  open: boolean
  loading: boolean
  stage: string
  progress: number | null
  error: string
  groups: OrganizeGroup[]
}>({ open: false, loading: false, stage: '', progress: null, error: '', groups: [] })

function handleOrganizeConversations (): void {
  const sidebar = conversationSidebarRef.value
  if (!sidebar || organizeState.loading) return
  const unfiled = sidebar.getUnfiledConversations()
  organizeState.groups = []
  organizeState.error = ''
  organizeState.stage = ''
  organizeState.progress = null
  organizeState.open = true
  if (unfiled.length === 0) return
  void runOrganizeConversations(unfiled)
}

const ORGANIZE_BATCH_SIZE = 300

async function runOrganizeConversations (unfiled: SidebarConversationItem[]): Promise<void> {
  const api = window.electronAPI
  if (!api?.chat) {
    organizeState.error = t('chatUi.organizeFailed')
    return
  }
  organizeState.loading = true
  const folders = conversationSidebarRef.value?.getFolderNames() ?? []
  const existingNames = new Set(folders.map(folder => folder.name.trim().toLowerCase()))
  const items = unfiled.map(item => ({ id: item.id, title: item.title, preview: item.subtitle }))
  const batches: typeof items[] = []
  for (let start = 0; start < items.length; start += ORGANIZE_BATCH_SIZE) {
    batches.push(items.slice(start, start + ORGANIZE_BATCH_SIZE))
  }
  // Every id lands in exactly one group across the whole run; later batches
  // reuse names already coined so the proposal doesn't fragment.
  const seen = new Set<string>()
  const accumulated: Array<{ name: string; ids: string[] }> = []
  let failure: Error | null = null

  for (let index = 0; index < batches.length; index++) {
    if (batches.length > 1) {
      organizeState.stage = t('chatUi.organizeStageBatch', { index: index + 1, total: batches.length })
      organizeState.progress = index / batches.length
    }
    try {
      const batchItems = batches[index]
      const titleOf = new Map(batchItems.map(item => [item.id, item.title]))
      const knownNames = [...folders.map(folder => folder.name), ...accumulated.map(group => group.name)]
      const system = [
        '你是对话整理助手。把每个会话分配到最合适的一个文件夹。',
        '优先使用「现有文件夹」；只有确实不合适时才新建文件夹，新文件夹不超过 5 个，名称简洁（2-8 个字）。',
        '「会话」列表中的每一个 id 都必须且只能出现在一个文件夹里。',
        '只输出 JSON，不要输出任何解释或代码块标记。格式：',
        '{"folders":[{"name":"文件夹名","ids":["会话id"]}]}'
      ].join('\n')
      const result = await api.chat([
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify({ folders: knownNames, conversations: batchItems }) }
      ])
      const text = typeof result?.content === 'string'
        ? result.content
        : Array.isArray(result?.content)
          ? result.content.filter(part => part.type === 'text').map(part => part.text || '').join('')
          : ''
      for (const group of parseOrganizeResponse(text, titleOf)) {
        const fresh = group.ids.filter(id => !seen.has(id))
        if (fresh.length === 0) continue
        fresh.forEach(id => seen.add(id))
        const merged = accumulated.find(entry => entry.name === group.name)
        if (merged) merged.ids.push(...fresh)
        else accumulated.push({ name: group.name, ids: fresh })
      }
    } catch (error) {
      // Keep the completed batches; the user can apply them or retry.
      failure = error instanceof Error ? error : new Error(String(error))
      break
    }
  }

  organizeState.loading = false
  organizeState.progress = null
  if (accumulated.length === 0 && failure) {
    organizeState.error = failure.message || t('chatUi.organizeFailed')
    return
  }
  if (failure) organizeState.error = t('chatUi.organizePartialError')
  if (accumulated.length === 0) return
  organizeState.groups = accumulated.map(group => ({
    name: group.name,
    isNew: !existingNames.has(group.name.trim().toLowerCase()),
    conversations: group.ids.map(id => ({ id, title: items.find(item => item.id === id)?.title || id }))
  }))
}

/** Tolerant parse: fenced JSON, {folders:[{name,ids}]} or a name→ids map. */
function parseOrganizeResponse (text: string, titleOf: Map<string, string>): Array<{ name: string; ids: string[] }> {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error(t('chatUi.organizeFailed'))
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown
  const rawGroups: Array<{ name?: unknown; ids?: unknown }> = []
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).folders)) {
    for (const entry of (parsed as Record<string, unknown>).folders as Array<unknown>) {
      if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).name === 'string') {
        rawGroups.push(entry as Record<string, unknown>)
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    for (const [name, ids] of Object.entries(parsed as Record<string, unknown>)) {
      rawGroups.push({ name, ids })
    }
  }

  const seen = new Set<string>()
  const groups: Array<{ name: string; ids: string[] }> = []
  for (const group of rawGroups) {
    const name = typeof group.name === 'string' ? group.name.trim() : ''
    if (!name || !Array.isArray(group.ids)) continue
    const ids = group.ids
      .filter((id): id is string => typeof id === 'string' && titleOf.has(id))
      .filter(id => !seen.has(id))
    if (ids.length === 0) continue
    ids.forEach(id => seen.add(id))
    groups.push({ name, ids })
  }
  if (groups.length === 0) throw new Error(t('chatUi.organizeFailed'))
  return groups
}

function applyOrganizeGroups (groups: Array<{ name: string; conversations: Array<{ id: string }> }>): void {
  const sidebar = conversationSidebarRef.value
  if (sidebar) {
    for (const group of groups) {
      const folderId = sidebar.ensureFolder(group.name)
      if (!folderId) continue
      for (const conversation of group.conversations) {
        sidebar.addConversationToFolder(conversation.id, folderId)
      }
    }
  }
  organizeState.open = false
  organizeState.groups = []
}

function toggleConversationSidebar (): void {
  conversationSidebarCollapsed.value = !conversationSidebarCollapsed.value
}

// ⌘\ / Ctrl+\ toggles the conversation list, matching the hint on the
// capsule tooltip (design P3).
function onSidebarShortcut (event: KeyboardEvent): void {
  if (inCompanion.value || props.visible === false || event.defaultPrevented || event.isComposing || event.repeat) return
  if ((event.metaKey || event.ctrlKey) && event.key === '\\') {
    event.preventDefault()
    toggleConversationSidebar()
  }
}

// ── Daily suggestions (chat empty state) ─────────────────────────────────
// Cards resolve to a prompt plus a "scene": composer toggles that get applied
// before the text is filled or sent, so one click lands in a working setup.
const suggestionProjectNames = ref<Record<string, string>>({})
const suggestionRefreshing = ref(false)
const inCompanion = computed(() => isCompanionThread(currentConversationId.value))
const work = useCompanionWork(() => inCompanion.value && props.visible !== false)
const pendingWork = computed(() => work.current.value.filter(row => workPriority(row.phase) < 2).length)
const briefDecisions = ref(0)
watch(currentConversationId, () => { briefDecisions.value = 0 })
const briefModel = computed(() => ({
  providerId: activeProviderId.value || undefined,
  model: selectedModel.value || undefined,
  reasoningStrength: reasoningStrength.value,
  temperature: conversationTemperature.value ?? undefined
}))
const suggestions = computed(() => companionSuggestions(
  work.current.value[0]?.phase, !!inputText.value.trim(), uiLocale.value, dailySuggestionSnapshot.value
))
const activityOpen = ref(false)
const openingSource = ref(false)
watch(inCompanion, active => { if (!active) activityOpen.value = false })

async function draftRetry (request: CompanionThreadRequest) {
  if (openingSource.value || !request.sourceId) return
  openingSource.value = true
  try {
    const ready = await openCompanionThread({ ...request, stillOpen: () => props.visible !== false })
    if (!ready && inCompanion.value && !uploadFeedback.value) uploadFeedback.value = t('chatUi.conversationLoadFailed')
  } finally {
    openingSource.value = false
  }
}

const emptyCompanionThread = computed(() => messages.value.length === 0 && inCompanion.value)
const showEmptyStateSuggestions = computed(() => messages.value.length === 0 && !isGroupConversation.value && !emptyCompanionThread.value)

async function loadSuggestionProjectNames (): Promise<void> {
  if (!window.electronAPI?.listProjects) return
  try {
    const projects = await window.electronAPI.listProjects()
    const names: Record<string, string> = {}
    for (const project of projects) {
      const id = typeof project.id === 'string' ? project.id : ''
      if (!id) continue
      names[id] = typeof project.name === 'string' && project.name.trim() ? project.name : id
    }
    suggestionProjectNames.value = names
  } catch {
    /* names fall back to ids */
  }
}

function mentionMessageAuthor(message: ChatMessage): void {
  const online = message.online
  if (!online) return
  const hint = groupMentionHints.value.find(hint => message.speakerKind === 'agent'
    ? hint.agentId === online.senderMemberId && Boolean(hint.agentId)
    : hint.kind === 'human' && hint.aliases?.includes(online.senderPeerId))
  chatInputRef.value?.insertMention?.(hint?.token || `@${message.speakerName || ''}`)
}

function focusComposer (): void {
  const textarea = chatInputRef.value?.$el?.querySelector<HTMLTextAreaElement>('textarea')
  textarea?.focus({ preventScroll: true })
}

const showFollowups = computed(() => {
  const id = currentConversationId.value
  if (!id || !conversationReady.value || !messages.value.length || isLoading.value || editingMessageId.value ||
      isGroupConversation.value || selectedChannelBindingId.value || isSideChatId(id) || isBotWorkspaceId(id)) return false
  const outcome = sharedChatPanelState.conversationResults.get(id)?.outcome
  return !outcome || outcome === 'completed'
})

function addFollowupDraft (text: string) {
  if (!text.trim()) return
  inputText.value = inputText.value ? inputText.value + '\n' + text : text
  void nextTick(focusComposer)
}

// Navigate through the normal conversation path. This parks the previous
// workspace, draft and attachments and restores the companion's own context.
async function openCompanionThread (request: CompanionThreadRequest): Promise<boolean> {
  let handled = false
  await runSidebarAction(async ticket => {
    const api = window.electronAPI
    const version = navigationVersion.value
    if (!api || !conversationsLoaded.value || request.stillOpen?.() === false) return
    const current = () => ticket === sidebarAction && version === navigationVersion.value && request.stillOpen?.() !== false
    const chats = sharedChatPanelState.conversations.value
    const matches = (row: ConversationSummary) => request.sourceId
      ? row.id === request.sourceId
      : isCompanionThread(row.id) && !row.groupId && !row.channelBindingId
    // The initial catalog can finish loading even after an IPC failure.
    // Confirm absence before creating a new private history.
    let id = chats.find(matches)?.id
    if (!id) {
      id = (await api.listConversations()).find(matches)?.id
      if (!current() || (!id && request.sourceId)) return
    }
    if (!id) {
      const now = new Date().toISOString()
      id = COMPANION_PREFIX + generateId()
      const saved = await api.saveConversation({
        id, title: uiLocale.value === 'zh-CN' ? '我的管家' : 'My companion',
        createdAt: now, updatedAt: now, messages: [], manualTitle: true
      })
      if (!saved?.success) return
      await loadConversations()
    }
    if (!current() || isUploadingFiles.value) return
    await loadConversation(id)
    await nextTick()
    if (ticket !== sidebarAction || request.stillOpen?.() === false || currentConversationId.value !== id || !conversationReady.value ||
        isGroupConversation.value || selectedChannelBindingId.value || editingMessageId.value) return
    // A handoff retry always waits for an explicit send in the source chat.
    if (request.text.trim()) addFollowupDraft(request.text.trim())
    handled = true
  })
  return handled
}
// Remember the destination after draft parking has assigned any new ID.
// The same transition also covers an incoming desktop notification.
let previousChat: string | null = null
let previousGoal: string | null = null
watch([currentConversationId, sharedChatPanelState.selectedLongTermGoalId], ([id], [priorId, priorGoal]) => {
  if (isCompanionThread(id) && !isCompanionThread(priorId)) {
    previousChat = priorId
    previousGoal = priorGoal
  }
})

async function restoreOrdinaryChat () {
  if (!inCompanion.value) return true
  await runSidebarAction(async () => {
    if (previousGoal && longTermGoalSidebarItems.value.some(row => row.id === previousGoal)) {
      await openLongTermGoal(previousGoal)
    } else if (previousChat && sharedChatPanelState.conversations.value.some(row => row.id === previousChat)) {
      await loadConversation(previousChat)
    } else {
      newConversation()
    }
  })
  return !inCompanion.value
}
defineExpose({ openCompanionThread, restoreOrdinaryChat, focusComposer, companionState: work.state })

async function applySuggestionScene (suggestion: WorkSuggestion): Promise<void> {
  const scene = suggestion.scene
  if (!scene) return
  if (scene.computerUse && !computerUseEnabled.value) await toggleComputerUse()
  if ((scene.authMode === 'strict' || scene.authMode === 'auto') && currentAuthMode.value !== scene.authMode) await handleAuthModeChange(scene.authMode)
  if (scene.skillIds?.length) {
    const available = new Set(availableSkills.value.map(skill => skill.id))
    for (const skillId of scene.skillIds) {
      if (available.has(skillId) && !activeSkillIds.value.has(skillId)) toggleSkill(skillId)
    }
  }
}

async function pickSuggestion (suggestion: WorkSuggestion, payload: { prompt: string; projectName?: string }): Promise<void> {
  if (isLoading.value) return
  recordDailySuggestionPick(suggestion)
  await applySuggestionScene(suggestion)
  // Project targeting rides on the same [[project:...]] tag the composer already
  // understands, so the chip shows up and message-sender binds the conversation.
  const projectId = suggestion.scene?.targetProjectId
  const projectTag = projectId ? `[[project:${projectId}|${payload.projectName || projectId}]] ` : ''
  inputText.value = `${projectTag}${payload.prompt}`
  if (suggestion.scene?.computerUse && !computerUseEnabled.value) return
  if (suggestion.sendMode === 'send') {
    await sendMessage()
    return
  }
  await nextTick()
  focusComposer()
}

function refreshDailySuggestions (): void {
  if (suggestionRefreshing.value || !window.electronAPI?.generateDailySuggestionsNow) return
  suggestionRefreshing.value = true
  window.electronAPI.generateDailySuggestionsNow()
    .then(snapshot => { dailySuggestionSnapshot.value = snapshot })
    .catch(() => { void loadDailySuggestions(true) })
    .finally(() => { suggestionRefreshing.value = false })
}

/** No provider configured at all: the empty state leads with a setup card. */
const providersMissing = computed(() => conversationsLoaded.value && providersConfig.value.providers.length === 0)

function openProviderSetup (mode: 'recommended' | 'browse'): void {
  emit('openSettings', 'providers', mode === 'recommended' ? { useProviderTemplate: getRecommendedProviderTemplate().id } : undefined)
}

watch([showEmptyStateSuggestions, inCompanion], ([empty, companion]) => {
  if (!empty && !companion) return
  ensureDailySuggestionSubscription()
  void loadDailySuggestions()
  if (empty) void loadSuggestionProjectNames()
}, { immediate: true })

function deleteLongTermGoalById (goalId: string): void {
  const row = longTermGoalSidebarItems.value.find(item => item.id === goalId)
  if (row?.status === 'draft') {
    if (window.confirm(t('chatUi.discardBotDraftConfirm', { title: row.title }))) void deleteLongTermGoal(goalId)
    return
  }
  const goal = currentLongTermGoal.value?.id === goalId
    ? currentLongTermGoal.value
    : longTermGoalSnapshot.value?.goals.find(item => item.id === goalId) || null
  const title = goal?.title || row?.title || goalId
  const ok = window.confirm(t('chatUi.deleteLongTermGoalConfirm', { title }))
  if (!ok) return
  void deleteLongTermGoal(goal || goalId)
}

const chatWindowSidebarWidth = computed(() => shellWidth.value + (inCompanion.value ? 0 : conversationSidebarWidth.value))
const minimumWindowWidth = computed(() => workspaceVisible.value
  ? Math.max(DEFAULT_APP_WINDOW_MIN_WIDTH, chatWindowSidebarWidth.value + MIN_CHAT_MAIN_WIDTH + (workspaceDefinition.value?.minWidth ?? MIN_WORKSPACE_WIDTH))
  : DEFAULT_APP_WINDOW_MIN_WIDTH)

async function setWindowMinimumWidth (width: number): Promise<void> {
  if (!window.electronAPI?.setMinimumWindowWidth) return

  try {
    await window.electronAPI.setMinimumWindowWidth(width)
  } catch {
    // Ignore minimum-width sync failures and keep the current layout responsive.
  }
}

async function getCurrentWindowWidth (): Promise<number | null> {
  if (!window.electronAPI?.getWindowBounds) return null

  try {
    return (await window.electronAPI.getWindowBounds())?.width ?? null
  } catch {
    return null
  }
}

async function ensureWindowFitsWorkspace (options?: { animate?: boolean }): Promise<void> {
  if (!window.electronAPI?.ensureWindowWidth) return

  const splitWidth = Math.max(
    DEFAULT_WORKSPACE_CHAT_WIDTH + DEFAULT_WORKSPACE_WIDTH,
    MIN_CHAT_MAIN_WIDTH + workspaceLayout.value.preferred
  )
  try {
    await window.electronAPI.ensureWindowWidth(
      chatWindowSidebarWidth.value + splitWidth,
      options?.animate
        ? { animate: true, durationMs: WORKSPACE_OPEN_ANIMATION_DURATION_MS }
        : undefined
    )
  } catch {
    // Ignore resize failures and keep the workspace available inside the current window.
  }
}

function resolveWorkspaceCloseTargetWidth (currentWidth: number | null): number {
  const storedWidth = chatWindowWidthBeforeWorkspace.value
  if (typeof storedWidth === 'number' && Number.isFinite(storedWidth)) {
    return Math.max(DEFAULT_APP_WINDOW_MIN_WIDTH, Math.round(storedWidth))
  }

  if (typeof currentWidth === 'number' && Number.isFinite(currentWidth)) {
    return Math.max(DEFAULT_APP_WINDOW_MIN_WIDTH, Math.round(currentWidth - workspaceLayout.value.width))
  }

  return DEFAULT_APP_WINDOW_MIN_WIDTH
}

async function animateWindowWidthRecovery (targetWidth: number): Promise<void> {
  if (!window.electronAPI?.ensureWindowWidth) return

  try {
    await window.electronAPI.ensureWindowWidth(targetWidth, {
      animate: true,
      allowShrink: true,
      durationMs: WORKSPACE_OPEN_ANIMATION_DURATION_MS
    })
  } catch {
    // Ignore shrink failures and keep the workspace closed.
  }
}

// A window resize or file picker can finish after navigation, including a
// round trip back to the original id. Release the new view immediately.
watch(navigationVersion, () => {
  workspaceAppPicker.value = null
  isOpeningWorkspace.value = false
  isClosingWorkspace.value = false
  chatWindowWidthBeforeWorkspace.value = null
}, { flush: 'sync' })

async function openWorkspace (): Promise<void> {
  if (!workspaceAvailable.value || workspaceVisible.value || isOpeningWorkspace.value || isClosingWorkspace.value) return

  const version = navigationVersion.value
  isOpeningWorkspace.value = true
  try {
    const width = await getCurrentWindowWidth()
    if (version !== navigationVersion.value) return
    chatWindowWidthBeforeWorkspace.value = width
    await ensureWindowFitsWorkspace({ animate: true })
    if (version !== navigationVersion.value || !workspaceAvailable.value) return
    workspaceStore.visible.value = true
    await nextTick()
  } finally {
    if (version === navigationVersion.value) isOpeningWorkspace.value = false
  }
}

async function closeWorkspace (): Promise<void> {
  if (!workspaceVisible.value || isClosingWorkspace.value) return

  const version = navigationVersion.value
  isClosingWorkspace.value = true
  try {
    workspaceStore.visible.value = false
    const currentWindowWidth = await getCurrentWindowWidth()
    if (version !== navigationVersion.value) return
    const targetWindowWidth = resolveWorkspaceCloseTargetWidth(currentWindowWidth)
    await setWindowMinimumWidth(DEFAULT_APP_WINDOW_MIN_WIDTH)
    if (version === navigationVersion.value) await animateWindowWidthRecovery(targetWindowWidth)
  } finally {
    if (version === navigationVersion.value) {
      chatWindowWidthBeforeWorkspace.value = null
      isClosingWorkspace.value = false
    }
  }
}

async function toggleWorkspace (): Promise<void> {
  if (isOpeningWorkspace.value || isClosingWorkspace.value) return

  if (viewedPage.value || previewTab.value) {
    closePanel()
    return
  }
  if (workspaceVisible.value) {
    await closeWorkspace()
    return
  }

  await openWorkspace()
}

function getFileNameFromPath (filePath: string): string {
  const segments = filePath.split(/[\\/]/).filter(Boolean)
  return segments[segments.length - 1] || filePath
}

/** Only the first tab sets the default. Additional tabs share the user's split. */
async function revealWorkspaceTab (result: ReturnType<typeof ensureWorkspaceTab>): Promise<void> {
  if (!result) return
  hidePages()
  if (result.created && workspaceStore.tabs.value.length === 1 && !workspaceVisible.value) {
    const definition = getWorkspaceTabDefinition(result.tab.kind)
    const defaultWidth = definition?.defaultWidth
    if (typeof defaultWidth === 'number') {
      workspaceStore.width.value = Math.round(defaultWidth)
    }
  }
  await openWorkspace()
}

/**
 * Opens (or activates) a workspace tab of the given kind and reveals the
 * panel. Payload carries kind-specific state: `{ rootPath }` for folder,
 * `{ filePath }` for a single document tab, `{ url }` for a browser tab.
 * Entry point for both the add-tab menu and AI `open_workspace_tab` calls;
 * a payload-less document open routes through the file picker.
 */
function openCodingDiff (): void {
  const conversationId = currentConversationId.value
  if (!conversationId) return
  void openCodingWorkspaceTab(conversationId)
}

async function openCodingWorkspaceTab (conversationId: string): Promise<void> {
  if (!workspaceAvailable.value || !conversationId || conversationId !== currentConversationId.value) return

  const existingTab = findWorkspaceTabs('coding-diff', { conversationId })[0]
  const emptyTab = existingTab
    ? null
    : workspaceStore.tabs.value.find(tab => {
        if (tab.kind !== 'coding-diff') return false
        const tabConversationId = tab.state?.conversationId
        return typeof tabConversationId !== 'string' || !tabConversationId.trim()
      }) || null
  const tabToActivate = existingTab || emptyTab

  if (tabToActivate) {
    if (emptyTab) {
      tabToActivate.state = { ...(tabToActivate.state || {}), conversationId }
    }
    activateWorkspaceTab(tabToActivate.id)
    if (emptyTab) updateWorkspaceTabState()
    await openWorkspace()
  } else {
    await revealWorkspaceTab(ensureWorkspaceTab('coding-diff', { conversationId }))
  }
}

function ensureCodingDiffTab (conversationId: string): void {
  if (!conversationId || findWorkspaceTabs('coding-diff', { conversationId }).length > 0) return
  const emptyTab = workspaceStore.tabs.value.find(tab => (
    tab.kind === 'coding-diff' && !tab.state?.conversationId
  ))
  if (emptyTab) {
    emptyTab.state = { ...(emptyTab.state || {}), conversationId }
    updateWorkspaceTabState()
    return
  }
  workspaceStore.tabs.value = [
    ...workspaceStore.tabs.value,
    {
      id: createWorkspaceTabId('coding-diff'),
      kind: 'coding-diff',
      state: { conversationId }
    }
  ]
}

function chooseLightApp (context?: LightAppFileContext) {
  if (!pageInteractive.value || !workspaceAvailable.value) return
  workspaceAppPicker.value = context ? { surface: 'files', context } : { surface: 'workspace', initialFilter: 'light' }
}
provide(lightAppPickerKey, chooseLightApp)

async function selectLightApp (app: LightAppSummary) {
  const picker = workspaceAppPicker.value
  if (!picker || picker.surface === 'coding' || !pageInteractive.value || !workspaceAvailable.value || !supportsLightAppSurface(app, picker.surface)) return
  workspaceAppPicker.value = null
  const result = ensureWorkspaceTab('lightapp', { appId: app.id, context: picker.context })
  if (result) {
    result.tab.title = app.name
    result.tab.appIcon = lightAppIcon(app)
  }
  await revealWorkspaceTab(result)
}

function handleWorkspaceAddTab (kind: string, payload?: Record<string, unknown>): void {
  if (kind === 'lightapp') return chooseLightApp()
  if (kind === 'coding-diff') {
    void openWorkspaceTab(kind, { conversationId: currentConversationId.value })
    return
  }

  void openWorkspaceTab(kind, payload)
}

// An agent can explicitly open a file in a sibling project. Keep that
// preview attached to the original workspace on the following turn.
function folderPreviewPayload (
  payload: Record<string, unknown>,
  primary: unknown,
  name: unknown
): Record<string, unknown> {
  if (typeof primary !== 'string' || typeof payload.rootPath !== 'string' ||
      !additionalRootsFor(primary).includes(payload.rootPath)) return payload
  return { ...payload, rootPath: primary, rootName: name, activeRootPath: payload.rootPath }
}

function currentCodeProject (): string | null {
  if (isGroupConversation.value) return null
  const owner = getConversationProject(currentConversationId.value) || targetProjectId.value
  if (owner) return owner
  const tab = getActiveWorkspaceTab()
  return tab?.kind === 'project' && typeof tab.state?.projectId === 'string' ? tab.state.projectId : null
}

// Root lookup is lazy so listing projects does not bind a directory to chat.
// A null result allows the normal folder picker. Undefined cancels a stale request.
async function resolveCodeProject (projectId: string): Promise<ConversationFolderWorkspaceState | null | undefined> {
  const version = navigationVersion.value
  const owner = currentCodeProject()
  const previousRoot = workspaceStore.folderRootPath.value
  const project = projectIndex.value.find(project => project.id === projectId)
  const root = project?.rootPath
    ? { rootPath: project.rootPath, rootName: project.name }
    : await window.electronAPI?.getProjectWorkspaceRoot?.(projectId).catch(() => null)
  if (version !== navigationVersion.value || currentCodeProject() !== owner ||
      previousRoot !== workspaceStore.folderRootPath.value || !workspaceAvailable.value) return
  return root || null
}

async function openWorkspaceTab (kind: string, payload?: Record<string, unknown>): Promise<void> {
  // Side chat sends the complete main transcript on each turn.
  if (!workspaceAvailable.value || (kind === 'side-chat' && inCompanion.value)) return
  const version = navigationVersion.value
  if (kind === 'coding-diff') {
    const payloadConversationId = typeof payload?.conversationId === 'string'
      ? payload.conversationId.trim()
      : ''
    const conversationId = payloadConversationId || currentConversationId.value
    if (!conversationId) return
    await openCodingWorkspaceTab(conversationId)
    return
  }

  if (kind === 'folder') {
    const explicitProject = typeof payload?.projectId === 'string' ? payload.projectId.trim() : ''
    const projectId = explicitProject || (!workspaceStore.folderRootPath.value && currentCodeProject())
    let chooseFolder = payload?.chooseFolder === true
    if (!chooseFolder && !isGroupConversation.value && projectId && !(typeof payload?.rootPath === 'string' && payload.rootPath.trim())) {
      const root = await resolveCodeProject(projectId)
      if (root === undefined || version !== navigationVersion.value) return
      if (root && root.rootPath !== workspaceStore.folderRootPath.value) {
        payload = { ...payload, ...root }
      } else if (!root && workspaceStore.folderRootPath.value) {
        chooseFolder = true
      }
    }
    if (chooseFolder) {
      // Canceling must leave the start page or the current preview intact.
      const previousRoot = workspaceStore.folderRootPath.value
      const picked = await window.electronAPI?.pickFolderWorkspace({ multiple: !isGroupConversation.value }).catch(() => null)
      if (!picked?.rootPath || picked.canceled || version !== navigationVersion.value ||
          previousRoot !== workspaceStore.folderRootPath.value) return
      if (!isGroupConversation.value) rememberPickedFolders(picked.rootPath, picked.rootName, picked.rootPaths)
      payload = { rootPath: picked.rootPath, rootName: picked.rootName }
    }
    if (payload && !isGroupConversation.value) {
      payload = folderPreviewPayload(payload, workspaceStore.folderRootPath.value, workspaceStore.folderRootName.value)
    }
    const result = ensureWorkspaceTab('folder')
    if (payload && typeof payload.rootPath === 'string' && payload.rootPath.trim()) {
      updateFolderWorkspaceState({
        rootPath: payload.rootPath,
        rootName: typeof payload.rootName === 'string' && payload.rootName.trim() ? payload.rootName : payload.rootPath,
        activeRootPath: typeof payload.activeRootPath === 'string' ? payload.activeRootPath : undefined,
        activeFilePath: typeof payload.activeFilePath === 'string' ? payload.activeFilePath : undefined
      }, chooseFolder)
    }
    await revealWorkspaceTab(result)
    return
  }

  if (kind === 'document') {
    const payloadRecord = payload || {}
    let payloadDocumentId = typeof payloadRecord.documentId === 'string'
      ? payloadRecord.documentId.trim()
      : ''
    let documentFileName = typeof payloadRecord.fileName === 'string' && payloadRecord.fileName.trim()
      ? payloadRecord.fileName.trim()
      : (typeof payloadRecord.title === 'string' && payloadRecord.title.trim() ? payloadRecord.title.trim() : '')
    const markdown = typeof payloadRecord.markdown === 'string' ? payloadRecord.markdown : ''
    if (!payloadDocumentId && markdown.trim() && window.electronAPI?.createInMemoryDocument) {
      let created: Awaited<ReturnType<NonNullable<typeof window.electronAPI.createInMemoryDocument>>> | null = null
      try {
        created = await window.electronAPI.createInMemoryDocument({
          title: typeof payloadRecord.title === 'string' ? payloadRecord.title : undefined,
          markdown
        })
      } catch (error) {
        console.error('[workspace] failed to create in-memory document:', error)
      }
      if (!created || version !== navigationVersion.value) return
      payloadDocumentId = created.artifactId
      documentFileName = created.fileName
    }
    if (markdown.trim() && !payloadDocumentId) return
    if (payloadDocumentId) {
      const result = ensureWorkspaceTab('document', {
        documentId: payloadDocumentId,
        fileName: documentFileName || '方案.md',
        ephemeral: true
      })
      if (result) result.tab.title = documentFileName || result.tab.title
      await revealWorkspaceTab(result)
      return
    }
    const payloadFilePath = typeof payload?.filePath === 'string' ? payload.filePath.trim() : ''
    if (payloadFilePath) {
      const documentFileName = typeof payload?.fileName === 'string' && payload.fileName.trim()
        ? payload.fileName
        : getFileNameFromPath(payloadFilePath)
      const result = ensureWorkspaceTab('document', {
        filePath: payloadFilePath,
        fileName: documentFileName
      })
      // The tab strip shows the document name, not the generic kind title.
      if (result) result.tab.title = documentFileName
      await revealWorkspaceTab(result)
      return
    }
    if (!window.electronAPI?.pickDocumentFiles) return
    const { canceled, filePaths } = await window.electronAPI.pickDocumentFiles()
    if (canceled || filePaths.length === 0 || version !== navigationVersion.value) return
    let lastResult: ReturnType<typeof ensureWorkspaceTab> = null
    for (const pickedPath of filePaths) {
      const result = ensureWorkspaceTab('document', {
        filePath: pickedPath,
        fileName: getFileNameFromPath(pickedPath)
      })
      if (result) result.tab.title = getFileNameFromPath(pickedPath)
      lastResult = result
    }
    await revealWorkspaceTab(lastResult)
    return
  }

  if (kind === 'browser') {
    const url = typeof payload?.url === 'string' && payload.url.trim() ? payload.url.trim() : 'about:blank'
    await revealWorkspaceTab(ensureWorkspaceTab('browser', { url, title: '' }))
    return
  }

  if (kind === 'terminal') {
    const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : ''
    const sessionId = typeof payload?.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : ''
    const conversationId = typeof payload?.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : (currentConversationId.value || '')
    const tabPayload: Record<string, unknown> = {}
    if (cwd) tabPayload.cwd = cwd
    if (sessionId) tabPayload.sessionId = sessionId
    if (payload?.automated === true) tabPayload.automated = true
    if (conversationId) tabPayload.conversationId = conversationId
    await revealWorkspaceTab(ensureWorkspaceTab('terminal', Object.keys(tabPayload).length > 0 ? tabPayload : undefined))
    return
  }

  if (kind === 'project') {
    const projectId = typeof payload?.projectId === 'string' ? payload.projectId.trim() : ''
    if (projectId) {
      const name = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : ''
      const result = ensureWorkspaceTab('project', { projectId, ...(name ? { name } : {}) })
      if (result && name) result.tab.title = name
      if (result && typeof payload?.appIcon === 'string') result.tab.appIcon = payload.appIcon
      const activeId = currentConversationId.value
      await revealWorkspaceTab(result)
      // A directory group also owns its chats, even after the folder tab closes.
      if (activeId && activeId === currentConversationId.value && version === navigationVersion.value &&
          !isGroupConversation.value && !getConversationProject(activeId) &&
          !workspaceStore.folderRootPath.value && !headerConversation.value?.workspaceRootPath) {
        void assignConversationProject(activeId, projectId)
      }
      return
    }
    // The generic app entry covers projects and workspace-capable light apps.
    openProjectPicker()
    return
  }

  await revealWorkspaceTab(ensureWorkspaceTab(kind, payload))
}

provide(openWorkspaceFileKey, {
  hasProject: () => Boolean(currentCodeProject()),
  open: path => openChatDocument(path, { fromDiff: true }),
  follow: openChatDocument
})

const fileFeedback = ref('')
watch(navigationVersion, () => { fileFeedback.value = '' })

async function openProjectDirectory (target: ProjectOpenTarget) {
  if (!canOpenProject.value) return
  const version = navigationVersion.value
  fileFeedback.value = ''
  try {
    let root = workspaceStore.folderRootPath.value
    if (!root) {
      const projectId = currentCodeProject()
      if (!projectId) return
      const project = await resolveCodeProject(projectId)
      if (project === undefined || version !== navigationVersion.value) return
      root = project?.rootPath ?? null
    }
    if (!root) {
      fileFeedback.value = t('chatUi.sidebarWorkFolderError')
      return
    }
    await window.electronAPI?.openProjectDirectory(root, target)
  } catch (error) {
    if (version === navigationVersion.value) reportFileError(error)
  }
}

function reportFileError (error: unknown) {
  const detail = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
  if (/^(?:EACCES|EPERM)\b/i.test(detail)) fileFeedback.value = t('chatUi.documentAccessDenied')
  else if (/^(?:ENOENT|ENOTDIR)\b/i.test(detail)) fileFeedback.value = t('chatUi.fileNotFound')
  else fileFeedback.value = detail && !/^(?:Invalid local file path|File is outside the workspace)/.test(detail)
    ? detail : t('chatUi.fileInvalid')
}

// One resolution per gesture. Copy, reveal and preview must all refer to
// the same file, including when a stale link was recovered from this chat.
async function openChatDocument (path: string, options: FileLinkOptions = {}): Promise<void> {
  if (isOnlineGroupConversation.value || !path.trim()) return
  fileFeedback.value = ''
  const version = navigationVersion.value
  const projectId = currentCodeProject()
  let folder = buildCurrentFolderWorkspaceState()
  if (!folder && projectId && workspaceAvailable.value) {
    const resolved = await resolveCodeProject(projectId)
    if (resolved === undefined || version !== navigationVersion.value) return
    folder = resolved ?? undefined
  }
  const rootPath = folder?.rootPath?.trim() || ''
  const roots = workspaceStore.folderRootPath.value ? workspaceStore.folderAdditionalRoots.value : additionalRootsFor(rootPath)
  const api = window.electronAPI
  const selectedRoot = workspaceStore.folderRootPath.value
  const stale = () => version !== navigationVersion.value || projectId !== currentCodeProject() ||
    selectedRoot !== workspaceStore.folderRootPath.value
  try {
    let file: LocalFileResult
    if (api?.resolveLocalFile) {
      file = await api.resolveLocalFile({
        path, rootPath, rootName: folder?.rootName, additionalRoots: [...roots],
        relativeTo: options.relativeTo, writtenPaths: options.writtenPaths
      })
      if (stale()) return
    } else {
      // Browser fixtures and older preloads can still open workspace paths.
      const filePath = workspaceFilePath(path, rootPath)
      if (!filePath || (!workspaceFileLocation(rootPath, roots, filePath) && !workspaceFilePath(path))) return
      file = { filePath, kind: 'file' }
    }

    const filePath = file.filePath
    const location = workspaceFileLocation(rootPath, roots, filePath)
    if (options.menu || !workspaceAvailable.value) {
      const choice = await api?.localFileMenu?.(file, workspaceAvailable.value)
      if (!choice || stale()) return
      if (choice === 'lightapp') return chooseLightApp(lightAppFileContext(filePath))
      if (choice === 'copy') return await copyTextToClipboard(filePath)
      if (choice !== 'preview') return await api?.localFileAction(filePath, choice)
    }
    if (file.kind === 'directory') return await api?.localFileAction?.(filePath, 'reveal')
    if (isWorkbenchFile(filePath) || isBinaryOutput(filePath) || file.kind === 'missing') {
      await openWorkspaceTab('document', { filePath })
    } else if (location) {
      await openWorkspaceTab('folder', {
        rootPath, rootName: folder?.rootName,
        activeRootPath: location.rootPath === rootPath ? undefined : location.rootPath,
        activeFilePath: location.filePath
      })
    } else if (options.fromDiff || api?.resolveLocalFile) {
      // An external output gets a file overview, never a new folder binding.
      await openWorkspaceTab('document', { filePath })
    }
  } catch (error) {
    if (!stale()) reportFileError(error)
  }
}

watch(pageInteractive, interactive => {
  if (interactive) return
  workspaceAppPicker.value = null
  handleCloseQuickAsk()
  groupSettingsOpen.value = false
  localGroupSettingsOpen.value = false
  groupProfileOpen.value = false
  addAgentDialogOpen.value = false
  onlineGroupsOpen.value = false
})

async function handleAuthModeChange (mode: Parameters<typeof updateAuthMode>[0]): Promise<void> {
  if (pageInteractive.value) await updateAuthMode(mode)
}

function openProjectPicker (purpose: 'open' | 'coding' = 'open'): void {
  if (!pageInteractive.value || !workspaceAvailable.value) return
  workspaceAppPicker.value = { surface: purpose === 'coding' ? 'coding' : 'workspace' }
}

function pickProject (entry: LibraryProject): void {
  const picker = workspaceAppPicker.value
  if (!picker || picker.surface === 'files' || entry.lightApp || entry.kind === 'web' ||
    !pageInteractive.value || !workspaceAvailable.value) return
  workspaceAppPicker.value = null
  if (picker.surface === 'coding') targetProjectId.value = entry.id
  void openWorkspaceTab('project', {
    projectId: entry.id, name: entry.name || entry.id, appIcon: entry.icon || 'svg:' + libraryIcons[libraryKind(entry)]
  })
  if (picker.surface === 'coding') void sendMessage()
}

function getDocumentTabsForRunContext (): WorkspaceTabInstance[] {
  const tabs = getDocumentTabs()
  const activeTab = getActiveWorkspaceTab()
  if (activeTab?.kind !== 'document') return tabs
  const activeIndex = tabs.findIndex(tab => tab.id === activeTab.id)
  if (activeIndex <= 0) return tabs
  return [tabs[activeIndex], ...tabs.slice(0, activeIndex), ...tabs.slice(activeIndex + 1)]
}

function resolveChatRunContext () {
  const documentTabs = getDocumentTabsForRunContext().flatMap(tab => {
    const filePath = getDocumentTabFilePath(tab)
    if (!filePath) return []
    const fileName = typeof tab.state?.fileName === 'string' ? tab.state.fileName : undefined
    return [{ filePath, ...(fileName ? { fileName } : {}) }]
  })

  const activeTabKind = getActiveWorkspaceTab()?.kind ?? null
  return resolveWorkRunContext({
    text: inputText.value,
    targetProjectId: targetProjectId.value,
    folderRoot: buildCurrentFolderWorkspaceState()?.rootPath ?? null,
    activeFolderFilePath: activeTabKind === 'folder' ? workspaceStore.folderActiveFilePath.value : null,
    activeTabKind,
    documentTabs,
    attachmentPaths: pendingFiles.value
      .map(file => file.filePath)
      .filter((filePath): filePath is string => Boolean(filePath))
  })
}

const roomTaskDirectory = computed(() => isGroupConversation.value
  ? buildCurrentFolderWorkspaceState()?.rootPath ?? (targetProjectId.value ? null : resolveChatRunContext().coding.root)
  : null)

function handleChatSend (): void {
  if (!conversationReady.value || isLoading.value || isUploadingFiles.value || onlineGroupSending.value) return
  if (isOnlineGroupConversation.value) {
    void sendOnlineGroupMessage().then(sent => { if(sent) void nextTick(()=>{ messageListRef.value?.scrollToBottom?.() }) })
    return
  }

  const runContext = resolveChatRunContext()
  const folderRoot = buildCurrentFolderWorkspaceState()?.rootPath
  // The renderer only supplies a root hint for document-project coding. The
  // mode itself is chosen by the model through select_work_mode (or the
  // create_project/coding-tool fallback), never by this regex prefill.
  const codingWorkspaceRoot = !targetProjectId.value && !folderRoot
    ? runContext.coding.root
    : null
  void sendMessage(undefined, codingWorkspaceRoot ? { codingWorkspaceRoot } : undefined)
}

function closeWorkspaceTab (tabId: string): void {
  removeWorkspaceTab(tabId)
  if (workspaceStore.tabs.value.length === 0) {
    void closeWorkspace()
  }
}

function rememberPickedFolders (rootPath: string, rootName?: string, roots?: string[]): void {
  const key = groupForPath(rootPath)
  restoreProjectGroup(key)
  if (key.startsWith('ws:')) setProjectGroupName(key, projectGroupNames.value[key] || rootName || getFileNameFromPath(rootPath))
  addPickedFolders(rootPath, roots)
}

function handleWorkspaceTabStateUpdate (tab: WorkspaceTabInstance, state: unknown): void {
  if (!workspaceAvailable.value || !workspaceStore.tabs.value.includes(tab)) return
  if (tab.kind === 'folder') {
    const folder = state as (ConversationFolderWorkspaceState & { pickedRoots?: string[] }) | null
    if (folder?.pickedRoots && !isGroupConversation.value) {
      rememberPickedFolders(folder.rootPath, folder.rootName, folder.pickedRoots)
    }
    updateFolderWorkspaceState(folder, Boolean(folder?.pickedRoots))
    return
  }
  tab.state = { ...(tab.state || {}), ...((state as Record<string, unknown> | null) || {}) }
  updateWorkspaceTabState()
}

function handleWorkspaceWidthUpdate (width: number): void {
  splitAdjusted.value = true
  workspaceStore.width.value = width
}

function handleWorkspaceTabActivate (tabId: string): void {
  activateWorkspaceTab(tabId)
}

// The active browser/project tab doubles as the AI's "current page": its
// surface is forwarded to the app shell, which prefers embedded app pages
// over it. Project tabs share the same webview automation surface.
const workspaceBrowserSurface = computed(() => {
  if (viewedPage.value || !workspaceVisible.value) return null
  const tab = getActiveWorkspaceTab()
  if (!tab || (tab.kind !== 'browser' && tab.kind !== 'project')) return null
  return workspaceBrowserSurfaces.get(tab.id) || null
})

watch(workspaceBrowserSurface, (surface) => {
  const tab = getActiveWorkspaceTab()
  if (surface && tab) {
    emit('pageSurfaceChange', {
      conversationId: currentConversationId.value,
      appId: `wsb-${tab.id}`,
      kind: surface.kind,
      title: surface.title || surface.url,
      url: surface.url,
      handle: surface.handle
    })
    return
  }
  emit('pageSurfaceChange', null)
}, { immediate: true })

// Only agent-created sessions are accessible to terminal automation.
const workspaceTerminalSurface = computed(() => {
  if (!workspaceVisible.value) return null
  const tab = getActiveWorkspaceTab()
  if (!tab || tab.kind !== 'terminal' || tab.state?.automated !== true) return null
  return workspaceTerminalSurfaces.get(tab.id) || null
})

watch(workspaceTerminalSurface, (surface) => {
  if (surface) {
    emit('terminalSurfaceChange', { sessionId: surface.sessionId, cwd: surface.cwd })
    return
  }
  emit('terminalSurfaceChange', null)
}, { immediate: true })

// ── Per-conversation workspace isolation ────────────────────────────────────
// AI runs keep streaming while the user reads another conversation, and their
// workspace requests carry the owning conversation id. Only requests for the
// displayed conversation reach the live panel; everything else is applied to
// that conversation's stored snapshot (background stash + persistence
// context) so the tab shows up when the user returns — and the displayed
// conversation's workspace is never touched by another conversation's AI.

/**
 * Applies one AI workspace change to a background conversation's snapshot.
 * Returns the normalized snapshot (undefined once the strip emptied), or null
 * when the conversation has no renderer-side state left (the stream already
 * finished, or the run has no desktop conversation, e.g. scheduler tasks).
 */
function applyBackgroundWorkspaceChange (
  conversationId: string,
  apply: (state: ConversationWorkspaceState) => ConversationWorkspaceState | undefined
): ConversationWorkspaceState | undefined | null {
  const backgroundState = backgroundStreamMessages.get(conversationId)
  if (!backgroundState) return null

  const hydrated = hydrateWorkspaceSnapshot(backgroundState.workspace, {
    folderWorkspace: backgroundState.folderWorkspace,
    documentWorkspace: backgroundState.documentWorkspace
  })
  const next = apply(hydrated)
  const normalized = next && Array.isArray(next.tabs) && next.tabs.length > 0 ? next : undefined

  backgroundState.workspace = normalized
  // The legacy mirrors win over an empty workspace on restore; drop them when
  // the strip emptied so a stale folder binding cannot resurrect.
  if (!normalized) {
    backgroundState.folderWorkspace = undefined
    backgroundState.documentWorkspace = undefined
  }
  updateBackgroundConversationWorkspace(conversationId, normalized)
  return normalized
}

/**
 * Tells the app shell which page tab a background conversation just opened or
 * activated, so it can attach (or recreate) that tab's hidden page host. Only
 * browser/project tabs carry a page surface; other kinds are ignored.
 */
function emitBackgroundWorkspaceTabOpened (
  conversationId: string,
  state: ConversationWorkspaceState | undefined | null
): void {
  if (!state || !state.activeTabId) return
  const entry = state.tabs?.find(tab => tab.id === state.activeTabId)
  if (!entry) return
  if (entry.kind !== 'browser' && entry.kind !== 'project') return
  const summary = buildSnapshotTabSummary(entry, state.activeTabId)
  emit('backgroundWorkspaceTabOpened', {
    conversationId,
    tabId: summary.id,
    kind: summary.kind,
    title: summary.title,
    ...(summary.url ? { url: summary.url } : {}),
    ...(summary.projectId ? { projectId: summary.projectId } : {})
  })
}

function handleBackgroundWorkspaceTabRequest (conversationId: string, kind: string, payload?: Record<string, unknown>): void {
  const state = applyBackgroundWorkspaceChange(conversationId, state => {
    if (kind === 'folder' && payload && !backgroundStreamMessages.get(conversationId)?.groupId) {
      const folder = state.tabs?.find(tab => tab.kind === 'folder')?.state
      payload = folderPreviewPayload(payload, folder?.rootPath, folder?.rootName)
    }
    openWorkspaceTabInSnapshot(state, kind, payload)
    return state
  })
  emitBackgroundWorkspaceTabOpened(conversationId, state)
}

function handleBackgroundWorkspaceControl (conversationId: string, request: WorkspaceTabControlRequest): WorkspaceTabControlResult {
  let result: WorkspaceTabControlResult | null = null
  const closedTab: { value: { id: string; kind: string; sessionId?: string } | null } = { value: null }
  const outcome = applyBackgroundWorkspaceChange(conversationId, state => {
    const beforeTabs = request.action === 'close' && Array.isArray(state.tabs)
      ? state.tabs.map(tab => buildSnapshotTabSummary(tab, state.activeTabId))
      : []
    const beforeTerminalSessions = new Map<string, string>()
    if (request.action === 'close' && Array.isArray(state.tabs)) {
      for (const tab of state.tabs) {
        const sid = typeof tab.state?.sessionId === 'string' ? tab.state.sessionId.trim() : ''
        if (tab.id && tab.kind === 'terminal' && sid) beforeTerminalSessions.set(tab.id, sid)
      }
    }
    const applied = applyWorkspaceControlToSnapshot(state, request)
    result = applied.result
    if (request.action === 'close') {
      // Closing the last tab clears result.tab; diff the strip so the closed
      // tab is still reported to the app shell for host cleanup.
      const remainingIds = new Set((applied.result.tabs || []).map(tab => tab.id))
      const closed = applied.result.tab || beforeTabs.find(tab => !remainingIds.has(tab.id))
      if (closed) {
        closedTab.value = {
          id: closed.id,
          kind: closed.kind,
          sessionId: beforeTerminalSessions.get(closed.id)
        }
      }
    }
    return applied.state
  })
  if (!result) {
    throw new Error(
      outcome === null
        ? `This window no longer holds conversation ${conversationId}'s workspace, so the tab action cannot be applied.`
        : `Workspace tab action "${request.action}" produced no result.`
    )
  }
  if (request.action === 'activate') {
    emitBackgroundWorkspaceTabOpened(conversationId, outcome)
    const activeEntry = outcome?.activeTabId
      ? outcome.tabs?.find(tab => tab.id === outcome.activeTabId)
      : undefined
    const activeSessionId = activeEntry?.kind === 'terminal' && typeof activeEntry.state?.sessionId === 'string'
      ? activeEntry.state.sessionId.trim()
      : ''
    if (activeSessionId && window.electronAPI?.setActiveTerminalSession) {
      void window.electronAPI.setActiveTerminalSession(activeSessionId, conversationId)
    }
  } else if (request.action === 'close' && closedTab.value) {
    if (closedTab.value.kind === 'terminal' && closedTab.value.sessionId && window.electronAPI?.killTerminalSession) {
      void window.electronAPI.killTerminalSession(closedTab.value.sessionId)
    }
    const nextActive = outcome?.activeTabId
      ? outcome.tabs?.find(tab => tab.id === outcome.activeTabId)
      : undefined
    const nextSessionId = nextActive?.kind === 'terminal' && typeof nextActive.state?.sessionId === 'string'
      ? nextActive.state.sessionId.trim()
      : ''
    if (nextSessionId && window.electronAPI?.setActiveTerminalSession) {
      void window.electronAPI.setActiveTerminalSession(nextSessionId, conversationId)
    }
    emit('backgroundWorkspaceTabClosed', {
      conversationId,
      tabId: closedTab.value.id,
      kind: closedTab.value.kind
    })
  }
  return result
}

// Tool requests are not user gestures. Resolve only a workspace preview,
// never a native application, using the owning chat even if it is hidden.
async function openRequestedDocument (request: NonNullable<ChatPanelProps['workspaceTabRequest']>, path: string) {
  const owner = request.conversationId || currentConversationId.value
  const hidden = owner && owner !== currentConversationId.value
  const background = hidden ? backgroundStreamMessages.get(owner) : undefined
  if (hidden && !background) return
  const binding = background?.workspace?.tabs?.find(tab => tab.kind === 'folder')?.state
  const folder = background ? binding || background.folderWorkspace : buildCurrentFolderWorkspaceState()
  const projectId = background ? background.targetProjectId : currentCodeProject()
  const history = background ? background.messages : messages.value
  const writtenPaths: string[] = []
  for (const message of history) {
    for (const block of message.blocks || []) {
      if (block.kind === 'file_preview' && !block.active) writtenPaths.push(block.filePath)
    }
  }
  try {
    const api = window.electronAPI
    if (!api) return
    const root = (!folder?.rootPath && projectId) ? await api.getProjectWorkspaceRoot?.(projectId) : folder
    const rootPath = typeof root?.rootPath === 'string' ? root.rootPath : ''
    const file = await api.resolveLocalFile({
      path, rootPath, rootName: typeof root?.rootName === 'string' ? root.rootName : undefined,
      additionalRoots: [...additionalRootsFor(rootPath)], writtenPaths
    })
    const payload = { ...request.payload, filePath: file.filePath }
    if (owner === currentConversationId.value) await openWorkspaceTab('document', payload)
    else if (owner) handleBackgroundWorkspaceTabRequest(owner, 'document', payload)
  } catch (error) {
    if (owner === currentConversationId.value) reportFileError(error)
  }
}

// AI-originated requests arrive as a prop (seq-bumped) from the app shell and
// are consumed exactly once; `immediate` covers requests that landed while the
// chat shell was unmounted.
watch(
  () => props.workspaceTabRequest,
  (request) => {
    if (!request || typeof request.kind !== 'string') return
    if (isConversationOnlyTab(request.kind) || isSideChatId(request.conversationId)) {
      emit('workspaceTabRequestConsumed')
      return
    }
    if (request.kind === 'document' && !request.payload?.documentId && !request.payload?.markdown &&
        typeof request.payload?.filePath === 'string' && request.payload.filePath.trim() && window.electronAPI?.resolveLocalFile) {
      void openRequestedDocument(request, request.payload.filePath)
    } else if (request.conversationId && request.conversationId !== currentConversationId.value) {
      handleBackgroundWorkspaceTabRequest(request.conversationId, request.kind, request.payload)
    } else {
      void openWorkspaceTab(request.kind, request.payload)
    }
    emit('workspaceTabRequestConsumed')
  },
  { immediate: true }
)

// AI tab management (manage_workspace_tabs): `list` is a pure store read;
// activate/close reuse the same open/close paths as manual clicks so window
// width animation and last-tab panel collapse stay identical.
function resolveWorkspaceTabControlTarget (request: WorkspaceTabControlRequest): WorkspaceTabInstance | null {
  if (request.tabId) {
    return workspaceStore.tabs.value.find(tab => !isConversationOnlyTab(tab.kind) && tab.id === request.tabId) || null
  }
  const match: Record<string, unknown> = {}
  if (request.url) match.url = request.url
  if (request.cwd) match.cwd = request.cwd
  if (request.filePath) match.filePath = request.filePath
  const matches = findWorkspaceTabs(request.kind, Object.keys(match).length > 0 ? match : undefined)
  return matches[0] ?? null
}

async function applyWorkspaceTabControl (request: WorkspaceTabControlRequest) {
  const version = navigationVersion.value
  if (request.action === 'list') {
    return { ok: true, action: request.action, tabs: buildWorkspaceTabSummaries() }
  }

  const target = resolveWorkspaceTabControlTarget(request)
  if (!target) {
    const available = buildWorkspaceTabSummaries()
      .map(tab => `${tab.kind} id=${tab.id}${tab.title ? ` "${tab.title}"` : ''}`)
      .join('; ')
    throw new Error(
      `No matching workspace tab for action "${request.action}". Open tabs: ${available || 'none'}` +
      ' — call action "list" first, or open_workspace_tab to create one.'
    )
  }

  if (request.action === 'activate') {
    activateWorkspaceTab(target.id)
    if (target.kind === 'terminal') {
      const sid = (typeof target.state?.sessionId === 'string' && target.state.sessionId.trim())
        || workspaceTerminalSurfaces.get(target.id)?.sessionId
        || ''
      if (sid && window.electronAPI?.setActiveTerminalSession) {
        void window.electronAPI.setActiveTerminalSession(sid, currentConversationId.value || undefined)
      }
    }
    await openWorkspace()
  } else {
    assertWorkspaceTabCanAutoClose(target.id)
    removeWorkspaceTab(target.id)
    if (workspaceStore.tabs.value.length === 0) await closeWorkspace()
  }

  if (version !== navigationVersion.value) throw new Error('The active conversation changed during the workspace action.')
  return {
    ok: true,
    action: request.action,
    tab: buildWorkspaceTabSummary(target),
    tabs: buildWorkspaceTabSummaries()
  }
}

watch(
  () => props.workspaceTabControlRequest,
  async (request) => {
    if (!request?.envelope) return
    const { requestId } = request.envelope
    const control = request.envelope.request
    const backgroundId = control.conversationId && control.conversationId !== currentConversationId.value
      ? control.conversationId
      : null
    let response: WorkspaceTabControlResponseEnvelope
    if (isSideChatId(control.conversationId)) {
      response = { requestId, ok: false, error: 'Side chats do not have workspace controls.' }
    } else if (backgroundId) {
      try {
        response = { requestId, ok: true, result: handleBackgroundWorkspaceControl(backgroundId, control) }
      } catch (error) {
        response = { requestId, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    } else {
      try {
        response = { requestId, ok: true, result: await applyWorkspaceTabControl(request.envelope.request) }
      } catch (error) {
        response = { requestId, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    emit('workspaceTabControlResult', response)
  },
  { immediate: true }
)

// The app shell scopes AI workspace requests by the displayed conversation;
// report every change so a request for a background conversation is not
// mistaken for one targeting the live panel.
watch(currentConversationId, (conversationId) => {
  handleCloseQuickAsk()
  emit('currentConversationChange', conversationId)
}, { immediate: true })

// Entering a room with a running task must not replay the stored diff as a
// new event. Only a new diff arriving while viewing that run may take focus.
watch([currentConversationId, isLoading], ([id, loading], [previousId]) => {
  if (id && id === previousId && loading) autoFocusedCodingDiff.delete(id)
})

watch([currentConversationId, currentCodingDiff], ([conversationId, diff], [previousId]) => {
  if (conversationId !== previousId || !workspaceAvailable.value || !isLoading.value || !conversationId || !diff?.files.length) return
  if (autoFocusedCodingDiff.has(conversationId)) return
  autoFocusedCodingDiff.add(conversationId)
  ensureCodingDiffTab(conversationId)
  if (workspaceVisible.value && isConversationOnlyTab(getActiveWorkspaceTab()?.kind ?? '')) return
  const diffTab = findWorkspaceTabs('coding-diff', { conversationId })[0]
  if (diffTab) activateWorkspaceTab(diffTab.id)
  void openWorkspace()
}, { flush: 'post' })

// A staged draft opens (or focuses) its document tab, which switches the tab
// into live draft preview via the workspace store mirror.
watch(
  () => props.workspaceDraftRequest,
  (request) => {
    if (!request?.payload) return
    const { conversationId, filePath } = request.payload
    if (isSideChatId(conversationId)) {
      emit('workspaceDraftRequestConsumed')
      return
    }
    stageWorkspaceDocumentDraft(request.payload)
    if (conversationId && conversationId !== currentConversationId.value) {
      handleBackgroundWorkspaceTabRequest(conversationId, 'document', { filePath })
    } else {
      void openWorkspaceTab('document', { filePath })
    }
    emit('workspaceDraftRequestConsumed')
  },
  { immediate: true }
)

// Draft notifications can be lost (window routing, harness restart). When a
// chat stream settles, re-pull pending drafts for every open document tab so
// the banner still appears without depending on the push event.
watch(isLoading, async (loading, previous) => {
  if (!previous || loading) return
  for (const tab of getDocumentTabs()) {
    const filePath = getDocumentTabFilePath(tab)
    if (!filePath || getWorkspaceDocumentDraft(filePath)) continue
    try {
      const record = await window.electronAPI?.getDocumentDraft?.(filePath)
      if (record && !getWorkspaceDocumentDraft(filePath)) {
        stageWorkspaceDocumentDraft({ ...record, filePath })
      }
    } catch {
      // Harness unavailable or no draft for this path: leave the tab as is.
    }
  }
})

// Resizing a divider or switching tabs must not resize the whole window.
watch(minimumWindowWidth, width => {
  if (!isClosingWorkspace.value) void setWindowMinimumWidth(width)
}, { immediate: true })

watch(workspaceVisible, visible => {
  if (visible && !isOpeningWorkspace.value) void ensureWindowFitsWorkspace()
}, { immediate: true })

watch(
  sidebarPreference,
  (collapsed) => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(CONVERSATION_SIDEBAR_COLLAPSE_STORAGE_KEY, collapsed ? 'true' : 'false')
    } catch {
      // Ignore local persistence failures.
    }
  }
)
</script>

<template>
  <div class="chat-layout" :class="{ 'companion-layout': inCompanion }" :inert="!pageInteractive">
    <aside
      v-if="!inCompanion"
      :class="['conversation-sidebar-shell', { collapsed: conversationSidebarCollapsed }]"
      :aria-label="conversationSidebarCollapsed ? $t('chatUi.conversationListCollapsed') : $t('chatUi.conversationList')"
    >
      <Transition name="conv-morph">
        <ConversationSidebar
          v-show="!conversationSidebarCollapsed"
          key="conv-list"
          :collapsed="conversationSidebarCollapsed"
          :parking-draft="parkingSidebarDraft"
          ref="conversationSidebarRef"
          :agent-items="agentSidebarItems"
          :group-items="groupSidebarItems"
          :long-term-goal-items="longTermGoalSidebarItems"
          :conversation-items="conversationSidebarItems"
          :conversation-list-loaded="conversationsLoaded"
          :conversation-layout="conversationLayout"
          :project-items="projectIndex"
          :project-group-names="projectGroupNames"
          :workspace-folders="workspaceFolders"
          :grouping-mode="sidebarGroupingMode"
          :adding-project-folder="addingProjectFolder"
          :show-online-groups="true"
          @new-conversation="startSidebarConversation"
          @new-long-term-goal="runSidebarAction(() => startLongTermGoalCreation())"
          @toggle-collapse="toggleConversationSidebar"
          @select-conversation="openSidebarRow('conversations', $event)"
          @open-agent="openSidebarRow('agents', $event)"
          @new-agent="emit('openSettings', 'agent-workspace', { createAgent: true })"
          @manage-agents="emit('openSettings', 'agent-workspace')"
          @open-group="openSidebarRow('groups', $event)"
          @group-action="onGroupAction"
          @open-notification="openSidebarNotification"
          @open-notification-settings="emit('openSettings', 'general-execution')"
          @open-online-groups="onlineGroupsOpen = true"
          @open-long-term-goal="openSidebarRow('goals', $event)"
          @delete-long-term-goal="deleteLongTermGoalById"
          @delete-conversation="deleteConversation"
          @rename-conversation="renameConversation"
          @update:grouping-mode="sidebarGroupingMode = $event"
          @assign-conversation-project="handleAssignConversationProject"
          @update-project-group-name="setProjectGroupName"
          @edit-workspace="editWorkspace"
          @new-conversation-in-project="(id, rootPath) => runSidebarAction(() => handleNewConversationInProject(id, rootPath))"
          @new-conversation-in-workspace="(rootPath, name) => runSidebarAction(() => handleNewConversationInWorkspace(rootPath, name))"
          @add-project-folder="handleAddProjectFolder"
          @open-project="handleOpenProject"
          @open-project-code="handleOpenProjectCode"
          @new-conversation-in-folder="id => runSidebarAction(() => handleNewConversationInFolder(id))"
          @organize-conversations="handleOrganizeConversations"
        />


      </Transition>
      <Transition name="conv-morph">
        <div v-if="conversationSidebarCollapsed" key="conv-capsule" class="conversation-sidebar-capsule-wrap">
          <UiButtonGroup orientation="vertical" size="sm" class="conversation-sidebar-capsule" :aria-label="$t('chatUi.quickSwitch')">
            <UiButton variant="ghost" size="icon-sm"
              class="conversation-capsule-btn"
              type="button"
              :aria-label="[$t('chatUi.expandConversationList'), capsuleSummary].filter(Boolean).join(' · ')"
              :title="capsuleSummary || $t('chatUi.expandConversationList')"
              @click="toggleConversationSidebar"
            >
              <SidebarIcon name="panel" :size="14" />
            </UiButton>
            <SidebarQuickSwitch compact v-bind="compactSources" :labels="conversationSidebarRef?.searchLabels"
              @choose="conversationSidebarRef?.chooseTarget($event)" @filter="openCompactSearch" />
            <SidebarNotifications collapsed v-bind="compactSources" :selected-activity="conversationSidebarRef?.selectedActivity"
              @open-notification="openSidebarNotification"
              @open-settings="emit('openSettings', 'general-execution')" @filter="openCompactFilter" />
            <span class="conversation-capsule-av" aria-hidden="true">
              <SidebarIcon :name="collapsedCapsuleIcon" :size="12" />
              <span v-if="capsuleIndicator" :class="['capsule-indicator', capsuleIndicator]" />
            </span>
            <UiButton variant="ghost" size="icon-sm"
              class="conversation-capsule-new"
              type="button"
              :title="$t('chatUi.newConversation')"
              :aria-label="$t('chatUi.newConversation')"
              @click="startSidebarConversation"
            >
              <SidebarIcon name="plus" :size="13" />
            </UiButton>
          </UiButtonGroup>

          <div class="conversation-capsule-flyout" :aria-label="$t('chatUi.quickSwitch')">
          <div class="capsule-flyout-head" aria-hidden="true">{{ $t('chatUi.quickSwitch') }}</div>
          <div class="capsule-flyout-body">
            <section
              v-for="(section, index) in capsuleFlyoutSections"
              :key="section.key + index"
              class="capsule-flyout-section"
            >
              <div class="capsule-flyout-label" aria-hidden="true">{{ section.label }}</div>
              <UiButton variant="ghost" size="row"
                v-for="row in section.rows"
                :key="row.id"
                :class="['capsule-flyout-row', { active: row.active }]"
                type="button"
                :title="row.title"
                @click="openSidebarRow(section.key, row.id)"
              >
                <span v-if="row.status === 'idle' || row.status === 'mentioned'" :class="['capsule-flyout-dot', row.status]" aria-hidden="true"></span>
                <span class="capsule-flyout-title">{{ row.title }}</span>
                <ConversationActivityLabel v-if="row.status !== 'idle'" :item="row.activity" />
                <span v-if="row.onlineGroup" class="capsule-flyout-online">{{ $t('onlineGroups.onlineBadge') }}</span>
              </UiButton>
            </section>
            <div v-if="!hasCapsuleFlyoutRows" class="capsule-flyout-empty">{{ $t('chatUi.quickSwitchEmpty') }}</div>
          </div>
        </div>
        </div>
      </Transition>


        <WorkspaceFoldersDialog
          v-if="editingWorkspace"
          :name="editingWorkspace.name"
          :root-path="editingWorkspace.rootPath"
          :additional-roots="additionalRootsFor(editingWorkspace.rootPath)"
          @close="editingWorkspace = null"
          @save="saveWorkspace"
        />
        <ConversationOrganizeDialog
          :open="organizeState.open"
          :loading="organizeState.loading"
          :stage="organizeState.stage"
          :progress="organizeState.progress"
          :error="organizeState.error"
          :groups="organizeState.groups"
          @close="organizeState.open = false"
          @confirm="applyOrganizeGroups"
        />
    </aside>

    <div
      ref="chatPanelRef"
      :class="['chat-panel', { 'chat-panel-with-workspace': panelVisible || (isClosingWorkspace && !groupMembersPanelVisible) }]"
      :style="{
        '--chat-main-protected-min-width': `${MIN_CHAT_MAIN_WIDTH}px`,
        '--chat-message-gutter': messageWorkspaceWidth ? `clamp(12px, ${finalMessageViewportWidth * 0.04}px, 64px)` : undefined,
        '--chat-final-track-width': !groupMembersPanelVisible && chatPanelWidth > 0
          ? `calc(${finalMessageViewportWidth}px - var(--chat-message-start-gutter, var(--chat-message-gutter)) - var(--chat-message-gutter) - 15px)` : undefined
      }"
    >
      <!--
        The title overlays the conversation's scroll viewport. The first grid
        row still reserves the member list's title area; messages span both
        rows so they can scroll behind the entire transparent header.
      -->
      <ChatHeader
        v-if="!goalMode"
        class="chat-panel-title"
        :inert="!conversationReady"
        :workspace-visible="panelVisible"
        @toggle-workspace="toggleWorkspace"
        :context-label="currentContextLabel"
        :show-context-label="!inCompanion && showCurrentContextLabel"
        :context-detail="inCompanion || shouldUseConversationProviderOverride ? '' : currentContextDetail"
        :online-group-counts="isOnlineGroupConversation && activeOnlineGroup ? { humans: activeOnlineGroup.members.filter(member => member.kind === 'human' && !(activeOnlineGroup?.hosted && member.peerId === activeOnlineGroup?.ownerPeerId)).length, agents: activeOnlineGroup.members.filter(member => member.kind === 'agent').length } : undefined"
        :available-channel-bindings="inCompanion ? [] : availableChannelBindings"
        :selected-channel-binding-id="selectedChannelBindingId"
        :is-group-conversation="isGroupConversation"
        :online-group-mode="isOnlineGroupConversation"
        :pending-approval-count="groupPendingApprovalCount"
        :group-member-count="groupMemberCount"
        :group-members-collapsed="membersFolded || workspaceVisible"
        :group-members-hovered="groupMembersHovered"
        :group-settings-open="groupSettingsDrawerOpen"
        :coding-status="currentCodingStatus"
        :coding-diff-file-count="currentCodingDiff?.files.length || 0"
        :coding-loading="isLoading"
        @update:selected-channel-binding-id="handleChannelBindingSelectionChange"
        @open-coding-diff="openCodingDiff"
        @cancel-coding="stopCurrentStream"
        @retry-coding="retryLastUserMessage"
        @open-group-settings="openGroupSettings"
        @toggle-group-members="toggleGroupMembers"
      >
        <template #team>
          <ConversationMemoryMenu v-if="!isGroupConversation && !isOnlineGroupConversation" :control="threadMemory" @manage="emit('openSettings', 'memory')" />
          <UiButton v-if="browserPages.length" type="button" size="sm" variant="ghost" class="chat-browser-pages"
            data-testid="chat-pages-open" :aria-pressed="!!viewedPage" :class="{ 'has-control': browserManual || browserBlocked }"
            :title="t('chatUi.botPages.open')" @click="showBrowserPages">
            <UiIcon name="globe" />
            <span>{{ t(browserManual ? 'chatUi.botPages.manual' : browserBlocked ? 'chatUi.botPages.needsUser' : 'chatUi.botPages.open') }}</span>
            <span v-if="browserPages.length > 1" class="tab-count">{{ browserPages.length }}</span>
          </UiButton>
          <CompanionActivity v-if="inCompanion" v-model:open="activityOpen" :key="currentConversationId || ''"
            :companion-id="currentConversationId || ''"
            :work="work" :pending="pendingWork" :opening="openingSource" :brief-model="briefModel"
            @target="emit('openDesktopTarget', $event)" @thread="draftRetry" @decisions="briefDecisions = $event" />
          <TeamShortcut v-if="workspaceAvailable" @show="showTeam" />
        </template>
        <template v-if="inCompanion" #title>
          <h1 class="companion-title">{{ uiLocale === 'zh-CN' ? '我的管家' : 'My companion' }}</h1>
        </template>
        <template v-else-if="headerConversation" #title>
          <ConversationTitleMenu
            :key="headerConversation.id"
            :conversation="headerConversation"
            :pinned="conversationLayout.pinnedIds.value.includes(headerConversation.id)"
            :rename="renameConversation"
            :fork="forkConversation"
            :can-fork="conversationReady && messages.length > 0 && !isLoading"
            :can-open-project="canOpenProject"
            @open-with="openProjectDirectory"
            @toggle-pin="conversationLayout.togglePinConversation"
            @new-conversation="newConversation"
            @delete="deleteConversation"
          />
        </template>
      </ChatHeader>

      <div class="chat-main">
        <LongTermGoalPanel
          v-if="goalMode"
          :key="creationDraft?.id"
          ref="botPanelRef"
          :team-run="botTeamRun"
          :team-summary="botTeamSummary"
          :goal="currentLongTermGoal"
          :creation-title="creationDraft?.title"
          :creation-seed="creationDraft?.initialText"
          :creation-settings="creationDraft?.settings"
          :has-unread-reply="longTermGoalSidebarItems.some(item => item.isActive && item.unreadCount)"
          :auto-open-create="longTermGoalWorkspaceActive && !currentLongTermGoal"
          :snapshot="longTermGoalSnapshot"
          :providers="providers"
          :active-provider-id="activeProviderId"
          :selected-model="selectedModel"
          :loading="!!currentLongTermGoal && startingBotIds.has(currentLongTermGoal.id)"
          :save-settings="saveLongTermGoalPatch"
          :error="botError"
          :confirming-creation="confirmingCreation"
          :streaming-adjust="streamingAdjust"
          :streaming-create="streamingCreate"
          :streaming-run="streamingRun"
          :streaming-replan="streamingReplan"
          :memory-compaction="memoryCompaction"
          :create-conversation-history="createConversationHistory"
          :pending-creation-confirm="pendingCreationConfirm"
          :goal-auto-open-run-id="goalAutoOpenRunId"
          @update:creation-settings="creationDraft && (creationDraft.settings = $event)"
          @create="createLongTermGoal"
          @run-now="runLongTermGoalNow"
          @pause="pauseLongTermGoal"
          @stop-stream="stopLongTermGoalStream"
          @resume="resumeLongTermGoal"
          @archive="archiveLongTermGoal"
          @delete-goal="deleteLongTermGoal"
          @save-goal="saveLongTermGoalPatch"
          @send-message="sendLongTermGoalMessage"
          @compact-memory="compactLongTermGoalMemory"
          @delete-memory="deleteLongTermGoalMemory"
          @apply-change-set="applyLongTermGoalChangeSet"
          @cancel-change-set="cancelLongTermGoalChangeSet"
          @confirm-creation="applyLongTermGoalCreation"
          @cancel-creation="cancelLongTermGoalCreation"
          @reset-creation="resetLongTermGoalCreation"
          @answer-intervention="answerLongTermGoalIntervention"
          @complete="setLongTermGoalStatus($event, 'completed')"
          @revise-creation="reviseBotCreation"
          @clear-auto-open-run="clearGoalAutoOpenRunId"
          @open-project-url="url => emit('openWebLink', url)"
          @open-file-path="openChatDocument"
        >
          <template #inbox><TeamShortcut v-if="botOwner" @show="showTeam" /></template>
          <template #attention>
            <div v-if="currentPendingAuthRequest || currentSudoPasswordRequest || currentAskUserRequests.length" class="chat-attention-zone" aria-live="polite">
              <ChatAttentionPanel
                :auth-request="currentPendingAuthRequest"
                :auth-count="currentPendingAuthCount"
                :sudo-request="currentSudoPasswordRequest"
                :sudo-count="currentPendingSudoPasswordCount"
                @respond-auth="respondToAuthRequest"
                @respond-sudo-password="respondToSudoPasswordRequest"
                :requests="currentAskUserRequests"
                :items="[]"
                :is-loading="isLoading"
                @submit="respondToAskUserRequest"
                @cancel="(requestId) => respondToAskUserRequest(requestId, null)"
              />
            </div>
          </template>
        </LongTermGoalPanel>

        <template v-else>
          <div v-if="conversationDetailState === 'loading'" class="conversation-detail-state" :class="{ 'room-loading': isGroupConversation }">
            <div class="conversation-detail-spinner" aria-hidden="true" />
            <span>{{ $t('chatUi.loadingConversation') }}</span>
          </div>
          <div v-else-if="conversationDetailState === 'error'" class="conversation-detail-state error">
            <strong>{{ $t('chatUi.conversationLoadFailed') }}</strong>
            <span>{{ conversationDetailError }}</span>
          </div>
          <MessageList
            v-else
            ref="messageListRef"
            :key="currentConversationId || 'draft'"
            :companion="inCompanion"
            :messages="messages"
            :is-loading="isLoading"
            :file-preview="filePreview"
            :assistant-icon="currentAssistantIcon"
            :assistant-name="inCompanion ? (uiLocale === 'zh-CN' ? '我的管家' : 'My companion') : currentAssistantName"
            :editing-message-id="editingMessageId"
            :group-mode="isGroupConversation"
            :readonly="isOnlineGroupConversation"
            @mention-author="mentionMessageAuthor"
            @react-message="reactToOnlineMessage"
            @reply-message="message => { replyToOnlineMessage(message); nextTick(()=>chatInputRef?.$el?.querySelector('textarea')?.focus()) }"
            @read-online-messages="markOnlineMessagesRead"
            :mention-names="groupMentionNames"
            @respond-auth="respondToAuthRequest"
            @respond-sudo-password="respondToSudoPasswordRequest"
            @open-file-path="openChatDocument"
            @request-edit-message="startEditUserMessage"
            @fork-message="forkFromMessage"
            @submit-edit="(payload) => editUserMessage(payload.messageId, payload.text, payload.mode)"
            @cancel-edit="cancelEditMessage"
            @add-to-context="handleAddSelectionToContext"
            @open-quick-ask="handleOpenQuickAsk"
            @remove-message-annotation="removeMessageAnnotation"
            @open-annotation-thread="handleOpenAnnotationThread"
            @open-subagent="openSubagentsInWorkspace"
            @open-subagents="keyboard => openSubagentsInWorkspace(undefined, keyboard)"
          >
            <template v-if="emptyCompanionThread" #empty>
              <CompanionIntro :state="work.state.value" :pending="pendingWork + briefDecisions" :suggestions="suggestions"
                @activity="activityOpen = true" @draft="addFollowupDraft" />
            </template>
            <template v-else-if="showEmptyStateSuggestions" #empty>
              <EmptyStateSuggestions
                :snapshot="dailySuggestionSnapshot"
                :refreshing="suggestionRefreshing"
                :shuffling="knowledgeShuffling"
                :project-names="suggestionProjectNames"
                :providers-missing="providersMissing"
                @pick="pickSuggestion"
                @dismiss="(item) => dismissDailySuggestion(item)"
                @refresh="refreshDailySuggestions"
                @refresh-card="(item, done) => refreshKnowledgeSuggestionCard(item.id).then(done)"
                @open-settings="emit('openSettings', 'daily-suggestions')"
                @setup-provider="openProviderSetup"
                @seen="markDailySuggestionsSeen"
              />
            </template>
            <template v-if="showFollowups && currentConversationId" #followup>
              <!-- Removing the suggestions during a request would move the bottom of the transcript. -->
              <FollowupSuggestions :conversation-id="currentConversationId" :messages="messages"
                :class="{ invisible: currentPendingAuthCount || currentPendingSudoPasswordCount || currentAskUserRequests.length }"
                @draft="addFollowupDraft" />
            </template>
          </MessageList>

          <div ref="chatDock" class="chat-bottom-dock" :inert="!conversationReady || threadMemory.changing">
            <div class="chat-attention-zone" aria-live="polite">
              <ChatAttentionPanel
                :auth-request="currentPendingAuthRequest"
                :auth-count="currentPendingAuthCount"
                :sudo-request="currentSudoPasswordRequest"
                :sudo-count="currentPendingSudoPasswordCount"
                @respond-auth="respondToAuthRequest"
                @respond-sudo-password="respondToSudoPasswordRequest"
                :requests="currentAskUserRequests"
                :items="activeTodoItems"
                :is-loading="isLoading"
                @submit="respondToAskUserRequest"
                @cancel="id => respondToAskUserRequest(id, null)"
              />
            </div>

          <div v-if="backgroundComputerUseId && (!workspaceVisible || backgroundComputerUseId !== workspaceStore.activeTabId.value)" class="computer-use-background" role="status">
            <span>{{ t('computerPermissions.background') }}</span>
            <UiButton type="button" variant="ghost" size="xs" @click="loadConversation(backgroundComputerUseId)">
              {{ t('computerPermissions.returnToChat') }}
            </UiButton>
            <UiButton type="button" variant="destructive" size="xs" @click="stopCurrentStream(backgroundComputerUseId)">
              {{ t('computerPermissions.stop') }}
            </UiButton>
          </div>
          <ChatInput
            ref="chatInputRef"
            v-model="inputText"
            :force-expanded="inCompanion"
            :placeholder="inCompanion ? (uiLocale === 'zh-CN' ? '把事情交给我，或问问工作进展…' : 'Give me a task or ask for an update…') : undefined"
            :is-loading="isLoading"
            :reply-preview="isOnlineGroupConversation ? onlineReply : null"
            @cancel-reply="onlineReply = null"
            :is-sending="onlineGroupSending"
            :pending-auth-count="currentPendingAuthCount"
            :auth-review-status="currentPendingAuthRequest?.reviewStatus"
            :pending-images="pendingImages"
            :pending-files="pendingFiles"
            :is-uploading-files="isUploadingFiles"
            :upload-feedback="fileFeedback || uploadFeedback"
            :workspace-visible="workspaceVisible"
            :model-picker="shouldUseConversationProviderOverride && providers.length ? {
              providers, activeProviderId, selectedModel, showTuning: true,
              reasoningStrength, persistentReasoning: activeModelReasoning.persistent,
              reasoningEffortOptions: activeModelReasoning.choices,
              temperature: conversationTemperature, providerDefaultTemperature
            } : undefined"
            @select-provider-model="handleProviderModelSelectionChange"
            @update:reasoning-strength="handleReasoningStrengthChange"
            @update:temperature="handleTemperatureChange"
            :auth-mode="currentAuthMode"
            :allow-full-access="!selectedChannelBindingId && !isGroupConversation"
            v-model:team-turn="nextTeamTurn"
            :team-enabled="!selectedChannelBindingId && !isGroupConversation && workspaceAvailable"
            :computer-use-enabled="computerUseEnabled"
            :computer-use-pending-grant="computerUsePendingGrant"
            :computer-use-running="!!activeComputerUseConversationId"
            :computer-use-in-background="!!backgroundComputerUseId"
            :computer-use-permission-granted="computerUsePermissionGranted"
            :available-skills="availableSkills"
            :active-skill-ids="activeSkillIds"
            :show-skill-picker="showSkillPicker"
            :selected-group-id="selectedGroupId"
            :active-stream-session-id="activeStreamSessionId"
            :conversation-id="currentConversationId"
            :active-group-session-id="activeGroupSessionId"
            :group-mention-hints="groupMentionHints"
            :room-local-workers="roomLocalWorkers"
            :is-group-conversation="isGroupConversation"
            :online-group-mode="isOnlineGroupConversation"
            :room-task-directory="roomTaskDirectory"
            :target-project-id="targetProjectId"
            @open-project="handleOpenProject"
            @send="handleChatSend"
            @stop="stopCurrentStream"
            @add-attachments="addAttachments"
            @remove-image="removeImage"
            @remove-file="removeFile"
            @update:auth-mode="handleAuthModeChange"
            @toggle-computer-use="toggleComputerUse"
            @toggle-skill-picker="showSkillPicker = !showSkillPicker"
            @select-all-skills="selectAllSkills"
            @clear-skills="clearSkills"
            @toggle-skill="toggleSkill"
          >
            <template v-if="inCompanion && !isLoading" #trailing="{ anchor }">
              <CompanionSuggestions :anchor="anchor" :suggestions="suggestions" @draft="addFollowupDraft" />
            </template>
          </ChatInput>
          </div>

          <ComputerUsePermissionDialog
            v-if="computerPermissionDialogOpen"
            from-chat
            @enable="computerUseEnabled = true"
            @close="computerPermissionDialogOpen = false"
          />
          <QuickAskPopover
            v-if="quickAskState" :key="quickAskState.draftId"
            :state="quickAskState"
            @close="handleCloseQuickAsk"
            @ask="handleQuickAskFlight"
          />

        </template>
      </div>

      <GroupMembersPanel
        v-if="groupMembersPanelVisible && currentGroupDefinition"
        :inert="!conversationReady"
        class="chat-panel-members"
        :collapsed="membersFolded"
        :group="currentGroupDefinition"
        :agents="availableAgents"
        :local-workers="roomLocalWorkers"
        :online-group="activeOnlineGroup"
        :online-identity="onlineGroupIdentity"
        :pending-approvals="pendingOnlineGroupApprovals"
        :pending-join-requests="pendingOnlineGroupJoinRequests"
        :busy="onlineGroupBusy || onlineGroupSending"
        :auth-mode="currentAuthMode"
        :pending-auth-count="currentPendingAuthCount"
        :online-user-ids="onlineGroupUserIds"
        @approve-delegation="delegationId => decideOnlineDelegation(delegationId, true)"
        @reject-delegation="delegationId => decideOnlineDelegation(delegationId, false)"
        @decide-join="decideOnlineJoin"
        @invite-group="id => onGroupAction('invite-lan', id)"
        @remove-agent="removeOnlineAgent"
        @local-group-updated="handleLocalGroupSettingsChanged"
        @local-agent-updated="agent => availableAgents = availableAgents.map(item => item.id === agent.id ? agent : item)"
        @online-group-updated="refreshOnlineGroupCatalog"
        @auth-mode-change="handleAuthModeChange"
        @edit-identity="editGroupIdentity"
        @open-agent-picker="openAddAgentDialog"
        @mouseenter="groupMembersHovered = true"
        @mouseleave="groupMembersHovered = false"
      />

      <!--
        Group settings drawer. The slot is the grid row under the title, so
        the drawer can slide over the conversation and the member list but
        never over the title row. It is click-through: the chat beside the
        drawer stays usable, and the drawer itself switches clicks back on.
      -->
      <div v-if="!goalMode && isGroupConversation" class="chat-panel-drawer-slot">
      <OnlineGroupSettingsDialog
        :key="activeOnlineGroup?.id"
        :open="groupSettingsOpen"
        :group="activeOnlineGroup"
        :identity="onlineGroupIdentity"
        @close="groupSettingsOpen = false"
        @saved="groupSettingsOpen = false"
        @changed="refreshOnlineGroupCatalog"
        @leave-group="leaveCurrentOnlineGroup"
        @delete-group="deleteCurrentOnlineGroup"
      />

      <LocalGroupSettingsDialog
        :open="localGroupSettingsOpen"
        :group="groupSettingsGroup"
        :auth-mode="currentAuthMode"
        :workers="groupSettingsGroup?.localWorkers || roomLocalWorkers"
        :task-directory="roomTaskDirectory"
        :target-project-id="targetProjectId"
        :running="isLoading"
        :loading="groupSettingsLoading"
        :load-error="groupSettingsError"
        @close="localGroupSettingsOpen = false"
        @auth-mode-change="handleAuthModeChange"
        @changed="handleLocalGroupSettingsChanged"
      />
      </div>

      <WorkspaceAppPicker
        v-if="workspaceAppPicker" :key="workspaceAppPicker.surface" v-bind="workspaceAppPicker"
        :tabs="workspaceStore.tabs.value" @close="workspaceAppPicker = null"
        @select="selectLightApp" @project="pickProject"
      />
      <WorkspacePanel
        class="chat-panel-workspace"
        :project-labels="workspaceProjectLabels"
        :code-project-name="codeProjectName"
        :editable-folders="!isGroupConversation"
        :visible="panelVisible"
        :preview-only="!!previewTab"
        :tabs="panelTabs"
        :active-tab-id="viewedPage?.id || previewTab?.id || workspaceStore.activeTabId.value"
        :hosted-page="viewedPage ? { manual: browserManual, blocked: dialogBlocked, status: browserStatus } : undefined"
        :addable-kinds="workspaceAvailable ? undefined : []"
        :workspace-width="preferredWorkspaceWidth"
        :conversation-id="browserOwner"
        @toggle-control="toggleControl"
        @close="closePanel"
        @close-tab="closePanelTab"
        @activate-tab="selectPanelTab"
        @add-tab="handleWorkspaceAddTab"
        @update-width="handleWorkspaceWidthUpdate"
        @insert-selection-tag="tag => { insertDocumentTag(tag); nextTick(focusComposer) }"
        @update-tab-state="handleWorkspaceTabStateUpdate"
        @edit-workspace="editActiveWorkspace"
      />
      <OnlineGroupProfileDialog
        :open="groupProfileOpen"
        :group="activeOnlineGroup"
        :identity="onlineGroupIdentity"
        @close="groupProfileOpen = false"
        @changed="refreshOnlineGroupCatalog"
      />
      <OnlineGroupAddAgentDialog
        :open="addAgentDialogOpen"
        :group="activeOnlineGroup"
        :identity="onlineGroupIdentity"
        :agents="availableAgents"
        :cli-profiles="addableCliProfiles"
        :cli-checked="localCliChecked"
        :cli-installed="localCliInstalled"
        @close="addAgentDialogOpen = false"
        @added="refreshActiveOnlineGroup"
      />
      <OnlineGroupsDialog
        :open="onlineGroupsOpen"
        :entry="groupEntry"
        @close="onlineGroupsOpen = false"
        @open-group="(id, warning, snapshot) => runSidebarAction(() => openOnlineGroupConversation(id, warning, snapshot))"
      />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.companion-title { @apply truncate m-0 text-ui-section font-semibold text-ui-ink; }

.chat-layout {
  display: flex;
  height: 100%;
}

.conversation-sidebar-shell {
  --conversation-sidebar-round-duration: 0.06s;
  --conversation-sidebar-morph-duration: 0.24s;
  --conversation-sidebar-folded-radius: 130px;
  --conversation-sidebar-expand-easing: cubic-bezier(0.64, 0, 0.78, 0);
  position: relative;
  z-index: 20;
  width: 260px;
  flex: 0 0 260px;
  min-width: 0;
  display: flex;
  isolation: isolate;
  transition: width var(--conversation-sidebar-morph-duration) var(--conversation-sidebar-expand-easing),
    flex-basis var(--conversation-sidebar-morph-duration) var(--conversation-sidebar-expand-easing);
  /*
   * Own compositing layer, same reason as .chat-header: while a conversation
   * streams, the message list repaints every flush and those GPU layer
   * rebuilds momentarily drop the unpromoted sidebar column behind the chat
   * canvas, flashing the conversation list. Pinning the column to its own
   * layer keeps its paint independent of the streaming repaints.
   */
  transform: translateZ(0);
}

.conversation-sidebar-shell.collapsed {
  overflow: visible;
  transition-delay: var(--conversation-sidebar-round-duration);
  transition-timing-function: var(--ease-out);
}

.conversation-sidebar-shell.collapsed:not(:has(> .conv-morph-leave-from)),
.conversation-sidebar-shell:has(> .conv-morph-enter-from) {
  width: 0;
  flex-basis: 0;
}

.conv-sidebar {
  --conversation-sidebar-resting-radius: var(--app-frame-corner-radius, 0px) 0 0 var(--app-frame-corner-radius, 0px);
  border-radius: var(--conversation-sidebar-resting-radius);
  corner-shape: round;
}

/* ---- Collapsed state: floating glass capsule (design v1.7) ----
   The collapsed list occupies no column. A translucent vertical capsule
   hovers over the chat's left edge; hover turns the border solid accent,
   click restores the list. Hovering also opens a compact quick-switch
   flyout so conversations can be switched without expanding the rail. */
/* Positioning wrapper — must stay filter-free: a backdrop-filter here would
   become the flyout's backdrop root and its blur would sample nothing. */
.conversation-sidebar-capsule-wrap {
  position: absolute;
  left: 12px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 22;
}

.conversation-sidebar-capsule {
  width: 36px;
  padding: 8px 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
  @apply rounded-[999px]; corner-shape: round;
  border: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-chat-list-raised) 58%, transparent);
  backdrop-filter: none;
  @apply text-muted-foreground;
  user-select: none;
  transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
}

/* ---- Collapse morph (conv-morph transition) ----
   The list squashes down onto the capsule's footprint and fades; the capsule
   grows out of the same spot. Origin 30px/50% is the capsule's center
   (left 12px + 36px/2, vertically centered). The leaving/entering list is
   pinned absolute at full 260px so the shell's 260→0 width collapse never
   reflows it — the scale transform does all the visible squashing. */
.conv-sidebar.conv-morph-leave-active,
.conv-sidebar.conv-morph-enter-active {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  width: 260px;
  transform-origin: 30px 50%;
  pointer-events: none;
}

.conv-sidebar.conv-morph-enter-from {
  opacity: 0;
  transform: scale(0.16, 0.2);
  border-radius: var(--conversation-sidebar-folded-radius);
}

.conv-sidebar.conv-morph-enter-to {
  animation:
    conversation-sidebar-shrink var(--conversation-sidebar-morph-duration) var(--ease-out) reverse forwards,
    conversation-sidebar-round var(--conversation-sidebar-round-duration) ease-out var(--conversation-sidebar-morph-duration) reverse forwards;
}

.conv-sidebar.conv-morph-leave-to {
  animation:
    conversation-sidebar-round var(--conversation-sidebar-round-duration) ease-out forwards,
    conversation-sidebar-shrink var(--conversation-sidebar-morph-duration) var(--ease-out) var(--conversation-sidebar-round-duration) forwards;
}

@keyframes conversation-sidebar-round {
  from { border-radius: var(--conversation-sidebar-resting-radius); }
  to { border-radius: var(--ui-radius-panel); }
}

@keyframes conversation-sidebar-shrink {
  from {
    opacity: 1;
    transform: scale(1);
    border-radius: var(--ui-radius-panel);
  }
  35% { opacity: 0.85; }
  to {
    opacity: 0;
    transform: scale(0.16, 0.2);
    border-radius: var(--conversation-sidebar-folded-radius);
  }
}

/* Capsule counterparty: slightly delayed so the list visibly lands first. */
.conversation-sidebar-capsule-wrap.conv-morph-enter-active {
  transition: opacity 0.16s ease, transform 0.18s var(--ease-out);
  transition-delay: calc(var(--conversation-sidebar-round-duration) + 0.08s);
}

.conversation-sidebar-capsule-wrap.conv-morph-enter-from {
  opacity: 0;
  transform: translateY(-50%) scale(0.5);
}

.conversation-sidebar-capsule-wrap.conv-morph-leave-active {
  transition: opacity 0.16s ease, transform 0.18s var(--conversation-sidebar-expand-easing);
}

.conversation-sidebar-capsule-wrap.conv-morph-leave-to {
  opacity: 0;
  transform: translateY(-50%) scale(0.5);
}

.conversation-sidebar-capsule-wrap:hover .conversation-sidebar-capsule,
.conversation-sidebar-capsule-wrap:focus-within .conversation-sidebar-capsule {
  border: 1.5px solid var(--app-accent);
  background: color-mix(in srgb, var(--app-chat-list-raised) 90%, transparent);
  box-shadow: none;
  @apply text-(--app-accent-strong);
  outline: none;
}

.conversation-capsule-btn {
  width: 26px;
  display: inline-flex;
  @apply cursor-pointer;
}

.conversation-sidebar-capsule-wrap:hover .conversation-capsule-btn,
.conversation-sidebar-capsule-wrap:focus-within .conversation-capsule-btn {
  @apply text-(--app-accent-strong);
}

.conversation-capsule-av {
  position: relative;
  width: 22px;
  height: 22px;
  @apply rounded-sm;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply [background:var(--app-accent-soft)] text-(--app-accent-strong);
}

.conversation-capsule-new {
  width: 22px;
  display: inline-flex;
  @apply cursor-pointer;
  transition: color 0.16s ease, background 0.16s ease;
}

.conversation-capsule-new:hover {
  @apply text-(--app-accent-strong);
}

/* Keep overflow visible for the hover bridge. The opaque surface prevents
   conversation text from competing with the quick-switch controls. */
.conversation-capsule-flyout {
  position: absolute;
  left: calc(100% + 10px);
  top: 50%;
  width: 236px;
  max-height: min(420px, 64vh);
  display: flex;
  flex-direction: column;
  @apply rounded-[var(--ui-radius-card)];
  border: 1px solid var(--app-border);
  background: var(--ui-floating);
  backdrop-filter: none;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(-50%) translateX(-4px);
  transition: opacity 0.16s ease, transform 0.16s var(--ease-out), visibility 0.16s ease;
}

/* Invisible bridge so the pointer can travel the capsule→flyout gap
   without the flyout closing. */
.conversation-capsule-flyout::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: -12px;
  width: 12px;
}

.conversation-sidebar-capsule-wrap:hover .conversation-capsule-flyout,
.conversation-sidebar-capsule-wrap:focus-within .conversation-capsule-flyout {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateY(-50%) translateX(0);
}

.conversation-sidebar-capsule-wrap:has([aria-expanded="true"]) .conversation-capsule-flyout {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
.capsule-flyout-head {
  padding: 10px 13px 6px;
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  @apply uppercase text-(--app-text-faint);
}

.capsule-flyout-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 6px;
}

.capsule-flyout-section + .capsule-flyout-section {
  margin-top: 5px;
  padding-top: 5px;
  border-top: 1px solid color-mix(in srgb, var(--app-border) 60%, transparent);
}

.capsule-flyout-label {
  padding: 3px 7px;
  @apply text-ui-caption;
  font-weight: 650;
  letter-spacing: normal;
  @apply uppercase text-(--app-text-faint);
}

.capsule-flyout-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 26px;
  padding: 3px 7px;
  @apply cursor-pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.capsule-flyout-row:hover {
  @apply text-foreground;
}

.capsule-flyout-row.active {
  @apply text-(--app-text-strong);
}

.capsule-flyout-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.capsule-flyout-online {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: var(--radius-pill);
  background: var(--app-success-soft);
  color: var(--app-success);
  @apply text-ui-caption font-medium whitespace-nowrap;
}

.capsule-flyout-dot {
  width: 6px;
  height: 6px;
  @apply rounded-[50%]; corner-shape: round;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--app-text-faint) 55%, transparent);
}

.capsule-indicator {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 7px;
  height: 7px;
  background: var(--app-warning);
  border-radius: 50%;
  box-shadow: 0 0 0 2px var(--ui-field);
}
.capsule-indicator.unread { background: var(--app-success); }
.capsule-indicator.running { background: var(--app-accent-strong); }
.capsule-flyout-dot.mentioned { background: var(--app-danger); }

.capsule-flyout-empty {
  padding: 14px 10px 16px;
  @apply text-ui-caption text-muted-foreground text-center;
}

@media (prefers-reduced-motion: reduce) {
  .conversation-sidebar-shell,
  .conversation-sidebar-shell.collapsed {
    transition: none;
  }

  .conv-sidebar.conv-morph-enter-active,
  .conv-sidebar.conv-morph-leave-active,
  .conversation-sidebar-capsule-wrap.conv-morph-enter-active,
  .conversation-sidebar-capsule-wrap.conv-morph-leave-active {
    transition: opacity 0.15s ease;
  }

  .conv-sidebar.conv-morph-enter-from {
    transform: none;
    border-radius: var(--conversation-sidebar-resting-radius);
  }

  .conv-sidebar.conv-morph-enter-to {
    animation: none;
  }

  .conv-sidebar.conv-morph-leave-to {
    animation: none;
    opacity: 0;
  }

  .conversation-sidebar-capsule-wrap.conv-morph-enter-from,
  .conversation-sidebar-capsule-wrap.conv-morph-leave-to {
    transform: translateY(-50%);
  }

}

.chat-panel {
  --chat-message-gutter: clamp(24px, 4vw, 64px);
  --chat-message-track-max: 980px;
  --chat-user-message-max: 680px;
  --chat-user-bubble-max: 540px;
  --chat-event-card-max: 100%;
  --chat-input-gutter: 16px;
  /* Keep message geometry stable while the floating composer changes state. */
  --chat-input-card-inset: 100px;
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
  overflow: hidden;
  /*
   * Two rows over two columns, QQ-style. Row 1 is the title; row 2 holds the
   * conversation (column 1) beside one optional side panel (column 2): the
   * group member list, or the workspace. The side column is sized by whatever
   * is in it and gives way first when space runs out, while the conversation
   * keeps its protected minimum width.
   */
  display: grid;
  grid-template-columns: minmax(var(--chat-main-protected-min-width, 360px), 1fr) minmax(0, auto);
  grid-template-rows: auto minmax(0, 1fr);
}

/* Leave the collapsed list's 36px floating switch clear of message text.
   Only its own side needs the extra space in a narrow conversation. */
.conversation-sidebar-shell.collapsed + .chat-panel-with-workspace {
  --chat-message-start-gutter: max(54px, var(--chat-message-gutter));
}

/* Title row. With no workspace in column 2 it spans the full width, over the
   conversation *and* the member list; with one, it stays above the
   conversation only, level with the workspace's own tab strip. */
.chat-panel-title {
  grid-row: 1;
  grid-column: 1 / -1;
}

.chat-panel-with-workspace .chat-panel-title {
  grid-column: 1;
}

/* Navigation swaps columns immediately, even during a drawer leave
   transition. Dirty editors may stay mounted in the hidden workspace. */
.chat-panel:not(.chat-panel-with-workspace) .chat-panel-workspace {
  display: none;
}

.chat-panel-title + .chat-main {
  --chat-header-inset: var(--chat-toolbar-height);
  grid-row: 1 / -1;
}

.chat-panel-members {
  grid-row: 2;
  grid-column: 2;
}

.chat-panel-workspace {
  grid-row: 1 / -1;
  grid-column: 2;
  justify-self: end;
}

/*
 * Group settings drawer slot. It is the row under the title, so whatever it
 * holds can cover the conversation and the member list but never the title
 * row. Clicks fall through the slot to the chat (no backdrop); the drawer
 * inside opts back in. It stays under the title row (z 12) so menus opening
 * from the title still land above the drawer.
 */
.chat-panel-drawer-slot {
  position: relative;
  grid-row: 2;
  grid-column: 1 / -1;
  justify-self: end;
  z-index: 10;
  width: min(400px, 100%);
  height: 100%;
  min-height: 0;
  pointer-events: none;
}


.chat-bottom-dock {
  --chat-task-position: absolute;
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 9;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  pointer-events: none;
}

.chat-bottom-dock > :not(.chat-attention-zone) {
  pointer-events: auto;
}

.chat-browser-pages {
  -webkit-app-region: no-drag;
  flex: none;
  gap: 5px;
  color: var(--ui-ink);
}
.chat-browser-pages.has-control { color: var(--app-accent-strong); background: var(--app-accent-soft); }
.chat-browser-pages .tab-count { font-variant-numeric: tabular-nums; opacity: .7; }
.computer-use-background {
  @apply flex items-center gap-1 text-ui-caption;
  align-self: center;
  width: min(560px, calc(100% - 32px));
  margin-bottom: 8px;
  padding: 5px 6px 5px 14px;
  border-radius: var(--ui-radius-panel);
  background: color-mix(in srgb, var(--ui-composer) 94%, transparent);
  backdrop-filter: blur(10px);
}
.computer-use-background span { flex: 1; color: var(--ui-accent-ink); }

.chat-attention-zone {
  position: relative;
  width: calc(100% - (var(--chat-input-gutter, 16px) * 2));
  /* Each attention card owns its scroll viewport. The zone itself must not
     clip expanded cards or become a second scroll container. */
  overflow: visible;
  margin: 0 auto 8px;
  padding: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: none;
}

.chat-attention-zone:empty { display: none; }

.chat-attention-zone > * {
  flex: 0 0 auto;
}

.conversation-detail-state {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  @apply text-muted-foreground text-ui-caption;
  padding: 24px;
  @apply text-center;
}

.conversation-detail-state.error {
  @apply text-(--app-danger);
}

/* Short local reads should not flash the loading indicator between rooms. */
.conversation-detail-state.room-loading {
  animation: show-room-loading 1ms 150ms backwards;
}

@keyframes show-room-loading {
  from { opacity: 0; }
}

.conversation-detail-spinner {
  width: 22px;
  height: 22px;
  border: 2px solid color-mix(in srgb, var(--app-accent) 24%, transparent);
  border-top-color: var(--app-accent);
  @apply rounded-[50%]; corner-shape: round;
  animation: conversation-detail-spin 0.8s linear infinite;
}

@keyframes conversation-detail-spin {
  to { transform: rotate(360deg); }
}

.chat-main {
  grid-row: 2;
  grid-column: 1;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  position: relative;
  @apply [background:var(--app-chat-canvas)];
  isolation: isolate;
}

.chat-main {
  min-width: var(--chat-main-protected-min-width, 360px);
  flex-shrink: 0;
}

.conversation-sidebar-capsule-wrap .conversation-sidebar-capsule,
.conversation-sidebar-capsule-wrap:hover .conversation-sidebar-capsule,
.conversation-sidebar-capsule-wrap:focus-within .conversation-sidebar-capsule { border:0; outline:none; box-shadow:none; background:var(--ui-surface); border-radius: var(--ui-radius-panel); padding:3px; gap:3px; }
.conversation-sidebar-capsule-wrap .conversation-capsule-btn, .conversation-sidebar-capsule-wrap .conversation-capsule-new { display:flex; align-items:center; justify-content:center; width:30px; height:30px; min-height:30px; padding:0; margin:0; border:0; border-radius: var(--ui-radius-sm); background:transparent; color:var(--ui-muted); transform:none; }
.conversation-sidebar-capsule-wrap .conversation-capsule-btn:hover, .conversation-sidebar-capsule-wrap .conversation-capsule-new:hover { background:var(--ui-field); color:var(--ui-ink); }
.conversation-sidebar-capsule-wrap .conversation-capsule-av { display:flex; align-items:center; justify-content:center; width:30px; height:30px; min-height:30px; border-radius: var(--ui-radius-sm); background:var(--ui-field); color:var(--ui-accent-ink); }
</style>
