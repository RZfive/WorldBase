import type { ToolRunDetails } from '../../shared/tool-run-details.js'
import type { SubagentTask } from '../../shared/subagents.js'
import type { GeneratedMedia } from '../../shared/generated-media.js'
import type { ConversationStorageDetails } from '../../shared/storage-management.js'
import type { WebHistory } from './web-chat-history.js'
import type { BriefHistory, BriefHistoryRequest } from './companion-brief-history.js'
import { Worker } from 'node:worker_threads'
import type { ConversationMetadataPatch } from '../../shared/conversation-metadata.js'
import { t } from '../i18n/main-i18n.js'
import type { AIExecutionAuthMode } from './settings-store.js'
import type { AgentGroupDirectReply, AgentGroupProgressSnapshot, AgentGroupTranscript, AgentGroupUserInjection, AgentSidechatSession, AuthRequestPayload, RoomReplyStatus, SharedBoardSnapshot } from '../../shared/agent-workspace-types.js'
import type { ConversationFolderWorkspaceState } from '../../shared/folder-workspace-types.js'

export type ChatMessageContent = string | Array<{ type: string; text?: string; image_url?: { url: string } }>
export type ReasoningStrength = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

export interface ToolProgressEntry {
  stage: string
  detail?: string
}

export type TodoStatus = 'not-started' | 'in-progress' | 'completed'

export interface TodoItem {
  id: number
  title: string
  status: TodoStatus
}

export interface ToolRun extends ToolRunDetails {
  subagents?: SubagentTask[]
  media?: GeneratedMedia[]
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  progress: ToolProgressEntry[]
  /** Compact argument summary for the row title; absent on legacy runs. */
  summary?: string
  /** Full target path for file tools, used by the click-to-open affordance. */
  filePath?: string
}

export type { WebSearchResultItem } from '../../shared/web-search.js'

export interface WebFetchResultEntry {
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

export type ChatMessageBlock =
  | { id: string; kind: 'content'; content: ChatMessageContent }
  | { id: string; kind: 'error'; message: string }
  | { id: string; kind: 'thinking'; text: string }
  | { id: string; kind: 'tool'; toolRun: ToolRun }
  | { id: string; kind: 'todo'; items: TodoItem[] }
  | { id: string; kind: 'file_preview'; filePath: string; lineCount: number; added: number; removed: number; active: boolean }
  | { id: string; kind: 'agent_sidechat'; session: AgentSidechatSession }
  | { id: string; kind: 'group_progress'; snapshot: AgentGroupProgressSnapshot }
  | { id: string; kind: 'group_transcript'; transcript: AgentGroupTranscript }
  | { id: string; kind: 'group_board'; board: SharedBoardSnapshot }
  | { id: string; kind: 'group_direct_reply'; directReply: AgentGroupDirectReply }
  | { id: string; kind: 'group_user_injection'; injection: AgentGroupUserInjection }
  | { id: string; kind: 'group_peer_message'; peerMessage: import('../../shared/agent-workspace-types.js').AgentGroupMessage }
  | ({ id: string; kind: 'web_search'; callId?: string } & import('../../shared/web-search.js').WebSearchDetails)
  | { id: string; kind: 'web_fetch'; callId?: string; query?: string; result: WebFetchResultEntry }
  | { id: string; kind: 'attachment'; fileName: string; fileType: string; fileSizeLabel: string; previewText: string }
  | { id: string; kind: 'auth_request'; requestId: string; title: string; detail: string; purpose?: AuthRequestPayload['purpose']; status: 'pending' | 'approved' | 'denied' }
  | { id: string; kind: 'sudo_password_request'; requestId: string; command: string; status: 'pending' | 'submitted' | 'canceled' }

export interface ChatMessage {
  handoff?: import('../../shared/conversation-task.js').ConversationTaskRecord
  role: string
  content: ChatMessageContent
  /** Preserve an interrupted text reply across desktop restarts. */
  webReplyStatus?: 'failed' | 'stopped'
  /** Stable message identity; set on new writes, absent on legacy history. */
  id?: string
  thinking?: string
  speakerName?: string
  speakerIcon?: string
  roomReplyStatus?: RoomReplyStatus
  modelLabel?: string
  turnDurationMs?: number
  toolRuns?: ToolRun[]
  blocks?: ChatMessageBlock[]
  /** Quick-ask annotation threads pinned to text ranges of this message. */
  annotations?: Array<{
    id: string
    text: string
    locator?: {
      version: 1
      exact: string
      prefix?: string
      suffix?: string
      blockIndex?: number
      startOffset?: number
      endOffset?: number
      status?: 'resolved' | 'ambiguous' | 'orphaned'
    }
    turns: Array<{ question: string; answer: string; mode: 'quick' | 'detailed'; status?: 'done' | 'error'; error?: string }>
    createdAt: number
  }>
}

export interface ConversationDocumentReference {
  filePath: string
  fileName: string
}

export interface ConversationDocumentWorkspaceState {
  documents?: ConversationDocumentReference[]
  activeFilePath?: string
  width?: number
}

export interface ConversationWorkspaceTabState {
  id?: string
  kind: string
  title?: string
  state?: Record<string, unknown>
}

export interface ConversationWorkspaceState {
  tabs?: ConversationWorkspaceTabState[]
  activeTabId?: string | null
  width?: number
}

export interface Conversation {
  id: string
  title: string
  messages: ChatMessage[]
  createdAt: string
  updatedAt: string
  /** User-edited title that should not be replaced by automatic title generation. */
  manualTitle?: boolean
  /** Authorization mode used by this conversation. */
  authMode?: AIExecutionAuthMode
  /** Provider ID used for this conversation */
  providerId?: string
  /** Model selected for this conversation */
  selectedModel?: string
  /** Reasoning strength selected for this conversation */
  reasoningStrength?: ReasoningStrength
  persistentReasoning?: boolean
  /** Per-conversation temperature override. Unset → provider/engine default. */
  temperature?: number
  /** Existing project locked to this conversation for optimization/editing. */
  targetProjectId?: string
  /** Launchpad 项目归属（按项目聚合侧栏）。存量数据回落到 targetProjectId。 */
  projectId?: string
  /** Sidebar directory membership survives closing or replacing a preview tab.
   * Only the workspace snapshot binds folders for tools. */
  workspaceRootPath?: string
  workspaceRootName?: string
  /** Active custom agent bound to this conversation. */
  agentId?: string
  /** Active agent group bound to this conversation. */
  groupId?: string
  /** Active IM channel binding bound to this conversation. */
  channelBindingId?: string
  /** Conversation-scoped document workspace state. */
  documentWorkspace?: ConversationDocumentWorkspaceState
  /** Conversation-scoped folder/code workspace state. */
  folderWorkspace?: ConversationFolderWorkspaceState
  /** Conversation-scoped tabbed workspace panel snapshot. */
  workspace?: ConversationWorkspaceState
  /** 直接父会话 id（fork / 编辑分叉时写入） */
  forkedFromConversationId?: string
  /** 分叉锚点：父会话中被复制前缀的最后一条消息 id */
  forkedFromMessageId?: string
  /** 谱系树根会话 id（同一棵树的会话共享） */
  rootConversationId?: string
  /** 树深度：根为 0，每分叉一层 +1 */
  forkDepth?: number
  /** 分叉时间 */
  forkedAt?: string
}

export interface ConversationListEntry extends Omit<Conversation, 'messages'> {
  /** Short preview used by the conversation directory. Never contains messages. */
  previewText?: string
}

/** All history JSON/IO/index work runs in one serialized worker, never the UI thread. */
export class ChatHistoryStore {
  onCliConversation?: (id: string) => void
  private readonly worker: Worker
  private nextId = 0
  private readonly timeoutMs: number
  private stopped: Error | null = null
  private closing: Promise<void> | null = null
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  constructor (userDataPath: string, workerUrl = new URL('./chat-history-worker.cjs', import.meta.url), timeoutMs = 30_000) {
    this.timeoutMs = timeoutMs
    this.worker = new Worker(workerUrl, { workerData: { userDataPath }, execArgv: [] })
    this.worker.on('message', ({ id, result, error, cliConversation }) => {
      if (cliConversation) {
        this.onCliConversation?.(cliConversation)
        return
      }
      const request = this.pending.get(id)
      if (!request) return
      this.pending.delete(id)
      clearTimeout(request.timer)
      if (error) request.reject(new Error(error))
      else request.resolve(result)
      if (this.pending.size === 0) this.worker.unref()
    })
    this.worker.on('error', error => this.fail(error instanceof Error ? error : new Error(String(error))))
    this.worker.on('exit', code => this.fail(new Error(`Chat history worker exited (${code})`)))
    this.worker.unref()
  }

  private fail (error: Error): void {
    this.stopped = error
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
  }

  private call<T> (method: string, ...args: unknown[]): Promise<T> {
    if (this.stopped) return Promise.reject(this.stopped)
    if (this.closing && method !== 'close') return Promise.reject(new Error('Chat history is closing'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (this.pending.size === 0) this.worker.unref()
        reject(new Error(`Chat history ${method} timed out; write outcome may be unknown`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.worker.ref()
      try { this.worker.postMessage({ id, method, args }) } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        if (this.pending.size === 0) this.worker.unref()
        reject(error)
      }
    })
  }

  memoryFolderNames (scopeIds: string[]): Promise<Record<string, string>> { return this.call('memoryFolderNames', scopeIds) }
  list (): Promise<ConversationListEntry[]> { return this.call('list') }
  get (id: string, options?: { includeTurnDurations?: boolean }): Promise<Conversation | null> {
    return this.call('get', id, options)
  }
  readWebChat (id: string): Promise<WebHistory | null> { return this.call('readWebChat', id) }
  readCompanionBrief (request: BriefHistoryRequest, busyIds: string[]): Promise<BriefHistory> {
    return this.call('readCompanionBrief', request, busyIds)
  }
  storageDetails (id: string): Promise<ConversationStorageDetails | null> { return this.call('storageDetails', id) }
  save (conversation: Conversation): Promise<ConversationListEntry> { return this.call('save', conversation) }
  appendIfCurrent (id: string, updatedAt: string, count: number, lastId: string | undefined, messages: ChatMessage[], outcome?: ChatMessage['webReplyStatus'], selection?: { providerId: string, selectedModel: string }): Promise<ConversationListEntry | null> {
    return this.call('appendIfCurrent', id, updatedAt, count, lastId, messages, outcome, selection)
  }
  updateMetadata (id: string, patch: ConversationMetadataPatch): Promise<ConversationListEntry | null> {
    return this.call('updateMetadata', id, patch)
  }
  rename (id: string, title: string): Promise<boolean> { return this.call('rename', id, title) }
  delete (id: string): Promise<boolean> { return this.call('delete', id) }

  dispose (): Promise<void> {
    if (!this.closing) {
      // The close message follows all accepted writes in the worker's FIFO.
      this.closing = this.call<void>('close').finally(async () => { await this.worker.terminate() })
    }
    return this.closing
  }

  /**
   * Generate a short title from the first user message.
   */
  static generateTitle (messages: ChatMessage[]): string {
    const firstUser = messages.find(m => m.role === 'user')
    if (!firstUser) return t('mainDialog.newConversation')
    const text = typeof firstUser.content === 'string'
      ? firstUser.content.trim()
      : firstUser.content
        .filter(part => part.type === 'text')
        .map(part => part.text || '')
        .join(' ')
        .trim()
    if (!text) return t('mainDialog.newConversation')
    return text.length > 40 ? text.substring(0, 40) + '...' : text
  }
}
