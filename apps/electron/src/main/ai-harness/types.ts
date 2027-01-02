import type { SubagentOptions, SubagentProgress } from '../../shared/subagents.js'
import type { ToolRunDetails } from '../../shared/tool-run-details.js'
import type { GeneratedMedia } from '../../shared/generated-media.js'
import type { AILogSessionLogger } from '../settings/ai-log-store.js'
import type { AIExecutionAuthMode } from '../settings/settings-store.js'
import type { ChatMessage, ToolDefinition } from './contracts.js'
import type { MemoryEmbeddingRuntimeConfig, MemorySearchScope } from '../../shared/agent-workspace-types.js'
import type { CodingDiffState, CodingStatus } from '../../shared/coding-status-types.js'

export type { ChatMessage, MessageContent, ToolDefinition } from './contracts.js'

export type ProgressEvent =
  | { type: 'progress'; stage: string; detail?: string }
  | { type: 'todo_update'; taskId?: string; items: Array<{ id: number; title: string; status: 'not-started' | 'in-progress' | 'completed' }> }
  | { type: 'file_preview_start'; filePath: string }
  | { type: 'file_preview_end'; filePath: string; lineCount?: number; added?: number; removed?: number }
  | ({ type: 'web_search_result'; callId?: string } & import('../../shared/web-search.js').WebSearchDetails)
  | { type: 'web_fetch_result'; callId?: string; query?: string; result: { url: string; final_url?: string; ok: boolean; status?: number; status_text?: string; content_type?: string; title?: string; description?: string; content: string; excerpt_strategy?: 'query_snippets' | 'leading_text'; query_snippets?: string[]; query_match_count?: number; truncated: boolean; fetched_at: string; error?: string } }

export interface ProgressCallback {
  (stage: string, detail?: string): void
  (event: ProgressEvent): void
}

export type StreamEvent =
  | { type: 'subagent_update'; task: SubagentProgress; callId: string; seq: number }
  | { type: 'steered'; content: string }
  | { type: 'token'; content: string }
  | { type: 'thinking'; content: string }
  | ({ type: 'tool_start'; name: string; callId?: string; summary?: string; filePath?: string } & ToolRunDetails)
  | ({ type: 'tool_end'; name: string; callId?: string; error?: string; detail?: string; media?: GeneratedMedia[] } & ToolRunDetails)
  | ProgressEvent
  | { type: 'coding_status'; status: CodingStatus }
  | { type: 'coding_diff'; diff: CodingDiffState }
  | { type: 'reset' }
  | { type: 'cost_update'; totalCost: number; inputTokens: number; outputTokens: number }
  | { type: 'done'; message: ChatMessage; thinking?: string }
  | { type: 'error'; error: string }

export interface CustomToolRegistration {
  definition: ToolDefinition
  handler: (args: Record<string, unknown>, onProgress?: ProgressCallback) => Promise<unknown>
  /** Explicitly replace an equally named Rust builtin with an Electron host tool. */
  domain?: 'electron_host_override' | 'host'
}

export interface AIConfigInput {
  apiKey?: string
  baseUrl?: string
  model?: string
  apiProtocol?: 'openai' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`
  providerId?: string
  providerName?: string
  imageGeneration?: boolean
  imageEditing?: boolean
  enableThinking?: boolean
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  contextWindow?: number
  temperature?: number
}

export interface ActiveSurfaceContext {
  page?: string
  terminal?: string
  code?: string
  lightAppId?: string
}

export interface AIRequestOptions {
  subagents?: SubagentOptions
  localTeam?: import('../teams/local.js').TeamExecutor
  /** Host-only, lazy and per invocation. Scheduled options may never execute. */
  openTeam?: (sessionId: string) => {
    teamSession: import('../teams/journal.js').TeamSession
    localTeam?: import('../teams/local.js').TeamExecutor
  }
  teamSession?: Pick<import('../teams/journal.js').TeamSession, 'observe' | 'finish' | 'root' | 'info'>
  /**
   * The selected agent is a run-scoped identity. Keeping it on the request
   * prevents the Rust conversation record from being rebound to a default
   * agent when Electron routes a group or channel turn.
   */
  agentId?: string | null
  targetProjectId?: string | null
  workspaceRoot?: string | null
  additionalWorkspaceRoots?: string[]
  /** User-approved Bot folders for fixed, read-only queries only. */
  readOnlyWorkspaceRoots?: string[]
  /** Exact local documents selected in this chat, never their parent folders. */
  documentPaths?: string[]
  /** Enable the Rust coding verification gate for this run. */
  codingMode?: boolean
  persistentReasoning?: boolean
  providerConfig?: AIConfigInput
  abortSignal?: AbortSignal
  conversationId?: string
  /** Host-owned, in-memory history that may use tools but not desktop surfaces. */
  sideChat?: boolean
  sessionId?: string
  /**
   * Electron UI routing for nested Rust runs. These remain stable while the
   * nested run receives its own conversation/session IDs in the Rust store.
   */
  hostConversationId?: string
  hostSessionId?: string
  /** Host-verified local direct conversation. Never inferred from a message or tool input. */
  localChat?: boolean
  authMode?: AIExecutionAuthMode
  /** Direct chat only. Empty means there is no independent text to review. */
  approvalIntent?: string
  getAuthMode?: () => AIExecutionAuthMode
  aiLogger?: AILogSessionLogger
  activeSkillContents?: string[]
  activeMcpSkillIds?: string[]
  inheritActiveSkills?: boolean
  allowedMcpServerIds?: string[]
  systemPromptSections?: string[]
  activeSurface?: ActiveSurfaceContext
  allowedToolNames?: string[]
  deniedToolNames?: string[]
  /** Resolved scopes for Rust-owned memory retrieval. */
  memoryScopes?: MemorySearchScope[]
  /** A supplied empty draft prevents searching by attachment or replay text. */
  memoryQuery?: string
  /** Only a primary, user-authored chat may contribute verified outcomes. */
  completeMemoryTurn?: boolean
  /** Host allows the validated single folder to act as a project memory scope. */
  folderMemory?: boolean
  /** Per-request embedding config for Rust-side semantic recall. */
  memoryEmbedding?: MemoryEmbeddingRuntimeConfig
  customTools?: CustomToolRegistration[]
  /** Host-only observer for this run. Never forward result bodies to the renderer or logs. */
  observeToolResult?: (name: string, content: unknown, failed: boolean, applicationRead?: boolean) => void
  /** Internal nesting depth for Electron-hosted subagent runs. */
  subagentNestingDepth?: number
  /** Explicit per-run opt-in for OS-level Computer Use tools. */
  computerUseEnabled?: boolean
  /** Per-run access to other conversations listed in the local catalog. */
  crossConversationRecall?: boolean
  /** Managed project ids bound to this run; an empty list denies projects. */
  allowedProjectIds?: string[]
  /**
   * 无人值守运行（定时任务）的工具权限授权：把 ask 类工具（含 shell）视为
   * 允许，毁灭性命令仍由 Rust 权限引擎拒绝。只应由任务保存的 toolPolicy
   * 设置，交互式运行不要传。
   */
  autoApprovePermissions?: boolean
}

/** Minimal model/tool-loop surface shared by the legacy and Rust harnesses. */
export interface AIExecutionEngine {
  chat (messages: ChatMessage[], options?: AIRequestOptions): Promise<ChatMessage>
  chatStream (messages: ChatMessage[], onProgress?: ProgressCallback, options?: AIRequestOptions): AsyncGenerator<StreamEvent>
  getAvailableTools (): ToolDefinition[]
}

/** Electron-facing contract implemented by the Rust harness adapter. */
export interface AIHarness extends AIExecutionEngine {
  start (): Promise<void>
  setTargetProjectId (projectId: string | null): void
  setActiveSkills (contents: string[]): void
  configure (config: AIConfigInput): void
  setCustomModelPricing (pricing: Record<string, { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number }>): void
  setBudgetLimit(limit: number | null): void
}
