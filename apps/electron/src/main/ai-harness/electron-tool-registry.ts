import type { BrowserWindow } from 'electron'
import { hostApprovalPrompt, PermissionEngine } from '../ai-host/agent/permissions/permission-engine.js'
import { registerAllTools, type ToolServices } from '../ai-host/agent/tools/index.js'
import type { AIExecutionAuthMode } from '../settings/settings-store.js'
import type { RustCustomToolRegistration, RustProgressCallback } from '../../../electron/main-process/rust-harness-client.js'
import type {
  AIRequestOptions,
  CustomToolRegistration,
  ProgressCallback,
  ProgressEvent
} from './types.js'
import type { ToolDefinition } from './contracts.js'

export interface ElectronToolRegistryServices extends Omit<ToolServices, 'workspaceRoot' | 'setRunWorkspaceRoot'> {
  getMainWindow?: () => BrowserWindow | null
  updateRunWorkspaceRoot?: (target: { sessionId?: string; conversationId?: string }, rootPath: string) => Promise<boolean>
}

export interface ElectronToolRunContext extends AIRequestOptions {
  activeSkillContents?: string[]
}

export interface ElectronToolRegistryOptions {
  services: ElectronToolRegistryServices
  /** Native Rust descriptors, used to validate Agent Workspace tool policies. */
  getNativeToolDefinitions: () => ToolDefinition[]
}

interface RegisteredTool {
  definition: ToolDefinition
  handler: (args: Record<string, unknown>, onProgress?: ProgressCallback, authorizedByHarness?: boolean) => Promise<unknown>
}

function registration (tool: RegisteredTool, context: ElectronToolRunContext, domain: RustCustomToolRegistration['domain']): RustCustomToolRegistration {
  const result: RustCustomToolRegistration = {
    definition: tool.definition,
    domain,
    permission: 'allow',
    handler: (args, progress) => tool.handler(args, toElectronProgress(progress))
  }
  // This callback never enters a descriptor or the tool arguments. A direct
  // call to handler still goes through the original host permission checks.
  if (!context.subagentNestingDepth && hostApprovalPrompt(tool.definition.name)) {
    result.afterApproval = (args, progress) => tool.handler(args, toElectronProgress(progress), true)
  }
  return result
}

interface AgentShim {
  sessionState: {
    createdProjectId: string | null
    targetProjectId: string | null
    authMode: AIExecutionAuthMode
    conversationId?: string
    sessionId?: string
    workspaceRoot?: string | null
  }
  registerTool: (name: string, definition: ToolDefinition, handler: RegisteredTool['handler']) => void
  getToolDefinitions: () => ToolDefinition[]
  getEffectiveAuthMode: () => AIExecutionAuthMode
  getAbortSignal: () => AbortSignal | undefined
}

/**
 * Reuses Electron's domain handlers while keeping provider calls, tool-loop
 * control and cancellation in Rust. Every descriptor
 * emitted here is explicitly marked as an Electron host override by the
 * facade, so a Rust builtin cannot be shadowed accidentally by an MCP tool.
 */
export class ElectronToolRegistry {
  private readonly services: ElectronToolRegistryServices
  private readonly getNativeToolDefinitions: () => ToolDefinition[]

  constructor (options: ElectronToolRegistryOptions) {
    this.services = options.services
    this.getNativeToolDefinitions = options.getNativeToolDefinitions
  }

  getToolDefinitions (): ToolDefinition[] {
    // Definition discovery is a canonical catalog, independent of whether the
    // current conversation has selected a folder workspace. Handler discovery
    // below still uses the real run context and therefore remains conditional.
    return this.collect({
      subagentNestingDepth: 0,
      workspaceRoot: '/__worldbase_tool_catalog__'
    }, false)
      .map(tool => tool.definition)
  }

  createRegistrations (context: ElectronToolRunContext): RustCustomToolRegistration[] {
    return this.collect(context, true).map(tool => registration(tool, context, 'electron_host_override'))
  }

  /**
   * Register a service-specific Electron tool outside `registerAllTools`.
   * MCP discovery is asynchronous and therefore happens in the Rust facade,
   * but its handler must still pass through the same permission and logging
   * policy as the normal Electron tool catalog.
   */
  createExternalRegistration (
    context: ElectronToolRunContext,
    tool: CustomToolRegistration
  ): RustCustomToolRegistration {
    const sessionState: AgentShim['sessionState'] = {
      createdProjectId: null,
      targetProjectId: context.targetProjectId ?? null,
      authMode: this.resolveAuthMode(context),
      conversationId: context.hostConversationId ?? context.conversationId,
      sessionId: context.hostSessionId ?? context.sessionId,
      workspaceRoot: context.workspaceRoot ?? null
    }
    const handler = this.withElectronPermission(
      tool.definition.name,
      tool.handler,
      context,
      sessionState
    )
    return registration({ definition: tool.definition, handler }, context, tool.domain || 'host')
  }

  private collect (context: ElectronToolRunContext, includeHandlers: boolean): RegisteredTool[] {
    const registered = new Map<string, RegisteredTool>()
    const sessionState: AgentShim['sessionState'] = {
      createdProjectId: null,
      targetProjectId: context.targetProjectId ?? null,
      authMode: this.resolveAuthMode(context),
      conversationId: context.hostConversationId ?? context.conversationId,
      sessionId: context.hostSessionId ?? context.sessionId,
      workspaceRoot: context.workspaceRoot ?? null
    }
    const getKnownToolDefinitions = () => this.mergeDefinitions(
      this.getNativeToolDefinitions(),
      Array.from(registered.values()).map(tool => tool.definition)
    )
    const agent: AgentShim = {
      sessionState,
      registerTool: (name, definition, handler) => {
        registered.set(name, { definition, handler })
      },
      getToolDefinitions: getKnownToolDefinitions,
      getEffectiveAuthMode: () => this.resolveAuthMode(context),
      getAbortSignal: () => context.abortSignal
    }

    // spawn_subagents is Rust-native: the harness's own subagent runtime owns
    // child runs, nesting limits, and parent cancellation. No host shim.
    const toolServices: ToolServices = {
      ...this.services,
      ensureTerminalSession: this.services.ensureTerminalSession
        ? (conversationId, cwd) => this.services.ensureTerminalSession!(conversationId, cwd, context.sessionId)
        : undefined,
      runPageAutomation: this.services.runPageAutomation
        ? (request, tabId, conversationId) => this.services.runPageAutomation!(request, tabId, conversationId, context.abortSignal)
        : undefined,
      get workspaceRoot () {
        return sessionState.workspaceRoot ?? null
      },
      conversationId: sessionState.conversationId || undefined,
      setRunWorkspaceRoot: this.services.updateRunWorkspaceRoot
        ? async (rootPath: string) => {
          const updated = await this.services.updateRunWorkspaceRoot!(
            { sessionId: sessionState.sessionId, conversationId: sessionState.conversationId },
            rootPath
          )
          if (updated) sessionState.workspaceRoot = rootPath
          return updated
        }
        : undefined
    }

    // `registerAllTools` is only a domain-tool registration function here.
    // The structural shim intentionally has no chat/provider execution path.
    registerAllTools(agent as never, toolServices)
    // Rust advertises the canonical Electron catalog even when an optional
    // Electron service is not present in the current process (for example a
    // headless test, a worker, or a partially initialized window).  Never let
    // that absence silently select Rust's compatibility implementation: the
    // desktop contract is still host-owned, so expose an explicit structured
    // error callback instead.  The Rust client supplies the negotiated
    // canonical descriptors; non-canonical Rust-only tools are not added here.
    if (includeHandlers) {
      for (const definition of this.getNativeToolDefinitions()) {
        const name = definition?.name?.trim()
        if (!name || name.startsWith('mcp__') || definition.electronNative === true) continue
        if (registered.has(name)) continue
        registered.set(name, {
          definition,
          handler: async () => ({
            error: `Electron host service unavailable for ${name}`
          })
        })
      }
    }

    const result: RegisteredTool[] = []
    const rustNativeNames = new Set(
      this.getNativeToolDefinitions()
        .filter(definition => definition.electronNative === true)
        .map(definition => definition.name)
    )
    for (const [name, tool] of registered) {
      if (includeHandlers && rustNativeNames.has(name)) continue
      result.push({
        definition: tool.definition,
        handler: includeHandlers
          ? this.withElectronPermission(name, tool.handler, context, sessionState)
          : tool.handler
      })
    }
    return result
  }

  private withElectronPermission (
    name: string,
    handler: RegisteredTool['handler'],
    context: ElectronToolRunContext,
    sessionState: AgentShim['sessionState']
  ): RegisteredTool['handler'] {
    const delegated = (context.subagentNestingDepth ?? 0) > 0
    const permissionEngine = new PermissionEngine({
      delegated,
      getMainWindow: this.services.getMainWindow,
      getSessionState: () => ({
        ...sessionState,
        authMode: this.resolveAuthMode(context)
      }),
      getAbortSignal: () => context.abortSignal
    })
    return async (args, onProgress, authorizedByHarness) => {
      const permission = await permissionEngine.check(name, args, authorizedByHarness)
      if (!permission.allowed) {
        if (delegated) return { error: 'Return this operation to the main agent. Do not retry or ask the user.', handoff: true }
        return { error: `Permission denied: ${permission.reason}` }
      }
      const startedAt = new Date().toISOString()
      try {
        const result = await handler(args, onProgress)
        context.aiLogger?.logToolExecution({
          name,
          rawArguments: JSON.stringify(args),
          parsedArguments: args,
          result,
          status: 'completed'
        })
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        context.aiLogger?.logToolExecution({
          name,
          rawArguments: JSON.stringify(args),
          parsedArguments: args,
          result: null,
          status: 'failed',
          error: message
        })
        context.aiLogger?.logError('tool', message, { name, startedAt })
        throw error
      }
    }
  }

  private resolveAuthMode (context: ElectronToolRunContext): AIExecutionAuthMode {
    const mode = context.getAuthMode?.() ?? context.authMode ?? 'strict'
    return mode === 'full' && (!context.localChat || context.sideChat || context.subagentNestingDepth) ? 'strict' : mode
  }

  private mergeDefinitions (...collections: ToolDefinition[][]): ToolDefinition[] {
    const byName = new Map<string, ToolDefinition>()
    for (const collection of collections) {
      for (const definition of collection) {
        if (definition?.name?.trim()) byName.set(definition.name, definition)
      }
    }
    return Array.from(byName.values())
  }
}

function toElectronProgress (progress?: RustProgressCallback): ProgressCallback | undefined {
  if (!progress) return undefined
  return ((stageOrEvent: string | ProgressEvent, detail?: string) => {
    if (typeof stageOrEvent === 'string') {
      progress(stageOrEvent, detail)
      return
    }
    // The stdio host callback only carries strings. Preserve rich Electron
    // progress rows through a namespaced JSON payload that the facade decodes.
    progress('__electron_progress__', JSON.stringify(stageOrEvent))
  }) as ProgressCallback
}
