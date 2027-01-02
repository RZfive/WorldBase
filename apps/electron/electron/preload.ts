import type { ToolRunDetails } from '../src/shared/tool-run-details.js'
import type { BrowserControlAPI, BrowserDialogBlocked, BrowserSitePrompt } from '../src/shared/browser-control.js'
import type { TeamAPI } from '../src/shared/team.js'
import type { TeamTurn, SubagentAction, SubagentTask, SubagentProgress } from '../src/shared/subagents.js'
import type { ProjectOpenTarget } from '../src/shared/project-open-targets.js'
import type { CliInstallStatus } from '../src/shared/cli-install.js'
import type { SkillInfo, SkillImportResult } from '../src/shared/skill-types.js'
import type { LocalFileAction, LocalFileRequest, LocalFileResult } from '../src/shared/local-file-link.js'
import type { RelayConfig, RelayStatus } from '../src/shared/relay-types.js'
import type { QuickAskRequest, QuickAskResult } from '../src/shared/quick-ask.js'
import type { PrivacyRedaction, RecentRedaction } from '../src/shared/privacy-redaction.js'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { stageChatAttachment, type UploadedAttachmentResult } from '../src/shared/chat-attachments.js'
import type { ComputerUsePermissionStatus, ComputerUsePermissionTarget } from '../src/shared/computer-use-permissions.js'
import type { AIExecutionAuthMode, ConversationMetadataPatch } from '../src/shared/conversation-metadata.js'
import type { CleanupTarget, ConversationStorageDetails, StorageCleanupResult, StorageUsage } from '../src/shared/storage-management.js'
import type { TraceRequest, TraceReport, ConversationMemoryMode, ConversationMemoryReview, MemoryPreferencesUpdate, MemoryLibrary, MemoryPreferences } from '../src/shared/agent-workspace-types.js'
import type { AgentDefinition, AgentGroupDefinition, AgentGroupProgressSnapshot, AgentGroupUserInjection, AgentMemoryScope, AuthRequestPayload, ChannelBinding, ChatStreamResult, ConnectorDefinition, MemoryCompactionResult, MemoryCompactionSettings, MemoryCompactionStatus, MemoryEmbeddingSettings, MemoryIndexStatus, MemoryEntry, MemorySearchScope, MemoryType, RoomMemberMessage, RoomMemberStatus } from '../src/shared/agent-workspace-types.js'
import type {
  OnlineGroupChangeEvent,
  OnlineGroupFileInput,
  OnlineGroupIdentity,
  OnlineGroupInboxItem,
  OnlineGroupJoinResult,
  OnlineGroupSendResult,
  OnlineGroupSendOptions,
  OnlineGroupState
} from '../src/shared/online-group-types.js'
import type { LocalAgentProfile, LocalAgentSessionSummary, LocalCliModelCatalog, LocalCliRunOptions, RoomLocalWorker, RoomLocalWorkerOptions, RoomLocalWorkspace } from '../src/shared/local-agent-types.js'
import type { AppAboutInfo, AppUpdateChannel, AppUpdateConfig, AppUpdateState, AppUpdateWebsiteKind } from '../src/shared/app-update-types.js'
import type { ThemePalette } from '../src/shared/theme-palette.js'
import type { ActivePageAutomationContext, BrowserAutomationNetworkEntry, BrowserPageContextMenuPayload, BrowserPageKeyDispatchRequest, BrowserPageKeyDispatchResult, BrowserPageScreenshotRequest, BrowserPageScreenshotResult, PageAutomationRequestEnvelope, PageAutomationResponseEnvelope } from '../src/shared/page-automation-types.js'
import type { WorkspaceTabControlRequestEnvelope, WorkspaceTabControlResponseEnvelope } from '../src/shared/workspace-control-types.js'
import type {
  TerminalAttachResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalSessionCreateOptions,
  TerminalSessionInfo,
  TerminalSnapshot,
  TerminalSnapshotRequest
} from '../src/shared/terminal-types.js'
import type { ActiveTerminalContext } from '../src/shared/terminal-types.js'
import type { GenerationCapabilities } from '../src/shared/generation-models.js'
import type { ImageLibraryItem, ImageLibraryPage, ImageLibraryQuery, ImageLibraryData, ImageLibraryFolderCard, ImageStudioGenerateRequest, ImageStudioGenerateResponse, ImageStudioTask } from '../src/shared/image-studio-types.js'
import type { CreativeCanvasVideoJob, CreativeCanvasVideoRequest } from '../src/shared/creative-canvas-video.js'
import { CANVAS_TEXT_CHANNEL } from '@worldbase/creative-canvas/contracts/creative-canvas-text'
import { CANVAS_AGENT_CHANNELS } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import { CANVAS_DELIVERY, type CanvasDeliveryHandler, type CanvasOperation } from '@worldbase/creative-canvas/contracts/canvas-delivery'
import type { CanvasAgentEvent, CanvasAgentRequest, CanvasAgentResult, CanvasAgentToolResult } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import { CREATIVE_CANVAS_AUDIO_CHANNELS } from '../src/shared/creative-canvas-audio.js'
import type { CreativeCanvasAudioAsset, CreativeCanvasAudioJob, CreativeCanvasAudioLibrary, CreativeCanvasAudioRequest } from '../src/shared/creative-canvas-audio.js'
import type { UsageRecord, UsageSummary } from '../src/main/settings/usage-store.js'
import type { ActiveCodeViewContext, FolderWorkspaceBinding, ConversationFolderWorkspaceState, FolderWorkspaceChangeEvent, FolderWorkspaceListResult, FolderWorkspacePickResult, FolderWorkspaceReadResult } from '../src/shared/folder-workspace-types.js'
import type { BotCreationOptions, BotCreationResult, BotLaunchOptions, LongTermGoalChangeSet, LongTermGoalDefinition, LongTermGoalIntervention, LongTermGoalMessageResult, LongTermGoalRun, LongTermGoalSaveInput, LongTermGoalSnapshot, LongTermGoalStreamEvent } from '../src/shared/long-term-goal-types.js'
import type { BotWorkspaceImportResult, BotWorkspaceInfo, BotWorkspaceOpenResult } from '../src/shared/bot-workspace.js'
import type { BotHandoffRecord } from '../src/shared/bot-handoff-types.js'
import type { BotTriggerInput, BotTriggerSnapshot } from '../src/shared/bot-trigger-types.js'
import type { BotAskUserAnswer, BotAskUserPendingRequest } from '../src/shared/bot-ask-user-types.js'
import type { OfficeEditRequest, DocumentEditExportRequest, DocumentEditExportResult, DocumentEditImagePickResult, DocumentEditSourceState } from '../src/shared/document-edit-types.js'
import type { DocumentRewriteRequest, DocumentRewriteResult } from '../src/main/document-edit/document-writing-service.js'
import type { DailySuggestionPreferences, DailySuggestionSnapshot } from '../src/shared/daily-suggestion-types.js'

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

interface ChatMessage {
  role: string
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>
  id?: string
}

interface AISettings {
  apiKey: string
  baseUrl: string
  model: string
}

interface StreamEvent extends ToolRunDetails {
  teamPartial?: boolean
  type: 'token' | 'thinking' | 'steered' | 'subagent_update' | 'tool_start' | 'tool_end' | 'progress' | 'todo_update' | 'file_preview_start' | 'file_preview_end' | 'room_message' | 'room_member_status' | 'group_session_state' | 'group_progress' | 'group_user_injection' | 'group_peer_message' | 'web_search_result' | 'web_fetch_result' | 'coding_status' | 'coding_diff' | 'reset' | 'done' | 'error' | 'stopped'
  content?: string
  name?: string
  callId?: string
  task?: SubagentProgress
  media?: import('../src/shared/generated-media.js').GeneratedMedia[]
  seq?: number
  summary?: string
  message?: ChatMessage
  thinking?: string
  error?: string
  codingStatus?: import('../src/shared/coding-status-types.js').CodingStatus
  codingDiff?: import('../src/shared/coding-status-types.js').CodingDiffState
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
  peerMessage?: import('../src/shared/agent-workspace-types.js').AgentGroupMessage
  query?: string
  engine?: string
  access?: import('../src/shared/web-search.js').WebSearchDetails['access']
  results?: import('../src/shared/web-search.js').WebSearchResultItem[]
  result?: { url: string; final_url?: string; ok: boolean; status?: number; status_text?: string; content_type?: string; title?: string; description?: string; content: string; excerpt_strategy?: 'query_snippets' | 'leading_text'; query_snippets?: string[]; query_match_count?: number; truncated: boolean; fetched_at: string; error?: string }
}

type TodoStatus = 'not-started' | 'in-progress' | 'completed'

interface TodoItem {
  id: number
  title: string
  status: TodoStatus
}

interface ConversationSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  manualTitle?: boolean
  previewText?: string
  authMode?: AIExecutionAuthMode
  providerId?: string
  selectedModel?: string
  reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  persistentReasoning?: boolean
  temperature?: number
  targetProjectId?: string
  projectId?: string
  workspaceRootPath?: string
  workspaceRootName?: string
  agentId?: string
  groupId?: string
  channelBindingId?: string
  folderWorkspace?: ConversationFolderWorkspaceState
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

interface ToolProgressEntry {
  stage: string
  detail?: string
}

interface ToolRun {
  subagents?: SubagentTask[]
  media?: import('../src/shared/generated-media.js').GeneratedMedia[]
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  progress: ToolProgressEntry[]
}

interface Conversation extends ConversationSummary {
  messages: Array<ChatMessage & { thinking?: string; modelLabel?: string; toolRuns?: ToolRun[] }>
  documentWorkspace?: ConversationDocumentWorkspaceState
  folderWorkspace?: ConversationFolderWorkspaceState
}

interface AIProvider {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  apiProtocol?: '' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`
  detectedApiProtocol?: 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`
  models: string[]
  modelOrder?: string[]
  embeddingModels?: import('../src/shared/agent-workspace-types.js').ProviderEmbeddingModel[]
  modelCalibrations?: Record<string, import('../src/shared/model-calibration.js').ModelCalibration>
  modelContextWindows?: Record<string, number>
  modelCapabilities?: Record<string, GenerationCapabilities & {
    reasoningEfforts?: string[]
    defaultReasoningEffort?: string
    reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
    allowedReasoningEfforts?: string[]
    persistentReasoning?: boolean
  }>
  videoAdapter?: import('../src/shared/generation-models.js').VideoGenerationAdapter
  audioAdapter?: import('../src/shared/generation-models.js').AudioGenerationAdapter
  activeModel: string
  enableThinking?: boolean
  temperature?: number
  templateId?: string
  links?: import('../src/shared/provider-templates.js').ProviderTemplateLinks
}

interface AIProvidersConfig {
  providers: AIProvider[]
  activeProviderId: string
  enabledProviderIds: string[]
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
type LanguagePreference = 'zh-CN' | 'en-US' | 'system'

interface CostModelPricingEntry {
  model: string
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
}

interface CostSettings {
  modelPricing: CostModelPricingEntry[]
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


type ScheduledTaskStatus = 'idle' | 'running' | 'retrying' | 'completed' | 'failed'
type ScheduledTaskRunStatus = 'running' | 'retrying' | 'completed' | 'failed'
type ScheduledTaskTrigger = 'manual' | 'schedule'

type ScheduledTaskProgressEntry = import('../src/shared/scheduled-task-trace.js').ScheduledTaskProgressEntry
type ScheduledTaskPermission = import('../src/shared/scheduled-task-permission.js').ScheduledTaskPermission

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
  arguments: Array<{ name: string; description?: string; required?: boolean }>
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
  skills?: import('../src/shared/skill-types.js').MCPSkillSummary[]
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

type AIExecutionPreferences = import('../src/shared/ai-execution-preferences.js').AIExecutionPreferences

interface ChatFontPreferences {
  fontFamily: string
  fontSize: number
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
    uploadedMessages: Array<{ role: string; content: MessageContent; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; tool_call_id?: string; reasoning_content?: string }>
    providerCalls: unknown[]
    toolExecutions: unknown[]
    errors: unknown[]
    finalAssistantMessage?: { role: string; content: MessageContent; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; tool_call_id?: string; reasoning_content?: string }
  }>
}

interface ProjectLanUrlInfo {
  projectPort: number | null
  lanUrl: string | null
  proxyUrl: string
  localProxyUrl: string
  lanIp: string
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

/**
 * API shape exposed to the renderer via contextBridge.
 * Must stay in sync with the ElectronAPI declaration in src/env.d.ts.
 */
export interface ElectronAPI extends BrowserControlAPI {
  readonly hasNativeWindowMaterial: boolean
  desktopNotifications: import('../src/shared/desktop-notifications.js').DesktopNotificationsAPI
  // AI
  chat: (messages: ChatMessage[], providerId?: string, modelId?: string, reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra', agentId?: string, groupId?: string, channelBindingId?: string, targetProjectId?: string, activePageContext?: ActivePageAutomationContext, folderWorkspaceRoot?: string) => Promise<ChatMessage>
  onConversationEdit: (callback: (edit: import('../src/shared/conversation-task.js').ConversationEdit) => void) => () => void
  onConversationTask: (callback: (task: import('../src/shared/conversation-task.js').ConversationTask) => void) => () => void
  resolveConversationTask: (receipt: import('../src/shared/conversation-task.js').ConversationTaskReceipt) => void
  chatStream: (messages: ChatMessage[], sessionId: string, conversationId?: string, providerId?: string, modelId?: string, targetProjectId?: string, authMode?: AIExecutionAuthMode, reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra', agentId?: string, groupId?: string, channelBindingId?: string, activePageContext?: ActivePageAutomationContext, temperature?: number, folderWorkspaceRoot?: FolderWorkspaceBinding, computerUseEnabled?: boolean, activeTerminalContext?: ActiveTerminalContext, activeCodeContext?: ActiveCodeViewContext, codingWorkspaceRoot?: string, persistentReasoning?: boolean, approvalIntent?: string, sideChat?: boolean, activeLightAppId?: string, turn?: TeamTurn, documentPaths?: string[]) => Promise<ChatStreamResult>
  teams: TeamAPI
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
  onWorkspaceTabControl: (callback: (payload: WorkspaceTabControlRequestEnvelope) => void) => () => void
  resolveWorkspaceTabControl: (payload: WorkspaceTabControlResponseEnvelope) => void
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
  listConversationTasks: () => Promise<import('../src/shared/conversation-task.js').ConversationTaskSummary[]>
  getCompanionBriefContext: (request: import('../src/shared/companion-brief.js').BriefContextRequest) => Promise<import('../src/shared/companion-brief.js').BriefContext>
  getConversation: (id: string) => Promise<Conversation | null>
  saveConversation: (conversation: Conversation, version?: import('../src/shared/conversation-task.js').ConversationVersion) => Promise<{ success: boolean; summary?: ConversationSummary }>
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
  lightapps: import('../src/shared/lightapps.js').LightAppAPI
  getAgent: (id: string) => Promise<AgentDefinition | null>
  saveAgent: (agent: Partial<AgentDefinition>) => Promise<AgentDefinition>
  deleteAgent: (id: string) => Promise<boolean>
  listAgentGroups: () => Promise<AgentGroupDefinition[]>
  getAgentGroup: (id: string) => Promise<AgentGroupDefinition | null>
  saveAgentGroup: (group: Partial<AgentGroupDefinition>) => Promise<AgentGroupDefinition>
  deleteAgentGroup: (id: string) => Promise<boolean>
  previewServerInvite: (link: string) => Promise<import('../src/shared/relay-types.js').ServerInvitePreview>
  redeemServerInvite: (link: string, groupId: string) => Promise<{ groupId: string; peerId: string; name: string }>
  getRelayStatus: () => Promise<RelayStatus>
  configureRelay: (config: RelayConfig) => Promise<RelayStatus>
  connect: import('../src/shared/connect.js').ConnectCall
  onConnectChanged: import('../src/shared/connect.js').OnConnectChanged
  getOnlineGroupState: () => Promise<OnlineGroupState>
  getOnlineGroup: (groupId: string) => Promise<{ group: import('../src/shared/online-group-types.js').OnlineGroup; identity: OnlineGroupIdentity }>
  saveOnlineGroupIdentity: (identity: Partial<Pick<OnlineGroupIdentity, 'displayName' | 'role' | 'avatar' | 'background' | 'tags' | 'discoveryEnabled' | 'advertiseGroups'>>) => Promise<OnlineGroupState>
  refreshOnlineGroups: () => Promise<OnlineGroupState>
  /** Takes a discovered instance's changed certificate as the one to know it by from now on. The state returned says what happened in `trustOutcome`. */
  trustOnlineGroupPeer: (peerId: string) => Promise<OnlineGroupState>
  manageTaskSharing: import('../src/shared/task-sharing.js').ManageTaskSharing
  /** Says this instance knows a device: its “新设备” / “身份已变更” mark goes away. */
  acknowledgeOnlineGroupPeer: (peerId: string) => Promise<OnlineGroupState>
  createOnlineGroup: (input: { name: string; icon?: string; description?: string; role?: string; invitePeerIds?: string[]; joinPolicy?: string }) => Promise<OnlineGroupState['groups'][number]>
  updateOnlineGroup: (groupId: string, input: { name?: string; icon?: string; description?: string; joinPolicy?: string }) => Promise<OnlineGroupState['groups'][number]>
  inviteOnlineGroupPeers: (groupId: string, peerIds: string[], role?: string) => Promise<{ invited: number; errors: string[] }>
  requestJoinOnlineGroup: (peerId: string, groupId: string, role?: string) => Promise<OnlineGroupJoinResult>
  setOnlineGroupMemberAccessRole: (groupId: string, memberPeerId: string, accessRole: 'admin' | 'member') => Promise<OnlineGroupState>
  acceptOnlineGroupInvitation: (invitationId: string, role?: string) => Promise<OnlineGroupState['groups'][number]>
  declineOnlineGroupInvitation: (invitationId: string) => Promise<OnlineGroupState>
  decideOnlineGroupJoinRequest: (requestId: string, approved: boolean) => Promise<OnlineGroupState>
  /**
   * `name` is what the Agent is called in this group, and so what an `@` names
   * it by. It is refused if somebody in the group goes by it already; left
   * out, the Agent goes by the name it has on this machine.
   */
  addOnlineGroupAgent: (groupId: string, agentId: string, role?: string, description?: string, name?: string, options?: LocalCliRunOptions) => Promise<OnlineGroupState['groups'][number]>
  getOnlineGroupAgentSettings: (groupId: string, memberId: string) => Promise<import('../src/shared/online-group-types.js').OnlineGroupAgentSettings>
  updateOnlineGroupAgent: (groupId: string, memberId: string, name: string, description: string, options?: LocalCliRunOptions) => Promise<OnlineGroupState['groups'][number]>
  setOnlineGroupAgentGrants: (groupId: string, memberId: string, peerIds: string[]) => Promise<string[]>
  removeOnlineGroupAgent: (groupId: string, memberId: string) => Promise<OnlineGroupState['groups'][number]>
  sendOnlineGroupMessage: (groupId: string, content: string, files?: OnlineGroupFileInput[], options?: OnlineGroupSendOptions) => Promise<OnlineGroupSendResult>
  syncOnlineGroup: (groupId: string) => Promise<OnlineGroupState['groups'][number]>
  decideOnlineGroupDelegation: (groupId: string, delegationId: string, approved: boolean) => Promise<OnlineGroupState['groups'][number]>
  runOnlineGroupAgentMessage: (groupId: string, agentMemberId: string, prompt: string) => Promise<OnlineGroupSendResult>
  setOnlineGroupMessageReaction: (groupId: string, messageId: string, emoji: string, active: boolean) => Promise<{ok: boolean; deliveryErrors: number}>
  markOnlineGroupMessagesRead: (groupId: string, messageIds: string[]) => Promise<{ ok: boolean }>
  readOnlineGroupAttachment: (groupId: string, attachmentId: string) => Promise<{ name: string; mimeType: string; dataBase64: string }>
  readOnlineGroupFile: (filePath: string, name?: string, mimeType?: string) => Promise<{ name: string; mimeType: string; size: number; dataBase64: string }>
  leaveOnlineGroup: (groupId: string) => Promise<boolean>
  deleteOnlineGroup: (groupId: string) => Promise<boolean>
  /** Which group's chat is open and being looked at; null for none. Opening a group clears its "@me" mark. */
  setOnlineGroupViewed: (groupId: string | null) => Promise<void>
  getOnlineGroupMessageReminders: (groupId: string) => Promise<boolean>
  saveOnlineGroupMessageReminders: (groupId: string, enabled: boolean) => Promise<void>
  onOnlineGroupOpenRequested: (callback: (groupId: string) => void) => () => void
  onOnlineGroupsChanged: (callback: (event: OnlineGroupChangeEvent) => void) => () => void
  discoverLocalAgents: () => Promise<LocalAgentProfile[]>
  getLocalCliModels: (agentId: string, groupId?: string) => Promise<LocalCliModelCatalog | null>
  getRoomLocalWorkspace: (groupId: string, taskDirectory?: string | null, projectId?: string | null) => Promise<RoomLocalWorkspace>
  setRoomLocalWorkspace: (groupId: string, workspaceRoot: string, workspaceRootName?: string) => Promise<AgentGroupDefinition>
  joinLocalAgentGroup: (agentId: string, groupId: string) => Promise<{ agent: AgentDefinition; group: AgentGroupDefinition }>
  inviteRoomLocalWorker: (agentId: string, groupId: string, options: RoomLocalWorkerOptions) => Promise<{ worker: RoomLocalWorker; group: AgentGroupDefinition }>
  removeRoomLocalWorker: (groupId: string, workerId: string) => Promise<{ group: AgentGroupDefinition; removed: boolean }>
  updateRoomLocalWorker: (groupId: string, workerId: string, options: RoomLocalWorkerOptions) => Promise<AgentGroupDefinition>
  listLocalAgentSessions: (agentId: string, workspaceRoot: string) => Promise<LocalAgentSessionSummary[]>
  resumeLocalAgentInGroup: (agentId: string, groupId: string, sessionId: string, workspaceRoot: string) => Promise<{ agent: AgentDefinition; group: AgentGroupDefinition }>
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
  retryCreativeCanvasAudio: (id: string, repair?: CreativeCanvasAudioJob['repair']) => Promise<CreativeCanvasAudioAsset>
  generateCreativeCanvasAudio: (request: CreativeCanvasAudioRequest) => Promise<CreativeCanvasAudioAsset>
  listCreativeCanvasAudio: () => Promise<CreativeCanvasAudioLibrary>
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
  quickAsk: (req: QuickAskRequest) => Promise<QuickAskResult>
  requestCanvasText: import('@worldbase/creative-canvas/host-ui').CanvasServices['requestCanvasText']
  runCreativeCanvasAgent: (request: CanvasAgentRequest, onEvent: (event: CanvasAgentEvent) => CanvasAgentToolResult | void | Promise<CanvasAgentToolResult | void>) => Promise<CanvasAgentResult>
  stopCreativeCanvasAgent: (id: string) => Promise<void>
  onCanvasDelivery: (handle: CanvasDeliveryHandler) => () => void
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
  listCustomProjects: () => Promise<Array<{ id: string; name: string; rootPath: string; createdAt: string }>>
  addCustomProject: (rootPath: string, name?: string) => Promise<{ id: string; name: string; rootPath: string; createdAt: string } | null>
  removeCustomProject: (id: string) => Promise<boolean>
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
  onWorkspaceOpenTab: (callback: (event: { kind: string; payload?: Record<string, unknown> }) => void) => () => void
  onWorkspaceDocumentDraft: (callback: (payload: Record<string, unknown>) => void) => () => void
  watchDocumentFile: (filePath: string) => Promise<{ watched: boolean }>
  unwatchDocumentFile: (filePath: string) => Promise<{ watched: boolean }>
  onDocumentFileChanged: (callback: (payload: { filePath: string; mtimeMs: number; size: number }) => void) => () => void
  getSystemStatus: () => Promise<SystemStatusSnapshot>
  getStorageUsage: () => Promise<StorageUsage>
  getStorageConversationDetails: (id: string) => Promise<ConversationStorageDetails | null>
  cleanStorage: (targets: CleanupTarget[]) => Promise<StorageCleanupResult>
  openStorageFolder: (folder?: string) => Promise<void>
  getComputerUsePermissions: () => Promise<ComputerUsePermissionStatus>
  refreshComputerUsePermissions: () => Promise<ComputerUsePermissionStatus>
  requestComputerUsePermissions: (target?: ComputerUsePermissionTarget) => Promise<{ granted: boolean }>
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
  appDatabase: import('../src/shared/database-viewer.js').AppDatabaseAPI
  listAllDatabases: () => Promise<import('../src/shared/database-viewer.js').DatabaseInfo[]>
  queryTable: (projectId: string, tableName: string, page: number, pageSize: number) => Promise<{ rows: Record<string, unknown>[]; total: number }>
  getTableSchema: (projectId: string) => Promise<unknown[] | null>

  // Cost Settings
  getCostSettings: () => Promise<CostSettings>
  saveCostSettings: (settings: CostSettings) => Promise<{ success: boolean }>

  // Settings
  getAISettings: () => Promise<AISettings>
  saveAISettings: (config: AISettings) => Promise<{ success: boolean }>
  getProviders: () => Promise<AIProvidersConfig>
  fetchProviderModels: (input: { providerId?: string; baseUrl: string; apiKey: string; apiProtocol?: '' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`; catalogAccessKeyId?: string; catalogSecretAccessKey?: string; catalogEdition?: 'personal' | 'enterprise' }) => Promise<{ models: string[]; modelMetadata?: Record<string, import('../src/main/settings/provider-model-service.js').ProviderModelMetadata> }>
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
  getCliInstallStatus: () => Promise<CliInstallStatus>
  setCliInstalled: (enabled: boolean) => Promise<CliInstallStatus>
  getPrivacyRedaction: () => Promise<PrivacyRedaction>
  savePrivacyRedaction: (enabled: boolean) => Promise<void>
  listPrivacyRedactions: () => Promise<RecentRedaction[]>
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
  importDocument: (filePath: string) => Promise<{ artifact: unknown }>
  resolveLocalFile: (request: LocalFileRequest) => Promise<LocalFileResult>
  localFileAction: (filePath: string, action: 'open' | 'reveal') => Promise<void>
  localFileMenu: (file: LocalFileResult, preview: boolean) => Promise<LocalFileAction | null>
  createInMemoryDocument: (payload: { title?: string; markdown: string }) => Promise<{ artifactId: string; fileName: string; fileType: string; ephemeral: boolean }>
  listDocuments: () => Promise<unknown[]>
  getDocument: (artifactId: string) => Promise<unknown | null>
  ensureDocumentRenderPreview: (artifactId: string) => Promise<unknown | null>
  loadWorkbookPage: (artifactId: string, sheetIndex: number, rowStart: number, columnStart: number) => Promise<import('../src/shared/workbook-page.js').WorkbookPage>
  getDocumentRenderData: (artifactId: string) => Promise<{ mimeType: string; bytes: Uint8Array } | null>
  openDocumentOriginal: (artifactId: string) => Promise<{ success: boolean; supported?: boolean; error?: string }>
  removeDocument: (artifactId: string) => Promise<boolean>
  stageOfficeEdits: (request: OfficeEditRequest) => Promise<Record<string, unknown>>
  rewriteDocumentText: (request: DocumentRewriteRequest) => Promise<DocumentRewriteResult>
  applyDocumentDraft: (payload: { artifactId: string; sourceSha256?: string; draftPath?: string }) => Promise<Record<string, unknown>>
  saveDocumentDraftAs: (payload: { artifactId: string; defaultName?: string; draftPath?: string }) => Promise<{ canceled: boolean; filePath?: string; artifact?: unknown }>
  discardDocumentDraft: (artifactId: string, draftPath?: string) => Promise<{ discarded: boolean }>
  getDocumentDraft: (filePath: string) => Promise<Record<string, unknown> | null>
  refreshDocumentFromDisk: (filePath: string) => Promise<{ artifact: unknown }>
  buildDocumentFileContextPrompt: (artifactIds: string[]) => Promise<string>
  createDocumentSelection: (payload: { artifactId: string; nodeIds: string[]; label: string; color: string; excerpt?: string }) => Promise<unknown>
  removeDocumentSelection: (regionId: string) => Promise<boolean>
  updateDocumentSelectionLabel: (regionId: string, label: string) => Promise<unknown | null>
  getDocumentSelections: (artifactId: string) => Promise<unknown[]>
  buildDocumentSelectionsPrompt: (regionIds?: string[]) => Promise<string>
  getDocumentEditSourceState: (artifactId: string) => Promise<DocumentEditSourceState>
  pickDocumentEditImage: () => Promise<DocumentEditImagePickResult>
  exportDocumentEditCopy: (request: DocumentEditExportRequest) => Promise<DocumentEditExportResult>

  // Folder workspace preview
  pickFolderWorkspace: (options?: { multiple?: boolean }) => Promise<FolderWorkspacePickResult>
  getProjectWorkspaceRoot: (projectId: string) => Promise<{ rootPath: string; rootName: string } | null>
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
  openExternalUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  onDailySuggestionsChanged: (callback: (snapshot: DailySuggestionSnapshot) => void) => () => void
}

function onDesktopEvent<T> (channel: string, callback: (data: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, data: T) => callback(data)
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

contextBridge.exposeInMainWorld('electronAPI', {
  hasNativeWindowMaterial: process.argv.includes('--worldbase-native-window-material'),
  desktopNotifications: {
    getState: () => ipcRenderer.invoke('desktop:state'),
    configure: patch => ipcRenderer.invoke('desktop:configure', patch),
    onChange: callback => onDesktopEvent('desktop:change', callback),
    publish: (rows, visibleId) => ipcRenderer.send('desktop:publish', rows, visibleId),
    onOpen: callback => onDesktopEvent('desktop:open', callback),
    onHistoryChanged: callback => onDesktopEvent('desktop:history', callback),
    show: mode => ipcRenderer.send('desktop:show', mode),
    test: () => ipcRenderer.send('desktop:test'),
    openSystemSettings: () => ipcRenderer.invoke('desktop:systemSettings'),
    viewed: target => ipcRenderer.send('desktop:viewed', target)
  },
  // AI
  chat: (messages: ChatMessage[], providerId?: string, modelId?: string, reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra', agentId?: string, groupId?: string, channelBindingId?: string, targetProjectId?: string, activePageContext?: ActivePageAutomationContext, folderWorkspaceRoot?: string) => ipcRenderer.invoke('ai:chat', messages, providerId, modelId, reasoningStrength, agentId, groupId, channelBindingId, targetProjectId, activePageContext, folderWorkspaceRoot),
  onConversationEdit: callback => onDesktopEvent('conversations:edited', callback),
  onConversationTask: callback => onDesktopEvent('conversations:task', callback),
  resolveConversationTask: receipt => ipcRenderer.send('conversations:taskResult', receipt),
  chatStream: (messages: ChatMessage[], sessionId: string, conversationId?: string, providerId?: string, modelId?: string, targetProjectId?: string, authMode?: AIExecutionAuthMode, reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra', agentId?: string, groupId?: string, channelBindingId?: string, activePageContext?: ActivePageAutomationContext, temperature?: number, folderWorkspaceRoot?: FolderWorkspaceBinding, computerUseEnabled?: boolean, activeTerminalContext?: ActiveTerminalContext, activeCodeContext?: ActiveCodeViewContext, codingWorkspaceRoot?: string, persistentReasoning?: boolean, approvalIntent?: string, sideChat?: boolean, activeLightAppId?: string, turn?: TeamTurn, documentPaths?: string[]) => ipcRenderer.invoke('ai:chatStream', messages, sessionId, conversationId, providerId, modelId, targetProjectId, authMode, reasoningStrength, agentId, groupId, channelBindingId, activePageContext, temperature, folderWorkspaceRoot, computerUseEnabled, activeTerminalContext, activeCodeContext, codingWorkspaceRoot, persistentReasoning, approvalIntent, sideChat, activeLightAppId, turn, ...(documentPaths?.length ? [documentPaths] : [])),
  teams: {
    installed: () => ipcRenderer.invoke('team:installed'),
    active: () => ipcRenderer.invoke('team:active'),
    inbox: () => ipcRenderer.invoke('team:inbox'),
    acknowledge: request => ipcRenderer.invoke('team:acknowledge', request),
    attach: request => ipcRenderer.invoke('team:attach', request),
    list: conversationId => ipcRenderer.invoke('team:list', conversationId),
    read: request => ipcRenderer.invoke('team:read', request),
    ask: request => ipcRenderer.invoke('team:ask', request),
    stopQuestion: request => ipcRenderer.invoke('team:stop-question', request),
    release: request => ipcRenderer.invoke('team:release', request),
    preview: request => ipcRenderer.invoke('team:preview', request),
    apply: request => ipcRenderer.invoke('team:apply', request),
    onChanged: callback => onDesktopEvent('team:changed', callback)
  } satisfies TeamAPI,
  updateChatSessionAuthMode: (sessionId: string, authMode: AIExecutionAuthMode) => ipcRenderer.invoke('ai:updateSessionAuthMode', sessionId, authMode),
  controlSubagent: (sessionId: string, taskId: string, action: SubagentAction) => ipcRenderer.invoke('ai:controlSubagent', sessionId, taskId, action),
  steerChatStream: (sessionId: string, text: string) => ipcRenderer.invoke('ai:steer', sessionId, text),
  stopChatStream: (sessionId: string) => ipcRenderer.invoke('ai:stopStream', sessionId),
  injectGroupClarification: (sessionId: string, groupId: string, content: string, targetAgentIds?: string[]) => ipcRenderer.invoke('ai:groupInject', sessionId, groupId, content, targetAgentIds),
  onStreamEvent: (sessionId: string, callback: (event: StreamEvent) => void) => {
    const channel = `ai:stream-event:${sessionId}`
    const handler = (_e: Electron.IpcRendererEvent, event: StreamEvent) => callback(event)
    ipcRenderer.on(channel, handler)
    // Return cleanup function
    return () => { ipcRenderer.removeListener(channel, handler) }
  },
  onPageAutomationRequest: (callback: (payload: PageAutomationRequestEnvelope) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: PageAutomationRequestEnvelope) => callback(payload)
    ipcRenderer.on('pageAutomation:request', handler)
    return () => { ipcRenderer.removeListener('pageAutomation:request', handler) }
  },
  onPageAutomationCancel: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { requestId: string }) => callback(payload)
    ipcRenderer.on('pageAutomation:cancel', handler)
    return () => { ipcRenderer.removeListener('pageAutomation:cancel', handler) }
  },
  uploadBrowserFiles: request => ipcRenderer.invoke('pageAutomation:uploadFiles', request),
  cancelBrowserUpload: requestId => ipcRenderer.send('pageAutomation:cancelUpload', requestId),
  getBrowserDownloads: id => ipcRenderer.invoke('pageAutomation:downloads', id),
  setBrowserManualControl: (id, manual) => ipcRenderer.invoke('pageAutomation:manualControl', id, manual),
  onBrowserDialogBlocked: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: BrowserDialogBlocked) => callback(payload)
    ipcRenderer.on('pageAutomation:dialogBlocked', handler)
    return () => { ipcRenderer.removeListener('pageAutomation:dialogBlocked', handler) }
  },
  onBrowserSitePrompt: callback => {
    const handler = (_e: Electron.IpcRendererEvent, payload: BrowserSitePrompt) => callback(payload)
    ipcRenderer.on('browserSite:prompt', handler)
    return () => { ipcRenderer.removeListener('browserSite:prompt', handler) }
  },
  answerBrowserSitePrompt: (id, value) => ipcRenderer.send('browserSite:promptAnswer', id, value),
  onBrowserPageContextMenu: (callback: (payload: BrowserPageContextMenuPayload) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: BrowserPageContextMenuPayload) => callback(payload)
    ipcRenderer.on('browserPage:contextMenu', handler)
    return () => { ipcRenderer.removeListener('browserPage:contextMenu', handler) }
  },
  respondPageAutomationRequest: (payload: PageAutomationResponseEnvelope) => {
    ipcRenderer.send('pageAutomation:response', payload)
  },
  captureBrowserPageScreenshot: (request: BrowserPageScreenshotRequest) => ipcRenderer.invoke('pageAutomation:captureScreenshot', request),
  dispatchBrowserPageKey: (request: BrowserPageKeyDispatchRequest) => ipcRenderer.invoke('pageAutomation:dispatchKey', request),
  getBrowserPageNetworkLog: (webContentsId: number, limit?: number) => ipcRenderer.invoke('pageAutomation:getNetworkLog', webContentsId, limit),
  emulateBrowserPage: (request: BrowserPageEmulationRequest) => ipcRenderer.invoke('pageAutomation:emulate', request),
  setBrowserPageTheme: (request: BrowserPageThemeRequest) => ipcRenderer.invoke('pageAutomation:setTheme', request),
  getAboutInfo: () => ipcRenderer.invoke('app:getAboutInfo'),
  getAppUpdateState: () => ipcRenderer.invoke('appUpdate:getState'),
  getAppUpdateConfig: () => ipcRenderer.invoke('appUpdate:getConfig'),
  checkAppUpdate: (options?: { channel?: AppUpdateChannel }) => ipcRenderer.invoke('appUpdate:check', options),
  saveAppUpdateConfig: (config: AppUpdateConfig) => ipcRenderer.invoke('appUpdate:saveConfig', config),
  downloadAppUpdate: () => ipcRenderer.invoke('appUpdate:download'),
  installAppUpdate: () => ipcRenderer.invoke('appUpdate:install'),
  openAppUpdateWebsite: (kind: AppUpdateWebsiteKind) => ipcRenderer.invoke('appUpdate:openWebsite', kind),
  onAppUpdateStateChanged: (callback: (state: AppUpdateState) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, state: AppUpdateState) => callback(state)
    ipcRenderer.on('appUpdate:stateChanged', handler)
    return () => { ipcRenderer.removeListener('appUpdate:stateChanged', handler) }
  },

  // Conversations
  listConversations: () => ipcRenderer.invoke('conversations:list'),
  listConversationTasks: () => ipcRenderer.invoke('conversations:taskOverview'),
  getCompanionBriefContext: request => ipcRenderer.invoke('companion:briefContext', request),
  getConversation: (id: string) => ipcRenderer.invoke('conversations:get', id),
  saveConversation: (conversation: Conversation, version?: import('../src/shared/conversation-task.js').ConversationVersion) => ipcRenderer.invoke('conversations:save', conversation, version),
  updateConversationMetadata: (id: string, patch: ConversationMetadataPatch) => ipcRenderer.invoke('conversations:updateMetadata', id, patch),
  renameConversation: (id: string, title: string): Promise<{ success: boolean }> => ipcRenderer.invoke('conversations:rename', id, title),
  deleteConversation: (id: string, source?: 'storage') => ipcRenderer.invoke('conversations:delete', id, source),
  listAgents: () => ipcRenderer.invoke('agents:list'),
  listAgentToolDefinitions: () => ipcRenderer.invoke('agentWorkspace:listToolDefinitions'),
  getAgent: (id: string) => ipcRenderer.invoke('agents:get', id),
  saveAgent: (agent: Partial<AgentDefinition>) => ipcRenderer.invoke('agents:save', agent),
  deleteAgent: (id: string) => ipcRenderer.invoke('agents:delete', id),
  listAgentGroups: () => ipcRenderer.invoke('agentGroups:list'),
  getAgentGroup: (id: string) => ipcRenderer.invoke('agentGroups:get', id),
  saveAgentGroup: (group: Partial<AgentGroupDefinition>) => ipcRenderer.invoke('agentGroups:save', group),
  deleteAgentGroup: (id: string) => ipcRenderer.invoke('agentGroups:delete', id),
  previewServerInvite: (link: string) => ipcRenderer.invoke('relay:previewInvite', { link }),
  redeemServerInvite: (link: string, groupId: string) => ipcRenderer.invoke('relay:redeemInvite', { link, groupId }),
  getRelayStatus: () => ipcRenderer.invoke('relay:status'),
  configureRelay: (config: RelayConfig) => ipcRenderer.invoke('relay:configure', config),
  connect: request => ipcRenderer.invoke('connect:call', request),
  onConnectChanged: callback => {
    const listener = (_event: unknown, payload: import('../src/shared/connect.js').ConnectEvent) => callback(payload)
    ipcRenderer.on('connect:changed', listener)
    return () => ipcRenderer.removeListener('connect:changed', listener)
  },
  getOnlineGroupState: () => ipcRenderer.invoke('onlineGroups:state'),
  getOnlineGroup: (groupId) => ipcRenderer.invoke('onlineGroups:getGroup', groupId),
  saveOnlineGroupIdentity: (identity) => ipcRenderer.invoke('onlineGroups:saveIdentity', identity),
  refreshOnlineGroups: () => ipcRenderer.invoke('onlineGroups:refresh'),
  trustOnlineGroupPeer: (peerId) => ipcRenderer.invoke('onlineGroups:trustPeer', peerId),
  manageTaskSharing: request => ipcRenderer.invoke('tasks:sharing', request),
  acknowledgeOnlineGroupPeer: (peerId) => ipcRenderer.invoke('onlineGroups:acknowledge-peer', peerId),
  createOnlineGroup: (input) => ipcRenderer.invoke('onlineGroups:create', input),
  updateOnlineGroup: (groupId, input) => ipcRenderer.invoke('onlineGroups:update', groupId, input),
  inviteOnlineGroupPeers: (groupId, peerIds, role) => ipcRenderer.invoke('onlineGroups:invite', groupId, peerIds, role),
  requestJoinOnlineGroup: (peerId, groupId, role) => ipcRenderer.invoke('onlineGroups:requestJoin', peerId, groupId, role),
  setOnlineGroupMemberAccessRole: (groupId, memberPeerId, accessRole) => ipcRenderer.invoke('onlineGroups:setMemberAccessRole', groupId, memberPeerId, accessRole),
  acceptOnlineGroupInvitation: (invitationId, role) => ipcRenderer.invoke('onlineGroups:acceptInvitation', invitationId, role),
  declineOnlineGroupInvitation: (invitationId) => ipcRenderer.invoke('onlineGroups:declineInvitation', invitationId),
  decideOnlineGroupJoinRequest: (requestId, approved) => ipcRenderer.invoke('onlineGroups:decideJoinRequest', requestId, approved),
  addOnlineGroupAgent: (groupId, agentId, role, description, name, options) => options
    ? ipcRenderer.invoke('onlineGroups:addAgent', groupId, agentId, role, description, name, options)
    : ipcRenderer.invoke('onlineGroups:addAgent', groupId, agentId, role, description, name),
  removeOnlineGroupAgent: (groupId, memberId) => ipcRenderer.invoke('onlineGroups:removeAgent', groupId, memberId),
  getOnlineGroupAgentSettings: (groupId, memberId) => ipcRenderer.invoke('onlineGroups:getAgentSettings', groupId, memberId),
  updateOnlineGroupAgent: (groupId, memberId, name, description, options) => ipcRenderer.invoke('onlineGroups:updateAgent', groupId, memberId, name, description, options),
  setOnlineGroupAgentGrants: (groupId, memberId, peerIds) => ipcRenderer.invoke('onlineGroups:setAgentGrants', groupId, memberId, peerIds),
  sendOnlineGroupMessage: (groupId, content, files, options) => ipcRenderer.invoke('onlineGroups:sendMessage', groupId, content, files, options),
  setOnlineGroupMessageReaction: (groupId, messageId, emoji, active) => ipcRenderer.invoke('onlineGroups:setMessageReaction', groupId, messageId, emoji, active),
  markOnlineGroupMessagesRead: (groupId, messageIds) => ipcRenderer.invoke('onlineGroups:markMessagesRead', groupId, messageIds),
  syncOnlineGroup: (groupId) => ipcRenderer.invoke('onlineGroups:sync', groupId),
  decideOnlineGroupDelegation: (groupId, delegationId, approved) => ipcRenderer.invoke('onlineGroups:decideDelegation', groupId, delegationId, approved),
  runOnlineGroupAgentMessage: (groupId, agentMemberId, prompt) => ipcRenderer.invoke('onlineGroups:runAgentMessage', groupId, agentMemberId, prompt),
  readOnlineGroupAttachment: (groupId, attachmentId) => ipcRenderer.invoke('onlineGroups:readAttachment', groupId, attachmentId),
  readOnlineGroupFile: (filePath, name, mimeType) => ipcRenderer.invoke('onlineGroups:readFile', filePath, name, mimeType),
  leaveOnlineGroup: (groupId) => ipcRenderer.invoke('onlineGroups:leave', groupId),
  deleteOnlineGroup: (groupId) => ipcRenderer.invoke('onlineGroups:delete', groupId),
  setOnlineGroupViewed: (groupId) => ipcRenderer.invoke('onlineGroups:setViewedGroup', groupId),
  getOnlineGroupMessageReminders: groupId => ipcRenderer.invoke('onlineGroups:getMessageReminders', groupId),
  saveOnlineGroupMessageReminders: (groupId, enabled) => ipcRenderer.invoke('onlineGroups:saveMessageReminders', groupId, enabled),
  onOnlineGroupOpenRequested: (callback) => {
    const listener = (_event: unknown, groupId: string) => callback(groupId)
    ipcRenderer.on('onlineGroups:openRequested', listener)
    return () => ipcRenderer.removeListener('onlineGroups:openRequested', listener)
  },
  onOnlineGroupsChanged: (callback) => {
    const listener = (_event: unknown, event: OnlineGroupChangeEvent) => callback(event)
    ipcRenderer.on('onlineGroups:changed', listener)
    return () => ipcRenderer.removeListener('onlineGroups:changed', listener)
  },
  discoverLocalAgents: () => ipcRenderer.invoke('localAgents:discover'),
  getLocalCliModels: (agentId, groupId) => ipcRenderer.invoke('localAgents:models', agentId, groupId),
  getRoomLocalWorkspace: (groupId: string, taskDirectory?: string | null, projectId?: string | null) => ipcRenderer.invoke('localAgents:roomWorkspace', groupId, taskDirectory, projectId),
  setRoomLocalWorkspace: (groupId: string, workspaceRoot: string, workspaceRootName?: string) => ipcRenderer.invoke('localAgents:setRoomWorkspace', groupId, workspaceRoot, workspaceRootName),
  joinLocalAgentGroup: (agentId: string, groupId: string) => ipcRenderer.invoke('localAgents:joinGroup', agentId, groupId),
  inviteRoomLocalWorker: (agentId: string, groupId: string, options: RoomLocalWorkerOptions) => ipcRenderer.invoke('localAgents:inviteWorker', agentId, groupId, options),
  removeRoomLocalWorker: (groupId: string, workerId: string) => ipcRenderer.invoke('localAgents:removeWorker', groupId, workerId),
  updateRoomLocalWorker: (groupId: string, workerId: string, options: RoomLocalWorkerOptions) => ipcRenderer.invoke('localAgents:updateWorker', groupId, workerId, options),
  listLocalAgentSessions: (agentId: string, workspaceRoot: string) => ipcRenderer.invoke('localAgents:listSessions', agentId, workspaceRoot),
  resumeLocalAgentInGroup: (agentId: string, groupId: string, sessionId: string, workspaceRoot: string) => ipcRenderer.invoke('localAgents:resumeInGroup', agentId, groupId, sessionId, workspaceRoot),
  onAgentWorkspaceChanged: (callback: (event: { entity: 'agent' | 'group' | 'binding'; action: string; id?: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { entity: 'agent' | 'group' | 'binding'; action: string; id?: string }) => callback(event)
    ipcRenderer.on('agentWorkspace:changed', handler)
    return () => { ipcRenderer.removeListener('agentWorkspace:changed', handler) }
  },
  applications: {
    list: (query?: { appId?: string; source?: string; availableOnly?: boolean }) => ipcRenderer.invoke('applications:list', query),
    get: (appId: string) => ipcRenderer.invoke('applications:get', appId),
    setEnabled: (appId: string, enabled: boolean) => ipcRenderer.invoke('applications:setEnabled', appId, enabled),
    refresh: (appId?: string) => ipcRenderer.invoke('applications:refresh', appId),
    grants: {
      list: (appId?: string) => ipcRenderer.invoke('applications:grants:list', appId),
      save: (grant: ApplicationGrantInput) => ipcRenderer.invoke('applications:grants:save', grant),
      revoke: (grantId: string) => ipcRenderer.invoke('applications:grants:revoke', grantId)
    },
    audit: {
      list: (options?: { appId?: string; limit?: number }) => ipcRenderer.invoke('applications:audit:list', options)
    }
  },
  lightapps: {
    list: () => ipcRenderer.invoke('lightapp:list'),
    delete: id => ipcRenderer.invoke('lightapp:delete', id),
    get: id => ipcRenderer.invoke('lightapp:get', id),
    save: app => ipcRenderer.invoke('lightapp:save', app),
    state: (id, version) => ipcRenderer.invoke('lightapp:state', id, version),
    patch: (id, patch, version) => ipcRenderer.invoke('lightapp:patch', id, patch, version),
    invoke: (id, name, input, version) => ipcRenderer.invoke('lightapp:invoke', id, name, input, version),
    agent: request => ipcRenderer.invoke('lightapp:agent', request),
    cancel: runId => ipcRenderer.invoke('lightapp:agent-cancel', runId),
    onProgress: cb => {
      const listener = (_e: Electron.IpcRendererEvent, progress: import('../src/shared/lightapps.js').LightAppAgentProgress) => cb(progress)
      ipcRenderer.on('lightapp:agent-progress', listener)
      return () => ipcRenderer.removeListener('lightapp:agent-progress', listener)
    },
    fetch: (id, url) => ipcRenderer.invoke('lightapp:fetch', id, url),
    generate: (id, prompt) => ipcRenderer.invoke('lightapp:generate', id, prompt)
  },
  listImConnectors: () => ipcRenderer.invoke('im:listConnectors'),
  listChannelBindings: () => ipcRenderer.invoke('im:listBindings'),
  getChannelBinding: (id: string) => ipcRenderer.invoke('im:getBinding', id),
  saveChannelBinding: (binding: Partial<ChannelBinding>) => ipcRenderer.invoke('im:saveBinding', binding),
  deleteChannelBinding: (id: string) => ipcRenderer.invoke('im:deleteBinding', id),
  testChannelBinding: (id: string, text?: string) => ipcRenderer.invoke('im:testBinding', id, text),
  listMemory: (options?: { query?: string; scopes?: MemorySearchScope[]; memoryTypes?: MemoryType[]; limit?: number; scopeType?: AgentMemoryScope; scopeId?: string }) => ipcRenderer.invoke('memory:list', options),
  saveMemory: (entry: Partial<MemoryEntry>) => ipcRenderer.invoke('memory:save', entry),
  pinMemory: (id: string, pinned: boolean) => ipcRenderer.invoke('memory:pin', id, pinned),
  deleteMemory: (id: string) => ipcRenderer.invoke('memory:delete', id),
  retryMemoryIndex: () => ipcRenderer.invoke('memory:retryIndex'),
  getMemoryIndexStatus: () => ipcRenderer.invoke('memory:indexStatus'),
  getMemoryLibrary: limit => ipcRenderer.invoke('memory:library', limit),
  memoryPreferences: patch => ipcRenderer.invoke('memory:preferences', patch),
  conversationMemory: (id, mode) => ipcRenderer.invoke('memory:conversation', id, mode),
  conversationMemoryReview: id => ipcRenderer.invoke('memory:conversation', id, undefined, true),
  getMemoryEmbeddingSettings: () => ipcRenderer.invoke('memory:getEmbeddingSettings'),
  saveMemoryEmbeddingSettings: (settings: MemoryEmbeddingSettings) => ipcRenderer.invoke('memory:setEmbeddingSettings', settings),
  getMemoryCompactionSettings: () => ipcRenderer.invoke('memory:getCompactionSettings'),
  saveMemoryCompactionSettings: (settings: MemoryCompactionSettings) => ipcRenderer.invoke('memory:setCompactionSettings', settings),
  organizeMemoryTraces: request => ipcRenderer.invoke('memory:organizeTraces', request),
  compactMemory: () => ipcRenderer.invoke('memory:compact'),
  getMemoryCompactionStatus: () => ipcRenderer.invoke('memory:compactStatus'),
  onMemoryCompactionStatusChanged: (callback: (status: MemoryCompactionStatus) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, status: MemoryCompactionStatus) => callback(status)
    ipcRenderer.on('memory:compactionStatusChanged', handler)
    return () => { ipcRenderer.removeListener('memory:compactionStatusChanged', handler) }
  },
  saveImageToFile: (imageUrl: string, defaultName?: string) => ipcRenderer.invoke('media:saveImage', imageUrl, defaultName),
  saveMarkdownToFile: (markdown: string, defaultName?: string, artifactId?: string) => ipcRenderer.invoke('media:saveMarkdown', markdown, defaultName, artifactId),
  generateStudioImage: (req: ImageStudioGenerateRequest): Promise<ImageStudioGenerateResponse> => ipcRenderer.invoke('image:generate', req),
  submitCreativeCanvasVideo: (request) => ipcRenderer.invoke('creative-canvas:video:submit', request),
  listCreativeCanvasVideos: () => ipcRenderer.invoke('creative-canvas:video:list'),
  retryCreativeCanvasVideo: (id, repair) => ipcRenderer.invoke('creative-canvas:video:retry', id, repair),
  retryCreativeCanvasAudio: (id, repair) => ipcRenderer.invoke(CREATIVE_CANVAS_AUDIO_CHANNELS.retry, id, repair),
  generateCreativeCanvasAudio: (request) => ipcRenderer.invoke(CREATIVE_CANVAS_AUDIO_CHANNELS.generate, request),
  listCreativeCanvasAudio: () => ipcRenderer.invoke(CREATIVE_CANVAS_AUDIO_CHANNELS.list),
  queryImageLibrary: (opts: ImageLibraryQuery): Promise<ImageLibraryPage> => ipcRenderer.invoke('image:library:query', opts),
  getImageLibraryData: (id: string): Promise<ImageLibraryData | null> => ipcRenderer.invoke('image:library:getData', id),
  deleteImageLibrary: (ids: string[]): Promise<{ removed: number }> => ipcRenderer.invoke('image:library:delete', ids),
  setImageLibraryFolder: (ids: string[], folder: string | undefined): Promise<{ updated: number }> => ipcRenderer.invoke('image:library:setFolder', ids, folder),
  setImageLibraryTags: (id: string, tags: string[]): Promise<{ ok: boolean }> => ipcRenderer.invoke('image:library:setTags', id, tags),
  listImageLibraryFolders: (): Promise<ImageLibraryFolderCard[]> => ipcRenderer.invoke('image:library:listFolders'),
  createImageLibraryFolder: (name: string): Promise<ImageLibraryFolderCard[]> => ipcRenderer.invoke('image:library:createFolder', name),
  exportImageLibraryFolder: (folderName: string): Promise<{ success?: boolean; canceled?: boolean; filePath?: string; count?: number; error?: string }> => ipcRenderer.invoke('image:library:exportFolder', folderName),
  exportSelectedLibraryImages: (ids: string[]): Promise<{ success?: boolean; canceled?: boolean; filePath?: string; count?: number; failed?: number; error?: string }> => ipcRenderer.invoke('image:library:exportSelected', ids),
  listImageLibraryTags: (): Promise<string[]> => ipcRenderer.invoke('image:library:listTags'),
  renameImageLibraryFolder: (oldName: string, newName: string): Promise<{ updated: number }> => ipcRenderer.invoke('image:library:renameFolder', oldName, newName),
  deleteImageLibraryFolder: (folderName: string): Promise<{ updated: number }> => ipcRenderer.invoke('image:library:deleteFolder', folderName),
  onImageLibraryChanged: (callback: (payload: { source?: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { source?: string }) => callback(payload)
    ipcRenderer.on('image:library:changed', handler)
    return () => { ipcRenderer.removeListener('image:library:changed', handler) }
  },
  optimizeImagePrompt: (req: { providerId: string; model: string; prompt: string; isNegative?: boolean }): Promise<{ ok: boolean; optimizedPrompt?: string; error?: string }> => ipcRenderer.invoke('image:prompt:optimize', req),
  quickAsk: (req: QuickAskRequest): Promise<QuickAskResult> => ipcRenderer.invoke('ai:quickAsk', req),
  requestCanvasText: request => ipcRenderer.invoke(CANVAS_TEXT_CHANNEL, request),
  runCreativeCanvasAgent: async (request, onEvent) => {
    const listener = async (_event: unknown, runId: string, event: CanvasAgentEvent) => {
      if (request.id !== runId) return
      let result: CanvasAgentToolResult | void
      try {
        result = await onEvent(event)
      } catch (error) {
        result = { error: error instanceof Error ? error.message : String(error) }
      }
      if (event.type === 'tool') {
        await ipcRenderer.invoke(CANVAS_AGENT_CHANNELS.respond, runId, event.call.id, result ?? { error: 'No canvas tool response.' }).catch(() => {})
      }
    }
    ipcRenderer.on(CANVAS_AGENT_CHANNELS.event, listener)
    try {
      return await ipcRenderer.invoke(CANVAS_AGENT_CHANNELS.run, request)
    } finally {
      ipcRenderer.removeListener(CANVAS_AGENT_CHANNELS.event, listener)
    }
  },
  stopCreativeCanvasAgent: id => ipcRenderer.invoke(CANVAS_AGENT_CHANNELS.stop, id),
  onCanvasDelivery: handle => {
    const listener = async (_event: unknown, id: string, request: CanvasOperation) => {
      let result: unknown
      try {
        result = await handle(request, () => ipcRenderer.invoke(CANVAS_DELIVERY.claim, id))
      } catch {
        result = { error: 'Could not confirm canvas state. Refresh status before retrying.' }
      }
      await ipcRenderer.invoke(CANVAS_DELIVERY.reply, id, result).catch(() => {})
    }
    ipcRenderer.on(CANVAS_DELIVERY.request, listener)
    return () => ipcRenderer.removeListener(CANVAS_DELIVERY.request, listener)
  },
  drainPendingStudioImageTasks: (): Promise<ImageStudioGenerateRequest[]> => ipcRenderer.invoke('image:studio:drainPendingTasks'),
  loadStudioImageTasks: (): Promise<ImageStudioTask[]> => ipcRenderer.invoke('image:studio:loadTasks'),
  saveStudioImageTasks: (tasks: ImageStudioTask[]) => ipcRenderer.invoke('image:studio:saveTasks', tasks),
  getUsageDaily: (from?: string, to?: string) => ipcRenderer.invoke('usage:getDaily', from, to),
  getUsageSummary: (from?: string, to?: string) => ipcRenderer.invoke('usage:getSummary', from, to),
  clearUsage: (beforeDate?: string) => ipcRenderer.invoke('usage:clear', beforeDate),
  onStudioImageTasksAdded: (callback: (payload: { count: number }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { count: number }) => callback(payload)
    ipcRenderer.on('image:studio:tasksAdded', handler)
    return () => { ipcRenderer.removeListener('image:studio:tasksAdded', handler) }
  },
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  stageChatAttachment: (file: File) => stageChatAttachment(file, request => ipcRenderer.invoke('chat:stageAttachment', request)),
  discardStagedChatAttachment: async (id: string) => { await ipcRenderer.invoke('chat:stageAttachment', { action: 'cancel', id }) },
  readUploadedAttachmentFile: (filePath: string) => ipcRenderer.invoke('chat:readUploadedAttachmentFile', filePath),
  readUploadedAttachmentBuffer: (payload: { fileName: string; fileType?: string; bytes: Uint8Array }) => ipcRenderer.invoke('chat:readUploadedAttachmentBuffer', payload),
  readUploadedOfficeFile: (filePath: string) => ipcRenderer.invoke('chat:readUploadedOfficeFile', filePath),

  // Projects
  listProjects: () => ipcRenderer.invoke('projects:list'),
  getProject: (projectId: string) => ipcRenderer.invoke('projects:get', projectId),
  getFileTree: (projectId: string) => ipcRenderer.invoke('projects:getFileTree', projectId),
  readFile: (projectId: string, filePath: string) => ipcRenderer.invoke('projects:readFile', projectId, filePath),
  writeFile: (projectId: string, filePath: string, content: string) => ipcRenderer.invoke('projects:writeFile', projectId, filePath, content),
  updateProjectAppearance: (projectId: string, updates: { name?: string; icon?: string }) => ipcRenderer.invoke('projects:updateAppearance', projectId, updates),
  exportProjectPackage: (projectId: string) => ipcRenderer.invoke('projects:exportPackage', projectId),
  importProjectPackage: () => ipcRenderer.invoke('projects:importPackage'),
  importProjectPackageFromFile: (filePath: string) => ipcRenderer.invoke('projects:importPackageFromFile', filePath),
  openProjectFolder: (projectId: string) => ipcRenderer.invoke('projects:openFolder', projectId),
  listProjectOpenTargets: () => ipcRenderer.invoke('projects:listOpenTargets'),
  openProjectDirectory: (rootPath, target) => ipcRenderer.invoke('projects:openDirectory', rootPath, target),
  deleteProject: (projectId: string, source?: 'storage') => ipcRenderer.invoke('projects:delete', projectId, source),
  onProjectChanged: (callback: (event: { action: string; projectId: string; port?: number }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { action: string; projectId: string; port?: number }) => callback(event)
    ipcRenderer.on('projects:changed', handler)
    return () => { ipcRenderer.removeListener('projects:changed', handler) }
  },

  // Runtime
  startProject: (projectId: string) => ipcRenderer.invoke('runtime:start', projectId),
  stopProject: (projectId: string) => ipcRenderer.invoke('runtime:stop', projectId),
  getProjectStatus: (projectId: string) => ipcRenderer.invoke('runtime:status', projectId),
  openProjectWindow: (projectId: string) => ipcRenderer.invoke('runtime:openWindow', projectId),
  getOpenWindows: () => ipcRenderer.invoke('runtime:getOpenWindows'),
  focusProjectWindow: (projectId: string) => ipcRenderer.invoke('runtime:focusWindow', projectId),
  onProjectWindowClosed: (callback: (event: { projectId: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { projectId: string }) => callback(event)
    ipcRenderer.on('project:windowClosed', handler)
    return () => { ipcRenderer.removeListener('project:windowClosed', handler) }
  },
  onProjectOpenInShell: (callback: (event: { projectId: string; mode?: 'embed' | 'window' }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { projectId: string; mode?: 'embed' | 'window' }) => callback(event)
    ipcRenderer.on('project:openInShell', handler)
    return () => { ipcRenderer.removeListener('project:openInShell', handler) }
  },
  onBrowserOpenUrlInDock: (callback: (event: { url: string; webContentsId?: number }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { url: string; webContentsId?: number }) => callback(event)
    ipcRenderer.on('browser:openUrlInDock', handler)
    return () => { ipcRenderer.removeListener('browser:openUrlInDock', handler) }
  },
  onWorkspaceOpenTab: (callback: (event: { kind: string; payload?: Record<string, unknown>; conversationId?: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { kind: string; payload?: Record<string, unknown>; conversationId?: string }) => callback(event)
    ipcRenderer.on('workspace:openTab', handler)
    return () => { ipcRenderer.removeListener('workspace:openTab', handler) }
  },
  onWorkspaceTabControl: (callback: (payload: WorkspaceTabControlRequestEnvelope) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: WorkspaceTabControlRequestEnvelope) => callback(payload)
    ipcRenderer.on('workspace:tabControl', handler)
    return () => { ipcRenderer.removeListener('workspace:tabControl', handler) }
  },
  resolveWorkspaceTabControl: (payload: WorkspaceTabControlResponseEnvelope) => {
    ipcRenderer.send('workspace:tabControlResult', payload)
  },
  onWorkspaceDocumentDraft: (callback: (payload: Record<string, unknown>) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: Record<string, unknown>) => callback(payload)
    ipcRenderer.on('workspace:documentDraft', handler)
    return () => { ipcRenderer.removeListener('workspace:documentDraft', handler) }
  },
  watchDocumentFile: (filePath: string) => ipcRenderer.invoke('document:watchFile', filePath),
  unwatchDocumentFile: (filePath: string) => ipcRenderer.invoke('document:unwatchFile', filePath),
  onDocumentFileChanged: (callback: (payload: { filePath: string; mtimeMs: number; size: number }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { filePath: string; mtimeMs: number; size: number }) => callback(payload)
    ipcRenderer.on('workspace:documentFileChanged', handler)
    return () => { ipcRenderer.removeListener('workspace:documentFileChanged', handler) }
  },
  getSystemStatus: () => ipcRenderer.invoke('system:getStatus'),
  getStorageUsage: () => ipcRenderer.invoke('storage:getUsage'),
  getStorageConversationDetails: (id: string) => ipcRenderer.invoke('storage:conversationDetails', id),
  cleanStorage: (targets: CleanupTarget[]) => ipcRenderer.invoke('storage:clean', targets),
  openStorageFolder: (folder?: string) => ipcRenderer.invoke('storage:openFolder', folder),
  getComputerUsePermissions: () => ipcRenderer.invoke('permissions:getComputerUse'),
  refreshComputerUsePermissions: () => ipcRenderer.invoke('permissions:refreshComputerUse'),
  requestComputerUsePermissions: (target?: ComputerUsePermissionTarget) => ipcRenderer.invoke('permissions:requestComputerUse', target),
  startComputerUseAppDrag: () => ipcRenderer.send('permissions:startComputerUseAppDrag'),
  revealComputerUseApp: () => ipcRenderer.invoke('permissions:revealComputerUseApp'),

  // Process management
  getProcessSnapshot: () => ipcRenderer.invoke('process:getSnapshot'),
  restartManagedProcess: (projectId: string) => ipcRenderer.invoke('process:restart', projectId),
  stopManagedProcess: (projectId: string) => ipcRenderer.invoke('process:stop', projectId),
  forceKillManagedProcess: (projectId: string) => ipcRenderer.invoke('process:forceKill', projectId),
  killOrphanProcess: (pid: number) => ipcRenderer.invoke('process:killOrphan', pid),

  // LAN
  getLanInfo: () => ipcRenderer.invoke('lan:getInfo'),
  getProjectLanUrl: (projectId: string) => ipcRenderer.invoke('projects:getLanUrl', projectId),

  // Data
  queryData: (projectId: string, sql: string) => ipcRenderer.invoke('data:query', projectId, sql),
  getDataSummary: (projectId: string) => ipcRenderer.invoke('data:summary', projectId),
  appDatabase: {
    overview: () => ipcRenderer.invoke('appDatabase:overview'),
    page: (table, page, pageSize) => ipcRenderer.invoke('appDatabase:page', table, page, pageSize),
    record: (table, rowId) => ipcRenderer.invoke('appDatabase:record', table, rowId),
    lightApp: id => ipcRenderer.invoke('appDatabase:lightApp', id)
  },
  listAllDatabases: () => ipcRenderer.invoke('data:listAll'),
  queryTable: (projectId: string, tableName: string, page: number, pageSize: number) => ipcRenderer.invoke('data:queryTable', projectId, tableName, page, pageSize),
  getTableSchema: (projectId: string) => ipcRenderer.invoke('data:getSchema', projectId),

  // Settings
  getAISettings: () => ipcRenderer.invoke('settings:getAI'),
  saveAISettings: (config: AISettings) => ipcRenderer.invoke('settings:saveAI', config),
  getProviders: () => ipcRenderer.invoke('settings:getProviders'),
  fetchProviderModels: (input: { providerId?: string; baseUrl: string; apiKey: string; apiProtocol?: '' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`; catalogAccessKeyId?: string; catalogSecretAccessKey?: string; catalogEdition?: 'personal' | 'enterprise' }) => ipcRenderer.invoke('settings:fetchProviderModels', input),
  detectProviderProtocol: (input: { baseUrl: string; apiKey: string; model: string }) => ipcRenderer.invoke('settings:detectProviderProtocol', input),
  saveProviders: (config: AIProvidersConfig) => ipcRenderer.invoke('settings:saveProviders', config),
  testEmbeddingModel: (input: { providerId: string; modelId: string }) => ipcRenderer.invoke('settings:testEmbeddingModel', input),
  onProvidersChanged: (callback: (config: AIProvidersConfig) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, config: AIProvidersConfig) => callback(config)
    ipcRenderer.on('settings:providersChanged', handler)
    return () => { ipcRenderer.removeListener('settings:providersChanged', handler) }
  },
  onAppPreferencesChanged: callback => {
    const handler = (_event: Electron.IpcRendererEvent, section: 'launcher' | null) => callback(section)
    ipcRenderer.on('settings:appPreferencesChanged', handler)
    return () => { ipcRenderer.removeListener('settings:appPreferencesChanged', handler) }
  },
  getThemePreference: () => ipcRenderer.invoke('settings:getThemePreference'),
  saveThemePreference: (preference: ThemePreference) => ipcRenderer.invoke('settings:saveThemePreference', preference),
  getThemePalette: () => ipcRenderer.invoke('settings:getThemePalette'),
  saveThemePalette: palette => ipcRenderer.invoke('settings:saveThemePalette', palette),
  onThemePaletteChanged: callback => onDesktopEvent('settings:themePaletteChanged', callback),
  getLocalePreference: () => ipcRenderer.invoke('settings:getLanguagePreference'),
  saveLocalePreference: (preference: LanguagePreference) => ipcRenderer.invoke('settings:saveLanguagePreference', preference),
  getAIExecutionPreferences: () => ipcRenderer.invoke('settings:getAIExecutionPreferences'),
  saveAIExecutionPreferences: (preferences: AIExecutionPreferences) => ipcRenderer.invoke('settings:saveAIExecutionPreferences', preferences),
  getCliInstallStatus: () => ipcRenderer.invoke('settings:getCliInstallStatus'),
  setCliInstalled: enabled => ipcRenderer.invoke('settings:setCliInstalled', enabled),
  getPrivacyRedaction: () => ipcRenderer.invoke('settings:getPrivacyRedaction'),
  savePrivacyRedaction: (enabled: boolean) => ipcRenderer.invoke('settings:savePrivacyRedaction', enabled),
  listPrivacyRedactions: () => ipcRenderer.invoke('settings:listPrivacyRedactions'),
  revealPrivacyRedaction: (id: string) => ipcRenderer.invoke('settings:revealPrivacyRedaction', id),
  clearPrivacyRedactions: () => ipcRenderer.invoke('settings:clearPrivacyRedactions'),
  getChatFontPreferences: () => ipcRenderer.invoke('settings:getChatFontPreferences'),
  saveChatFontPreferences: (preferences: ChatFontPreferences) => ipcRenderer.invoke('settings:saveChatFontPreferences', preferences),
  getMcpServers: () => ipcRenderer.invoke('settings:getMcpServers'),
  saveMcpServers: (servers: MCPServerConfig[]) => ipcRenderer.invoke('settings:saveMcpServers', servers),
  getMcpState: () => ipcRenderer.invoke('settings:getMcpState'),
  lookupMcpSkill: (serverId, uri) => ipcRenderer.invoke('settings:lookupMcpSkill', serverId, uri),
  refreshMcpServer: (serverId?: string) => ipcRenderer.invoke('settings:refreshMcpServer', serverId),
  disconnectMcpServer: (serverId: string) => ipcRenderer.invoke('settings:disconnectMcpServer', serverId),
  onMcpStateChanged: (callback: (state: MCPStateSnapshot) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, state: MCPStateSnapshot) => callback(state)
    ipcRenderer.on('settings:mcpStateChanged', handler)
    return () => { ipcRenderer.removeListener('settings:mcpStateChanged', handler) }
  },
  listAILogConversations: () => ipcRenderer.invoke('settings:listAILogConversations'),
  getAILogConversation: (conversationId: string) => ipcRenderer.invoke('settings:getAILogConversation', conversationId),
  deleteAILogConversation: (conversationId: string, source?: 'storage') => ipcRenderer.invoke('settings:deleteAILogConversation', conversationId, source),
  exportAppConfig: () => ipcRenderer.invoke('settings:exportConfig'),
  importAppConfig: () => ipcRenderer.invoke('settings:importConfig'),
  getLaunchMode: (projectId: string) => ipcRenderer.invoke('settings:getLaunchMode', projectId),
  saveLaunchMode: (projectId: string, mode: 'embed' | 'window') => ipcRenderer.invoke('settings:saveLaunchMode', projectId, mode),
  getLaunchpadLayout: () => ipcRenderer.invoke('settings:getLaunchpadLayout'),
  saveLaunchpadLayout: (layout: LaunchpadLayout) => ipcRenderer.invoke('settings:saveLaunchpadLayout', layout),
  getWebApps: () => ipcRenderer.invoke('settings:getWebApps'),
  saveWebApps: (webApps: WebAppShortcut[]) => ipcRenderer.invoke('settings:saveWebApps', webApps),
  getPinnedDockApps: () => ipcRenderer.invoke('settings:getPinnedDockApps'),
  savePinnedDockApps: (apps: PinnedDockApp[]) => ipcRenderer.invoke('settings:savePinnedDockApps', apps),
  listScheduledTasks: () => ipcRenderer.invoke('scheduler:listTasks'),
  saveScheduledTask: (task: ScheduledTaskDefinition) => ipcRenderer.invoke('scheduler:saveTask', task),
  deleteScheduledTask: (taskId: string) => ipcRenderer.invoke('scheduler:deleteTask', taskId),
  runScheduledTaskNow: (taskId: string) => ipcRenderer.invoke('scheduler:runNow', taskId),
  getScheduledTaskModelSettings: () => ipcRenderer.invoke('scheduler:getModelSettings'),
  setScheduledTaskModelSettings: (payload: { providerId?: string | null; modelId?: string | null }) =>
    ipcRenderer.invoke('scheduler:setModelSettings', payload),
  listScheduledTaskReports: (taskId?: string) => ipcRenderer.invoke('scheduler:listReports', taskId),
  getScheduledTaskReport: (reportId: string) => ipcRenderer.invoke('scheduler:getReport', reportId),
  onScheduledTasksChanged: (callback: (tasks: ScheduledTaskDefinition[]) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, tasks: ScheduledTaskDefinition[]) => callback(tasks)
    ipcRenderer.on('scheduler:tasksChanged', handler)
    return () => { ipcRenderer.removeListener('scheduler:tasksChanged', handler) }
  },
  onScheduledTaskReportsChanged: (callback: (reports: ScheduledTaskRunReport[]) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, reports: ScheduledTaskRunReport[]) => callback(reports)
    ipcRenderer.on('scheduler:reportsChanged', handler)
    return () => { ipcRenderer.removeListener('scheduler:reportsChanged', handler) }
  },
  onScheduledTaskReportRequested: (callback: (report: ScheduledTaskRunReport) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, report: ScheduledTaskRunReport) => callback(report)
    ipcRenderer.on('scheduler:reportRequested', handler)
    return () => { ipcRenderer.removeListener('scheduler:reportRequested', handler) }
  },
  onScheduledTaskPermission: (callback: (card: ScheduledTaskPermission | null) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, card: ScheduledTaskPermission | null) => callback(card)
    ipcRenderer.on('scheduler:permissionChanged', handler)
    ipcRenderer.send('scheduler:permissionListener', true)
    return () => {
      ipcRenderer.removeListener('scheduler:permissionChanged', handler)
      ipcRenderer.send('scheduler:permissionListener', false)
    }
  },
  respondScheduledTaskPermission: (cardId: string, approved: boolean) =>
    ipcRenderer.send('scheduler:permissionResponse', { cardId, approved }),
  listLongTermGoals: () => ipcRenderer.invoke('longTermGoals:list'),
  getBotHistoryPage: (goalId: string, before?: number) => ipcRenderer.invoke('longTermGoals:historyPage', goalId, before),
  getLongTermGoalSnapshot: (goalId?: string) => ipcRenderer.invoke('longTermGoals:getSnapshot', goalId),
  saveLongTermGoal: (goal: LongTermGoalSaveInput) => ipcRenderer.invoke('longTermGoals:save', goal),
  renameLongTermGoal: (goalId: string, title: string) => ipcRenderer.invoke('longTermGoals:rename', goalId, title),
  setLongTermGoalStatus: (goalId: string, status: LongTermGoalDefinition['status']) => ipcRenderer.invoke('longTermGoals:setStatus', goalId, status),
  deleteLongTermGoal: (goalId: string) => ipcRenderer.invoke('longTermGoals:delete', goalId),
  deleteLongTermGoalMemory: (goalId: string, memoryId: string) => ipcRenderer.invoke('longTermGoals:deleteMemory', goalId, memoryId),
  runLongTermGoalNow: (goalId: string) => ipcRenderer.invoke('longTermGoals:runNow', goalId),
  compactLongTermGoalMemory: (goalId: string, streamId?: string) => ipcRenderer.invoke('longTermGoals:compactMemory', goalId, streamId),
  sendLongTermGoalMessage: (goalId: string, content: string, images?: string[]) => ipcRenderer.invoke('longTermGoals:message', goalId, content, images),
  stopLongTermGoalStream: (streamId: string) => ipcRenderer.invoke('longTermGoals:stopStream', streamId),
  streamLongTermGoalMessage: (goalId: string, content: string, streamId: string, images?: string[]) => ipcRenderer.invoke('longTermGoals:streamMessage', goalId, content, streamId, images),
  streamLongTermGoalCreate: (content: string, options: BotCreationOptions | undefined, streamId: string) => ipcRenderer.invoke('longTermGoals:streamCreate', content, options, streamId),
  applyLongTermGoalChangeSet: (changeSetId: string, approvedRequestIds?: string[]) => ipcRenderer.invoke('longTermGoals:applyChangeSet', changeSetId, approvedRequestIds),
  cancelLongTermGoalChangeSet: (changeSetId: string) => ipcRenderer.invoke('longTermGoals:cancelChangeSet', changeSetId),
  applyLongTermGoalCreation: (changeSetId: string, approvedRequestIds?: string[], launch?: BotLaunchOptions) => ipcRenderer.invoke('longTermGoals:applyCreation', changeSetId, approvedRequestIds, launch),
  cancelLongTermGoalCreation: (changeSetId: string) => ipcRenderer.invoke('longTermGoals:cancelCreation', changeSetId),
  answerLongTermGoalIntervention: (goalId: string, interventionId: string, answers: Array<{ questionId: string; selectedOption?: string | null; customAnswer?: string | null }>, streamId?: string) => ipcRenderer.invoke('longTermGoals:answerIntervention', goalId, interventionId, answers, streamId),
  onLongTermGoalsChanged: (callback: (goals: LongTermGoalDefinition[]) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, goals: LongTermGoalDefinition[]) => callback(goals)
    ipcRenderer.on('longTermGoals:goalsChanged', handler)
    return () => { ipcRenderer.removeListener('longTermGoals:goalsChanged', handler) }
  },
  onLongTermGoalSnapshotChanged: (callback: (snapshot: LongTermGoalSnapshot) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, snapshot: LongTermGoalSnapshot) => callback(snapshot)
    ipcRenderer.on('longTermGoals:snapshotChanged', handler)
    return () => { ipcRenderer.removeListener('longTermGoals:snapshotChanged', handler) }
  },
  onLongTermGoalInterventionRequested: (callback: (intervention: LongTermGoalIntervention) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, intervention: LongTermGoalIntervention) => callback(intervention)
    ipcRenderer.on('longTermGoals:interventionRequested', handler)
    return () => { ipcRenderer.removeListener('longTermGoals:interventionRequested', handler) }
  },
  onLongTermGoalStreamEvent: (streamId: string, callback: (event: LongTermGoalStreamEvent) => void) => {
    const channel = `longTermGoals:stream-event:${streamId}`
    const handler = (_e: Electron.IpcRendererEvent, event: LongTermGoalStreamEvent) => callback(event)
    ipcRenderer.on(channel, handler)
    return () => { ipcRenderer.removeListener(channel, handler) }
  },
  onLongTermGoalRunProgress: (callback: (payload: { goalId: string; run: LongTermGoalRun }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { goalId: string; run: LongTermGoalRun }) => callback(payload)
    ipcRenderer.on('longTermGoals:runProgress', handler)
    return () => { ipcRenderer.removeListener('longTermGoals:runProgress', handler) }
  },
  getBotWorkspaceRoot: goalId => ipcRenderer.invoke('botWorkspace:root', goalId),
  getBotWorkspaceInfo: (goalId: string) => ipcRenderer.invoke('botWorkspace:info', goalId),
  pickBotWorkspaceFiles: (goalId: string) => ipcRenderer.invoke('botWorkspace:pickFiles', goalId),
  openBotWorkspaceFolder: (goalId: string) => ipcRenderer.invoke('botWorkspace:openFolder', goalId),
  listBotTriggers: (goalId: string) => ipcRenderer.invoke('botTriggers:list', goalId),
  saveBotTrigger: (goalId: string, input: BotTriggerInput) => ipcRenderer.invoke('botTriggers:save', goalId, input),
  deleteBotTrigger: (goalId: string, triggerId: string) => ipcRenderer.invoke('botTriggers:delete', goalId, triggerId),
  onBotTriggersChanged: (callback: (snapshot: BotTriggerSnapshot) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, snapshot: BotTriggerSnapshot) => callback(snapshot)
    ipcRenderer.on('botTriggers:changed', handler)
    return () => { ipcRenderer.removeListener('botTriggers:changed', handler) }
  },
  resolveBotCapabilityRequest: (goalId: string, requestId: string, decision: 'approve' | 'reject') =>
    ipcRenderer.invoke('longTermGoals:resolveCapabilityRequest', goalId, requestId, decision),
  listBotHandoffs: (goalId?: string) => ipcRenderer.invoke('botHandoffs:list', goalId),
  onBotHandoffsChanged: (callback: (records: BotHandoffRecord[]) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, records: BotHandoffRecord[]) => callback(records)
    ipcRenderer.on('botHandoffs:changed', handler)
    return () => { ipcRenderer.removeListener('botHandoffs:changed', handler) }
  },
  pickBotExtraFolder: () => ipcRenderer.invoke('botWorkspace:pickExtraFolder'),
  listBotAskUserRequests: () => ipcRenderer.invoke('botAskUser:list'),
  answerBotAskUserRequest: (requestId: string, answers: BotAskUserAnswer[]) =>
    ipcRenderer.invoke('botAskUser:answer', requestId, answers),
  onBotAskUserRequest: (callback: (request: BotAskUserPendingRequest) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, request: BotAskUserPendingRequest) => callback(request)
    ipcRenderer.on('botAskUser:request', handler)
    return () => { ipcRenderer.removeListener('botAskUser:request', handler) }
  },
  onBotAskUserRequestsChanged: (callback: (requests: BotAskUserPendingRequest[]) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, requests: BotAskUserPendingRequest[]) => callback(requests)
    ipcRenderer.on('botAskUser:changed', handler)
    return () => { ipcRenderer.removeListener('botAskUser:changed', handler) }
  },
  onBotAskUserCancelled: (callback: (payload: { requestId: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { requestId: string }) => callback(payload)
    ipcRenderer.on('botAskUser:cancelled', handler)
    return () => { ipcRenderer.removeListener('botAskUser:cancelled', handler) }
  },

  // Cost Settings
  getCostSettings: () => ipcRenderer.invoke('settings:getCostSettings'),
  saveCostSettings: (settings: CostSettings) => ipcRenderer.invoke('settings:saveCostSettings', settings),

  // Skills
  listSkills: () => ipcRenderer.invoke('skills:list'),
  readSkillFile: (id, relativePath) => ipcRenderer.invoke('skills:readFile', id, relativePath),
  importSkills: (kind) => ipcRenderer.invoke('skills:import', kind),
  revealSkill: (id) => ipcRenderer.invoke('skills:reveal', id),
  importSkillContent: (name: string, content: string, description?: string) => ipcRenderer.invoke('skills:importContent', name, content, description),
  deleteSkill: (id: string) => ipcRenderer.invoke('skills:delete', id),
  setActiveSkills: (skillIds: string[]) => ipcRenderer.invoke('skills:setActive', skillIds),
  onSkillsChanged: (callback: (event: { action: string; count?: number; id?: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: { action: string; count?: number; id?: string }) => callback(event)
    ipcRenderer.on('skills:changed', handler)
    return () => { ipcRenderer.removeListener('skills:changed', handler) }
  },

  // Plugins
  plugins: {
    list: () => ipcRenderer.invoke('plugins:list'),
    get: (id: string) => ipcRenderer.invoke('plugins:get', id),
    save: (input: PluginSaveInput) => ipcRenderer.invoke('plugins:save', input),
    validate: (input: { manifest: Record<string, unknown>; files: Record<string, string> }) => ipcRenderer.invoke('plugins:validate', input),
    delete: (id: string) => ipcRenderer.invoke('plugins:delete', id),
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('plugins:setEnabled', id, enabled),
    setConfig: (id: string, config: Record<string, unknown>) => ipcRenderer.invoke('plugins:setConfig', id, config),
    test: (input: PluginTestInput | string, mode?: 'offline' | 'live') => typeof input === 'string'
      ? ipcRenderer.invoke('plugins:test', { id: input, ...(mode ? { mode } : {}) })
      : ipcRenderer.invoke('plugins:test', input),
    logs: (id: string) => ipcRenderer.invoke('plugins:logs', id),
    reveal: (id: string) => ipcRenderer.invoke('plugins:reveal', id),
    onChanged: (callback: (payload?: { id?: string }) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, payload?: { id?: string }) => callback(payload)
      ipcRenderer.on('plugins:changed', handler)
      return () => { ipcRenderer.removeListener('plugins:changed', handler) }
    }
  },

  // Window controls
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  getWindowBounds: () => ipcRenderer.invoke('window:getBounds'),
  ensureWindowWidth: (minimumWidth: number, options?: { animate?: boolean; durationMs?: number; allowShrink?: boolean }) => ipcRenderer.invoke('window:ensureWidth', minimumWidth, options),
  setMinimumWindowWidth: (minimumWidth: number) => ipcRenderer.invoke('window:setMinimumWidth', minimumWidth),

  // Auth (in-app authorization dialogs)
  onAuthRequest: (callback: (request: AuthRequestPayload) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, request: AuthRequestPayload) => callback(request)
    ipcRenderer.on('auth:request', handler)
    return () => { ipcRenderer.removeListener('auth:request', handler) }
  },
  onAuthResolved: (callback: (payload: { requestId: string; approved: boolean }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { requestId: string; approved: boolean }) => callback(payload)
    ipcRenderer.on('auth:resolved', handler)
    return () => { ipcRenderer.removeListener('auth:resolved', handler) }
  },
  respondAuth: (requestId: string, approved: boolean) => {
    ipcRenderer.send('auth:response', { requestId, approved })
  },
  onSudoPasswordRequest: (callback: (req: { requestId: string; conversationId?: string; sessionId?: string; command: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, req: { requestId: string; conversationId?: string; sessionId?: string; command: string }) => callback(req)
    ipcRenderer.on('auth:sudo-request', handler)
    return () => { ipcRenderer.removeListener('auth:sudo-request', handler) }
  },
  respondSudoPassword: (requestId: string, password: string | null) => {
    ipcRenderer.send('auth:sudo-response', { requestId, password })
  },
  onAskUserRequest: (callback: (request: { requestId: string; conversationId?: string; sessionId?: string; questions: Array<{ id: string; question: string; options: string[] }> }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, request: { requestId: string; conversationId?: string; sessionId?: string; questions: Array<{ id: string; question: string; options: string[] }> }) => callback(request)
    ipcRenderer.on('askUser:request', handler)
    return () => { ipcRenderer.removeListener('askUser:request', handler) }
  },
  onAskUserCancelled: (callback: (payload: { requestId: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { requestId: string }) => callback(payload)
    ipcRenderer.on('askUser:cancelled', handler)
    return () => { ipcRenderer.removeListener('askUser:cancelled', handler) }
  },
  respondAskUser: (requestId: string, answers: Array<{ questionId: string; selectedOption: string | null; customAnswer: string | null }> | null) => {
    ipcRenderer.send('askUser:response', { requestId, answers })
  },

  // Document import / preview / selection
  pickDocumentFiles: () => ipcRenderer.invoke('document:pickFiles'),
  pickOfficeFiles: () => ipcRenderer.invoke('office:pickFiles'),
  importDocument: (filePath: string) => ipcRenderer.invoke('document:import', filePath),
  resolveLocalFile: request => ipcRenderer.invoke('localFile:resolve', request),
  localFileAction: (filePath, action) => ipcRenderer.invoke('localFile:action', filePath, action),
  localFileMenu: (file, preview) => ipcRenderer.invoke('localFile:menu', file, preview),
  createInMemoryDocument: (payload: { title?: string; markdown: string }) => ipcRenderer.invoke('document:createInMemory', payload),
  listDocuments: () => ipcRenderer.invoke('document:list'),
  stageOfficeEdits: (request: OfficeEditRequest) => ipcRenderer.invoke('document:stageOfficeEdits', request),
  rewriteDocumentText: (request: DocumentRewriteRequest) => ipcRenderer.invoke('document:rewriteText', request),
  applyDocumentDraft: (payload: { artifactId: string; sourceSha256?: string; draftPath?: string }) => ipcRenderer.invoke('document:applyDraft', payload),
  saveDocumentDraftAs: (payload: { artifactId: string; defaultName?: string; draftPath?: string }) => ipcRenderer.invoke('document:saveDraftAs', payload),
  discardDocumentDraft: (artifactId: string, draftPath?: string) => ipcRenderer.invoke('document:discardDraft', artifactId, draftPath),
  getDocumentDraft: (filePath: string) => ipcRenderer.invoke('document:getDraft', filePath),
  refreshDocumentFromDisk: (filePath: string) => ipcRenderer.invoke('document:refreshFromDisk', filePath),
  buildDocumentFileContextPrompt: (artifactIds: string[]) => ipcRenderer.invoke('document:buildFileContextPrompt', artifactIds),
  getDocument: (artifactId: string) => ipcRenderer.invoke('document:get', artifactId),
  ensureDocumentRenderPreview: (artifactId: string) => ipcRenderer.invoke('document:ensureRenderPreview', artifactId),
  loadWorkbookPage: (artifactId, sheetIndex, rowStart, columnStart) => ipcRenderer.invoke('document:workbookPage', artifactId, sheetIndex, rowStart, columnStart),
  getDocumentRenderData: (artifactId: string) => ipcRenderer.invoke('document:getRenderData', artifactId),
  openDocumentOriginal: (artifactId: string) => ipcRenderer.invoke('document:openOriginal', artifactId),
  removeDocument: (artifactId: string) => ipcRenderer.invoke('document:remove', artifactId),
  createDocumentSelection: (payload: { artifactId: string; nodeIds: string[]; label: string; color: string; excerpt?: string }) => ipcRenderer.invoke('document:createSelection', payload),
  removeDocumentSelection: (regionId: string) => ipcRenderer.invoke('document:removeSelection', regionId),
  updateDocumentSelectionLabel: (regionId: string, label: string) => ipcRenderer.invoke('document:updateSelectionLabel', regionId, label),
  getDocumentSelections: (artifactId: string) => ipcRenderer.invoke('document:getSelections', artifactId),
  buildDocumentSelectionsPrompt: (regionIds?: string[]) => ipcRenderer.invoke('document:buildSelectionsPrompt', regionIds),
  getDocumentEditSourceState: (artifactId: string) => ipcRenderer.invoke('document:getEditSourceState', artifactId),
  pickDocumentEditImage: () => ipcRenderer.invoke('document:pickEditImage'),
  exportDocumentEditCopy: (request: DocumentEditExportRequest) => ipcRenderer.invoke('document:exportEditCopy', request),

  // Folder workspace preview
  pickFolderWorkspace: (options) => ipcRenderer.invoke('folderWorkspace:pickFolder', options),
  getProjectWorkspaceRoot: (projectId) => ipcRenderer.invoke('folderWorkspace:projectRoot', projectId),
  listFolderWorkspaceFiles: (rootPath: string) => ipcRenderer.invoke('folderWorkspace:listFiles', rootPath),
  readFolderWorkspaceFile: (rootPath: string, filePath: string) => ipcRenderer.invoke('folderWorkspace:readFile', rootPath, filePath),

  // Sidebar project folders (user-registered directories)
  listCustomProjects: () => ipcRenderer.invoke('sidebarProjects:listCustom'),
  addCustomProject: (rootPath: string, name?: string) => ipcRenderer.invoke('sidebarProjects:addCustom', rootPath, name),
  removeCustomProject: (id: string) => ipcRenderer.invoke('sidebarProjects:removeCustom', id),
  onFolderWorkspaceChanged: (callback: (event: FolderWorkspaceChangeEvent) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: FolderWorkspaceChangeEvent) => callback(event)
    ipcRenderer.on('folderWorkspace:changed', handler)
    return () => { ipcRenderer.removeListener('folderWorkspace:changed', handler) }
  },

  // Terminal sessions (workspace terminal tabs)
  createTerminalSession: (options: TerminalSessionCreateOptions) => ipcRenderer.invoke('terminal:create', options),
  attachTerminalSession: (sessionId: string) => ipcRenderer.invoke('terminal:attach', sessionId),
  writeTerminalSession: (sessionId: string, data: string) => ipcRenderer.invoke('terminal:write', sessionId, data),
  resizeTerminalSession: (sessionId: string, cols: number, rows: number) => ipcRenderer.invoke('terminal:resize', sessionId, cols, rows),
  killTerminalSession: (sessionId: string) => ipcRenderer.invoke('terminal:kill', sessionId),
  snapshotTerminalSession: (sessionId: string, request?: TerminalSnapshotRequest) => ipcRenderer.invoke('terminal:snapshot', sessionId, request),
  setActiveTerminalSession: (sessionId: string | null, conversationId?: string | null) => ipcRenderer.invoke('terminal:setActive', sessionId, conversationId),
  onTerminalData: (sessionId: string, callback: (event: TerminalDataEvent) => void) => {
    const channel = `terminal:data:${sessionId}`
    const handler = (_e: Electron.IpcRendererEvent, event: TerminalDataEvent) => callback(event)
    ipcRenderer.on(channel, handler)
    return () => { ipcRenderer.removeListener(channel, handler) }
  },
  onTerminalExit: (sessionId: string, callback: (event: TerminalExitEvent) => void) => {
    const channel = `terminal:exit:${sessionId}`
    const handler = (_e: Electron.IpcRendererEvent, event: TerminalExitEvent) => callback(event)
    ipcRenderer.on(channel, handler)
    return () => { ipcRenderer.removeListener(channel, handler) }
  },

  // Daily suggestions (chat empty state)
  getDailySuggestionSnapshot: () => ipcRenderer.invoke('dailySuggestions:getSnapshot'),
  getDailySuggestionPreferences: () => ipcRenderer.invoke('dailySuggestions:getPreferences'),
  saveDailySuggestionPreferences: (preferences: DailySuggestionPreferences) => ipcRenderer.invoke('dailySuggestions:savePreferences', preferences),
  generateDailySuggestionsNow: () => ipcRenderer.invoke('dailySuggestions:generateNow'),
  dismissDailySuggestion: (suggestionId: string) => ipcRenderer.invoke('dailySuggestions:dismiss', suggestionId),
  recordDailySuggestionPick: (suggestionId: string) => ipcRenderer.invoke('dailySuggestions:recordPick', suggestionId),
  markDailySuggestionsSeen: () => ipcRenderer.invoke('dailySuggestions:markSeen'),
  shuffleKnowledgeSuggestion: () => ipcRenderer.invoke('dailySuggestions:shuffleKnowledge'),
  refreshKnowledgeSuggestionCard: (suggestionId: string) => ipcRenderer.invoke('dailySuggestions:refreshKnowledgeCard', suggestionId),
  replenishKnowledgePool: () => ipcRenderer.invoke('dailySuggestions:replenishKnowledgePool'),
  openExternalUrl: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  onDailySuggestionsChanged: (callback: (snapshot: DailySuggestionSnapshot) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, snapshot: DailySuggestionSnapshot) => callback(snapshot)
    ipcRenderer.on('dailySuggestions:changed', handler)
    return () => { ipcRenderer.removeListener('dailySuggestions:changed', handler) }
  }
} satisfies ElectronAPI)
