import { createHash } from 'node:crypto'
import path from 'node:path'
import { normalizeAuthMode, type AIExecutionAuthMode } from '../../shared/conversation-metadata.js'
import { normalizeReasoningEffortLevel, normalizeTemperatureSetting } from '../../shared/reasoning-effort.js'
import type {
  BotCapabilityRequest,
  BotCapabilityRequestKind,
  BotCapabilityRequestStatus
} from '../../shared/bot-capability-request-types.js'
import type { LongTermGoalDefinition } from '../../shared/long-term-goal-types.js'
import { normalizeBotTriggerProposal } from './bot-trigger-input.js'
import { normalizeBotAcceptanceCheck, normalizeBotAcceptanceChecks } from './bot-acceptance.js'
import { normalizeExtraWorkspaceFolders } from './bot-extra-folders.js'

type GoalWithExtensions = LongTermGoalDefinition & {
  localAgentWriteEnabled?: boolean
  extraWorkspaceFolders?: Array<{ path: string; mode: 'read' | 'read-write' }>
}

const KIND_TITLES: Record<BotCapabilityRequestKind, string> = {
  browser_use: '浏览器使用',
  computer_use: '桌面控制',
  bind_project: '绑定项目',
  enable_mcp_server: '启用 MCP 服务',
  enable_skill: '启用技能',
  enable_local_agent: '启用本地 CLI',
  set_model: '切换模型',
  auth_mode: '审批模式',
  completion_policy: '完成策略',
  workspace_write: '工作区写入',
  extra_folder: '绑定额外文件夹',
  trigger: '事件触发器',
  keep_app_open: '关闭主窗口时收至菜单栏或托盘',
  memory_scopes: '共享记忆范围',
  acceptance_check: '添加验收检查',
  other: '其他'
}

const KINDS = new Set<string>(Object.keys(KIND_TITLES))
const STATUSES = new Set<string>(['pending', 'approved', 'rejected', 'cancelled'])
const SOURCES = new Set<string>(['run', 'conversation'])

const TITLE_MAX = 200
const SUMMARY_MAX = 1000
const REASON_MAX = 1000
const DETAILS_MAX = 2000
const SUCCESS_CRITERIA_MAX = 2000
const FOLDER_PATH_MAX = 1000

function isPlainObject (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCapabilityRequestKind (value: unknown): value is BotCapabilityRequestKind {
  return typeof value === 'string' && KINDS.has(value)
}

function nonEmptyString (value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * 按 kind 白名单清洗 payload 并校验必填项；非法/缺必填时抛错。
 * parse、normalize 与 apply 共用同一套规则，确保直接传入未归一化 payload 也会被拒。
 */
function normalizePayload (kind: BotCapabilityRequestKind, raw: unknown): Record<string, unknown> {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new Error(`Invalid payload for ${kind}`)
  }
  const payload = isPlainObject(raw) ? raw : {}
  switch (kind) {
    case 'browser_use':
    case 'computer_use':
    case 'workspace_write':
      return { enabled: payload.enabled !== false }
    case 'keep_app_open':
      if (typeof payload.enabled !== 'boolean') throw new Error('keep_app_open requires enabled')
      return { enabled: payload.enabled }
    case 'memory_scopes': {
      const { scopes } = payload
      if (!Array.isArray(scopes) || !scopes.every(value => ['agent', 'project', 'user'].includes(value))) {
        throw new Error('memory_scopes requires scopes from agent, project, user')
      }
      return { scopes: [...new Set(scopes)] }
    }
    case 'trigger':
      return { ...normalizeBotTriggerProposal(payload) }
    case 'acceptance_check': {
      // Only the explicit settings editor may install commands on the host.
      const check = normalizeBotAcceptanceCheck(payload)
      if (!check || check.kind === 'command') throw new Error('Expected a file or HTTP acceptance check')
      const { id, ...fields } = check
      return fields
    }
    case 'bind_project': {
      const projectId = nonEmptyString(payload.projectId)
      if (!projectId) throw new Error('bind_project requires projectId')
      const result: Record<string, unknown> = { projectId }
      const title = nonEmptyString(payload.title)
      if (title !== undefined) result.title = title
      return result
    }
    case 'enable_mcp_server': {
      const serverId = nonEmptyString(payload.serverId)
      if (!serverId) throw new Error('enable_mcp_server requires serverId')
      const result: Record<string, unknown> = { serverId }
      const name = nonEmptyString(payload.name)
      if (name !== undefined) result.name = name
      return result
    }
    case 'enable_skill': {
      const skillId = nonEmptyString(payload.skillId)
      if (!skillId) throw new Error('enable_skill requires skillId')
      const result: Record<string, unknown> = { skillId }
      const name = nonEmptyString(payload.name)
      if (name !== undefined) result.name = name
      return result
    }
    case 'enable_local_agent': {
      const agentId = nonEmptyString(payload.agentId)
      if (!agentId) throw new Error('enable_local_agent requires agentId')
      const result: Record<string, unknown> = { agentId }
      const name = nonEmptyString(payload.name)
      if (name !== undefined) result.name = name
      return result
    }
    case 'set_model': {
      const result: Record<string, unknown> = {}
      const providerId = nonEmptyString(payload.providerId)
      if (providerId !== undefined) result.providerId = providerId
      const modelId = nonEmptyString(payload.modelId)
      if (modelId !== undefined) result.modelId = modelId
      const reasoningEffort = normalizeReasoningEffortLevel(payload.reasoningEffort)
      if (reasoningEffort !== undefined) result.reasoningEffort = reasoningEffort
      const temperature = normalizeTemperatureSetting(payload.temperature)
      if (temperature !== undefined) result.temperature = temperature
      if (Object.keys(result).length === 0) {
        throw new Error('set_model requires at least one valid field')
      }
      return result
    }
    case 'auth_mode': {
      const value = payload.authMode
      if (value !== 'strict' && value !== 'review' && value !== 'auto') {
        throw new Error('auth_mode requires authMode of strict, review, or auto')
      }
      const authMode = normalizeAuthMode(value)
      if (authMode !== value) {
        throw new Error('auth_mode requires authMode of strict, review, or auto')
      }
      return { authMode }
    }
    case 'completion_policy': {
      const result: Record<string, unknown> = {}
      if (payload.completionPolicy !== undefined) {
        if (payload.completionPolicy !== 'continuous' && payload.completionPolicy !== 'until_verified') {
          throw new Error('Invalid completionPolicy')
        }
        result.completionPolicy = payload.completionPolicy
      }
      if (payload.successCriteria !== undefined) {
        if (typeof payload.successCriteria !== 'string') {
          throw new Error('Invalid successCriteria')
        }
        const criteria = payload.successCriteria.trim().slice(0, SUCCESS_CRITERIA_MAX)
        if (criteria.length > 0) result.successCriteria = criteria
      }
      if (Object.keys(result).length === 0) {
        throw new Error('completion_policy requires completionPolicy or successCriteria')
      }
      return result
    }
    case 'extra_folder': {
      const folderPath = nonEmptyString(payload.path)
      if (!folderPath) throw new Error('extra_folder requires path')
      if (!path.isAbsolute(folderPath)) throw new Error('extra_folder path must be absolute')
      if (folderPath.length > FOLDER_PATH_MAX) throw new Error('extra_folder path is too long')
      let mode: 'read' | 'read-write' = 'read'
      if (payload.mode !== undefined) {
        if (payload.mode !== 'read' && payload.mode !== 'read-write') {
          throw new Error('Invalid extra_folder mode')
        }
        mode = payload.mode
      }
      return { path: path.resolve(folderPath), mode }
    }
    case 'other': {
      const result: Record<string, unknown> = {}
      if (typeof payload.details === 'string') {
        const details = payload.details.trim().slice(0, DETAILS_MAX)
        if (details.length > 0) result.details = details
      }
      return result
    }
  }
}

export function parseBotCapabilityRequest (args: unknown, context: {
  id: string
  goalId: string
  source: 'run' | 'conversation'
  sourceRunId?: string | null
  sourceTurnId?: string | null
  now?: string
}): BotCapabilityRequest {
  if (!isPlainObject(args)) throw new Error('Invalid capability request')
  const kind = args.kind
  if (!isCapabilityRequestKind(kind)) throw new Error('Invalid capability request kind')
  if (!isPlainObject(context)) throw new Error('Invalid capability request context')
  const id = nonEmptyString(context.id)
  const goalId = nonEmptyString(context.goalId)
  if (!id || !goalId) throw new Error('Invalid capability request context')
  if (typeof context.source !== 'string' || !SOURCES.has(context.source)) {
    throw new Error('Invalid capability request source')
  }
  const source = context.source as 'run' | 'conversation'

  const title = (nonEmptyString(args.title) ?? KIND_TITLES[kind]).slice(0, TITLE_MAX)
  const rawSummary = nonEmptyString(args.summary)
  if (kind === 'other' && !rawSummary) {
    throw new Error('other capability request requires summary')
  }
  const summary = (rawSummary ?? title).slice(0, SUMMARY_MAX)
  const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, REASON_MAX) : ''
  const payload = normalizePayload(kind, args.payload)

  return {
    id,
    goalId,
    source,
    sourceRunId: context.sourceRunId ?? null,
    sourceTurnId: context.sourceTurnId ?? null,
    kind,
    title,
    summary,
    reason,
    payload,
    status: 'pending',
    createdAt: context.now ?? new Date().toISOString()
  }
}

export function normalizeBotCapabilityRequest (value: unknown): BotCapabilityRequest | null {
  try {
    if (!isPlainObject(value)) return null
    const id = nonEmptyString(value.id)
    const goalId = nonEmptyString(value.goalId)
    if (!id || !goalId) return null
    const source = value.source
    if (typeof source !== 'string' || !SOURCES.has(source)) return null
    const kind = value.kind
    if (!isCapabilityRequestKind(kind)) return null
    const status = value.status
    if (typeof status !== 'string' || !STATUSES.has(status)) return null
    if (typeof value.title !== 'string') return null
    const title = value.title.trim().slice(0, TITLE_MAX)
    if (title.length === 0) return null
    if (typeof value.summary !== 'string') return null
    const summary = value.summary.trim().slice(0, SUMMARY_MAX)
    if (summary.length === 0) return null
    if (value.reason !== undefined && typeof value.reason !== 'string') return null
    const reason = typeof value.reason === 'string' ? value.reason.trim().slice(0, REASON_MAX) : ''
    const createdAt = nonEmptyString(value.createdAt)
    if (!createdAt) return null

    let sourceRunId: string | null = null
    if (value.sourceRunId !== undefined && value.sourceRunId !== null) {
      if (typeof value.sourceRunId !== 'string') return null
      sourceRunId = value.sourceRunId
    }
    let sourceTurnId: string | null = null
    if (value.sourceTurnId !== undefined && value.sourceTurnId !== null) {
      if (typeof value.sourceTurnId !== 'string') return null
      sourceTurnId = value.sourceTurnId
    }

    let hasResolvedAt = false
    let resolvedAt: string | null = null
    if (value.resolvedAt !== undefined) {
      if (value.resolvedAt !== null && typeof value.resolvedAt !== 'string') return null
      hasResolvedAt = true
      resolvedAt = value.resolvedAt
    }

    const payload = normalizePayload(kind, value.payload)
    const result: BotCapabilityRequest = {
      id,
      goalId,
      source: source as 'run' | 'conversation',
      sourceRunId,
      sourceTurnId,
      kind,
      title,
      summary,
      reason,
      payload,
      status: status as BotCapabilityRequestStatus,
      createdAt
    }
    if (hasResolvedAt) result.resolvedAt = resolvedAt
    if (kind === 'trigger' && typeof value.triggerVersion === 'string') result.triggerVersion = value.triggerVersion
    return result
  } catch {
    return null
  }
}

function canonicalize (value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalize(item))
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry === undefined) continue
      result[key] = canonicalize(entry)
    }
    return result
  }
  return value
}

export function capabilityRequestFingerprint (input: Pick<BotCapabilityRequest, 'kind' | 'payload'>): string {
  const serialized = JSON.stringify(canonicalize({
    kind: input.kind,
    payload: input.payload ?? {}
  }))
  return createHash('sha256').update(serialized).digest('hex')
}

function appendUnique (existing: readonly string[], value: string): string[] {
  const result = [...new Set(existing)]
  if (!result.includes(value)) result.push(value)
  return result
}

export function applyCapabilityRequestToGoal (
  goal: LongTermGoalDefinition,
  request: Pick<BotCapabilityRequest, 'kind' | 'payload'>
): Partial<LongTermGoalDefinition> {
  if (!isPlainObject(request)) throw new Error('Invalid capability request')
  const kind = request.kind
  if (!isCapabilityRequestKind(kind)) throw new Error('Invalid capability request kind')
  const payload = normalizePayload(kind, request.payload)
  const extended = goal as GoalWithExtensions

  switch (kind) {
    case 'browser_use':
      return { browserUseEnabled: payload.enabled !== false }
    case 'computer_use':
      return { computerUseEnabled: payload.enabled !== false }
    case 'bind_project':
      return { targetProjectIds: appendUnique(extended.targetProjectIds ?? [], String(payload.projectId)) }
    case 'enable_mcp_server':
      return { selectedMcpServerIds: appendUnique(extended.selectedMcpServerIds ?? [], String(payload.serverId)) }
    case 'enable_skill':
      return { selectedSkillIds: appendUnique(extended.selectedSkillIds ?? [], String(payload.skillId)) }
    case 'enable_local_agent':
      return { selectedLocalAgentIds: appendUnique(extended.selectedLocalAgentIds ?? [], String(payload.agentId)) }
    case 'set_model': {
      const patch: Partial<LongTermGoalDefinition> = {}
      if (payload.providerId !== undefined) patch.providerId = String(payload.providerId)
      if (payload.modelId !== undefined) patch.modelId = String(payload.modelId)
      if (payload.reasoningEffort !== undefined) {
        patch.reasoningEffort = payload.reasoningEffort as LongTermGoalDefinition['reasoningEffort']
      }
      if (payload.temperature !== undefined) patch.temperature = payload.temperature as number
      return patch
    }
    case 'auth_mode':
      return { authMode: payload.authMode as AIExecutionAuthMode }
    case 'completion_policy': {
      const patch: Partial<LongTermGoalDefinition> = {}
      if (payload.completionPolicy !== undefined) {
        patch.completionPolicy = payload.completionPolicy as 'continuous' | 'until_verified'
      }
      if (payload.successCriteria !== undefined) {
        patch.successCriteria = String(payload.successCriteria)
      }
      return patch
    }
    case 'workspace_write':
      return { localAgentWriteEnabled: payload.enabled !== false } as Partial<LongTermGoalDefinition>
    case 'keep_app_open':
      return { keepAppOpen: payload.enabled === true }
    case 'memory_scopes':
      return { memoryShareScopes: payload.scopes as LongTermGoalDefinition['memoryShareScopes'] }
    case 'acceptance_check':
      return { acceptanceChecks: normalizeBotAcceptanceChecks([...(goal.acceptanceChecks || []), payload]) }
    case 'extra_folder': {
      const folder = {
        path: String(payload.path),
        mode: payload.mode as 'read' | 'read-write'
      }
      const merged = normalizeExtraWorkspaceFolders([...(extended.extraWorkspaceFolders || []), folder])
      if (!merged.some(item => item.path === folder.path)) throw new Error('绑定文件夹已达上限，请先移除不需要的文件夹。')
      return { extraWorkspaceFolders: merged }
    }
    case 'trigger': // Applied by the host trigger service, never as a patch to the Bot.
    case 'other':
      return {}
  }
}
