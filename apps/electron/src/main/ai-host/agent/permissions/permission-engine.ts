import { automaticallyApproves } from '../../../../shared/conversation-metadata.js'
import type { BrowserWindow } from 'electron'
import type { SessionState } from '../agent-core.js'
import { requestUserAuth } from '../tools/user-auth.js'
import { t } from '../../../i18n/main-i18n.js'

/**
 * Permission decision for a tool invocation.
 */
export interface PermissionCheckResult {
  allowed: boolean
  reason: string
  askedUser: boolean
  rule?: PermissionRule
}

/**
 * A permission rule that can be configured by the user.
 */
export interface PermissionRule {
  /** Tool name, or '*' for all tools. */
  tool: string
  /** Optional argument-level pattern (e.g. a regex string for command matching). */
  argPattern?: string
  /** Which argument field the pattern applies to. */
  argField?: string
  /** Decision to apply when this rule matches. */
  decision: 'allow' | 'deny' | 'ask'
  /** Human-readable reason shown to the user. */
  reason?: string
}

/**
 * Context provided during permission checking.
 */
export interface PermissionContext {
  /** Subagent callbacks cannot open user prompts. */
  delegated?: boolean
  getMainWindow?: () => BrowserWindow | null
  getSessionState?: () => SessionState
  getAbortSignal?: () => AbortSignal | undefined
}

// Process launch, terminal writes, and native file tools must pass through
// Rust's canonical policy and sandbox. A host override, delegated registration,
// or even a wildcard allow rule cannot re-enable the old shell prefix parser.
const NATIVE_ONLY = new Set([
  'run_shell_command', 'run_project_command', 'run_workspace_command', 'local_run_command',
  'execute_command', 'shell', 'bash', 'read_active_terminal', 'write_active_terminal',
  'local_read_file', 'local_write_file', 'local_file_read', 'local_file_write'
])

/**
 * Tools that are always safe (read-only, project-scoped).
 */
const ALWAYS_SAFE_TOOLS = new Set([
  'read_project_file',
  'list_project_files',
  'read_workspace_file',
  'list_workspace_files',
  'glob_workspace',
  'grep_workspace',
  'get_workspace_command_status',
  'list_projects',
  'list_scheduled_tasks',
  'manage_todo_list',
  'ask_user',
  'get_project_status',
  'get_project_logs',
  'get_project_command_status',
  'query_project_database',
  'glob_search',
  'grep_search',
  'web_search',
  'fetch_webpage',
  'read_current_page',
  'list_documents',
  'mcp_list_servers',
  'mcp_list_resources',
  'mcp_read_resource',
  'mcp_list_prompts',
  'mcp_get_prompt'
])

/**
 * Tools that require user confirmation by default.
 */
const HIGH_RISK_TOOLS = new Set([
  'interact_current_page',
  'fill_current_page_form'
])

/**
 * PermissionEngine — 多层权限决策链
 *
 * Decision flow:
 * 1. Schema validation (done by tool argument parsing before this point)
 * 2. Check cancellation, native-only operations, delegation and explicit denials
 * 3. Honor automatic execution for tool approvals
 * 4. Apply user allow/ask rules and host defaults in other modes
 */
export class PermissionEngine {
  private rules: PermissionRule[] = []
  private context: PermissionContext

  constructor (context: PermissionContext) {
    this.context = context
  }

  /**
   * Load user-configured permission rules.
   */
  loadRules (rules: PermissionRule[]): void {
    this.rules = [...rules]
  }

  /**
   * Add a single permission rule.
   */
  addRule (rule: PermissionRule): void {
    this.rules.push(rule)
  }

  /**
   * Execute the full permission decision chain for a tool invocation.
   */
  async check (
    toolName: string,
    args: Record<string, unknown>
  ): Promise<PermissionCheckResult> {
    if (this.context.getAbortSignal?.()?.aborted || NATIVE_ONLY.has(toolName.toLowerCase())) {
      return { allowed: false, reason: 'Cancelled or requires the native sandbox.', askedUser: false }
    }
    const evaluatesPage = (step: Record<string, unknown>) =>
      step && [step.action, step.type].some(value => typeof value === 'string' && value.trim() === 'evaluate')
    const evaluate = toolName === 'interact_current_page' && (
      evaluatesPage(args) || (Array.isArray(args.actions) && args.actions.some(evaluatesPage))
    )
    const manualOnly = evaluate || toolName === 'install_skill' || toolName === 'install_mcp_server'
    if (manualOnly && this.context.delegated) {
      return { allowed: false, reason: 'Only the main conversation can request this action.', askedUser: false }
    }

    // Keep native-only, delegated capability and explicit denial checks
    // ahead of automatic authorization. An ask applies to the tool, not
    // to an OS credential, and is covered by the live Auto selection.
    const ruleResult = this._matchRules(toolName, args)
    if (ruleResult?.decision === 'deny') {
      return { allowed: false, reason: ruleResult.reason || 'Denied by rule', askedUser: false, rule: ruleResult.rule }
    }
    if (automaticallyApproves(this.context.getSessionState?.().authMode)) {
      return { allowed: true, reason: 'Automatic execution', askedUser: false, rule: ruleResult?.rule }
    }

    if (!ruleResult && ALWAYS_SAFE_TOOLS.has(toolName)) {
      return { allowed: true, reason: 'Read-only tool', askedUser: false }
    }

    if (ruleResult) {
      if (ruleResult.decision === 'allow' && !manualOnly) {
        return { allowed: true, reason: ruleResult.reason || 'Allowed by rule', askedUser: false, rule: ruleResult.rule }
      }
      // decision === 'ask' → fall through to user confirmation
      const approved = await this._requestApproval(toolName, args, ruleResult.reason || t('mainDialog.permissionReasonRuleRequiresConfirmation'), true)
      return { allowed: approved, reason: ruleResult.reason || 'User decision', askedUser: !this.context.delegated, rule: ruleResult.rule }
    }

    if (toolName === 'mcp_call' || toolName.startsWith('mcp__')) {
      const approved = await this._requestApproval(toolName, args, t('mainDialog.permissionReasonExternalMcp'))
      return { allowed: approved, reason: 'External MCP tool invocation', askedUser: !this.context.delegated }
    }

    if (toolName === 'install_skill') {
      const approved = await this._requestApproval(toolName, args, t('mainDialog.permissionReasonInstallSkill'), true)
      return { allowed: approved, reason: 'Skill installation requires confirmation', askedUser: !this.context.delegated }
    }

    if (toolName === 'install_mcp_server') {
      const approved = await this._requestApproval(toolName, args, t('mainDialog.permissionReasonInstallMcp'), true)
      return { allowed: approved, reason: 'MCP installation requires confirmation', askedUser: !this.context.delegated }
    }

    if (toolName === 'create_scheduled_task') {
      const approved = await this._requestApproval(toolName, args, t('mainDialog.permissionReasonCreateScheduledTask'))
      return { allowed: approved, reason: 'Scheduled task creation requires confirmation', askedUser: !this.context.delegated }
    }

    // High-risk host tools require confirmation in strict and review modes.
    if (HIGH_RISK_TOOLS.has(toolName)) {
      const approved = await this._requestApproval(
        toolName,
        args,
        t('mainDialog.permissionReasonLocalResourceAccess'),
        manualOnly
      )
      return { allowed: approved, reason: 'High-risk tool requires confirmation', askedUser: !this.context.delegated }
    }

    // Default allow (project-scoped tools)
    return { allowed: true, reason: 'Default allow (project-scoped)', askedUser: false }
  }

  /**
   * Match user-configured rules against a tool invocation.
   */
  private _matchRules (
    toolName: string,
    args: Record<string, unknown>
  ): { decision: 'allow' | 'deny' | 'ask'; reason?: string; rule: PermissionRule } | null {
    let first: PermissionRule | undefined
    for (const rule of this.rules) {
      // Match tool name
      if (rule.tool !== '*' && rule.tool !== toolName) continue

      // Match argument pattern if specified
      if (rule.argPattern && rule.argField) {
        const argValue = String(args[rule.argField] || '')
        try {
          const regex = new RegExp(rule.argPattern, 'i')
          if (!regex.test(argValue)) continue
        } catch {
          continue
        }
      }

      if (rule.decision === 'deny') return { decision: 'deny', reason: rule.reason, rule }
      first ??= rule
    }

    return first ? { decision: first.decision, reason: first.reason, rule: first } : null
  }

  /**
   * Only interactive root tools may open a renderer-side dialog.
   */
  private async _requestApproval (
    toolName: string,
    args: Record<string, unknown>,
    reason: string,
    manualOnly = false
  ): Promise<boolean> {
    if (this.context.delegated) {
      // Automatic execution was handled by check(). Never let a child ask
      // for additional authority from the renderer.
      return false
    }
    const title = t('mainDialog.permissionToolAuthTitle', { toolName })
    const detail = this._buildAuthDetail(args, reason)

    return requestUserAuth(
      this.context.getMainWindow,
      this.context.getSessionState,
      this.context.getAbortSignal,
      title,
      detail,
      manualOnly
    )
  }

  /**
   * Build a human-readable detail string for the auth dialog.
   */
  private _buildAuthDetail (
    args: Record<string, unknown>,
    reason: string
  ): string {
    const parts = [reason]

    const argSummary = Object.entries(args)
      .slice(0, 3)
      .map(([key, value]) => key + ': ' + (/password|token|secret|api.?key|authorization/i.test(key) ? '[redacted]' : String(value).slice(0, 80)))
      .join(', ')
    if (argSummary) parts.push(t('mainDialog.permissionDetailArgs', { args: argSummary }))

    return parts.join('\n')
  }
}
