/// <reference types="vite/client" />
type ProjectOpenTarget = import('./shared/project-open-targets.js').ProjectOpenTarget
type SubagentAction = import('./shared/subagents.js').SubagentAction
type SubagentTask = import('./shared/subagents.js').SubagentTask
type SubagentProgress = import('./shared/subagents.js').SubagentProgress
type UploadedAttachmentResult = import('./shared/chat-attachments.js').UploadedAttachmentResult

type RelayConfig = import('./shared/relay-types.js').RelayConfig
type RelayStatus = import('./shared/relay-types.js').RelayStatus

type ConversationMetadataPatch = import('./shared/conversation-metadata.js').ConversationMetadataPatch

type ActivePageAutomationContext = import('./shared/page-automation-types.js').ActivePageAutomationContext
type AppAboutInfo = import('./shared/app-update-types.js').AppAboutInfo
type AppUpdateChannel = import('./shared/app-update-types.js').AppUpdateChannel
type AppUpdateConfig = import('./shared/app-update-types.js').AppUpdateConfig
type AppUpdateState = import('./shared/app-update-types.js').AppUpdateState
type AppUpdateWebsiteKind = import('./shared/app-update-types.js').AppUpdateWebsiteKind
type PageAutomationRequestEnvelope = import('./shared/page-automation-types.js').PageAutomationRequestEnvelope
type PageAutomationResponseEnvelope = import('./shared/page-automation-types.js').PageAutomationResponseEnvelope
type BrowserPageScreenshotRequest = import('./shared/page-automation-types.js').BrowserPageScreenshotRequest
type BrowserPageScreenshotResult = import('./shared/page-automation-types.js').BrowserPageScreenshotResult
type BrowserPageKeyDispatchRequest = import('./shared/page-automation-types.js').BrowserPageKeyDispatchRequest
type BrowserPageKeyDispatchResult = import('./shared/page-automation-types.js').BrowserPageKeyDispatchResult
type BrowserAutomationNetworkEntry = import('./shared/page-automation-types.js').BrowserAutomationNetworkEntry
type LocalAgentProfile = import('./shared/local-agent-types.js').LocalAgentProfile
type LocalAgentSessionSummary = import('./shared/local-agent-types.js').LocalAgentSessionSummary
type RoomLocalWorkspace = import('./shared/local-agent-types.js').RoomLocalWorkspace
type RoomLocalWorker = import('./shared/local-agent-types.js').RoomLocalWorker
type RoomLocalWorkerOptions = import('./shared/local-agent-types.js').RoomLocalWorkerOptions
type AuthRequestPayload = import('./shared/agent-workspace-types.js').AuthRequestPayload
type RoomMemberMessage = import('./shared/agent-workspace-types.js').RoomMemberMessage
type RoomMemberStatus = import('./shared/agent-workspace-types.js').RoomMemberStatus
type ChatStreamResult = import('./shared/agent-workspace-types.js').ChatStreamResult
type OnlineGroupState = import('./shared/online-group-types.js').OnlineGroupState
type OnlineGroup = import('./shared/online-group-types.js').OnlineGroup
type OnlineGroupIdentity = import('./shared/online-group-types.js').OnlineGroupIdentity
type OnlineGroupInboxItem = import('./shared/online-group-types.js').OnlineGroupInboxItem
type OnlineGroupJoinResult = import('./shared/online-group-types.js').OnlineGroupJoinResult
type OnlineGroupJoinPolicy = import('./shared/online-group-types.js').OnlineGroupJoinPolicy
type OnlineGroupFileInput = import('./shared/online-group-types.js').OnlineGroupFileInput
type OnlineGroupSendOptions = import('./shared/online-group-types.js').OnlineGroupSendOptions
type OnlineGroupSendResult = import('./shared/online-group-types.js').OnlineGroupSendResult
type OnlineGroupChangeEvent = import('./shared/online-group-types.js').OnlineGroupChangeEvent

interface BrowserPageEmulationViewportRequest {
  width: number
  height: number
  deviceScaleFactor?: number
  mobile?: boolean
}

interface BrowserPageEmulationRequest {
  webContentsId: number
  media?: 'screen' | 'print'
  colorScheme?: 'light' | 'dark' | 'no-preference'
  reducedMotion?: 'reduce' | 'no-preference'
  autoDarkMode?: boolean
  userAgent?: string
  viewport?: BrowserPageEmulationViewportRequest
  reset?: boolean
  timeoutMs?: number
}


interface BrowserPageEmulationResult {
  ok: true
  emulated: {
    media?: string
    colorScheme?: string
    reducedMotion?: string
    autoDarkMode?: boolean
    userAgent?: string | null
    viewport?: {
      width: number
      height: number
      deviceScaleFactor: number
      mobile: boolean
    }
  }
}

interface BrowserPageThemeRequest {
  webContentsId: number
  colorScheme: 'light' | 'dark'
  autoDarkMode?: boolean
}

interface BrowserPageThemeResult {
  ok: true
}

type WorkspaceTabControlRequest = import('./shared/workspace-control-types.js').WorkspaceTabControlRequest
type WorkspaceTabControlRequestEnvelope = import('./shared/workspace-control-types.js').WorkspaceTabControlRequestEnvelope
type WorkspaceTabControlResponseEnvelope = import('./shared/workspace-control-types.js').WorkspaceTabControlResponseEnvelope
type WorkspaceTabSummary = import('./shared/workspace-control-types.js').WorkspaceTabSummary
type BrowserPageContextMenuPayload = import('./shared/page-automation-types.js').BrowserPageContextMenuPayload
type TerminalSessionCreateOptions = import('./shared/terminal-types.js').TerminalSessionCreateOptions
type TerminalSessionInfo = import('./shared/terminal-types.js').TerminalSessionInfo
type TerminalAttachResult = import('./shared/terminal-types.js').TerminalAttachResult
type TerminalSnapshot = import('./shared/terminal-types.js').TerminalSnapshot
type TerminalSnapshotRequest = import('./shared/terminal-types.js').TerminalSnapshotRequest
type TerminalDataEvent = import('./shared/terminal-types.js').TerminalDataEvent
type TerminalExitEvent = import('./shared/terminal-types.js').TerminalExitEvent
type ActiveTerminalContext = import('./shared/terminal-types.js').ActiveTerminalContext
type ActiveCodeViewContext = import('./shared/folder-workspace-types.js').ActiveCodeViewContext
type ImageStudioGenerateRequest = import('./shared/image-studio-types.js').ImageStudioGenerateRequest
type ImageStudioGenerateResponse = import('./shared/image-studio-types.js').ImageStudioGenerateResponse
type ImageStudioTask = import('./shared/image-studio-types.js').ImageStudioTask
type CreativeCanvasVideoJob = import('./shared/creative-canvas-video.js').CreativeCanvasVideoJob
type CreativeCanvasVideoRequest = import('./shared/creative-canvas-video.js').CreativeCanvasVideoRequest
type UsageRecord = import('./main/settings/usage-store.js').UsageRecord
type UsageSummary = import('./main/settings/usage-store.js').UsageSummary
type ImageLibraryEntry = import('./shared/image-studio-types.js').ImageLibraryEntry
type ImageLibraryItem = import('./shared/image-studio-types.js').ImageLibraryItem
type ImageLibraryPage = import('./shared/image-studio-types.js').ImageLibraryPage
type ImageLibraryQuery = import('./shared/image-studio-types.js').ImageLibraryQuery
type ImageLibraryData = import('./shared/image-studio-types.js').ImageLibraryData
type ImageLibraryFolderCard = import('./shared/image-studio-types.js').ImageLibraryFolderCard
type MemoryIndexStatus = import('./shared/agent-workspace-types.js').MemoryIndexStatus
type MemoryPreferences = import('./shared/agent-workspace-types.js').MemoryPreferences
type MemoryPreferencesUpdate = import('./shared/agent-workspace-types.js').MemoryPreferencesUpdate
type TraceRequest = import('./shared/agent-workspace-types.js').TraceRequest
type TraceReport = import('./shared/agent-workspace-types.js').TraceReport
type MemoryLibrary = import('./shared/agent-workspace-types.js').MemoryLibrary
type ConversationMemoryMode = import('./shared/agent-workspace-types.js').ConversationMemoryMode
type ConversationMemoryReview = import('./shared/agent-workspace-types.js').ConversationMemoryReview

type MemoryCompactionResult = import('./shared/agent-workspace-types.js').MemoryCompactionResult
type MemoryCompactionStatus = import('./shared/agent-workspace-types.js').MemoryCompactionStatus
type ConversationFolderWorkspaceState = import('./shared/folder-workspace-types.js').ConversationFolderWorkspaceState
type FolderWorkspaceChangeEvent = import('./shared/folder-workspace-types.js').FolderWorkspaceChangeEvent
type FolderWorkspaceFileEntry = import('./shared/folder-workspace-types.js').FolderWorkspaceFileEntry
type FolderWorkspaceListResult = import('./shared/folder-workspace-types.js').FolderWorkspaceListResult
type FolderWorkspaceBinding = import('./shared/folder-workspace-types.js').FolderWorkspaceBinding
type FolderWorkspacePickResult = import('./shared/folder-workspace-types.js').FolderWorkspacePickResult
type FolderWorkspaceReadResult = import('./shared/folder-workspace-types.js').FolderWorkspaceReadResult
type DocumentEditOperation = import('./shared/document-edit-types.js').DocumentEditOperation
type DocumentEditExportRequest = import('./shared/document-edit-types.js').DocumentEditExportRequest
type DocumentEditExportResult = import('./shared/document-edit-types.js').DocumentEditExportResult
type DocumentEditImagePickResult = import('./shared/document-edit-types.js').DocumentEditImagePickResult
type DocumentEditSourceState = import('./shared/document-edit-types.js').DocumentEditSourceState
type DocumentRewriteRequest = import('./main/document-edit/document-writing-service.js').DocumentRewriteRequest
type DocumentRewriteResult = import('./main/document-edit/document-writing-service.js').DocumentRewriteResult
type BotCreationOptions = import('./shared/long-term-goal-types.js').BotCreationOptions
type BotLaunchOptions = import('./shared/long-term-goal-types.js').BotLaunchOptions
type BotCreationResult = import('./shared/long-term-goal-types.js').BotCreationResult
type LongTermGoalDefinition = import('./shared/long-term-goal-types.js').LongTermGoalDefinition
type LongTermGoalSaveInput = import('./shared/long-term-goal-types.js').LongTermGoalSaveInput
type LongTermGoalSnapshot = import('./shared/long-term-goal-types.js').LongTermGoalSnapshot
type LongTermGoalChangeSet = import('./shared/long-term-goal-types.js').LongTermGoalChangeSet
type LongTermGoalIntervention = import('./shared/long-term-goal-types.js').LongTermGoalIntervention
type LongTermGoalMessageResult = import('./shared/long-term-goal-types.js').LongTermGoalMessageResult
type LongTermGoalRun = import('./shared/long-term-goal-types.js').LongTermGoalRun
type LongTermGoalActivityEvent = import('./shared/long-term-goal-types.js').LongTermGoalActivityEvent
type LongTermGoalStreamEvent = import('./shared/long-term-goal-types.js').LongTermGoalStreamEvent
type BotWorkspaceInfo = import('./shared/bot-workspace.js').BotWorkspaceInfo
type BotWorkspaceImportResult = import('./shared/bot-workspace.js').BotWorkspaceImportResult
type BotWorkspaceOpenResult = import('./shared/bot-workspace.js').BotWorkspaceOpenResult
type BotHandoffRecord = import('./shared/bot-handoff-types.js').BotHandoffRecord
type BotTriggerInput = import('./shared/bot-trigger-types.js').BotTriggerInput
type BotTriggerSnapshot = import('./shared/bot-trigger-types.js').BotTriggerSnapshot
type BotAskUserAnswer = import('./shared/bot-ask-user-types.js').BotAskUserAnswer
type BotAskUserPendingRequest = import('./shared/bot-ask-user-types.js').BotAskUserPendingRequest
type DailySuggestionPreferences = import('./shared/daily-suggestion-types.js').DailySuggestionPreferences
type DailySuggestionSnapshot = import('./shared/daily-suggestion-types.js').DailySuggestionSnapshot

type ApplicationTrustLevel = 'builtin' | 'verified' | 'community' | 'untrusted'
type ApplicationRisk = 'read' | 'write_reversible' | 'write_destructive' | 'external_effect'
type ApplicationAvailability = 'available' | 'disabled' | 'unavailable' | 'starting'
type ApplicationRuntimeKind = 'host_service' | 'managed_project' | 'mcp_server' | 'electron_host' | 'plugin'
type ApplicationGrantMode = 'allow' | 'ask' | 'deny'

interface ApplicationHealth {
  status: string
  detail?: string | null
  checkedAt?: string | null
}

interface ApplicationCapability {
  appId: string
  capabilityId: string
  toolName: string
  title?: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown> | null
  risk?: ApplicationRisk
  permissions?: string[]
  dataScopes?: string[]
  providerRef?: string
  availability?: ApplicationAvailability
  sideEffects?: boolean
  idempotent?: boolean
  deadlineMs?: number | null
}

interface ApplicationRecord {
  sourceId: string
  appId: string
  name: string
  version: string
  description?: string
  tags?: string[]
  trustLevel?: ApplicationTrustLevel
  enabled: boolean
  platforms?: string[]
  runtimeKind?: ApplicationRuntimeKind
  capabilities?: ApplicationCapability[]
  health?: ApplicationHealth
  lastSeenAt?: string | null
  manifestHash?: string
  aiReady?: boolean
}

interface ApplicationGrant {
  id: string
  appId: string
  capabilityPattern: string
  permissions?: string[]
  dataScope?: string[]
  mode?: ApplicationGrantMode
  expiresAt?: string | null
  createdAt?: string
}

interface ApplicationGrantInput {
  id?: string
  appId: string
  capabilityPattern: string
  permissions?: string[]
  dataScope?: string[]
  mode: ApplicationGrantMode
  expiresAt?: string | null
}

interface ApplicationCallAudit {
  callId: string
  conversationId?: string | null
  appId: string
  capabilityId: string
  status: string
  durationMs?: number
  approvalId?: string | null
  createdAt?: string
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

type ToolRunDetails = import('./shared/tool-run-details.js').ToolRunDetails
interface StreamEvent extends ToolRunDetails {
  teamPartial?: boolean
  type: 'token' | 'thinking' | 'steered' | 'subagent_update' | 'tool_start' | 'tool_end' | 'progress' | 'todo_update' | 'file_preview_start' | 'file_preview_end' | 'room_message' | 'room_member_status' | 'group_session_state' | 'group_progress' | 'group_user_injection' | 'group_peer_message' | 'web_search_result' | 'web_fetch_result' | 'coding_status' | 'coding_diff' | 'reset' | 'done' | 'error' | 'stopped'
  content?: string
  name?: string
  callId?: string
  task?: SubagentProgress
  media?: import('./shared/generated-media.js').GeneratedMedia[]
  seq?: number
  /** Compact argument summary for tool_start rows (built host-side). */
  summary?: string
  message?: { role: string; content: MessageContent }
  thinking?: string
  error?: string
  codingStatus?: import('./shared/coding-status-types.js').CodingStatus
  codingDiff?: import('./shared/coding-status-types.js').CodingDiffState
  stage?: string
  detail?: string
  items?: TodoItem[]
  filePath?: string
  truncated?: boolean
  lineCount?: number
  added?: number
  removed?: number
  groupId?: string
  active?: boolean
  roomMessage?: RoomMemberMessage
  roomMemberStatus?: RoomMemberStatus
  groupProgress?: AgentGroupProgressSnapshot
  injection?: AgentGroupUserInjection
  peerMessage?: AgentGroupMessage
  query?: string
  engine?: string
  access?: import('./shared/web-search.js').WebSearchDetails['access']
  results?: WebSearchResultItem[]
  result?: WebFetchResultEntry
}

interface ConversationSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  manualTitle?: boolean
  previewText?: string
  searchText?: string
  authMode?: AIExecutionAuthMode
  providerId?: string
  selectedModel?: string
  reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  persistentReasoning?: boolean
  temperature?: number
  targetProjectId?: string
  projectId?: string
  agentId?: string
  groupId?: string
  channelBindingId?: string
  folderWorkspace?: ConversationFolderWorkspaceState
  workspace?: ConversationWorkspaceState
  workspaceRootPath?: string
  workspaceRootName?: string
  forkedFromConversationId?: string
  forkedFromMessageId?: string
  rootConversationId?: string
  forkDepth?: number
  forkedAt?: string
}

interface ConversationDocumentReference {
  filePath: string
  fileName: string
}

interface ConversationDocumentWorkspaceState {
  documents?: ConversationDocumentReference[]
  activeFilePath?: string
  width?: number
}

/** Serialized form of one tab inside the conversation workspace snapshot. */
interface ConversationWorkspaceTabState {
  id?: string
  kind: string
  title?: string
  state?: Record<string, unknown>
}

/** Conversation-scoped snapshot of the tabbed right-side workspace panel. */
interface ConversationWorkspaceState {
  tabs?: ConversationWorkspaceTabState[]
  activeTabId?: string | null
  width?: number
}

/** Sent by the main process (agent tool) to open a tab in the workspace panel. */
interface WorkspaceOpenTabEvent {
  kind: string
  payload?: Record<string, unknown>
  /** Chat conversation the requesting AI run belongs to (workspace isolation). */
  conversationId?: string
}

type AgentReasoningStrength = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
type AgentMemoryScope = 'user' | 'agent' | 'project' | 'group' | 'channel'
type MemoryType = 'user_trait' | 'agent_skill' | 'step' | 'knowledge'
type ConnectorType = 'feishu' | 'wechat' | 'wecom' | 'slack' | 'discord' | 'telegram' | 'custom'

interface AgentMemoryWritePolicy {
  allowUserTraits: boolean
  allowAgentSkills: boolean
  allowSteps: boolean
  allowKnowledge: boolean
}

interface AgentAutoReplyPolicy {
  enabled: boolean
  requireMention: boolean
}

interface AgentDefinition {
  id: string
  name: string
  icon?: string
  description: string
  systemPrompt: string
  providerId?: string
  modelId?: string
  temperature?: number | null
  reasoningStrength?: AgentReasoningStrength
  skillIds: string[]
  allowedTools?: string[]
  deniedTools?: string[]
  memoryScopes: AgentMemoryScope[]
  memoryWritePolicy: AgentMemoryWritePolicy
  autoReplyPolicy?: AgentAutoReplyPolicy
  createdAt: string
  updatedAt: string
}

interface AgentGroupDefinition {
  id: string
  name: string
  icon?: string
  description?: string
  coordinatorAgentId: string
  memberAgentIds: string[]
  localWorkers?: RoomLocalWorker[]
  roomContextId?: string
  workspaceRoot?: string
  workspaceRootName?: string
  maxRounds: number
  maxParallelWorkers: number
  sharedMemoryScopes: Array<'group' | 'project' | 'channel'>
  visibility: 'summary_only' | 'expandable_internal_transcript'
  createdAt: string
  updatedAt: string
  online?: import('./shared/agent-workspace-types.js').OnlineGroupLink
}

interface AgentGroupTranscriptToolCall {
  name: string
  summary: string
  status: 'completed' | 'failed'
}

interface AgentGroupTranscriptEntry {
  id: string
  round: number
  agentId: string
  agentName: string
  content: string
  toolCalls?: AgentGroupTranscriptToolCall[]
  peerMessages?: Array<{ toAgentName: string; request: string; response: string }>
  directReply?: boolean
  boardFields?: SharedBoardUpdate['field'][]
}

interface AgentGroupTranscript {
  groupId: string
  groupName: string
  request: string
  visibility: AgentGroupDefinition['visibility']
  roundCount: number
  entryCount: number
  summary: string
  entries: AgentGroupTranscriptEntry[]
}

interface AgentGroupProgressStep {
  at: string
  stage: string
  detail?: string
}

interface AgentGroupProgressItem {
  id: string
  agentId: string
  agentName: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  currentRound: number
  completedRounds: number
  totalRounds: number
  stage: string
  detail?: string
  summary?: string
  updatedAt: string
  progress: AgentGroupProgressStep[]
}

interface AgentGroupProgressSnapshot {
  groupId: string
  groupName: string
  request: string
  status: 'running' | 'completed' | 'failed'
  activeRound: number
  totalRounds: number
  maxParallelWorkers: number
  queuedCount: number
  runningCount: number
  completedCount: number
  failedCount: number
  items: AgentGroupProgressItem[]
}

interface AgentSidechatSession {
  id: string
  groupId: string
  groupName: string
  agentId: string
  agentName: string
  mode: 'user_targeted' | 'coordinator_assigned' | 'group_deliberation' | 'peer_message' | 'direct_reply'
  initiatedByName: string
  reportToName: string
  request: string
  response: string
  status: 'running' | 'completed' | 'failed'
  round: number
  updatedAt: string
  error?: string
  progress: AgentGroupProgressStep[]
}

interface AgentGroupMessage {
  id: string
  kind?: 'handoff'
  groupId: string
  fromAgentId: string
  fromAgentName: string
  toAgentId: string
  toAgentName: string
  request: string
  response: string
  status: 'pending' | 'completed' | 'failed' | 'timeout' | 'rejected'
  round: number
  createdAt: string
  resolvedAt?: string
  error?: string
}

interface SharedBoardTask {
  id: string
  title: string
  ownerAgentId?: string
  status: 'todo' | 'running' | 'blocked' | 'done'
  summary?: string
}

interface SharedBoard {
  goal: string
  assumptions: string[]
  tasks: SharedBoardTask[]
  decisions: string[]
  evidenceRefs: string[]
  openQuestions: string[]
}

interface SharedBoardUpdate {
  id: string
  groupId: string
  agentId: string
  agentName: string
  field: 'goal' | 'assumptions' | 'tasks' | 'decisions' | 'evidenceRefs' | 'openQuestions'
  op: 'set' | 'add' | 'update' | 'remove'
  payload: unknown
  reason?: string
  at: string
}

interface SharedBoardSnapshot {
  groupId: string
  groupName: string
  board: SharedBoard
  recentUpdates: SharedBoardUpdate[]
  updatedAt: string
}

interface AgentGroupDirectReply {
  id: string
  groupId: string
  groupName: string
  agentId: string
  agentName: string
  content: string
  round: number
  endorsed: boolean
  at: string
}

interface AgentGroupUserInjection {
  id: string
  groupId: string
  groupName: string
  content: string
  targetAgentIds: string[]
  round: number
  at: string
}

interface MemorySearchScope {
  scopeType: AgentMemoryScope
  scopeId: string
}

type MemoryEntry = import('./shared/agent-workspace-types.js').MemoryEntry

type MemoryEntryStatus = 'active' | 'pending_confirmation' | 'superseded' | 'deleted'

type MemorySensitivity = 'normal' | 'sensitive'

type EmbeddingDistanceMetric = 'cosine' | 'dot' | 'l2'

interface ProviderEmbeddingModel {
  id: string
  dimensions?: number
  maxInputTokens?: number
  distance?: EmbeddingDistanceMetric
  normalized?: boolean
  queryPrefix?: string
  documentPrefix?: string
  enabled?: boolean
}

interface MemoryEmbeddingSettings {
  enabled: boolean
  cliQueries?: boolean
  providerId?: string
  modelId?: string
}

interface MemoryCompactionSettings {
  providerId?: string
  modelId?: string
}

interface EmbeddingGenerationInfo {
  id: string
  providerId: string
  modelId: string
  modelRevision?: string
  dimensions: number
  distanceMetric: EmbeddingDistanceMetric
  normalized: boolean
  preprocessVersion: string
  indexPath: string
  status: 'building' | 'active' | 'retired' | 'failed'
  totalDocuments: number
  indexedDocuments: number
  failedDocuments: number
  createdAt: string
  activatedAt?: string
}


interface ConnectorDefinition {
  id: ConnectorType
  name: string
  description: string
  supportsThreads: boolean
  supportsMentions: boolean
  supportsAttachments: boolean
  incomingWebhookPath: string
  credentialFields: Array<{
    key: keyof Pick<ChannelBinding, 'incomingSecret' | 'outgoingWebhookUrl' | 'appId' | 'appSecret' | 'verificationToken' | 'encryptKey' | 'botUserId'>
    label: string
    secret?: boolean
    placeholder?: string
  }>
}

interface ChannelBinding {
  id: string
  connectorType: ConnectorType
  name?: string
  externalChannelId: string
  externalThreadId?: string
  boundConversationId?: string
  boundGroupId?: string
  defaultAgentId?: string
  targetProjectId?: string | null
  incomingSecret?: string
  outgoingWebhookUrl?: string
  appId?: string
  appSecret?: string
  verificationToken?: string
  encryptKey?: string
  botUserId?: string
  autoReply: boolean
  requireApprovalForRiskyTools: boolean
  createdAt: string
  updatedAt: string
}

interface ToolProgressEntry {
  stage: string
  detail?: string
}

type TodoStatus = 'not-started' | 'in-progress' | 'completed'

interface TodoItem {
  id: number
  title: string
  status: TodoStatus
}

interface ToolRun {
  subagents?: SubagentTask[]
  media?: import('./shared/generated-media.js').GeneratedMedia[]
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  progress: ToolProgressEntry[]
}

type WebSearchResultItem = import('./shared/web-search.js').WebSearchResultItem

interface WebFetchResultEntry {
  url: string
  final_url?: string
  ok: boolean
  status?: number
  status_text?: string
  content_type?: string
  title?: string
  description?: string
  content: string
  excerpt_strategy?: 'query_snippets' | 'leading_text'
  query_snippets?: string[]
  query_match_count?: number
  truncated: boolean
  fetched_at: string
  error?: string
}

type ChatMessageBlock = import('./renderer/components/chat/types').ChatMessageBlock

interface ConversationData extends ConversationSummary {
  messages: Array<{
    role: string
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>
    id?: string
    thinking?: string
    speakerName?: string
    speakerIcon?: string
    roomReplyStatus?: import('./shared/agent-workspace-types.js').RoomReplyStatus
    modelLabel?: string
    turnDurationMs?: number
    toolRuns?: ToolRun[]
    blocks?: ChatMessageBlock[]
  }>
  documentWorkspace?: ConversationDocumentWorkspaceState
  folderWorkspace?: ConversationFolderWorkspaceState
  workspace?: ConversationWorkspaceState
}

interface AIProviderConfig {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  catalogAccessKeyId?: string
  catalogSecretAccessKey?: string
  catalogEdition?: 'personal' | 'enterprise'
  apiProtocol?: '' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`
  detectedApiProtocol?: 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`
  models: string[]
  modelOrder?: string[]
  embeddingModels?: import('./shared/agent-workspace-types.js').ProviderEmbeddingModel[]
  modelCalibrations?: Record<string, import('./shared/model-calibration.js').ModelCalibration>
  modelContextWindows?: Record<string, number>
  modelCapabilities?: Record<string, import('./shared/generation-models.js').GenerationCapabilities & {
    /** Reasoning effort values the gateway declares this model accepts. */
    reasoningEfforts?: string[]
    defaultReasoningEffort?: string
    /** User-chosen default reasoning strength for this model. */
    reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
    /** Levels the user allows for this model (multi-pick in settings). */
    allowedReasoningEfforts?: string[]
    persistentReasoning?: boolean
  }>
  videoAdapter?: import('./shared/generation-models.js').VideoGenerationAdapter
  audioAdapter?: import('./shared/generation-models.js').AudioGenerationAdapter
  activeModel: string
  enableThinking?: boolean
  temperature?: number
  templateId?: string
  links?: import('./shared/provider-templates.js').ProviderTemplateLinks
}

interface AIProvidersConfig {
  providers: AIProviderConfig[]
  activeProviderId: string
  enabledProviderIds: string[]
}

interface PluginConfigSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'enum'
  title?: string
  description?: string
  default?: unknown
  enum?: unknown[]
  minimum?: number
  maximum?: number
}

interface PluginConfigSchema {
  type: 'object'
  properties: Record<string, PluginConfigSchemaProperty>
  required?: string[]
  [key: string]: unknown
}

interface PluginSummary {
  id: string
  name: string
  version: string
  description: string
  kind: string
  capabilities: string[]
  luaApiVersion: number
  enabled: boolean
  source: string
  configSchema?: PluginConfigSchema | null
  config: Record<string, unknown>
  dir: string
  error?: string
}

interface PluginFile {
  path: string
  content: string
  size: number
}

interface PluginDetail extends PluginSummary {
  manifest: Record<string, unknown>
  files: PluginFile[]
}

interface PluginLogEntry {
  ts: number
  level: string
  message: string
}

interface PluginCheck {
  name: string
  ok: boolean
  message?: string
}

interface PluginTestUsage {
  inputTokens: number
  outputTokens: number
}

interface PluginTestResult {
  ok: boolean
  checks: PluginCheck[]
  errors: string[]
  reply?: string
  usage?: PluginTestUsage
}

interface PluginValidation {
  ok: boolean
  errors: string[]
}

interface PluginSaveInput {
  manifest: Record<string, unknown>
  files: Record<string, string>
  source?: 'ai' | 'manual' | 'import'
}

interface PluginTestInput {
  id: string
  mode?: 'offline' | 'live'
  providerId?: string
  model?: string
}

interface LaunchpadFolderLayout {
  id: string
  name: string
  projectIds: string[]
}

interface LaunchpadLayout {
  folders: LaunchpadFolderLayout[]
  topLevelOrder: string[]
}

interface WebAppShortcut {
  id: string
  kind: 'web'
  type: 'browser'
  name: string
  url: string
  icon?: string
  createdAt: string
  updatedAt: string
}

interface PinnedDockApp {
  id: string
  kind: 'project' | 'browser'
  name: string
  type?: string
  icon?: string
  url?: string
  addedAt: string
}

type ThemePreference = 'system' | 'light' | 'dark'
type ThemePalette = import('./shared/theme-palette.js').ThemePalette
type LanguagePreference = 'zh-CN' | 'en-US' | 'system'
type AIExecutionAuthMode = import('./shared/conversation-metadata.js').AIExecutionAuthMode

type AIExecutionPreferences = import('./shared/ai-execution-preferences.js').AIExecutionPreferences

interface ChatFontPreferences {
  fontFamily: string
  fontSize: number
}

interface CostSettings {
  modelPricing: Array<{
    model: string
    inputPerMillion: number
    outputPerMillion: number
    cacheReadPerMillion: number
  }>
  budgetLimit: number | null
}

type MCPTransportType = 'stdio' | 'streamable-http' | 'sse'

interface MCPServerConfig {
  id: string
  name: string
  enabled: boolean
  transport: MCPTransportType
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  url: string
  headers: Record<string, string>
  timeoutMs: number
}

interface MCPToolSummary {
  name: string
  localName: string
  description: string
  inputSchema: Record<string, unknown>
}

interface MCPResourceSummary {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

interface MCPPromptSummary {
  name: string
  description: string
  arguments: Array<{
    name: string
    description?: string
    required?: boolean
  }>
}

interface MCPServerSnapshot {
  id: string
  name: string
  enabled: boolean
  transport: MCPTransportType
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  error?: string
  updatedAt: string | null
  tools: MCPToolSummary[]
  resources: MCPResourceSummary[]
  prompts: MCPPromptSummary[]
  skills?: import('./shared/skill-types.js').MCPSkillSummary[]
  skillsError?: string
  capabilities: {
    skills?: boolean
    tools: boolean
    resources: boolean
    prompts: boolean
  }
}

interface MCPStateSnapshot {
  servers: MCPServerSnapshot[]
  updatedAt: string
}

interface AILogConversationSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  sessionCount: number
  lastStatus?: 'running' | 'completed' | 'failed' | 'stopped'
  errorCount: number
}

interface AILogConversation {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  sessions: Array<{
    id: string
    startedAt: string
    updatedAt: string
    finishedAt?: string
    status: 'running' | 'completed' | 'failed' | 'stopped'
    providerId?: string
    modelId?: string
    authMode?: AIExecutionAuthMode
    targetProjectId?: string | null
    uploadedMessages: Array<{
      role: string
      content: MessageContent
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
      tool_call_id?: string
      reasoning_content?: string
    }>
    providerCalls: unknown[]
    toolExecutions: unknown[]
    errors: unknown[]
    finalAssistantMessage?: {
      role: string
      content: MessageContent
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
      tool_call_id?: string
      reasoning_content?: string
    }
  }>
}

interface ServiceEntry {
  projectId: string
  name: string
  port: number
  status: string
  pid?: number
  startedAt?: string
  framework?: string
  restartPolicy: 'always' | 'on-failure' | 'never'
  restartCount: number
}

interface SystemStatusSnapshot {
  fetchedAt: string
  refreshIntervalMs: number
  cacheAgeMs: number
  host: {
    platform: string
    release: string
    arch: string
    uptimeSeconds: number
    nodeVersion: string
    electronVersion: string | null
  }
  summary: {
    status: 'ok' | 'busy' | 'degraded'
    hostUptimeSeconds: number
    runningProjectCount: number
    trackedProjectProcessCount: number
    totalServiceCount: number
    crashedServiceCount: number
    cpuUsagePercent: number | null
    memoryUsagePercent: number
  }
  cpu: {
    model: string
    cores: number
    architecture: string
    loadAverage: number[]
    usagePercent: number | null
    sampleWindowMs: number | null
  }
  memory: {
    totalBytes: number
    freeBytes: number
    usedBytes: number
    usagePercent: number
    processRssBytes: number
    processHeapUsedBytes: number
    processHeapTotalBytes: number
    processExternalBytes: number
  }
  gpu: {
    status: 'hardware' | 'software' | 'disabled' | 'unavailable'
    primaryDevice: string
    secondaryDevices: string[]
    featureStatus: Record<string, string>
  }
  currentProcess: {
    pid: number
    uptimeSeconds: number
    platform: string
    arch: string
    memory: {
      rssBytes: number
      heapUsedBytes: number
      heapTotalBytes: number
      externalBytes: number
    }
  }
  projectProcesses: Array<{
    projectId: string
    status: string
    port?: number
    pid?: number
    startedAt?: string
    uptimeSeconds?: number
    exitCode?: number | null
    error?: string
  }>
  services: {
    services: ServiceEntry[]
    totalRunning: number
    totalStopped: number
    totalCrashed: number
  }
}

interface ProjectLanUrlInfo {
  projectPort: number | null
  lanUrl: string | null
  proxyUrl: string
  localProxyUrl: string
  lanIp: string
}

type MessageContent = string | Array<{
  type: string
  text?: string
  image_url?: { url: string }
  thinking?: string
  signature?: string
  data?: string
}>

interface ManagedProcessInfo {
  projectId: string
  projectName: string
  status: string
  pid?: number
  port?: number
  startedAt?: string
  uptimeSeconds?: number
  memoryRssBytes?: number
  exitCode?: number | null
  error?: string
}

interface OrphanProcessInfo {
  pid: number
  name: string
  memoryRssBytes: number
  commandLine: string
  listeningPort?: number
}

interface ProcessManagerSnapshot {
  managed: ManagedProcessInfo[]
  orphans: OrphanProcessInfo[]
  fetchedAt: string
}

type SkillInfo = import('./shared/skill-types.js').SkillInfo
type SkillImportResult = import('./shared/skill-types.js').SkillImportResult

type ScheduledTaskStatus = 'idle' | 'running' | 'retrying' | 'completed' | 'failed'
type ScheduledTaskRunStatus = 'running' | 'retrying' | 'completed' | 'failed'
type ScheduledTaskTrigger = 'manual' | 'schedule'

type ScheduledTaskProgressEntry = import('./shared/scheduled-task-trace.js').ScheduledTaskProgressEntry
type ScheduledTaskPermission = import('./shared/scheduled-task-permission.js').ScheduledTaskPermission

interface ScheduledTaskRetryPolicy {
  maxRetries: number
  retryDelayMinutes: number
}

type ScheduledTaskSchedule =
  | {
    kind: 'once'
    runAt: string
  }
  | {
    kind: 'interval'
    everyMinutes: number
    startAt?: string
  }
  | {
    kind: 'daily'
    timeOfDay: string
  }
  | {
    kind: 'weekly'
    weekdays: number[]
    timeOfDay: string
  }
  | {
    kind: 'dates'
    dates: string[]
  }

interface ScheduledTaskDefinition {
  id: string
  title: string
  enabled: boolean
  hidden?: boolean
  createdBy: 'manual' | 'ai'
  prompt: string
  schedule: ScheduledTaskSchedule
  providerId?: string | null
  modelId?: string | null
  selectedSkillIds: string[]
  selectedMcpServerIds: string[]
  readOnlyWorkspaceRoots?: string[]
  workspaceRoot?: string | null
  toolPolicy?: 'standard' | 'autoApprove'
  retryPolicy: ScheduledTaskRetryPolicy
  createdAt: string
  updatedAt: string
  nextRunAt?: string | null
  retryScheduledAt?: string | null
  lastRunAt?: string | null
  lastStatus?: ScheduledTaskStatus
  lastReportId?: string | null
}

interface ScheduledTaskRunReport {
  id: string
  taskId: string
  taskTitle: string
  trigger: ScheduledTaskTrigger
  status: ScheduledTaskRunStatus
  scheduledFor?: string | null
  startedAt: string
  finishedAt?: string | null
  attempt: number
  prompt: string
  summary: string
  resultText?: string
  /** 完整 assistant 输出（含正文交付物）；仅 Rust 调度执行的报告携带。 */
  outputText?: string
  thinkingText?: string
  error?: string
  progress: ScheduledTaskProgressEntry[]
  providerId?: string | null
  modelId?: string | null
  selectedSkillIds: string[]
  selectedMcpServerIds: string[]
  retryScheduledAt?: string | null
  createdAt: string
  updatedAt: string
}

// Document types (renderer-side DTOs)
type DocumentFileType = 'pdf' | 'xlsx' | 'docx' | 'pptx' | 'md' | 'txt' | 'csv' | 'tsv' | 'image' | 'unknown'

interface DocumentRenderPreviewDTO {
  kind: 'pdf' | 'html' | 'markdown' | 'image' | 'structured' | 'workbook'
  sheets?: import('./shared/workbook-page.js').WorkbookSheet[]
  source: 'original' | 'generated' | 'fallback'
  status: 'ready' | 'unavailable'
  mimeType?: string
  assetPath?: string
  inlineContent?: string
  error?: string
  generatedAt: string
}

interface DocumentNodeDTO {
  id: string
  type: 'heading' | 'paragraph' | 'table' | 'table_row' | 'slide' | 'page' | 'sheet' | 'image_placeholder' | 'list_item'
  text: string
  level: number
  pageIndex: number
  children?: DocumentNodeDTO[]
  meta?: Record<string, unknown>
}

interface DocumentArtifactDTO {
  id: string
  filePath: string
  fileName: string
  fileSize: number
  fileType: DocumentFileType
  plainText: string
  excerptOnly?: boolean
  sourceSha256?: string
  nodes: DocumentNodeDTO[]
  render?: DocumentRenderPreviewDTO
  importedAt: string
  ephemeral?: boolean
}

interface DocumentSelectionDTO {
  id: string
  artifactId: string
  nodeIds: string[]
  label: string
  color: string
  excerpt?: string
  createdAt: string
}

interface DocumentSummaryDTO {
  id: string
  filePath: string
  fileName: string
  fileType: DocumentFileType
  fileSize: number
  nodeCount: number
  selectionCount: number
  importedAt: string
}

interface DocumentDraftChangeDTO {
  sheet?: string
  address?: string
  kind: 'insert' | 'delete' | 'modify'
  pageIndex?: number
  /** 变更处摘要（≤60 字符），列表展示与定位用 */
  anchor?: string
  before?: string
  after?: string
  /** ops 草稿：目标段落/页内索引（渲染层定位辅助） */
  opIndex?: number
  headingLevel?: number
  image?: string
}

interface DocumentDraftChangesDTO {
  items: DocumentDraftChangeDTO[]
  counts: { added: number; removed: number; modified: number; total: number }
  truncated: boolean
}

interface DocumentDraftPayloadDTO {
  manual?: boolean
  artifactId: string
  filePath: string
  draftPath: string
  fileType: string
  sourceSha256: string
  createdAt: string
  changes?: DocumentDraftChangesDTO | null
  /** 模型自述的修改说明（仅展示） */
  summary?: string | null
  /** 全文重建将丢失的媒体统计；ops 草稿为 null */
  dataLossRisk?: { mediaCount: number } | null
}

interface DocumentFileChangedDTO {
  filePath: string
  mtimeMs: number
  size: number
}

type BrowserControlAPI = import('./shared/browser-control.js').BrowserControlAPI
interface ElectronAPI extends BrowserControlAPI {
  readonly hasNativeWindowMaterial: boolean
  desktopNotifications: import('./shared/desktop-notifications.js').DesktopNotificationsAPI
  discoverLocalAgents: () => Promise<LocalAgentProfile[]>
  getLocalCliModels: (agentId: string, groupId?: string) => Promise<import('./shared/local-agent-types.js').LocalCliModelCatalog | null>
  getRoomLocalWorkspace: (groupId: string, taskDirectory?: string | null, projectId?: string | null) => Promise<RoomLocalWorkspace>
  setRoomLocalWorkspace: (groupId: string, workspaceRoot: string, workspaceRootName?: string) => Promise<AgentGroupDefinition>
  joinLocalAgentGroup: (agentId: string, groupId: string) => Promise<{ agent: AgentDefinition; group: AgentGroupDefinition }>
  inviteRoomLocalWorker: (agentId: string, groupId: string, options: RoomLocalWorkerOptions) => Promise<{ worker: RoomLocalWorker; group: AgentGroupDefinition }>
  removeRoomLocalWorker: (groupId: string, workerId: string) => Promise<{ group: AgentGroupDefinition; removed: boolean }>
  updateRoomLocalWorker: (groupId: string, workerId: string, options: RoomLocalWorkerOptions) => Promise<AgentGroupDefinition>
  listLocalAgentSessions: (agentId: string, workspaceRoot: string) => Promise<LocalAgentSessionSummary[]>
  resumeLocalAgentInGroup: (agentId: string, groupId: string, sessionId: string, workspaceRoot: string) => Promise<{ agent: AgentDefinition; group: AgentGroupDefinition }>
  // AI
  chat: (messages: Array<{ role: string; content: MessageContent }>, providerId?: string, modelId?: string, reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra', agentId?: string, groupId?: string, channelBindingId?: string, targetProjectId?: string, activePageContext?: ActivePageAutomationContext, folderWorkspaceRoot?: string) => Promise<{ role: string; content: MessageContent }>
  onConversationEdit: (callback: (edit: import('./shared/conversation-task.js').ConversationEdit) => void) => () => void
  onConversationTask: (callback: (task: import('./shared/conversation-task.js').ConversationTask) => void) => () => void
  resolveConversationTask: (receipt: import('./shared/conversation-task.js').ConversationTaskReceipt) => void
  chatStream: (messages: Array<{ role: string; content: MessageContent }>, sessionId: string, conversationId?: string, providerId?: string, modelId?: string, targetProjectId?: string, authMode?: AIExecutionAuthMode, reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra', agentId?: string, groupId?: string, channelBindingId?: string, activePageContext?: ActivePageAutomationContext, temperature?: number, folderWorkspaceRoot?: FolderWorkspaceBinding, computerUseEnabled?: boolean, activeTerminalContext?: ActiveTerminalContext, activeCodeContext?: ActiveCodeViewContext, codingWorkspaceRoot?: string, persistentReasoning?: boolean, approvalIntent?: string, sideChat?: boolean, activeLightAppId?: string, turn?: import('./shared/subagents.js').TeamTurn, documentPaths?: string[]) => Promise<ChatStreamResult>
  teams: import('./shared/team.js').TeamAPI
  updateChatSessionAuthMode: (sessionId: string, authMode: AIExecutionAuthMode) => Promise<{ ok: boolean; updated: boolean }>
  controlSubagent: (sessionId: string, taskId: string, action: SubagentAction) => Promise<boolean>
  steerChatStream: (sessionId: string, text: string) => Promise<{ queued: boolean }>
  stopChatStream: (sessionId: string) => Promise<{ ok: boolean; stopped: boolean }>
  injectGroupClarification: (sessionId: string, groupId: string, content: string, targetAgentIds?: string[]) => Promise<{ ok: boolean; injected: boolean; injection?: AgentGroupUserInjection; error?: string }>
  onStreamEvent: (sessionId: string, callback: (event: StreamEvent) => void) => () => void
  onPageAutomationRequest: (callback: (payload: PageAutomationRequestEnvelope) => void) => () => void
  onBrowserPageContextMenu: (callback: (payload: BrowserPageContextMenuPayload) => void) => () => void
  respondPageAutomationRequest: (payload: PageAutomationResponseEnvelope) => void
  captureBrowserPageScreenshot: (request: BrowserPageScreenshotRequest) => Promise<BrowserPageScreenshotResult>
  dispatchBrowserPageKey: (request: BrowserPageKeyDispatchRequest) => Promise<BrowserPageKeyDispatchResult>
  getBrowserPageNetworkLog: (webContentsId: number, limit?: number) => Promise<BrowserAutomationNetworkEntry[]>
  emulateBrowserPage: (request: BrowserPageEmulationRequest) => Promise<BrowserPageEmulationResult>
  setBrowserPageTheme: (request: BrowserPageThemeRequest) => Promise<BrowserPageThemeResult>
  getAboutInfo: () => Promise<AppAboutInfo>
  getAppUpdateState: () => Promise<AppUpdateState>
  getAppUpdateConfig: () => Promise<AppUpdateConfig>
  checkAppUpdate: (options?: { channel?: AppUpdateChannel }) => Promise<AppUpdateState>
  saveAppUpdateConfig: (config: AppUpdateConfig) => Promise<{ success: boolean; config: AppUpdateConfig }>
  downloadAppUpdate: () => Promise<AppUpdateState>
  installAppUpdate: () => Promise<{ success: boolean; state: AppUpdateState; error?: string }>
  openAppUpdateWebsite: (kind: AppUpdateWebsiteKind) => Promise<{ success: boolean; error?: string }>
  onAppUpdateStateChanged: (callback: (state: AppUpdateState) => void) => () => void

  // Conversations
  listConversations: () => Promise<ConversationSummary[]>
  listConversationTasks: () => Promise<import('./shared/conversation-task.js').ConversationTaskSummary[]>
  getCompanionBriefContext: (request: import('./shared/companion-brief.js').BriefContextRequest) => Promise<import('./shared/companion-brief.js').BriefContext>
  getConversation: (id: string) => Promise<ConversationData | null>
  saveConversation: (conversation: ConversationData, version?: import('./shared/conversation-task.js').ConversationVersion) => Promise<{ success: boolean; summary?: ConversationSummary }>
  updateConversationMetadata: (id: string, patch: ConversationMetadataPatch) => Promise<{ success: boolean; summary: ConversationSummary | null }>
  renameConversation: (id: string, title: string) => Promise<{ success: boolean }>
  deleteConversation: (id: string, source?: 'storage') => Promise<boolean>
  listAgents: () => Promise<AgentDefinition[]>
  listAgentToolDefinitions: () => Promise<Array<{ name: string; description: string }>>
  applications: {
    list: (query?: { appId?: string; source?: string; availableOnly?: boolean }) => Promise<{ apps: ApplicationRecord[] }>
    get: (appId: string) => Promise<ApplicationRecord | null>
    setEnabled: (appId: string, enabled: boolean) => Promise<unknown>
    refresh: (appId?: string) => Promise<unknown>
    grants: {
      list: (appId?: string) => Promise<{ grants: ApplicationGrant[] }>
      save: (grant: ApplicationGrantInput) => Promise<unknown>
      revoke: (grantId: string) => Promise<unknown>
    }
    audit: {
      list: (options?: { appId?: string; limit?: number }) => Promise<{ audits: ApplicationCallAudit[] }>
    }
  }
  lightapps: import('./shared/lightapps.js').LightAppAPI
  getAgent: (id: string) => Promise<AgentDefinition | null>
  saveAgent: (agent: Partial<AgentDefinition>) => Promise<AgentDefinition>
  deleteAgent: (id: string) => Promise<boolean>
  listAgentGroups: () => Promise<AgentGroupDefinition[]>
  getAgentGroup: (id: string) => Promise<AgentGroupDefinition | null>
  saveAgentGroup: (group: Partial<AgentGroupDefinition>) => Promise<AgentGroupDefinition>
  deleteAgentGroup: (id: string) => Promise<boolean>
  previewServerInvite: (link: string) => Promise<import('./shared/relay-types.js').ServerInvitePreview>
  redeemServerInvite: (link: string, groupId: string) => Promise<{ groupId: string; peerId: string; name: string }>
  getRelayStatus: () => Promise<RelayStatus>
  configureRelay: (config: RelayConfig) => Promise<RelayStatus>
  connect: import('./shared/connect.js').ConnectCall
  onConnectChanged: import('./shared/connect.js').OnConnectChanged
  getOnlineGroupState: () => Promise<OnlineGroupState>
  getOnlineGroup: (groupId: string) => Promise<{ group: OnlineGroup; identity: OnlineGroupIdentity }>
  saveOnlineGroupIdentity: (identity: Partial<Pick<OnlineGroupIdentity, 'displayName' | 'role' | 'avatar' | 'background' | 'tags' | 'discoveryEnabled' | 'advertiseGroups'>>) => Promise<OnlineGroupState>
  refreshOnlineGroups: () => Promise<OnlineGroupState>
  /** Takes a discovered instance's changed certificate as the one to know it by from now on. The state returned says what happened in `trustOutcome`. */
  trustOnlineGroupPeer: (peerId: string) => Promise<OnlineGroupState>
  manageTaskSharing: import('./shared/task-sharing.js').ManageTaskSharing
  /** Says this instance knows a device: its “新设备” / “身份已变更” mark goes away. */
  acknowledgeOnlineGroupPeer: (peerId: string) => Promise<OnlineGroupState>
  createOnlineGroup: (input: { name: string; icon?: string; description?: string; role?: string; invitePeerIds?: string[]; joinPolicy?: string }) => Promise<OnlineGroup>
  updateOnlineGroup: (groupId: string, input: { name?: string; icon?: string; description?: string; joinPolicy?: string }) => Promise<OnlineGroup>
  inviteOnlineGroupPeers: (groupId: string, peerIds: string[], role?: string) => Promise<{ invited: number; errors: string[] }>
  requestJoinOnlineGroup: (peerId: string, groupId: string, role?: string) => Promise<OnlineGroupJoinResult>
  setOnlineGroupMemberAccessRole: (groupId: string, memberPeerId: string, accessRole: 'admin' | 'member') => Promise<OnlineGroupState>
  acceptOnlineGroupInvitation: (invitationId: string, role?: string) => Promise<OnlineGroup>
  declineOnlineGroupInvitation: (invitationId: string) => Promise<OnlineGroupState>
  decideOnlineGroupJoinRequest: (requestId: string, approved: boolean) => Promise<OnlineGroupState>
  /**
   * `name` is what the Agent is called in this group, and so what an `@` names
   * it by. It is refused if somebody in the group goes by it already; left
   * out, the Agent goes by the name it has on this machine.
   */
  addOnlineGroupAgent: (groupId: string, agentId: string, role?: string, description?: string, name?: string, options?: import('./shared/local-agent-types.js').LocalCliRunOptions) => Promise<OnlineGroup>
  getOnlineGroupAgentSettings: (groupId: string, memberId: string) => Promise<import('./shared/online-group-types.js').OnlineGroupAgentSettings>
  updateOnlineGroupAgent: (groupId: string, memberId: string, name: string, description: string, options?: import('./shared/local-agent-types.js').LocalCliRunOptions) => Promise<OnlineGroup>
  setOnlineGroupAgentGrants: (groupId: string, memberId: string, peerIds: string[]) => Promise<string[]>
  /** Which group's chat is open and being looked at; null for none. Opening a group clears its "@me" mark. */
  setOnlineGroupViewed: (groupId: string | null) => Promise<void>
  getOnlineGroupMessageReminders: (groupId: string) => Promise<boolean>
  saveOnlineGroupMessageReminders: (groupId: string, enabled: boolean) => Promise<void>
  onOnlineGroupOpenRequested: (callback: (groupId: string) => void) => () => void
  removeOnlineGroupAgent: (groupId: string, memberId: string) => Promise<OnlineGroup>
  sendOnlineGroupMessage: (groupId: string, content: string, files?: OnlineGroupFileInput[], options?: OnlineGroupSendOptions) => Promise<OnlineGroupSendResult>
  syncOnlineGroup: (groupId: string) => Promise<OnlineGroup>
  decideOnlineGroupDelegation: (groupId: string, delegationId: string, approved: boolean) => Promise<OnlineGroup>
  runOnlineGroupAgentMessage: (groupId: string, agentMemberId: string, prompt: string) => Promise<OnlineGroupSendResult>
  setOnlineGroupMessageReaction: (groupId: string, messageId: string, emoji: string, active: boolean) => Promise<{ok: boolean; deliveryErrors: number}>
  markOnlineGroupMessagesRead: (groupId: string, messageIds: string[]) => Promise<{ ok: boolean }>
  readOnlineGroupAttachment: (groupId: string, attachmentId: string) => Promise<{ name: string; mimeType: string; dataBase64: string }>
  readOnlineGroupFile: (filePath: string, name?: string, mimeType?: string) => Promise<{ name: string; mimeType: string; size: number; dataBase64: string }>
  leaveOnlineGroup: (groupId: string) => Promise<boolean>
  deleteOnlineGroup: (groupId: string) => Promise<boolean>
  onOnlineGroupsChanged: (callback: (event: OnlineGroupChangeEvent) => void) => () => void
  onAgentWorkspaceChanged: (callback: (event: { entity: 'agent' | 'group' | 'binding'; action: string; id?: string }) => void) => () => void
  listImConnectors: () => Promise<ConnectorDefinition[]>
  listChannelBindings: () => Promise<ChannelBinding[]>
  getChannelBinding: (id: string) => Promise<ChannelBinding | null>
  saveChannelBinding: (binding: Partial<ChannelBinding>) => Promise<ChannelBinding>
  deleteChannelBinding: (id: string) => Promise<boolean>
  testChannelBinding: (id: string, text?: string) => Promise<{ ok: boolean; reply: string | null }>
  listMemory: (options?: { query?: string; scopes?: MemorySearchScope[]; memoryTypes?: MemoryType[]; limit?: number; scopeType?: AgentMemoryScope; scopeId?: string }) => Promise<MemoryEntry[]>
  saveMemory: (entry: Partial<MemoryEntry>) => Promise<MemoryEntry>
  pinMemory: (id: string, pinned: boolean) => Promise<boolean>
  deleteMemory: (id: string) => Promise<boolean>
  retryMemoryIndex: () => Promise<MemoryIndexStatus>
  getMemoryIndexStatus: () => Promise<MemoryIndexStatus>
  getMemoryLibrary: (limit: number) => Promise<MemoryLibrary>
  memoryPreferences: (patch?: MemoryPreferencesUpdate) => Promise<MemoryPreferences>
  conversationMemory: (conversationId: string, mode?: ConversationMemoryMode) => Promise<ConversationMemoryMode>
  conversationMemoryReview: (conversationId: string) => Promise<ConversationMemoryReview>
  getMemoryEmbeddingSettings: () => Promise<MemoryEmbeddingSettings>
  saveMemoryEmbeddingSettings: (settings: MemoryEmbeddingSettings) => Promise<MemoryEmbeddingSettings>
  getMemoryCompactionSettings: () => Promise<MemoryCompactionSettings>
  saveMemoryCompactionSettings: (settings: MemoryCompactionSettings) => Promise<MemoryCompactionSettings>
  organizeMemoryTraces: (request: TraceRequest) => Promise<TraceReport>
  compactMemory: () => Promise<MemoryCompactionResult>
  getMemoryCompactionStatus: () => Promise<MemoryCompactionStatus>
  onMemoryCompactionStatusChanged: (callback: (status: MemoryCompactionStatus) => void) => () => void
  saveImageToFile: (imageUrl: string, defaultName?: string) => Promise<{ success?: boolean; canceled?: boolean; filePath?: string }>
  saveMarkdownToFile: (markdown: string, defaultName?: string, artifactId?: string) => Promise<{ success?: boolean; canceled?: boolean; filePath?: string }>
  generateStudioImage: (req: ImageStudioGenerateRequest) => Promise<ImageStudioGenerateResponse>
  submitCreativeCanvasVideo: (request: CreativeCanvasVideoRequest) => Promise<CreativeCanvasVideoJob>
  listCreativeCanvasVideos: () => Promise<CreativeCanvasVideoJob[]>
  retryCreativeCanvasVideo: (id: string, repair?: CreativeCanvasVideoJob['repair']) => Promise<CreativeCanvasVideoJob>
  retryCreativeCanvasAudio: (id: string, repair?: import('./shared/creative-canvas-audio.js').CreativeCanvasAudioJob['repair']) => Promise<import('./shared/creative-canvas-audio.js').CreativeCanvasAudioAsset>
  generateCreativeCanvasAudio: (request: import('./shared/creative-canvas-audio.js').CreativeCanvasAudioRequest) => Promise<import('./shared/creative-canvas-audio.js').CreativeCanvasAudioAsset>
  listCreativeCanvasAudio: () => Promise<import('./shared/creative-canvas-audio.js').CreativeCanvasAudioLibrary>
  queryImageLibrary: (opts: ImageLibraryQuery) => Promise<ImageLibraryPage>
  getImageLibraryData: (id: string) => Promise<ImageLibraryData | null>
  deleteImageLibrary: (ids: string[]) => Promise<{ removed: number }>
  setImageLibraryFolder: (ids: string[], folder: string | undefined) => Promise<{ updated: number }>
  setImageLibraryTags: (id: string, tags: string[]) => Promise<{ ok: boolean }>
  listImageLibraryFolders: () => Promise<ImageLibraryFolderCard[]>
  createImageLibraryFolder: (name: string) => Promise<ImageLibraryFolderCard[]>
  exportImageLibraryFolder: (folderName: string) => Promise<{ success?: boolean; canceled?: boolean; filePath?: string; count?: number; error?: string }>
  exportSelectedLibraryImages: (ids: string[]) => Promise<{ success?: boolean; canceled?: boolean; filePath?: string; count?: number; failed?: number; error?: string }>
  listImageLibraryTags: () => Promise<string[]>
  renameImageLibraryFolder: (oldName: string, newName: string) => Promise<{ updated: number }>
  deleteImageLibraryFolder: (folderName: string) => Promise<{ updated: number }>
  onImageLibraryChanged: (callback: (payload: { source?: string }) => void) => () => void
  optimizeImagePrompt: (req: { providerId: string; model: string; prompt: string; isNegative?: boolean }) => Promise<{ ok: boolean; optimizedPrompt?: string; error?: string }>
  quickAsk: (req: import('./shared/quick-ask.js').QuickAskRequest) => Promise<import('./shared/quick-ask.js').QuickAskResult>
  requestCanvasText: import('@worldbase/creative-canvas/host-ui').CanvasServices['requestCanvasText']
  runCreativeCanvasAgent: import('@worldbase/creative-canvas/host-ui').CanvasServices['runCreativeCanvasAgent']
  onCanvasDelivery: (handle: import('@worldbase/creative-canvas/contracts/canvas-delivery').CanvasDeliveryHandler) => () => void
  stopCreativeCanvasAgent: import('@worldbase/creative-canvas/host-ui').CanvasServices['stopCreativeCanvasAgent']
  drainPendingStudioImageTasks: () => Promise<ImageStudioGenerateRequest[]>
  loadStudioImageTasks: () => Promise<ImageStudioTask[]>
  saveStudioImageTasks: (tasks: ImageStudioTask[]) => Promise<void>
  getUsageDaily: (from?: string, to?: string) => Promise<UsageRecord[]>
  getUsageSummary: (from?: string, to?: string) => Promise<UsageSummary[]>
  clearUsage: (beforeDate?: string) => Promise<{ removed: number }>
  onStudioImageTasksAdded: (callback: (payload: { count: number }) => void) => () => void
  getPathForFile: (file: File) => string
  stageChatAttachment: (file: File) => Promise<UploadedAttachmentResult>
  discardStagedChatAttachment: (id: string) => Promise<void>
  readUploadedAttachmentFile: (filePath: string) => Promise<UploadedAttachmentResult>
  readUploadedAttachmentBuffer: (payload: { fileName: string; fileType?: string; bytes: Uint8Array }) => Promise<UploadedAttachmentResult>
  readUploadedOfficeFile: (filePath: string) => Promise<UploadedAttachmentResult>

  // Projects
  listProjects: () => Promise<Array<Record<string, unknown>>>
  getProject: (projectId: string) => Promise<Record<string, unknown>>
  getFileTree: (projectId: string) => Promise<Array<Record<string, unknown>>>
  readFile: (projectId: string, filePath: string) => Promise<string>
  writeFile: (projectId: string, filePath: string, content: string) => Promise<{ success: boolean }>
  updateProjectAppearance: (projectId: string, updates: { name?: string; icon?: string }) => Promise<Record<string, unknown>>
  exportProjectPackage: (projectId: string) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; projectId?: string; projectName?: string; includedBuildArtifacts?: string[] }>
  importProjectPackage: () => Promise<{ success: boolean; canceled?: boolean; filePaths?: string[]; importedProjects?: Array<{ projectId: string; name: string; filePath: string }> }>
  importProjectPackageFromFile: (filePath: string) => Promise<{ success: boolean; filePath?: string; importedProject?: { projectId: string; name: string } }>
  openProjectFolder: (projectId: string) => Promise<{ success: boolean }>
  listProjectOpenTargets: () => Promise<Array<{ id: ProjectOpenTarget; icon?: string }>>
  openProjectDirectory: (rootPath: string, target: ProjectOpenTarget) => Promise<void>
  deleteProject: (projectId: string, source?: 'storage') => Promise<{ success: boolean }>
  onProjectChanged: (callback: (event: { action: string; projectId: string; port?: number }) => void) => () => void

  // Runtime
  startProject: (projectId: string) => Promise<Record<string, unknown>>
  stopProject: (projectId: string) => Promise<Record<string, unknown>>
  getProjectStatus: (projectId: string) => Promise<Record<string, unknown>>
  openProjectWindow: (projectId: string) => Promise<{ success: boolean; reused?: boolean; error?: string }>
  getOpenWindows: () => Promise<string[]>
  focusProjectWindow: (projectId: string) => Promise<{ success: boolean }>
  onProjectWindowClosed: (callback: (event: { projectId: string }) => void) => () => void
  onProjectOpenInShell: (callback: (event: { projectId: string; mode?: 'embed' | 'window' }) => void) => () => void
  onBrowserOpenUrlInDock: (callback: (event: { url: string; webContentsId?: number }) => void) => () => void
  onWorkspaceOpenTab: (callback: (event: WorkspaceOpenTabEvent) => void) => () => void
  onWorkspaceTabControl: (callback: (payload: WorkspaceTabControlRequestEnvelope) => void) => () => void
  resolveWorkspaceTabControl: (payload: WorkspaceTabControlResponseEnvelope) => void
  getSystemStatus: () => Promise<SystemStatusSnapshot>
  getStorageUsage: () => Promise<import('./shared/storage-management').StorageUsage>
  getStorageConversationDetails: (id: string) => Promise<import('./shared/storage-management').ConversationStorageDetails | null>
  cleanStorage: (targets: import('./shared/storage-management').CleanupTarget[]) => Promise<import('./shared/storage-management').StorageCleanupResult>
  openStorageFolder: (folder?: string) => Promise<void>
  getComputerUsePermissions: () => Promise<import('./shared/computer-use-permissions').ComputerUsePermissionStatus>
  refreshComputerUsePermissions: () => Promise<import('./shared/computer-use-permissions').ComputerUsePermissionStatus>
  requestComputerUsePermissions: (target?: import('./shared/computer-use-permissions').ComputerUsePermissionTarget) => Promise<{ granted: boolean }>
  startComputerUseAppDrag: () => void
  revealComputerUseApp: () => Promise<boolean>

  // Process management
  getProcessSnapshot: () => Promise<ProcessManagerSnapshot>
  restartManagedProcess: (projectId: string) => Promise<{ success: boolean; error?: string }>
  stopManagedProcess: (projectId: string) => Promise<{ success: boolean; error?: string }>
  forceKillManagedProcess: (projectId: string) => Promise<{ success: boolean; error?: string }>
  killOrphanProcess: (pid: number) => Promise<{ success: boolean; error?: string }>

  // LAN
  getLanInfo: () => Promise<{ port: number; addresses: string[]; baseUrl: string }>
  getProjectLanUrl: (projectId: string) => Promise<ProjectLanUrlInfo>

  // Data
  queryData: (projectId: string, sql: string) => Promise<Record<string, unknown>>
  getDataSummary: (projectId: string) => Promise<Record<string, unknown>>
  appDatabase: import('./shared/database-viewer.js').AppDatabaseAPI
  listAllDatabases: () => Promise<import('./shared/database-viewer.js').DatabaseInfo[]>
  queryTable: (projectId: string, tableName: string, page: number, pageSize: number) => Promise<{ rows: Record<string, unknown>[]; total: number }>
  getTableSchema: (projectId: string) => Promise<unknown[] | null>

  // Settings
  getAISettings: () => Promise<{ apiKey: string; baseUrl: string; model: string }>
  saveAISettings: (config: { apiKey: string; baseUrl: string; model: string }) => Promise<{ success: boolean }>
  getProviders: () => Promise<AIProvidersConfig>
  fetchProviderModels: (input: { providerId?: string; baseUrl: string; apiKey: string; apiProtocol?: '' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`; catalogAccessKeyId?: string; catalogSecretAccessKey?: string; catalogEdition?: 'personal' | 'enterprise' }) => Promise<{ models: string[]; modelMetadata?: Record<string, import('./main/settings/provider-model-service.js').ProviderModelMetadata> }>
  detectProviderProtocol: (input: { baseUrl: string; apiKey: string; model: string }) => Promise<{ protocol: 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}` | null; probes: Array<{ protocol: string; ok: boolean; error?: string }> }>
  saveProviders: (config: AIProvidersConfig) => Promise<{ success: boolean }>
  testEmbeddingModel: (input: { providerId: string; modelId: string }) => Promise<{ ok: boolean; dimensions?: number; latencyMs?: number; error?: string }>
  onProvidersChanged: (callback: (config: AIProvidersConfig) => void) => () => void
  onAppPreferencesChanged: (callback: (section: 'launcher' | null) => void) => () => void
  getThemePreference: () => Promise<ThemePreference>
  saveThemePreference: (preference: ThemePreference) => Promise<{ success: boolean }>
  getThemePalette: () => Promise<ThemePalette>
  saveThemePalette: (palette: ThemePalette) => Promise<{ success: boolean }>
  onThemePaletteChanged: (callback: (palette: ThemePalette) => void) => () => void
  getLocalePreference: () => Promise<LanguagePreference>
  saveLocalePreference: (preference: LanguagePreference) => Promise<{ success: boolean }>
  getAIExecutionPreferences: () => Promise<AIExecutionPreferences>
  saveAIExecutionPreferences: (preferences: AIExecutionPreferences) => Promise<{ success: boolean }>
  getCliInstallStatus: () => Promise<import('./shared/cli-install.js').CliInstallStatus>
  setCliInstalled: (enabled: boolean) => Promise<import('./shared/cli-install.js').CliInstallStatus>
  getPrivacyRedaction: () => Promise<import('./shared/privacy-redaction.js').PrivacyRedaction>
  savePrivacyRedaction: (enabled: boolean) => Promise<void>
  listPrivacyRedactions: () => Promise<import('./shared/privacy-redaction.js').RecentRedaction[]>
  revealPrivacyRedaction: (id: string) => Promise<string>
  clearPrivacyRedactions: () => Promise<void>
  getChatFontPreferences: () => Promise<ChatFontPreferences>
  saveChatFontPreferences: (preferences: ChatFontPreferences) => Promise<{ success: boolean }>
  getMcpServers: () => Promise<MCPServerConfig[]>
  saveMcpServers: (servers: MCPServerConfig[]) => Promise<{ success: boolean }>
  getMcpState: () => Promise<MCPStateSnapshot>
  lookupMcpSkill: (serverId: string, uri: string) => Promise<MCPServerSnapshot>
  refreshMcpServer: (serverId?: string) => Promise<MCPStateSnapshot | MCPServerSnapshot>
  disconnectMcpServer: (serverId: string) => Promise<MCPServerSnapshot>
  onMcpStateChanged: (callback: (state: MCPStateSnapshot) => void) => () => void
  listAILogConversations: () => Promise<AILogConversationSummary[]>
  getAILogConversation: (conversationId: string) => Promise<AILogConversation | null>
  deleteAILogConversation: (conversationId: string, source?: 'storage') => Promise<boolean>
  getCostSettings: () => Promise<CostSettings>
  saveCostSettings: (settings: CostSettings) => Promise<{ success: boolean }>
  exportAppConfig: () => Promise<{ success: boolean; canceled?: boolean; filePath?: string }>
  importAppConfig: () => Promise<{ success: boolean; canceled?: boolean; filePath?: string; importedAt?: string; requiresReload?: boolean }>
  getLaunchMode: (projectId: string) => Promise<'embed' | 'window'>
  saveLaunchMode: (projectId: string, mode: 'embed' | 'window') => Promise<{ success: boolean }>
  getLaunchpadLayout: () => Promise<LaunchpadLayout>
  saveLaunchpadLayout: (layout: LaunchpadLayout) => Promise<{ success: boolean }>
  getWebApps: () => Promise<WebAppShortcut[]>
  saveWebApps: (webApps: WebAppShortcut[]) => Promise<{ success: boolean }>
  getPinnedDockApps: () => Promise<PinnedDockApp[]>
  savePinnedDockApps: (apps: PinnedDockApp[]) => Promise<{ success: boolean }>
  listScheduledTasks: () => Promise<ScheduledTaskDefinition[]>
  saveScheduledTask: (task: ScheduledTaskDefinition) => Promise<ScheduledTaskDefinition>
  deleteScheduledTask: (taskId: string) => Promise<boolean>
  runScheduledTaskNow: (taskId: string) => Promise<ScheduledTaskRunReport>
  getScheduledTaskModelSettings: () => Promise<{ providerId: string | null; modelId: string | null; available: boolean }>
  setScheduledTaskModelSettings: (payload: { providerId?: string | null; modelId?: string | null }) => Promise<{ ok: boolean }>
  listScheduledTaskReports: (taskId?: string) => Promise<ScheduledTaskRunReport[]>
  getScheduledTaskReport: (reportId: string) => Promise<ScheduledTaskRunReport | null>
  onScheduledTasksChanged: (callback: (tasks: ScheduledTaskDefinition[]) => void) => () => void
  onScheduledTaskReportsChanged: (callback: (reports: ScheduledTaskRunReport[]) => void) => () => void
  onScheduledTaskReportRequested: (callback: (report: ScheduledTaskRunReport) => void) => () => void
  onScheduledTaskPermission: (callback: (card: ScheduledTaskPermission | null) => void) => () => void
  respondScheduledTaskPermission: (cardId: string, approved: boolean) => void
  listLongTermGoals: () => Promise<LongTermGoalDefinition[]>
  getLongTermGoalSnapshot: (goalId?: string) => Promise<LongTermGoalSnapshot>
  getBotHistoryPage: (goalId: string, before?: number) => Promise<{ snapshot: LongTermGoalSnapshot; next?: number }>
  saveLongTermGoal: (goal: LongTermGoalSaveInput) => Promise<LongTermGoalDefinition>
  renameLongTermGoal: (goalId: string, title: string) => Promise<LongTermGoalDefinition>
  setLongTermGoalStatus: (goalId: string, status: LongTermGoalDefinition['status']) => Promise<LongTermGoalDefinition>
  deleteLongTermGoal: (goalId: string) => Promise<boolean>
  deleteLongTermGoalMemory: (goalId: string, memoryId: string) => Promise<LongTermGoalSnapshot>
  runLongTermGoalNow: (goalId: string) => Promise<ScheduledTaskRunReport>
  compactLongTermGoalMemory: (goalId: string, streamId?: string) => Promise<LongTermGoalSnapshot>
  sendLongTermGoalMessage: (goalId: string, content: string, images?: string[]) => Promise<LongTermGoalMessageResult>
  stopLongTermGoalStream: (streamId: string) => Promise<boolean>
  streamLongTermGoalMessage: (goalId: string, content: string, streamId: string, images?: string[]) => Promise<LongTermGoalMessageResult>
  streamLongTermGoalCreate: (content: string, options: BotCreationOptions | undefined, streamId: string) => Promise<LongTermGoalMessageResult>
  applyLongTermGoalChangeSet: (changeSetId: string, approvedRequestIds?: string[]) => Promise<LongTermGoalChangeSet>
  cancelLongTermGoalChangeSet: (changeSetId: string) => Promise<LongTermGoalChangeSet>
  applyLongTermGoalCreation: (changeSetId: string, approvedRequestIds?: string[], launch?: BotLaunchOptions) => Promise<BotCreationResult>
  cancelLongTermGoalCreation: (changeSetId: string) => Promise<boolean>
  answerLongTermGoalIntervention: (goalId: string, interventionId: string, answers: Array<{ questionId: string; selectedOption?: string | null; customAnswer?: string | null }>, streamId?: string) => Promise<LongTermGoalDefinition>
  onLongTermGoalsChanged: (callback: (goals: LongTermGoalDefinition[]) => void) => () => void
  onLongTermGoalSnapshotChanged: (callback: (snapshot: LongTermGoalSnapshot) => void) => () => void
  onLongTermGoalInterventionRequested: (callback: (intervention: LongTermGoalIntervention) => void) => () => void
  onLongTermGoalStreamEvent: (streamId: string, callback: (event: LongTermGoalStreamEvent) => void) => () => void
  onLongTermGoalRunProgress: (callback: (payload: { goalId: string; run: LongTermGoalRun }) => void) => () => void
  getBotWorkspaceRoot: (goalId: string) => Promise<string>
  getBotWorkspaceInfo: (goalId: string) => Promise<BotWorkspaceInfo>
  pickBotWorkspaceFiles: (goalId: string) => Promise<BotWorkspaceImportResult>
  openBotWorkspaceFolder: (goalId: string) => Promise<BotWorkspaceOpenResult>
  listBotTriggers: (goalId: string) => Promise<BotTriggerSnapshot>
  saveBotTrigger: (goalId: string, input: BotTriggerInput) => Promise<BotTriggerSnapshot>
  deleteBotTrigger: (goalId: string, triggerId: string) => Promise<BotTriggerSnapshot>
  onBotTriggersChanged: (callback: (snapshot: BotTriggerSnapshot) => void) => () => void
  resolveBotCapabilityRequest: (goalId: string, requestId: string, decision: 'approve' | 'reject') => Promise<LongTermGoalSnapshot>
  listBotHandoffs: (goalId?: string) => Promise<BotHandoffRecord[]>
  onBotHandoffsChanged: (callback: (records: BotHandoffRecord[]) => void) => () => void
  pickBotExtraFolder: () => Promise<string | null>
  listBotAskUserRequests: () => Promise<BotAskUserPendingRequest[]>
  answerBotAskUserRequest: (requestId: string, answers: BotAskUserAnswer[]) => Promise<{ ok: boolean; error?: string }>
  onBotAskUserRequest: (callback: (request: BotAskUserPendingRequest) => void) => () => void
  onBotAskUserRequestsChanged: (callback: (requests: BotAskUserPendingRequest[]) => void) => () => void
  onBotAskUserCancelled: (callback: (payload: { requestId: string }) => void) => () => void

  // Skills
  listSkills: () => Promise<SkillInfo[]>
  readSkillFile: (id: string, relativePath: string) => Promise<string>
  importSkills: (kind: 'file' | 'folder') => Promise<SkillImportResult>
  revealSkill: (id: string) => Promise<boolean>
  importSkillContent: (name: string, content: string, description?: string) => Promise<{ id: string; name: string }>
  deleteSkill: (id: string) => Promise<boolean>
  setActiveSkills: (skillIds: string[]) => Promise<{ success: boolean; count: number }>
  onSkillsChanged: (callback: (event: { action: string; count?: number; id?: string }) => void) => () => void

  // Plugins
  plugins: {
    list: () => Promise<{ plugins: PluginSummary[] }>
    get: (id: string) => Promise<{ plugin: PluginDetail }>
    save: (input: PluginSaveInput) => Promise<{ plugin: PluginSummary }>
    validate: (input: { manifest: Record<string, unknown>; files: Record<string, string> }) => Promise<PluginValidation>
    delete: (id: string) => Promise<{ ok: boolean }>
    setEnabled: (id: string, enabled: boolean) => Promise<{ plugin: PluginSummary }>
    setConfig: (id: string, config: Record<string, unknown>) => Promise<{ plugin: PluginSummary }>
    test: (input: PluginTestInput | string, mode?: 'offline' | 'live') => Promise<PluginTestResult>
    logs: (id: string) => Promise<{ entries: PluginLogEntry[] }>
    reveal: (id: string) => Promise<{ ok: boolean }>
    onChanged: (callback: (payload?: { id?: string }) => void) => () => void
  }

  // Window controls
  minimizeWindow: () => Promise<void>
  maximizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
  isMaximized: () => Promise<boolean>
  getWindowBounds: () => Promise<{ x: number; y: number; width: number; height: number } | null>
  ensureWindowWidth: (minimumWidth: number, options?: { animate?: boolean; durationMs?: number; allowShrink?: boolean }) => Promise<{ applied: boolean; width: number }>
  setMinimumWindowWidth: (minimumWidth: number) => Promise<{ success: boolean; width: number }>

  // Auth (in-app authorization dialogs)
  onAuthRequest: (callback: (request: AuthRequestPayload) => void) => () => void
  onAuthResolved: (callback: (payload: { requestId: string; approved: boolean }) => void) => () => void
  respondAuth: (requestId: string, approved: boolean) => void
  onSudoPasswordRequest: (callback: (req: { requestId: string; conversationId?: string; sessionId?: string; command: string }) => void) => () => void
  respondSudoPassword: (requestId: string, password: string | null) => void

  // Ask-user (in-app clarification questions surfaced above the chat input)
  onAskUserRequest: (callback: (request: { requestId: string; conversationId?: string; sessionId?: string; questions: Array<{ id: string; question: string; options: string[] }> }) => void) => () => void
  onAskUserCancelled: (callback: (payload: { requestId: string }) => void) => () => void
  respondAskUser: (requestId: string, answers: Array<{ questionId: string; selectedOption: string | null; customAnswer: string | null }> | null) => void

  // Document import / preview / selection
  pickDocumentFiles: () => Promise<{ canceled: boolean; filePaths: string[] }>
  pickOfficeFiles: () => Promise<{ canceled: boolean; filePaths: string[] }>
  importDocument: (filePath: string) => Promise<{ artifact: DocumentArtifactDTO }>
  resolveLocalFile: (request: import('./shared/local-file-link.js').LocalFileRequest) => Promise<import('./shared/local-file-link.js').LocalFileResult>
  localFileAction: (filePath: string, action: 'open' | 'reveal') => Promise<void>
  localFileMenu: (file: import('./shared/local-file-link.js').LocalFileResult, preview: boolean) => Promise<import('./shared/local-file-link.js').LocalFileAction | null>
  createInMemoryDocument: (payload: { title?: string; markdown: string }) => Promise<{ artifactId: string; fileName: string; fileType: DocumentFileType; ephemeral: boolean }>
  listDocuments: () => Promise<DocumentSummaryDTO[]>
  getDocument: (artifactId: string) => Promise<DocumentArtifactDTO | null>
  ensureDocumentRenderPreview: (artifactId: string) => Promise<DocumentArtifactDTO | null>
  loadWorkbookPage: (artifactId: string, sheetIndex: number, rowStart: number, columnStart: number) => Promise<import('./shared/workbook-page.js').WorkbookPage>
  getDocumentRenderData: (artifactId: string) => Promise<{ mimeType: string; bytes: Uint8Array } | null>
  openDocumentOriginal: (artifactId: string) => Promise<{ success: boolean; supported?: boolean; error?: string }>
  removeDocument: (artifactId: string) => Promise<boolean>
  // AI draft lifecycle (state owned by the Rust harness)
  stageOfficeEdits: (request: import('./shared/document-edit-types.js').OfficeEditRequest) => Promise<DocumentDraftPayloadDTO>
  rewriteDocumentText: (request: DocumentRewriteRequest) => Promise<DocumentRewriteResult>
  applyDocumentDraft: (payload: { artifactId: string; sourceSha256?: string; draftPath?: string }) => Promise<{ artifact: unknown; backupPath?: string }>
  saveDocumentDraftAs: (payload: { artifactId: string; defaultName?: string; draftPath?: string }) => Promise<{ canceled: boolean; filePath?: string; artifact?: unknown }>
  discardDocumentDraft: (artifactId: string, draftPath?: string) => Promise<{ discarded: boolean }>
  getDocumentDraft: (filePath: string) => Promise<DocumentDraftPayloadDTO | null>
  refreshDocumentFromDisk: (filePath: string) => Promise<{ artifact: DocumentArtifactDTO }>
  buildDocumentFileContextPrompt: (artifactIds: string[]) => Promise<string>
  onWorkspaceDocumentDraft: (callback: (payload: DocumentDraftPayloadDTO & { conversationId?: string }) => void) => () => void
  watchDocumentFile: (filePath: string) => Promise<{ watched: boolean }>
  unwatchDocumentFile: (filePath: string) => Promise<{ watched: boolean }>
  onDocumentFileChanged: (callback: (payload: DocumentFileChangedDTO) => void) => () => void
  createDocumentSelection: (payload: { artifactId: string; nodeIds: string[]; label: string; color: string; excerpt?: string }) => Promise<DocumentSelectionDTO>
  removeDocumentSelection: (regionId: string) => Promise<boolean>
  updateDocumentSelectionLabel: (regionId: string, label: string) => Promise<DocumentSelectionDTO | null>
  getDocumentSelections: (artifactId: string) => Promise<DocumentSelectionDTO[]>
  buildDocumentSelectionsPrompt: (regionIds?: string[]) => Promise<string>
  getDocumentEditSourceState: (artifactId: string) => Promise<DocumentEditSourceState>
  pickDocumentEditImage: () => Promise<DocumentEditImagePickResult>
  exportDocumentEditCopy: (request: DocumentEditExportRequest) => Promise<DocumentEditExportResult>

  // Folder workspace preview
  pickFolderWorkspace: (options?: { multiple?: boolean }) => Promise<FolderWorkspacePickResult>
  getProjectWorkspaceRoot: (projectId: string) => Promise<{ rootPath: string; rootName: string } | null>
  listCustomProjects: () => Promise<Array<{ id: string; name: string; rootPath: string; createdAt: string }>>
  addCustomProject: (rootPath: string, name?: string) => Promise<{ id: string; name: string; rootPath: string; createdAt: string } | null>
  removeCustomProject: (id: string) => Promise<boolean>
  listFolderWorkspaceFiles: (rootPath: string) => Promise<FolderWorkspaceListResult>
  readFolderWorkspaceFile: (rootPath: string, filePath: string) => Promise<FolderWorkspaceReadResult>
  onFolderWorkspaceChanged: (callback: (event: FolderWorkspaceChangeEvent) => void) => () => void

  // Terminal sessions (workspace terminal tabs)
  createTerminalSession: (options: TerminalSessionCreateOptions) => Promise<TerminalSessionInfo>
  attachTerminalSession: (sessionId: string) => Promise<TerminalAttachResult | null>
  writeTerminalSession: (sessionId: string, data: string) => Promise<{ ok: boolean }>
  resizeTerminalSession: (sessionId: string, cols: number, rows: number) => Promise<{ ok: boolean }>
  killTerminalSession: (sessionId: string) => Promise<{ ok: boolean }>
  snapshotTerminalSession: (sessionId: string, request?: TerminalSnapshotRequest) => Promise<TerminalSnapshot>
  setActiveTerminalSession: (sessionId: string | null, conversationId?: string | null) => Promise<{ ok: boolean }>
  onTerminalData: (sessionId: string, callback: (event: TerminalDataEvent) => void) => () => void
  onTerminalExit: (sessionId: string, callback: (event: TerminalExitEvent) => void) => () => void

  // Daily suggestions (chat empty state)
  getDailySuggestionSnapshot: () => Promise<DailySuggestionSnapshot>
  getDailySuggestionPreferences: () => Promise<DailySuggestionPreferences>
  saveDailySuggestionPreferences: (preferences: DailySuggestionPreferences) => Promise<DailySuggestionPreferences>
  generateDailySuggestionsNow: () => Promise<DailySuggestionSnapshot>
  dismissDailySuggestion: (suggestionId: string) => Promise<DailySuggestionSnapshot>
  recordDailySuggestionPick: (suggestionId: string) => Promise<{ success: boolean }>
  markDailySuggestionsSeen: () => Promise<{ success: boolean }>
  shuffleKnowledgeSuggestion: () => Promise<DailySuggestionSnapshot>
  refreshKnowledgeSuggestionCard: (suggestionId: string) => Promise<DailySuggestionSnapshot>
  replenishKnowledgePool: () => Promise<DailySuggestionSnapshot>
  /** Opens an https URL in the system browser; only provider-template hosts are allowed. */
  openExternalUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  onDailySuggestionsChanged: (callback: (snapshot: DailySuggestionSnapshot) => void) => () => void
}

interface Window {
  electronAPI?: ElectronAPI
  desktopPanel: import('./shared/desktop-notifications.js').DesktopPanelAPI
}

// Local Font Access API — typed here because the bundled TS lib.dom.d.ts does
// not yet ship these declarations. `queryLocalFonts` requires the `local-fonts`
// permission; callers must handle rejection / empty results with a fallback.
interface FontData {
  readonly family: string
  readonly fullName: string
  readonly postscriptName: string
  readonly style: string
}

interface Window {
  queryLocalFonts?: (options?: { postscriptNames?: string[] }) => Promise<FontData[]>
}

declare module 'virtual:wb-*' {
  const source: string
  export default source
}
