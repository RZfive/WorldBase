import { verifySandboxLauncher } from '../../src/main/system-capabilities/agent-sandbox.js'
import { app } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import readline from 'node:readline'
import { resolveResourcesPath } from '../../src/main/app-update/hot-payload-store.js'
import { USER_ABORT_MESSAGE } from '../../src/main/ai-harness/abort-utils.js'
import { resolveModelPricing, type ModelPricing } from '../../src/main/ai-harness/cost-tracker.js'
import { automaticallyApproves, normalizeAuthMode, type AIExecutionAuthMode } from '../../src/shared/conversation-metadata.js'
import { isBotWorkspaceId } from '../../src/shared/bot-workspace.js'
import { isSubagentProgress, subagentActive, subagentRoot, type SubagentAction, type SubagentOptions } from '../../src/shared/subagents.js'
import { enabledGenerationProviders, languageModels, supportsGeneration } from '../../src/shared/generation-models.js'
import { isCatalogTokenCount } from '../../src/shared/model-calibration.js'
import { supportsPersistentReasoning } from '../../src/shared/reasoning-effort.js'
import type { MCPServerSnapshot, MCPStateSnapshot } from '../../src/main/mcp/mcp-service.js'
import type { AIProvidersConfig, ConcreteApiProtocol, MCPServerConfig, ProviderApiProtocol } from '../../src/main/settings/settings-store.js'
import type { UsageRecordInput } from '../../src/main/settings/usage-store.js'
import type { HarnessMessageRow } from '../../src/main/settings/chat-history-reconcile.js'
import type { TraceRequest, TraceReport, ConversationMemoryMode, ConversationMemoryReview, MemoryPreferencesUpdate, MemoryLibrary, MemoryPreferences } from '../../src/shared/agent-workspace-types.js'
import { parseReviewReason, type AgentDefinition, type AgentGroupDefinition, type AuthReviewStatus, type MemoryEmbeddingRuntimeConfig, type MemoryIndexStatus, type MemoryEntry, type MemorySearchScope, type MemoryType } from '../../src/shared/agent-workspace-types.js'
import type { LocalAgentKind, RoomLocalWorker, RoomLocalWorkerOptions } from '../../src/shared/local-agent-types.js'
import type { ImageStudioGenerateRequest, ImageStudioTask } from '../../src/shared/image-studio-types.js'
import type { PrivacyRedaction, RecentRedaction } from '../../src/shared/privacy-redaction.js'
import type { ActiveSurfaceContext } from '../../src/main/ai-harness/types.js'
import type { ToolDefinition } from '../../src/main/ai-harness/contracts.js'
import { RustStreamBacklog } from './rust-harness-backlog.js'

const moduleRequire = createRequire(import.meta.url)
const REDACTION_KEY = 'privacy.redactionEnabled'
const SESSION_HOST_REQUESTS = new Set([
  'ask_user', 'page_automation', 'open_project_app', 'open_workspace_tab',
  'manage_workspace_tabs', 'document.draftStaged', 'computer_pointer'
])

export type JsonRpcResult = Record<string, unknown> | unknown[] | string | number | boolean | null

/** Parameters of a request: named, or the positional arguments of a call the window made. */
export type RustRpcParams = Record<string, unknown> | unknown[]

/**
 * An event the harness raises for the host itself (`host_event`). It belongs to
 * no chat session: the LAN services in the harness have no session, so they
 * tell the host things this way, and nobody answers.
 */
export interface RustHostEvent {
  event: string
  payload: unknown
}

/**
 * A request the harness refused, with what it refused it by: `code` is the
 * JSON-RPC code and `data` what the harness put beside it. Either is there
 * only when the harness sent it.
 */
export interface RustHarnessRpcError extends Error {
  code?: number
  data?: unknown
}

function rpcError (message: string, failure: NonNullable<RustResponse['error']>): RustHarnessRpcError {
  const error = new Error(message) as RustHarnessRpcError
  if (typeof failure.code === 'number') error.code = failure.code
  if (failure.data !== undefined) error.data = failure.data
  return error
}

/**
 * How long a request may take before this side gives up on it, in
 * milliseconds. It is the longer of the two ends that has to wait: a request
 * cut short here is abandoned there while it is still being worked on.
 */
export function requestTimeoutMs (method: string): number {
  if (method === 'onlineGroups.start' || method === 'onlineGroups.stop') {
    // Binding two ports and opening the groups' files, or closing everything down.
    return 30_000
  }
  if (method.startsWith('onlineGroups.')) {
    // The harness waits 21 minutes for the host to run an Agent on a call
    // such as `runAgentMessage`; this side has to outlast that.
    return 22 * 60_000
  }
  if (method === 'chat.send'
    || method === 'project.dev.start'
    || method.startsWith('project.build.')
    || method.startsWith('project.package.')
    || method === 'project.gateway.startAll'
    || method === 'project.gateway.stopAll'
    || method === 'mcp.refresh'
    || method === 'studio.library.export'
  ) {
    return 300_000
  }
  // Protocol detection probes up to three wire protocols sequentially.
  if (method === 'permissions.computerUse') return 2_000
  if (method === 'provider.detectProtocol') return 90_000
  if (method === 'plugin.test') return 60_000
  if (method === 'plugin.save' || method === 'plugin.validate') return 30_000
  if (method === 'doc.rewrite') return 130_000 // Rust bounds the complete model call to 120 seconds.
  return 15_000
}

export interface RustEventFrame {
  streamId: string
  seq: number
  ts: string
  kind: string
  [key: string]: unknown
}

export interface RustHostRequest {
  requestId: string
  requestKind: string
  /** Issued by the local chat controller. Never read this from the request payload. */
  fullTerminal?: AbortSignal
  workspaceRoot?: string
  payload: Record<string, unknown>
  streamId: string
  /**
   * Chat conversation the owning run belongs to (when the session was started
   * through `chatStream` with one). UI-targeting host requests forward it so
   * the renderer can route the effect to the right conversation's workspace.
   */
  conversationId?: string
  signal?: AbortSignal
}

export interface RustPermissionStatus extends AuthReviewStatus {
  approved?: boolean
}

interface ManagedPermission {
  sessionId: string
  listener?: (status: RustPermissionStatus) => void
  latest?: RustPermissionStatus
}

export interface RustPermissionRequest extends AuthReviewStatus {
  requestId: string
  toolName: string
  argsSummary: string
  windowsElevation?: boolean
  /** Rust owns the decision. The host presents one card for the request's lifetime. */
  managed?: boolean
  onStatus?: (listener: (status: RustPermissionStatus) => void) => void
  sessionId: string
  conversationId?: string
  signal?: AbortSignal
}

/** Conversation history representation accepted by `conversation.sync`. */
export interface RustSyncMessage {
  role: string
  content: unknown
  tool_calls?: unknown
  tool_call_id?: unknown
}

/** A persisted message row from the harness SQLite store (`conversation.messages`). */
export interface RustConversationMessageRow extends HarnessMessageRow {
  id?: number
}

export interface RustToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  domain?: string
  permission?: string
  /** Rust owns execution in Electron; no TypeScript host override is needed. */
  electronNative?: boolean
}

/** JSON Schema subset understood by plugin `configSchema`. */
export type PluginConfigSchemaProperty = {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'enum'
  title?: string
  description?: string
  default?: unknown
  enum?: unknown[]
  minimum?: number
  maximum?: number
}
export type PluginConfigSchema = {
  type: 'object'
  properties: Record<string, PluginConfigSchemaProperty>
  required?: string[]
  [key: string]: unknown
}

/** Plugin registry records returned by the Rust harness `plugin.*` RPCs. */
export type PluginSummary = {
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
export type PluginFile = { path: string; content: string; size: number }
export type PluginDetail = PluginSummary & { manifest: Record<string, unknown>; files: PluginFile[] }
export type PluginLogEntry = { ts: number; level: string; message: string }
export type PluginCheck = { name: string; ok: boolean; message?: string }
export type PluginTestUsage = { inputTokens: number; outputTokens: number }
export type PluginTestResult = {
  ok: boolean
  checks: PluginCheck[]
  errors: string[]
  reply?: string
  usage?: PluginTestUsage
}
export type PluginValidation = { ok: boolean; errors: string[] }
export type PluginSaveInput = {
  manifest: Record<string, unknown>
  files: Record<string, string>
  source?: 'ai' | 'manual' | 'import'
}
export type PluginTestInput = {
  id: string
  mode?: 'offline' | 'live'
  providerId?: string
  model?: string
}

/** A Rust Studio image record emitted on the `studio.generate` event stream. */
export interface RustStudioImageEntry extends Record<string, unknown> {
  id?: string
  file?: string
  createdAt?: string
  providerId?: string
  model?: string
  prompt?: string
  folder?: string
  tags?: string[]
  meta?: Record<string, unknown>
}

export interface RustStudioGenerateResult {
  streamId: string
  entries: RustStudioImageEntry[]
}

/** Rust-owned Image Studio library records returned by `studio.library.*`. */
export interface RustStudioLibraryPage {
  images?: RustStudioImageEntry[]
  total?: number
  nextOffset?: number | null
}

export interface RustStudioLibraryReadResult {
  dataUrl?: string
  sourceDataUrls?: string[]
  entry?: RustStudioImageEntry
}

export type RustProgressCallback = (stage: string, detail?: string) => void

/** A domain tool kept in Electron while Rust owns the model/tool loop. */
export interface RustCustomToolRegistration {
  definition: ToolDefinition
  handler: (args: Record<string, unknown>, onProgress?: RustProgressCallback) => Promise<unknown>
  /** Local callback for a root tool.execute dispatched after a Rust 'ask'. */
  afterApproval?: RustCustomToolRegistration['handler']
  /** Explicitly delegate a Rust builtin name back to Electron. */
  domain?: 'electron_host_override' | 'host'
  permission?: 'allow' | 'ask' | 'deny'
}

export type RustCustomToolDefinition = Omit<RustCustomToolRegistration, 'handler' | 'afterApproval'>
type NativeGroupToolFactory = (streamId: string, signal: AbortSignal) => RustCustomToolRegistration[]

export interface RustChatOptions {
  localTeam?: import('../../src/main/teams/local.js').TeamExecutor
  subagents?: SubagentOptions
  subagentTools?: (streamId: string, signal: AbortSignal) => RustCustomToolRegistration[]
  providerId?: string
  model?: string
  agentId?: string
  hostConversationId?: string
  abortSignal?: AbortSignal
  localChat?: boolean
  authMode?: AIExecutionAuthMode
  approvalIntent?: string
  history?: RustSyncMessage[]
  sideChat?: boolean
  contentParts?: unknown
  systemPromptSections?: string[]
  activeSurface?: ActiveSurfaceContext
  activeSkillContents?: string[]
  activeMcpSkillIds?: string[]
  allowedToolNames?: string[]
  deniedToolNames?: string[]
  customTools?: RustCustomToolRegistration[]
  workspaceRoot?: string | null
  additionalWorkspaceRoots?: string[]
  readOnlyWorkspaceRoots?: string[]
  documentPaths?: string[]
  targetProjectId?: string | null
  /** Enable the Rust coding verification gate for project/workspace edits. */
  codingMode?: boolean
  /** Restrict native Rust MCP calls to servers authorized for this run. */
  allowedMcpServerIds?: string[]
  /** Match the Node providers: reasoning is sent only when thinking is enabled. */
  enableThinking?: boolean
  persistentReasoning?: boolean
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  temperature?: number
  /** Stop before the next model-loop iteration once this run reaches the cap. */
  budgetLimit?: number | null
  /** Resolved Agent Workspace memory scopes owned by the Rust store. */
  memoryScopes?: MemorySearchScope[]
  /** Current user message used for Rust-side memory retrieval. */
  memoryQuery?: string
  /** Private desktop root. Commit the approved draft and verified work once, at successful completion. */
  completeMemoryTurn?: boolean
  folderMemory?: boolean
  /** Per-request embedding config for Rust-side semantic recall. */
  memoryEmbedding?: MemoryEmbeddingRuntimeConfig
  /** Explicit per-run opt-in for OS-level Computer Use tools. */
  computerUseEnabled?: boolean
  /** Per-run access to other conversations listed in the local catalog. */
  crossConversationRecall?: boolean
  /** Managed project ids bound to this run; empty denies all projects. */
  allowedProjectIds?: string[]
  /**
   * Unattended-run (scheduled task) tool-permission grant: the Rust engine
   * treats ask-policy tools (including shell) as allowed. Destructive
   * commands stay denied by the safety classifier.
   */
  autoApprovePermissions?: boolean
}

/** Durable member identity supplied when Electron opens a Rust group session. */
export interface RustNativeGroupMember {
  name: string
  persona: string
  agentId?: string | null
  allowedToolNames?: string[]
  deniedToolNames?: string[]
  localRuntime?: boolean
}

export interface RustNativeGroupSession extends Record<string, unknown> {
  id: string
  topic?: string
  mode?: string
  coordinator?: string | null
  maxParallelWorkers?: number
  board?: Record<string, unknown>
}

export interface RustNativeGroupRoundOptions {
  /** Electron chat stream that owns renderer updates and interruption. */
  sessionId: string
  /** Rust group session ID returned from `group.create`. */
  groupId: string
  text: string
  round?: number
  memberIds?: string[]
  memberRequests?: Record<string, string>
  recordMessage?: boolean
  authMode?: AIExecutionAuthMode
  context?: RustChatOptions
  customToolDefinitions?: RustCustomToolDefinition[]
  /** Build isolated Electron handlers lazily for each Rust member stream. */
  customToolsForStream?: NativeGroupToolFactory
  onEvent?: (frame: RustEventFrame) => void
}

export interface RustHarnessClientOptions {
  workspace: string
  dataDir: string
  /** Read the Electron provider catalog used to configure the Rust process. */
  getProviders?: () => AIProvidersConfig
  /** Resolve the saved semantic-memory selection; absence disables remote indexing. */
  getMemoryEmbedding?: () => MemoryEmbeddingRuntimeConfig | undefined
  /** Persist the Rust agent catalog into Electron's migration mirror. */
  onAgentsHandoff?: (agents: AgentDefinition[]) => void | Promise<void>
  /** Persist the Rust catalog into Electron's migration mirror on handoff. */
  onAgentGroupsHandoff?: (groups: AgentGroupDefinition[]) => void | Promise<void>
  /** Read the Electron MCP catalog used to configure the Rust process. */
  getMcpServers?: () => MCPServerConfig[]
  onEvent: (sessionId: string, frame: RustEventFrame) => void
  onUsage?: (usage: UsageRecordInput) => void
  onHostRequest?: (request: RustHostRequest) => Promise<JsonRpcResult> | JsonRpcResult
  onComputerPointer?: (streamId: string, payload: Record<string, unknown>, signal: AbortSignal) => Promise<{ shown: boolean }>
  onPermissionRequest?: (request: RustPermissionRequest) => Promise<boolean> | boolean
  /**
   * An event the harness raises for the host itself. Not waited for; a throw
   * is logged and the next frame is read all the same. Without it the events
   * are dropped.
   */
  onHostEvent?: (event: RustHostEvent) => void | Promise<void>
  /**
   * Called whenever a harness process has finished its handshake and been
   * given the settings: once at the first start, and again after every
   * restart. Not waited for; a throw is only logged. State that lives in the
   * harness process (the LAN listeners, for one) is gone with the process it
   * was made in, and is made again from here.
   */
  onReady?: () => void
  /**
   * Called when a harness process that had become ready goes away without the
   * host asking for it: it crashed, or something outside killed it. What it
   * served from its own process (the LAN listeners, for one) went with it,
   * and until something sends an RPC nothing brings it back. Left out,
   * nothing is told.
   *
   * Told once the client is as if it had never been started and every session
   * has been given its error. The ways the host itself has of putting a
   * harness away never reach it:
   *
   * - `dispose()` lets go of the process before it kills it, so the `close`
   *   of that process finds the client holding another process, or none; and
   *   `close` is ignored for a disposed client all the same. It is called on
   *   quitting (`before-quit` of `main.ts`) and by `handoffToTypeScript`.
   * - A start that fails (the handshake or the settings refused, or timed
   *   out) kills a process that never became ready. That is a start that
   *   failed: the error is the caller's to get, and a host told of it as an
   *   exit would bring the harness back behind the caller's back.
   * - A client is replaced only by `initializeServices`, once a run, and no
   *   other code holds the child or kills it.
   *
   * Not waited for; a throw is only logged. Nothing is brought back from
   * inside the client on this account: a reply or an event still on its way
   * must not find the harness it was too late for replaced behind it (`late
   * host and permission replies cannot restart an exited Rust harness`).
   * What the host does about it, it does after a pause of its own.
   *
   * @param error why the process went away
   * @param processGeneration the count of ready processes when the process that went away became ready, which is what `processGeneration` answered from then until the next one became ready
   */
  onUnexpectedExit?: (error: Error, processGeneration: number) => void
}

interface PendingRequest {
  resolve: (value: JsonRpcResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface RustResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: JsonRpcResult
  error?: { code?: number; message?: string; data?: unknown }
}

/**
 * Small JSON-RPC client used during the TS -> Rust harness migration. Keeping
 * this transport independent from renderer IPC makes the backend switch
 * reversible and lets unsupported Electron services continue using TS.
 */
export class RustHarnessClient {
  private readonly options: RustHarnessClientOptions
  private child: ChildProcessWithoutNullStreams | null = null
  private reader: readline.Interface | null = null
  private nextRequestId = 1
  private starting: Promise<void> | null = null
  private disposed = false
  private readonly pending = new Map<string, PendingRequest>()
  private readonly streamToSession = new Map<string, string>()
  private readonly sessionToStream = new Map<string, string>()
  private readonly startingSessions = new Set<string>()
  private readonly stopRequested = new Set<string>()
  private readonly handlers = new Map<string, (frame: RustEventFrame) => void>()
  private readonly localChats = new Set<string>()
  private readonly sessionAuthModes = new Map<string, AIExecutionAuthMode>()
  private readonly managedPermissions = new Map<string, ManagedPermission>()
  private scheduledPermissionLifetime = new AbortController()
  /** Electron stream session -> chat conversation id, for UI host request routing. */
  private readonly sessionToConversation = new Map<string, string>()
  private readonly pointerSessions = new Map<string, AbortController>()
  private readonly sessionHostContexts = new Map<string, {
    conversationId: string
    workspaceRoot?: string
    terminal: AbortController
    /** True only after this server has accepted full access for this exact run. */
    fullActive?: boolean
    signal?: AbortSignal
    sideChat?: boolean
    localTeam?: RustChatOptions['localTeam']
    /** Only direct chat has a Rust-side mode to synchronize. */
    authSync?: Promise<void>
    /** One execution per host request, scoped to this live root stream. */
    approvedToolRequests?: Set<string>
    runInContext: ReturnType<typeof AsyncLocalStorage.snapshot>
  }>()
  private readonly backlog = new RustStreamBacklog(frame => this.discardUnmatched(frame))
  private readonly terminalWaiters = new Map<string, Set<() => void>>()
  private readonly sessionCustomTools = new Map<string, Map<string, RustCustomToolRegistration>>()
  private readonly subagentFactories = new Map<string, NonNullable<RustChatOptions['subagentTools']>>()
  private readonly subagents = new Map<string, {
    sessionId: string
    controller: AbortController
    signal: AbortSignal
    tools?: Map<string, RustCustomToolRegistration>
  }>()
  /** Electron stream session -> durable Rust group session. */
  private readonly nativeGroups = new Map<string, string>()
  /** Electron stream session -> factory for isolated native-group member tools. */
  private readonly nativeGroupToolFactories = new Map<string, NativeGroupToolFactory>()
  /** Original Rust member stream -> its stateful Electron handler set. */
  private readonly nativeGroupMemberTools = new Map<string, { tools: Map<string, RustCustomToolRegistration>; controller: AbortController }>()
  private readonly nativeGroupMemberStreams = new Map<string, Set<string>>()
  private modelPricing: Record<string, ModelPricing> = {}
  private availableTools: RustToolDescriptor[] = []
  private localExecutionV2 = false
  private providerSyncFingerprint: string | null = null
  private mcpSyncFingerprint: string | null = null
  private settingsSync: Promise<void> | null = null
  private recheckProviders = false
  private memoryEmbeddingSyncFingerprint: string | null = null
  /** How many harness processes have finished their handshake so far. */
  private generation = 0
  /**
   * The harness process that became ready last, with the count of ready
   * processes when it did. Of a process that went away it says whether that
   * process was ever up, and it is the process that is looked at: `child` is
   * null by then, or already the next one.
   */
  private readyProcess: { child: ChildProcessWithoutNullStreams; generation: number } | null = null

  constructor (options: RustHarnessClientOptions) {
    this.options = options
  }

  /** Harness workspace root (the app projects dir) the child process runs in. */
  get workspaceDir (): string {
    return this.options.workspace
  }

  /**
   * Counts the harness processes that have become ready, from 0 before the
   * first. It changes exactly when `onReady` is called, so anything that keeps
   * state inside the harness can tell a restart from the process it was made in.
   */
  get processGeneration (): number {
    return this.generation
  }

  /** Spawn and handshake once. Concurrent callers share the same startup. */
  async start (): Promise<void> {
    if (this.starting) return await this.starting
    if (this.child && !this.child.killed && this.child.exitCode === null) return
    this.starting = this.spawnAndInitialize()
    try {
      await this.starting
    } finally {
      this.starting = null
    }
  }

  async call<T extends JsonRpcResult = JsonRpcResult> (method: string, params: RustRpcParams = {}): Promise<T> {
    await this.start()
    return await this.request<T>(method, params)
  }

  /**
   * Send an RPC only to the current app-server process. Event-forwarding
   * paths use this after ownership handoff begins so a late browser event
   * cannot start a fresh Rust harness behind the selected TypeScript backend.
   */
  async callRunning<T extends JsonRpcResult = JsonRpcResult> (method: string, params: RustRpcParams = {}): Promise<T> {
    if (!this.isRunning()) throw new Error('Rust harness is not running')
    return await this.request<T>(method, params)
  }

  /** Check whether the packaged/development Rust executable is present. */
  isAvailable (): boolean {
    return Boolean(resolveHarnessBinary())
  }

  /** True only when an already-started harness process can receive RPCs. */
  isRunning (): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null)
  }

  /** A spawned child may not yet be ready to handle shutdown RPCs. */
  isReady (): boolean {
    return this.isRunning() && this.readyProcess?.child === this.child
  }

  /**
   * Stop Rust-owned project processes without starting a harness just to shut
   * it down. This is used while handing project ownership back to the TS
   * RuntimeManager.
   */
  /** Fetch the Rust scheduler catalog (AI-created tasks) as Electron task shapes. */
  async listSchedules (): Promise<Array<Record<string, unknown>>> {
    await this.start()
    const result = await this.request<{ tasks?: Array<Record<string, unknown>> }>('schedule.list', {})
    return Array.isArray(result.tasks) ? result.tasks : []
  }

  async stopAllProjects (): Promise<void> {
    if (!this.isRunning()) return
    await this.request('project.gateway.stopAll', {})
  }

  /**
   * Finish a Rust -> TypeScript handoff. Disposing the app-server also drops
   * Rust-owned MCP transports, preventing both harnesses from keeping the
   * same stdio server or remote session alive after the switch.
   */
  async handoffToTypeScript (): Promise<void> {
    let handoffError: unknown = null
    try {
      // Read directly from Rust before disposing.  Do not call syncSettings()
      // here: that would push the (possibly stale) TS mirror back into Rust
      // immediately before the handoff.
      if (this.isRunning() && this.options.onAgentGroupsHandoff) {
        try {
          const result = await this.request<{ groups?: unknown }>('agentGroup.list', {})
          const groups = Array.isArray(result?.groups)
            ? result.groups.filter((group): group is AgentGroupDefinition => Boolean(group && typeof group === 'object' && !Array.isArray(group)))
            : []
          await this.options.onAgentGroupsHandoff(groups)
        } catch (error) {
          handoffError = error
        }
      }
      if (this.isRunning() && this.options.onAgentsHandoff) {
        try {
          const result = await this.request<{ agents?: unknown }>('agent.list', {})
          const agents = Array.isArray(result?.agents)
            ? result.agents.filter((agent): agent is AgentDefinition => Boolean(agent && typeof agent === 'object' && !Array.isArray(agent)))
            : []
          await this.options.onAgentsHandoff(agents)
        } catch (error) {
          handoffError = handoffError || error
        }
      }
      await this.stopAllProjects()
    } finally {
      this.dispose()
    }
    if (handoffError) throw handoffError
  }

  /** Synchronous snapshot populated by the initialize handshake. */
  getAvailableTools (): RustToolDescriptor[] {
    return this.availableTools.map(tool => ({
      ...tool,
      inputSchema: { ...tool.inputSchema }
    }))
  }

  /**
   * Electron owns pricing preferences. Keep the Rust provider catalog in sync
   * before the next run so Rust-side accounting and budget checks use them.
   */
  setModelPricing (pricing: Record<string, ModelPricing>): void {
    this.modelPricing = Object.fromEntries(Object.entries(pricing)
      .filter(([model, value]) => Boolean(model.trim()) && isValidModelPricing(value))
      .map(([model, value]) => [model.trim(), {
        inputPerMillion: value.inputPerMillion,
        outputPerMillion: value.outputPerMillion,
        cacheReadPerMillion: value.cacheReadPerMillion
      }]))
    this.providerSyncFingerprint = null
  }

  private async request<T extends JsonRpcResult = JsonRpcResult> (method: string, params: RustRpcParams = {}): Promise<T> {
    if (!this.child?.stdin.writable) throw new Error('Rust harness is not running')

    const id = String(this.nextRequestId++)
    // JSON.stringify preserves lone UTF-16 surrogates as \udXXX escapes, but
    // serde_json correctly rejects those escapes. Sanitize every value and
    // object key at the transport boundary so page/tool payloads cannot turn
    // into an uncorrelated JSON-RPC parse error. A positional array goes
    // through the same pass, item by item.
    const message = JSON.stringify(
      sanitizeJsonRpcValue({ jsonrpc: '2.0', id, method, params }),
      (_key, value) => typeof value === 'string' ? sanitizeJsonRpcText(value) : value
    ) + '\n'
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Rust harness request timed out: ${method}`))
      }, requestTimeoutMs(method))
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer
      })
      this.child?.stdin.write(message, error => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      })
    })
  }

  /** Only these RPCs can publish before we know the stream ID. Groups bind before sending. */
  private async openStream (sessionId: string, method: 'chat.send' | 'studio.generate', params: RustRpcParams): Promise<string> {
    const start = this.backlog.begin()
    let streamId: string
    try {
      const result = await this.request<{ streamId?: string; stream_id?: string }>(method, params)
      const id = result?.streamId || result?.stream_id
      if (typeof id !== 'string' || !id.trim()) throw new Error('Rust harness did not return a stream id')
      if (this.streamToSession.has(id)) throw new Error('Rust harness returned a duplicate stream ID')
      if (!this.startingSessions.has(sessionId)) throw new Error('Rust harness stopped')
      streamId = id
    } catch (error) {
      this.backlog.finish(start)
      throw error
    }
    this.streamToSession.set(streamId, sessionId)
    this.sessionToStream.set(sessionId, streamId)
    if (method === 'chat.send' && !Array.isArray(params) && params.authMode === 'full') this.acceptFullAccess(sessionId)
    // Close the window before dispatch. Replay through normal routing for tools,
    // permissions and terminal cleanup; never requeue frames after an early done.
    for (const frame of this.backlog.finish(start, streamId)) {
      if (this.sessionToStream.get(sessionId) === streamId) this.handleEvent(frame)
      else this.discardUnmatched(frame)
    }
    return streamId
  }

  async ensureConversation (conversationId: string, title?: string, agentId?: string): Promise<void> {
    await this.call('conversation.ensure', {
      id: conversationId,
      title: title || 'Electron conversation',
      agentId: agentId || null
    })
  }

  /**
   * Run a native Rust Studio request and collect its terminal image events.
   * Studio has the same asynchronous event transport as chat, but does not
   * have a conversation or tool-loop session. Keeping the stream mapping here
   * means Electron can import the resulting files into its existing gallery
   * without running the TypeScript image provider path.
   */
  async studioGenerate (params: Record<string, unknown>, onEvent?: (frame: RustEventFrame) => void): Promise<RustStudioGenerateResult> {
    const sessionId = `studio_${this.nextRequestId}_${Date.now()}_${Math.random().toString(36).slice(2)}`
    const entries: RustStudioImageEntry[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    // A cached result can finish inside openStream, before we have its return
    // value. An exit can also fail both the RPC and this wait: reject only once.
    let finish: (error?: Error) => void
    const terminal = new Promise<Error | undefined>(resolve => { finish = resolve })
    const handler = (frame: RustEventFrame): void => {
      if (frame.kind === 'image_ready' && frame.entry && typeof frame.entry === 'object' && !Array.isArray(frame.entry)) {
        entries.push(frame.entry as RustStudioImageEntry)
      }
      if (frame.kind === 'error') finish(new Error(String(frame.message || 'Rust Studio request failed')))
      if (frame.kind === 'done') finish()
      onEvent?.(frame)
    }

    this.startingSessions.add(sessionId)
    this.handlers.set(sessionId, handler)
    try {
      await this.start()
      await this.syncSettings()
      const streamId = await this.openStream(sessionId, 'studio.generate', params)
      timer = setTimeout(() => finish(new Error('Rust Studio request timed out')), 300_000)
      const error = await terminal
      if (error) throw error
      return { streamId, entries }
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      this.startingSessions.delete(sessionId)
      clearTimeout(timer)
      this.completeSession(sessionId)
    }
  }

  /** The full Image Studio gallery API is owned by Rust in Rust mode. */
  async studioLibraryQuery (params: Record<string, unknown>): Promise<RustStudioLibraryPage> {
    return await this.call('studio.library.query', params) as RustStudioLibraryPage
  }

  async studioLibraryRead (id: string, variant: 'thumb' | 'full' = 'full'): Promise<RustStudioLibraryReadResult | null> {
    const result = await this.call('studio.library.read', { id, variant }) as RustStudioLibraryReadResult
    return result && typeof result === 'object' ? result : null
  }

  async studioLibraryDeleteMany (ids: string[]): Promise<{ removed: number }> {
    return await this.call('studio.library.deleteMany', { ids }) as { removed: number }
  }

  async studioLibrarySetFolder (ids: string[], folder: string | undefined): Promise<{ updated: number }> {
    return await this.call('studio.library.setFolder', { ids, folder: folder || null }) as { updated: number }
  }

  async studioLibrarySetTags (id: string, tags: string[]): Promise<{ updated: boolean }> {
    return await this.call('studio.library.setTags', { id, tags }) as { updated: boolean }
  }

  async studioLibraryListFolders (): Promise<Array<Record<string, unknown>>> {
    const result = await this.call('studio.library.listFolders', {}) as { folders?: Array<Record<string, unknown>> }
    return Array.isArray(result?.folders) ? result.folders : []
  }

  async studioLibraryCreateFolder (name: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.call('studio.library.createFolder', { name }) as { folders?: Array<Record<string, unknown>> }
    return Array.isArray(result?.folders) ? result.folders : []
  }

  async studioLibraryRenameFolder (oldName: string, newName: string): Promise<{ updated: number }> {
    return await this.call('studio.library.renameFolder', { oldName, newName }) as { updated: number }
  }

  async studioLibraryDeleteFolder (name: string): Promise<{ updated: number }> {
    return await this.call('studio.library.deleteFolder', { name }) as { updated: number }
  }

  async studioLibraryListTags (): Promise<string[]> {
    const result = await this.call('studio.library.listTags', {}) as { tags?: string[] }
    return Array.isArray(result?.tags) ? result.tags.filter((tag): tag is string => typeof tag === 'string') : []
  }

  async studioLibraryExport (folder: string, destination: string): Promise<{ filePath?: string; count?: number }> {
    return await this.call('studio.library.export', { folder, destination }) as { filePath?: string; count?: number }
  }

  /** Rust-owned Studio queue checkpoint used by the Electron renderer. */
  async studioTasksLoad (): Promise<ImageStudioTask[]> {
    const result = await this.call<{ tasks?: unknown[] }>('studio.tasks.load', {})
    return Array.isArray(result?.tasks) ? result.tasks as ImageStudioTask[] : []
  }

  async studioTasksSave (tasks: ImageStudioTask[]): Promise<void> {
    await this.call('studio.tasks.save', { tasks: Array.isArray(tasks) ? tasks : [] })
  }

  /** Atomically hand native-agent image requests to the renderer scheduler. */
  async studioTasksDrain (): Promise<ImageStudioGenerateRequest[]> {
    const result = await this.call<{ tasks?: unknown[] }>('studio.tasks.drain', {})
    return Array.isArray(result?.tasks) ? result.tasks as ImageStudioGenerateRequest[] : []
  }

  /**
   * Open a Rust-owned group session. Electron supplies durable agent IDs for
   * UI selection only; all round state, board state, and injections remain in
   * the Rust harness after this call.
   */
  async createNativeGroup (params: {
    sessionId?: string
    logicalGroupId?: string
    room?: boolean
    topic: string
    mode: string
    members: RustNativeGroupMember[]
    coordinator?: string | null
    maxParallelWorkers?: number
  }): Promise<RustNativeGroupSession> {
    const topic = params.topic.trim()
    if (!topic) throw new Error('A native Rust group requires a topic.')
    const members = params.members
      .filter(member => Boolean(member?.name?.trim()))
      .map(member => ({
        name: member.name.trim(),
        persona: member.persona?.trim() || member.name.trim(),
        agentId: normalizeOptionalString(member.agentId),
        allowedToolNames: normalizeStringArray(member.allowedToolNames),
        deniedToolNames: normalizeStringArray(member.deniedToolNames),
        localRuntime: member.localRuntime === true
      }))
    if (members.length === 0) throw new Error('A native Rust group requires a member.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<RustNativeGroupSession>('group.create', {
      topic,
      sessionId: normalizeOptionalString(params.sessionId),
      logicalGroupId: normalizeOptionalString(params.logicalGroupId),
      room: params.room === true,
      mode: params.mode || 'discussion',
      members,
      coordinator: normalizeOptionalString(params.coordinator),
      maxParallelWorkers: normalizeNativeGroupParallelWorkers(params.maxParallelWorkers)
    })
    if (!result || typeof result.id !== 'string' || !result.id.trim()) {
      throw new Error('Rust harness did not return a group session id.')
    }
    return result
  }

  async getNativeGroup (groupId: string): Promise<RustNativeGroupSession> {
    const id = groupId.trim()
    if (!id) throw new Error('A Rust group id is required.')
    return await this.call('group.get', { id }) as RustNativeGroupSession
  }

  async addNativeGroupMember (logicalGroupId: string, agentId: string, nativeGroupId?: string): Promise<{ group: AgentGroupDefinition; added: boolean; joinedLive: boolean }> {
    return await this.call('group.add_member', {
      id: normalizeOptionalString(nativeGroupId),
      agentId: agentId.trim(),
      logicalGroupId: logicalGroupId.trim()
    }) as { group: AgentGroupDefinition; added: boolean; joinedLive: boolean }
  }

  async addRoomLocalWorker (logicalGroupId: string, kind: LocalAgentKind, options: RoomLocalWorkerOptions, nativeGroupId?: string): Promise<{ group: AgentGroupDefinition; worker: RoomLocalWorker }> {
    return await this.call('group.add_local_worker', { ...options, logicalGroupId, kind, id: nativeGroupId }) as { group: AgentGroupDefinition; worker: RoomLocalWorker }
  }

  async removeRoomLocalWorker (logicalGroupId: string, workerId: string): Promise<{ group: AgentGroupDefinition; removed: boolean }> {
    return await this.call('group.remove_local_worker', { logicalGroupId, workerId }) as { group: AgentGroupDefinition; removed: boolean }
  }

  async updateRoomLocalWorker (logicalGroupId: string, workerId: string, kind: LocalAgentKind, options: RoomLocalWorkerOptions): Promise<{ group: AgentGroupDefinition; worker: RoomLocalWorker }> {
    return await this.call('group.update_local_worker', { ...options, logicalGroupId, workerId, kind }) as { group: AgentGroupDefinition; worker: RoomLocalWorker }
  }

  async clearRoomContext (logicalGroupId: string, conversationIds?: string[]): Promise<{ group: AgentGroupDefinition; previousContextId: string | null }> {
    return await this.call('group.clear_context', { logicalGroupId, conversationIds }) as { group: AgentGroupDefinition; previousContextId: string | null }
  }

  async recordRoomHandoff (id: string, fromAgentId: string, toAgentId: string, task: string): Promise<void> {
    await this.callRunning('group.record_handoff', { id, fromAgentId, toAgentId, task })
  }

  /**
   * Rust-owned Agent Workspace group catalog.  These methods intentionally
   * use dedicated RPCs instead of exposing the generic settings key so the
   * Electron IPC contract stays typed and Rust can apply the same defaults as
   * the legacy AgentGroupStore.
   */
  async listAgentGroups (): Promise<AgentGroupDefinition[]> {
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ groups?: unknown }>('agentGroup.list', {})
    return Array.isArray(result?.groups)
      ? result.groups.filter((group): group is AgentGroupDefinition => Boolean(group && typeof group === 'object' && !Array.isArray(group)))
      : []
  }

  async getAgentGroup (id: string): Promise<AgentGroupDefinition | null> {
    const normalizedId = id.trim()
    if (!normalizedId) throw new Error('An Agent Workspace group id is required.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ group?: unknown }>('agentGroup.get', { id: normalizedId })
    return result?.group && typeof result.group === 'object' && !Array.isArray(result.group)
      ? result.group as AgentGroupDefinition
      : null
  }

  async saveAgentGroup (group: Partial<AgentGroupDefinition>, fallbackName?: string): Promise<AgentGroupDefinition> {
    if (!group || typeof group !== 'object') throw new Error('An Agent Workspace group is required.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ group?: unknown }>('agentGroup.save', {
      group,
      fallbackName: typeof fallbackName === 'string' ? fallbackName : undefined
    })
    if (!result?.group || typeof result.group !== 'object' || Array.isArray(result.group)) {
      throw new Error('Rust harness did not return a saved Agent Workspace group.')
    }
    return result.group as AgentGroupDefinition
  }

  async deleteAgentGroup (id: string, conversationIds?: string[]): Promise<boolean> {
    const normalizedId = id.trim()
    if (!normalizedId) throw new Error('An Agent Workspace group id is required.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ deleted?: unknown }>('agentGroup.delete', { id: normalizedId, conversationIds })
    return result?.deleted === true
  }

  /** Rust-owned Agent Workspace agent catalog. */
  async listAgents (): Promise<AgentDefinition[]> {
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ agents?: unknown }>('agent.list', {})
    return Array.isArray(result?.agents)
      ? result.agents.filter((agent): agent is AgentDefinition => Boolean(agent && typeof agent === 'object' && !Array.isArray(agent)))
      : []
  }

  async getAgent (id: string): Promise<AgentDefinition | null> {
    const normalizedId = id.trim()
    if (!normalizedId) throw new Error('An Agent Workspace agent id is required.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ agent?: unknown }>('agent.get', { id: normalizedId })
    return result?.agent && typeof result.agent === 'object' && !Array.isArray(result.agent)
      ? result.agent as AgentDefinition
      : null
  }

  async saveAgent (agent: Partial<AgentDefinition>, fallbackName?: string): Promise<AgentDefinition> {
    if (!agent || typeof agent !== 'object') throw new Error('An Agent Workspace agent is required.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ agent?: unknown }>('agent.save', {
      agent,
      fallbackName: typeof fallbackName === 'string' ? fallbackName : undefined
    })
    if (!result?.agent || typeof result.agent !== 'object' || Array.isArray(result.agent)) {
      throw new Error('Rust harness did not return a saved Agent Workspace agent.')
    }
    return result.agent as AgentDefinition
  }

  async deleteAgent (id: string): Promise<boolean> {
    const normalizedId = id.trim()
    if (!normalizedId) throw new Error('An Agent Workspace agent id is required.')
    await this.start()
    await this.syncSettings()
    const result = await this.request<{ deleted?: unknown }>('agent.delete', { id: normalizedId })
    return result?.deleted === true
  }

  /**
   * Start one Rust group round and route all group and derived member events
   * through the Electron chat stream. A child member `done` is deliberately
   * non-terminal; only `group_complete` / `group_error` releases this mapping.
   */
  async startNativeGroupRound (options: RustNativeGroupRoundOptions): Promise<{ streamId: string; round: number }> {
    const sessionId = options.sessionId.trim()
    const groupId = options.groupId.trim()
    const text = options.text.trim()
    if (!sessionId || !groupId || !text) throw new Error('sessionId, groupId, and text are required for a Rust group round.')

    const existingGroupId = this.nativeGroups.get(sessionId)
    if (existingGroupId && existingGroupId !== groupId) {
      throw new Error('The Electron stream is already attached to a different Rust group.')
    }
    this.startingSessions.add(sessionId)
    this.stopRequested.delete(sessionId)
    if (!this.sessionAuthModes.has(sessionId)) {
      this.sessionAuthModes.set(sessionId, options.authMode === 'auto' ? 'auto' : 'strict')
    }
    const handler = (frame: RustEventFrame) => options.onEvent
      ? options.onEvent(frame)
      : this.options.onEvent(sessionId, frame)
    this.handlers.set(sessionId, handler)
    this.nativeGroups.set(sessionId, groupId)
    this.streamToSession.set(groupId, sessionId)
    this.sessionToStream.set(sessionId, groupId)
    if (options.customToolsForStream) {
      this.nativeGroupToolFactories.set(sessionId, options.customToolsForStream)
    } else {
      this.nativeGroupToolFactories.delete(sessionId)
    }

    try {
      await this.start()
      await this.syncSettings()
      if (this.stopRequested.delete(sessionId)) throw new Error(USER_ABORT_MESSAGE)
      const result = await this.request<{ streamId?: string; stream_id?: string; round?: number }>('group.message', {
        id: groupId,
        text,
        round: typeof options.round === 'number' && Number.isFinite(options.round)
          ? Math.max(1, Math.floor(options.round))
          : undefined,
        memberIds: normalizeStringArray(options.memberIds),
        memberRequests: options.memberRequests,
        recordMessage: options.recordMessage,
        context: nativeGroupContext(options.context, options.customToolDefinitions)
      })
      const streamId = result.streamId || result.stream_id || groupId
      if (streamId !== groupId) throw new Error('Rust group round returned an unexpected stream id.')
      if (this.stopRequested.delete(sessionId) && this.sessionToStream.has(sessionId)) {
        await this.call('chat.abort', { streamId: groupId })
      }
      return {
        streamId: groupId,
        round: typeof result.round === 'number' && Number.isFinite(result.round)
          ? result.round
          : typeof options.round === 'number' ? options.round : 1
      }
    } catch (error) {
      this.completeSession(sessionId, groupId)
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      this.startingSessions.delete(sessionId)
    }
  }

  async injectNativeGroup (sessionId: string, groupId: string, content: string, targetAgentIds?: string[]): Promise<{ queued?: number }> {
    const expectedGroupId = this.nativeGroups.get(sessionId)
    if (expectedGroupId && expectedGroupId !== groupId) {
      throw new Error('No active Rust group session matches this stream.')
    }
    const text = content.trim()
    if (!text) throw new Error('Group injection content is required.')
    return await this.call('group.inject', {
      id: groupId,
      content: text,
      targetAgentIds: normalizeStringArray(targetAgentIds)
    }) as { queued?: number }
  }

  async updateNativeGroupBoard (sessionId: string, groupId: string, field: string, op: string, value: string): Promise<{ board?: Record<string, unknown> }> {
    if (this.nativeGroups.get(sessionId) !== groupId) {
      throw new Error('No active Rust group session matches this stream.')
    }
    return await this.call('group.board.update', { id: groupId, field, op, value }) as { board?: Record<string, unknown> }
  }

  getNativeGroupId (sessionId: string): string | null {
    return this.nativeGroups.get(sessionId) || null
  }

  async chatStream (sessionId: string, conversationId: string, text: string, options?: RustChatOptions, onEvent?: (frame: RustEventFrame) => void): Promise<{ streamId: string }> {
    if (!sessionId.trim() || this.hasSession(sessionId)) throw new Error('Invalid or duplicate chat session ID')
    this.startingSessions.add(sessionId)
    this.stopRequested.delete(sessionId)
    if (options?.localChat && !options.sideChat && options.hostConversationId === conversationId && options.approvalIntent !== undefined) {
      this.localChats.add(sessionId)
    }
    try {
      await this.start()
    } catch (error) {
      this.startingSessions.delete(sessionId)
      this.stopRequested.delete(sessionId)
      this.localChats.delete(sessionId)
      this.sessionAuthModes.delete(sessionId)
      throw error
    }
    // An authorization-mode update can arrive while startup is still in
    // progress. Preserve that update instead of overwriting it with the mode
    // captured when the renderer initially invoked chatStream.
    if (!this.sessionAuthModes.has(sessionId)) {
      this.sessionAuthModes.set(sessionId, this.sessionMode(sessionId, options?.authMode))
    }
    const handler = (frame: RustEventFrame) => onEvent ? onEvent(frame) : this.options.onEvent(sessionId, frame)
    this.handlers.set(sessionId, handler)
    this.sessionToConversation.set(sessionId, conversationId)
    if (options?.computerUseEnabled === true && this.options.onComputerPointer) {
      this.pointerSessions.set(sessionId, new AbortController())
    }
    if (options?.subagentTools) this.subagentFactories.set(sessionId, options.subagentTools)
    if (options?.hostConversationId) {
      this.sessionHostContexts.set(sessionId, {
        conversationId: options.hostConversationId,
        workspaceRoot: options.workspaceRoot || undefined,
        terminal: new AbortController(),
        signal: options.abortSignal,
        sideChat: options.sideChat,
        localTeam: !options.sideChat && options.subagents && options.subagents.mode !== 'off' &&
          (options.subagents.mode === 'team' || options.localTeam?.aiSelection) ? options.localTeam : undefined,
        authSync: options.approvalIntent !== undefined ? Promise.resolve() : undefined,
        runInContext: AsyncLocalStorage.snapshot()
      })
    }
    try {
      await this.syncSettings()
      // Side chats carry their whole context on chat.send. Never create or
      // replace a persisted conversation, even if cancellation arrives here.
      if (!options?.sideChat) {
        await this.ensureConversation(conversationId, undefined, options?.agentId)
        // An explicit empty history clears a reset or imported conversation.
        if (options?.history !== undefined) {
          await this.syncConversationHistory(conversationId, options.history)
        }
      }
      // A renderer stop can arrive while settings, conversation history, or
      // MCP context is being prepared. Do not send a prompt that has already
      // been cancelled; once `request` writes chat.send, the normal post-send
      // abort path below owns cancellation.
      if (this.stopRequested.delete(sessionId) || options?.abortSignal?.aborted) {
        throw new Error(USER_ABORT_MESSAGE)
      }
      // Settings may change while MCP/history preparation is awaiting. The
      // live host selection wins over an earlier per-request snapshot.
      const memoryEmbedding = this.options.getMemoryEmbedding
        ? this.options.getMemoryEmbedding()
        : options?.memoryEmbedding
      const enableThinking = options?.enableThinking
      const reasoningEffort = enableThinking === false ? undefined : options?.reasoningEffort
      const authMode = this.sessionAuthModes.get(sessionId) ?? 'strict'
      const context = this.sessionHostContexts.get(sessionId)
      const localTeam = context?.localTeam
      if (authMode === 'full' && !this.localExecutionV2) throw new Error('Full access requires an updated desktop service.')
      localTeam?.setAuthMode?.(authMode === 'full' ? 'strict' : authMode)
      // Bind the exact same descriptors to Rust and to callback dispatch.
      // Older servers and non-chat hosts keep Electron's own prompt.
      if (context?.authSync && this.localExecutionV2 && this.localChats.has(sessionId) &&
          !isBotWorkspaceId(conversationId) && !options?.readOnlyWorkspaceRoots) {
        context.approvedToolRequests = new Set()
      }
      const tools = new Map<string, RustCustomToolRegistration>()
      for (const tool of options?.customTools ?? []) {
        const name = tool.definition?.name?.trim()
        if (!name || tools.has(name)) continue
        tools.set(name, context?.approvedToolRequests && tool.afterApproval && tool.permission === 'allow'
          ? { ...tool, permission: 'ask' } : tool)
      }
      this.sessionCustomTools.set(sessionId, tools)
      const completeMemoryTurn = options?.completeMemoryTurn === true && this.localChats.has(sessionId) &&
        !!options.approvalIntent?.trim() && !isBotWorkspaceId(conversationId)
      const streamId = await this.openStream(sessionId, 'chat.send', {
        conversationId,
        text,
        subagents: options?.subagents,
        ...(this.localChats.has(sessionId) && this.localExecutionV2 ? { localChat: true } : {}),
        ...(localTeam ? {
          subagentExecutors: localTeam.executors,
          subagentRequestedExecutors: localTeam.requested,
          subagentAiSelection: localTeam.aiSelection,
          subagentProposals: localTeam.proposals
        } : {}),
        ...(options?.sideChat ? { sideChatHistory: normalizeSyncMessages(options.history ?? []) } : {}),
        ...(options?.hostConversationId && options.approvalIntent !== undefined
          ? { authMode, approvalIntent: options.approvalIntent }
          : {}),
        agentId: options?.agentId || null,
        providerId: options?.providerId || null,
        model: options?.model || null,
        contentParts: normalizeContentParts(options?.contentParts),
        activeSurface: options?.activeSurface,
        systemPromptSections: normalizeStringArray(options?.systemPromptSections),
        activeSkillContents: normalizeStringArray(options?.activeSkillContents),
        activeMcpSkillIds: normalizeStringArray(options?.activeMcpSkillIds),
        allowedToolNames: normalizeStringArray(options?.allowedToolNames),
        deniedToolNames: normalizeStringArray(options?.deniedToolNames),
        customTools: Array.from(tools.values(), toRustToolDescriptor),
        workspaceRoot: normalizeOptionalString(options?.workspaceRoot),
        additionalWorkspaceRoots: normalizeStringArray(options?.additionalWorkspaceRoots),
        ...(isBotWorkspaceId(options?.hostConversationId) && options?.readOnlyWorkspaceRoots
          ? { readOnlyWorkspaceRoots: normalizeStringArray(options.readOnlyWorkspaceRoots) }
          : {}),
        documentPaths: normalizeStringArray(options?.documentPaths),
        targetProjectId: normalizeOptionalString(options?.targetProjectId),
        codingMode: options?.codingMode === true,
        // Electron treats an empty MCP selection as unrestricted. Keep Rust
        // on that contract instead of turning an empty persisted array into a
        // deny-all policy.
        allowedMcpServerIds: normalizeMcpServerSelection(options?.allowedMcpServerIds),
        ...(enableThinking !== undefined ? { enableThinking } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(options?.persistentReasoning !== undefined ? { persistentReasoning: options.persistentReasoning } : {}),
        temperature: normalizeTemperature(options?.temperature),
        budgetLimit: normalizeBudgetLimit(options?.budgetLimit),
        memoryScopes: Array.isArray(options?.memoryScopes) ? options.memoryScopes : [],
        memoryQuery: normalizeOptionalString(options?.memoryQuery ?? text),
        ...(completeMemoryTurn ? { completeMemoryTurn: true } : {}),
        ...(completeMemoryTurn && options?.folderMemory === true && options.workspaceRoot?.trim() ? { folderMemory: true } : {}),
        ...(memoryEmbedding ? { memoryEmbedding } : {}),
        computerUseEnabled: options?.computerUseEnabled === true,
        crossConversationRecall: options?.crossConversationRecall === true,
        inheritCrossConversationRecall: options?.crossConversationRecall === true && isBotWorkspaceId(options.hostConversationId),
        ...(options?.allowedProjectIds !== undefined ? { allowedProjectIds: options.allowedProjectIds } : {}),
        autoApprovePermissions: options?.autoApprovePermissions === true
      })
      try {
        // An edit while chat.send was in flight had no stream id to target.
        const liveMode = this.sessionAuthModes.get(sessionId)
        if (this.stopRequested.has(sessionId) && this.sessionToStream.has(sessionId)) {
          await this.call('chat.abort', { streamId })
        } else if (liveMode && liveMode !== authMode) {
          await this.setSessionAuthMode(sessionId, liveMode)
        }
      } catch (error) {
        if (this.sessionToStream.get(sessionId) === streamId) {
          // The stream already exists, so surface a terminal error instead of
          // letting IPC fall back and send the user's prompt a second time.
          handler({
            streamId,
            seq: 0,
            ts: new Date().toISOString(),
            kind: 'error',
            message: error instanceof Error ? error.message : String(error)
          })
          this.completeSession(sessionId, streamId)
        }
      }
      return { streamId }
    } catch (error) {
      this.completeSession(sessionId)
      throw error
    } finally {
      this.startingSessions.delete(sessionId)
    }
  }

  /** Native correlation only. The web task projection replaces this id with a per-tab handle. */
  chatTaskStream (sessionId: string, conversationId: string): string | undefined {
    if (this.sessionToConversation.get(sessionId) !== conversationId || this.nativeGroups.has(sessionId)) return
    return this.sessionToStream.get(sessionId)
  }

  async steerSession (sessionId: string, text: string): Promise<boolean> {
    const streamId = this.sessionToStream.get(sessionId)
    if (!streamId || this.nativeGroups.has(sessionId) || this.stopRequested.has(sessionId) || !text.trim()) return false
    const result = await this.callRunning<{ queued: boolean }>('chat.steer', { streamId, text: text.trim() })
    return result.queued === true
  }

  async controlSubagent (sessionId: string, taskId: string, action: SubagentAction): Promise<boolean> {
    const child = this.subagents.get(taskId)
    if (!child || child.sessionId !== sessionId || child.signal.aborted || this.stopRequested.has(sessionId) ||
        subagentRoot(taskId) !== this.sessionToStream.get(sessionId)) return false
    if (action.type === 'stop') {
      const result = await this.callRunning<{ aborted: number }>('chat.abort', { streamId: taskId })
      if (result.aborted > 0) child.controller.abort(new Error(USER_ABORT_MESSAGE))
      return result.aborted > 0
    }
    if (action.type !== 'steer' || typeof action.text !== 'string' || !action.text.trim() ||
        Buffer.byteLength(action.text.trim()) > 65536) return false
    const result = await this.callRunning<{ queued: boolean }>('chat.steer', { streamId: taskId, text: action.text.trim() })
    return result.queued === true
  }

  async stopSession (sessionId: string): Promise<boolean> {
    this.pointerSessions.get(sessionId)?.abort()
    this.sessionHostContexts.get(sessionId)?.terminal.abort()
    this.cancelManagedPermissions(sessionId)
    const streamId = this.sessionToStream.get(sessionId)
    if (!streamId) {
      if (!this.startingSessions.has(sessionId)) return false
      this.stopRequested.add(sessionId)
      return true
    }
    // Keep the session mapping until the Rust run publishes its terminal
    // frame.  Removing it immediately races the cancellation path and makes
    // the renderer wait forever for the corresponding `done` event.
    for (const memberStreamId of this.nativeGroupMemberStreams.get(sessionId) || []) {
      this.nativeGroupMemberTools.get(memberStreamId)?.controller.abort(new Error(USER_ABORT_MESSAGE))
    }
    if (this.startingSessions.has(sessionId) || this.sessionHostContexts.get(sessionId)?.authSync) this.stopRequested.add(sessionId)
    await this.callRunning('chat.abort', { streamId })
    return true
  }

  private sessionMode (sessionId: string, mode?: AIExecutionAuthMode): AIExecutionAuthMode {
    if (mode === 'full' && this.localChats.has(sessionId)) return 'full'
    return normalizeAuthMode(mode, this.nativeGroups.has(sessionId))
  }

  private acceptFullAccess (sessionId: string): void {
    const context = this.sessionHostContexts.get(sessionId)
    if (!this.localExecutionV2 || !this.localChats.has(sessionId) || !context || context.signal?.aborted ||
        this.sessionAuthModes.get(sessionId) !== 'full' || this.stopRequested.has(sessionId)) return
    context.fullActive = true
    context.localTeam?.setAuthMode?.('full')
  }

  fullTerminalAccess (sessionId: string, conversationId: string): AbortSignal | undefined {
    const context = this.sessionHostContexts.get(sessionId)
    if (!context?.fullActive || context.conversationId !== conversationId || context.signal?.aborted ||
        this.stopRequested.has(sessionId)) return
    return context.terminal.signal
  }

  async setSessionAuthMode (sessionId: string, authMode: AIExecutionAuthMode): Promise<void> {
    const next = this.sessionMode(sessionId, authMode)
    const previous = this.sessionAuthModes.get(sessionId)
    this.sessionAuthModes.set(sessionId, next)
    const context = this.sessionHostContexts.get(sessionId)
    if (context && previous !== next && (previous === 'full' || next === 'full')) {
      context.fullActive = false
      context.terminal.abort()
      context.terminal = new AbortController()
    }
    if (next !== 'full') context?.localTeam?.setAuthMode?.(next)
    const streamId = this.sessionToStream.get(sessionId)
    if (!streamId) return
    if (next === 'full' && (!context?.authSync || !this.localExecutionV2)) {
      await this.stopSession(sessionId).catch(() => {})
      throw new Error('Full access requires an updated desktop service.')
    }
    if (!context?.authSync) return
    // Serialize changes per run, skipping superseded modes before dispatch.
    // A late write must never target a new run or restart a stopped process.
    context.authSync = context.authSync.catch(() => {}).then(async () => {
      if (!context.authSync || this.sessionHostContexts.get(sessionId) !== context || context.signal?.aborted ||
          this.stopRequested.has(sessionId) || this.sessionAuthModes.get(sessionId) !== next) return
      try {
        const result = await this.callRunning<{ updated: boolean }>('chat.setAuthMode', { streamId, authMode: next })
        if (result?.updated !== true) throw new Error('The desktop service did not apply the permission change.')
        if (next === 'full' && this.sessionHostContexts.get(sessionId) === context) this.acceptFullAccess(sessionId)
      } catch (error) {
        // Legacy harnesses still ask the host to decide every permission.
        if ((error as RustHarnessRpcError)?.code === -32601 && !this.localExecutionV2 && previous !== 'full' && next !== 'full') {
          context.authSync = undefined
          return
        }
        if (this.sessionHostContexts.get(sessionId) !== context || this.stopRequested.has(sessionId)) return
        // The run might otherwise continue with a more permissive policy.
        await this.stopSession(sessionId).catch(() => {})
        throw error
      }
    })
    await context.authSync
  }

  /**
   * Propagates a mid-run folder workspace binding to the active Rust run so
   * `run_shell_command` and folder-workspace tools take effect immediately
   * without waiting for the next user turn.
   */
  async setRunWorkspaceRoot (
    target: { sessionId?: string; streamId?: string; conversationId?: string },
    workspaceRoot: string
  ): Promise<boolean> {
    const normalizedRoot = workspaceRoot.trim()
    if (!normalizedRoot) return false
    const streamId = target.streamId?.trim()
      || (target.sessionId ? this.sessionToStream.get(target.sessionId) : undefined)
    const conversationId = target.conversationId?.trim()
      || (target.sessionId ? this.sessionToConversation.get(target.sessionId) : undefined)
    if (!streamId && !conversationId) return false
    const result = await this.callRunning<{ ok?: boolean; updated?: number }>('chat.setWorkspaceRoot', {
      ...(streamId ? { streamId } : {}),
      ...(conversationId ? { conversationId } : {}),
      workspaceRoot: normalizedRoot
    })
    if (!result || (result.updated ?? 0) < 1) return false
    const sessionId = streamId ? this.streamToSession.get(streamId) : target.sessionId
    const context = sessionId && this.sessionHostContexts.get(sessionId)
    if (context && context.workspaceRoot !== normalizedRoot) {
      context.terminal.abort()
      context.terminal = new AbortController()
      context.workspaceRoot = normalizedRoot
    }
    return true
  }

  isSessionAutoApproved (sessionId: string): boolean {
    const mode = this.sessionAuthModes.get(sessionId)
    if (mode === 'full') return !!this.sessionHostContexts.get(sessionId)?.fullActive && !this.stopRequested.has(sessionId)
    return automaticallyApproves(mode)
  }

  hasSession (sessionId: string): boolean {
    return this.sessionToStream.has(sessionId) || this.startingSessions.has(sessionId)
  }

  /**
   * Wait until a mapped Rust stream emits `done`/`error` or the process exits.
   * Native rooms can chain multiple local CLI workers, so the old five-minute
   * ceiling abandoned healthy runs while Rust was still executing. Keep only
   * a very high safety ceiling here; abort and harness exit settle immediately.
   */
  async waitForSessionEnd (sessionId: string, timeoutMs = 8 * 60 * 60_000): Promise<void> {
    if (!this.sessionToStream.has(sessionId)) return
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const clearWait = () => {
        if (timer) clearTimeout(timer)
        const waiters = this.terminalWaiters.get(sessionId)
        waiters?.delete(finish)
        if (waiters && waiters.size === 0) this.terminalWaiters.delete(sessionId)
      }
      const finish = () => {
        if (settled) return
        settled = true
        clearWait()
        resolve()
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          clearWait()
          reject(new Error(
            `Rust native room did not finish within ${Math.round(timeoutMs / 60_000)} minutes.`
          ))
        }, timeoutMs)
      }
      const waiters = this.terminalWaiters.get(sessionId) || new Set<() => void>()
      waiters.add(finish)
      this.terminalWaiters.set(sessionId, waiters)
    })
  }

  async respondHost (requestId: string, result: JsonRpcResult): Promise<void> {
    // Host handlers can finish after their originating stream or process has
    // already exited. Never let that late reply start a fresh harness and
    // deliver an obsolete request id to the replacement process.
    await this.callRunning('host.respond', { requestId, result })
  }

  /** Refresh provider definitions after Electron settings change or before a chat. */
  async syncProviders (): Promise<void> {
    await this.start()
    await this.syncSettings()
  }

  // Keep a single copy in the harness store, including across process restarts.
  // Older binaries accept arbitrary settings keys but cannot report any fields.
  async getPrivacyRedaction (): Promise<PrivacyRedaction> {
    const result = await this.call<{ value?: unknown; fields?: unknown }>('settings.get', { key: REDACTION_KEY })
    if (typeof result?.value !== 'boolean' || !Array.isArray(result.fields) || !result.fields.length ||
        !result.fields.every(field => typeof field === 'string' && field.trim())) {
      throw new Error('The Rust harness did not report its redaction rules.')
    }
    return { enabled: result.value, fields: result.fields }
  }

  async savePrivacyRedaction (enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean redaction setting.')
    const result = await this.call<{ ok?: boolean }>('settings.set', { key: REDACTION_KEY, value: enabled })
    if (result?.ok !== true) throw new Error('The Rust harness did not confirm the redaction setting.')
  }

  async listPrivacyRedactions (): Promise<RecentRedaction[]> {
    const result = await this.call<{ items?: RecentRedaction[] }>('privacy.redactions.list', {})
    if (!Array.isArray(result?.items)) throw new Error('Invalid redaction history.')
    // Never forward an extra property (in particular, a raw value) to the list.
    return result.items.map(({ id, field, preview, replacement, source, updatedAt, count }) =>
      ({ id, field, preview, replacement, source, updatedAt, count }))
  }

  async revealPrivacyRedaction (id: string): Promise<string> {
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('Expected a redaction ID.')
    const result = await this.call<{ value?: string }>('privacy.redactions.reveal', { id })
    if (typeof result?.value !== 'string') throw new Error('Original value unavailable.')
    return result.value
  }

  async clearPrivacyRedactions (): Promise<void> {
    const result = await this.call<{ ok?: boolean }>('privacy.redactions.clear', {})
    if (result?.ok !== true) throw new Error('Unable to clear redaction history.')
  }

  /** Apply Electron's durable MCP catalog without creating a TS MCP client. */
  async syncMcpServers (): Promise<void> {
    await this.start()
    await this.syncMcpSettings()
  }

  /** Rust-owned replacement for Electron MCPService.getState in Rust mode. */
  async getMcpState (): Promise<MCPStateSnapshot> {
    await this.start()
    await this.syncMcpSettings()
    return await this.request('mcp.status', {}) as unknown as MCPStateSnapshot
  }

  async lookupMcpSkill (serverId: string, uri: string): Promise<MCPServerSnapshot> {
    await this.syncMcpServers()
    return await this.request('mcp.lookupSkill', { serverId, uri }) as unknown as MCPServerSnapshot
  }

  async readMcpSkillFile (id: string, relativePath: string): Promise<string> {
    await this.syncMcpServers()
    const result = await this.request<{ text?: string }>('mcp.readSkillFile', { id, relativePath })
    if (typeof result?.text !== 'string') throw new Error('Invalid MCP skill file')
    return result.text
  }

  /** Rediscover one Rust MCP server, or every enabled server when omitted. */
  async refreshMcpServer (serverId?: string): Promise<MCPStateSnapshot | MCPServerSnapshot> {
    await this.start()
    await this.syncMcpSettings()
    const params = serverId?.trim() ? { serverId: serverId.trim() } : {}
    return await this.request('mcp.refresh', params) as unknown as MCPStateSnapshot | MCPServerSnapshot
  }

  /** Drop one Rust MCP connection while preserving its discovery metadata. */
  async disconnectMcpServer (serverId: string): Promise<MCPServerSnapshot> {
    await this.start()
    await this.syncMcpSettings()
    return await this.request('mcp.disconnect', { serverId }) as unknown as MCPServerSnapshot
  }

  async configureMemoryEmbedding (config?: MemoryEmbeddingRuntimeConfig, retryFailed = false): Promise<void> {
    await this.call('memory.configureEmbedding', { config: config || null, retryFailed })
    this.memoryEmbeddingSyncFingerprint = JSON.stringify(config || null)
  }

  private async syncMemoryEmbeddingSettings (): Promise<void> {
    if (!this.options.getMemoryEmbedding) return
    const config = this.options.getMemoryEmbedding()
    const fingerprint = JSON.stringify(config || null)
    if (fingerprint === this.memoryEmbeddingSyncFingerprint) return
    await this.request('memory.configureEmbedding', { config: config || null })
    this.memoryEmbeddingSyncFingerprint = fingerprint
  }

  async getMemoryIndexStatus (): Promise<MemoryIndexStatus> {
    await this.start()
    await this.syncMemoryEmbeddingSettings()
    return await this.request('memory.indexStatus', {}) as unknown as MemoryIndexStatus
  }

  async organizeMemoryTraces (request: TraceRequest): Promise<TraceReport> {
    return this.call<TraceReport>('memory.organizeTraces', { ...request })
  }

  async getMemoryLibrary (limit: number): Promise<MemoryLibrary> {
    const value = await this.call<MemoryLibrary>('memory.list', { limit, withInsights: true })
    return {
      entries: Array.isArray(value.entries) ? value.entries : [],
      insights: Array.isArray(value.insights) ? value.insights : [],
      insightsPartial: value.insightsPartial === true
    }
  }

  async memoryPreferences (patch: MemoryPreferencesUpdate = {}): Promise<MemoryPreferences> {
    return this.call<MemoryPreferences>('memory.preferences', { ...patch })
  }

  async conversationMemory (conversationId: string, mode?: ConversationMemoryMode): Promise<ConversationMemoryMode> {
    const result = await this.call<{ mode: ConversationMemoryMode }>('memory.conversation', { conversationId, mode })
    return result.mode
  }

  async conversationMemoryReview (conversationId: string): Promise<ConversationMemoryReview> {
    const result = await this.call<{ review: ConversationMemoryReview }>('memory.conversation', { conversationId, withReview: true })
    return result.review
  }

  async listMemory (options: { query?: string; scopes?: MemorySearchScope[]; memoryTypes?: MemoryType[]; limit?: number; forCompaction?: boolean } = {}): Promise<MemoryEntry[]> {
    const result = await this.call<{ entries?: unknown[]; forCompaction?: boolean }>('memory.list', {
      query: options.query,
      scopes: options.scopes,
      memoryTypes: options.memoryTypes,
      limit: options.limit,
      ...(options.forCompaction ? { forCompaction: true } : {})
    })
    // Older engines ignore unknown options and would return the entire library.
    if (options.forCompaction && (result?.forCompaction !== true || !Array.isArray(result.entries))) {
      throw new Error('The memory engine did not confirm compaction filtering. Please update the app.')
    }
    return Array.isArray(result?.entries) ? result.entries as MemoryEntry[] : []
  }

  async saveMemory (entry: Partial<MemoryEntry>): Promise<MemoryEntry> {
    const result = await this.call<{ entry?: unknown }>('memory.save', { entry })
    if (!result?.entry || typeof result.entry !== 'object' || Array.isArray(result.entry)) {
      throw new Error('Rust harness did not return a saved memory entry.')
    }
    return result.entry as MemoryEntry
  }

  async pinMemory (id: string, pinned: boolean): Promise<boolean> {
    const result = await this.call<{ updated?: unknown }>('memory.pin', { id, pinned })
    return result?.updated === true
  }

  async deleteWorkspaceMemory (id: string): Promise<boolean> {
    const result = await this.call<{ deleted?: unknown }>('memory.delete', { id })
    return result?.deleted === true
  }

  async compactWorkspaceMemory (plan: Record<string, unknown>): Promise<JsonRpcResult> {
    return await this.call('memory.compact', { plan })
  }

  async getWorkspaceMemoryCompactionStatus (): Promise<JsonRpcResult> {
    return await this.call('memory.compactStatus', {})
  }

  async ingestMemory (input: {
    scopes: MemorySearchScope[]
    agent?: unknown
    userMessages: string[]
    finalAssistantText?: string
    toolNames?: string[]
    targetProjectId?: string | null
    sourceConversationId?: string
    sourceSessionId?: string
  }): Promise<MemoryEntry[]> {
    const result = await this.call<{ entries?: unknown[] }>('memory.ingest', input as unknown as Record<string, unknown>)
    return Array.isArray(result?.entries) ? result.entries as MemoryEntry[] : []
  }

  private syncSettings (): Promise<void> {
    if (this.settingsSync) {
      // A save can arrive after the in-flight sync read its provider list.
      // All waiters share the recheck and unchanged fingerprints skip RPCs.
      this.recheckProviders = true
      return this.settingsSync
    }
    const child = this.child
    this.recheckProviders = false
    this.settingsSync = (async () => {
      try {
        await this.syncProviderSettings()
        await this.syncAgentSettings()
        await this.syncAgentGroupSettings()
        await this.syncMcpSettings()
        await this.syncMemoryEmbeddingSettings()
        while (this.recheckProviders && this.child === child) {
          this.recheckProviders = false
          await this.syncProviderSettings()
        }
      } finally {
        if (this.child === child) this.settingsSync = null
      }
    })()
    return this.settingsSync
  }

  /**
   * Provider-visible history persisted in the harness SQLite store. This is
   * the complete run history (including rows the renderer JSON intentionally
   * omits, like provider tool-result carriers).
   */
  async listConversationMessages (conversationId: string, limit = 10_000): Promise<RustConversationMessageRow[]> {
    const result = await this.call<{ messages?: RustConversationMessageRow[] }>('conversation.messages', { id: conversationId, limit })
    return Array.isArray(result?.messages) ? result.messages as RustConversationMessageRow[] : []
  }

  /** Mirror one Electron catalog conversation (real title, timestamp and
   * images) into Rust for authorized cross-conversation lookups. */
  async syncCatalogConversation (input: {
    id: string
    title: string
    updatedAt?: string
    messages: RustSyncMessage[]
  }): Promise<void> {
    await this.call('conversation.sync', {
      id: input.id,
      title: input.title,
      authoritative: true,
      listed: true,
      catalogMirror: true,
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
      messages: normalizeSyncMessages(input.messages)
    })
  }

  /** Remove catalog listing from conversations deleted/renamed away on Electron. */
  async pruneConversationCatalog (ids: string[]): Promise<{ listed?: number; unlisted?: number }> {
    return await this.call('conversation.pruneCatalog', { ids }) as { listed?: number; unlisted?: number }
  }

  private async syncConversationHistory (conversationId: string, messages: RustSyncMessage[]): Promise<void> {
    await this.call('conversation.sync', {
      id: conversationId,
      authoritative: true,
      messages: normalizeSyncMessages(messages)
    })
  }

  /**
   * Stops the harness, until something starts it again. The process is let
   * go of before it is killed, and that order is what keeps its going away
   * from being taken for a harness that went away on its own: see
   * `onUnexpectedExit`.
   */
  dispose (): void {
    this.disposed = true
    this.releaseSubagents()
    this.cancelManagedPermissions()
    this.reader?.close()
    this.reader = null
    const child = this.child
    this.child = null
    if (child && !child.killed) child.kill()
    const error = new Error('Rust harness stopped')
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      request.reject(error)
      this.pending.delete(id)
    }
    this.handlers.clear()
    this.localExecutionV2 = false
    this.localChats.clear()
    this.sessionAuthModes.clear()
    this.sessionToConversation.clear()
    for (const pointer of this.pointerSessions.values()) pointer.abort()
    this.pointerSessions.clear()
    for (const context of this.sessionHostContexts.values()) context.terminal.abort()
    this.sessionHostContexts.clear()
    this.streamToSession.clear()
    this.sessionToStream.clear()
    this.startingSessions.clear()
    this.stopRequested.clear()
    this.backlog.clear()
    this.sessionCustomTools.clear()
    this.nativeGroups.clear()
    this.nativeGroupToolFactories.clear()
    for (const { controller } of this.nativeGroupMemberTools.values()) controller.abort(error)
    this.nativeGroupMemberTools.clear()
    this.nativeGroupMemberStreams.clear()
    for (const waiters of this.terminalWaiters.values()) {
      for (const finish of waiters) finish()
    }
    this.terminalWaiters.clear()
    this.providerSyncFingerprint = null
    this.mcpSyncFingerprint = null
    this.memoryEmbeddingSyncFingerprint = null
    this.settingsSync = null
  }

  private async spawnAndInitialize (): Promise<void> {
    this.disposed = false
    const binary = resolveHarnessBinary()
    if (!binary) {
      throw new Error('Rust harness binary not found. Build worldbase-app-server or set WORLDBASE_RUST_HARNESS.')
    }
    if (process.versions.electron) verifySandboxLauncher(binary)
    const child = spawn(binary, [
      '--workspace', this.options.workspace,
      '--data-dir', this.options.dataDir
    ], {
      cwd: this.options.workspace,
      env: {
        ...process.env,
        WORLDBASE_HOME: this.options.dataDir,
        WORLDBASE_SCHEDULER_APPROVALS: this.options.onHostRequest ? '1' : undefined,
        // Rust owns project child processes in Rust mode. Give it the same
        // Electron-bundled Node/pnpm runtime that the TS RuntimeManager uses,
        // so packaged builds do not depend on a host-installed toolchain.
        WORLDBASE_RUNTIME_NODE: process.execPath,
        WORLDBASE_RUNTIME_NODE_IS_ELECTRON: '1',
        WORLDBASE_RUNTIME_PNPM: resolveBundledPnpmCli() || undefined
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child
    child.stderr.on('data', chunk => {
      const text = String(chunk).trim()
      if (text) console.warn(`[rust-harness] ${text}`)
    })
    child.on('error', error => {
      if (this.child === child) this.handleExit(error, child)
    })
    child.on('close', (code, signal) => {
      // A previous handshake can finish closing after a new client has been
      // spawned. Only the currently owned child may tear down client state.
      if (this.child === child && !this.disposed) {
        this.handleExit(new Error(`Rust harness exited (${code ?? signal ?? 'unknown'})`), child)
      }
    })
    this.reader = readline.createInterface({ input: child.stdout })
    this.reader.on('line', line => this.handleLine(line))

    try {
      const initialize = await this.request<{
        localExecutionV2?: boolean
        availableTools?: RustToolDescriptor[]
        available_tools?: RustToolDescriptor[]
      }>('initialize', {
        protocolVersion: '1.0',
        capabilities: {
          platform: 'electron',
          features: [
            'subprocess', 'port_binding', 'webhook_receiver', 'webview_automation', 'interactive',
            'local_execution_v2', 'computer_screen_capture', 'computer_input_injection',
            ...(this.options.onComputerPointer ? ['computer_pointer'] : [])
          ],
          excludes: []
        }
      })
      this.localExecutionV2 = initialize.localExecutionV2 === true
      this.availableTools = (initialize.availableTools || initialize.available_tools || [])
        .filter((tool): tool is RustToolDescriptor => Boolean(tool && typeof tool.name === 'string'))
      await this.syncSettings()
      // Counted before the host is told: what it does on being told (start the
      // LAN listeners again, for one) reads this to tell the new process from
      // the one whose listeners went down with it.
      this.generation += 1
      this.readyProcess = { child, generation: this.generation }
      this.notifyReady()
    } catch (error) {
      // A timeout during handshake/settings sync leaves a child alive unless
      // we terminate it explicitly.  Otherwise the next request can race the
      // half-initialized process and leak one Rust server per failed attempt.
      if (this.child === child) {
        this.disposed = true
        if (!child.killed) child.kill()
        this.handleExit(error instanceof Error ? error : new Error(String(error)), child)
      }
      throw error
    }
  }

  private notifyReady (): void {
    const onReady = this.options.onReady
    if (!onReady) return
    let outcome: unknown
    try {
      outcome = onReady()
    } catch (error) {
      // The harness is up; what the host does about it must not fail its start.
      console.error('[rust-harness] Ready callback failed:', error)
      return
    }
    // The option is typed to return nothing, but a rejected promise nobody
    // looks at would take the whole process down.
    Promise.resolve(outcome).catch(error => console.error('[rust-harness] Ready callback failed:', error))
  }

  /**
   * Tells the host of a harness process that went away on its own. Only a
   * process that had become ready counts, and it is the process the exit is
   * of that is asked (`child`, named by whoever saw the process go) and not
   * `this.child`: the `close` of a process that was replaced since arrives
   * late, behind its successor, and must not be taken for the successor going
   * away. Without `child` no process is named, and nothing is told.
   */
  private notifyUnexpectedExit (error: Error, child?: ChildProcessWithoutNullStreams): void {
    const onUnexpectedExit = this.options.onUnexpectedExit
    const ready = this.readyProcess
    if (!onUnexpectedExit || !child || !ready || ready.child !== child) return
    let outcome: unknown
    try {
      outcome = onUnexpectedExit(error, ready.generation)
    } catch (callbackError) {
      // The harness is gone either way; what the host does about it must not fail the exit.
      console.error('[rust-harness] Unexpected exit callback failed:', callbackError)
      return
    }
    // The option is typed to return nothing, but a rejected promise nobody
    // looks at would take the whole process down.
    Promise.resolve(outcome).catch(callbackError => console.error('[rust-harness] Unexpected exit callback failed:', callbackError))
  }

  /**
   * Probe-based wire-protocol auto-detection. The Rust harness sends the
   * minimal message "hi" through Responses → Chat Completions → Anthropic and
   * reports the first protocol that answers with a matching response shape.
   */
  async detectProviderProtocol (input: { baseUrl: string; apiKey: string; model: string }): Promise<{
    protocol: ConcreteApiProtocol | null
    probes: Array<{ protocol: string; ok: boolean; error?: string }>
  }> {
    const result = await this.request<{
      protocol?: unknown
      probes?: Array<{ protocol?: unknown; ok?: unknown; error?: unknown }>
    }>('provider.detectProtocol', {
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      model: input.model
    })
    const rawProtocol = typeof result.protocol === 'string' ? result.protocol : ''
    const protocol = rawProtocol === 'openai-chat' || rawProtocol === 'openai-responses' || rawProtocol === 'anthropic'
      || /^plugin:[a-z][a-z0-9-]{1,40}$/.test(rawProtocol)
      ? rawProtocol as ConcreteApiProtocol
      : null
    return {
      protocol,
      probes: (result.probes || []).map(probe => ({
        protocol: typeof probe.protocol === 'string' ? probe.protocol : '',
        ok: probe.ok === true,
        error: typeof probe.error === 'string' ? probe.error : undefined
      }))
    }
  }

  async fetchProviderCatalog (input: { baseUrl: string; apiKey: string; apiProtocol?: ProviderApiProtocol; catalogAccessKeyId?: string; catalogSecretAccessKey?: string; catalogEdition?: 'personal' | 'enterprise' }): Promise<{
    models: string[]
    catalog: unknown
  }> {
    const result = await this.call<Record<string, unknown>>('provider.fetchModels', {
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      apiProtocol: input.apiProtocol || '',
      catalogAccessKeyId: input.catalogAccessKeyId,
      catalogSecretAccessKey: input.catalogSecretAccessKey,
      catalogEdition: input.catalogEdition || 'personal'
    })
    return {
      models: Array.isArray(result.models) ? result.models.filter((model): model is string => typeof model === 'string') : [],
      catalog: result.catalog ?? {
        data: Array.isArray(result.models)
          ? result.models.filter((model): model is string => typeof model === 'string').map(id => ({ id }))
          : []
      }
    }
  }

  // --- Embedded Lua plugins (`plugin.*` RPCs) ---

  async listPlugins (): Promise<{ plugins: PluginSummary[] }> {
    const result = await this.call<{ plugins?: PluginSummary[] }>('plugin.list', {})
    return { plugins: Array.isArray(result?.plugins) ? result.plugins : [] }
  }

  async getPlugin (id: string): Promise<{ plugin: PluginDetail }> {
    return await this.call<{ plugin: PluginDetail }>('plugin.get', { id }) as { plugin: PluginDetail }
  }

  async savePlugin (input: PluginSaveInput): Promise<{ plugin: PluginSummary }> {
    return await this.call<{ plugin: PluginSummary }>('plugin.save', {
      manifest: input.manifest,
      files: input.files,
      ...(input.source ? { source: input.source } : {})
    }) as { plugin: PluginSummary }
  }

  async validatePlugin (input: { manifest: Record<string, unknown>; files: Record<string, string> }): Promise<PluginValidation> {
    return await this.call<{ ok?: boolean; errors?: string[] }>('plugin.validate', {
      manifest: input.manifest,
      files: input.files
    }).then(result => ({ ok: result?.ok === true, errors: Array.isArray(result?.errors) ? result.errors : [] }))
  }

  async deletePlugin (id: string): Promise<{ ok: boolean }> {
    const result = await this.call<{ ok?: boolean }>('plugin.delete', { id })
    return { ok: result?.ok !== false }
  }

  async setPluginEnabled (id: string, enabled: boolean): Promise<{ plugin: PluginSummary }> {
    return await this.call<{ plugin: PluginSummary }>('plugin.setEnabled', { id, enabled }) as { plugin: PluginSummary }
  }

  async setPluginConfig (id: string, config: Record<string, unknown>): Promise<{ plugin: PluginSummary }> {
    return await this.call<{ plugin: PluginSummary }>('plugin.setConfig', { id, config }) as { plugin: PluginSummary }
  }

  async testPlugin (input: PluginTestInput): Promise<PluginTestResult> {
    const result = await this.call<PluginTestResult>('plugin.test', {
      id: input.id,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.model ? { model: input.model } : {})
    })
    return {
      ok: result?.ok === true,
      checks: Array.isArray(result?.checks) ? result.checks : [],
      errors: Array.isArray(result?.errors) ? result.errors : [],
      ...(result?.reply !== undefined ? { reply: result.reply } : {}),
      ...(result?.usage !== undefined ? { usage: result.usage } : {})
    }
  }

  async getPluginLogs (id: string): Promise<{ entries: PluginLogEntry[] }> {
    const result = await this.call<{ entries?: PluginLogEntry[] }>('plugin.logs', { id })
    return { entries: Array.isArray(result?.entries) ? result.entries : [] }
  }

  private async syncProviderSettings (): Promise<void> {
    const getProviders = this.options.getProviders
    if (!getProviders) return

    const config = getProviders()
    const languageProviderId = config.providers.find(provider => provider.id === config.activeProviderId && languageModels(provider).length)?.id
      ?? config.providers.find(provider => config.enabledProviderIds.includes(provider.id) && languageModels(provider).length)?.id
      ?? config.providers.find(provider => languageModels(provider).length)?.id
    const fingerprint = JSON.stringify({ config, pricing: this.modelPricing, languageProviderId })
    if (fingerprint === this.providerSyncFingerprint) return
    const configuredIds = new Set((config.providers || []).map(provider => provider.id))
    const existing = await this.request<{
      providers?: { providers?: Array<{ id?: string }> }
    }>('provider.list')
    const existingProviders = existing.providers?.providers || []
    for (const provider of existingProviders) {
      if (provider.id && !configuredIds.has(provider.id)) {
        await this.request('provider.delete', { id: provider.id })
      }
    }
    // Rust's provider registry is persisted in the shared harness database.
    // Keep its shape deliberately explicit so new Electron-only fields do not
    // make provider.save fail deserialization.
    const imageProviderIds = new Set(enabledGenerationProviders(config).map(provider => provider.id))
    for (const provider of config.providers || []) {
      const apiProtocol = provider.apiProtocol || provider.detectedApiProtocol || 'openai-chat'
      // Match image:generate, including legacy model names and explicit opt-outs.
      const enabled = imageProviderIds.has(provider.id)
      const models = (provider.models || []).map(model => {
        const facts = provider.modelCalibrations?.[model]
        const contextWindow = facts?.contextWindow ?? provider.modelContextWindows?.[model] ?? 0
        const pricing = Object.hasOwn(this.modelPricing, model)
          ? this.modelPricing[model]
          : facts?.pricing ?? resolveModelPricing(model, this.modelPricing)
        return {
          id: model,
          contextWindowK: facts?.contextWindow
            ? Math.max(1, Math.floor(facts.contextWindow / 1000))
            : Math.ceil((provider.modelContextWindows?.[model] || 0) / 1000),
          ...(Number.isInteger(contextWindow) && contextWindow > 0 && contextWindow <= 0xffff_ffff
            ? { contextWindowTokens: contextWindow } : {}),
          ...(isCatalogTokenCount(facts?.maxOutputTokens) ? { maxOutputTokens: facts.maxOutputTokens } : {}),
          inputPrice: pricing?.inputPerMillion ?? 0,
          outputPrice: pricing?.outputPerMillion ?? 0,
          cacheReadPrice: pricing?.cacheReadPerMillion ?? 0,
          imageGeneration: enabled && supportsGeneration(provider, model, 'imageGeneration'),
          imageEditing: enabled && supportsGeneration(provider, model, 'imageEditing'),
          ...(provider.modelCapabilities?.[model]?.persistentReasoning === true && supportsPersistentReasoning(model, apiProtocol)
            ? { persistentReasoning: true }
            : {})
        }
      })
      await this.request('provider.save', {
        provider: {
          id: provider.id,
          name: provider.name,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          // Always send the concrete wire protocol: auto entries carry their
          // last probe result so the harness never guesses at runtime.
          apiProtocol,
          models,
          activeModel: provider.activeModel,
          temperature: normalizeTemperature(provider.temperature),
          enableThinking: provider.enableThinking === true,
          imageGeneration: models.some(model => model.id === provider.activeModel && model.imageGeneration)
        }
      })
    }

    if (languageProviderId) {
      await this.request('provider.setActive', { id: languageProviderId })
    }
    this.providerSyncFingerprint = fingerprint
  }

  /**
   * The Rust store is the single write authority for agents (tools and UI
   * both save there). Electron only mirrors the catalog for synchronous
   * readers (group deliberation, IM replies), so sync is a pull.
   */
  private async syncAgentSettings (): Promise<void> {
    const mirror = this.options.onAgentsHandoff
    if (!mirror) return
    const existing = await this.request<{ agents?: AgentDefinition[] }>('agent.list')
    mirror(existing.agents || [])
  }

  private async syncAgentGroupSettings (): Promise<void> {
    const mirror = this.options.onAgentGroupsHandoff
    if (!mirror) return
    const existing = await this.request<{ groups?: AgentGroupDefinition[] }>('agentGroup.list', {})
    mirror(existing.groups || [])
  }
  private async syncMcpSettings (): Promise<void> {
    const getMcpServers = this.options.getMcpServers
    if (!getMcpServers) return

    const servers = getMcpServers()
    const fingerprint = JSON.stringify(servers)
    if (fingerprint === this.mcpSyncFingerprint) return

    await this.request('mcp.reload', {
      servers: servers.map(server => ({
        // Use Electron's durable ID in Rust tool calls and permission checks.
        name: server.id,
        displayName: server.name,
        enabled: server.enabled !== false,
        transport: server.transport,
        target: server.transport === 'stdio' ? server.command : server.url,
        args: server.args,
        cwd: server.cwd || null,
        env: server.env,
        headers: server.headers,
        timeoutMs: server.timeoutMs
      }))
    })
    this.mcpSyncFingerprint = fingerprint
  }

  private handleLine (line: string): void {
    let message: RustResponse & { method?: string; params?: RustEventFrame }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      console.warn('[rust-harness] Ignoring invalid JSON from app-server')
      return
    }
    if (message.method === 'event' && message.params) {
      const frame = message.params
      if (frame.kind === 'usage') this.recordLiveUsage(frame)
      this.handleEvent(frame, line)
      return
    }
    if (message.id === undefined || message.id === null) {
      if (message.error && this.pending.size > 0) {
        const code = typeof message.error.code === 'number' ? ` (${message.error.code})` : ''
        const error = rpcError(
          `Rust harness rejected an uncorrelated JSON-RPC request${code}: ${message.error.message || 'unknown protocol error'}`,
          message.error
        )
        // The server cannot identify which NDJSON line failed to parse. Fail
        // every in-flight request immediately; otherwise chat.send can hang
        // for five minutes and the remaining responses are ambiguous anyway.
        for (const [pendingId, request] of this.pending) {
          clearTimeout(request.timer)
          request.reject(error)
          this.pending.delete(pendingId)
        }
      }
      return
    }
    const id = String(message.id)
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    clearTimeout(request.timer)
    if (message.error) {
      request.reject(rpcError(message.error.message || 'Rust harness request failed', message.error))
    } else {
      request.resolve(message.result ?? null)
    }
  }

  private recordLiveUsage (frame: RustEventFrame): void {
    const providerId = normalizeOptionalString(frame.providerId) || 'unknown'
    try {
      this.options.onUsage?.({
        providerId,
        providerName: normalizeOptionalString(frame.providerName) || providerId,
        model: normalizeOptionalString(frame.model) || 'unknown',
        timestampMs: Date.parse(frame.ts),
        usage: {
          prompt_tokens: frame.inputTokens,
          completion_tokens: frame.outputTokens,
          prompt_tokens_details: { cached_tokens: frame.cacheReadTokens },
          cache_creation_input_tokens: frame.cacheCreationTokens,
          input_includes_cache_read: frame.inputIncludesCacheRead
        }
      })
    } catch (error) {
      console.error('[rust-harness] Usage tracking failed:', error)
    }
  }

  private ensureSubagent (sessionId: string, taskId: string) {
    const existing = this.subagents.get(taskId)
    if (existing) return existing
    const controller = new AbortController()
    const parent = this.sessionHostContexts.get(sessionId)?.signal
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
    const child = { sessionId, controller, signal }
    this.subagents.set(taskId, child)
    return child
  }

  private releaseSubagents (sessionId?: string, taskId?: string): void {
    for (const [id, child] of this.subagents) {
      if ((sessionId && child.sessionId !== sessionId) || (taskId && id !== taskId && !id.startsWith(taskId + ':subagent:'))) continue
      child.controller.abort(new Error(USER_ABORT_MESSAGE))
      this.subagents.delete(id)
    }
    if (!sessionId) this.subagentFactories.clear()
    else if (!taskId) this.subagentFactories.delete(sessionId)
  }

  /** An orphan must not run tools against another session or leave Rust waiting. */
  private discardUnmatched (frame: RustEventFrame): void {
    if (!frame.requestId) return
    const requestId = String(frame.requestId)
    if (frame.kind === 'host_request') {
      void this.respondHost(requestId, { error: 'No active Electron session for Rust host request' })
        .catch(error => console.warn('[rust-harness] Could not reject unclaimed host request:', error))
    } else if (frame.kind === 'permission_request') {
      void this.callRunning('chat.respond', { requestId, allow: false })
        .catch(error => console.warn('[rust-harness] Could not close unclaimed permission request:', error))
    }
  }

  private handleEvent (frame: RustEventFrame, line?: string): void {
    if (frame.kind === 'host_event') {
      this.handleHostEvent(frame)
      return
    }
    const root = subagentRoot(frame.streamId)
    if (root) {
      // Core publishes structured progress on the parent. Never enqueue a
      // child's private deltas or let its terminal frame end the root chat.
      // Older engines may still send a child approval. Decline it locally,
      // even while the root stream is starting, without opening a user card.
      if (frame.kind === 'permission_request') return this.discardUnmatched(frame)
      if (frame.kind !== 'host_request') return
      const owner = this.streamToSession.get(root)
      if (!owner) return this.backlog.push(root, frame, line)
      this.ensureSubagent(owner, frame.streamId)
      void this.handleHostRequest(frame, owner)
      return
    }
    const directSessionId = this.streamToSession.get(frame.streamId)
    const nativeGroupSession = directSessionId ? null : this.nativeGroupSessionForMemberStream(frame.streamId)
    const sessionId = directSessionId || nativeGroupSession
    if (!sessionId) {
      // Direct document, LAN and scheduler requests have no chat consumer.
      // Only tools and UI requests that raced chat.send need its session context.
      if (frame.kind === 'host_request' && frame.requestKind !== 'tool.execute' &&
        !(this.backlog.active && typeof frame.requestKind === 'string' && SESSION_HOST_REQUESTS.has(frame.requestKind))) {
        void this.handleHostRequest(frame, frame.streamId)
        return
      }
      return this.backlog.push(frame.streamId, frame, line)
    }
    const groupId = this.nativeGroups.get(sessionId)
    // Pointer coordinates stay on the desktop host, out of chat progress and history.
    if (frame.kind === 'host_request' && frame.requestKind === 'computer_pointer') {
      void this.handleHostRequest(frame, sessionId)
      return
    }
    const isNativeGroupMemberFrame = Boolean(nativeGroupSession && groupId)
    // Capture only authenticated root results. Never hydrate review material
    // from a renderer request, a child's payload, group traffic or history.
    if (!groupId && directSessionId && this.sessionToStream.get(sessionId) === frame.streamId &&
        !this.stopRequested.has(sessionId) && frame.kind === 'tool_result' &&
        frame.name === 'run_shell_command' && frame.isError === false && typeof frame.content === 'string') {
      const context = this.sessionHostContexts.get(sessionId)
      if (!context?.signal?.aborted) context?.localTeam?.captureShellResult?.(frame.streamId, frame.content)
    }
    if (frame.kind === 'subagent_update' && isSubagentProgress(frame.task) && subagentRoot(frame.task.taskId) === frame.streamId) {
      if (subagentActive(frame.task.status)) this.ensureSubagent(sessionId, frame.task.taskId)
      else this.releaseSubagents(sessionId, frame.task.taskId)
    }
    const routedFrame = isNativeGroupMemberFrame
      ? {
          ...frame,
          streamId: groupId!,
          groupMemberStreamId: frame.streamId
        }
      : frame
    if (frame.kind === 'permission_resolved') {
      this.updateManagedPermission(sessionId, String(frame.requestId || ''), { approved: frame.approved === true })
      return
    }
    // Status changes belong to the existing card, not a new progress item.
    const permissionUpdate = frame.kind === 'permission_request' && this.managedPermissions.has(String(frame.requestId || ''))
    const handler = this.handlers.get(sessionId)
    if (handler && !permissionUpdate) {
      try {
        handler(routedFrame)
      } catch (error) {
        // Renderer/progress listeners are host-side observers. They must not
        // prevent terminal cleanup or leave a Rust tool request unanswered.
        console.error('[rust-harness] Event handler failed:', error)
      }
    }
    if (frame.kind === 'host_request') {
      void this.handleHostRequest(routedFrame, sessionId)
    }
    if (frame.kind === 'permission_request') {
      void this.handlePermissionRequest(routedFrame, sessionId)
    }
    if (groupId) {
      if (isNativeGroupMemberFrame && (frame.kind === 'done' || frame.kind === 'error')) {
        this.releaseNativeGroupMemberTools(sessionId, frame.streamId)
      }
      // A group error reports the cause before Rust releases the round.
      // Keep routing until the group's Done arrives after that cleanup.
      const terminalGroupDone = !isNativeGroupMemberFrame && frame.kind === 'done' &&
        (frame.stopReason === 'group_complete' || frame.stopReason === 'group_error')
      if (terminalGroupDone) {
        this.completeSession(sessionId, groupId)
      }
      return
    }
    if (frame.kind === 'done' || frame.kind === 'error') {
      this.completeSession(sessionId, frame.streamId)
    }
  }

  private handleHostEvent (frame: RustEventFrame): void {
    const onHostEvent = this.options.onHostEvent
    if (!onHostEvent) return
    let outcome: unknown
    try {
      outcome = onHostEvent({
        event: typeof frame.event === 'string' ? frame.event : '',
        payload: frame.payload
      })
    } catch (error) {
      console.error('[rust-harness] Host event handler failed:', error)
      return
    }
    // Nobody is waiting for this, so nothing is awaited: a handler that fails
    // later must not hold up the frames behind it, or take the process down.
    Promise.resolve(outcome).catch(error => console.error('[rust-harness] Host event handler failed:', error))
  }

  private nativeGroupSessionForMemberStream (streamId: string): string | null {
    for (const [sessionId, groupId] of this.nativeGroups) {
      if (streamId.startsWith(`${groupId}:member:`)) return sessionId
    }
    return null
  }

  private updateManagedPermission (sessionId: string, requestId: string, status: RustPermissionStatus): void {
    const pending = this.managedPermissions.get(requestId)
    if (!pending || pending.sessionId !== sessionId) return
    // Delete first: notifying the host may settle its pending reply.
    if (status.approved !== undefined) this.managedPermissions.delete(requestId)
    pending.latest = status
    try {
      pending.listener?.(status)
    } catch (error) {
      console.warn('[rust-harness] Permission status listener failed:', error)
    }
  }

  private cancelManagedPermissions (sessionId?: string): void {
    // Native automations have no chat session. Only process shutdown or exit
    // retires all pending cards, not a stop in an unrelated conversation.
    if (sessionId === undefined) {
      this.scheduledPermissionLifetime.abort()
      this.scheduledPermissionLifetime = new AbortController()
    }
    for (const [requestId, pending] of this.managedPermissions) {
      if (sessionId === undefined || sessionId === pending.sessionId) {
        this.updateManagedPermission(pending.sessionId, requestId, { approved: false })
      }
    }
  }

  private async handlePermissionRequest (frame: RustEventFrame, sessionId: string): Promise<void> {
    const requestId = String(frame.requestId || '')
    if (!requestId) return
    const windowsElevation = frame.windowsElevation === true
    const reviewStatus: RustPermissionStatus['reviewStatus'] =
      windowsElevation || frame.reviewStatus === 'manual' ? 'manual'
        : frame.reviewStatus === 'reviewing' ? 'reviewing' : undefined
    const reviewReason = frame.managed === true && !windowsElevation && reviewStatus === 'manual'
      ? parseReviewReason(frame.reviewReason) : undefined
    const review = { ...(reviewStatus ? { reviewStatus } : {}), ...(reviewReason ? { reviewReason } : {}) }
    if (this.managedPermissions.has(requestId)) {
      this.updateManagedPermission(sessionId, requestId, review)
      return
    }
    const context = this.sessionHostContexts.get(sessionId)
    const signal = context?.signal
    const pending: ManagedPermission | undefined = frame.managed === true ? { sessionId } : undefined
    if (pending) {
      if (this.stopRequested.has(sessionId) || signal?.aborted) return
      this.managedPermissions.set(requestId, pending)
    }
    let allow = false
    try {
      const ask = () => this.options.onPermissionRequest?.({
        requestId,
        toolName: String(frame.toolName || ''),
        argsSummary: String(frame.argsSummary || ''),
        ...(windowsElevation ? { windowsElevation: true } : {}),
        ...review,
        ...(pending ? {
          managed: true,
          onStatus: (listener: (status: RustPermissionStatus) => void) => {
            pending.listener = listener
            if (pending.latest) listener(pending.latest)
          }
        } : {}),
        sessionId,
        ...(context ? { conversationId: context.conversationId, signal } : {})
      })
      // Managed decisions (including live mode changes) belong to Rust.
      // Older harnesses and native group members delegate to this client.
      // A manual presentation hint must not revoke the user's auto choice.
      allow = !signal?.aborted && !this.stopRequested.has(sessionId) && (!pending && this.isSessionAutoApproved(sessionId)
        ? !windowsElevation
        : Boolean(await (context ? context.runInContext(ask) : ask())))
    } catch (error) {
      console.warn('[rust-harness] Failed to present permission request:', error)
    }
    // Keep the ID until Rust confirms the decision. A review status emitted
    // while a human reply is in flight must not open a second card.
    if (pending && this.managedPermissions.get(requestId) !== pending) return
    try {
      // A permission dialog may resolve after the run has been cancelled or
      // the process has exited. Replies belong only to the current process.
      await this.callRunning('chat.respond', { requestId, allow: allow && !signal?.aborted })
    } catch (error) {
      if (pending && this.managedPermissions.get(requestId) === pending) {
        this.updateManagedPermission(sessionId, requestId, { approved: false })
      }
      // The associated stream will receive the transport failure through
      // handleExit. Avoid an unhandled rejection from this event callback.
      console.warn('[rust-harness] Failed to answer permission request:', error)
    }
  }

  private async handleHostRequest (frame: RustEventFrame, sessionId: string): Promise<void> {
    const requestId = String(frame.requestId || '')
    if (!requestId) return
    const approvalLifetime = frame.requestKind === 'scheduler.permission' ? this.scheduledPermissionLifetime.signal : undefined
    try {
      const requestKind = String(frame.requestKind || '')
      if (subagentRoot(frame.streamId) && (requestKind === 'ask_user' || requestKind === 'sudo_password')) {
        throw new Error('Only the main agent can request a user decision')
      }
      const memberStreamId = typeof frame.groupMemberStreamId === 'string'
        ? frame.groupMemberStreamId
        : ''
      const request: RustHostRequest = {
        requestId,
        requestKind,
        payload: (frame.payload && typeof frame.payload === 'object') ? frame.payload as Record<string, unknown> : {},
        // UI host requests remain attached to the parent Electron stream. A
        // stateful tool handler, however, must be selected by the original
        // Rust member stream rather than the rewritten group stream.
        streamId: requestKind === 'tool.execute' && memberStreamId
          ? memberStreamId
          : frame.streamId || sessionId
      }
      const context = this.sessionHostContexts.get(sessionId)
      const hostConversationId = context?.conversationId ?? this.sessionToConversation.get(sessionId)
      if (hostConversationId) request.conversationId = hostConversationId
      if (context?.workspaceRoot) request.workspaceRoot = context.workspaceRoot

      const signal = this.subagents.get(frame.streamId)?.signal ?? context?.signal
      if (signal) request.signal = signal
      if (approvalLifetime) request.signal = signal ? AbortSignal.any([signal, approvalLifetime]) : approvalLifetime
      if (requestKind === 'terminal_automation' || (requestKind === 'open_workspace_tab' && request.payload.kind === 'terminal')) {
        if (!context || subagentRoot(frame.streamId) || memberStreamId || context.sideChat || this.stopRequested.has(sessionId)) {
          throw new Error('Terminal automation requires the active main conversation.')
        }
        request.fullTerminal = this.fullTerminalAccess(sessionId, context.conversationId)
        request.signal = signal ? AbortSignal.any([signal, context.terminal.signal]) : context.terminal.signal
      }
      const execute = () => {
        if (request.signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
        if (requestKind === 'computer_pointer') {
          const pointer = this.pointerSessions.get(sessionId)
          if (!pointer || pointer.signal.aborted || this.sessionToStream.get(sessionId) !== frame.streamId ||
              !this.options.onComputerPointer) return { shown: false }
          const lifetime = signal ? AbortSignal.any([signal, pointer.signal]) : pointer.signal
          return this.options.onComputerPointer(frame.streamId, request.payload, lifetime)
        }
        if (requestKind === 'subagent.prepare' || requestKind === 'subagent.run') {
          const child = this.subagents.get(frame.streamId)
          if (!context?.localTeam || !child || this.nativeGroups.has(sessionId) || child.sessionId !== sessionId ||
              subagentRoot(frame.streamId) !== this.sessionToStream.get(sessionId) || this.stopRequested.has(sessionId)) {
            throw new Error('Local delegation is not available for this task.')
          }
          return context.localTeam.handle(requestKind, frame.streamId, request.payload, child.signal)
        }
        // A document draft can be generated in a side chat. Its optional
        // preview must not open or retarget the main conversation's panel.
        if (context?.sideChat && request.requestKind === 'document.draftStaged') return { success: false }
        return request.requestKind === 'tool.execute'
          ? this.executeSessionCustomTool(sessionId, request)
          : this.executeHostRequest(request)
      }
      const result = await (context ? context.runInContext(execute) : execute())
      if (approvalLifetime?.aborted) return
      await this.respondHost(requestId, result)
    } catch (error) {
      if (approvalLifetime?.aborted) return
      try {
        await this.respondHost(requestId, { error: error instanceof Error ? error.message : String(error) })
      } catch (respondError) {
        // The process can exit while an Electron host tool is running. The
        // session exit path emits the terminal error; do not leak a rejected
        // promise from the detached event handler.
        console.warn('[rust-harness] Failed to answer host request:', respondError)
      }
    }
  }

  private async executeHostRequest (request: RustHostRequest): Promise<JsonRpcResult> {
    if (!this.options.onHostRequest) {
      throw new Error(`No Electron host handler for Rust request: ${request.requestKind}`)
    }
    return await this.options.onHostRequest(request)
  }

  private async executeSessionCustomTool (sessionId: string, request: RustHostRequest): Promise<JsonRpcResult> {
    const name = typeof request.payload.name === 'string' ? request.payload.name.trim() : ''
    const rawArgs = request.payload.args
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? rawArgs as Record<string, unknown>
      : {}
    const memberStream = this.nativeGroupSessionForMemberStream(request.streamId) === sessionId
      ? request.streamId
      : ''
    const child = this.subagents.get(request.streamId)
    if (name === 'open_workspace_tab' && args.kind === 'terminal' &&
        (child || memberStream || this.stopRequested.has(sessionId) || this.sessionHostContexts.get(sessionId)?.sideChat)) {
      throw new Error('Terminal automation requires the active main conversation.')
    }
    if (child && !child.tools) {
      // Isolate mutable host state (read tracking, abort signal, etc.) while
      // retaining the root's allowed catalog. No configuration tools here.
      const registered = this.sessionCustomTools.get(sessionId)
      const isolated = this.subagentFactories.get(sessionId)?.(request.streamId, child.signal)
      child.tools = new Map(registered)
      for (const tool of isolated ?? []) {
        if (registered?.has(tool.definition.name)) child.tools.set(tool.definition.name, tool)
      }
      for (const key of [
        'ask_user', 'calibrate_models', 'manage_providers', 'manage_plugins',
        'manage_conversations', 'manage_app_settings', 'manage_scheduled_tasks', 'manage_long_term_goals',
        'manage_launcher', 'manage_image_library'
      ]) child.tools.delete(key)
    }
    const tools = child ? child.tools : memberStream
      ? this.nativeGroupToolsForStream(sessionId, memberStream)
      : this.sessionCustomTools.get(sessionId)
    const tool = tools?.get(name)
    if (!tool) throw new Error(`Rust requested unavailable Electron custom tool: ${name || '(missing name)'}`)
    let invoke = tool.handler
    if (tool.afterApproval && tool.permission === 'ask') {
      const seen = this.sessionHostContexts.get(sessionId)?.approvedToolRequests
      if (!seen || !this.localExecutionV2 || !this.localChats.has(sessionId) || child || memberStream ||
          this.sessionToStream.get(sessionId) !== request.streamId || this.stopRequested.has(sessionId) ||
          !request.requestId || seen.has(request.requestId) || args !== rawArgs) {
        throw new Error('Invalid or expired host tool request.')
      }
      seen.add(request.requestId)
      invoke = tool.afterApproval
    }
    const result = await invoke.call(tool, args, (stage, detail) => {
      if (child) return
      const groupId = memberStream ? this.nativeGroups.get(sessionId) : null
      this.handlers.get(sessionId)?.({
        streamId: groupId || request.streamId,
        seq: -1,
        ts: new Date().toISOString(),
        kind: 'progress',
        stage,
        detail,
        ...(groupId ? { groupMemberStreamId: memberStream } : {})
      })
    })
    return (result ?? null) as JsonRpcResult
  }

  private nativeGroupToolsForStream (
    sessionId: string,
    streamId: string
  ): Map<string, RustCustomToolRegistration> | undefined {
    const existing = this.nativeGroupMemberTools.get(streamId)
    if (existing) return existing.tools
    const factory = this.nativeGroupToolFactories.get(sessionId)
    if (!factory) return undefined
    const controller = new AbortController()
    const registrations = factory(streamId, controller.signal)
    const tools = new Map(registrations
      .filter(tool => Boolean(tool.definition?.name?.trim()))
      .map(tool => [tool.definition.name, tool]))
    this.nativeGroupMemberTools.set(streamId, { tools, controller })
    const streams = this.nativeGroupMemberStreams.get(sessionId) || new Set<string>()
    streams.add(streamId)
    this.nativeGroupMemberStreams.set(sessionId, streams)
    return tools
  }

  private releaseNativeGroupMemberTools (sessionId: string, streamId: string): void {
    this.nativeGroupMemberTools.get(streamId)?.controller.abort(new Error(USER_ABORT_MESSAGE))
    this.nativeGroupMemberTools.delete(streamId)
    const streams = this.nativeGroupMemberStreams.get(sessionId)
    if (!streams) return
    streams.delete(streamId)
    if (streams.size === 0) this.nativeGroupMemberStreams.delete(sessionId)
  }

  private releaseNativeGroupTools (sessionId: string): void {
    this.nativeGroupToolFactories.delete(sessionId)
    const streams = this.nativeGroupMemberStreams.get(sessionId)
    if (!streams) return
    for (const streamId of streams) this.releaseNativeGroupMemberTools(sessionId, streamId)
    this.nativeGroupMemberStreams.delete(sessionId)
  }

  /**
   * The harness process `child` (or none, when no process is named) is gone:
   * what was waiting on it is refused and every session is told. A harness is
   * never started from here; whether the host is told is
   * `notifyUnexpectedExit`'s to say, last of all.
   */
  private handleExit (error: Error, child?: ChildProcessWithoutNullStreams): void {
    if (this.child) this.child = null
    this.cancelManagedPermissions()
    this.reader?.close()
    this.reader = null
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      request.reject(error)
      this.pending.delete(id)
    }
    for (const [sessionId, handler] of this.handlers) {
      this.sessionHostContexts.get(sessionId)?.terminal.abort()
      try {
        handler({ streamId: this.sessionToStream.get(sessionId) || '', seq: 0, ts: new Date().toISOString(), kind: 'error', message: error.message })
      } catch (handlerError) {
        console.error('[rust-harness] Exit event handler failed:', handlerError)
      }
      this.completeSession(sessionId)
    }
    this.handlers.clear()
    this.localExecutionV2 = false
    this.localChats.clear()
    this.sessionAuthModes.clear()
    this.streamToSession.clear()
    this.sessionToStream.clear()
    this.startingSessions.clear()
    this.stopRequested.clear()
    this.backlog.clear()
    this.sessionCustomTools.clear()
    this.nativeGroups.clear()
    this.nativeGroupToolFactories.clear()
    this.nativeGroupMemberTools.clear()
    this.nativeGroupMemberStreams.clear()
    for (const waiters of this.terminalWaiters.values()) {
      for (const finish of waiters) finish()
    }
    this.terminalWaiters.clear()
    this.providerSyncFingerprint = null
    this.mcpSyncFingerprint = null
    this.memoryEmbeddingSyncFingerprint = null
    this.settingsSync = null
    // Last: the host is told once the client is as if it had never been
    // started and every session has been given its error.
    this.notifyUnexpectedExit(error, child)
  }

  private completeSession (sessionId: string, streamId = this.sessionToStream.get(sessionId)): void {
    this.releaseSubagents(sessionId)
    this.cancelManagedPermissions(sessionId)
    this.sessionToStream.delete(sessionId)
    if (streamId) this.streamToSession.delete(streamId)
    this.handlers.delete(sessionId)
    this.sessionCustomTools.delete(sessionId)
    this.sessionToConversation.delete(sessionId)
    this.pointerSessions.get(sessionId)?.abort()
    this.pointerSessions.delete(sessionId)
    if (this.sessionAuthModes.get(sessionId) === 'full') this.sessionHostContexts.get(sessionId)?.terminal.abort()
    this.localChats.delete(sessionId)
    this.sessionHostContexts.delete(sessionId)
    this.releaseNativeGroupTools(sessionId)
    this.nativeGroups.delete(sessionId)
    this.sessionAuthModes.delete(sessionId)
    this.stopRequested.delete(sessionId)
    const waiters = this.terminalWaiters.get(sessionId)
    if (!waiters) return
    for (const finish of waiters) finish()
    this.terminalWaiters.delete(sessionId)
  }
}

function normalizeNativeGroupParallelWorkers (value: unknown): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 2
  return Math.max(1, Math.min(5, parsed))
}

function resolveBundledPnpmCli (): string | null {
  try {
    let packageRoot = path.dirname(moduleRequire.resolve('pnpm'))
    // The Rust app-server cannot load a CLI from inside app.asar. Electron
    // unpacks pnpm during packaging; mirror the path rewrite used by the TS
    // runtime helper so both engines execute the identical bundled CLI.
    const asarMatch = packageRoot.match(/^(.*)\.asar(.*)$/)
    if (asarMatch) packageRoot = path.join(`${asarMatch[1]}.asar.unpacked`, asarMatch[2])
    const candidates = [
      path.join(packageRoot, 'bin', 'pnpm.cjs'),
      path.join(packageRoot, 'dist', 'pnpm.cjs')
    ]
    const existing = candidates.filter(candidate => fs.existsSync(candidate))
  // In development prefer a freshly rebuilt harness over stale copied assets.
  return existing.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null
  } catch {
    return null
  }
}

export function resolveHarnessBinary (): string | null {
  const override = process.env.WORLDBASE_RUST_HARNESS
  const executable = process.platform === 'win32' ? 'worldbase-app-server.exe' : 'worldbase-app-server'
  // 热更新包生效时 harness 必须与 JS 同源（WORLDBASE_HOT_RESOURCES 指向热包目录），
  // 协议版本才能原子切换；未启用时 resolveResourcesPath 回退 process.resourcesPath。
  // `app.getAppPath()` remains the Electron package root after the main
  // process is compiled into dist-electron, so development lookup does not
  // depend on the bundled module's location or process cwd.
  const electronDir = app.getAppPath()
  const repoRoot = path.resolve(electronDir, '../..')
  // Never search an untrusted cwd or accept a development override in a
  // packaged app. Fail closed when the active hot payload lacks its harness.
  const candidates = app.isPackaged
    ? [path.join(resolveResourcesPath(), 'harness', executable)]
    : override
      ? [path.resolve(override)]
      : [
          path.join(electronDir, 'resources', 'harness', executable),
          path.join(repoRoot, 'harness-rs', 'target', 'release', executable),
          path.join(repoRoot, 'harness-rs', 'target', 'debug', executable)
        ]
  const existing = candidates.filter(candidate => fs.existsSync(candidate))
  // In development prefer a freshly rebuilt harness over stale copied assets.
  return existing.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null
}

function textFromMessageContent (content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part): part is { type?: unknown; text?: unknown } => Boolean(part && typeof part === 'object'))
    .filter(part => part.type === 'text' || typeof part.text === 'string')
    .map(part => typeof part.text === 'string' ? part.text : '')
    .filter(Boolean)
    .join('\n')
}

function normalizeContentParts (content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content.trim() ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const parts: Array<Record<string, unknown>> = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const item = part as {
      type?: unknown
      text?: unknown
      thinking?: unknown
      signature?: unknown
      data?: unknown
      image_url?: { url?: unknown }
    }
    if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
      parts.push({ type: 'text', text: item.text })
      continue
    }
    if (item.type === 'image_url' && typeof item.image_url?.url === 'string' && item.image_url.url.trim()) {
      parts.push({ type: 'image_url', image_url: { url: item.image_url.url } })
      continue
    }
    if (item.type === 'thinking' && typeof item.thinking === 'string' && typeof item.signature === 'string') {
      parts.push({ type: 'thinking', thinking: item.thinking, signature: item.signature })
      continue
    }
    if (item.type === 'redacted_thinking' && typeof item.data === 'string') {
      parts.push({ type: 'redacted_thinking', data: item.data })
    }
  }
  return parts
}

function normalizeStringArray (value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)))
}

function normalizeMcpServerSelection (value: unknown): string[] | undefined {
  const serverIds = normalizeStringArray(value)
  return serverIds.length > 0 ? serverIds : undefined
}

function normalizeOptionalString (value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeTemperature (value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(2, Math.max(0, value))
    : null
}

function normalizeBudgetLimit (value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Serialize the portable portion of a chat run for Rust group members. */
function nativeGroupContext (options?: RustChatOptions, additionalTools: RustCustomToolDefinition[] = []): Record<string, unknown> {
  const enableThinking = options?.enableThinking
  const reasoningEffort = enableThinking === false ? undefined : options?.reasoningEffort
  return {
    activeSurface: options?.activeSurface,
    systemPromptSections: normalizeStringArray(options?.systemPromptSections),
    activeSkillContents: normalizeStringArray(options?.activeSkillContents),
    activeMcpSkillIds: normalizeStringArray(options?.activeMcpSkillIds),
    allowedToolNames: normalizeStringArray(options?.allowedToolNames),
    deniedToolNames: normalizeStringArray(options?.deniedToolNames),
    customTools: [...(options?.customTools || []), ...additionalTools].map(toRustToolDescriptor),
    workspaceRoot: normalizeOptionalString(options?.workspaceRoot),
    targetProjectId: normalizeOptionalString(options?.targetProjectId),
    allowedMcpServerIds: normalizeMcpServerSelection(options?.allowedMcpServerIds),
    ...(enableThinking !== undefined ? { enableThinking } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    temperature: normalizeTemperature(options?.temperature),
    budgetLimit: normalizeBudgetLimit(options?.budgetLimit),
    memoryScopes: Array.isArray(options?.memoryScopes) ? options.memoryScopes : [],
    memoryQuery: normalizeOptionalString(options?.memoryQuery),
    ...(options?.memoryEmbedding ? { memoryEmbedding: options.memoryEmbedding } : {}),
    computerUseEnabled: options?.computerUseEnabled === true,
    crossConversationRecall: options?.crossConversationRecall === true,
    inheritCrossConversationRecall: options?.crossConversationRecall === true && isBotWorkspaceId(options.hostConversationId),
    ...(options?.allowedProjectIds !== undefined ? { allowedProjectIds: options.allowedProjectIds } : {})
  }
}

function isValidModelPricing (value: ModelPricing): boolean {
  return Number.isFinite(value?.inputPerMillion) && value.inputPerMillion >= 0 &&
    Number.isFinite(value?.outputPerMillion) && value.outputPerMillion >= 0 &&
    (value.cacheReadPerMillion === undefined ||
      (Number.isFinite(value.cacheReadPerMillion) && value.cacheReadPerMillion >= 0))
}

function toRustToolDescriptor (tool: RustCustomToolDefinition): RustToolDescriptor {
  return {
    name: tool.definition.name,
    description: tool.definition.description,
    inputSchema: tool.definition.parameters,
    domain: tool.domain || 'host',
    permission: tool.permission || 'allow'
  }
}

function normalizeToolCalls (value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.flatMap((call) => {
    if (!call || typeof call !== 'object') return []
    const record = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    const name = typeof record.function?.name === 'string' ? record.function.name.trim() : ''
    if (!id || !name) return []

    let args: Record<string, unknown> = {}
    const rawArguments = record.function?.arguments
    if (typeof rawArguments === 'string' && rawArguments.trim()) {
      try {
        const parsed = JSON.parse(rawArguments) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
        args = parsed as Record<string, unknown>
      } catch {
        return []
      }
    } else if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
      args = rawArguments as Record<string, unknown>
    } else if (rawArguments !== undefined && rawArguments !== null && rawArguments !== '') {
      return []
    }
    return [{ id, name, args }]
  })
}

function normalizeToolResults (message: RustSyncMessage): Array<Record<string, unknown>> {
  if (message.role !== 'tool') return []
  const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : ''
  if (!id) return []
  return [{
    toolCallId: id,
    name: '',
    content: textFromMessageContent(message.content),
    isError: false
  }]
}

function normalizeSyncMessages (messages: RustSyncMessage[]): Array<Record<string, unknown>> {
  return sanitizeSyncMessageSequence(messages)
    .map(message => {
      const isToolResult = message.role === 'tool'
      return {
        role: message.role === 'assistant' ? 'assistant' : message.role === 'system' || message.role === 'developer' ? 'system' : 'user',
        // Rust represents provider tool responses as a user-role message whose
        // content consists only of ToolResult blocks. Copying the text field as
        // well would emit a second ordinary user message to OpenAI-compatible
        // providers.
        content: isToolResult ? '' : textFromMessageContent(message.content),
        parts: isToolResult ? [] : normalizeContentParts(message.content),
        toolCalls: normalizeToolCalls(message.tool_calls),
        toolResults: normalizeToolResults(message)
      }
    })
    .filter(message => message.content.length > 0 || message.parts.length > 0 || message.toolCalls.length > 0 || message.toolResults.length > 0)
}

/** Keep only complete assistant tool-call batches and their exact responses. */
function sanitizeSyncMessageSequence (messages: RustSyncMessage[]): RustSyncMessage[] {
  const sanitized: RustSyncMessage[] = []

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role === 'tool') continue

    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    if (message.role !== 'assistant' || rawCalls.length === 0) {
      sanitized.push(message)
      continue
    }

    const calls = normalizeToolCalls(rawCalls)
    const expectedIds = new Set(calls.map(call => String(call.id || '').trim()).filter(Boolean))
    const toolMessages: RustSyncMessage[] = []
    let nextIndex = index + 1
    while (nextIndex < messages.length && messages[nextIndex].role === 'tool') {
      toolMessages.push(messages[nextIndex])
      nextIndex++
    }

    const malformedCalls = calls.length !== rawCalls.length || expectedIds.size !== calls.length
    if (malformedCalls) {
      // A damaged persisted call cannot be replayed safely, but prose from the
      // assistant turn is still useful context. Its adjacent tool responses
      // are consumed here and omitted as orphans.
      sanitized.push({ ...message, tool_calls: undefined })
      index = nextIndex - 1
      continue
    }

    const matchedIds = new Set<string>()
    let invalid = toolMessages.length === 0
    for (const toolMessage of toolMessages) {
      const id = typeof toolMessage.tool_call_id === 'string' ? toolMessage.tool_call_id.trim() : ''
      if (!id || !expectedIds.has(id) || matchedIds.has(id)) {
        invalid = true
        break
      }
      matchedIds.add(id)
    }

    if (!invalid && matchedIds.size === expectedIds.size) {
      sanitized.push(message, ...toolMessages)
    }
    index = nextIndex - 1
  }

  return sanitized
}

const LONE_SURROGATE_PATTERN = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

function sanitizeJsonRpcText (value: string): string {
  return value ? value.replace(LONE_SURROGATE_PATTERN, '\uFFFD') : value
}

/** Recursively sanitize both JSON values and property names before encoding. */
function sanitizeJsonRpcValue (value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return sanitizeJsonRpcText(value)
  if (value === null || typeof value !== 'object') return value
  if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON')

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => sanitizeJsonRpcValue(item, ancestors))
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      // Preserve JSON.stringify/toJSON behavior for non-record values while
      // still sanitizing their eventual string representation via a replacer.
      return value
    }

    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      result[sanitizeJsonRpcText(key)] = sanitizeJsonRpcValue(item, ancestors)
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}
