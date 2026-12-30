import type { ScheduledTaskRunReport } from '../settings/scheduled-task-store.js'
import type { BotMetricReading, LongTermGoalDefinition } from '../../shared/long-term-goal-types.js'
import { botMetricGap } from '../../shared/bot-metric.js'
import { isMetricSource } from './bot-metric-observations.js'

export interface BotCheck {
  evidence: string[]
  goalReached: boolean
  verificationTool: string
  metricReading?: BotMetricReading
  nextPlan: string[]
  needsUserInput: boolean
  blockers: string[]
  userQuestions: unknown[]
  /** False when host-run structured acceptance checks did not all pass. */
  acceptancePassed?: boolean
}

/** Only an observed, successful call can support a claim of completion. A
 * summary or a call that simply writes the Bot's own state is not evidence. */
export function assessBotProgress (goal: LongTermGoalDefinition, report: ScheduledTaskRunReport, check: BotCheck) {
  const successful = new Set<string>()
  let observedBeforeRecord: boolean | undefined
  let requiresDecision = false
  const skippedTools = new Set<string>()
  for (const step of report.progress || []) {
    if (step.kind !== 'tool_end' || !step.toolName) continue
    if (step.toolName === 'long_term_goal_record_run_result' && !step.toolFailed) {
      observedBeforeRecord = successful.has(check.verificationTool)
    }
    if (step.toolFailed && botNeedsDecision(step.detail || '')) {
      if (goal.authMode === 'auto' && isToolPolicyDenial(step.detail || '')) skippedTools.add(step.toolName)
      else requiresDecision = true
    }
    if (/^(long_term_goal_|discover_local_agents$|search_tools$|todo_|manage_todo_list$|finish_task$|update_plan$|ask_user$|spawn_subagents$|run_local_agent$)/.test(step.toolName)) continue
    if (step.toolFailed) successful.delete(step.toolName)
    else successful.add(step.toolName)
  }
  const denied = requiresDecision || skippedTools.size > 0
  const hasEvidence = check.evidence.length > 0 && successful.has(check.verificationTool)
  const metricReading = goal.metricTarget && hasEvidence && observedBeforeRecord !== false &&
    check.metricReading?.verificationTool === check.verificationTool && isMetricSource(check.verificationTool)
    ? check.metricReading : undefined
  const verified = hasEvidence && (!goal.metricTarget || !!metricReading)
  const metricMet = !goal.metricTarget || (!!metricReading && botMetricGap(goal.metricTarget, metricReading.value) === 0)
  const acceptancePassed = check.acceptancePassed !== false
  const canFinish = goal.completionPolicy === 'until_verified' && check.goalReached && verified && metricMet && acceptancePassed && !denied &&
    check.nextPlan.length === 0 && !check.needsUserInput && !check.blockers.length && !check.userQuestions.length
  // An unchanged result is legitimate for a monitor if it actually re-checked
  // the source. A finite project needs new evidence or a new strategy.
  const prior = new Set(goal.lastEvidence)
  const advanced = verified && (goal.completionPolicy !== 'until_verified' ||
    (metricReading && metricReading.value !== goal.lastMetricReading?.value) ||
    check.evidence.some(item => !prior.has(item)) || canFinish)
  const stalledRuns = advanced ? 0 : (goal.stalledRuns || 0) + 1
  return { verified, canFinish, stalledRuns, denied, requiresDecision, skippedTools: [...skippedTools], metricReading }
}

export function botMayRun (goal: LongTermGoalDefinition): boolean {
  return goal.status === 'active' && !goal.openInterventions.some(item => item.status === 'open')
}

export function botNeedsDecision (error: string): boolean {
  return /permission denied|access denied|unauthori[sz]ed|forbidden|(?:auth|permission|approval|user)[ _-]*(?:required|denied|rejected|declined|cancelled|timeout)|invalid[ _-]*api[ _-]*key|\b(?:401|403)\b|拒绝|未授权|权限不足|需要授权|需要登录|凭证无效/i.test(error)
}

// Only an operation-level denial is recoverable. A rejected user decision,
// expired credentials or provider-level authorization still need attention.
export function isToolPolicyDenial (error: string): boolean {
  return /^(?:权限被拒绝|permission denied\b|access denied\b)/i.test(error) &&
    !/\b(?:401|403|user|login|credentials?|api[ _-]?key)\b|用户|登录|凭证|密钥/i.test(error)
}

// A backend can terminate immediately after returning a tool denial. Only
// attribute that failure to the tool when its receipt matches the error.
export function singleToolDenial (report: ScheduledTaskRunReport): boolean {
  const denied = report.progress?.filter(step => step.kind === 'tool_end' && step.toolFailed && botNeedsDecision(step.detail || ''))
  if (denied?.length !== 1) return false
  const { toolName, detail } = denied[0]
  if (!toolName || !detail || !isToolPolicyDenial(detail)) return false
  return report.error === detail || report.error === '[TOOL_LOOP] ' + toolName + ' 未获授权，已停止。' + detail
}
