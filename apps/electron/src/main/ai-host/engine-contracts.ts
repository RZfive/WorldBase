/**
 * Shared engine contracts.
 *
 * The TypeScript agent loop has been removed; the Rust harness is the only
 * execution backend. These interfaces describe the Electron-domain service
 * surface the Rust facade consumes (host tools, UI callbacks, stores) and
 * the provider-config/custom-tool shapes shared across call sites.
 */

import type { BrowserWindow } from 'electron'
import type { ToolDefinition } from '../ai-harness/contracts.js'
import type { ProgressCallback } from './agent/agent-core.js'
import type { ProjectDataAccess } from '../project-data-access/data-access.js'
import type { DocumentStore } from '../document-workbench/document-store.js'
import type { AIExecutionAuthMode, SettingsStore } from '../settings/settings-store.js'
import type { ScheduledTaskService } from '../scheduler/scheduled-task-service.js'
import type { ImageLibraryStore } from '../settings/image-library-store.js'
import type { UsageStore } from '../settings/usage-store.js'
import type { FolderWorkspaceChangeEvent } from '../../shared/folder-workspace-types.js'
import type {
  BrowserAutomationAction,
  BrowserAutomationArticle,
  BrowserAutomationActionResult,
  BrowserAutomationSearchResults,
  BrowserAutomationSnapshot,
  PageAutomationRendererRequest,
  PageAutomationRendererResult
} from '../../shared/page-automation-types.js'

export interface CustomToolRegistration {
  definition: ToolDefinition
  handler: (args: Record<string, unknown>, onProgress?: ProgressCallback) => Promise<unknown>
  /** Used by the Rust facade when this run is routed through app-server. */
  domain?: 'electron_host_override' | 'host'
}

/**
 * Page-automation surface shared by the Rust facade and the Electron host
 * tools. `runPageAutomation` is the forward path; the per-mode callbacks stay
 * for older hosts/tests that cannot issue renderer requests directly.
 */
export interface PageAutomationServices {
  openBrowserTab?: (url: string, conversationId: string) => Promise<{ tabId: string; visible: boolean; ready: boolean }>
  readActivePage?: (mode?: 'interactive' | 'article' | 'search_results', tabId?: string, conversationId?: string) => Promise<BrowserAutomationSnapshot | BrowserAutomationArticle | BrowserAutomationSearchResults>
  interactWithActivePage?: (action: BrowserAutomationAction, tabId?: string, conversationId?: string) => Promise<BrowserAutomationActionResult>
  /** Raw renderer round-trip for snapshots, screenshots, diagnostics and actions. */
  runPageAutomation?: (request: PageAutomationRendererRequest, tabId?: string, conversationId?: string, signal?: AbortSignal) => Promise<PageAutomationRendererResult>
}

export interface AIEngineServices extends PageAutomationServices {
  dataAccess: ProjectDataAccess
  documentStore?: DocumentStore
  /** Mirror a UI-created document artifact into the Rust artifact store. */
  persistDocumentArtifact?: (artifact: Record<string, unknown> & { id: string }) => void
  settingsStore?: SettingsStore
  imageLibraryStore?: ImageLibraryStore
  getMainWindow?: () => BrowserWindow | null
  /** Round-trip to the renderer workspace store for AI tab list/activate/close. */
  requestWorkspaceTabControl?: (request: import('../../shared/workspace-control-types.js').WorkspaceTabControlRequest) => Promise<import('../../shared/workspace-control-types.js').WorkspaceTabControlResult>
  /** Propagate a mid-run folder workspace binding to the running Rust stream. */
  updateRunWorkspaceRoot?: (target: { sessionId?: string; conversationId?: string }, rootPath: string) => Promise<boolean>
  /** Ensure a conversation-scoped PTY exists when opening a terminal tab (including background runs). */
  ensureTerminalSession?: (conversationId: string, cwd?: string, sessionId?: string) => { id: string; cwd: string }
  notifySkillsChanged?: (event: { action: string; count?: number; id?: string }) => void
  notifyAgentWorkspaceChanged?: (event: { entity: 'agent' | 'group' | 'binding'; action: string; id?: string }) => void
  notifyFolderWorkspaceChanged?: (event: FolderWorkspaceChangeEvent) => void
  scheduledTaskService?: ScheduledTaskService
  /** 持久化 token 用量统计；注入后每次 provider 调用会记录真实 token。 */
  usageStore?: UsageStore
}

export interface AIConfigInput {
  apiKey?: string
  baseUrl?: string
  model?: string
  /** Wire protocol: OpenAI-compatible chat/completions, OpenAI Responses (Rust harness only), or native Anthropic Messages API. */
  apiProtocol?: 'openai' | 'openai-chat' | 'openai-responses' | 'anthropic' | `plugin:${string}`
  /** 供应商 id（用于用量统计分组；不影响 provider 行为）。 */
  providerId?: string
  /** 供应商名称快照（用量统计展示用）。 */
  providerName?: string
  imageGeneration?: boolean
  imageEditing?: boolean
  enableThinking?: boolean
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  contextWindow?: number
  /** Sampling temperature. Omit to use the coding-tuned default (low). */
  temperature?: number
}

export type { AIExecutionAuthMode }
