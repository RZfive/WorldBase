/**
 * P0-2 能力请求：模型/执行结果只能提交请求，用户确认后才由宿主应用到目标字段。
 */
export type BotCapabilityRequestKind =
  | 'browser_use' | 'computer_use' | 'bind_project' | 'enable_mcp_server' | 'enable_skill'
  | 'enable_local_agent' | 'set_model' | 'auth_mode' | 'completion_policy'
  | 'workspace_write' | 'extra_folder' | 'trigger' | 'keep_app_open' | 'memory_scopes' | 'acceptance_check' | 'other'
export type BotCapabilityRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export interface BotCapabilityRequest {
  id: string; goalId: string; source: 'run' | 'conversation'
  sourceRunId?: string | null; sourceTurnId?: string | null
  kind: BotCapabilityRequestKind; title: string; summary: string; reason: string
  payload: Record<string, unknown>; status: BotCapabilityRequestStatus
  createdAt: string; resolvedAt?: string | null
  /** Host-only version of a trigger when the edit was proposed. */
  triggerVersion?: string
}
