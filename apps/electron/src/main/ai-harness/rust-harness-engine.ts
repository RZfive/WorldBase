import { isSubagentProgress, subagentRoot } from '../../shared/subagents.js'
import { generatedMediaKind } from '../../shared/generated-media.js'
import { commandTools, commandStatusTools } from '../../shared/tool-run-details.js'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { USER_ABORT_MESSAGE, waitWithAbort } from './abort-utils.js'
import { t } from '../i18n/main-i18n.js'
import { hostApprovalPrompt } from '../ai-host/agent/permissions/permission-engine.js'
import { isComputerTool } from './computer-use-presentation.js'
import { toolRunEventFromFrame } from './tool-run-summary.js'
import type { ChatContentPart, ChatMessage, MessageContent, ToolDefinition } from './contracts.js'
import {
  RustHarnessClient,
  type RustChatOptions,
  type RustCustomToolRegistration,
  type RustEventFrame,
  type RustProgressCallback,
  type RustSyncMessage
} from '../../../electron/main-process/rust-harness-client.js'
import {
  ElectronToolRegistry,
  type ElectronToolRegistryServices,
  type ElectronToolRunContext
} from './electron-tool-registry.js'
import { codingStatusForCancelledRun, type CodingDiffState, type CodingStatus } from '../../shared/coding-status-types.js'
import type {
  AIConfigInput,
  AIHarness,
  AIRequestOptions,
  CustomToolRegistration,
  ProgressCallback,
  ProgressEvent,
  StreamEvent
} from './types.js'

export interface RustHarnessEngineOptions {
  client: RustHarnessClient
  services: ElectronToolRegistryServices
  /** Notify Electron views after a Rust-native domain mutation completes. */
  onNativeToolResult?: (name: string, result: unknown, context: AIRequestOptions) => void | Promise<void>
  onContextLimit?: (request: AIConfigInput, tokens: number) => Promise<void>
}

/**
 * Electron-facing facade for the Rust harness. Rust owns the provider, agent
 * loop and dynamic MCP discovery. Public Electron domain tools
 * execute through the existing Node handlers so selecting Rust does not fork
 * project, command, document, scheduler, or UI-store behavior.
 */
export class RustHarnessEngine implements AIHarness {
  private readonly client: RustHarnessClient
  private readonly services: ElectronToolRegistryServices
  private readonly electronTools: ElectronToolRegistry
  private readonly onNativeToolResult?: RustHarnessEngineOptions['onNativeToolResult']
  private readonly onContextLimit?: RustHarnessEngineOptions['onContextLimit']
  private baseConfig: AIConfigInput = {}
  private activeSkillContents: string[] = []
  private activeMcpSkillIds: string[] = []
  private defaultTargetProjectId: string | null = null
  private customModelPricing: Record<string, { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number }> = {}
  private budgetLimit: number | null = null

  constructor (options: RustHarnessEngineOptions) {
    this.client = options.client
    this.services = options.services
    this.onNativeToolResult = options.onNativeToolResult
    this.onContextLimit = options.onContextLimit
    this.electronTools = new ElectronToolRegistry({
      services: options.services,
      getNativeToolDefinitions: () => this.client.getAvailableTools()
        .map(tool => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          electronNative: tool.electronNative === true
        })),
    })
  }

  async start (): Promise<void> {
    await this.client.start()
  }

  async chat (messages: ChatMessage[], options?: AIRequestOptions): Promise<ChatMessage> {
    let result: ChatMessage | null = null
    for await (const event of this.chatStream(messages, undefined, options)) {
      if (event.type === 'done') result = event.message
      if (event.type === 'error') throw new Error(event.error)
    }
    // A stream that ends without a done event must not silently degrade into
    // an empty assistant message; callers would read that as "the model said
    // nothing" instead of "the stream was cut short".
    if (!result) throw new Error('Rust harness chat stream ended without an assistant message.')
    return result
  }

  async *chatStream (messages: ChatMessage[], onProgress?: ProgressCallback, options?: AIRequestOptions): AsyncGenerator<StreamEvent> {
    await waitWithAbort(options?.abortSignal, () => this.start())
    if (options?.abortSignal?.aborted) {
      throw abortError(options.abortSignal)
    }

    const sessionId = options?.sessionId || `rust_${randomUUID()}`
    const conversationId = options?.conversationId || `rust_${randomUUID()}`
    // Electron-hosted tool handlers use the host IDs for permission-card
    // routing. Nested Rust runs retain their own storage IDs, avoiding shared
    // conversation/session state between parallel group members.
    const runOptions: AIRequestOptions = {
      ...options,
      sessionId,
      conversationId,
      // A full access selection is only a proposal until the server acknowledges it.
      getAuthMode: () => {
        const mode = options?.getAuthMode?.() ?? options?.authMode ?? 'strict'
        return mode === 'full' && !this.client.isSessionAutoApproved(sessionId) ? 'strict' : mode
      },
      hostSessionId: options?.hostSessionId ?? options?.sessionId,
      hostConversationId: options?.hostConversationId ?? options?.conversationId
    }
    const pendingIndex = findPendingUserMessage(messages)
    const pending = pendingIndex >= 0 ? messages[pendingIndex] : messages[messages.length - 1]
    if (!pending) throw new Error('A user message is required for Rust harness chat.')

    const effectiveConfig: AIConfigInput = {
      ...this.baseConfig,
      ...(options?.providerConfig || {})
    }
    const customTools = await this.collectCustomTools(runOptions)
    const requestedAllowedToolNames = mergeStrings(options?.allowedToolNames)
    const rustNativeToolNames = this.nativeToolNames()
    const visibleToolNames = mergeStrings(
      Array.from(rustNativeToolNames),
      customTools.map(tool => tool.definition.name),
    )
    // Rust owns its builtins in a Rust-selected run. Keep an omitted policy as
    // an empty Rust allow-list (which means unrestricted) so MCP tools
    // discovered inside Rust after the Electron handshake can participate.
    const allowedToolNames = requestedAllowedToolNames.length > 0
      ? requestedAllowedToolNames.filter(name => visibleToolNames.includes(name) ||
        name.startsWith('mcp__') ||
        // Application capabilities and the discovery tool live in Rust's
        // run catalog; they are activated after this handshake, so they are
        // not part of the static negotiated catalog.
        name.startsWith('app__') ||
        name === 'search_tools')
      : []
    // Rust treats an empty allow-list as unrestricted. Preserve an explicit
    // Electron policy that happens not to match this run's negotiated catalog.
    if (requestedAllowedToolNames.length > 0 && allowedToolNames.length === 0) {
      allowedToolNames.push('__electron_policy_denied_all_tools__')
    }
    const deniedToolNames = mergeStrings(options?.deniedToolNames)
    const priorMessages = pendingIndex >= 0 ? messages.slice(0, pendingIndex) : messages.slice(0, -1)
    const historySystemPromptSections = priorMessages
      .filter(message => message.role === 'system' || message.role === 'developer')
      .map(message => textFromContent(message.content))
      .filter(Boolean)
    const systemPromptSections = mergeStrings(
      historySystemPromptSections,
      options?.systemPromptSections
    )
    const history = priorMessages
      .filter(message => message.role !== 'system' && message.role !== 'developer') as RustSyncMessage[]
    let codingModeEnabled = options?.codingMode ??
      Boolean(options?.targetProjectId || this.defaultTargetProjectId || options?.workspaceRoot)
    const queue: StreamEvent[] = []
    let started = false
    let terminal = false
    let wake: (() => void) | null = null
    let assistantText = ''
    let assistantContent: MessageContent = ''
    // Keep the last completed model turn as the checkpoint for a retry. Rust
    // emits `reset` before replaying an interrupted provider stream; any
    // deltas emitted by the failed attempt must not leak into the next turn.
    let checkpointAssistantText = ''
    let checkpointAssistantContent: MessageContent = ''
    let pendingToolText = ''
    let streamError: Error | null = null
    let streamWasAborted = false
    let nativeSideEffects = Promise.resolve()
    // Only a project-relative write preview needs data from the call. Holding
    // every call's full arguments retained file contents for an entire run
    // when a host or dynamically discovered tool returned the result.
    const pendingProjectIds = new Map<string, string>()
    let codingStatus: CodingStatus | null = null
    let codingDiff: CodingDiffState | null = null
    const providerCallId = options?.aiLogger?.logProviderCallStart({
      stream: true,
      model: effectiveConfig.model || 'default',
      baseUrl: effectiveConfig.baseUrl || '',
      messages,
      tools: this.getAvailableTools()
    })

    const emit = (event: StreamEvent): void => {
      queue.push(event)
      if (event.type === 'progress') onProgress?.(event.stage, event.detail)
      else if (isProgressEvent(event)) onProgress?.(event)
      wake?.()
      wake = null
    }
    let owned: ReturnType<NonNullable<AIRequestOptions['openTeam']>> | undefined
    const onFrame = (frame: RustEventFrame): void => {
      if (terminal) return
      if (frame.kind === 'subagent_update' || frame.kind === 'subagent_todo_update' || frame.kind === 'steered') {
        options?.teamSession?.observe(frame)
      }
      if (frame.kind === 'context_limit') {
        const tokens = frame.tokens
        if (this.onContextLimit && typeof tokens === 'number' && Number.isSafeInteger(tokens)) {
          nativeSideEffects = nativeSideEffects.then(() => this.onContextLimit!(effectiveConfig, tokens))
            .catch(() => { console.warn('[model-calibration] Could not save the observed context window') })
        }
        return
      }
      if (frame.kind === 'steered' || frame.kind === 'tool_call') {
        // Some providers only return a completed message. Once a tool follows,
        // publish any unstreamed text before the first call in its batch.
        if (frame.kind === 'tool_call' && pendingToolText.trim()) {
          emit({ type: 'token', content: pendingToolText })
        }
        pendingToolText = ''
        // A retry or a delta-only final answer belongs to the next turn.
        assistantText = checkpointAssistantText = ''
        assistantContent = checkpointAssistantContent = ''
      }
      if (frame.kind === 'delta' && typeof frame.text === 'string') {
        pendingToolText = ''
        assistantText += frame.text
        assistantContent = assistantText
      }
      if (frame.kind === 'assistant_message' && typeof frame.content === 'string') {
        const streamed = assistantText.slice(checkpointAssistantText.length)
        pendingToolText = frame.content.startsWith(streamed) ? frame.content.slice(streamed.length) : ''
        assistantText = frame.content
        const parts = normalizeAssistantParts(frame.parts)
        assistantContent = parts.length > 0 ? parts : assistantText
        checkpointAssistantText = assistantText
        checkpointAssistantContent = assistantContent
      }
      if (frame.kind === 'reset') {
        pendingToolText = ''
        assistantText = checkpointAssistantText
        assistantContent = checkpointAssistantContent
      }
      if (frame.kind === 'tool_call') {
        const toolName = stringValue(frame.name)
        if (typeof frame.call_id === 'string' && toolName.endsWith('_project_file') && FILE_WRITE_PREVIEW_TOOL_NAMES.has(toolName)) {
          const projectId = stringValue(asRecord(frame.args)?.project_id)
          if (projectId) pendingProjectIds.set(frame.call_id, projectId)
        }
        if (!codingModeEnabled && shouldActivateCodingMode(toolName, frame.args)) {
          codingModeEnabled = true
          // A coding tool already emits its own phase below; only explicit
          // mode selection and implicit non-coding actions need a separate
          // activation status.
          if (!isCodingToolName(toolName)) {
            codingStatus = codingStatusForModeActivation(codingStatus)
            emit({ type: 'coding_status', status: codingStatus })
            // Clear a previous run's diff so a newly selected coding mode does
            // not show stale files before the first real edit arrives.
            if (!codingDiff?.files.length) {
              codingDiff = { files: [], updatedAt: Date.now() }
              emit({ type: 'coding_diff', diff: codingDiff })
            }
          }
        }
        if (isCodingToolName(toolName)) {
          codingStatus = codingStatusForToolStart(codingStatus, toolName)
          emit({ type: 'coding_status', status: codingStatus })
        }
      }
      if (frame.kind === 'tool_result' && options?.observeToolResult) {
        const name = stringValue(frame.name)
        if (frame.applicationRead === true) options.observeToolResult(name, frame.content, frame.isError === true, true)
        else options.observeToolResult(name, frame.content, frame.isError === true)
      }
      const resultId = frame.kind === 'tool_result' && typeof frame.call_id === 'string' ? frame.call_id : undefined
      const projectId = resultId !== undefined ? pendingProjectIds.get(resultId) : undefined
      if (resultId !== undefined) pendingProjectIds.delete(resultId)
      if (frame.kind === 'tool_result' && this.isNativeToolResult(frame, customTools)) {
        nativeSideEffects = nativeSideEffects
          .then(async () => await this.handleNativeToolResult(frame, runOptions))
          .catch(error => console.warn('[rust-harness] Native tool result bridge failed:', error))
        // The native manage_todo_list result carries the full list; surface
        // it as the same todo_update stream event the Node handler emitted.
        if (stringValue(frame.name) === 'manage_todo_list') {
          const parsed = parseToolResult(frame.content)
          const items = parsed && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>).items
            : undefined
          if (Array.isArray(items)) emit({ type: 'todo_update', items })
        }
        // Rust web tools return structured JSON; re-emit them as the rich
        // stream events the renderer renders as WebSearch/WebFetch cards.
        for (const event of webToolResultEvents(stringValue(frame.name), frame.content, stringValue(frame.callId) || resultId)) {
          emit(event)
        }
        if (frame.isError !== true) {
          const codingEvents = codingEventsForToolResult(
            stringValue(frame.name),
            frame.content,
            codingStatus,
            codingDiff
          )
          if (codingEvents.status) {
            codingStatus = codingEvents.status
            emit({ type: 'coding_status', status: codingStatus })
          }
          if (codingEvents.diff) {
            codingDiff = codingEvents.diff
            emit({ type: 'coding_diff', diff: codingDiff })
          }
          if (codingModeEnabled) {
            const genericEvents = codingEventsForGenericFileResult(
              stringValue(frame.name),
              frame.content,
              codingStatus,
              codingDiff
            )
            if (genericEvents.status) {
              codingStatus = genericEvents.status
              emit({ type: 'coding_status', status: codingStatus })
            }
            if (genericEvents.diff) {
              codingDiff = genericEvents.diff
              emit({ type: 'coding_diff', diff: codingDiff })
            }
          }
        }
        // Publish the written file in the same activity before tool_end.
        if (frame.isError !== true) {
          for (const event of fileWritePreviewEvents(
            stringValue(frame.name),
            frame.content,
            runOptions,
            this.client.workspaceDir,
            projectId ? { project_id: projectId } : undefined
          )) {
            emit(event)
          }
        }
      }
      if (frame.kind === 'subagent_coding_result' && typeof frame.content === 'string') {
        // A delegated agent's file edit stays on its private stream; only these
        // change-bearing results are relayed so the main diff view includes it.
        const toolName = stringValue(frame.name)
        const source = typeof frame.taskId === 'string' && subagentRoot(frame.taskId) === frame.streamId ? frame.taskId : undefined
        codingModeEnabled = true
        const codingEvents = codingEventsForToolResult(
          toolName,
          frame.content,
          codingStatus,
          codingDiff, source
        )
        if (codingEvents.status) {
          codingStatus = codingEvents.status
          emit({ type: 'coding_status', status: codingStatus })
        }
        if (codingEvents.diff) {
          codingDiff = codingEvents.diff
          emit({ type: 'coding_diff', diff: codingDiff })
        }
        const genericEvents = codingEventsForGenericFileResult(
          toolName,
          frame.content,
          codingStatus,
          codingDiff, source
        )
        if (genericEvents.status) {
          codingStatus = genericEvents.status
          emit({ type: 'coding_status', status: codingStatus })
        }
        if (genericEvents.diff) {
          codingDiff = genericEvents.diff
          emit({ type: 'coding_diff', diff: codingDiff })
        }
        return
      }
      if (frame.kind === 'error') {
        streamError = new Error(String(frame.message || 'Rust harness error'))
        terminal = true
        wake?.()
        wake = null
        return
      }
      if (frame.kind === 'done') {
        streamWasAborted = frame.stopReason === 'aborted'
        terminal = true
        // Done closes the transport even on an incomplete answer. Surface
        // partial text, but keep these runs out of success logs and memory.
        const incomplete = incompleteResponseMessage(frame.stopReason)
        if (incomplete) {
          if (options?.teamSession?.root && options.teamSession.info.options.mode === 'team' &&
              (frame.stopReason === 'partial' || frame.stopReason === 'blocked')) {
            options.teamSession.finish('partial', textFromContent(assistantContent).trim() || incomplete)
          }
          streamError = new Error(incomplete)
          wake?.()
          wake = null
          return
        }
        // The IPC boundary already owns terminal rendering. Do not yield a
        // completed event and then throw an abort, or a failure event twice.
        if (streamWasAborted) {
          const cancelledStatus = codingStatusForCancelledRun(codingStatus)
          if (cancelledStatus && cancelledStatus !== codingStatus) {
            codingStatus = cancelledStatus
            emit({ type: 'coding_status', status: cancelledStatus })
          }
          wake?.()
          wake = null
          return
        }
        // Bot streams have no chat IPC owner. Settle before yielding done,
        // including when a foreground consumer immediately closes the iterator.
        if (owned) {
          owned.teamSession.finish('completed', textFromContent(assistantContent))
          if (owned.teamSession.partialReport) {
            streamError = new Error(incompleteResponseMessage('partial') || 'Incomplete team review')
            wake?.()
            wake = null
            return
          }
        }
      }
      const event = frameToStreamEvent(frame, assistantContent)
      if (event) emit(event)
    }
    const stopSession = () => {
      void this.client.stopSession(sessionId).catch(() => {})
    }
    const onAbort = () => {
      // A stalled transport may never acknowledge chat.abort or deliver done.
      // Release this iterator now and let the client drain the native session.
      if (!terminal) stopSession()
      terminal = true
      queue.length = 0
      wake?.()
      wake = null
    }
    options?.abortSignal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (options?.openTeam) {
        options.abortSignal?.throwIfAborted()
        owned = options.openTeam(sessionId)
        options = { ...options, ...owned }
      }
      const chatOptions: RustChatOptions = {
        subagents: options?.subagents,
        localTeam: options?.localTeam,
        subagentTools: (childId, signal) => this.createElectronHostToolRegistrations({
          ...runOptions, sessionId: childId, abortSignal: signal,
          subagentNestingDepth: childId.includes(':subagent:2:') ? 2 : 1,
          hostSessionId: runOptions.hostSessionId ?? sessionId,
          hostConversationId: runOptions.hostConversationId ?? conversationId
        }),
        providerId: effectiveConfig.providerId,
        model: effectiveConfig.model,
        agentId: options?.agentId || undefined,
        hostConversationId: options?.hostConversationId,
        abortSignal: options?.abortSignal,
        authMode: options?.getAuthMode?.() || options?.authMode,
        localChat: options?.localChat,
        approvalIntent: options?.approvalIntent,
        history,
        sideChat: options?.sideChat,
        contentParts: pending.content,
        systemPromptSections,
        activeSurface: options?.activeSurface,
        activeMcpSkillIds: mergeStrings(options?.inheritActiveSkills === false ? undefined : this.activeMcpSkillIds, options?.activeMcpSkillIds),
        activeSkillContents: mergeStrings(options?.inheritActiveSkills === false ? undefined : this.activeSkillContents, options?.activeSkillContents),
        allowedToolNames,
        deniedToolNames,
        customTools,
        workspaceRoot: options?.workspaceRoot,
        additionalWorkspaceRoots: options?.additionalWorkspaceRoots,
        readOnlyWorkspaceRoots: options?.readOnlyWorkspaceRoots,
        documentPaths: options?.documentPaths,
        targetProjectId: options?.targetProjectId === undefined ? this.defaultTargetProjectId : options.targetProjectId,
        codingMode: codingModeEnabled,
        memoryScopes: options?.memoryScopes,
        memoryQuery: options?.memoryQuery ?? textFromContent(pending.content),
        completeMemoryTurn: options?.completeMemoryTurn === true,
        folderMemory: options?.folderMemory === true,
        memoryEmbedding: options?.memoryEmbedding,
        allowedMcpServerIds: options?.allowedMcpServerIds,
        enableThinking: effectiveConfig.enableThinking,
        reasoningEffort: effectiveConfig.reasoningEffort,
        persistentReasoning: options?.persistentReasoning,
        temperature: effectiveConfig.temperature,
        budgetLimit: this.budgetLimit,
        computerUseEnabled: options?.computerUseEnabled === true,
        crossConversationRecall: options?.crossConversationRecall === true,
        allowedProjectIds: options?.allowedProjectIds,
        autoApprovePermissions: options?.autoApprovePermissions === true
      }
      // MCP/tool discovery above can await for a while. Re-check immediately
      // before handing the prompt to Rust so a stop during preparation never
      // becomes a late, billable chat.send request.
      if (options?.abortSignal?.aborted) {
        throw abortError(options.abortSignal)
      }
      await waitWithAbort(options?.abortSignal, () =>
        this.client.chatStream(sessionId, conversationId, textFromContent(pending.content), chatOptions, onFrame))
      started = true

      while (!terminal || queue.length > 0) {
        while (queue.length > 0) {
          yield queue.shift()!
        }
        if (terminal) break
        await new Promise<void>((resolve) => {
          if (terminal || queue.length > 0) {
            resolve()
            return
          }
          wake = resolve
        })
      }
      if (options?.abortSignal?.aborted) throw abortError(options.abortSignal)
      if (streamWasAborted) throw new Error(USER_ABORT_MESSAGE)
      if (streamError) throw streamError
      await waitWithAbort(options?.abortSignal, () => nativeSideEffects)
      if (providerCallId) {
        options?.aiLogger?.logProviderCallSuccess(providerCallId, {
          message: { role: 'assistant', content: assistantContent }
        })
      }
    } catch (error) {
      if (providerCallId) {
        options?.aiLogger?.logProviderCallFailure(providerCallId, error instanceof Error ? error : new Error(String(error)))
      }
      throw error
    } finally {
      options?.abortSignal?.removeEventListener('abort', onAbort)
      // A consumer may break out of for-await while the harness still emits
      // frames. Do not enqueue for an abandoned iterator or cancel a different
      // run when startup rejected a duplicate session ID.
      const abandoned = started && !terminal && !options?.abortSignal?.aborted
      terminal = true
      queue.length = 0
      pendingProjectIds.clear()
      if (abandoned) stopSession()
      owned?.teamSession.finish(options?.abortSignal?.aborted || streamWasAborted ? 'stopped' : abandoned ? 'interrupted' : 'failed')
    }
  }

  getAvailableTools (): ToolDefinition[] {
    // Rust remains the execution authority for the loop. Host-only tools are
    // intentionally replaced with Electron's exact public definitions so the
    // catalog shown to the renderer matches the handler that will run.
    const byName = new Map<string, ToolDefinition>()
    for (const tool of this.client.getAvailableTools()) {
      byName.set(tool.name, {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        electronNative: tool.electronNative === true
      })
    }
    for (const tool of this.electronTools.getToolDefinitions()) {
      if (!byName.get(tool.name)?.electronNative) byName.set(tool.name, tool)
    }
    return Array.from(byName.values())
  }

  setTargetProjectId (projectId: string | null): void {
    this.defaultTargetProjectId = projectId
  }

  setActiveSkills (contents: string[], remoteIds: string[] = []): void {
    this.activeMcpSkillIds = mergeStrings(remoteIds)
    this.activeSkillContents = mergeStrings(contents)
  }

  configure (config: AIConfigInput): void {
    this.baseConfig = { ...this.baseConfig, ...config }
  }

  setCustomModelPricing (pricing: Record<string, { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number }>): void {
    this.customModelPricing = { ...pricing }
    this.client.setModelPricing(this.customModelPricing)
  }

  setBudgetLimit (limit: number | null): void {
    this.budgetLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : null
  }

  private async collectCustomTools (options?: AIRequestOptions): Promise<RustCustomToolRegistration[]> {
    const nativeNames = this.nativeToolNames()
    const rustNativeNames = new Set(this.client.getAvailableTools()
      .filter(tool => tool.electronNative === true)
      .map(tool => tool.name.trim())
      .filter(Boolean))
    // Frozen Electron host tools deliberately override same-name compatibility
    // implementations. Rust keeps native and dynamically discovered MCP tools.
    const hostFallbacks = this.createElectronHostToolRegistrations(options)
    const registered: RustCustomToolRegistration[] = [
      ...hostFallbacks,
      ...(options?.customTools || []).map(tool => hostApprovalPrompt(tool.definition.name)
        ? this.electronTools.createExternalRegistration(options ?? {}, tool)
        : toRustCustomTool(tool))
    ]
    const unique = new Map<string, RustCustomToolRegistration>()
    for (const tool of registered) {
      const name = tool.definition?.name?.trim()
      const isHostOverride = tool.domain === 'electron_host_override'
      // `electronNative` is an ownership declaration, not just discovery
      // metadata. Even a caller-supplied host override cannot shadow it.
      if (!name || rustNativeNames.has(name) || (!isHostOverride && nativeNames.has(name)) || unique.has(name)) continue
      unique.set(name, tool)
    }
    return Array.from(unique.values())
  }

  /**
   * Build a fresh Electron handler set for one Rust-owned agent stream.
   * Native group members call this lazily per child stream so mutable Node
   * handler state (read tracking, created project, todos, and active skills)
   * cannot leak from one member to another.
   */
  createElectronHostToolRegistrations (options: AIRequestOptions = {}): RustCustomToolRegistration[] {
    // The registry excludes Rust-native descriptors. Dynamic MCP tools
    // can appear after initialization, so also exclude them by namespace.
    return this.electronTools.createRegistrations(options)
      .filter(tool => !tool.definition.name.startsWith('mcp__'))
  }

  private nativeToolNames (): Set<string> {
    return new Set(this.client.getAvailableTools()
      .map(tool => tool.name.trim())
      .filter(Boolean))
  }

  private isNativeToolResult (frame: RustEventFrame, customTools: RustCustomToolRegistration[]): boolean {
    const name = stringValue(frame.name)
    if (!name || !this.nativeToolNames().has(name)) return false
    return !customTools.some(tool => tool.definition.name === name && tool.domain === 'electron_host_override')
  }

  private async handleNativeToolResult (frame: RustEventFrame, context: AIRequestOptions = {}): Promise<void> {
    const name = stringValue(frame.name)
    if (!name || frame.isError === true) return
    const result = parseToolResult(frame.content)
    // Rust image tools persist to the Rust-owned gallery. The Electron shell
    // only broadcasts the resulting UI invalidation through onNativeToolResult.
    await this.onNativeToolResult?.(name, result, context)
  }
}

function toRustCustomTool (tool: CustomToolRegistration): RustCustomToolRegistration {
  return {
    definition: tool.definition,
    domain: tool.domain,
    handler: async (args, onProgress?: RustProgressCallback) => {
      const progress = onProgress
        ? ((stage: string, detail?: string) => onProgress(stage, detail)) as ProgressCallback
        : undefined
      return await tool.handler(args, progress)
    }
  }
}

function findPendingUserMessage (messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'user') return index
  }
  return -1
}

function textFromContent (content: MessageContent): string {
  if (typeof content === 'string') return content
  return content
    .filter(part => part.type === 'text')
    .map(part => part.type === 'text' ? part.text : '')
    .filter(Boolean)
    .join('\n')
}

function mergeStrings (...collections: Array<string[] | undefined>): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const collection of collections) {
    for (const value of collection || []) {
      const normalized = value.trim()
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

function intersectAllowedTools (parent?: string[], child?: string[]): string[] | undefined {
  const parentNames = mergeStrings(parent)
  const childNames = mergeStrings(child)
  if (parentNames.length === 0) return childNames.length > 0 ? childNames : undefined
  if (childNames.length === 0) return parentNames
  const childSet = new Set(childNames)
  const intersection = parentNames.filter(name => childSet.has(name))
  return intersection.length > 0 ? intersection : ['__blocked_subagent_tools__']
}


function abortError (signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('AI request aborted.')
}

function stringValue (value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseToolResult (content: unknown): unknown {
  if (typeof content !== 'string') return content
  try {
    return JSON.parse(content)
  } catch {
    return content
  }
}

/**
 * The model owns the final work-mode decision. `select_work_mode` is the
 * explicit signal; creating a project or calling a coding tool is the implicit
 * fallback for models that skip the mode call. Generic file writes stay in the
 * normal flow so a simple text edit cannot accidentally arm the coding gate.
 */
export function shouldActivateCodingMode (name: string, args: unknown): boolean {
  if (!name) return false
  if (name === 'select_work_mode') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false
    const mode = (args as Record<string, unknown>).mode
    return typeof mode === 'string' && mode.trim().toLowerCase() === 'coding'
  }
  return name === 'create_project' ||
    name === 'upgrade_project' ||
    name.startsWith('coding_')
}

function codingStatusForModeActivation (previous: CodingStatus | null): CodingStatus {
  const base = previous ?? emptyCodingStatus()
  return {
    ...base,
    phase: 'plan',
    updatedAt: Date.now()
  }
}

const CODING_TOOL_NAMES = new Set([
  'coding_edit',
  'coding_apply',
  'coding_verify',
  'coding_diagnose'
])

function isCodingToolName (name: string): boolean {
  return CODING_TOOL_NAMES.has(name)
}

function codingPhaseForTool (name: string): CodingStatus['phase'] {
  if (name === 'coding_verify') return 'verify'
  if (name === 'coding_diagnose') return 'diagnose'
  if (name === 'coding_edit' || name === 'coding_apply') return 'edit'
  return 'idle'
}

function emptyCodingStatus (): CodingStatus {
  return {
    phase: 'idle',
    repairRound: 0,
    verificationAttempts: 0,
    changedFiles: [],
    commands: [],
    diagnostics: [],
    dependencyIssues: [],
    repairInstructions: [],
    updatedAt: Date.now()
  }
}

function codingStatusForToolStart (previous: CodingStatus | null, name: string): CodingStatus {
  const base = previous ?? emptyCodingStatus()
  return {
    ...base,
    phase: codingPhaseForTool(name),
    updatedAt: Date.now()
  }
}

interface CodingToolResultEvents {
  status: CodingStatus | null
  diff: CodingDiffState | null
}

export function codingEventsForToolResult (
  name: string,
  content: unknown,
  previousStatus: CodingStatus | null,
  previousDiff: CodingDiffState | null,
  sourceTaskId?: string
): CodingToolResultEvents {
  if (!isCodingToolName(name)) return { status: null, diff: null }
  const parsed = asRecord(parseToolResult(content))
  if (!parsed) return { status: null, diff: null }
  const base = previousStatus ?? emptyCodingStatus()

  if (name === 'coding_edit' || name === 'coding_apply') {
    const changedFiles = codingChangedFiles(parsed)
    return {
      status: {
        ...base,
        phase: 'edit',
        changedFiles: uniqueStrings([...base.changedFiles, ...changedFiles]),
        updatedAt: Date.now()
      },
      diff: codingDiffFromResult(name, parsed, previousDiff, sourceTaskId)
    }
  }

  if (name === 'coding_verify') {
    const passed = parsed.passed === true
    const diagnostics = normalizeCodingDiagnostics(parsed.diagnostics)
    const commands = normalizeCodingCommands(parsed.outcomes)
    return {
      status: {
        ...base,
        phase: passed ? 'complete' : 'diagnose',
        verificationAttempts: base.verificationAttempts + 1,
        commands,
        diagnostics,
        stopReason: passed ? 'verificationPassed' : 'verificationFailed',
        updatedAt: Date.now()
      },
      diff: null
    }
  }

  const diagnosis = asRecord(parsed.diagnosis)
  const dependency = asRecord(parsed.dependency)
  const repair = asRecord(parsed.repair)
  const diagnostics = normalizeDiagnosisMatches(diagnosis)
  const dependencyIssues = normalizeDependencyIssues(dependency)
  const repairInstructions = uniqueStrings([
    ...stringArray(repair?.instructions),
    ...stringArray(diagnosis?.repairInstructions)
  ])
  const stopReason = stringValue(repair?.stopReason) || undefined
  const shouldRetry = repair?.shouldRetry === true
  return {
    status: {
      ...base,
      phase: shouldRetry ? 'repair' : (stopReason ? 'blocked' : 'diagnose'),
      diagnostics: diagnostics.length > 0 ? diagnostics : base.diagnostics,
      dependencyIssues,
      repairInstructions,
      stopReason,
      summary: stringValue(diagnosis?.summary) || base.summary,
      updatedAt: Date.now()
    },
    diff: null
  }
}

const GENERIC_FILE_WRITE_OPERATIONS = new Map<string, string>([
  ['write_workspace_file', 'write'],
  ['edit_workspace_file', 'edit'],
  ['patch_workspace_file', 'patch'],
  ['write_project_file', 'write'],
  ['edit_project_file', 'edit'],
  ['patch_project_file', 'patch']
])

export function codingEventsForGenericFileResult (
  name: string,
  content: unknown,
  previousStatus: CodingStatus | null,
  previousDiff: CodingDiffState | null,
  sourceTaskId?: string
): CodingToolResultEvents {
  const operation = GENERIC_FILE_WRITE_OPERATIONS.get(name)
  if (!operation) return { status: null, diff: null }
  const parsed = asRecord(parseToolResult(content))
  if (!parsed) return { status: null, diff: null }
  const filePath = stringValue(parsed.file_path)
  if (!filePath) return { status: null, diff: null }
  const base = previousStatus ?? emptyCodingStatus()
  const status: CodingStatus = {
    ...base,
    phase: 'edit',
    changedFiles: uniqueStrings([...base.changedFiles, filePath]),
    updatedAt: Date.now()
  }
  const before = typeof parsed.before_content === 'string' ? parsed.before_content : null
  const after = typeof parsed.after_content === 'string' ? parsed.after_content : null
  if (parsed.content_truncated === true || before === null || after === null) {
    return { status, diff: null }
  }
  const next: CodingDiffState = previousDiff
    ? { files: previousDiff.files.map(file => ({ ...file, changes: [...file.changes] })), updatedAt: Date.now() }
    : { files: [], updatedAt: Date.now() }
  const file = { filePath, ...(sourceTaskId ? { sourceTaskId } : {}), operationCount: 1, changes: [{ operation, before, after }] }
  const index = next.files.findIndex(entry => entry.filePath === filePath)
  if (index >= 0) next.files[index] = file
  else next.files.push(file)
  return { status, diff: next }
}

function codingChangedFiles (parsed: Record<string, unknown>): string[] {
  const direct = stringValue(parsed.filePath)
  if (direct) return [direct]
  const results = Array.isArray(parsed.results) ? parsed.results : []
  return uniqueStrings(
    results
      .map(entry => stringValue(asRecord(entry)?.filePath))
      .filter(Boolean)
  )
}

function codingDiffFromResult (
  name: string,
  parsed: Record<string, unknown>,
  previous: CodingDiffState | null,
  sourceTaskId?: string
): CodingDiffState {
  const next: CodingDiffState = previous
    ? { files: previous.files.map(file => ({ ...file, changes: [...file.changes] })), updatedAt: Date.now() }
    : { files: [], updatedAt: Date.now() }

  const upsert = (filePath: string, operationCount: number, changes: CodingDiffState['files'][number]['changes']): void => {
    if (!filePath) return
    const index = next.files.findIndex(file => file.filePath === filePath)
    const file = { filePath, operationCount, changes, ...(sourceTaskId ? { sourceTaskId } : {}) }
    if (index >= 0) next.files[index] = file
    else next.files.push(file)
  }

  if (name === 'coding_edit') {
    const filePath = stringValue(parsed.filePath)
    const before = typeof parsed.before === 'string' ? parsed.before : ''
    const after = typeof parsed.after === 'string' ? parsed.after : ''
    const range = asRecord(parsed.byteRange)
    upsert(filePath, 1, [{
      operation: stringValue(parsed.operation) || 'replace',
      before,
      after,
      ...(typeof range?.start === 'number' ? { startByte: range.start } : {}),
      ...(typeof range?.end === 'number' ? { endByte: range.end } : {})
    }])
    return next
  }

  const results = Array.isArray(parsed.results) ? parsed.results : []
  for (const entry of results) {
    const result = asRecord(entry)
    if (!result) continue
    const filePath = stringValue(result.filePath)
    const changes = Array.isArray(result.changes)
      ? result.changes
          .map(change => asRecord(change))
          .filter((change): change is Record<string, unknown> => Boolean(change))
          .map(change => ({
            operation: stringValue(change.operation) || 'replace',
            before: typeof change.before === 'string' ? change.before : '',
            after: typeof change.after === 'string' ? change.after : '',
            ...(typeof change.startByte === 'number' ? { startByte: change.startByte } : {}),
            ...(typeof change.endByte === 'number' ? { endByte: change.endByte } : {})
          }))
      : []
    upsert(filePath, Number(result.operationCount) || changes.length, changes)
  }
  return next
}

function normalizeCodingDiagnostics (value: unknown): CodingStatus['diagnostics'] {
  if (!Array.isArray(value)) return []
  return value
    .map(entry => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map(entry => ({
      severity: codingSeverity(entry.severity),
      message: stringValue(entry.message),
      ...(stringValue(entry.code) ? { code: stringValue(entry.code) } : {}),
      ...(stringValue(entry.file) ? { file: stringValue(entry.file) } : {}),
      ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
      ...(typeof entry.column === 'number' ? { column: entry.column } : {}),
      ...(typeof entry.confidence === 'number' ? { confidence: entry.confidence } : {}),
      ...(typeof entry.raw === 'string' ? { raw: entry.raw } : {})
    }))
    .filter(diagnostic => diagnostic.message.length > 0)
}

function normalizeDiagnosisMatches (diagnosis: Record<string, unknown> | null): CodingStatus['diagnostics'] {
  const matches = Array.isArray(diagnosis?.matches) ? diagnosis.matches : []
  return matches
    .map(entry => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map(entry => {
      const files = stringArray(entry.files)
      const patternId = stringValue(entry.patternId)
      const hint = stringValue(entry.fixHint)
      return {
        severity: 'error' as const,
        message: hint || patternId || 'Verification failure',
        ...(patternId ? { code: patternId } : {}),
        ...(files[0] ? { file: files[0] } : {}),
        ...(typeof entry.confidence === 'number' ? { confidence: entry.confidence } : {})
      }
    })
}

function normalizeDependencyIssues (dependency: Record<string, unknown> | null): CodingStatus['dependencyIssues'] {
  const issues = Array.isArray(dependency?.issues) ? dependency.issues : []
  return issues
    .map(entry => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map(entry => {
      const fix = asRecord(entry.suggestedFix)
      return {
        kind: stringValue(entry.kind) || 'unknown',
        ...(stringValue(entry.package) ? { package: stringValue(entry.package) } : {}),
        message: stringValue(entry.message),
        ...(stringValue(fix?.command) ? { command: stringValue(fix?.command) } : {})
      }
    })
    .filter(issue => issue.message.length > 0)
}

function normalizeCodingCommands (value: unknown): CodingStatus['commands'] {
  if (!Array.isArray(value)) return []
  return value
    .map(entry => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map(entry => ({
      kind: stringValue(entry.kind) || 'custom',
      program: stringValue(entry.program) || '',
      args: stringArray(entry.args),
      ...(typeof entry.exitCode === 'number' ? { exitCode: entry.exitCode } : {}),
      timedOut: entry.timedOut === true,
      cancelled: entry.cancelled === true,
      durationMs: typeof entry.durationMs === 'number' ? entry.durationMs : 0,
      ...(typeof entry.stdout === 'string' ? { stdout: entry.stdout } : {}),
      ...(typeof entry.stderr === 'string' ? { stderr: entry.stderr } : {})
    }))
}

function codingSeverity (value: unknown): CodingStatus['diagnostics'][number]['severity'] {
  const severity = stringValue(value).toLowerCase()
  if (severity === 'error') return 'error'
  if (severity === 'info') return 'info'
  return 'warning'
}

function asRecord (value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stringArray (value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function uniqueStrings (values: string[]): string[] {
  return Array.from(new Set(values.filter(value => value.length > 0)))
}

const WEB_SEARCH_CARD_RESULT_LIMIT = 10

/**
 * Map native Rust web tool results onto the rich stream events the renderer
 * turns into WebSearch/WebFetch blocks. Returns [] for anything that is not a
 * recognized web tool payload so unknown shapes degrade to plain tool runs.
 * Exported for tests.
 */
export function webToolResultEvents (toolName: string, content: unknown, callId?: string): StreamEvent[] {
  if (toolName !== 'web_search' && toolName !== 'web_fetch' && toolName !== 'fetch_webpage') return []
  const parsed = parseToolResult(content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const record = parsed as Record<string, unknown>
  if (toolName === 'web_search') {
    const rawResults = Array.isArray(record.results) ? record.results : []
    return [{
      type: 'web_search_result',
      ...(callId ? { callId } : {}),
      query: typeof record.query === 'string' ? record.query : '',
      engine: typeof record.engine === 'string' ? record.engine : 'web',
      ...(rawResults.length === 0 && (record.access === 'blocked' || record.access === 'degraded')
        ? { access: record.access }
        : {}),
      results: rawResults
        .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
        .slice(0, WEB_SEARCH_CARD_RESULT_LIMIT)
        .map((entry, index) => ({
          rank: typeof entry.rank === 'number' ? entry.rank : index + 1,
          title: typeof entry.title === 'string' ? entry.title : '',
          url: typeof entry.url === 'string' ? entry.url : '',
          snippet: typeof entry.snippet === 'string' ? entry.snippet : '',
          source: typeof entry.source === 'string' ? entry.source : '',
          ...(typeof entry.published_at === 'string' ? { published_at: entry.published_at } : {})
        }))
    }]
  }
  const entries = toolName === 'fetch_webpage'
    ? (Array.isArray(record.results) ? record.results : [])
    : [record]
  const query = typeof record.query === 'string' ? record.query : undefined
  const events: StreamEvent[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const recordEntry = entry as Record<string, unknown>
    if (typeof recordEntry.url !== 'string' || typeof recordEntry.content !== 'string') continue
    events.push({
      type: 'web_fetch_result',
      ...(callId ? { callId } : {}),
      ...(query !== undefined ? { query } : {}),
      result: recordEntry as unknown as Extract<StreamEvent, { type: 'web_fetch_result' }>['result']
    })
  }
  return events
}

const FILE_WRITE_PREVIEW_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'patch_file',
  'doc_write',
  'local_write_file',
  ...GENERIC_FILE_WRITE_OPERATIONS.keys()
])

/**
 * Native write tools complete atomically inside Rust, so there is no streaming
 * write phase. Map each successful write-style result onto the same
 * file_preview event pair the renderer renders as a written-file card.
 * Mirror each tool's Rust path resolution. A same-named file elsewhere
 * must never become the preview target when the original goes missing.
 */
export function fileWritePreviewEvents (
  toolName: string,
  content: unknown,
  context: AIRequestOptions,
  harnessWorkspace: string,
  toolArgs?: Record<string, unknown>
): StreamEvent[] {
  if (!FILE_WRITE_PREVIEW_TOOL_NAMES.has(toolName)) return []
  const record = asRecord(parseToolResult(content))
  if (!record || record.success === false || record.written === false) return []
  const rawPath = stringValue(record.file_path) || stringValue(record.path)
  if (!rawPath || rawPath.includes('\0')) return []

  let filePath = path.normalize(rawPath)
  if (!path.isAbsolute(rawPath)) {
    let root = stringValue(harnessWorkspace)
    if (toolName.endsWith('_workspace_file')) {
      // Rust requires absolute paths for additional folders. If a folder
      // was bound mid-run, let the renderer resolve the relative path.
      root = stringValue(context.workspaceRoot)
    } else if (toolName.endsWith('_project_file')) {
      const projectId = stringValue(toolArgs?.project_id) || stringValue(context.targetProjectId)
      if (!root || !projectId) return []
      root = path.join(root, projectId)
    }
    if (root) filePath = path.join(root, rawPath)
  }
  return [
    { type: 'file_preview_start', filePath },
    { type: 'file_preview_end', filePath, lineCount: 0, added: 0, removed: 0 }
  ]
}

function positiveInteger (value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

function normalizeAssistantParts (value: unknown): ChatContentPart[] {
  if (!Array.isArray(value)) return []
  const parts: ChatContentPart[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const part = raw as Record<string, unknown>
    if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
      parts.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type === 'thinking' && typeof part.thinking === 'string' && typeof part.signature === 'string') {
      parts.push({ type: 'thinking', thinking: part.thinking, signature: part.signature })
      continue
    }
    if (part.type === 'redacted_thinking' && typeof part.data === 'string') {
      parts.push({ type: 'redacted_thinking', data: part.data })
      continue
    }
    if (part.type === 'image_url') {
      const image = part.image_url ?? part.imageUrl
      if (!image || typeof image !== 'object') continue
      const url = (image as Record<string, unknown>).url
      if (typeof url === 'string' && url.length > 0) {
        parts.push({ type: 'image_url', image_url: { url } })
      }
    }
  }
  return parts
}

function frameToStreamEvent (frame: RustEventFrame, assistantContent: MessageContent): StreamEvent | null {
  switch (frame.kind) {
    case 'subagent_update':
      if (typeof frame.callId !== 'string' || !isSubagentProgress(frame.task) ||
          subagentRoot(frame.task.taskId) !== frame.streamId) return null
      return { type: 'subagent_update', task: frame.task, callId: frame.callId, seq: frame.seq }
    case 'subagent_todo_update': {
      const items = todoItemsFromFrame(frame.items)
      const taskId = typeof frame.taskId === 'string' && subagentRoot(frame.taskId) === frame.streamId ? frame.taskId : undefined
      return items ? { type: 'todo_update', items, ...(taskId ? { taskId } : {}) } : null
    }
    case 'steered':
      return typeof frame.content === 'string' ? { type: 'steered', content: frame.content } : null
    case 'delta':
      return typeof frame.text === 'string' ? { type: 'token', content: frame.text } : null
    case 'thinking_delta':
      return typeof frame.text === 'string' ? { type: 'thinking', content: frame.text } : null
    case 'reset':
      // Rust emits this before a provider-stream retry. Preserve Node's
      // renderer contract so partial token/thinking buffers are discarded.
      return { type: 'reset' }
    case 'tool_call':
    case 'tool_result':
      return toolRunEventFromFrame(frame)
    case 'usage':
      return {
        type: 'cost_update',
        totalCost: nonNegativeNumber(frame.totalCost),
        inputTokens: positiveInteger(frame.totalInputTokens),
        outputTokens: positiveInteger(frame.totalOutputTokens)
      }
    case 'permission_request':
      // The authorization card already records the safe action title in the
      // active tool's progress. Older app-servers also send literal input here.
      if (commandTools.includes(stringValue(frame.toolName).toLowerCase()) || commandStatusTools.includes(stringValue(frame.toolName))) return null
      if (frame.windowsElevation === true || isComputerTool(frame.toolName) || generatedMediaKind(stringValue(frame.toolName))) return null
      return {
        type: 'progress',
        stage: 'permission',
        detail: `${String(frame.toolName || '')}: ${String(frame.argsSummary || '')}`
      }
    case 'reasoning_fallback':
      return { type: 'progress', stage: 'reasoning_fallback' }
    case 'notice':
      return { type: 'progress', stage: 'notice', detail: typeof frame.text === 'string' ? frame.text : undefined }
    case 'progress':
      if (frame.stage === '__electron_progress__' && typeof frame.detail === 'string') {
        try {
          const event = JSON.parse(frame.detail) as StreamEvent
          if (event && typeof event === 'object' && 'type' in event) return event
        } catch {
          // Fall back to a normal progress row below.
        }
      }
      return { type: 'progress', stage: typeof frame.stage === 'string' ? frame.stage : 'tool', detail: typeof frame.detail === 'string' ? frame.detail : undefined }
    case 'done':
      return { type: 'done', message: { role: 'assistant', content: assistantContent } }
    case 'error':
      return { type: 'error', error: String(frame.message || 'Rust harness error') }
    default:
      return null
  }
}

function incompleteResponseMessage (reason: unknown): string | undefined {
  switch (reason) {
    case 'length':
    case 'max_tokens': return t('chatUi.incompleteOutputLimit')
    case 'content_filter': return t('chatUi.incompleteFiltered')
    case 'budget_exceeded': return t('chatUi.incompleteBudget')
    case 'partial': return t('chatUi.incompletePartial')
    case 'blocked': return t('chatUi.incompleteBlocked')
    case 'max_duration':
    case 'reasoning_deadline_exceeded': return t('chatUi.incompleteTimeout')
    default: return undefined
  }
}

function todoItemsFromFrame (value: unknown): Array<{ id: number; title: string; status: 'not-started' | 'in-progress' | 'completed' }> | null {
  if (!Array.isArray(value)) return null
  const items: Array<{ id: number; title: string; status: 'not-started' | 'in-progress' | 'completed' }> = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const record = entry as Record<string, unknown>
    const status = record.status
    if (typeof record.id !== 'number' || !Number.isFinite(record.id) ||
        typeof record.title !== 'string' || record.title.trim().length === 0 ||
        (status !== 'not-started' && status !== 'in-progress' && status !== 'completed')) {
      return null
    }
    items.push({ id: record.id, title: record.title, status })
  }
  return items
}

function nonNegativeNumber (value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number >= 0 ? number : 0
}

function isProgressEvent (event: StreamEvent): event is ProgressEvent {
  return event.type === 'todo_update' ||
    event.type === 'file_preview_start' ||
    event.type === 'file_preview_end' ||
    event.type === 'web_search_result' ||
    event.type === 'web_fetch_result'
}
