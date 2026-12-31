import { AsyncLocalStorage } from 'node:async_hooks'
import type { BrowserWindow } from 'electron'
import type { RustHarnessEngine } from '../../src/main/ai-harness/rust-harness-engine.js'
import type { ProjectFS } from '../../src/main/project-fs/project-fs.js'
import type { ProjectPackageService } from '../../src/main/project-fs/project-package-service.js'
import type { UpdateService } from '../../src/main/app-update/update-service.js'
import type { ProjectDataAccess } from '../../src/main/project-data-access/data-access.js'
import type { SystemService } from '../../src/main/system-capabilities/system-service.js'
import type { SettingsStore, AIExecutionAuthMode } from '../../src/main/settings/settings-store.js'
import type { ChatHistoryStore } from '../../src/main/settings/chat-history.js'
import type { AILogStore } from '../../src/main/settings/ai-log-store.js'
import type { ImageLibraryStore } from '../../src/main/settings/image-library-store.js'
import type { StudioTaskStore } from '../../src/main/settings/studio-task-store.js'
import type { UsageStore } from '../../src/main/settings/usage-store.js'
import type { ImageStudioGenerateRequest } from '../../src/shared/image-studio-types.js'
import type { CreativeCanvasAudioAsset } from '../../src/shared/creative-canvas-audio.js'
import type { CreativeCanvasVideoJob } from '../../src/shared/creative-canvas-video.js'
import type { SkillStore } from '../../src/main/settings/skill-store.js'
import type { AgentStore } from '../../src/main/settings/agent-store.js'
import type { AgentGroupStore } from '../../src/main/settings/agent-group-store.js'
import type { ScheduledTaskStore } from '../../src/main/settings/scheduled-task-store.js'
import type { LongTermGoalStore } from '../../src/main/settings/long-term-goal-store.js'
import type { ChannelBindingStore } from '../../src/main/im/channel-binding-store.js'
import type { ImGatewayService } from '../../src/main/im/im-gateway-service.js'
import type { RustHarnessClient } from './rust-harness-client.js'
import type { MemoryCompactionResult, MemoryCompactionStatus } from '../../src/shared/agent-workspace-types.js'
import type { DocumentStore } from '../../src/main/document-workbench/document-store.js'
import type { MCPService } from '../../src/main/mcp/mcp-service.js'
import type { ScheduledTaskService } from '../../src/main/scheduler/scheduled-task-service.js'
import type { TerminalManager } from './terminal/terminal-manager.js'
import type { LongTermGoalService } from '../../src/main/long-term-goals/long-term-goal-service.js'
import type { BotTriggerService } from '../../src/main/long-term-goals/bot-triggers.js'
import type { BotHandoffService } from '../../src/main/long-term-goals/bot-handoffs.js'
import type { DailySuggestionStore } from '../../src/main/settings/daily-suggestion-store.js'
import type { DailySuggestionService } from '../../src/main/suggestions/daily-suggestion-service.js'
import type { PageAutomationRendererResult } from '../../src/shared/page-automation-types.js'
import type { WorkspaceTabControlResult } from '../../src/shared/workspace-control-types.js'
import type { LocalAgentRegistry } from '../../src/main/local-agents/registry.js'
import { t } from '../../src/main/i18n/main-i18n.js'

export type WindowBounds = ReturnType<BrowserWindow['getBounds']>
export type EnsureWindowWidthOptions = {
  animate?: boolean
  durationMs?: number
  allowShrink?: boolean
}

export type PendingPageAutomationRequest = {
  senderId: number
  resolve: (result: PageAutomationRendererResult) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

export type PendingWorkspaceTabControlRequest = {
  senderId: number
  resolve: (result: WorkspaceTabControlResult) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

export type ActiveWindowWidthAnimation = {
  timer: ReturnType<typeof setInterval>
  resolve: (result: { applied: boolean; width: number }) => void
}

export interface ActiveChatSession {
  conversationId?: string
  /** Plain text currently being rendered for a direct conversation. */
  webText?: { answer: string, user: string }
  senderId: number
  abortController: AbortController
  authMode: { current: AIExecutionAuthMode }
  pendingRoomGrants?: Set<() => void>
  isGroup: boolean
  localChat?: boolean
}

export const projectWindows = new Map<string, BrowserWindow>()
export const activeChatSessions = new Map<string, ActiveChatSession>()
export const aiRequestWindowStorage = new AsyncLocalStorage<BrowserWindow | null>()
export const pendingPageAutomationRequests = new Map<string, PendingPageAutomationRequest>()
export const pendingWorkspaceTabControlRequests = new Map<string, PendingWorkspaceTabControlRequest>()
export const activeWindowWidthAnimations = new Map<number, ActiveWindowWidthAnimation>()

export const mainState = {
  desktop: null as import('./desktop-service.js').DesktopService | null,
  mainWindow: null as BrowserWindow | null,
  rustHarness: null as RustHarnessClient | null,
  // Rust is the only execution backend (design: harness-rs owns the loop).
  rustHarnessEngine: null as RustHarnessEngine | null,
  projectFS: null as ProjectFS | null,
  updateService: null as UpdateService | null,
  systemService: null as SystemService | null,
  dataAccess: null as ProjectDataAccess | null,
  projectPackageService: null as ProjectPackageService | null,
  providerCatalogCredentials: null as import('./provider-catalog-credentials.js').ProviderCatalogCredentialStore | null,
  settingsStore: null as SettingsStore | null,
  chatHistory: null as ChatHistoryStore | null,
  aiLogStore: null as AILogStore | null,
  skillStore: null as SkillStore | null,
  agentStore: null as AgentStore | null,
  agentGroupStore: null as AgentGroupStore | null,
  channelBindingStore: null as ChannelBindingStore | null,
  imGatewayService: null as ImGatewayService | null,
  activeMemoryCompactionPromise: null as Promise<MemoryCompactionResult> | null,
  memoryCompactionStatus: {
    id: null,
    status: 'idle',
    stage: t('mainDialog.memoryCompactionIdle'),
    scanned: 0,
    totalChunks: 0,
    completedChunks: 0,
    updatedAt: new Date().toISOString()
  } as MemoryCompactionStatus,
  scheduledTaskStore: null as ScheduledTaskStore | null,
  scheduledTaskService: null as ScheduledTaskService | null,
  customProjectStore: null as import('../../src/main/settings/custom-project-store.js').CustomProjectStore | null,
  longTermGoalStore: null as LongTermGoalStore | null,
  longTermGoalService: null as LongTermGoalService | null,
  botTriggerService: null as BotTriggerService | null,
  botHandoffService: null as BotHandoffService | null,
  dailySuggestionStore: null as DailySuggestionStore | null,
  dailySuggestionService: null as DailySuggestionService | null,
  documentStore: null as DocumentStore | null,
  imageLibraryStore: null as ImageLibraryStore | null,
  studioTaskStore: null as StudioTaskStore | null,
  generateCreativeCanvasAudio: null as ((request: unknown) => Promise<CreativeCanvasAudioAsset>) | null,
  submitCreativeCanvasVideo: null as ((request: unknown) => Promise<CreativeCanvasVideoJob>) | null,
  listCreativeCanvasVideos: null as (() => Promise<CreativeCanvasVideoJob[]>) | null,
  usageStore: null as UsageStore | null,
  pendingStudioImageTasks: [] as ImageStudioGenerateRequest[],
  mcpService: null as MCPService | null,
  terminalManager: null as TerminalManager | null,
  localAgentRegistry: null as LocalAgentRegistry | null,
  botTeams: null as import('../../src/main/teams/bot.js').BotTeamHost | null,
  shutdownTeams: null as (() => Promise<void>) | null,
  isQuitCleanupRunning: false,
  hasFinishedQuitCleanup: false
}
