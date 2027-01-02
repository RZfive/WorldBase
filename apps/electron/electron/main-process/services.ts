import { requirePageTarget } from '../../src/shared/page-automation-security.js'
import { app, ipcMain, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { AIEngineServices } from '../../src/main/ai-host/engine-contracts.js'
import type { ChatMessage } from '../../src/main/ai-harness/contracts.js'
import { RustHarnessEngine } from '../../src/main/ai-harness/rust-harness-engine.js'
import { computerToolApproval } from '../../src/main/ai-harness/computer-use-presentation.js'
import { createHostCapabilityRegistry } from '../../src/main/ai-harness/host-capability-registry.js'
import { ProjectFS } from '../../src/main/project-fs/project-fs.js'
import { ProjectPackageService } from '../../src/main/project-fs/project-package-service.js'
import { UpdateService } from '../../src/main/app-update/update-service.js'
import { ProjectDataAccess } from '../../src/main/project-data-access/data-access.js'
import { SqliteAdapter } from '../../src/main/project-data-access/adapters/sqlite-adapter.js'
import { SystemService, type HarnessProjectRuntimeSnapshot, type RestartPolicy, type ServiceEntry } from '../../src/main/system-capabilities/system-service.js'
import { SettingsStore } from '../../src/main/settings/settings-store.js'
import { ChatHistoryStore, type Conversation } from '../../src/main/settings/chat-history.js'
import { syncConversationCatalogEntry, syncConversationCatalogToRust } from '../../src/main/settings/conversation-harness-sync.js'
import { isCompanionThread } from '../../src/shared/companion.js'
import { AILogStore } from '../../src/main/settings/ai-log-store.js'
import { ImageLibraryStore } from '../../src/main/settings/image-library-store.js'
import { StudioTaskStore } from '../../src/main/settings/studio-task-store.js'
import { UsageStore } from '../../src/main/settings/usage-store.js'
import { persistentSkillOptions, skillLabel } from '../../src/shared/skill-types.js'
import { remoteSkillInfo, SkillStore } from '../../src/main/settings/skill-store.js'
import { AgentStore } from '../../src/main/settings/agent-store.js'
import { AgentGroupStore } from '../../src/main/settings/agent-group-store.js'
import { ScheduledTaskStore, type ScheduledTaskDefinition, type ScheduledTaskRunReport } from '../../src/main/settings/scheduled-task-store.js'
import { LongTermGoalStore } from '../../src/main/settings/long-term-goal-store.js'
import { ChannelBindingStore } from '../../src/main/im/channel-binding-store.js'
import { ImGatewayService } from '../../src/main/im/im-gateway-service.js'
import { DocumentStore } from '../../src/main/document-workbench/document-store.js'
import { MCPService, type MCPServerSnapshot, type MCPStateSnapshot } from '../../src/main/mcp/mcp-service.js'
import { isBotTask, ScheduledTaskService } from '../../src/main/scheduler/scheduled-task-service.js'
import { createReportReconciler } from '../../src/main/scheduler/report-reconciliation.js'
import { createBotCapabilities } from '../../src/main/long-term-goals/bot-capabilities.js'
import type { BotCatalogApplication } from '../../src/main/long-term-goals/bot-applications.js'
import { botWorkspaceId, isBotWorkspaceId } from '../../src/shared/bot-workspace.js'
import { LongTermGoalService } from '../../src/main/long-term-goals/long-term-goal-service.js'
import { enabledGenerationProviders, languageModels } from '../../src/shared/generation-models.js'
import { BotTriggerStore } from '../../src/main/long-term-goals/bot-trigger-store.js'
import { BotTriggerService } from '../../src/main/long-term-goals/bot-triggers.js'
import { BotHandoffStore } from '../../src/main/long-term-goals/bot-handoff-store.js'
import { BotHandoffService } from '../../src/main/long-term-goals/bot-handoffs.js'
import { botAskUserBroker } from '../../src/main/long-term-goals/bot-ask-user-broker.js'
import type { BotAskUserPendingRequest } from '../../src/shared/bot-ask-user-types.js'
import { DailySuggestionStore } from '../../src/main/settings/daily-suggestion-store.js'
import { DailySuggestionService, type SuggestionProjectContext } from '../../src/main/suggestions/daily-suggestion-service.js'
import { localAgentCatalogEntry } from '../../src/main/local-agents/catalog.js'
import { onlineGroupCliKind, readOnlineGroupCliOptions, releaseOnlineGroupCliRuntime, runOnlineGroupLocalAgent, saveOnlineGroupCliOptions } from '../../src/main/local-agents/online-group-runtime.js'
import { onlineGroupAgentTimeout } from '../../src/main/local-agents/online-group-timeout.js'
import { localAgentKindFromId } from '../../src/main/local-agents/registry.js'
import { getMainLocale, t } from '../../src/main/i18n/main-i18n.js'
import type { AppUpdateState } from '../../src/shared/app-update-types.js'
import type { OnlineGroup, OnlineGroupDelegationResult, OnlineGroupIdentity } from '../../src/shared/online-group-types.js'
import type { BrowserAutomationAction, BrowserAutomationArticle, BrowserAutomationActionResult, BrowserAutomationSearchResults, BrowserAutomationSnapshot, PageAutomationRendererRequest, PageAutomationRendererResult } from '../../src/shared/page-automation-types.js'
import { validateAiBrowserTarget } from '../../src/shared/web-target-validation.js'
import type { WorkspaceTabControlRequest } from '../../src/shared/workspace-control-types.js'
import type { MCPServerConfig } from '../../src/main/settings/settings-store.js'
import type { AgentDefinition, AgentGroupDefinition } from '../../src/shared/agent-workspace-types.js'
import { activeChatSessions, mainState } from './state.js'
import { onRendererGone } from '../../src/main/renderer-lifetime.js'
import { waitForToolAuthorization } from '../../src/main/ai-host/agent/tools/user-auth.js'
import { ScheduledTaskPermissions } from '../../src/main/scheduler/scheduled-task-permissions.js'
import { controlDesktopBot, desktopTaskRows } from './task-link.js'
import { WebConversations } from './web-conversations.js'
import { answerTeamReview, teamReviewRows } from '../../src/main/teams/phone.js'
import { TerminalManager } from './terminal/terminal-manager.js'
import { handleTerminalAutomationRequest } from './terminal/terminal-automation.js'
import { assertFolderWorkspaceRoot } from '../../src/main/folder-workspace/folder-workspace-fs.js'
import { workspaceFileLocation } from '../../src/shared/workspace-folders.js'
import { recordContextLimit } from './ai/model-calibration.js'
import { applyActiveProviderToAiEngine, publishCalibratedProviders, notifyAgentWorkspaceChanged, refreshProviderReasoningMetadata, resolveMemoryEmbeddingRuntimeConfig, resolveProviderConfig } from './ai/agent-context.js'
import { getSelectedExecutionEngine, startSelectedRustHarness } from './ai/selected-execution-engine.js'

import { generateImGatewayReply } from './ai/im-replies.js'
import { normalizeRustAskUserQuestions, normalizeRustAskUserResponse } from './ai/rust-ask-user-contract.js'
import { broadcastToAppWindows, buildWebCapabilityPolicySection, getActiveAiRequestWindow, getProjectsDir, getSnapshotsDir, requestPageAutomationFromRenderer, requestWorkspaceTabControlFromRenderer } from './windows.js'
import { setSandboxLauncher } from '../../src/main/system-capabilities/agent-sandbox.js'
import { resolveHarnessBinary, RustHarnessClient, type JsonRpcResult, type RustCustomToolRegistration, type RustHostRequest, type RustPermissionRequest } from './rust-harness-client.js'
import { showComputerPointer } from './computer-pointer.js'
import { answerLanHostRequest, createLanApiAuthToken, createLanStarter, createViewedGroupMemory, isLanHostRequest, lanAgentOf, lanStartProblems, ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, type LanHostOperations, type LanRunAgentInput, type LanRunAgentResult, type LanStarter } from './lan-bridge.js'
import { createRustHarnessRestarter } from './rust-harness-restart.js'
import { generateCreativeMediaFromHarness } from './creative-media-host.js'
import { createGroupImageTool, generateGroupImages, GROUP_IMAGE_TOOL_DEFINITION, type GroupGeneratedImage } from './group-image.js'
import { buildDocumentRenderPreview, readDocumentRenderAsset } from '../../src/main/document-preview/document-render-service.js'
import type { DocumentFileType } from '../../src/main/document-workbench/document-types.js'

let electronMcpParkedForRust = false

let conversationCatalogSyncTimer: ReturnType<typeof setTimeout> | null = null
let conversationCatalogSyncPromise: Promise<void> | null = null
let conversationCatalogSyncQueued = false
let conversationCatalogEntrySyncTimer: ReturnType<typeof setTimeout> | null = null
let conversationCatalogEntrySyncQueued = false
const pendingConversationCatalogEntries = new Map<string, Conversation>()

function clearPendingConversationCatalogEntries (): void {
  if (conversationCatalogEntrySyncTimer) {
    clearTimeout(conversationCatalogEntrySyncTimer)
    conversationCatalogEntrySyncTimer = null
  }
  pendingConversationCatalogEntries.clear()
  conversationCatalogEntrySyncQueued = false
}

function scheduleConversationCatalogEntrySync (delayMs = 800): void {
  if (!mainState.chatHistory || !mainState.rustHarness) return
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
  if (conversationCatalogEntrySyncTimer) clearTimeout(conversationCatalogEntrySyncTimer)
  conversationCatalogEntrySyncTimer = setTimeout(() => {
    conversationCatalogEntrySyncTimer = null
    void runConversationCatalogEntrySync()
  }, Math.max(0, delayMs))
  conversationCatalogEntrySyncTimer.unref?.()
}

/** Debounced incremental mirror for a single saved conversation. Heavy chat
 * saves no longer rescan/rewrite the whole catalog on every streaming flush. */
export function scheduleConversationCatalogSave (conversation: Conversation, delayMs = 800): void {
  if (!mainState.chatHistory || !mainState.rustHarness) return
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
  const id = typeof conversation?.id === 'string' ? conversation.id.trim() : ''
  if (!id || isCompanionThread(id)) return
  // A pending full sync reads the persisted history, including this save.
  if (conversationCatalogSyncTimer) return
  pendingConversationCatalogEntries.set(id, conversation)
  scheduleConversationCatalogEntrySync(delayMs)
}

async function runConversationCatalogEntrySync (): Promise<void> {
  if (!mainState.chatHistory || !mainState.rustHarness) return
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
  if (conversationCatalogSyncPromise) {
    conversationCatalogEntrySyncQueued = true
    return await conversationCatalogSyncPromise
  }
  if (pendingConversationCatalogEntries.size === 0) return
  const entries = [...pendingConversationCatalogEntries.values()]
  pendingConversationCatalogEntries.clear()
  const client = mainState.rustHarness
  conversationCatalogSyncPromise = (async () => {
    try {
      for (const conversation of entries) {
        if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
        try {
          await syncConversationCatalogEntry(conversation, client)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          console.warn(`[main:bot] Conversation catalog sync failed for ${conversation?.id}: ${message}`)
        }
      }
    } finally {
      conversationCatalogSyncPromise = null
      if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
      if (conversationCatalogSyncQueued) {
        conversationCatalogSyncQueued = false
        clearPendingConversationCatalogEntries()
        scheduleConversationCatalogSync(300)
      } else if (conversationCatalogEntrySyncQueued) {
        conversationCatalogEntrySyncQueued = false
        if (pendingConversationCatalogEntries.size > 0) scheduleConversationCatalogEntrySync(300)
      } else if (pendingConversationCatalogEntries.size > 0) {
        scheduleConversationCatalogEntrySync(300)
      }
    }
  })()
  await conversationCatalogSyncPromise
}

/** Debounced Electron -> Rust conversation catalog mirror for Bot recall. */
export function scheduleConversationCatalogSync (delayMs = 800): void {
  if (!mainState.chatHistory || !mainState.rustHarness) return
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
  // A full scan reads the latest persisted history, subsuming queued saves.
  clearPendingConversationCatalogEntries()
  if (conversationCatalogSyncTimer) clearTimeout(conversationCatalogSyncTimer)
  conversationCatalogSyncTimer = setTimeout(() => {
    conversationCatalogSyncTimer = null
    void runConversationCatalogSync()
  }, Math.max(0, delayMs))
  conversationCatalogSyncTimer.unref?.()
}

async function runConversationCatalogSync (): Promise<void> {
  if (!mainState.chatHistory || !mainState.rustHarness) return
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
  if (conversationCatalogSyncPromise) {
    conversationCatalogSyncQueued = true
    return await conversationCatalogSyncPromise
  }
  const history = mainState.chatHistory
  const client = mainState.rustHarness
  conversationCatalogSyncPromise = (async () => {
    try {
      const result = await syncConversationCatalogToRust(history, client, {
        shouldStop: () => mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup,
        onError: (id, error) => {
          const message = error instanceof Error ? error.message : String(error)
          console.warn(`[main:bot] Conversation catalog sync failed for ${id}: ${message}`)
        }
      })
      if (result.failed > 0) {
        console.warn(`[main:bot] Conversation catalog sync finished with ${result.failed} failure(s) (${result.synced}/${result.total} synced)`)
      }
    } catch (error) {
      console.warn('[main:bot] Conversation catalog sync failed:', error instanceof Error ? error.message : error)
    } finally {
      conversationCatalogSyncPromise = null
      if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
      if (conversationCatalogSyncQueued) {
        conversationCatalogSyncQueued = false
        conversationCatalogEntrySyncQueued = false
        scheduleConversationCatalogSync(300)
      } else if (conversationCatalogEntrySyncQueued) {
        conversationCatalogEntrySyncQueued = false
        if (pendingConversationCatalogEntries.size > 0) scheduleConversationCatalogEntrySync(300)
      }
    }
  })()
  await conversationCatalogSyncPromise
}

const hostCapabilityRegistry = createHostCapabilityRegistry()

function recordsFromRustValue (value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    : []
}

function optionalString (record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === 'string' && record[key].trim() ? record[key] : undefined
}

function optionalNumber (record: Record<string, unknown>, key: string): number | undefined {
  return typeof record[key] === 'number' && Number.isFinite(record[key]) ? record[key] : undefined
}

/**
 * Project process state is native once Rust is selected. Electron still
 * samples host-only metrics in SystemService, but never consults the dormant
 * RuntimeManager/AppGateway for the project's part of that snapshot.
 */
async function resolveRustProjectRuntimeSnapshot (): Promise<HarnessProjectRuntimeSnapshot | null> {
  const engine = await startSelectedRustHarness()
  const client = engine ? mainState.rustHarness : null
  if (!client) return null

  const [rawServiceMap, rawProcessSnapshot] = await Promise.all([
    client.call<Record<string, unknown>>('project.gateway.serviceMap'),
    client.call<Record<string, unknown>>('project.process.snapshot')
  ])
  const serviceEntries: ServiceEntry[] = recordsFromRustValue(rawServiceMap.services).map(service => ({
    projectId: optionalString(service, 'projectId') || '',
    name: optionalString(service, 'name') || optionalString(service, 'projectId') || '',
    port: optionalNumber(service, 'port') || 0,
    status: optionalString(service, 'status') || 'not_started',
    pid: optionalNumber(service, 'pid'),
    startedAt: optionalString(service, 'startedAt'),
    framework: optionalString(service, 'framework'),
    restartPolicy: (service.restartPolicy === 'always' || service.restartPolicy === 'never'
      ? service.restartPolicy
      : 'on-failure') as RestartPolicy,
    restartCount: optionalNumber(service, 'restartCount') || 0
  })).filter(service => service.projectId)
  const projectProcesses = recordsFromRustValue(rawProcessSnapshot.managed).map(process => ({
    projectId: optionalString(process, 'projectId') || '',
    status: optionalString(process, 'status') || 'unknown',
    port: optionalNumber(process, 'port'),
    pid: optionalNumber(process, 'pid'),
    startedAt: optionalString(process, 'startedAt'),
    uptimeSeconds: optionalNumber(process, 'uptimeSeconds'),
    exitCode: typeof process.exitCode === 'number' || process.exitCode === null ? process.exitCode : undefined,
    error: optionalString(process, 'error')
  })).filter(process => process.projectId)

  return {
    services: {
      services: serviceEntries,
      totalRunning: serviceEntries.filter(service => service.status === 'running').length,
      totalStopped: serviceEntries.filter(service => service.status !== 'running' && service.status !== 'crashed' && service.status !== 'error').length,
      totalCrashed: serviceEntries.filter(service => service.status === 'crashed' || service.status === 'error').length
    },
    projectProcesses
  }
}

async function selectedRustMcpClient (): Promise<RustHarnessClient | null> {
  const engine = await startSelectedRustHarness()
  return engine ? mainState.rustHarness : null
}

async function parkElectronMcpForRust (): Promise<void> {
  if (electronMcpParkedForRust || !mainState.mcpService) return
  await mainState.mcpService.dispose()
  electronMcpParkedForRust = true
}

/**
 * Apply the durable Electron MCP catalog to the selected harness. Rust mode
 * owns configured transport connections; Electron's MCPService remains a
 * platform adapter for fixed host tools and the frozen TS compatibility path,
 * and its background connections are parked before Rust takes ownership.
 */
export async function applyMcpServersToService (): Promise<MCPServerConfig[]> {
  const servers = mainState.settingsStore!.getMcpServers()
  let rust: RustHarnessClient | null
  try {
    rust = await selectedRustMcpClient()
  } catch (error) {
    // Startup may continue far enough for the Settings screen to switch back
    // to TS, but a Rust-selected catalog must never reconnect Electron MCP.
    console.error('[main:mcp] Rust harness is unavailable; MCP remains unavailable:', error)
    return servers
  }
  if (rust) {
    await parkElectronMcpForRust()
    const client = rust
    try {
      await client.syncMcpServers()
      // A reload briefly empties the catalog, including unchanged servers.
      // Prune chat selections only when discovery has finished.
      broadcastToAppWindows('settings:mcpStateChanged', await client.getMcpState())
    } catch (error) {
      // Do not reconnect Electron MCP clients here. Rust remains selected and
      // the Settings panel can surface its native connection error on refresh.
      console.error('[main:mcp] Failed to apply Rust MCP settings:', error)
    }
    // `mcp.status` only reports stored discovery metadata, and a fresh
    // `mcp.reload` clears it. Rediscover enabled servers in the background so
    // Settings fills in live tools/resources/prompts without a manual refresh,
    // mirroring the TS service's refreshEnabledServers() inside updateServers.
    void client.refreshMcpServer()
      .then(async (refreshed) => {
        const state = 'servers' in refreshed ? refreshed : await client.getMcpState()
        publishMcpState(state)
      })
      .catch((error) => {
        console.error('[main:mcp] Background MCP discovery failed:', error)
        broadcastToAppWindows('skills:changed', { action: 'mcp' })
      })
    return servers
  }

  try {
    await mainState.mcpService!.updateServers(servers)
  } catch (error) {
    console.error('[main:mcp] Failed to apply MCP settings:', error)
  }
  return servers
}

function publishMcpState (state: MCPStateSnapshot) {
  broadcastToAppWindows('settings:mcpStateChanged', state)
  broadcastToAppWindows('skills:changed', { action: 'mcp' })
}

export async function listAvailableSkills () {
  const local = mainState.skillStore!.listInfo()
  if (!mainState.settingsStore!.getMcpServers().some(server => server.enabled)) return local
  try {
    return local.concat(remoteSkillInfo(await getMcpStateForSelectedHarness()))
  } catch (error) {
    // Settings and local imports remain usable if the Rust process is offline.
    console.warn('[main:mcp] Could not load MCP skills:', error)
    return local
  }
}

export async function lookupMcpSkill (serverId: string, uri: string) {
  await startSelectedRustHarness()
  const client = mainState.rustHarness!
  const snapshot = await client.lookupMcpSkill(serverId, uri)
  publishMcpState(await client.getMcpState())
  return snapshot
}

export async function getMcpStateForSelectedHarness (): Promise<MCPStateSnapshot> {
  const rust = await selectedRustMcpClient()
  if (!rust) return mainState.mcpService!.getState()
  await parkElectronMcpForRust()
  return await rust.getMcpState()
}

export async function refreshMcpServerForSelectedHarness (serverId?: string): Promise<MCPStateSnapshot | MCPServerSnapshot> {
  const rust = await selectedRustMcpClient()
  if (!rust) {
    if (!serverId) {
      await mainState.mcpService!.refreshEnabledServers()
      return mainState.mcpService!.getState()
    }
    return await mainState.mcpService!.refreshServer(serverId)
  }

  await parkElectronMcpForRust()
  const snapshot = await rust.refreshMcpServer(serverId)
  const state = 'servers' in snapshot ? snapshot : await rust.getMcpState()
  publishMcpState(state)
  return snapshot
}

export async function disconnectMcpServerForSelectedHarness (serverId: string): Promise<MCPServerSnapshot> {
  const rust = await selectedRustMcpClient()
  if (!rust) return await mainState.mcpService!.disconnectServer(serverId)

  await parkElectronMcpForRust()
  const snapshot = await rust.disconnectMcpServer(serverId)
  publishMcpState(await rust.getMcpState())
  return snapshot
}

function recordFromUnknown (value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function stringFromRecord (record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function stringArrayFromRecord (record: Record<string, unknown>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = record[key]
    if (!Array.isArray(value)) continue
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map(item => item.trim())
  }
  return []
}

function stringMapFromRecord (value: unknown): Record<string, string> {
  const record = recordFromUnknown(value)
  return Object.fromEntries(Object.entries(record)
    .filter(([key]) => key.trim().length > 0)
    .map(([key, item]) => [key.trim(), typeof item === 'string' ? item : String(item ?? '')]))
}

function optionalBooleanFromRecord (record: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'boolean') return record[key] as boolean
  }
  return undefined
}

function saveRustNativeAgent (result: unknown): string | null {
  const container = recordFromUnknown(result)
  const agent = recordFromUnknown(container.agent)
  const id = stringFromRecord(agent, 'id')
  const name = stringFromRecord(agent, 'name')
  const systemPrompt = stringFromRecord(agent, 'systemPrompt', 'system_prompt')
  if (!id || !name || !systemPrompt || !mainState.agentStore) return null

  const reasoningStrength = stringFromRecord(agent, 'reasoningStrength', 'reasoning_strength')
  const saved = mainState.agentStore.save({
    id,
    name,
    icon: stringFromRecord(agent, 'icon') || undefined,
    description: stringFromRecord(agent, 'description'),
    systemPrompt,
    providerId: stringFromRecord(agent, 'providerId', 'provider_id') || undefined,
    modelId: stringFromRecord(agent, 'modelId', 'model_id') || undefined,
    reasoningStrength: reasoningStrength === 'low' || reasoningStrength === 'medium' || reasoningStrength === 'high' || reasoningStrength === 'max'
      ? reasoningStrength
      : undefined,
    skillIds: stringArrayFromRecord(agent, 'skillIds', 'skill_ids'),
    allowedTools: stringArrayFromRecord(agent, 'allowedTools', 'allowed_tools'),
    deniedTools: stringArrayFromRecord(agent, 'deniedTools', 'denied_tools'),
    memoryScopes: stringArrayFromRecord(agent, 'memoryScopes', 'memory_scopes') as AgentDefinition['memoryScopes'],
    memoryWritePolicy: {
      allowUserTraits: optionalBooleanFromRecord(recordFromUnknown(agent.memoryWritePolicy || agent.memory_write_policy), 'allowUserTraits', 'allow_user_traits') ?? true,
      allowAgentSkills: optionalBooleanFromRecord(recordFromUnknown(agent.memoryWritePolicy || agent.memory_write_policy), 'allowAgentSkills', 'allow_agent_skills') ?? true,
      allowSteps: optionalBooleanFromRecord(recordFromUnknown(agent.memoryWritePolicy || agent.memory_write_policy), 'allowSteps', 'allow_steps') ?? true,
      allowKnowledge: optionalBooleanFromRecord(recordFromUnknown(agent.memoryWritePolicy || agent.memory_write_policy), 'allowKnowledge', 'allow_knowledge') ?? true
    },
    autoReplyPolicy: {
      enabled: optionalBooleanFromRecord(recordFromUnknown(agent.autoReplyPolicy || agent.auto_reply_policy), 'enabled') ?? false,
      requireMention: optionalBooleanFromRecord(recordFromUnknown(agent.autoReplyPolicy || agent.auto_reply_policy), 'requireMention', 'require_mention') ?? true
    },
    createdAt: stringFromRecord(agent, 'createdAt', 'created_at') || undefined,
    updatedAt: stringFromRecord(agent, 'updatedAt', 'updated_at') || undefined
  } satisfies Partial<AgentDefinition>)
  notifyAgentWorkspaceChanged({ entity: 'agent', action: 'saved', id: saved.id })
  return saved.id
}

function saveRustNativeAgentGroup (result: unknown): string | null {
  const container = recordFromUnknown(result)
  const group = recordFromUnknown(container.group)
  const id = stringFromRecord(group, 'id')
  const name = stringFromRecord(group, 'name')
  const coordinatorAgentId = stringFromRecord(group, 'coordinatorAgentId', 'coordinator_agent_id')
  if (!id || !name || !coordinatorAgentId || !mainState.agentGroupStore) return null

  const visibility = stringFromRecord(group, 'visibility')
  const saved = mainState.agentGroupStore.save({
    id,
    name,
    icon: stringFromRecord(group, 'icon') || undefined,
    description: stringFromRecord(group, 'description') || undefined,
    coordinatorAgentId,
    memberAgentIds: stringArrayFromRecord(group, 'memberAgentIds', 'member_agent_ids'),
    localWorkers: Array.isArray(group.localWorkers) ? group.localWorkers as AgentGroupDefinition['localWorkers'] : undefined,
    roomContextId: stringFromRecord(group, 'roomContextId') || undefined,
    maxRounds: Number(group.maxRounds ?? group.max_rounds) || undefined,
    maxParallelWorkers: Number(group.maxParallelWorkers ?? group.max_parallel_workers) || undefined,
    sharedMemoryScopes: stringArrayFromRecord(group, 'sharedMemoryScopes', 'shared_memory_scopes')
      .filter((scope): scope is AgentGroupDefinition['sharedMemoryScopes'][number] => scope === 'group' || scope === 'project' || scope === 'channel'),
    visibility: visibility === 'expandable_internal_transcript' ? visibility : undefined,
    createdAt: stringFromRecord(group, 'createdAt', 'created_at') || undefined,
    updatedAt: stringFromRecord(group, 'updatedAt', 'updated_at') || undefined
  } satisfies Partial<AgentGroupDefinition>)
  notifyAgentWorkspaceChanged({ entity: 'group', action: 'saved', id: saved.id })
  return saved.id
}

/**
 * Keep the legacy per-file group catalog current when Rust ownership ends.
 * Rust remains the source of truth while selected; this callback only makes
 * the explicit Rust -> TypeScript transition reversible.
 */
function mirrorRustAgentGroupsOnHandoff (groups: AgentGroupDefinition[]): void {
  const store = mainState.agentGroupStore
  if (!store) return
  const ids = new Set(groups.map(group => group.id))
  for (const existing of store.list()) {
    if (!ids.has(existing.id)) store.delete(existing.id)
  }
  for (const group of groups) store.save(group)
}

/** Persist the Rust agent catalog before a Rust -> TypeScript handoff. */
function mirrorRustAgentsOnHandoff (agents: AgentDefinition[]): void {
  const store = mainState.agentStore
  if (!store) return
  const ids = new Set(agents.map(agent => agent.id))
  for (const existing of store.list()) {
    if (!ids.has(existing.id) && existing.id !== 'agent_default') store.delete(existing.id)
  }
  for (const agent of agents) store.save(agent)
}

function saveRustNativeMcpServer (result: unknown): string | null {
  const container = recordFromUnknown(result)
  const server = recordFromUnknown(container.server)
  const id = stringFromRecord(container, 'server_id', 'serverId') || stringFromRecord(server, 'id', 'name')
  if (!id || !mainState.settingsStore) return null

  const existing = mainState.settingsStore.getMcpServers().find(candidate => candidate.id === id)
  const transport = stringFromRecord(server, 'transport')
  const normalizedTransport: MCPServerConfig['transport'] = transport === 'streamable-http' || transport === 'sse'
    ? transport
    : 'stdio'
  const target = stringFromRecord(server, 'target', normalizedTransport === 'stdio' ? 'command' : 'url')
  const timeout = Number(server.timeoutMs ?? server.timeout_ms)
  const next: MCPServerConfig = {
    id,
    name: stringFromRecord(server, 'displayName', 'display_name') || existing?.name || id,
    enabled: optionalBooleanFromRecord(server, 'enabled') ?? existing?.enabled ?? true,
    transport: normalizedTransport,
    command: normalizedTransport === 'stdio' ? target : '',
    args: stringArrayFromRecord(server, 'args'),
    cwd: stringFromRecord(server, 'cwd'),
    env: stringMapFromRecord(server.env),
    url: normalizedTransport === 'stdio' ? '' : target,
    headers: stringMapFromRecord(server.headers),
    timeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? Math.floor(timeout) : (existing?.timeoutMs || 15_000)
  }
  const servers = mainState.settingsStore.getMcpServers()
    .filter(candidate => candidate.id !== id)
  servers.push(next)
  mainState.settingsStore.saveMcpServers(servers)
  return id
}

async function notifyHostCapabilityState (hostCapabilityId: string): Promise<void> {
  const harness = mainState.rustHarness
  if (!harness?.isRunning()) return
  try {
    await harness.call('application.host.state.changed', {
      hostCapabilityId,
      availability: 'available',
      stateVersion: hostCapabilityRegistry.getStateVersion()
    })
  } catch {
    // State notifications are best-effort; the invoke path still returns the
    // authoritative result or a structured host error.
  }
}

/**
 * Starts the online groups in the harness on demand. Made in
 * `initializeServices`; until then every call of the window to the online
 * groups is refused, and so is the start the harness asks for on becoming ready.
 */
let lanStarter: LanStarter | null = null

/**
 * Which group the window is reading, as it last said so and the harness
 * answered. The harness keeps that in its process, so a process that is new
 * is told of it again (`onReady` below); this is where what to tell is kept.
 */
const viewedGroup = createViewedGroupMemory()

/**
 * Sends one call to the online groups in the harness. The harness is brought
 * up when it is not running, and the online groups are started in it unless
 * they already are, so the caller need not know which process it is talking to.
 *
 * @param method the RPC name: `onlineGroups.` and the action
 * @param args the arguments of the call, in the order they were passed
 */
/** Relay configuration travels directly to the original Rust channel. Never log credentials. */
export async function callRelay (method: 'relayStatus' | 'configureRelay' | 'previewInvite' | 'redeemInvite' | 'taskAccess', params: Record<string, unknown> = {}): Promise<JsonRpcResult> {
  if (!lanStarter) throw new Error('Online group service is not initialized.')
  await startSelectedRustHarness()
  await lanStarter.ensure()
  return await mainState.rustHarness!.call(`lan.channel.${method}`, params)
}

export async function callOnlineGroups (method: string, args: unknown[] = []): Promise<JsonRpcResult> {
  const starter = lanStarter
  if (!starter) throw new Error('Online group service is not initialized.')
  await startSelectedRustHarness()
  await starter.ensure()
  if (method === 'onlineGroups.getAgentSettings' || (method === 'onlineGroups.updateAgent' && args[4] != null)) {
    const [groupId, memberId] = args
    if (typeof groupId !== 'string' || typeof memberId !== 'string') throw new Error('Invalid group or Agent.')
    const client = mainState.rustHarness!
    const grantedPeerIds = await client.call('onlineGroups.getAgentGrants', [groupId, memberId])
    const { group, identity } = await client.call('onlineGroups.getGroup', [groupId]) as { group: OnlineGroup; identity: OnlineGroupIdentity }
    const agentId = group.members.find(member => member.kind === 'agent' && member.id === memberId && member.peerId === identity.instanceId)?.agentId
    if (!agentId) throw new Error('Agent is not owned by this device.')
    const userDataPath = app.getPath('userData')
    const previous = readOnlineGroupCliOptions(userDataPath, groupId, agentId)
    if (method === 'onlineGroups.getAgentSettings') return { grantedPeerIds, ...previous }
    saveOnlineGroupCliOptions(userDataPath, groupId, agentId, args[4])
    try {
      return await client.call(method, args.slice(0, 4))
    } catch (error) {
      saveOnlineGroupCliOptions(userDataPath, groupId, agentId, previous)
      throw error
    }
  }
  if (method === 'onlineGroups.addAgent') {
    const [groupId, agentId, , , , options] = args
    const kind = typeof agentId === 'string' ? localAgentKindFromId(agentId) : null
    if (kind && typeof groupId === 'string') {
      const userDataPath = app.getPath('userData')
      const instanceKey = randomUUID().replaceAll('-', '')
      const instanceId = `local_worker_${kind}_${instanceKey}`
      saveOnlineGroupCliOptions(userDataPath, groupId, instanceId, options)
      try {
        return await mainState.rustHarness!.call(method, [groupId, agentId, args[2], args[3], args[4], instanceKey])
      } catch (error) {
        saveOnlineGroupCliOptions(userDataPath, groupId, instanceId, {})
        throw error
      }
    }
  }
  // Through what keeps the group being read, which keeps a call once the
  // harness has answered it and not when it failed.
  return await viewedGroup.pass(method, args, mainState.rustHarness!.call(method, args))
}

/**
 * The Agent an id names when it is an installed command-line platform that has
 * never joined a room. It is not in the Agent store yet, so it is registered
 * the first time something asks for it.
 */
async function resolveLocalAgent (agentId: string): Promise<AgentDefinition | null> {
  if (!localAgentKindFromId(agentId)) return null
  const { agentStore, localAgentRegistry: registry, rustHarness: client } = mainState
  if (!agentStore || !registry || !client) throw new Error('Local Agent Registry is unavailable.')
  const profile = (await registry.discover()).find(item => item.agentId === agentId && item.available)
  if (!profile) throw new Error('本机没有安装这个命令行 Agent。')
  const agent = await client.saveAgent(localAgentCatalogEntry(profile, agentStore))
  agentStore.save(agent)
  return agent
}

/**
 * Runs one of this machine's Agents for an online group and answers what it
 * said. The harness asks for this (`onlineGroups.runAgent`) for a message a
 * person addressed to the Agent and for a delegation alike. A throw is the
 * Agent not having run, and the words are the person's to read.
 *
 * @param input what the Agent is asked, and for which group
 * @param userDataPath where the command-line platforms keep their scratch directories
 */
async function runOnlineGroupAgent (input: LanRunAgentInput, userDataPath: string): Promise<string | LanRunAgentResult> {
  const { agentId, task, context, groupId, images = [] } = input
  const startedAt = Date.now()
  // A local CLI platform runs on this machine, not in the harness, and in an
  // online group it is always read-only (see runOnlineGroupLocalAgent).
  if (onlineGroupCliKind(agentId)) {
    const registry = mainState.localAgentRegistry
    if (!registry) throw new Error('Local Agent Registry is unavailable.')
    const timeout = onlineGroupAgentTimeout()
    let outcome = 'failed'
    try {
      let history: Array<Record<string, unknown>> | undefined
      try {
        const snapshot = await callOnlineGroups('onlineGroups.getGroup', [groupId]) as { group?: OnlineGroup }
        history = snapshot.group?.messages as unknown as Array<Record<string, unknown>> | undefined
      } catch (error) {
        console.warn('[online-groups] Group history archive could not be prepared:', error)
      }
      const localImages = await recentOnlineGroupImages(groupId, history, images)
      const generatedImages: GroupGeneratedImage[] = []
      const reply = await runOnlineGroupLocalAgent(
        {
          groupId,
          agentId,
          task,
          context: context ?? '',
          history,
          images: localImages,
          abortSignal: timeout.signal,
          generateGroupImage: async args => {
            const client = mainState.rustHarness
            if (!client) throw new Error('Rust harness is unavailable.')
            let totalBytes = generatedImages.reduce((sum, image) => sum + Buffer.byteLength(image.dataBase64, 'base64'), 0)
            if (generatedImages.length >= 5) throw new Error('This group reply already contains the maximum number of image attachments.')
            const requestedCount = typeof args.n === 'number' && Number.isFinite(args.n) ? Math.max(1, Math.min(4, Math.floor(args.n))) : 1
            const images = await generateGroupImages(client, { ...args, n: Math.min(requestedCount, 5 - generatedImages.length) }, timeout.signal)
            for (const image of images) {
              const bytes = Buffer.byteLength(image.dataBase64, 'base64')
              if (bytes > 6 * 1024 * 1024 || totalBytes + bytes > 7 * 1024 * 1024) {
                throw new Error('Generated image exceeds the online group attachment size limit.')
              }
              totalBytes += bytes
              generatedImages.push(image)
            }
            return { images: images.map(({ id, prompt, fullUrl, providerId, model }) => ({ id, prompt, fullUrl, providerId, model })) }
          }
        },
        registry,
        userDataPath
      )
      outcome = 'completed'
      return generatedImages.length
        ? {
            text: reply || '已生成图片并发送到群聊。',
            attachments: generatedImages.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
          }
        : reply
    } finally {
      if (timeout.signal.aborted) outcome = 'timed-out'
      console.info(`[online-groups] Local CLI Agent ${outcome} after ${Date.now() - startedAt}ms`)
      timeout.cancel()
    }
  }
  const engine = mainState.rustHarnessEngine
  if (!engine) throw new Error('Rust harness is unavailable.')
  const timeout = onlineGroupAgentTimeout()
  let outcome = 'failed'
  try {
    const agent = await mainState.rustHarness?.getAgent(agentId)
    const userContent: ChatMessage['content'] = images.length > 0
      ? [
          {
            type: 'text',
            text: `${task}\n\n群聊图片附件：${images.map(image => image.name).join('、')}。请直接查看图片内容再回答。`
          },
          ...images.map(image => ({
            type: 'image_url' as const,
            image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` }
          }))
        ]
      : task
    const groupTools: RustCustomToolRegistration[] = [
      {
        definition: {
          name: 'search_online_group_context',
          description: 'Search this online group’s message history for earlier decisions, facts, and discussion relevant to the current task. Returns matching message excerpts and attachment IDs.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Keywords or a phrase to search for; an empty string returns the newest messages.' },
              limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of messages to return.' }
            },
            required: ['query'],
            additionalProperties: false
          }
        },
        handler: async (args: Record<string, unknown>) => {
          const query = typeof args.query === 'string' ? args.query : ''
          const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(20, Math.floor(args.limit))) : 8
          return await callOnlineGroups('onlineGroups.searchMessages', [groupId, query, limit])
        }
      },
      {
        definition: {
          name: 'read_online_group_image',
          description: 'Read an image attachment from this online group so you can inspect its visual content. Use the attachment ID returned by search_online_group_context.',
          parameters: {
            type: 'object',
            properties: { attachment_id: { type: 'string', description: 'The exact group attachment ID.' } },
            required: ['attachment_id'],
            additionalProperties: false
          }
        },
        handler: async (args: Record<string, unknown>) => {
          const attachmentId = typeof args.attachment_id === 'string' ? args.attachment_id.trim() : ''
          if (!attachmentId) throw new Error('An attachment_id is required.')
          const attachment = await callOnlineGroups('onlineGroups.readAttachment', [groupId, attachmentId]) as { name?: unknown; mimeType?: unknown; dataBase64?: unknown }
          const rawMimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType.toLowerCase() : ''
          const mimeType = rawMimeType === 'image/jpg' ? 'image/jpeg' : rawMimeType
          if (!/^image\/(png|jpeg|gif|webp)$/.test(mimeType) || typeof attachment.dataBase64 !== 'string') {
            throw new Error('The selected group attachment is not a supported image.')
          }
          return {
            name: typeof attachment.name === 'string' ? attachment.name : 'group-image',
            image_url: `data:${mimeType};base64,${attachment.dataBase64}`
          }
        }
      }
    ]
    const generatedImages: GroupGeneratedImage[] = []
    const imageGenerationTool = createGroupImageTool(async args => {
      const client = mainState.rustHarness
      if (!client) throw new Error('Rust harness is unavailable.')
      let totalBytes = generatedImages.reduce((sum, image) => sum + Buffer.byteLength(image.dataBase64, 'base64'), 0)
      if (generatedImages.length >= 5) throw new Error('This group reply already contains the maximum number of image attachments.')
      const requestedCount = typeof args.n === 'number' && Number.isFinite(args.n) ? Math.max(1, Math.min(4, Math.floor(args.n))) : 1
      const images = await generateGroupImages(client, { ...args, n: Math.min(requestedCount, 5 - generatedImages.length) }, timeout.signal)
      for (const image of images) {
        const bytes = Buffer.byteLength(image.dataBase64, 'base64')
        if (bytes > 6 * 1024 * 1024 || totalBytes + bytes > 7 * 1024 * 1024) {
          throw new Error('Generated image exceeds the online group attachment size limit.')
        }
        totalBytes += bytes
        generatedImages.push(image)
      }
      return {
        ok: true,
        images: images.map(({ id, prompt, providerId, model, fullUrl }) => ({ id, prompt, providerId, model, fullUrl }))
      }
    })
    groupTools.push(imageGenerationTool)
    const message = await engine.chat([{ role: 'user', content: userContent }], {
      agentId,
      providerConfig: resolveProviderConfig(agent?.providerId, agent?.modelId, agent?.reasoningStrength, agent?.temperature ?? undefined),
      conversationId: `online-agent-${agentId}-${randomUUID()}`,
      sessionId: `online-agent-${agentId}-${randomUUID()}`,
      systemPromptSections: [
        ...(context ? [context] : []),
        '## Group image generation',
        `When the request asks for an image, call ${GROUP_IMAGE_TOOL_DEFINITION.definition.name}. It runs synchronously, selects an image provider/model automatically, and publishes generated images as attachments on your group reply. Do not use the queued generate_image task for group image requests.`
      ],
      deniedToolNames: ['ask_user'],
      allowedToolNames: input.standingGrant
        ? ['search_online_group_context', 'read_online_group_image', GROUP_IMAGE_TOOL_DEFINITION.definition.name]
        : undefined,
      customTools: input.standingGrant ? groupTools : [...groupTools, {
        definition: {
          name: 'delegate_group_agent',
          description: 'Delegate a bounded task to another online-group Agent. The target owner must approve when the Agent belongs to another user. Only use this with an agentMemberId from the group context.',
          parameters: {
            type: 'object',
            properties: {
              target_agent_member_id: { type: 'string', description: 'Exact agentMemberId from the online-group context.' },
              task: { type: 'string', description: 'Self-contained task and expected result.' }
            },
            required: ['target_agent_member_id', 'task'],
            additionalProperties: false
          }
        },
        handler: async args => {
          const targetMemberId = typeof args.target_agent_member_id === 'string' ? args.target_agent_member_id.trim() : ''
          const delegatedTask = typeof args.task === 'string' ? args.task.trim() : ''
          const { group, identity } = await callOnlineGroups('onlineGroups.getGroup', [groupId]) as {
            group?: OnlineGroup
            identity: OnlineGroupIdentity
          }
          const target = group?.members.find(member => member.id === targetMemberId && member.kind === 'agent')
          if (!group || !target) throw new Error('The target Agent is not a member of this online group.')
          if (target.peerId === identity.instanceId) {
            throw new Error('Agents cannot use delegate_group_agent for another Agent owned by the same user.')
          }
          const result = await callOnlineGroups('onlineGroups.createDelegation', [groupId, targetMemberId, delegatedTask, agentId]) as unknown as OnlineGroupDelegationResult
          return {
            status: 'pending_owner_approval',
            delegation_id: result.delegation.id,
            target_agent: result.delegation.toAgentName,
            owner_approval_required: true
          }
        }
      }],
      autoApprovePermissions: true,
      abortSignal: timeout.signal
    })
    let reply = ''
    if (typeof message.content === 'string') {
      reply = message.content.trim()
    } else if (Array.isArray(message.content)) {
      reply = message.content
        .map(part => typeof part === 'string' ? part : part.type === 'text' ? part.text : '')
        .filter(Boolean)
        .join('\n')
        .trim()
    }
    if (!reply && generatedImages.length === 0) throw new Error('Online group Agent returned no visible result.')
    outcome = 'completed'
    return {
      text: reply || '已生成图片并发送到群聊。',
      ...(generatedImages.length ? {
        attachments: generatedImages.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
      } : {})
    }
  } finally {
    if (timeout.signal.aborted) outcome = 'timed-out'
    console.info(`[online-groups] Hosted Agent ${outcome} after ${Date.now() - startedAt}ms`)
    timeout.cancel()
  }
}

async function recentOnlineGroupImages (
  groupId: string,
  history: Array<Record<string, unknown>> | undefined,
  currentImages: NonNullable<LanRunAgentInput['images']>
): Promise<NonNullable<LanRunAgentInput['images']>> {
  if (currentImages.length > 0 || !history?.length) return currentImages
  const seen = new Set<string>()
  const candidates: Array<{ id: string; messageId: string; name: string; mimeType: string; size: number }> = []
  for (const message of history.slice(-16).reverse()) {
    const messageId = typeof message.id === 'string' ? message.id : ''
    const attachments = Array.isArray(message.attachments) ? message.attachments : []
    for (const value of attachments) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const attachment = value as Record<string, unknown>
      const id = typeof attachment.id === 'string' ? attachment.id : ''
      const rawMimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType.toLowerCase() : ''
      const mimeType = rawMimeType === 'image/jpg' ? 'image/jpeg' : rawMimeType
      const size = typeof attachment.size === 'number' && Number.isFinite(attachment.size) ? attachment.size : 0
      if (!id || seen.has(id) || !messageId || !/^image\/(png|jpeg|gif|webp)$/.test(mimeType) || size <= 0 || size > 4 * 1024 * 1024) continue
      if (candidates.length >= 3 || candidates.reduce((total, item) => total + item.size, 0) + size > 4 * 1024 * 1024) break
      seen.add(id)
      candidates.push({ id, messageId, name: typeof attachment.name === 'string' ? attachment.name : 'group-image', mimeType, size })
    }
    if (candidates.length >= 3) break
  }
  const loaded = await Promise.all(candidates.map(async image => {
    try {
      const attachment = await callOnlineGroups('onlineGroups.readAttachment', [groupId, image.id]) as { name?: unknown; mimeType?: unknown; dataBase64?: unknown }
      const dataBase64 = typeof attachment.dataBase64 === 'string' ? attachment.dataBase64 : ''
      const actualMimeType = typeof attachment.mimeType === 'string'
        ? attachment.mimeType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : attachment.mimeType.toLowerCase()
        : image.mimeType
      if (!dataBase64 || !/^image\/(png|jpeg|gif|webp)$/.test(actualMimeType)) return null
      return {
        name: typeof attachment.name === 'string' ? attachment.name : image.name,
        mimeType: actualMimeType,
        dataBase64,
        attachmentId: image.id,
        messageId: image.messageId
      }
    } catch {
      return null
    }
  }))
  return loaded.filter((image): image is NonNullable<typeof image> => image !== null)
}

/**
 * What the LAN services in the harness may ask of this host, bound to what the
 * main process has at the time of the request.
 */
function lanHostOperations (): LanHostOperations {
  const userDataPath = app.getPath('userData')
  return {
    runGroupAgent: input => runOnlineGroupAgent(input, userDataPath),
    async resolveAgent (agentId) {
      const agent = mainState.agentStore?.get(agentId) || await resolveLocalAgent(agentId)
      return agent ? lanAgentOf(agent) : null
    },
    aiChat: async messages => await (await getSelectedExecutionEngine()).chat(messages as ChatMessage[]),
    aiTools: async () => await (await getSelectedExecutionEngine()).getAvailableTools(),
    aiConfigure: config => mainState.rustHarnessEngine?.configure(config),
    // No store yet is no settings yet, which is what the old route answered too.
    aiSettingsGet: () => mainState.settingsStore?.getAISettings() ?? { apiKey: '', baseUrl: '', model: '' },
    aiSettingsSave: config => {
      const store = mainState.settingsStore
      if (!store) throw new Error('Settings store is not initialized.')
      store.saveAISettings(config)
      mainState.rustHarnessEngine?.configure(config)
    },
    async systemStatus () {
      const service = mainState.systemService
      if (!service) throw new Error('System service is not initialized.')
      return await service.getStatus()
    },
    // A failure is left to propagate: the harness answers it as a 500 with the
    // reason, which is what an exception inside the route used to become.
    imHandle: async request => {
      const service = mainState.imGatewayService
      if (!service) throw new Error('IM gateway service is not initialized.')
      return await service.handleInbound(request)
    }
  }
}

/** What the harness tells the host about the online groups. Nobody answers it. */
function handleRustHostEvent (event: string, payload: unknown): void {
  if (event === 'connect.changed') {
    broadcastToAppWindows('connect:changed', payload)
    return
  }
  if (event === 'onlineGroups.mentionReceived') {
    const mention = payload as { groupId?: unknown; groupName?: unknown } | null
    const groupId = mention?.groupId
    const groupName = mention?.groupName
    if (typeof groupId !== 'string' || !groupId || typeof groupName !== 'string') return
    mainState.desktop?.mention(groupId, groupName)
    return
  }
  if (event !== 'onlineGroups.changed') return
  const change = payload as { action?: unknown; groupId?: unknown } | null
  // A group this instance is out of has no command-line sessions to keep, so
  // the scratch directory they ran in is let go of as well.
  if (typeof change?.groupId === 'string' && (change.action === 'group-left' || change.action === 'group-deleted')) {
    releaseOnlineGroupCliRuntime(change.groupId, mainState.localAgentRegistry, app.getPath('userData'))
  }
  broadcastToAppWindows('onlineGroups:changed', payload)
}

export const webConversations = new WebConversations({
  devices: {
    async projects () {
      const result = await mainState.rustHarness!.call<Record<string, unknown>>('project.list', {})
      return recordsFromRustValue(result.projects).map(project => ({
        id: optionalString(project, 'id') || '', name: optionalString(project, 'name') || ''
      }))
    },
    models () {
      const settings = mainState.settingsStore!.getProviders()
      return settings.providers.filter(p => settings.enabledProviderIds.includes(p.id)).flatMap(p =>
        languageModels(p).map(model => ({ providerId: p.id, provider: p.name, model })))
    }
  },
  history: () => mainState.chatHistory!,
  provider: (id, model) => {
    const provider = resolveProviderConfig(id, model)
    return provider && mainState.settingsStore?.getProviders().enabledProviderIds.includes(provider.providerId)
      ? provider : undefined
  },
  desktopRun: id => {
    for (const [sessionId, active] of activeChatSessions) {
      if (active.conversationId === id && active.webText) return { sessionId, text: active.webText }
    }
  },
  streamId: (sessionId, id) => mainState.rustHarness?.chatTaskStream(sessionId, id),
  async *stream (messages, options) {
    const engine = await startSelectedRustHarness()
    yield *engine.chatStream(messages, undefined, options)
  },
  changed: id => {
    broadcastToAppWindows('desktop:history', id)
    void mainState.chatHistory?.get(id).then(row => {
      if (row) scheduleConversationCatalogSave(row)
    }).catch(() => {})
  }
})

const scheduledTaskPermissions = new ScheduledTaskPermissions()

async function openBrowserTab (url: string, conversationId: string) {
  if (!conversationId.trim()) throw new Error('Browser tabs require a conversation.')
  const target = validateAiBrowserTarget(url)
  if (!target.ok) throw new Error(target.reason)
  const response = await requestWorkspaceTabControlFromRenderer({
    action: 'activate', kind: 'browser', openBrowserUrl: target.url, conversationId
  })
  if (!response.ok || !response.tab?.id) throw new Error('The browser did not acknowledge the new tab.')
  return { tabId: response.tab.id, visible: Boolean(response.visible), ready: Boolean(response.ready) }
}

export async function handleRustHostRequest (request: RustHostRequest): Promise<JsonRpcResult> {
  if (request.requestKind === 'taskLink.deviceChat') {
    if (request.conversationId || !/^lan\.request:taskLink\.deviceChat:[0-9a-f-]{36}$/.test(request.streamId)) return null
    return webConversations.deviceRequest(request.payload)
  }
  if (request.requestKind === 'taskLink.webChat') {
    if (request.conversationId || !/^lan\.request:taskLink\.webChat:[0-9a-f-]{36}$/.test(request.streamId)) return null
    return webConversations.request(request.payload)
  }
  if (request.requestKind === 'taskLink.list') {
    const tasks = await desktopTaskRows(mainState)
    return [...teamReviewRows(request.payload), ...tasks]
  }
  if (request.requestKind === 'taskLink.command') {
    return request.payload.kind === 'team' ? answerTeamReview(request.payload) : controlDesktopBot(mainState, request.payload)
  }
  // The LAN services in the harness ask through the same channel as the rest
  // of it. What they need is the main process's own, so it is answered here.
  if (isLanHostRequest(request.requestKind)) {
    return await answerLanHostRequest(request.requestKind, request.payload, lanHostOperations())
  }

  if (request.requestKind === 'creative.media.generate') {
    const providers = mainState.settingsStore?.getProviders()
    if (!providers) throw new Error('Provider settings are not initialized.')
    return await generateCreativeMediaFromHarness(request.payload, {
      providers,
      submitVideo: mainState.submitCreativeCanvasVideo ?? undefined,
      generateAudio: mainState.generateCreativeCanvasAudio ?? undefined,
      readLibraryImage: async id => (await mainState.rustHarness?.studioLibraryRead(id))?.dataUrl,
    })
  }

  if (request.requestKind === 'page_automation') {
    const conversationId = request.conversationId
    const action = request.payload.action
    const requestedTab = optionalString(request.payload, 'tabId') || optionalString(request.payload, 'tab_id')
    const expected = request.payload.expectedPageTarget
    let binding: { expectedWebContentsId: number; expectedOrigin: string; expectedDocumentVersion?: number } | undefined
    let targetTab = requestedTab
    if (expected != null) {
      const target = expected as Record<string, unknown>
      const { origin, webContentsId } = requirePageTarget(target.webContentsId, String(target.origin || ''))
      const tabId = typeof target.tabId === 'string' ? target.tabId.trim() : undefined
      if (tabId && requestedTab && requestedTab !== tabId) throw new Error('The requested tab has changed. Read it again.')
      targetTab = tabId || requestedTab
      binding = { expectedWebContentsId: webContentsId, expectedOrigin: origin }
      if (action === 'interact' && typeof target.documentVersion === 'number') {
        binding.expectedDocumentVersion = target.documentVersion
      }
    }
    if (action === 'read') {
      if (binding) {
        return await requestPageAutomationFromRenderer<BrowserAutomationSnapshot>({
          type: 'snapshot', ...binding
        }, targetTab, conversationId, request.signal) as unknown as JsonRpcResult
      }
      const { mode, fullPage, maxWidth, format, quality, timeoutMs, clear } = request.payload
      const read: PageAutomationRendererRequest = mode === 'screenshot'
        ? {
            type: 'screenshot', fullPage: fullPage === true,
            maxWidth: typeof maxWidth === 'number' ? maxWidth : undefined,
            format: format === 'jpeg' ? 'jpeg' : 'png',
            quality: typeof quality === 'number' ? quality : undefined,
            timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined
          }
        : mode === 'diagnostics' ? { type: 'diagnostics', clear: clear === true }
          : mode === 'downloads' ? { type: 'downloads' }
            : { type: 'snapshot', mode: mode === 'article' || mode === 'search_results' ? mode : 'interactive' }
      return await requestPageAutomationFromRenderer(read, requestedTab, conversationId, request.signal) as unknown as JsonRpcResult
    }
    if (action !== 'interact' || !Array.isArray(request.payload.actions) || !request.payload.actions.length) {
      throw new Error('Invalid page automation request.')
    }
    // The entire batch is enqueued once for one guest, even on a tab switch.
    const actions = request.payload.actions as BrowserAutomationAction[]
    return await requestPageAutomationFromRenderer<BrowserAutomationActionResult>({
      type: 'action', ...binding, action: actions.length === 1 ? actions[0] : { type: 'batch', actions }
    }, targetTab, conversationId, request.signal) as unknown as JsonRpcResult
  }

  if (request.requestKind === 'ask_user') {
    const questions = normalizeRustAskUserQuestions(request.payload, request.requestId)
    if (questions.length === 0) throw new Error('Rust ask_user request has no valid questions')
    if (isBotWorkspaceId(request.conversationId)) {
      const goalId = request.conversationId.slice('bot:'.length)
      const answers = await botAskUserBroker.ask({
        requestId: request.requestId,
        goalId,
        questions: questions.map(question => ({
          id: question.id,
          question: question.question,
          options: [...question.options]
        })),
        signal: request.signal
      })
      if (!answers) return null
      return normalizeRustAskUserResponse(answers, questions)
    }
    const win = getActiveAiRequestWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw new Error('No active Electron window for ask_user')
    return await new Promise<JsonRpcResult>((resolve) => {
      let settled = false
      let detach: (() => void) | undefined
      const finish = (value: JsonRpcResult) => {
        if (settled) return
        settled = true
        ipcMain.removeListener('askUser:response', onResponse)
        win.removeListener('closed', onAbort)
        detach?.()
        request.signal?.removeEventListener('abort', onAbort)
        clearTimeout(timeout)
        // The native Rust ask_user has its own timeout upstream; when this
        // side gives up (or the run was aborted) the panel must not linger
        // collecting answers nobody will read.
        try {
          if (value === null && !win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('askUser:cancelled', { requestId: request.requestId })
          }
        } catch {}
        resolve(value)
      }
      const onResponse = (event: Electron.IpcMainEvent, payload: { requestId?: string; answers?: unknown }) => {
        if (event.sender !== win.webContents || payload?.requestId !== request.requestId) return
        finish(normalizeRustAskUserResponse(payload.answers ?? null, questions))
      }
      const onAbort = () => finish(null)
      const timeout = setTimeout(() => finish(null), 300_000)
      ipcMain.on('askUser:response', onResponse)
      win.once('closed', onAbort)
      detach = onRendererGone(win.webContents, onAbort)
      if (settled) return
      request.signal?.addEventListener('abort', onAbort, { once: true })
      if (request.signal?.aborted) return onAbort()
      try {
        win.webContents.send('askUser:request', {
          requestId: request.requestId,
          conversationId: request.conversationId,
          sessionId: request.streamId,
          questions
        })
      } catch {
        finish(null)
      }
    })
  }

  if (request.requestKind === 'open_project_app') {
    const win = getActiveAiRequestWindow()
    if (!win || win.isDestroyed()) throw new Error('No active Electron window for open_project_app')
    const projectId = typeof request.payload.projectId === 'string' ? request.payload.projectId : ''
    if (!projectId) throw new Error('open_project_app requires projectId')
    const mode = request.payload.mode === 'window' ? 'window' : 'embed'
    if (!isBotWorkspaceId(request.conversationId)) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    win.webContents.send('project:openInShell', {
      projectId,
      mode,
      ...(typeof request.conversationId === 'string' && request.conversationId.trim()
        ? { conversationId: request.conversationId.trim() }
        : {})
    })
    return { success: true, project_id: projectId, mode, opened_via: 'shell_ui' }
  }

  if (request.requestKind === 'open_workspace_tab') {
    const win = getActiveAiRequestWindow()
    if (!win || win.isDestroyed()) throw new Error('No active Electron window for open_workspace_tab')
    const kind = typeof request.payload.kind === 'string' ? request.payload.kind : ''
    if (kind !== 'folder' && kind !== 'document' && kind !== 'browser' && kind !== 'terminal' && kind !== 'project') {
      throw new Error('open_workspace_tab requires kind "folder", "document", "browser", "terminal" or "project"')
    }
    const payload: Record<string, unknown> = {}
    const rawBrowserUrl = kind === 'browser' && typeof request.payload.url === 'string'
      ? request.payload.url.trim()
      : ''
    if (rawBrowserUrl) {
      const validation = validateAiBrowserTarget(rawBrowserUrl)
      if (!validation.ok) {
        return {
          success: false,
          kind,
          code: 'unsafe_browser_target',
          error: `open_workspace_tab rejected browser URL: ${validation.reason}`
        }
      }
      payload.url = validation.url
    }
    if (kind === 'browser') {
      const { tabId, ready, visible } = await openBrowserTab(rawBrowserUrl, request.conversationId || '')
      return { success: true, kind, tab_id: tabId, ready, visible }
    }
    let resolvedFolderRoot: string | null = null
    if (kind === 'folder' && typeof request.payload.rootPath === 'string' && request.payload.rootPath.trim()) {
      try {
        resolvedFolderRoot = await assertFolderWorkspaceRoot(request.payload.rootPath)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`open_workspace_tab: invalid folder root_path "${request.payload.rootPath.trim()}": ${reason}`)
      }
      payload.rootPath = resolvedFolderRoot
    } else if (typeof request.payload.rootPath === 'string' && request.payload.rootPath.trim()) {
      payload.rootPath = request.payload.rootPath
    }
    if (typeof request.payload.filePath === 'string' && request.payload.filePath.trim()) payload.filePath = request.payload.filePath
    const markdown = kind === 'document' && typeof request.payload.markdown === 'string'
      ? request.payload.markdown
      : ''
    if (markdown.trim()) {
      if (!mainState.documentStore) throw new Error('Document store is unavailable')
      const title = typeof request.payload.title === 'string' ? request.payload.title : ''
      const artifact = mainState.documentStore.addInMemoryMarkdown(title, markdown)
      payload.documentId = artifact.id
      payload.fileName = artifact.fileName
      payload.title = title.trim() || artifact.fileName
      payload.ephemeral = true
    }
    if (!rawBrowserUrl && typeof request.payload.url === 'string' && request.payload.url.trim()) payload.url = request.payload.url
    if (typeof request.payload.activeFilePath === 'string' && request.payload.activeFilePath.trim()) payload.activeFilePath = request.payload.activeFilePath
    if (typeof request.payload.projectId === 'string' && request.payload.projectId.trim()) payload.projectId = request.payload.projectId
    const ownerConversationId = typeof request.conversationId === 'string' && request.conversationId.trim()
      ? request.conversationId.trim()
      : undefined
    let terminalSession: { id: string; cwd: string } | null = null
    if (kind === 'terminal') {
      if (!ownerConversationId || !mainState.terminalManager) {
        throw new Error('Agent terminals require an active conversation.')
      }
      const manager = mainState.terminalManager
      const ensured = manager.ensureSessionForConversation(ownerConversationId, { cwd: request.workspaceRoot }, request.fullTerminal)
      manager.bindAutomation(ownerConversationId, request.workspaceRoot, request.signal, request.fullTerminal)
      payload.automated = true
      terminalSession = { id: ensured.session.id, cwd: ensured.session.cwd }
      payload.sessionId = terminalSession.id
      payload.conversationId = ownerConversationId
      if (terminalSession.cwd) payload.cwd = terminalSession.cwd
    }
    if (!isBotWorkspaceId(request.conversationId)) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    win.webContents.send('workspace:openTab', {
      kind,
      ...(Object.keys(payload).length > 0 ? { payload } : {}),
      ...(ownerConversationId ? { conversationId: ownerConversationId } : {})
    })
    let workspaceRootActive = false
    if (resolvedFolderRoot && mainState.rustHarness) {
      workspaceRootActive = await mainState.rustHarness.setRunWorkspaceRoot(
        { streamId: request.streamId, conversationId: ownerConversationId },
        resolvedFolderRoot
      )
    }
    return {
      success: true,
      kind,
      ...(workspaceRootActive ? { workspaceRootActive: true } : {}),
      ...(terminalSession ? { sessionId: terminalSession.id, cwd: terminalSession.cwd } : {}),
      ...(typeof payload.documentId === 'string' ? { documentId: payload.documentId } : {})
    }
  }

  if (request.requestKind === 'manage_workspace_tabs') {
    const win = getActiveAiRequestWindow()
    if (!win || win.isDestroyed()) throw new Error('No active Electron window for manage_workspace_tabs')
    const action = request.payload.action
    if (action !== 'list' && action !== 'activate' && action !== 'close') {
      throw new Error('manage_workspace_tabs requires action "list", "activate" or "close"')
    }
    const controlRequest: WorkspaceTabControlRequest = { action }
    for (const key of ['tabId', 'kind', 'url', 'cwd', 'filePath'] as const) {
      const value = request.payload[key]
      if (typeof value === 'string' && value.trim()) controlRequest[key] = value.trim()
    }
    if (typeof request.conversationId === 'string' && request.conversationId.trim()) {
      controlRequest.conversationId = request.conversationId.trim()
    }
    if (action !== 'list') {
      if (!controlRequest.tabId && !controlRequest.kind) {
        throw new Error(`manage_workspace_tabs ${action} requires tabId or kind`)
      }
      if (action === 'activate' && request.payload.reveal === true) controlRequest.reveal = true
    }
    return await requestWorkspaceTabControlFromRenderer(controlRequest) as unknown as JsonRpcResult
  }

  if (request.requestKind === 'document.openOriginal') {
    const filePath = optionalString(request.payload, 'filePath') || optionalString(request.payload, 'file_path')
    if (!filePath) throw new Error('document.openOriginal requires filePath')
    const error = await shell.openPath(filePath)
    return error
      ? { success: false, supported: true, error }
      : { success: true, supported: true }
  }

  if (request.requestKind === 'document.draftStaged') {
    // Thin forward: the Rust harness owns the draft; the renderer only needs
    // the descriptor to swap its workspace tab into draft preview mode.
    const win = getActiveAiRequestWindow()
    if (!win || win.isDestroyed()) return { success: false }
    const artifactId = optionalString(request.payload, 'artifactId')
    const filePath = optionalString(request.payload, 'filePath')
    const draftPath = optionalString(request.payload, 'draftPath')
    if (!artifactId || !filePath || !draftPath) {
      throw new Error('document.draftStaged requires artifactId, filePath and draftPath')
    }
    if (!isBotWorkspaceId(request.conversationId) && win.isMinimized()) win.restore()
    win.webContents.send('workspace:documentDraft', { ...request.payload, conversationId: request.conversationId })
    return { success: true }
  }

  if (request.requestKind === 'document.preview.ensure') {
    const filePath = optionalString(request.payload, 'filePath') || optionalString(request.payload, 'file_path')
    const fileType = optionalString(request.payload, 'fileType') || optionalString(request.payload, 'file_type')
    if (!filePath || !fileType) throw new Error('document.preview.ensure requires filePath and fileType')
    const legacyAliases: Record<string, string> = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' }
    const lowerType = fileType.toLowerCase()
    const normalizedFileType = legacyAliases[lowerType] ?? lowerType
    const render = await buildDocumentRenderPreview(filePath, normalizedFileType as DocumentFileType)
    const asset = await readDocumentRenderAsset(render)
    return {
      render,
      ...(asset ? { bytes: Array.from(asset.bytes) } : {})
    }
  }

  if (request.requestKind === 'scheduler.permission' || request.requestKind === 'scheduler.permissionClosed') {
    if (request.conversationId) return { approved: false }
    return await scheduledTaskPermissions.handle(mainState.mainWindow, request)
  }

  if (request.requestKind === 'scheduler.report') {
    // The Rust scheduler loop owns AI-created task execution; reports come
    // back over this host request so the desktop store stays the single UI
    // history (same shape as Node-executed task reports). Manual
    // `schedule.run` executions report with trigger=manual and an error text
    // when the run failed.
    mainState.scheduledTaskService?.ingestRustReport({
      scheduleId: String(request.payload.scheduleId || ''),
      taskName: String(request.payload.taskName || ''),
      conversationId: typeof request.payload.conversationId === 'string' ? request.payload.conversationId : undefined,
      resultText: typeof request.payload.resultText === 'string' ? request.payload.resultText : undefined,
      outputText: typeof request.payload.outputText === 'string' ? request.payload.outputText : undefined,
      error: typeof request.payload.error === 'string' ? request.payload.error : undefined,
      trigger: request.payload.trigger === 'manual' ? 'manual' : 'schedule'
    })
    return { success: true }
  }

  if (request.requestKind === 'scheduler.progress') {
    // Mid-run tool activity from the Rust scheduler loop; keeps the goal
    // panel and reports list live during native task execution.
    mainState.scheduledTaskService?.ingestRustProgress({
      scheduleId: String(request.payload.scheduleId || ''),
      conversationId: optionalString(request.payload, 'conversationId'),
      trigger: request.payload.trigger === 'manual' ? 'manual' : 'schedule',
      stage: String(request.payload.stage || ''),
      toolName: optionalString(request.payload, 'toolName'),
      callId: optionalString(request.payload, 'callId'),
      target: optionalString(request.payload, 'target'),
      failureCode: optionalString(request.payload, 'failureCode'),
      metrics: request.payload.metrics
    })
    return { success: true }
  }

  if (request.requestKind === 'terminal_automation') {
    const manager = mainState.terminalManager
    if (!manager) throw new Error('terminal_automation requires the terminal manager')
    if (!request.conversationId) throw new Error('Agent terminals require an active conversation.')
    manager.bindAutomation(request.conversationId, request.workspaceRoot, request.signal, request.fullTerminal)
    return await handleTerminalAutomationRequest(manager, {
      conversationId: request.conversationId,
      payload: request.payload
    }) as unknown as JsonRpcResult
  }

  if (request.requestKind === 'application.host.capability.invoke') {
    const hostCapabilityId = typeof request.payload.registeredHostCapabilityId === 'string'
      ? request.payload.registeredHostCapabilityId
      : ''
    if (hostCapabilityId) void notifyHostCapabilityState(hostCapabilityId)
    return await hostCapabilityRegistry.invoke(request.payload) as unknown as JsonRpcResult
  }

  throw new Error(`Unsupported Rust host request: ${request.requestKind}`)
}

/**
 * Project list for daily-suggestion context: name, type and run state only.
 * Mirrors the `projects:list` IPC so the Rust harness owns the list when selected.
 */
async function listProjectsForSuggestions (): Promise<SuggestionProjectContext[]> {
  {
    const harness = await startSelectedRustHarness()
    const client = harness ? mainState.rustHarness : null
    if (client) {
      const native = await client.call<Record<string, unknown>>('project.list', {})
      const projects = recordsFromRustValue(native.projects)
      const list = await Promise.all(projects.map(async project => {
        const id = optionalString(project, 'id') || ''
        const context: SuggestionProjectContext = {
          id,
          name: optionalString(project, 'name') || id,
          type: optionalString(project, 'type') || 'unknown'
        }
        if (!id) return context
        try {
          const runtime = await client.call<Record<string, unknown>>('project.status', { projectId: id })
          context.status = optionalString(runtime, 'status')
          context.port = optionalNumber(runtime, 'port')
        } catch {
          context.status = 'unknown'
        }
        return context
      }))
      return list.filter(project => project.id)
    }
  }
  return []
}


/** Mirror an Electron document artifact into the Rust artifact store. */
export function mirrorDocumentArtifact (artifact: { id: string } & Record<string, unknown>): void {
  try {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(artifact.id)) return
    const dir = path.join(getProjectsDir(), '.worldbase', 'document-artifacts')
    void mkdirSync(path.join(dir), { recursive: true })
    writeFileSync(path.join(dir, `${artifact.id}.json`), JSON.stringify(artifact, null, 2))
  } catch (error) {
    console.warn('[documents] artifact mirror failed:', error)
  }
}


/**
 * Mirror ordinary Rust automations for listing and report history.
 */
export async function refreshRustScheduledTasks (): Promise<void> {
  const client = mainState.rustHarness
  if (!client?.isRunning()) return
  try {
    const tasks = await client.listSchedules()
    mainState.scheduledTaskService?.upsertRustTasks(
      tasks.map(task => normalizeRustScheduleTask(task))
    )
  } catch (error) {
    console.warn('[main:scheduler] Rust schedule overlay refresh failed:', error)
  }
}

/**
 * Migrate only ordinary automations. The JSON store retains Bot jobs and
 * report history. The Rust scheduler retires older Bot copies on first tick.
 */
export async function migrateScheduledTasksToRust (): Promise<void> {
  const client = mainState.rustHarness
  const store = mainState.scheduledTaskStore
  if (!client || !store) return
  const legacyTasks = store.getTasks().filter(task => !isBotTask(task))
  if (legacyTasks.length === 0) return
  const migrated = new Set<string>()
  for (const task of legacyTasks) {
    try {
      await client.call('schedule.create', {
        id: task.id,
        name: task.title,
        title: task.title,
        task: task.prompt,
        prompt: task.prompt,
        enabled: task.enabled,
        schedule: task.schedule,
        hidden: task.hidden === true,
        createdBy: task.createdBy,
        providerId: task.providerId || null,
        modelId: task.modelId || null,
        selectedSkillIds: task.selectedSkillIds || [],
        selectedMcpServerIds: task.selectedMcpServerIds || [],
        readOnlyWorkspaceRoots: task.readOnlyWorkspaceRoots,
        workspaceRoot: task.workspaceRoot,
        toolPolicy: task.toolPolicy === 'autoApprove' ? 'autoApprove' : 'standard',
        retryPolicy: task.retryPolicy,
        nextRunAt: task.nextRunAt || null
      })
      migrated.add(task.id)
    } catch (error) {
      console.warn(`[main:scheduler] Migration failed for task ${task.id}:`, (error as Error).message)
    }
  }
  if (migrated.size) {
    try {
      mainState.scheduledTaskService?.clearMigratedTasks(migrated)
    } catch (error) {
      console.warn('[main:scheduler] Failed to retire legacy task list:', error)
    }
  }
  if (migrated.size !== legacyTasks.length) {
    console.warn(`[main:scheduler] Schedule migration incomplete: ${migrated.size}/${legacyTasks.length}`)
  }
}

/**
 * Run reports never moved to Rust: the one-shot migration used to rename the
 * legacy JSON store away, discarding the run history it still carried. Import
 * reports from any `scheduled-tasks.json.migrated-*` backup so the 执行日志
 * view and goal reconciliation see the old history again. Re-imports are
 * deduplicated by report id; the backup files are kept for auditability.
 */
export async function recoverMigratedScheduledTaskReports (): Promise<void> {
  const store = mainState.scheduledTaskStore
  const service = mainState.scheduledTaskService
  if (!store || !service) return
  const userDataDir = app.getPath('userData')
  let backups: string[] = []
  try {
    backups = (await fsPromises.readdir(userDataDir))
      .filter(name => name.startsWith('scheduled-tasks.json.migrated-'))
      .sort()
  } catch {
    return
  }
  if (backups.length === 0) return

  const liveTasks = service.listTasks({ includeHidden: true })
  const liveTaskIds = new Set(liveTasks.map(task => task.id))
  const liveTasksByTitle = new Map(liveTasks.map(task => [task.title, task]))
  const recovered: Record<string, unknown>[] = []
  for (const name of backups) {
    let parsed: { reports?: unknown } | null = null
    try {
      parsed = JSON.parse(await fsPromises.readFile(path.join(userDataDir, name), 'utf-8'))
    } catch (error) {
      console.warn(`[main:scheduler] Report recovery read failed for ${name}:`, (error as Error).message)
      continue
    }
    const reports = Array.isArray(parsed?.reports) ? parsed.reports : []
    for (const report of reports) {
      const record = (report && typeof report === 'object' && !Array.isArray(report)
        ? report
        : {}) as Record<string, unknown>
      const taskId = typeof record.taskId === 'string' ? record.taskId : ''
      if (taskId && !liveTaskIds.has(taskId)) {
        // The task was re-keyed during migration: re-attach the history by
        // title so it shows up under the surviving task again.
        const match = typeof record.taskTitle === 'string'
          ? liveTasksByTitle.get(record.taskTitle)
          : undefined
        if (match) record.taskId = match.id
      }
      recovered.push(record)
    }
  }
  if (recovered.length === 0) return
  try {
    const added = store.mergeReports(recovered)
    if (added > 0) {
      service.reloadReports()
      console.log(`[main:scheduler] Recovered ${added} run reports from migration backups`)
    }
  } catch (error) {
    console.warn('[main:scheduler] Report recovery merge failed:', (error as Error).message)
  }
}

/** Long-term-goal backing tasks carry these title markers and must never
    surface in the scheduler UI, even if their hidden flag was lost in a
    migration performed by an older build. */
const LONG_TERM_GOAL_TITLE_MARKER_PATTERN = /^\[LongTermGoal(Review)?\]/

function normalizeRustScheduleTask (task: Record<string, unknown>): ScheduledTaskDefinition {
  const schedule = (task.schedule && typeof task.schedule === 'object' ? task.schedule : {}) as Record<string, unknown>
  const title = String(task.title || '')
  return {
    id: String(task.id || ''),
    title,
    enabled: task.enabled === true,
    hidden: task.hidden === true || LONG_TERM_GOAL_TITLE_MARKER_PATTERN.test(title),
    createdBy: task.createdBy === 'manual' ? 'manual' as const : 'ai' as const,
    prompt: String(task.prompt || ''),
    schedule: schedule as unknown as ScheduledTaskDefinition['schedule'],
    providerId: typeof task.providerId === 'string' ? task.providerId : null,
    modelId: typeof task.modelId === 'string' ? task.modelId : null,
    selectedSkillIds: Array.isArray(task.selectedSkillIds) ? task.selectedSkillIds.map(String) : [],
    selectedMcpServerIds: Array.isArray(task.selectedMcpServerIds) ? task.selectedMcpServerIds.map(String) : [],
    readOnlyWorkspaceRoots: Array.isArray(task.readOnlyWorkspaceRoots) ? task.readOnlyWorkspaceRoots.filter(root => typeof root === 'string') : [],
    workspaceRoot: typeof task.workspaceRoot === 'string' ? task.workspaceRoot : null,
    toolPolicy: task.toolPolicy === 'autoApprove' ? 'autoApprove' as const : 'standard' as const,
    retryPolicy: (task.retryPolicy && typeof task.retryPolicy === 'object'
      ? task.retryPolicy
      : { maxRetries: 1, retryDelayMinutes: 10 }) as ScheduledTaskDefinition['retryPolicy'],
    createdAt: String(task.createdAt || ''),
    updatedAt: String(task.updatedAt || ''),
    nextRunAt: typeof task.nextRunAt === 'string' ? task.nextRunAt : null,
    retryScheduledAt: typeof task.retryScheduledAt === 'string' ? task.retryScheduledAt : null,
    lastRunAt: typeof task.lastRunAt === 'string' ? task.lastRunAt : null,
    lastStatus: task.lastStatus as ScheduledTaskDefinition['lastStatus'],
    lastReportId: typeof task.lastReportId === 'string' ? task.lastReportId : null
  }
}

async function handleRustPermissionRequest (request: RustPermissionRequest): Promise<boolean> {
  const win = getActiveAiRequestWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed() || request.signal?.aborted) return false
  const session = activeChatSessions.get(request.sessionId)
  if (session && (session.senderId !== win.webContents.id || session.conversationId !== request.conversationId)) return false
  if (request.windowsElevation && !request.argsSummary.trim()) return false
  const computerApproval = computerToolApproval(request.toolName, request.argsSummary)
  return await waitForToolAuthorization({
    win,
    request: {
      requestId: request.requestId,
      conversationId: request.conversationId,
      sessionId: request.sessionId,
      windowsElevation: request.windowsElevation,
      title: request.windowsElevation
        ? t('mainDialog.permissionWindowsElevationTitle')
        : computerApproval?.title ?? t('mainDialog.permissionToolAuthTitle', { toolName: request.toolName }),
      detail: request.windowsElevation ? request.argsSummary : computerApproval?.detail ?? request.argsSummary,
      reviewStatus: request.reviewStatus,
      reviewReason: request.reviewReason
    },
    signal: request.signal,
    // A managed run resolves its own requests, including mid-turn mode changes.
    onStatus: request.onStatus,
    mode: request.managed ? undefined : () => {
      const mode = session?.authMode.current
      if (mode && mode !== 'full') return mode
      return mainState.rustHarness?.isSessionAutoApproved(request.sessionId) ? 'auto' : 'strict'
    }
  })
}

export async function initializeServices (rendererReady?: Promise<void>): Promise<void> {
  setSandboxLauncher(resolveHarnessBinary)
  const projectsDir = getProjectsDir()
  const snapshotsDir = getSnapshotsDir()
  const userDataPath = app.getPath('userData')

  try {
    const { LocalAgentRegistry } = await import('../../src/main/local-agents/registry.js')
    mainState.localAgentRegistry = new LocalAgentRegistry(userDataPath)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`LocalAgentRegistry initialization failed: ${detail}`, { cause: error })
  }

  mainState.settingsStore = new SettingsStore(userDataPath)
  mainState.updateService = new UpdateService(mainState.settingsStore)
  mainState.updateService.on('stateChanged', (state: AppUpdateState) => {
    broadcastToAppWindows('appUpdate:stateChanged', state)
  })
  mainState.chatHistory = new ChatHistoryStore(userDataPath)
  mainState.chatHistory.onCliConversation = id => {
    broadcastToAppWindows('desktop:history', id)
    // A CLI import bypasses the normal IPC save. Mirror the accepted desktop
    // branch, never the raw inbox payload or the terminal's private transcript.
    void mainState.chatHistory?.get(id).then(row => {
      if (row) scheduleConversationCatalogSave(row, 100)
    }).catch(() => {})
  }
  mainState.aiLogStore = new AILogStore(userDataPath)
  mainState.skillStore = new SkillStore(userDataPath)
  mainState.agentStore = new AgentStore(userDataPath)
  mainState.agentGroupStore = new AgentGroupStore(userDataPath)
  mainState.channelBindingStore = new ChannelBindingStore(userDataPath)
  mainState.imGatewayService = new ImGatewayService({
    bindingStore: mainState.channelBindingStore!,
    generateReply: generateImGatewayReply
  })
  // Memory is owned by the Rust harness: the shared agent-memory databases, the
  // embedding pipeline, and recall all live in harness-rs (single source).
  mainState.scheduledTaskStore = new ScheduledTaskStore(userDataPath)
  mainState.customProjectStore = new (await import('../../src/main/settings/custom-project-store.js')).CustomProjectStore(userDataPath)
  mainState.longTermGoalStore = new LongTermGoalStore(userDataPath)
  mainState.dailySuggestionStore = new DailySuggestionStore(userDataPath)
  mainState.imageLibraryStore = new ImageLibraryStore(userDataPath)
  mainState.studioTaskStore = new StudioTaskStore(userDataPath)
  mainState.usageStore = new UsageStore(userDataPath)
  mainState.mcpService = new MCPService()
  mainState.mcpService.on('stateChanged', (state: MCPStateSnapshot) => {
    publishMcpState(state)
  })
  mainState.terminalManager = new TerminalManager()

  mainState.projectFS = new ProjectFS(projectsDir, snapshotsDir)
  mainState.dataAccess = new ProjectDataAccess(projectsDir)
  mainState.projectPackageService = new ProjectPackageService(mainState.projectFS, mainState.dataAccess)

  // Wire up the external database delegate. The adapter uses Electron's
  // built-in node:sqlite implementation, keeping the data layer independent
  // from any native npm module and its Electron ABI.
  const sqliteDelegate = new SqliteAdapter()
  mainState.dataAccess.setDatabaseDelegate({
    query: (dbPath: string, sql: string, params?: unknown[]) => sqliteDelegate.query(dbPath, sql, params),
    execute: (dbPath: string, sql: string, params?: unknown[]) => sqliteDelegate.execute(dbPath, sql, params),
    listTables: (dbPath: string) => sqliteDelegate.listTables(dbPath),
    getSchema: (dbPath: string) => sqliteDelegate.getSchema(dbPath),
    close: (dbPath: string) => sqliteDelegate.close(dbPath),
    closeAll: () => sqliteDelegate.closeAll()
  })

  mainState.documentStore = new DocumentStore()

  // The frozen engine consumes this full Electron-domain service surface.
  // The Rust facade reuses it only as a platform adapter for host-owned tools,
  // UI callbacks, and notifications; it does not run a second Node Agent Loop.
  const aiEngineServices: AIEngineServices = {
    dataAccess: mainState.dataAccess!,
    documentStore: mainState.documentStore!,
    persistDocumentArtifact: artifact => mirrorDocumentArtifact(artifact as { id: string } & Record<string, unknown>),
    settingsStore: mainState.settingsStore!,
    imageLibraryStore: mainState.imageLibraryStore ?? undefined,
    usageStore: mainState.usageStore ?? undefined,
    getMainWindow: () => getActiveAiRequestWindow(),
    readActivePage: async (mode?: 'interactive' | 'article' | 'search_results', tabId?: string, conversationId?: string) => {
      if (mode === 'article') {
        return await requestPageAutomationFromRenderer<BrowserAutomationArticle>({ type: 'snapshot', mode: 'article' }, tabId, conversationId)
      }
      if (mode === 'search_results') {
        return await requestPageAutomationFromRenderer<BrowserAutomationSearchResults>({ type: 'snapshot', mode: 'search_results' }, tabId, conversationId)
      }
      return await requestPageAutomationFromRenderer<BrowserAutomationSnapshot>({ type: 'snapshot' }, tabId, conversationId)
    },
    interactWithActivePage: async (action: BrowserAutomationAction, tabId?: string, conversationId?: string) => {
      return await requestPageAutomationFromRenderer<BrowserAutomationActionResult>({ type: 'action', action }, tabId, conversationId)
    },
    openBrowserTab,
    runPageAutomation: async (request, tabId?: string, conversationId?: string, signal?: AbortSignal) => {
      return await requestPageAutomationFromRenderer(request, tabId, conversationId, signal)
    },
    requestWorkspaceTabControl: async (request) => {
      return await requestWorkspaceTabControlFromRenderer(request)
    },
    updateRunWorkspaceRoot: async (target, rootPath) => {
      if (!mainState.rustHarness) return false
      return await mainState.rustHarness.setRunWorkspaceRoot(target, rootPath)
    },
    ensureTerminalSession: (conversationId, cwd, sessionId) => {
      const manager = mainState.terminalManager
      if (!manager) throw new Error('Terminal manager is not initialized')
      const fullTerminal = sessionId ? mainState.rustHarness?.fullTerminalAccess(sessionId, conversationId) : undefined
      const { session } = manager.ensureSessionForConversation(conversationId, cwd ? { cwd } : {}, fullTerminal)
      return { id: session.id, cwd: session.cwd }
    },
    notifySkillsChanged: (event) => {
      broadcastToAppWindows('skills:changed', event)
    },
    notifyAgentWorkspaceChanged,
    notifyFolderWorkspaceChanged: (event) => {
      broadcastToAppWindows('folderWorkspace:changed', event)
    },
    scheduledTaskService: undefined
  }

  // A harness that goes away on its own (a panic, a kill from outside) is
  // brought back from here. What it served went with its process, the LAN
  // listeners among it, and `onReady` of the client starts those again once
  // it is back. Made before the client, since the client tells it.
  const harnessRestarter = createRustHarnessRestarter({
    // The way anything else brings the harness up, so a harness that is up
    // already is not started a second time.
    start: () => startSelectedRustHarness(),
    // `isQuitCleanupRunning` is what `before-quit` sets, and what the quit
    // cleanup sets back to false right before it lets the quit through: a
    // finished cleanup counts as quitting too.
    isQuitting: () => mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup,
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: timer => clearTimeout(timer),
    warn: message => console.warn(message)
  })
  // From the first `before-quit` on nothing is brought back, and what was
  // waiting is dropped: a harness that goes away while the application quits
  // is how quitting goes.
  app.once('before-quit', () => harnessRestarter.stop())

  // Start Rust lazily when the user selects it in Settings. The TS engine is
  // still initialized here because the rest of the Electron shell (runtime,
  // long-term goals, IM and legacy IPC) remains available during migration.
  mainState.rustHarness = new RustHarnessClient({
    workspace: projectsDir,
    dataDir: userDataPath,
    getProviders: () => mainState.settingsStore!.getProviders(),
    getMemoryEmbedding: () => resolveMemoryEmbeddingRuntimeConfig(),
    onAgentsHandoff: agents => mirrorRustAgentsOnHandoff(agents),
    onAgentGroupsHandoff: groups => mirrorRustAgentGroupsOnHandoff(groups),
    getMcpServers: () => mainState.settingsStore!.getMcpServers(),
    onEvent: () => {},
    onUsage: usage => mainState.usageStore?.record(usage),
    onHostRequest: async (request) => await handleRustHostRequest(request),
    onComputerPointer: showComputerPointer,
    onPermissionRequest: async (request) => await handleRustPermissionRequest(request),
    onHostEvent: ({ event, payload }) => handleRustHostEvent(event, payload),
    onReady: () => {
      // Told first: a harness that a restart was waiting to bring back is up,
      // whichever way it was started, and no try is to be made after it.
      harnessRestarter.ready()
      // Not waited for: whether a harness is up does not depend on its LAN
      // listeners, which can fail on their own (a port taken, for one).
      void lanStarter?.ensure()
        .then(lan => {
          // Said here, and not only where the LAN side is started as the
          // application starts: this is the path by which the listeners are
          // meant to come back after a crash, and a listener that did not
          // come back would otherwise be down with nothing said.
          for (const problem of lanStartProblems(lan)) console.warn(problem)
          // The harness process is not the one the window told which group it
          // is reading, and the window says so only when its focus changes:
          // told again here, now that the groups are started in it. Only to
          // the process that is up (`callRunning` never starts one), not
          // waited for, and not at all until the window has said it once.
          const viewed = viewedGroup.params()
          if (viewed !== null) {
            void mainState.rustHarness!.callRunning(ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD, viewed)
              .catch(error => console.warn('[main] The harness could not be told which group is being read:', error))
          }
        })
        .catch(error => console.warn('[main] Online groups could not start:', error))
    },
    onUnexpectedExit: (error, generation) => harnessRestarter.exited(error, generation)
  })
  mainState.rustHarnessEngine = new RustHarnessEngine({
    client: mainState.rustHarness,
    services: aiEngineServices,
    onContextLimit: (request, tokens) => recordContextLimit(request, tokens, publishCalibratedProviders),
    onNativeToolResult: async (name, result, context) => {
      if (name === 'create_scheduled_task') {
        void refreshRustScheduledTasks()
      }
      if (name === 'install_skill') {
        // Native installs write the shared userData/skills directory; tell
        // the skills panel to rescan.
        broadcastToAppWindows('skills:changed', { action: 'saved', source: 'rust' })
        return
      }
      if (name === 'manage_plugins') {
        const id = (result as { changedPluginId?: unknown } | null)?.changedPluginId
        if (typeof id === 'string' && id) {
          broadcastToAppWindows('plugins:changed', { id })
        }
        return
      }
      if (name === 'create_agent' || name === 'create_agent_group') {
        // Native Agent Workspace writes land in the Rust store; refresh the
        // synchronous Electron mirror so group deliberation and IM replies
        // see the new entity in this same session.
        const client = mainState.rustHarness
        if (client?.isRunning()) {
          try {
            mirrorRustAgentsOnHandoff(await client.listAgents())
            mirrorRustAgentGroupsOnHandoff(await client.listAgentGroups())
            notifyAgentWorkspaceChanged({ entity: name === 'create_agent' ? 'agent' : 'group', action: 'saved' })
          } catch { /* mirror refresh is best-effort */ }
        }
      }
      if (name === 'create_agent') {
        saveRustNativeAgent(result)
        return
      }
      if (name === 'create_agent_group') {
        saveRustNativeAgentGroup(result)
        return
      }
      if (name === 'install_mcp_server') {
        const serverId = saveRustNativeMcpServer(result)
        if (serverId) {
          await applyMcpServersToService()
        }
        return
      }
      if (name === 'generate_image' || name === 'edit_image') {
        const record = result && typeof result === 'object' ? result as Record<string, unknown> : {}
        const queued = typeof record.queued === 'number' && Number.isFinite(record.queued)
          ? Math.max(0, Math.floor(record.queued))
          : 0
        if (queued > 0) {
          // Native Rust image tools hand batch requests to the Rust-owned
          // queue; wake an open Studio so it drains them into its scheduler.
          broadcastToAppWindows('image:studio:tasksAdded', { count: queued, source: 'rust' })
        } else {
          // Backward-compatible single-request calls still write the gallery
          // directly and need the regular invalidation event.
          broadcastToAppWindows('image:library:changed', { source: 'rust' })
        }
        return
      }
      if (name === 'write_workspace_file' || name === 'edit_workspace_file' || name === 'patch_workspace_file' || name === 'delete_workspace_file') {
        const record = result && typeof result === 'object' ? result as Record<string, unknown> : {}
        const primary = context.workspaceRoot?.trim()
        const written = typeof record.file_path === 'string' ? record.file_path.trim() : ''
        if (primary && written) {
          const location = workspaceFileLocation(primary, context.additionalWorkspaceRoots || [], path.resolve(primary, written))
          if (!location) return
          broadcastToAppWindows('folderWorkspace:changed', {
            action: name === 'write_workspace_file'
              ? (record.overwritten === true ? 'updated' : 'created')
              : name === 'delete_workspace_file' ? 'deleted' : 'updated',
            ...location
          })
        }
        return
      }
      if (name.includes('project') || name === 'create_project') {
        const record = result && typeof result === 'object' ? result as Record<string, unknown> : {}
        const projectId = typeof record.project_id === 'string'
          ? record.project_id
          : typeof record.id === 'string' ? record.id : undefined
        broadcastToAppWindows('projects:changed', { action: 'updated', projectId, source: 'rust' })
      }
    }
  })

  const scheduleReconciliation = createReportReconciler(
    () => mainState.scheduledTaskService,
    reports => mainState.longTermGoalService?.reconcileScheduledReports(reports)
  )
  const resolveBotProjectRoot = (id: string) =>
    mainState.customProjectStore?.get(id)?.rootPath || mainState.projectFS?._resolveProjectPath(id)
  mainState.scheduledTaskService = new ScheduledTaskService({
    store: mainState.scheduledTaskStore,
    aiEngine: mainState.rustHarnessEngine!,
    // Missed Bot occurrences are restored during bootstrap. The window must
    // have loaded its approval and page listeners before tools can run.
    resolveAiEngine: async () => {
      await rendererReady
      return getSelectedExecutionEngine()
    },
    skillStore: mainState.skillStore!,
    getMainWindow: () => mainState.mainWindow,
    resolveProviderConfig: (task) => resolveProviderConfig(task?.providerId || undefined, task?.modelId || undefined),
    getNotificationPreference: () => mainState.settingsStore?.getAIExecutionPreferences().notifyOnTaskComplete ?? true,
    resolveTaskPrompt: (task) => mainState.longTermGoalService?.resolveScheduledTaskPrompt(task),
    resolveTaskOptions: (task, signal) => mainState.longTermGoalService?.resolveScheduledTaskOptions(task, signal),
    prepareTask: (task, signal) => mainState.longTermGoalService?.prepareScheduledTask(task, signal),
    resolveTaskGroup: task => mainState.longTermGoalService?.listGoals()
      .find(goal => goal.scheduleTaskId === task.id || goal.reviewScheduleTaskId === task.id)?.id,
    resolveBotForNotification: goalId => mainState.longTermGoalService?.getGoal(goalId),
    resolveBotProjectRoot,
    shouldNotifyReport: (report) => mainState.longTermGoalService?.shouldNotifyScheduledReport(report),
    onTasksChanged: (tasks: ScheduledTaskDefinition[]) => {
      broadcastToAppWindows('scheduler:tasksChanged', JSON.parse(JSON.stringify(tasks)))
    },
    onDesktopResult: (report, botId) => mainState.desktop?.reportEnded(report, botId),
    onBotProgress: scheduleReconciliation,
    onReportsChanged: (reports: ScheduledTaskRunReport[]) => {
      mainState.desktop?.reportsChanged(reports)
      broadcastToAppWindows('scheduler:reportsChanged', JSON.parse(JSON.stringify(reports)))
      // Reconcile after terminal state is persisted and before another due
      // timer can start a run against the previous goal plan.
      scheduleReconciliation()
    },
    onReportNotificationClick: (report: ScheduledTaskRunReport) => {
      broadcastToAppWindows('scheduler:reportRequested', JSON.parse(JSON.stringify(report)))
    }
  })
  aiEngineServices.scheduledTaskService = mainState.scheduledTaskService
  mainState.scheduledTaskService.retireNodeLoop()
  mainState.scheduledTaskService.start()

  mainState.botTriggerService = new BotTriggerService({
    store: new BotTriggerStore(path.join(userDataPath, 'bot-triggers.json')),
    userDataPath,
    listGoals: () => mainState.longTermGoalService?.listGoals() || [],
    canWake: goalId => mainState.longTermGoalService?.canWakeGoal(goalId) ?? false,
    onWake: goalId => {
      queueMicrotask(() => {
        mainState.longTermGoalService?.wakeGoalNow(goalId)
      })
    },
    onChanged: snapshot => {
      broadcastToAppWindows('botTriggers:changed', snapshot)
    }
  })
  mainState.botHandoffService = new BotHandoffService({
    store: new BotHandoffStore(path.join(userDataPath, 'bot-handoffs.json')),
    listGoals: () => mainState.longTermGoalService?.listGoals() || [],
    canWake: goalId => mainState.longTermGoalService?.canWakeGoal(goalId) ?? false,
    onWake: goalId => {
      queueMicrotask(() => {
        mainState.longTermGoalService?.wakeGoalNow(goalId)
      })
    },
    onChanged: records => {
      broadcastToAppWindows('botHandoffs:changed', records)
    }
  })

  botAskUserBroker.setHandlers({
    resolveGoalTitle: goalId => mainState.longTermGoalService?.getGoal(goalId)?.title,
    onRequest: (pending: BotAskUserPendingRequest) => {
      broadcastToAppWindows('botAskUser:request', pending)
    },
    onCancelled: payload => {
      broadcastToAppWindows('botAskUser:cancelled', payload)
    },
    onChanged: () => {
      broadcastToAppWindows('botAskUser:changed', botAskUserBroker.list())
    }
  })

  mainState.longTermGoalService = new LongTermGoalService({
    botTeams: () => mainState.botTeams,
    store: mainState.longTermGoalStore,
    resolveBotProjectRoot,
    userDataPath,
    buildBotCapabilities: createBotCapabilities({
      registry: mainState.localAgentRegistry,
      userDataPath,
      webPolicy: buildWebCapabilityPolicySection(),
      resolveMemoryEmbedding: () => resolveMemoryEmbeddingRuntimeConfig()
    }),
    releaseBotSessions: id => mainState.localAgentRegistry?.releaseRoomSessionsWhenIdle(botWorkspaceId(id)),
    scheduledTaskService: mainState.scheduledTaskService,
    aiEngine: mainState.rustHarnessEngine!,
    resolveAiEngine: getSelectedExecutionEngine,
    skillStore: mainState.skillStore!,
    projectFS: mainState.projectFS!,
    resolveMemoryEmbedding: () => resolveMemoryEmbeddingRuntimeConfig(),
    prepareMemoryEmbedding: (texts, inspectOnly) =>
      mainState.rustHarness!.call('memory.prepareEmbedding', { texts, inspectOnly, includeIdentities: inspectOnly }),
    listApplications: async () => {
      const catalog = await mainState.rustHarness!.call<{ applications: BotCatalogApplication[] }>('application.list', { availableOnly: true })
      return catalog.applications
    },
    settingCatalog: {
      project: async () => {
        const result = await mainState.rustHarness!.call<Record<string, unknown>>('project.list', {})
        return recordsFromRustValue(result.projects).map(project => {
          const id = optionalString(project, 'id') || ''
          return { id, name: optionalString(project, 'name') || id }
        })
      },
      mcp: () => mainState.settingsStore!.getMcpServers().filter(server => server.enabled).map(({ id, name }) => ({ id, name })),
      skill: async () => persistentSkillOptions(await listAvailableSkills()).map(skill => ({
        id: skill.id, name: skillLabel(skill), aliases: skill.mcp ? [skill.name] : undefined,
        mcpServerId: skill.mcp?.serverId, mcpServerName: skill.mcp?.serverName
      })),
      cli: () => mainState.localAgentRegistry!.installedNames().map(({ agentId: id, name, kind }) => ({
        id, name, aliases: [kind, name.replace(/ CLI$/, '')]
      })),
      model: () => enabledGenerationProviders(mainState.settingsStore!.getProviders()).flatMap(provider =>
        languageModels(provider).map(name => ({ id: name, name, providerId: provider.id, providerName: provider.name })))
    },
    triggerFeed: mainState.botTriggerService,
    handoffFeed: {
      claimPending: (goalId, runKey) => mainState.botHandoffService?.claimPending(goalId, runKey) || [],
      releaseClaimed: (goalId, runKey) => mainState.botHandoffService?.releaseClaimed(goalId, runKey),
      completeClaimed: (goalId, runKey, outcome) => mainState.botHandoffService?.completeClaimed(goalId, runKey, outcome) || [],
      sendHandoff: async input => {
        if (!mainState.botHandoffService) throw new Error('Bot handoff service is not initialized.')
        return await mainState.botHandoffService.sendHandoff(input)
      },
      listForGoal: (goalId, limit) => mainState.botHandoffService?.listForGoal(goalId, limit) || [],
      cancelForGoal: goalId => {
        mainState.botHandoffService?.cancelForGoal(goalId)
      }
    },
    resolveProviderConfig: (providerId, modelId, reasoningEffort, temperature) => resolveProviderConfig(providerId || undefined, modelId || undefined, reasoningEffort, temperature),
    onGoalsChanged: (goals) => {
      mainState.botTriggerService?.syncGoalStates(goals)
      mainState.desktop?.refresh()
      broadcastToAppWindows('longTermGoals:goalsChanged', goals)
    },
    onSnapshotChanged: (snapshot) => {
      broadcastToAppWindows('longTermGoals:snapshotChanged', snapshot)
    },
    onInterventionRequested: (_goal, intervention) => {
      broadcastToAppWindows('longTermGoals:interventionRequested', intervention)
    },
    onRunProgress: (goalId, run) => {
      broadcastToAppWindows('longTermGoals:runProgress', { goalId, run })
    }
  })
  mainState.longTermGoalService.start()
  mainState.botTriggerService.start()
  mainState.botHandoffService.start()

  mainState.dailySuggestionService = new DailySuggestionService({
    store: mainState.dailySuggestionStore,
    resolveAiEngine: getSelectedExecutionEngine,
    resolveProviderConfig: (providerId, modelId) => resolveProviderConfig(providerId || undefined, modelId || undefined),
    listProjects: listProjectsForSuggestions,
    listConversations: async () => {
      const entries = await mainState.chatHistory!.list()
      return entries
        .filter(row => !isCompanionThread(row.id))
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
        .map(entry => ({ title: entry.title, updatedAt: entry.updatedAt, previewText: entry.previewText }))
    },
    getCapabilities: async () => ({
      skillNames: mainState.skillStore!.list().map(skill => skill.name),
      mcpServerNames: mainState.settingsStore!.getMcpServers().filter(server => server.enabled).map(server => server.name),
      scheduledTaskCount: mainState.scheduledTaskService!.listTasks().length,
      longTermGoalCount: mainState.longTermGoalService!.listGoals().length,
      agentGroupCount: mainState.agentGroupStore!.list().length
    }),
    getLocale: () => getMainLocale(),
    onChanged: (snapshot) => {
      broadcastToAppWindows('dailySuggestions:changed', JSON.parse(JSON.stringify(snapshot)))
    }
  })
  mainState.dailySuggestionService.start()

  // Apply saved AI settings on startup
  const providersConfig = applyActiveProviderToAiEngine()
  const activeProvider = providersConfig.providers.find(p => p.id === providersConfig.activeProviderId)
  if (activeProvider) {
    console.log('[main] Applied active AI provider settings')
  }

  // Apply saved cost settings on startup
  const savedCostSettings = mainState.settingsStore!.getCostSettings()
  if (savedCostSettings.modelPricing.length > 0) {
    const pricingMap: Record<string, { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number }> = {}
    for (const entry of savedCostSettings.modelPricing) {
      pricingMap[entry.model] = {
        inputPerMillion: entry.inputPerMillion,
        outputPerMillion: entry.outputPerMillion,
        cacheReadPerMillion: entry.cacheReadPerMillion || undefined
      }
    }
    mainState.rustHarnessEngine.setCustomModelPricing(pricingMap)
  }
  if (savedCostSettings.budgetLimit != null) {
    mainState.rustHarnessEngine.setBudgetLimit(savedCostSettings.budgetLimit)
  }

  mainState.systemService = new SystemService(
    undefined,
    resolveRustProjectRuntimeSnapshot
  )

  // The LAN side is in the harness. `onReady` also restores the listeners when
  // the harness process is replaced.
  //
  // The token of the 19527 interface is made here and not left to the
  // harness: it has to outlive a harness process. A phone keeps it in a
  // cookie from the first time a project page was opened, and under a token
  // made anew by each harness process (one is replaced after a crash, and
  // brought back by itself now) that cookie is refused until the page is
  // opened again. It is not kept anywhere: the next run of the application
  // makes another.
  const lanApiAuthToken = createLanApiAuthToken()
  lanStarter = createLanStarter(
    () => mainState.rustHarness,
    () => ({
      dataDir: path.join(userDataPath, 'online-groups'),
      hostname: os.hostname(),
      appVersion: app.getVersion(),
      // The parameters are asked for at every start of the groups, so each
      // harness process is given the same one.
      lanApiAuthToken: lanApiAuthToken()
    })
  )
}

/** Warm up optional services without holding the desktop window open. */
export async function warmDesktopServices (): Promise<void> {
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
  // Backfill real titles, messages and images for Bot cross-conversation recall.
  scheduleConversationCatalogSync(1_200)
  void (async () => {
    try {
      await migrateScheduledTasksToRust()
    } finally {
      await refreshRustScheduledTasks()
      // Restore run reports discarded by the earlier rename-based migration.
      await recoverMigratedScheduledTaskReports()
    }
  })().catch(error => console.warn('[main:scheduler] Startup recovery failed:', error))

  // The native harness owns MCP and LAN. They can start independently of the UI.
  void applyMcpServersToService().catch(error => console.warn('[main:mcp] Startup failed:', error))
  void refreshProviderReasoningMetadata().catch(error => {
    console.warn('[main] Provider metadata backfill failed:', error)
  })
  if (!lanStarter) return
  try {
    const lan = await lanStarter.ensure()
    // The ports only. The token that admits requests from other machines is
    // not something for a log.
    console.log(`[main] LAN API is on port ${lan.lanApi.port}; the online-group channel is on port ${lan.channel.port}`)
    // A port that could not be had does not fail the start, so it is said here
    // and, where a harness process becomes ready, again by `onReady` above.
    for (const problem of lanStartProblems(lan)) console.warn(problem)
  } catch (error) {
    console.warn('[main] Online groups could not start:', error)
  }
}
